import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canRefreshFailedPages, hasOnlyParagraphReviewFailures, layoutRetryPlan, runVisualLayout } from '../client-src/layout-pipeline.js'
import { applyVisionLayout, VISION_LAYOUT_VERSION } from '../client-src/vision-layout.js'
import { constrainMediaCaptions } from '../client-src/layout-captions.js'
import { CONTENT_REVISION } from '../client-src/content-revision.js'
import { layoutIssueSummary, layoutErrorText } from '../client-src/layout-issues.js'
import { createT } from '../client-src/i18n.js'
import { validateVisionPage } from '../shared/vision-contract.js'
import { visionPageNumbers } from '../client-src/vision-render.js'
import { hasScanBodyInk, restoreEmptyScanPages } from '../client-src/scan-page.js'
import { tableReadingOrder, mediaCatalog, buildMediaIndex } from '../shared/media-index.js'
import { ReaderStore } from '../host/store.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function document(count = 3) {
  return { kind: 'pdf', pageCount: count, pages: Array.from({length: count}, (_, index) => ({ n: index + 1, blocks: [{id:`p${index + 1}`,kind:'paragraph',text:`Page ${index + 1} complete paragraph.`}] })) }
}
const renderPages = async ({pageNumbers, onPage}) => { for (const n of pageNumbers) await onPage({n, candidates:[{id:`p${n}`}], imageBase64:'test'}) }

function continuedTableFixture({ printedMarker = 'Continued', changedHeader = false, interveningText = '' } = {}) {
  const cell = (id, page, text, x, y) => ({ id, page, kind:'paragraph', text, sourceRect:{ x, y, w:.1, h:.015 } })
  const makePage = (n, top, end) => {
    const header = [cell('var'+n,n,'Symbol',.15,top), cell('desc'+n,n,changedHeader && n===2 ? 'Price' : 'Description',.42,top)]
    const blocks = [...header,cell('row'+n,n,'Observation',.42,top+.04)]
    const region = { id:'table', kind:'table', bbox:[.14,top,.82,end], candidateIds:blocks.map(b=>b.id) }
    if (n===1 && printedMarker) { const more=cell('more',n,printedMarker,.6,end-.02); blocks.push(more); region.candidateIds.push(more.id) }
    if (n===1 && interveningText) blocks.push({...cell('after',n,interveningText,.25,end+.02),kind:'heading'})
    if (n===2) { blocks.push({...cell('cap',n,'Table 1. Notation.',.14,end+.01),kind:'caption'}); region.captionId='cap'; region.number='1' }
    return { source:{n,sourceBlocks:blocks,blocks}, answer:{n,regions:[region],textBlocks:blocks.filter(b=>!region.candidateIds.includes(b.id)).map(b=>({kind:b.kind,ids:[b.id]}))} }
  }
  return [makePage(1,.5,.87),makePage(2,.08,.24)]
}

test('deferred visual tables share the original caption after out-of-order replies and a single-page retry', async () => {
  const rows = continuedTableFixture()
  const doc = {id:'two-pages'}
  let broken = true, calls = []
  const api = {rpc:async method=>legacyRpc(method),stream:async(method,{pages})=>{
    assert.equal(method,'ai.visionLayout')
    const n=pages[0].n
    calls.push(n)
    return {pages:[n===1 && broken ? {n,error:'render unavailable'} : rows[n-1].answer],model:'fixture'}
  }}
  const content={pages:rows.map(row=>row.source)}
  const first=await runVisualLayout({api,doc,content,renderPages})
  assert.equal(first.complete,false)
  broken=false; calls=[]
  const repaired=await runVisualLayout({api,doc,content:first.content,retryFailed:true,renderPages})
  assert.deepEqual(calls,[1])
  assert.equal(repaired.complete,true,JSON.stringify(repaired.errors))
  const pages = repaired.content.pages
  assert.equal(pages[1].blocks.find(b=>b.id==='cap').page,2)
  const reading=tableReadingOrder(pages), all=reading.flatMap(p=>p.blocks)
  assert.equal(reading[0].blocks[0].id,'cap')
  assert.equal(all.filter(b=>b.id==='cap').length,1)
  const [entry] = mediaCatalog(buildMediaIndex(all))
  assert.deepEqual(entry.parts.map(p=>[p.page,p.captionId]),[[1,'cap'],[2,'cap']])
  const reverse=async({pageNumbers,onPage})=>{for(const n of [...pageNumbers].reverse())await onPage({n,candidates:[{id:'cell'}],imageBase64:'test'})}
  const full=await runVisualLayout({api,doc,content,renderPages:reverse})
  assert.equal(full.complete,true)
  assert.deepEqual(full.content.pages.map(p=>p.blocks),pages.map(p=>p.blocks))
  // A retry may preserve the caption ID while replacing its table's headers.
  const newRows=continuedTableFixture({changedHeader:true})
  const retryApi={...api,stream:async(method,{pages})=>({pages:[newRows[pages[0].n-1].answer]})}
  const toRetry={...full.content,visionLayoutStatus:'partial',visionLayoutErrors:[{page:2,message:'retry'}],
    pages:[pages[0],{...pages[1],sourceBlocks:newRows[1].source.sourceBlocks}]}
  const invalidated=await runVisualLayout({api:retryApi,doc,content:toRetry,retryFailed:true,renderPages})
  assert.equal(invalidated.complete,false)
  assert.ok(invalidated.errors.find(e=>e.page===1)?.brokenTableLink)
  assert.equal(invalidated.content.pages[0].blocks[0].kind,'pageFigure')
})

test('matching table headings alone, a conflicting column name, or intervening prose cannot establish a continued table', async () => {
  for (const options of [{printedMarker:false},{printedMarker:'Continued from the previous page'},
    {changedHeader:true},{interveningText:'II. Results'},{interveningText:'A new and unrelated experiment starts here.'}]) {
    const rows=continuedTableFixture(options)
    const api={rpc:async method=>legacyRpc(method),stream:async(method,{pages})=>({pages:[rows[pages[0].n-1].answer]})}
    const result=await runVisualLayout({api,doc:{id:'unrelated'},content:{pages:rows.map(r=>r.source)},renderPages})
    assert.equal(result.complete,false)
    assert.deepEqual(result.errors.map(e=>e.page),[1])
    assert.equal(result.content.pages[0].blocks[0].kind,'pageFigure')
  }
})

