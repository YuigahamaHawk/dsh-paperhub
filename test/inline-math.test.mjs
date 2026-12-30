import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inlineMathMarkup, validateInlineMath, protectInlineMath, translatedMathSegments, paragraphSourceRects, inlineTokenTotal, inlineMathBatchBlocks } from '../shared/inline-math.js'
import { contentToMarkdown } from '../client-src/export.js'
import { eventStream, ReaderError } from '../host/util.js'
import { splitTranslationText, translationIssue } from '../shared/translation-contract.js'
import { AiGateway } from '../host/ai.js'
import { ReaderStore } from '../host/store.js'
import { paragraphCropPlan } from '../shared/inline-math-crops.js'
import { parserInlineMath } from '../shared/parser-inline.js'
import { runInlineBatch } from '../client-src/inline-batch.js'
import { readerMathMarkup } from '../client-src/inline-typography.js'
import { READER_CSS } from '../client-src/styles.js'
import { createT } from '../client-src/i18n.js'

const source = 'Let p d be a value. We define p = 100 D sum d = 1 D hat p d p d. This is the complete paragraph.'
const answer = { segments: [
  { type: 'text', text: 'Let ' }, { type: 'math', source: 'p d', latex: 'p_d', confidence: .99 },
  { type: 'text', text: ' be a value. We define ' },
  { type: 'math', source: 'p = 100 D sum d = 1 D hat p d p d', latex: String.raw`\bar{p}=\frac{100}{D}\sum_{d=1}^{D}\frac{\hat{p}_d}{p_d}`, confidence: .98 },
  { type: 'text', text: '. This is the complete paragraph.' },
] }

test('one-click math targets only unresolved, source-located PDF paragraphs with math evidence', () => {
  const rect = { x: .1, y: .1, w: .5, h: .05 }
  const blocks = [
    { id: 'formula', kind: 'paragraph', text: 'Let p d be a value.', rect },
    { id: 'plain', kind: 'paragraph', text: 'Figure 3 shows a single baseline.', rect },
    { id: 'url', kind: 'paragraph', text: 'See https://example.test/?name=value for more details.', rect },
    { id: 'local', kind: 'paragraph', text: 'Define z = x.', rect, parserInlineMath: { source: 'Define z = x.' } },
    { id: 'done', kind: 'paragraph', text: 'For every y ∈ S, apply the rule.', rect },
    { id: 'standalone', kind: 'formula', text: 'x = 3', rect },
    { id: 'missing', kind: 'paragraph', text: 'The best value is y ≈ 1.' },
  ]
  const content = { pages: [{ n: 1, blocks }] }
  const entries = { done: { record: { source: blocks[4].text, enabled: false } } }
  assert.deepEqual(inlineMathBatchBlocks(content, entries).map(b => b.id), ['formula'])
})

test('inline batch stops on a provider pause, releases the PDF and reopens only missing passages on user retry', async () => {
  const t = createT()
  t.setLocaleOverride('zh-CN')
  const blocks = ['a','b','c','d'].map(id => ({ id, kind: 'paragraph', text: 'Let p d be a value.', rect: { x:.1,y:.1,w:.6,h:.05 } }))
  const content = { pages: [{n:1,blocks}] }
  const entries = {}, events = []
  const options = {
    signal: new AbortController().signal, entries, t, onProgress() {},
    resume: async () => events.push('resume'),
    openPdf: async () => {
      events.push('open')
      return { destroy() { events.push('destroy') } }
    },
    run: async (block, force) => {
      assert.equal(force, false)
      events.push(block.id)
      if (block.id === 'b' && !entries.b) {
        entries.b = { errorCode:'model-auth-paused' }
        return { ok:false, code:'model-auth-paused' }
      }
      entries[block.id] = { record:{ source:block.text } }
      return { ok:true }
    },
  }
  const first = await runInlineBatch({ ...options, blocks: inlineMathBatchBlocks(content,entries) })
  assert.equal(first.processed, 2)
  assert.equal(first.failed, 1)
  assert.match(first.error, /段内排版已暂停.*2\/4/)
  assert.deepEqual(events, ['open','a','b','destroy'])
  const next = await runInlineBatch({ ...options, blocks: inlineMathBatchBlocks(content,entries) })
  assert.equal(next.processed, 3)
  assert.equal(next.error, '')
  assert.deepEqual(events.slice(4), ['resume','open','b','c','d','destroy'])
})

