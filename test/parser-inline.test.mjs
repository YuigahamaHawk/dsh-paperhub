import {test} from 'node:test'
import assert from 'node:assert/strict'
import {parserInlineMath,contentInlineRecords,indexInlineRecords,inlineRecordUpdates} from '../shared/parser-inline.js'
import {ReaderStore} from '../host/store.js'
import {createRpcSurface} from '../host/rpc.js'
import {validateInlineMath,protectInlineMath,translatedMathSegments,inlineMathBatchBlocks,markUncoveredInlineMath} from '../shared/inline-math.js'
import {readInlineRecord,combineInlineRecords} from '../shared/inline-math-record.js'
import {applyLayoutPlan} from '../client-src/layout-plan.js'
const t=content=>({type:'text',content}),m=content=>({type:'equation_inline',content})

test('unique parser prose anchors recover subscripts and fractions without rewriting any native prose',()=>{
 const source='Let 𝑝 𝑑 be the perplexity. We define ¯ 𝑝 = 100 𝐷 Í 𝐷 𝑑 = 1 ˆ 𝑝 𝑑 𝑝 𝑑. This completes the definition.'
 const record=parserInlineMath(source,[t('Let '),m('p_d'),t(' be the perplexity. We define '),m(String.raw`\bar p=\frac{100}{D}\sum_{d=1}^{D}\frac{\hat p_d}{p_d}`),t('. This completes the definition.')],'4.test')
 assert.equal(record.maths,2);assert.equal(record.origin.parserVersion,'4.test');assert.equal(record.request,null)
 assert.equal(record.segments.map(s=>s.type==='text'?s.text:s.source).join(''),source)
 assert.ok(!record.segments.some(s=>s.confidence!==undefined))
 assert.throws(()=>validateInlineMath(record,source),/confidently/)
 assert.equal(validateInlineMath(record,source,{sourceAlignedParser:true}).maths,2)
 const protectedText=protectInlineMath(record);assert.ok(protectedText.includes('⟦DSHMATH_A⟧'));assert.equal(translatedMathSegments('令 ⟦DSHMATH_A⟧ 为困惑度，定义 ⟦DSHMATH_B⟧。',record).filter(s=>s.type==='math').length,2)
})
test('ambiguous, short, unsupported or changed context leaves the extraction unchanged',()=>{
 assert.equal(parserInlineMath('Long repeated context x with the same suffix. Long repeated context x with the same suffix.',[t('Long repeated context '),m('x'),t(' with the same suffix.')]),null)
 assert.equal(parserInlineMath('Let x equal y.',[t('Let '),m('x'),t(' equal '),m('y'),t('.')]),null)
 assert.equal(parserInlineMath('A reliable source says x is the value.',[t('Invented introduction '),m('x'),t(' is the value.')]),null)
 assert.equal(parserInlineMath('A reliable source says x is the value.',[{type:'unknown',content:'x'}]),null)
})
test('invalid LaTeX and lost source numbers are rejected but another valid formula survives',()=>{
 const source='The first expression x 12 is uncertain. The second expression y i is preserved correctly.'
 const record=parserInlineMath(source,[t('The first expression '),m('x_1'),t(' is uncertain. The second expression '),m('y_i'),t(' is preserved correctly.')])
 assert.equal(record.maths,1);assert.ok(record.segments[0].text.includes('x 12'))
 assert.equal(parserInlineMath('The expression x is invalid in this context.',[t('The expression '),m(String.raw`\href{http://x}{x}`),t(' is invalid in this context.')]),null)
})
test('an OCR substitution cannot turn a native Latin variable into a different Greek variable',()=>{
 assert.equal(parserInlineMath('The dense expert E d is evaluated separately.',[t('The dense expert '),m(String.raw`\varepsilon_d`),t(' is evaluated separately.')]),null)
 const correct=parserInlineMath('The dense expert E d is evaluated separately.',[t('The dense expert '),m(String.raw`\mathcal E_d`),t(' is evaluated separately.')])
 assert.equal(correct.maths,1)
})
test('saved user toggles override matching parser records while stale records cannot hide new source',()=>{
 const text='The expression x i is defined here.',seed=parserInlineMath(text,[t('The expression '),m('x_i'),t(' is defined here.')]),content={pages:[{blocks:[{id:'a',text,parserInlineMath:seed}]}]}
 assert.equal(contentInlineRecords(content,{a:{...seed,enabled:false}}).a.enabled,false)
 assert.equal(contentInlineRecords(content,{a:{...seed,source:'old source',enabled:false}}).a.enabled,true)
})