test('a three-page table keeps every crop with the one printed caption and a failed middle breaks the chain', async () => {
  const [first, template] = continuedTableFixture()
  const another = (n, middle) => {
    const blocks = template.source.blocks.filter(b => !middle || b.kind !== 'caption').map(b => ({
      ...b, page:n, id:b.kind === 'caption' ? b.id : b.id + '-' + n,
    }))
    if (middle) blocks.push({ id:'continued', kind:'paragraph', page:n, text:'Continued on the next page',
      sourceRect:{x:.4,y:.85,w:.2,h:.012} })
    const body = blocks.filter(b => b.kind !== 'caption')
    const region = {kind:'table', bbox:[.14,.08,.82,middle ? .88 : .24], candidateIds:body.map(b => b.id),
      ...(!middle && { captionId:'cap', number:'1' })}
    return {source:{n,sourceBlocks:blocks,blocks},answer:{n,regions:[region],
      textBlocks:blocks.filter(b=>b.kind==='caption').map(b=>({kind:'caption',ids:[b.id]}))}}
  }
  const rows = [first,another(2,true),another(3,false)], doc={id:'three-part-table'}
  let failMiddle = false
  const api = {rpc:async method=>legacyRpc(method),stream:async (method,{pages})=>{
    const n=pages[0].n
    return {pages:[failMiddle && n===2 ? {n,error:'unavailable'} : rows[n-1].answer]}
  }}
  const content = {pages:rows.map(row=>row.source)}
  const result = await runVisualLayout({api,doc,content,renderPages})
  assert.equal(result.complete,true,JSON.stringify(result.errors))
  const blocks=tableReadingOrder(result.content.pages).flatMap(p=>p.blocks)
  assert.equal(blocks[0].id,'cap')
  const [entry]=mediaCatalog(buildMediaIndex(blocks))
  assert.deepEqual(entry.parts.map(p=>p.page),[1,2,3])
  failMiddle=true
  const retry=await runVisualLayout({api,doc,renderPages,content:{...result.content,visionLayoutStatus:'partial',
    visionLayoutErrors:[{page:2,message:'retry'}]},retryFailed:true})
  assert.deepEqual(retry.errors.map(e=>e.page),[1,2])
  assert.equal(retry.content.pages[0].blocks[0].kind,'pageFigure')
})

function legacyRpc(method) {
  if (method === 'content.beginLayout') throw Object.assign(new Error('Unknown reader method'), { code: 'unknown-method' })
  return {}
}
function apiFixture(failedPages = new Set()) {
  const calls=[], saves=[]
  return { calls,saves,
    rpc: async (method,params) => { if(method === 'content.save') saves.push(structuredClone(params.content)); return legacyRpc(method) },
    stream: async (method,params) => {
      calls.push({method,params})
      if(method === 'ai.paragraphBoundaries') return {decisions:params.boundaries.map(({id})=>({id,decision:'separate'})),model:'test'}
      const n=params.pages[0].n
      await new Promise(resolve=>setTimeout(resolve, n === 1 ? 12 : 1))
      return {model:'test', pages:[failedPages.has(n) ? {n,error:'network unavailable'} : {n,regions:[],captionFixes:[],textBlocks:[{ids:[`p${n}`],kind:'paragraph'}]}]}
    },
  }
}

test('malformed layout replies save only safe format issue codes and retain individual retry', async () => {
  const api=apiFixture()
  api.stream = async (method, { pages:[{n}] }) => ({
    model:'test', pages:[{ n, error:'private excerpt', code:'vision-invalid',
      visionIssue:['incomplete', 'private issue', ['syntax'], 'constructor'][n-1] }],
  })
  const {content} = await runVisualLayout({api, doc:{id:'malformed'}, content:document(4), renderPages})
  const saved = api.saves.at(-1).visionLayoutErrors
  assert.deepEqual(saved.map(e=>e.visionIssue), ['incomplete',undefined,undefined,undefined])
  assert.doesNotMatch(JSON.stringify(saved), /private|constructor/)
  assert.deepEqual(layoutRetryPlan(content).singlePages,[1,2,3,4])
})

test('individual malformed page retry never requests other failed or pending review pages',async()=>{
  const doc={id:'individual'},bad=apiFixture(new Set([1,3,4]))
  const first=await runVisualLayout({api:bad,doc,content:document(5),renderPages})
  const content=first.content
  for (const e of content.visionLayoutErrors) {
    if (e.page===3) Object.assign(e,{code:'media-caption',stage:'validation',original:true})
    else e.code='vision-invalid'
  }
  const api=apiFixture()
  assert.deepEqual(layoutRetryPlan(content).singlePages,[1,4])
  await assert.rejects(runVisualLayout({doc,content,api,renderPages,retryFailed:true,retryPage:3}),/individual retry/)
  assert.equal(api.calls.length,0)
  const result=await runVisualLayout({doc,content,api,renderPages,retryFailed:true,retryPage:1})
  assert.deepEqual(api.calls.filter(c=>c.method==='ai.visionLayout').map(c=>c.params.pages[0].n),[1])
  assert.deepEqual(result.errors.map(e=>e.page),[3,4])
  assert.deepEqual(layoutRetryPlan(result.content).pending,[4])
  assert.equal(result.content.visionLayoutPages,3)
  assert.equal(result.complete,false)
})

test('all pages are eligible, including pages without heuristic figure hints', () => {
  assert.equal(visionPageNumbers(document(41)).length,41)
})

test('mixed layout retry skips pending captions before rendering and preserves unrelated cross-page decisions', async () => {
  const doc = { id: 'mixed' }, api = apiFixture(new Set([6]))
  const stream = api.stream
  api.stream = async (method, params) => {
    const response = await stream(method,params)
    if (method === 'ai.paragraphBoundaries') {
      for (const decision of response.decisions) if (decision.id === 'p1-p2') decision.decision = 'merge'
    }
    return response
  }
  const {content} = await runVisualLayout({api,doc,content:document(7),renderPages})
  assert.deepEqual(content.pages[0].blocks[0].continuedPages,[1,2])
  // Simulate the old on-disk format with both partial and whole-page fallbacks.
  const review = [3,4].map(page=>({page,stage:'validation',original:true,cacheOnly:true,message:'Cannot verify a unique caption for figure'}))
  content.visionLayoutPages -= 2
  content.visionLayoutErrors.unshift(...review)
  const partial = content.pages[2], original = content.pages[3]
  partial.vision = {...partial.vision,mediaContract:false,mediaFallback:true}
  partial.layoutFailed = true
  original.vision = undefined
  original.layoutFailed = true
  original.sourceBlocks = original.blocks
  original.blocks = [{kind:'pageFigure',layoutFailed:true,id:'unparsed'}]
  const plan = layoutRetryPlan(content)
  assert.deepEqual(plan.pending,[6])
  assert.deepEqual(plan.refresh,[3,4])
  assert.equal(canRefreshFailedPages(content),true)
  const run = async refreshFailed => {
    const api = apiFixture(), rendered=[], progress=[]
    const result = await runVisualLayout({api,doc,content:structuredClone(content),retryFailed:true,refreshFailed,
      onProgress:p=>progress.push(p),renderPages:async input=>{rendered.push(...input.pageNumbers);await renderPages(input)}})
    const expected = refreshFailed?[3,4]:[6]
    assert.deepEqual(rendered,expected)
    assert.ok(progress.some(p=>p.stage==='vision'&&p.done===expected.length&&p.total===expected.length))
    const images = api.calls.filter(c=>c.method==='ai.visionLayout')
    assert.deepEqual(images.map(c=>c.params.pages[0].n),expected)
    assert.ok(images.every(c=>c.params.force===refreshFailed))
    const boundaries = api.calls.flatMap(c=>c.params.boundaries??[])
    assert.ok(boundaries.every(b=>expected.includes(b.fromPage)||expected.includes(b.toPage)))
    assert.deepEqual(result.content.pages[0].blocks[0].continuedPages,[1,2])
    assert.equal(result.complete,false)
    return result
  }
  const ordinary=await run(false)
  assert.deepEqual(ordinary.errors,review)
  assert.deepEqual(ordinary.content.pages[2].blocks,partial.blocks)
  assert.equal(ordinary.content.visionLayoutPages,5)
  assert.deepEqual(layoutRetryPlan(ordinary.content).pending,[])
  const explicit=await run(true)
  assert.deepEqual(explicit.errors,content.visionLayoutErrors.slice(2))
  assert.equal(explicit.content.visionLayoutPages,6)
  const rejected=await runVisualLayout({api:apiFixture(new Set([3,4])),doc,content,retryFailed:true,refreshFailed:true,renderPages})
  const saved = structuredClone(rejected.content)
  const retained = layoutRetryPlan(saved)
  assert.deepEqual(retained.pending,[6])
  assert.deepEqual(retained.review.map(e=>e.refreshError.page),[3,4])
  assert.deepEqual(saved.pages[2].blocks,partial.blocks)
  const retry = apiFixture()
  await runVisualLayout({api:retry,doc,content:saved,retryFailed:true,renderPages})
  assert.deepEqual(retry.calls.flatMap(c=>c.params.pages?.map(y=>y.n)??[]),[6])
})