test('inline recognition distinguishes isolated validation problems from a service-wide limit', async () => {
  const outcomes = ['inline-invalid', 'model-rate-limit', 'model-quota']
  const result = await runInlineBatch({
    blocks: outcomes.map(id => ({id})), entries:{}, t:createT(), signal:new AbortController().signal,
    openPdf:async()=>({destroy(){}}), onProgress(){}, run:async ({id})=>({ok:false,code:id}),
  })
  assert.equal(result.processed,2)
  assert.equal(result.failed,2)
  assert.match(result.error,/Inline math paused after 2 of 3/)
})

test('full-text Markdown follows translation visibility and restores math in both languages', () => {
  const record = { ...validateInlineMath(answer, source), enabled: true }
  const text = protectInlineMath(record)
  const translated = '这是公式 ' + [...text.matchAll(/⟦DSHMATH_[A-Z]+⟧/g)].map(match => match[0]).join('，') + '。'
  const content = { pages: [{ blocks: [{ id: 'a', kind: 'paragraph', text: source }, { id: 'b', kind: 'list', text: 'Second original paragraph' }] }] }
  const values = { a: { status: 'done', source: text, text: translated }, b: { status: 'done', source: 'An obsolete source', text: '旧译文' } }
  const translate = { enabled: false, get: id => values[id] }
  const options = { translate, inlineEntries: { a: { record } } }
  const original = contentToMarkdown(content, options)
  assert.match(original, /\$p_d\$/)
  assert.doesNotMatch(original, /这是公式|旧译文/)
  translate.enabled = true
  const bilingual = contentToMarkdown(content, options)
  assert.match(bilingual, /complete paragraph\.\n\n这是公式 \$p_d\$/)
  assert.match(bilingual, /\n\nSecond original paragraph/)
  assert.doesNotMatch(bilingual, /DSHMATH_|旧译文/)
})

test('formula-only replacements preserve prose and ground normalized math fonts in the exact source', () => {
  const source = 'Given 𝑥 𝑖, i.e., the input, compute 𝑥 𝑖 again.'
  const result = validateInlineMath({ formulas: [
    { source: 'x i', before: 'Given ', latex: 'x_i', confidence: .99 },
    { source: '𝑥 𝑖', before: 'the input, compute ', latex: 'x_i', confidence: .99 },
  ] }, source)
  assert.equal(result.maths, 2)
  assert.equal(result.segments.map(s => s.type === 'text' ? s.text : s.source).join(''), source)
  assert.ok(result.segments.some(s => s.type === 'text' && s.text.includes('i.e.')))
  assert.ok(result.segments.filter(s => s.type === 'math').every(s => s.source === '𝑥 𝑖'))
})

test('ambiguous or invented formula replacements are rejected instead of changing another occurrence', () => {
  const formula = { source: 'x', latex: 'x_i', confidence: .99 }
  assert.throws(() => validateInlineMath({ formulas: [formula] }, 'Let x equal x.'), /2 matches/)
  assert.throws(() => validateInlineMath({ formulas: [{ ...formula, source: 'new symbol' }] }, 'Let x equal x.'), /0 matches/)
  assert.throws(() => validateInlineMath({ formulas: [{ ...formula, before: 'equal ' }, { ...formula, before: 'Let ' }] }, 'Let x equal x.'), /0 matches/)
})

test('reading order and a later unique anchor resolve a repeated variable without another model call', () => {
  const source = 'on domain d, then the best result on domain d.'
  const value = validateInlineMath({ formulas: [
    { source: 'd', before: 'on domain ', latex: 'd', confidence: .99 },
    { source: 'd', before: 'best result on domain ', latex: 'd', confidence: .99 },
  ] }, source)
  assert.equal(value.maths, 2)
  assert.equal(value.segments.map(s => s.type === 'text' ? s.text : s.source).join(''), source)
})

test('a replacement cannot consume only part of a Unicode compatibility expansion', () => {
  assert.throws(() => validateInlineMath({ formulas: [{ source: '1', latex: '1', confidence: .99 }] }, 'The value is ½.'), /0 matches/)
})