test('reader inline lookup skips a second document read and matches the legacy merged answer', async () => {
  const text = 'The expression x i is defined here.'
  const seed = parserInlineMath(text, [t('The expression '),m('x_i'),t(' is defined here.')])
  const content = {pages:[{blocks:[{id:'a',text,parserInlineMath:seed},{id:'b',text,parserInlineMath:seed}]}]}
  let reads = 0
  const store = Object.assign(Object.create(ReaderStore.prototype), {
    async init() {},
    async getContent() { reads++; return content },
    async getInlineMath() { return {a:{...seed,enabled:false}, removed:seed} }
  })
  const {unary} = createRpcSurface({store,ai:{},zotero:{},parser:{}})
  const sparse = await unary['inline.list']({id:'test',storedOnly:true})
  assert.equal(reads,0)
  assert.equal(sparse.storedOnly,true)
  assert.equal(sparse.blocks.b,undefined)
  const index = indexInlineRecords(content)
  const updates = inlineRecordUpdates(index, sparse.blocks, sparse.storedOnly)
  assert.deepEqual(Object.keys(updates),['a'])
  assert.equal(updates.a.enabled,false)
  const old = await unary['inline.list']({id:'test'})
  assert.equal(reads,1)
  assert.deepEqual({...index.parser,...updates},old.blocks)
  assert.deepEqual(inlineRecordUpdates(index,old.blocks,old.storedOnly === true),old.blocks)
})

test('manual math for a shorter source cannot override its joined display paragraph', () => {
  const text = 'The expression x i is defined here.'
  const manual = parserInlineMath(text, [t('The expression '),m('x_i'),t(' is defined here.')])
  const joined = text + ' The next page continues.'
  const seed = parserInlineMath(joined, [t('The expression '),m('x_i'),t(' is defined here. The next page continues.')])
  const index = indexInlineRecords({pages:[{blocks:[{id:'a',text:joined,parserInlineMath:seed}]}]})
  assert.deepEqual(inlineRecordUpdates(index,{a:{...manual,enabled:false}},true),{})
  assert.deepEqual(inlineRecordUpdates(index,{},true),{})
  assert.equal(protectInlineMath(index.parser.a),'The expression ⟦DSHMATH_A⟧ is defined here. The next page continues.')
})

const before = 'The source expression ', after = ' is shown in this paragraph.'
const parser = (src,latex) => parserInlineMath(before+src+after,[t(before),m(latex),t(after)])
const visual = (src,latex) => validateInlineMath({formulas:[{source:src,latex,confidence:.99}]},src)

test('both recognition routes reject explicit contradictory mathematics and preserve supported readings', () => {
  const cases = [
    ['x/y','\\frac{y}{x}','\\frac{x}{y}'], ['r=a/b','r=\\frac{b}{a}','r=\\frac{a}{b}'],
    ['(x+y)/(p-q)','\\frac{p-q}{x+y}','\\frac{x+y}{p-q}'],
    ['x₂','x^2','x_2'], ['x¹²','x_{12}','x^{12}'], ['x_i','x^i','x_i'],
    ['x + y','x-y','x+y'], ['x−y','y−x','x-y'], ['x=2','x=-2','x=2'],
    ['x 2','x_{20}','x_2'], ['x=2','y=2','x=2'], ['x<2','x>2','x<2'],
    ['\\frac{a}{b}','\\frac{b}{a}','a/b'], ['r = 0 . 5','r=0.55','r=0.5'],
  ]
  for (const [src,wrong,right] of cases) {
    assert.equal(parser(src,wrong),null,src+' '+wrong)
    assert.throws(()=>visual(src,wrong),undefined,src+' '+wrong)
    assert.equal(parser(src,right)?.maths,1,src+' '+right)
    assert.equal(visual(src,right).maths,1,src+' '+right)
  }
  // A flattened run cannot distinguish a subscript from a superscript.
  assert.equal(visual('x 2','x^2').maths,1)
  assert.equal(parser('x 2','x^2').maths,1)
})