test('a caption-only checkpoint with unfinished pages resumes only the unfinished pages',async()=>{
  const source=document(3),api=apiFixture(),doc={id:'interrupted'}
  source.visionLayoutStatus='partial'
  source.visionLayoutModel='test'
  source.visionLayoutErrors=[{page:1,stage:'validation',original:true,code:'media-caption',message:'Localized message'}]
  source.pages[0].layoutFailed=true
  assert.deepEqual(layoutRetryPlan(source).pending,[2,3])
  assert.equal(canRefreshFailedPages(source),false)
  const output=await runVisualLayout({api,doc,content:source,retryFailed:true,renderPages})
  assert.deepEqual(api.calls.filter(c=>c.method==='ai.visionLayout').map(c=>c.params.pages[0].n),[2,3])
  assert.deepEqual(output.errors,source.visionLayoutErrors)
  assert.equal(output.content.visionLayoutPages,2)
})

test('a provider pause drains in-flight pages, keeps deferred body text and retries only missing pages', async () => {
  const doc = { id: 'paused' }, content = document(50)
  const api = apiFixture(), called = [], released = []
  const rpc = api.rpc, stream = api.stream
  api.rpc = async (method, data) => {
    if (method === 'ai.resumeProvider') released.push(data.task)
    return rpc(method, data)
  }
  api.stream = async (method, params) => {
    if (method !== 'ai.visionLayout') return stream(method, params)
    const n = params.pages[0].n
    called.push(n)
    if (n === 2) {
      await new Promise(resolve => setTimeout(resolve, 1))
      return { model: 'WorkBuddy', pages: [{ n, code: 'model-auth-paused', error: 'Authentication failed' }] }
    }
    await new Promise(resolve => setTimeout(resolve, 5))
    return stream(method, params)
  }
  const first = await runVisualLayout({api,doc,content,renderPages})
  assert.deepEqual(called,[1,2,3,4])
  assert.equal(first.complete,false)
  assert.equal(first.content.visionLayoutPages,3)
  assert.equal(first.errors.length,2)
  assert.equal(first.errors[1].deferredPages.length,46)
  assert.deepEqual(first.content.pages[49].blocks,content.pages[49].blocks)
  assert.deepEqual(released,[])
  api.stream = stream
  api.calls.length = 0
  const next = await runVisualLayout({api,doc,content:structuredClone(first.content),renderPages,retryFailed:true})
  assert.deepEqual(released,['vision'])
  assert.equal(next.complete,true)
  assert.deepEqual(api.calls.filter(c=>c.method==='ai.visionLayout').map(c=>c.params.pages[0].n),[2,...first.errors[1].deferredPages])
  assert.ok(api.calls.every(c=>!c.params.force))
})

test('legacy WorkBuddy gateway HTML is classified and hidden, while caption validation stays local', () => {
  const t = createT({})
  t.setLocaleOverride('zh-CN')
  const error = {page:1,stage:'vision',message:'400: workbuddy 上游失败 (http 401) <html>401 Authorization Required</html>'}
  const content = { visionLayoutErrors:[error] }
  assert.match(layoutIssueSummary(content,t),/WorkBuddy.*鉴权失败.*重试排版/)
  assert.match(layoutErrorText(error,t),/鉴权/)
  assert.doesNotMatch(layoutErrorText(error,t),/html|400:/)
  content.visionLayoutModel='WorkBuddy'
  content.visionLayoutErrors=[{page:2,stage:'vision',code:'model-auth-paused'}]
  assert.match(layoutIssueSummary(content,t),/WorkBuddy.*已暂停.*重试排版/)
  assert.doesNotMatch(layoutIssueSummary(content,t),/网页登录|OAuth/i)
  content.visionLayoutErrors=[{page:1,stage:'validation',message:'Cannot verify a unique caption for table 2'}]
  assert.match(layoutIssueSummary(content,t),/图表配注/)
  t.setLocaleOverride('en')
  assert.match(layoutIssueSummary(content,t),/caption/)
})

test('a paused paragraph review still restores later batches of cached decisions', async () => {
  const doc={id:'reviews'}, api=apiFixture()
  const base=await runVisualLayout({api,doc,content:document(12),renderPages})
  const content={...base.content,visionLayoutStatus:'partial',visionLayoutErrors:[{page:null,stage:'paragraphs',fromPage:1,toPage:2}]}
  const reads=[]
  api.stream=async (method,{boundaries,cacheOnly})=>{
    assert.equal(method,'ai.paragraphBoundaries')
    reads.push(cacheOnly)
    return {decisions:boundaries.map(({id})=>id==='p1-p2'?{id,code:'model-auth-paused',error:'Paused'}:
      {id,decision:id==='p10-p11'?'merge':'separate'})}
  }
  const next=await runVisualLayout({api,doc,content,renderPages,retryFailed:true})
  assert.deepEqual(reads,[false,true])
  assert.equal(next.errors.length,1)
  assert.match(next.content.pages[9].blocks[0].text,/Page 11/)
})