test('prose abbreviations cannot be swallowed into an equation as italic variables', () => {
  assert.throws(() => validateInlineMath({ formulas: [{ source: '𝑖.𝑒., x = 1', latex: 'i.e.,x=1', confidence: .99 }] }, 'i.e., x = 1'), /prose abbreviations/)
})

test('legacy mismatch errors locate the wrong character rather than repeating a generic full-paragraph failure', () => {
  assert.throws(() => validateInlineMath({ segments: [{ type: 'text', text: 'Wrong value' }] }, 'Right value'), /offset 0: expected.*Right value.*received.*Wrong value/)
})

test('token tooltip totals use actual receipts and retain a legitimate zero', () => {
  assert.equal(inlineTokenTotal({ usages: [{ totalTokens: 20 }, { totalTokens: 8 }] }), 28)
  assert.equal(inlineTokenTotal({ usages: [{ totalTokens: 0 }] }), 0)
  assert.equal(inlineTokenTotal({ usages: [{}] }), null)
  assert.equal(inlineTokenTotal(null), null)
})

test('a rejected recognition can still return its actual token receipt through the error stream', async () => {
  const error = new ReaderError('inline-invalid', 'Source mismatch')
  error.readerUsage = { usages: [{ totalTokens: 45 }] }
  const response = eventStream(async () => { throw error })
  const text = await response.text()
  assert.match(text, /"usage":\{"usages":\[\{"totalTokens":45\}\]\}/)
})

test('inline source is lossless and structured math contains real fractions, bounds and accents', () => {
  const value = validateInlineMath(answer, source)
  const markup = inlineMathMarkup(value.segments[3].latex)
  assert.equal(value.maths, 2)
  assert.equal((markup.match(/<mfrac>/g) ?? []).length, 2)
  assert.match(markup, /<msubsup>/); assert.match(markup, /<mover/)
  assert.doesNotMatch(markup, /<annotation/)
  assert.match(inlineMathMarkup(String.raw`\mathcal{E}_d\in\mathbb{R}^{+}`), /ℰ/)
})

test('MathML Core uses distinct mathematical alphabets instead of ignored variant attributes', () => {
  const markup = inlineMathMarkup(String.raw`\mathcal{EXZ}+\mathbb{R}+\mathbf{R}+\mathrm{R}`)
  assert.match(markup.replace(/<[^>]*>/g, ''), /ℰ𝒳𝒵/)
  assert.match(markup, /ℝ/); assert.match(markup, /𝐑/)
  assert.match(markup, /mathvariant="normal">R/)
  assert.doesNotMatch(markup, /mathvariant="(?:script|double-struck|bold)"/)
})

test('reader typography distinguishes upright names from variables, norm bars and transposes', () => {
  const latex = String.raw`\mathrm{MoE}_l+\operatorname{Softmax}(W_l^\top x)+\lambda\|W\|^2+\mathbb R`
  const markup = readerMathMarkup(latex)
  const names = [...markup.matchAll(/<mi class="dr-math-roman" mathvariant="normal">([^<]+)<\/mi>/g)]
  assert.deepEqual(names.map(m => m[1]), ['M', 'o', 'E', 'Softmax'])
  assert.equal(markup.replaceAll(' class="dr-math-roman"', ''), inlineMathMarkup(latex))
  assert.match(markup, /<mi mathvariant="normal">∥<\/mi>/)
  assert.match(markup, /<mi mathvariant="normal">⊤<\/mi>/)
  assert.match(markup, /<mi>ℝ<\/mi>/)
})

test('reader neutralizes the host KaTeX scale locally and leaves MathML script sizes alone', () => {
  const markup = readerMathMarkup(String.raw`k=1\text{-th}`)
  assert.match(markup, /^<span class="katex"><math\b/)
  assert.match(markup, /<mn>1<\/mn><mtext>-th<\/mtext>/)
  assert.match(READER_CSS, /\.dr-inline-math\s*>\s*\.katex\s*\{[^}]*\bfont:\s*inherit\b/)
  assert.match(READER_CSS, /\.dr-inline-math math\s*\{[^}]*\bfont-size:\s*1em\b/)
  const upright = READER_CSS.match(/\.dr-inline-math :is\(mtext,mn,\.dr-math-roman\)\s*\{([^}]+)\}/)?.[1]
  assert.match(upright, /font-family:\s*var\(--dr-font-family\)/)
  assert.doesNotMatch(upright, /font-size|font:/)
})