test('unresolved parser candidates survive before, during and after a repair, including a paragraph with zero accepted formulas', () => {
  const prose='The source expression ', between=' should agree with the constant ', tail=' in this document.'
  const text=prose+'x/y'+between+'z₂'+tail
  const record=parserInlineMath(text,[t(prose),m('\\frac{y}{x}'),t(between),m('z_2'),t(tail)],'4',{keepUnresolved:true})
  const block={id:'p',kind:'paragraph',text,parserInlineMath:record,rect:{x:.1,y:.1,w:.4,h:.05}}
  const content={pages:[{n:1,blocks:[block]}]}
  const queue=r=>inlineMathBatchBlocks(content,{p:{record:r}}).map(b=>b.id)
  const badStart=text.indexOf('x/y')
  assert.equal(record.maths,1)
  assert.deepEqual(record.gaps,[{start:badStart,end:badStart+3}])
  const empty=validateInlineMath({formulas:[]},text)
  const noChange=combineInlineRecords(record,empty)
  assert.equal(noChange.maths,1)
  assert.deepEqual(queue(noChange),['p'])
  assert.deepEqual(queue({...noChange,enabled:false}),[])
  const repaired=combineInlineRecords(noChange,validateInlineMath({formulas:[{source:'x/y',latex:'\\frac{x}{y}',confidence:.99}]},text))
  assert.equal(repaired.maths,2)
  assert.deepEqual(repaired.gaps,[])
  assert.deepEqual(queue(repaired),[])
  assert.equal(contentInlineRecords(content,{p:repaired}).p.maths,2)
  assert.deepEqual(contentInlineRecords(content,{p:repaired}).p.gaps,[])
  assert.match(protectInlineMath(repaired),/⟦DSHMATH_A⟧.*⟦DSHMATH_B⟧/)
  const unaligned=parserInlineMath('This paragraph mentions symbol n here.',[t('Unmatched prose'),m('n'),t('near the end.')],'4',{keepUnresolved:true})
  assert.equal(unaligned.maths,0)
  assert.equal(unaligned.gaps.length,1)
  assert.deepEqual(inlineMathBatchBlocks({pages:[{n:1,blocks:[{...block,text:unaligned.source,parserInlineMath:unaligned}]}]},{}).map(b=>b.id),['p'])
})

test('reading v1 records revisits each formula independently and flags remaining evidence across regrouping', () => {
  const text='The result x/y agrees with y₂'
  const legacy={version:1,source:text,enabled:true,origin:{engine:'mineru'},segments:[
    {type:'text',text:'The result '},{type:'math',source:'x/y',latex:'\\frac{y}{x}',alignment:'unique-prose-context'},
    {type:'text',text:' agrees with '},{type:'math',source:'y₂',latex:'y_2',alignment:'unique-prose-context'}]}
  const record=readInlineRecord(legacy,text)
  assert.equal(record.version,2);assert.equal(record.maths,1)
  assert.equal(record.gaps.length,1);assert.equal(record.segments.at(-1).latex,'y_2')
  assert.equal(legacy.version,1);assert.equal(legacy.segments[1].latex,'\\frac{y}{x}')
  assert.equal(readInlineRecord(legacy,'Changed source'),null)
  const a={id:'a',kind:'paragraph',text:'The initial test compares',sourceRect:{x:.1,y:.1,w:.7,h:.02}}
  const b={id:'b',kind:'paragraph',text,parserInlineMath:record,sourceRect:{x:.1,y:.6,w:.7,h:.02}}
  const planned=applyLayoutPlan({pages:[{n:1,blocks:[a]},{n:2,blocks:[b]}]},{windows:[{groups:[['a','b']]}]})
  const joined=planned.content.pages[0].blocks[0]
  assert.equal(joined.parserInlineMath?.source,joined.text)
  const [gap]=joined.parserInlineMath.gaps
  assert.equal(joined.text.slice(gap.start,gap.end),'x/y')
})

test('plain retained text records clear mathematical omissions without tagging URL punctuation', () => {
  const text='Given x/y, let v² be the result. See https://host.test/x/y.'
  const marked=markUncoveredInlineMath(validateInlineMath({formulas:[]},text))
  assert.deepEqual(marked.gaps.map(g=>text.slice(g.start,g.end)),['x/y','v²'])
})