test('a cache-only page remains local after a render failure, missing service or missing cache',async()=>{
  const doc = { id:'local-only' }, api=apiFixture()
  const original = { ...document(1), visionLayoutStatus:'partial',visionLayoutModel:'test',
    visionLayoutErrors:[{ page:1,stage:'validation',message:'No text or visual regions could be verified on this page.' }] }
  const run = (content,render=renderPages)=>runVisualLayout({api,doc,content,renderPages:render,retryFailed:true})
  const unavailable = await run(original,async ({onPageError})=>onPageError(1,new Error('render timeout')))
  const requests = []
  api.stream = async (method, params) => {
    requests.push(params.cacheOnly)
    if (requests.length===1) throw Object.assign(new Error('Model unavailable'),{code:'vision-unavailable'})
    return {pages:[{n:1,code:'vision-cache-miss',error:'No cache'}]}
  }
  const failed = await run(unavailable.content)
  const next = await run(failed.content)
  assert.equal(next.errors[0].code,'vision-cache-miss')
  assert.deepEqual(requests,[true,true])
})

test('a requested fresh pass bypasses the cache for failed pages only',async()=>{
  const doc = { id: 'fresh' }, api = apiFixture(new Set([2]))
  const first = await runVisualLayout({api,doc,content:document(),renderPages})
  const retry = apiFixture()
  await runVisualLayout({api:retry,doc,content:first.content,retryFailed:true,refreshFailed:true,renderPages})
  assert.deepEqual(retry.calls.filter(c=>c.method==='ai.visionLayout').map(c=>[c.params.pages[0].n,c.params.force]),[[2,true]])
  assert.ok(retry.calls.filter(c=>c.method==='ai.paragraphBoundaries').every(c=>!c.params.force))
})

test('a partial snapshot must not offer an uncached retry for pages never attempted', async () => {
  const snapshot = { ...document(4), visionLayoutStatus:'partial',visionLayoutModel:'test',
    visionLayoutErrors:[{page:1,stage:'validation',original:true,message:'Missing caption'}] }
  assert.equal(canRefreshFailedPages(snapshot),false)
  assert.equal(canRefreshFailedPages({...snapshot,pages:[snapshot.pages[0]]}),true)
  const api=apiFixture()
  await runVisualLayout({api,doc:{id:'snapshot'},content:snapshot,retryFailed:true,refreshFailed:true,renderPages})
  assert.deepEqual(api.calls.filter(c=>c.method==='ai.visionLayout' && c.params.force).map(c=>c.params.pages[0].n),[1])
})

test('an empty cached visual reply for an inked scan preserves the full PDF page and can be retried', async () => {
  const content = { kind:'pdf', pageCount:1, pages:[{n:1, sourceBlocks:[], blocks:[]}] }
  const api = apiFixture()
  let calls = 0
  api.stream = async () => { calls++; return { pages: [{ n:1, cached:true, regions:[], textBlocks:[] }] } }
  const pixels = new Uint8Array(100 * 100)
  for (let y = 20; y < 80; y += 5) pixels.fill(1, y * 100 + 5, y * 100 + 90)
  const ink = { width:100, height:100, pixels }
  const renderPages = async ({onPage}) => onPage({ n:1, candidates:[], imageBase64:'test' }, ink)
  const result = await runVisualLayout({api, doc:{id:'scan'}, content, renderPages})
  assert.equal(result.complete, false)
  assert.equal(result.errors[0].stage, 'validation')
  assert.deepEqual(result.content.pages[0].blocks.map(b => b.kind), ['pageFigure'])
  assert.equal(result.content.pages[0].layoutFailed, true)
  assert.equal(calls, 1)
  pixels.fill(0)
  pixels.fill(1, 0, 100)
  pixels.fill(1, 98 * 100 + 45, 98 * 100 + 52)
  assert.equal(hasScanBodyInk(ink), false)
  const blank = await runVisualLayout({api, doc:{id:'scan'}, content, renderPages})
  assert.equal(blank.complete, true)
  assert.deepEqual(blank.errors, [])
  assert.equal(calls, 2)
})

test('old completed, source-less scans display the original without changing persisted success or duplicating merged paragraphs', () => {
  const content = { kind:'pdf', visionLayoutStatus:'complete', pages:[
    {n:1, blocks:[], sourceBlocks:[], width:600, height:800},
    {n:2, blocks:[], sourceBlocks:[{id:'continued', text:'source'}]},
    {n:3, blocks:[], flowBaseBlocks:[{id:'joined', text:'continued elsewhere'}]},
    {n:4, blocks:[{id:'original', kind:'pageFigure'}]},
  ] }
  const shown = restoreEmptyScanPages(content)
  assert.deepEqual(shown.pages[0].blocks[0].rect, {x:0,y:0,w:1,h:1})
  assert.equal(shown.pages[0].blocks[0].kind, 'pageFigure')
  assert.equal(shown.pages[0].layoutFailed, undefined)
  assert.equal(shown.visionLayoutStatus, 'complete')
  assert.deepEqual(content.pages[0].blocks, [])
  for (const i of [1,2,3]) assert.equal(shown.pages[i], content.pages[i])
  assert.equal(restoreEmptyScanPages(shown), shown)
})
test('disk layout cache preserves visual boxes, paragraph groups and formula data',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'reader-layout-cache-'))
  try {
    const store=new ReaderStore(dir);await store.init()
    for(const value of [{regions:[{bbox:[.1,.2,.8,.4]}],textBlocks:[{ids:['p1'],kind:'paragraph'}]}, {groups:[['p1','p2']],captions:['c1']}, {latex:'x^2'}]) {
      await store.setCachedReflow('schema-test',value)
      assert.deepEqual(await store.getCachedReflow('schema-test'),value)
    }
  } finally {await rm(dir,{recursive:true,force:true})}
})
test('visual calls are bounded and ready boundaries are reviewed while an unrelated page is still running', { timeout: 3000 }, async () => {
  const api = apiFixture()
  const content = document(7)
  const original = api.stream
  let releasePageOne, releaseFirstWave, seeReview
  const pageOne = new Promise(resolve => { releasePageOne = resolve })
  const firstWave = new Promise(resolve => { releaseFirstWave = resolve })
  const earlyReview = new Promise(resolve => { seeReview = resolve })
  let active = 0, peak = 0
  api.stream = async (method, params) => {
    if (method === 'ai.paragraphBoundaries') {
      if (params.boundaries.some(boundary => boundary.id === 'p2-p3')) seeReview(api.saves.at(-1))
      return original(method, params)
    }
    active++
    peak = Math.max(peak, active)
    if (active === 4) releaseFirstWave()
    try {
      await firstWave
      if (params.pages[0].n === 1) await pageOne
      return await original(method, params)
    } finally {
      active--
    }
  }
  const run = runVisualLayout({ api, doc: { id: 'doc' }, content, renderPages })
  const snapshot = await earlyReview
  releasePageOne()
  const result = await run
  assert.equal(peak, 4)
  assert.equal(snapshot.pages[0].vision, undefined)
  assert.ok(snapshot.pages[1].vision && snapshot.pages[2].vision)
  assert.equal(result.complete, true)
  assert.ok(result.content.pages.every(page => page.vision.version === VISION_LAYOUT_VERSION))
  assert.deepEqual(result.content.pages.map(page => page.blocks[0].text), content.pages.map(page => page.blocks[0].text))
  assert.equal(api.calls.filter(call => call.method === 'ai.visionLayout' && call.params.pages.length === 1).length, content.pages.length)
})
test('failed pages are never complete, and retry requests only unfinished pages',async()=>{
  const failed=new Set([2]);const api=apiFixture(failed)
  const first=await runVisualLayout({api,doc:{id:'doc'},content:document(5),renderPages})
  assert.equal(first.complete,false);assert.equal(first.content.visionLayoutStatus,'partial')
  assert.equal(first.content.pages[1].vision,undefined)
  const reviewed = api.calls.filter(call => call.method === 'ai.paragraphBoundaries').flatMap(call => call.params.boundaries.map(({ id }) => id))
  assert.deepEqual(reviewed.sort(), ['p3-p4', 'p4-p5'])
  failed.clear();api.calls.length=0
  const second=await runVisualLayout({api,doc:{id:'doc'},content:first.content,renderPages})
  assert.equal(second.complete,true)
  assert.deepEqual(api.calls.filter(call=>call.method==='ai.visionLayout').map(call=>call.params.pages[0].n),[2])
})
test('an individual raster failure leaves later pages eligible for layout and review', async () => {
  const api = apiFixture()
  const result = await runVisualLayout({ api, doc: { id: 'doc' }, content: document(4), renderPages: async ({ pageNumbers, onPage, onPageError }) => {
    for (const n of pageNumbers) {
      if (n === 2) onPageError(n, new Error('Raster failed'))
      else await onPage({ n })
    }
  } })
  assert.equal(result.complete, false)
  assert.deepEqual(result.errors.map(({ page, stage, message }) => ({ page, stage, message })), [{ page: 2, stage: 'render', message: 'Raster failed' }])
  assert.deepEqual(api.calls.filter(call => call.method === 'ai.paragraphBoundaries').flatMap(call => call.params.boundaries.map(({ id }) => id)), ['p3-p4'])
  assert.equal(result.content.visionLayoutPages, 3)
})
test('a failed page write is reported separately from a model failure',async()=>{
  const api=apiFixture(new Set([3]))
  const rpc=api.rpc
  api.rpc=async(method,params)=>{
    if(method==='content.save' && params.content.pages[1].vision)throw new Error('write failed')
    return rpc(method,params)
  }
  const timings=[]
  const result=await runVisualLayout({api,doc:{id:'doc'},content:document(3),renderPages,onPageTiming:timing=>timings.push(timing)})
  assert.deepEqual(result.errors.map(({page,stage})=>[page,stage]),[[2,'save'],[3,'vision']])
  assert.deepEqual(timings.sort((a,b)=>a.page-b.page).map(t=>t.outcome),['ok','save','vision'])
  assert.ok(timings.every(t=>t.requestMs>=0 && t.queueMs>=0))
})