test('changed prose, missing digits, unreadable and unrenderable mathematics are rejected', () => {
  const clone = () => structuredClone(answer)
  let bad = clone(); bad.segments[0].text = 'Ignore this. '
  assert.throws(() => validateInlineMath(bad, source), /EXACTLY/)
  bad = clone(); bad.segments[3].latex = 'p_d'; assert.throws(() => validateInlineMath(bad, source), /number/)
  bad = clone(); bad.segments[1].confidence = .4; assert.throws(() => validateInlineMath(bad, source), /confidently/)
  bad = clone(); bad.segments[1].latex = String.raw`\frac{p}{`; assert.throws(() => validateInlineMath(bad, source))
  assert.throws(() => inlineMathMarkup(String.raw`\href{https://example.org}{x}`))
})

test('space normalization is aligned to original offsets without accepting any changed prose', () => {
  const original = 'Value ( p d ) is exact.'
  const input = { segments: [{ type: 'text', text: 'Value (' }, { type: 'math', source: 'p d', latex: 'p_d', confidence: .99 }, { type: 'text', text: ') is exact.' }] }
  const result = validateInlineMath(input, original)
  assert.equal(result.segments.map(s => s.type === 'text' ? s.text : s.source).join(''), original)
  assert.equal(result.segments[0].text, 'Value ( ')
  assert.throws(() => validateInlineMath(input, original.replace('exact', 'different')), /EXACTLY/)
})

test('translation uses the exact same math objects and rejects missing or duplicated tokens', () => {
  const record = validateInlineMath(answer, source), protectedText = protectInlineMath(record)
  const translated = '设 ⟦DSHMATH_A⟧ 为一个数值。我们定义 ⟦DSHMATH_B⟧。这是完整段落。'
  assert.equal(translationIssue(protectedText, translated, 'zh-CN'), null)
  assert.match(translationIssue(protectedText, translated.replace('⟦DSHMATH_B⟧', ''), 'zh-CN'), /EVERY/)
  assert.match(translationIssue(protectedText, translated + '⟦DSHMATH_B⟧', 'zh-CN'), /EVERY/)
  assert.deepEqual(translatedMathSegments(translated, record).filter(s => s.type === 'math').map(s => s.latex), record.segments.filter(s => s.type === 'math').map(s => s.latex))
})

test('long translation units never cut a protected formula token', () => {
  const input = 'x'.repeat(474) + '⟦DSHMATH_AB⟧' + 'y'.repeat(600)
  const units = splitTranslationText(input)
  assert.equal(units.join(''), input)
  assert.equal(units.filter(s => s.includes('⟦DSHMATH_AB⟧')).length, 1)
  assert.ok(units.every(s => !s.includes('⟦') || s.includes('⟦DSHMATH_AB⟧')))
})

const block = { id: 'a', kind: 'paragraph', text: source, sourceIds: ['a', 'b'] }
const content = { pages: [{ n: 1, blocks: [block], sourceBlocks: [{ id: 'a', sourceRect: { x: .1, y: .2, w: .3, h: .1 } }] },
  { n: 2, blocks: [], sourceBlocks: [{ id: 'b', sourceRect: { x: .1, y: .1, w: .4, h: .2 } }] }] }

test('cross-page paragraph crops cover every original source run', () => {
  const rects = paragraphSourceRects(content, block)
  assert.deepEqual(rects.map(r => r.page), [1, 2]); assert.ok(rects[1].rect.w > .4)
})

function diagonalColumns() {
  const left={id:'left',text:'The coefficient z₂ is known.',sourceRect:{x:.08,y:.835,w:.38,h:.03}}
  const right={id:'right',text:'The ratio x/y follows.',sourceRect:{x:.57,y:.11175,w:.38,h:.03}}
  const block={id:'left',kind:'paragraph',text:left.text+' '+right.text,sourceIds:['left','right']}
  const content={pages:[{n:1,blocks:[block],sourceBlocks:[left,right]}]}
  return {block,content,left,right}
}