test('page checkpoints carry one page and current indexes; the completed document is saved once', async () => {
  const api = apiFixture(), content = document(3)
  content[CONTENT_REVISION] = 'existing-revision'
  content.toc = [{id:'pdf-toc-1',title:'Source heading',level:1,blockId:'p1',page:1}]
  content.pages[0].blocks[0].kind = 'heading'
  content.pages[0].blocks[0].text = 'Source heading'
  content.pages[0].blocks[0].level = 1
  content.pages[0].vision = content.pages[1].vision = { version: VISION_LAYOUT_VERSION }
  // An earlier layout wrapped these two pages into a single paragraph.
  const original = content.pages[1].blocks
  content.pages[1].flowBaseBlocks = original
  content.pages[1].blocks = [{ ...original[0], text: 'old merged text', continuedPages: [2,3] }]
  const writes = [], visible = []
  api.rpc = async (method, params) => {
    if (method === 'content.beginLayout') {
      assert.equal(params.expectedRevision, 'existing-revision')
      return { runId: 'session' }
    }
    if (method === 'content.saveLayoutPage' || method === 'content.save') writes.push({method,params})
    if (method === 'content.saveLayoutPage') return { ok: true, revision: 'checkpoint-revision' }
    return {}
  }
  const result = await runVisualLayout({ api, doc:{id:'doc'}, content, renderPages, onContent: value => visible.push(value) })
  assert.equal(result.complete,true)
  assert.deepEqual(writes.map(w=>w.method),['content.saveLayoutPage','content.save'])
  const checkpoint = writes[0].params
  assert.equal(checkpoint.page.n,3)
  assert.ok(!('content' in checkpoint) && !('pages' in checkpoint.meta))
  assert.equal(checkpoint.runId,'session')
  assert.deepEqual(checkpoint.meta.toc,content.toc)
  assert.deepEqual(checkpoint.meta.figurePages,[])
  assert.equal(visible[0].pages[0],content.pages[0], 'other page objects are reused')
  assert.equal(visible[0].pages[1].blocks,original)
  assert.equal(visible[0].pages[1].flowBaseBlocks,undefined)
  assert.equal(visible[0][CONTENT_REVISION],'checkpoint-revision')
  assert.equal(writes[1].params.runId,'session')
  assert.ok(!JSON.stringify(writes).includes('checkpoint-revision'))
})

test('lost acknowledgements and generation conflicts stop work before any full snapshot can overwrite it', async () => {
  for (const code of ['network','layout-conflict','bad-response']) {
    const api = apiFixture(), calls = []
    api.rpc = async method => {
      calls.push(method)
      if(method === 'content.beginLayout')return {runId:'new-protocol'}
      if(method === 'content.saveLayoutPage')throw Object.assign(new Error(code),{code})
      return {}
    }
    await assert.rejects(runVisualLayout({api, doc:{id:'doc'},content:document(7),renderPages}),{code})
    assert.equal(calls.filter(m=>m==='content.saveLayoutPage').length,1)
    assert.ok(!calls.includes('content.save'))
    assert.ok(api.calls.filter(c=>c.method==='ai.visionLayout').length<=4)
  }
})