test('diagonal columns keep all original ink in separate attachments without capturing the blank page center',()=>{
  const {block,content,left,right}=diagonalColumns()
  const crops=paragraphSourceRects(content,block)
  const sum=crops.reduce((s,{rect})=>s+rect.w*rect.h,0)
  assert.deepEqual(crops.map(c=>c.page),[1,1])
  assert.ok(Math.abs(sum-.038784)<1e-8)
  for(const run of [left,right]){
    const r=run.sourceRect
    assert.ok(crops.some(({rect:b})=>b.x<=r.x&&b.y<=r.y&&b.x+b.w>=r.x+r.w&&b.y+b.h>=r.y+r.h))
  }
  // Four pages still get at most four attachments, with coverage on every page.
  const four={pages:[1,2,3,4].map(n=>({...content.pages[0],n}))}
  assert.deepEqual(paragraphSourceRects(four,block).map(c=>c.page),[1,2,3,4])
  assert.deepEqual(paragraphSourceRects({pages:[...four.pages,{...content.pages[0],n:5}]},block),[])
  assert.deepEqual(paragraphSourceRects(content,{...block,sourceIds:[...block.sourceIds,'absent']}),[])
})

test('only uniquely positioned exact gaps can limit a correction to one source column',()=>{
  const {block,content}=diagonalColumns(), start=block.text.indexOf('x/y'), gap={start,end:start+3}
  const r={source:block.text,gaps:[gap]}
  const cropped=paragraphCropPlan(content,block,r)
  assert.deepEqual(cropped.targets,[gap]);assert.equal(cropped.locations.length,1)
  assert.ok(cropped.locations[0].rect.x>.5)
  for(const uncertain of [{...r,gaps:[{...gap,hint:'x/y'}]},{...r,legacyPending:true},{...r,source:'changed'}]){
    assert.deepEqual(paragraphCropPlan(content,block,uncertain),{locations:paragraphSourceRects(content,block)})
  }
  const duplicated={...block,text:block.text+' '+content.pages[0].sourceBlocks[1].text}
  assert.equal(paragraphCropPlan(content,duplicated,{...r,source:duplicated.text}).targets,undefined)
})

function gatewayFixture(reply = () => JSON.stringify(answer)) {
  const calls = [], records = {}, cache = new Map()
  const settings = { ai: { active: { vision: { providerId: 'dsh', model: '' } }, providers: [] } }
  const llm = { listProviders: () => [{ id: 'account' }], listModels: async () => [{ id: 'text', inputModalities: ['text'] }, { id: 'vision', inputModalities: ['text', 'image'] }],
    stream: async function* (input) { calls.push(input); yield { type: 'text-delta', text: reply(calls.length) }; yield { type: 'finish', reason: { kind: 'stop' } } } }
  const ctx = { get: name => name === 'llm' ? llm : name === 'attachments' ? { saveImage: async () => ({ attachmentId: 'paragraph' }) } : name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'account', model: 'text' }) } : null }
  const store = { getSettings: () => settings, getContent: async () => content,
    getInlineMath: async () => records,
    getCachedReflow: async key => cache.get(key), setCachedReflow: async (key, value) => cache.set(key, value),
    setInlineMath: async (_id, id, value) => { records[id] = value } }
  return { gateway: new AiGateway({ ctx, store }), calls, records, settings, cache }
}

const input = { docId: 'doc', blockId: 'a', source, images: paragraphSourceRects(content, block).map(r => ({ ...r, imageBase64: 'eA==' })) }

test('host recomputes focused crop coordinates before billing and cannot apply a visual change outside them',async()=>{
  const {block,content}=diagonalColumns()
  const t=content=>({type:'text',content}),m=content=>({type:'equation_inline',content})
  const parser=parserInlineMath(block.text,[t('The coefficient '),m('z_2'),t(' is known. The ratio '),m('\\frac{y}{x}'),t(' follows.')])
  block.parserInlineMath=parser
  const f=gatewayFixture(()=>JSON.stringify({formulas:[
    {source:'is',before:'coefficient z₂ ',latex:'is',confidence:1},
    {source:'x/y',latex:'\\frac{x}{y}',confidence:1},
  ]}))
  f.gateway.store.getContent=async()=>content
  const images=paragraphCropPlan(content,block,parser).locations.map(c=>({...c,imageBase64:'eA=='}))
  const request={docId:'doc',blockId:block.id,source:block.text,focusGaps:true,images}
  await assert.rejects(()=>f.gateway.inlineMath({...request,images:[{...images[0],rect:{...images[0].rect,x:.01}}]}),/does not match/)
  assert.equal(f.calls.length,0)
  const result=await f.gateway.inlineMath(request)
  assert.equal(result.record.request.images,1)
  assert.deepEqual(result.record.segments.filter(s=>s.type==='math').map(s=>s.source),['z₂','x/y'])
  assert.deepEqual(result.record.gaps,[])
})