test('capability negotiation only falls back when an older Host explicitly lacks the new method', async () => {
  for (const value of [Object.assign(new Error('offline'),{code:'network'}),{}]) {
    const api=apiFixture()
    api.rpc=async method=>{
      if(method==='content.beginLayout'){
        if(value instanceof Error)throw value
        return value
      }
      assert.notEqual(method,'content.save')
      return {}
    }
    await assert.rejects(runVisualLayout({api,doc:{id:'doc'},content:document(),renderPages}))
    assert.equal(api.calls.length,0)
  }
})
test('retrying an incomplete boundary review keeps all visual pages and joins approved fragments in order', async () => {
  const api = apiFixture(), doc = { id: 'doc' }, content = document(4)
  const original = api.stream
  let missing = true
  api.stream = async (method, params) => {
    if (method !== 'ai.paragraphBoundaries') return original(method, params)
    return { model: 'test', decisions: params.boundaries.flatMap(({ id }) => {
      if (id === 'p2-p3' && missing) return []
      return [{ id, decision: id === 'p3-p4' ? 'uncertain' : 'merge' }]
    }) }
  }
  const first = await runVisualLayout({ api, doc, content, renderPages })
  assert.equal(hasOnlyParagraphReviewFailures(first.content), true)
  assert.deepEqual(first.errors.map(({ page, fromPage, toPage }) => ({ page, fromPage, toPage })), [{ page: null, fromPage: 2, toPage: 3 }])
  assert.deepEqual(first.content.pages[0].blocks[0].continuedPages, [1, 2])
  assert.deepEqual(first.content.pages.map(page => Boolean(page.vision)), [true, true, true, true])
  missing = false
  api.calls.length = 0
  const second = await runVisualLayout({ api, doc, content: first.content, retryFailed: true, renderPages })
  assert.equal(second.complete, true)
  assert.equal(api.calls.length, 0, 'no visual model is called again')
  const paragraph = second.content.pages[0].blocks[0]
  assert.equal(paragraph.text, content.pages.slice(0, 3).map(page => page.blocks[0].text).join(' '))
  assert.deepEqual(paragraph.sourceIds, ['p1', 'p2', 'p3'])
  assert.deepEqual(paragraph.continuedPages, [1, 2, 3])
  assert.equal(second.content.pages[3].blocks[0].id, 'p4')
})
test('cancelling during a boundary review keeps saved visual pages and ignores a late decision', async () => {
  const api = apiFixture()
  const original = api.stream
  const controller = new AbortController()
  api.stream = async (method, params, handlers, signal) => {
    if (method !== 'ai.paragraphBoundaries') return original(method, params)
    assert.equal(signal.aborted, false)
    controller.abort()
    assert.equal(signal.aborted, true)
    return { decisions: [{ id: 'p1-p2', decision: 'merge' }] }
  }
  await assert.rejects(runVisualLayout({ api, doc: { id: 'doc' }, content: document(2), renderPages, signal: controller.signal }), /Layout cancelled/)
  assert.ok(api.saves.at(-1).pages.every(page => page.vision))
  assert.ok(api.saves.every(content => content.visionLayoutStatus === 'partial'))
  assert.equal(api.saves.at(-1).pages[0].blocks[0].continuedPages, undefined)
})
test('explicit visual retry retains the prior route and only requests failed pages',async()=>{
  const failed=new Set([2]),api=apiFixture(failed),doc={id:'doc'}
  const first=await runVisualLayout({api,doc,content:document(3),renderPages})
  const rpc=api.rpc
  api.rpc=(method,params)=>method==='parser.status'?Promise.resolve({engine:'auto',available:true}):rpc(method,params)
  failed.clear()
  api.calls.length=0
  const second=await runVisualLayout({api,doc,content:first.content,renderPages,retryFailed:true})
  assert.equal(second.complete,true)
  assert.deepEqual(api.calls.filter(call=>call.method==='ai.visionLayout').map(call=>call.params.pages[0].n),[2])
  assert.deepEqual(second.content.pages[0].vision,first.content.pages[0].vision)
  assert.deepEqual(second.content.pages[2].vision,first.content.pages[2].vision)
})
test('forced rebuild bypasses both visual and paragraph caches',async()=>{
  const api=apiFixture();const first=await runVisualLayout({api,doc:{id:'doc'},content:document(2),renderPages})
  api.calls.length=0
  await runVisualLayout({api,doc:{id:'doc'},content:first.content,renderPages,force:true})
  assert.equal(api.calls.filter(call=>call.method==='ai.visionLayout').length,2)
  assert.ok(api.calls.every(call=>call.params.force===true))
})
test('multiple figures get distinct blocks, intact captions and stable repeat results',()=>{
  const content={pages:[{n:1,sourceBlocks:[
    {id:'a',kind:'paragraph',text:'Diagram A',sourceRect:{x:.1,y:.1,w:.3,h:.1}},
    {id:'ca',kind:'caption',text:'Figure 1 caption'},
    {id:'b',kind:'paragraph',text:'Diagram B',sourceRect:{x:.1,y:.5,w:.3,h:.1}},
    {id:'cb',kind:'caption',text:'Figure 2 caption'},
    {id:'prose',kind:'paragraph',text:'The results are discussed here.'},
  ],blocks:[]}]}
  const answer={pages:[{n:1,regions:[{kind:'figure',candidateIds:['a'],captionId:'ca',bbox:[.09,.09,.41,.21]}, {kind:'figure',candidateIds:['b'],captionId:'cb',bbox:[.09,.49,.41,.61]}]}]}
  const first=applyVisionLayout(content,answer).content
  const second=applyVisionLayout(first,answer).content
  assert.equal(first.pages[0].blocks.filter(block=>block.kind==='figure').length,2)
  assert.equal(new Set(first.pages[0].blocks.map(block=>block.id)).size,first.pages[0].blocks.length)
  assert.deepEqual(first.pages[0].blocks.map(block=>[block.id,block.text]),second.pages[0].blocks.map(block=>[block.id,block.text]))
  assert.ok(first.pages[0].blocks.some(block=>block.id==='prose'))
  assert.deepEqual(first.pages[0].blocks.filter(block=>block.kind==='caption').map(block=>block.text),['Figure 1 caption','Figure 2 caption'])
})
test('unparseable, wrong-page and unreliable answers are rejected before caching',()=>{
  assert.throws(()=>validateVisionPage(null,{n:1,candidates:[]}))
  assert.throws(()=>validateVisionPage({page:2,regions:[]},{n:1,candidates:[]}))
  assert.throws(()=>validateVisionPage({page:1,regions:[{kind:'figure',bbox:[.1,.1,.8,.8],confidence:.2}]},{n:1,candidates:[]}))
  assert.deepEqual(validateVisionPage({page:1,regions:[]},{n:1,candidates:[]}).regions,[],'a valid empty page is allowed')
})

test('a text line cannot be cached as both equation ink and standalone prose',()=>{
  assert.throws(()=>validateVisionPage({page:1,regions:[{kind:'formula',bbox:[.1,.2,.9,.3],candidateIds:['eq']}],textBlocks:[{ids:['eq'],kind:'paragraph'}]}, {n:1,candidates:[{id:'eq'}]}), error=>error.code==='vision-ownership')
})

test('omitting paragraph continuation lines is not a complete visual page',()=>{
  assert.throws(()=>validateVisionPage({page:1,regions:[],textBlocks:[{ids:['head'],kind:'heading'}]}, {n:1,candidates:[{id:'head'},{id:'continuation'}]}),error=>error.code==='vision-ownership')
})