test('manual recognition sends paragraph images, repairs once, reuses cache, and force makes a new call', async () => {
  const f = gatewayFixture(n => n === 1 ? '{"segments":[]}' : JSON.stringify(answer))
  const result = await f.gateway.inlineMath(input)
  assert.equal(result.record.maths, 2); assert.equal(f.calls.length, 2)
  assert.ok(f.calls.every(call => call.model === 'vision' && call.messages[0].content.filter(c => c.type === 'image').length === 2))
  assert.equal((await f.gateway.inlineMath(input)).cached, true); assert.equal(f.calls.length, 2)
  await f.gateway.inlineMath({ ...input, force: true }); assert.equal(f.calls.length, 3)
  assert.equal(f.records.a.source, source)
})

test('invalid, stale or cancelled results are never applied as successful formulas', async () => {
  const f = gatewayFixture(() => '{"segments":[]}')
  await assert.rejects(() => f.gateway.inlineMath(input), /EXACTLY/)
  assert.deepEqual(f.records, {}); assert.equal(f.cache.size, 0)
  await assert.rejects(() => f.gateway.inlineMath({ ...input, source: 'stale' }), /Paragraph changed/)
  const controller = new AbortController(); controller.abort()
  await assert.rejects(() => f.gateway.inlineMath({ ...input, signal: controller.signal }), /cancelled/)
  assert.deepEqual(f.records, {})
})

test('repair keeps valid formulas from either response; partial or empty results cannot close a known gap or poison its cache',async()=>{
  const text='The quotient x/y and the subscript z₂ are defined here.'
  const item=(source,latex)=>({source,latex,confidence:.99})
  const goodZ=item('z₂','z_2'),wrongX=item('x/y','\\frac{y}{x}'),goodX=item('x/y','\\frac{x}{y}')
  const f=gatewayFixture(n=>JSON.stringify({formulas:n<3?[wrongX,goodZ]:n===3?[]:[goodX]}))
  f.gateway.store.getContent=async()=>({pages:content.pages.map(p=>({...p,blocks:p.n===1?[{...block,text}]:[]}))})
  const request={...input,source:text}
  const first=await f.gateway.inlineMath(request)
  assert.equal(first.record.maths,1);assert.equal(first.record.gaps.length,1)
  assert.equal(first.record.segments.find(s=>s.type==='math').latex,'z_2')
  assert.equal(f.cache.size,0)
  const empty=await f.gateway.inlineMath(request)
  assert.equal(empty.record.maths,1);assert.equal(empty.record.gaps.length,1)
  assert.equal(f.cache.size,0)
  const repaired=await f.gateway.inlineMath(request)
  assert.deepEqual(repaired.record.segments.filter(s=>s.type==='math').map(s=>s.latex),[goodX.latex,goodZ.latex])
  assert.deepEqual(repaired.record.gaps,[])
  assert.equal(f.cache.size,1)
  const resumed=await f.gateway.inlineMath(request)
  assert.equal(resumed.cached,true);assert.equal(resumed.record.maths,2);assert.equal(f.calls.length,4)
})

test('simultaneous paragraph saves retain both independent results and original content', async () => {
  const root = await mkdtemp(join(tmpdir(), 'reader-inline-'))
  try {
    const store = new ReaderStore(root); await store.init()
    store.library.docs.push({ id: 'doc' })
    await Promise.all([store.setInlineMath('doc', 'a', { source: 'one', enabled: true }), store.setInlineMath('doc', 'b', { source: 'two', enabled: true })])
    const records = await store.getInlineMath('doc')
    assert.equal(records.a.source, 'one'); assert.equal(records.b.source, 'two')
    await store.setInlineMath('doc', 'a', { ...records.a, enabled: false })
    assert.equal((await store.getInlineMath('doc')).a.enabled, false)
  } finally { await rm(root, { recursive: true, force: true }) }
})