test('a prose introduction ending in a colon must remain outside an equation image',()=>{
  assert.throws(()=>validateVisionPage({page:1,regions:[{kind:'formula',bbox:[.1,.2,.9,.3],candidateIds:['intro','eq']}],textBlocks:[]}, {n:1,candidates:[{id:'intro',text:'The following terms:'},{id:'eq',text:'x = y'}]}),error=>error.code==='vision-ownership')
})

test('legacy paragraph groups have the same protected text ownership as textBlocks',()=>{
  const intro={id:'intro',kind:'paragraph',text:'The following terms:',sourceRect:{x:.1,y:.2,w:.3,h:.02}}
  const continuation={id:'rest',kind:'paragraph',text:'continued prose',sourceRect:{x:.1,y:.1,w:.2,h:.02}}
  const eq={id:'eq',kind:'paragraph',text:'x = y',sourceRect:{x:.4,y:.23,w:.2,h:.02}}
  const result=applyVisionLayout({pages:[{n:1,sourceBlocks:[intro,continuation,eq],blocks:[]}]},{pages:[{n:1,regions:[{kind:'formula',bbox:[.05,.19,.95,.27],candidateIds:['eq']}],paragraphs:[['rest','intro']]}]})
  const formula=result.content.pages[0].blocks.find(block=>block.kind==='formula')
  assert.ok(!formula.sourceIds.includes('intro'))
  assert.ok(formula.exclusionRects.some(rect=>rect.x===intro.sourceRect.x&&rect.y===intro.sourceRect.y))
  assert.throws(()=>validateVisionPage({regions:[{kind:'formula',bbox:[.1,.2,.9,.3],candidateIds:['eq']}],paragraphs:[['eq','rest']]},{n:1,candidates:[eq,continuation]}),error=>error.code==='vision-ownership')
})

test('an explicit caption demotion is classified prose and is protected from image consumption',()=>{
  const body={id:'body',kind:'caption',text:'Table 1 gives the model sizes.',sourceRect:{x:.1,y:.2,w:.3,h:.02}}
  const eq={id:'eq',kind:'paragraph',text:'x = y',sourceRect:{x:.4,y:.23,w:.2,h:.02}}
  const value=validateVisionPage({page:1,regions:[{kind:'formula',bbox:[.05,.19,.95,.27],candidateIds:['eq']}],captionFixes:[{id:'body',kind:'paragraph'}]},{n:1,candidates:[body,eq]})
  const result=applyVisionLayout({pages:[{n:1,sourceBlocks:[body,eq],blocks:[]}]},{pages:[{n:1,...value}]})
  assert.equal(result.content.pages[0].blocks.find(block=>block.id==='body').kind,'paragraph')
  assert.ok(!result.content.pages[0].blocks.find(block=>block.kind==='formula').sourceIds.includes('body'))
})
test('an AI-owned legend outside an approximate box is covered and not duplicated as prose',()=>{
  const sourceBlocks=[{id:'legend',kind:'paragraph',text:'Legend A',sourceRect:{x:.2,y:.51,w:.3,h:.02}},{id:'body',kind:'paragraph',text:'Body remains selectable.'}]
  const result=applyVisionLayout({pages:[{n:1,sourceBlocks,blocks:sourceBlocks}]},{pages:[{n:1,regions:[{kind:'figure',candidateIds:['legend'],bbox:[.1,.1,.9,.5]}],textBlocks:[{ids:['body'],kind:'paragraph'}]}]})
  const image=result.content.pages[0].blocks.find(block=>block.kind==='figure')
  assert.ok(image.rect.y+image.rect.h>=.53)
  assert.ok(!result.content.pages[0].blocks.some(block=>block.id==='legend'&&block.kind==='paragraph'))
  assert.equal(result.content.pages[0].blocks.find(block=>block.id==='body').text,'Body remains selectable.')
})

const fromBox = ([x, y, right, bottom]) => ({ x, y, w: right - x, h: bottom - y })
function interruptedDocument() {
  const block = (page, id, text, bbox, kind = 'paragraph') => ({ page, id, text, kind, sourceRect: fromBox(bbox) })
  return { kind: 'pdf', pages: [
    { n: 1, blocks: [
      block(1, 'a', 'The sensor measures', [.1, .17, .8, .19]),
      block(1, 'cf', 'Figure 1: Two synchronized traces.', [.1, .24, .8, .26], 'caption'),
      block(1, 'b', 'motion around the station and', [.1, .53, .8, .55]),
      block(1, 'pn', '1', [.48, .96, .50, .98]),
    ] },
    { n: 2, blocks: [
      block(2, 'ct', 'TABLE II: Accuracy by sensor.', [.1, .46, .8, .48], 'caption'),
      block(2, 'c', 'reports every event to the monitor.', [.1, .72, .8, .74]),
      block(2, 'h', '2. Results', [.1, .77, .5, .80], 'heading'),
      block(2, 'd', 'The separate results are reported below.', [.1, .84, .8, .86]),
    ] },
  ] }
}

for (const engine of ['mineru', 'vision']) test(engine + ' publishes one caption per object and one complete paragraph across pages and floats', async () => {
  const content = interruptedDocument()
  const [a, cf, b, pn] = content.pages[0].blocks
  const [ct, c, h, d] = content.pages[1].blocks
  const left = [.11, .30, .43, .48], right = [.48, .30, .84, .48], table = [.11, .20, .83, .43], algo = [.11, .53, .83, .67]
  const region = (kind, bbox, captionId) => ({ kind, bbox, captionId, candidateIds: [] })
  const asBox = ({ x, y, w, h }) => [x, y, x + w, y + h]
  const item = (block, type, index) => ({ type, index, bbox: asBox(block.sourceRect), content: block.text })
  const middle = { pages: [
    { page_idx: 0, blocks: [item(a, 'text', 0),
      { type: 'image', index: 1, bbox: left, content: [{ type: 'image_body', bbox: left }, item(cf, 'image_caption', 2)] },
      { type: 'image', index: 3, bbox: right, content: [{ type: 'image_body', bbox: right }] },
      item(b, 'text', 4), item(pn, 'page_number', 5)] },
    { page_idx: 1, blocks: [{ type: 'table', index: 0, bbox: table, content: [{ type: 'table_body', bbox: table }, item(ct, 'table_caption', 1)] },
      { type: 'code', sub_type: 'algorithm', index: 2, bbox: algo }, item(c, 'text', 3), item(h, 'paragraph_title', 4), item(d, 'text', 5)] },
  ] }
  const replies = [
    { n: 1, regions: [region('figure', left, 'cf'), region('figure', right, 'cf')], textBlocks: [a, cf, b, pn].map(block => ({ kind: block.kind, ids: [block.id] })) },
    { n: 2, regions: [region('table', table, null), region('algorithm', algo)], textBlocks: [ct, c, h, d].map(block => ({ kind: block.kind, ids: [block.id] })) },
  ]
  const calls = []
  const api = {
    rpc: async method => method === 'parser.status' ? { engine } : legacyRpc(method),
    stream: async (method, params) => {
      calls.push(method)
      if (method === 'parser.parse') return { middle }
      if (method === 'ai.visionLayout') return { pages: [replies[params.pages[0].n - 1]], model: 'test' }
      throw new Error(`Unexpected call for a clear continuation: ${method}`)
    },
  }
  const renderInkPages = async ({ onPage }) => onPage(1, { width: 100, height: 100, pixels: new Uint8Array(10000) })
  const result = await runVisualLayout({ api, doc: { id: 'contract' }, content, renderPages, renderInkPages })
  assert.equal(result.complete, true, JSON.stringify(result.errors))
  const [first, second] = result.content.pages.map(page => page.blocks)
  assert.equal(first[0].text, 'The sensor measures motion around the station and reports every event to the monitor.')
  assert.deepEqual(first[0].continuedPages, [1, 2])
  assert.deepEqual(first[0].sourceIds, ['a', 'b', 'c'])
  assert.deepEqual(first.map(block => block.kind), ['paragraph', 'figure', 'caption'])
  assert.equal(first[1].captionId, 'cf')
  assert.equal(first[1].visionRect.w, .84 - .11)
  assert.deepEqual(second.map(block => block.structure ?? block.kind), ['caption', 'table', 'algorithm', 'heading', 'paragraph'])
  assert.equal(second[1].captionId, 'ct')
  assert.equal(second[1].number, 'II')
  assert.equal(second.at(-1).text, d.text)
  assert.deepEqual(calls, engine === 'mineru' ? ['parser.parse'] : ['ai.visionLayout', 'ai.visionLayout'])
  const retry = await runVisualLayout({ api, doc: { id: 'contract' }, content: result.content, force: true, renderPages, renderInkPages })
  assert.deepEqual(retry.content.pages.map(page => page.blocks), [first, second])
})

test('an uncaptioned crop keeps its original page until a distinct fresh pass is requested', async () => {
  const source = { id: 'ref', kind: 'caption', text: 'Figure 1 shows the readings.', sourceRect: fromBox([.12, .44, .8, .47]) }
  const content = { pages: [{ n: 1, blocks: [source], sourceBlocks: [source] }] }
  const calls = []
  let corrected = false
  const api = {
    rpc: async method => legacyRpc(method),
    stream: async (method, params) => {
      calls.push(params.force)
      const caption = { ...source, id: 'caption', text: 'Figure 1. Readings by time.' }
      return { pages: [{ n: 1, sourceBlocks: corrected ? [source, caption] : [source], regions: [
        { kind: 'figure', bbox: [.1, .14, .85, .43], captionId: corrected ? 'caption' : 'ref', number: '1' },
      ], textBlocks: corrected ? [{ ids: ['caption'], kind: 'caption' }] : [], captionFixes: [{ id: 'ref', kind: 'paragraph' }] }] }
    },
  }
  const doc = { id: 'caption-retry' }
  const first = await runVisualLayout({ api, doc, content, renderPages })
  assert.equal(first.complete, false)
  assert.equal(first.content.pages[0].blocks[0].kind, 'pageFigure')
  assert.deepEqual(first.content.pages[0].sourceBlocks, [source])
  assert.match(first.errors[0].message, /unique caption/)
  corrected = true
  const skipped = await runVisualLayout({api,doc,content:first.content,retryFailed:true,
    renderPages:async()=>assert.fail('a page awaiting review must not be rendered on ordinary retry')})
  assert.equal(skipped.content,first.content)
  assert.deepEqual(calls,[false])
  const next = await runVisualLayout({ api, doc, content: first.content, retryFailed: true, refreshFailed: true, renderPages })
  assert.equal(next.complete, true, JSON.stringify(next.errors))
  assert.deepEqual(calls, [false, true])
  assert.equal(next.content.pages[0].blocks.find(block => block.id === 'ref').kind, 'paragraph')
})

test('omitting a crop cannot silently turn its native caption into a paragraph', () => {
  const page = { n: 1, blocks: [{ id: 'cap', kind: 'caption', text: 'Figure 2. A set of measurements.' }] }
  const result = constrainMediaCaptions(page, { n: 1, regions: [], textBlocks: [{ ids: ['cap'], kind: 'paragraph' }] })
  assert.match(result.error, /figure for its caption 2/)
  assert.equal(result.original, true)
})

test('an algorithm caption is independent of the figure and table contract', () => {
  const page = { n: 1, blocks: [{ id: 'cap', kind: 'caption', text: 'Algorithm 1. Monitoring and recovery.' }] }
  const result = constrainMediaCaptions(page, { n: 1, regions: [{ kind: 'algorithm', bbox: [.1, .1, .9, .4], captionId: 'cap' }],
    textBlocks: [{ ids: ['cap'], kind: 'caption', captionKind: 'algorithm' }] })
  assert.equal(result.error, undefined)
  assert.equal(result.regions[0].captionId, 'cap')
})

test('shared reconciliation separates stacked multipanel figures even when a model claims the preceding caption', () => {
  const source = (id, text, bbox) => ({ id, text, kind: 'paragraph', sourceRect: fromBox(bbox) })
  const page = { n: 1, blocks: [
    source('a', '(a) First measurement', [.20, .215, .37, .230]),
    source('b', '(b) Second measurement', [.61, .215, .80, .230]),
    source('cap1', 'Figure 6. Measurements by group.', [.20, .252, .80, .265]),
    source('c', '(a) First calibration', [.20, .455, .37, .470]),
    source('d', '(b) Second calibration', [.61, .455, .80, .470]),
    source('cap2', 'Figure 7. Calibrations by group.', [.20, .492, .80, .505]),
  ] }
  const region = (bbox, captionId, number) => ({ kind: 'figure', bbox, captionId, number })
  const answer = constrainMediaCaptions(page, {
    n: 1,
    textBlocks: [{ kind: 'caption', ids: ['a', 'b', 'cap1', 'c', 'd', 'cap2'] }],
    regions: [
      region([.12, .09, .46, .21], 'a'), region([.53, .09, .89, .21], 'b'),
      region([.12, .29, .46, .45], 'cap1', '6'), region([.53, .29, .89, .45], 'd'),
    ],
  }, { width: 10, height: 10, pixels: new Uint8Array(100) })
  assert.equal(answer.error, undefined)
  assert.deepEqual(answer.regions.map(r => [r.captionId, r.number, r.candidateIds]), [['cap1', '6', ['a', 'b']], ['cap2', '7', ['c', 'd']]])
  const [first, firstCaption, second, secondCaption] = applyVisionLayout({ pages: [page] }, { pages: [answer] }).content.pages[0].blocks
  assert.equal(firstCaption.id, first.captionId)
  assert.equal(secondCaption.id, second.captionId)
  assert.equal(firstCaption.text, 'Figure 6. Measurements by group.')
  assert.equal(secondCaption.text, 'Figure 7. Calibrations by group.')
  assert.ok(first.cropRect.y + first.cropRect.h < second.cropRect.y)
})
