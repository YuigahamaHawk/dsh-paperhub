import assert from 'node:assert/strict'
import { applyLayoutPlan, buildLayoutWindows, paragraphBoundaries } from '../client-src/layout-plan.js'
import { applyVisionLayout } from '../client-src/vision-layout.js'
import { mineruLayout } from '../shared/mineru-layout.js'

const results = []
function test(name, fn) {
  try {
    fn()
    results.push({ name, ok: true })
    console.log(`  ok  ${name}`)
  } catch (error) {
    results.push({ name, ok: false })
    console.error(`FAIL  ${name}: ${error?.message ?? error}`)
  }
}

function doc() {
  return {
    pages: [
      { n: 1, blocks: [{ id: 'p1b1', kind: 'paragraph', text: 'A separate preceding paragraph.' }, { id: 'p1b0', kind: 'paragraph', text: 'First half of a paragraph' }] },
      { n: 2, blocks: [{ id: 'p2b0', kind: 'paragraph', text: 'continues here and ends.' }, { id: 'p2b1', kind: 'caption', text: 'Figure 1 A caption.' }] },
    ],
  }
}

test('windows overlap so a boundary paragraph is fully visible', () => {
  const pages = Array.from({ length: 10 }, (_, index) => ({ n: index + 1, blocks: [{ id: `p${index + 1}b0`, kind: 'paragraph', text: `page ${index + 1}` }] }))
  const windows = buildLayoutWindows({ pages }, { size: 6, stride: 4 })
  assert.equal(windows.length, 2)
  assert.equal(windows[0].pages[0].n, 1)
  assert.equal(windows[1].pages[0].n, 5)
  assert.equal(windows[1].pages[windows[1].pages.length - 1].n, 10)
})

test('cross-page group merges text and keeps the first id', () => {
  const result = applyLayoutPlan(doc(), { windows: [{ groups: [['p1b0', 'p2b0']], captions: [] }] })
  assert.equal(result.merged, 1)
  assert.equal(result.content.pages[0].blocks[1].id, 'p1b0')
  assert.equal(result.content.pages[0].blocks[1].text, 'First half of a paragraph continues here and ends.')
  assert.equal(result.content.pages[1].blocks.length, 1)
})

test('same-page group with a finished anchor is rejected', () => {
  const base = {
    pages: [
      {
        n: 1,
        blocks: [
          { id: 'p1b0', kind: 'paragraph', text: 'A complete first paragraph.' },
          { id: 'p1b1', kind: 'paragraph', text: 'A separate second paragraph.' },
        ],
      },
    ],
  }
  const result = applyLayoutPlan(base, { windows: [{ groups: [['p1b0', 'p1b1']], captions: [] }] })
  assert.equal(result.merged, 0)
  assert.equal(result.content.pages[0].blocks.length, 2)
})

test('captions are labelled but invalid ids are ignored', () => {
  const result = applyLayoutPlan(doc(), { windows: [{ groups: [['p1b0', 'ghost', 'p2b0']], captions: ['p2b1', 'ghost'] }] })
  assert.equal(result.merged, 1)
  assert.equal(result.captions, 1)
  assert.equal(result.content.pages[1].blocks.find((block) => block.id === 'p2b1').kind, 'caption')
})

test('demotes a body sentence that starts with a figure reference', () => {
  const base = { pages: [{ n: 10, blocks: [{ id: 'b7', kind: 'caption', text: 'Figure 3 reports decode throughput and mean TTFT.' }, { id: 'b8', kind: 'paragraph', text: 'Decode throughput.' }] }] }
  const result = applyLayoutPlan(base, { windows: [{ groups: [], captions: [], demoteCaptions: ['b7'] }] })
  assert.equal(result.content.pages[0].blocks[0].kind, 'paragraph')
  assert.equal(result.captions, 0)
})

test('same-page group with an open anchor is allowed, finished anchors are not', () => {
  const base = {
    pages: [
      {
        n: 3,
        blocks: [
          { id: 'a', kind: 'paragraph', text: 'The value is' },
          { id: 'b', kind: 'paragraph', text: 'controlled by a hyperparameter.' },
          { id: 'c', kind: 'paragraph', text: 'A finished paragraph.' },
          { id: 'd', kind: 'paragraph', text: 'Another paragraph.' },
        ],
      },
    ],
  }
  const open = applyLayoutPlan(base, { windows: [{ groups: [['a', 'b']], captions: [] }] })
  assert.equal(open.merged, 1)
  const closed = applyLayoutPlan(base, { windows: [{ groups: [['c', 'd']], captions: [] }] })
  assert.equal(closed.merged, 0)
})

test('hyphenated continuation joins without a duplicate hyphen', () => {
  const base = { pages: [{ n: 1, blocks: [{ id: 'a', kind: 'paragraph', text: 'inter-' }] }, { n: 2, blocks: [{ id: 'b', kind: 'paragraph', text: 'national text.' }] }] }
  const result = applyLayoutPlan(base, { windows: [{ groups: [['a', 'b']], captions: [] }] })
  assert.equal(result.content.pages[0].blocks[0].text, 'international text.')
})

test('rejects a plan that skips over real body text or jumps a failed page', () => {
  const base = doc()
  base.pages[0].blocks.reverse()
  const plan = { windows: [{ groups: [['p1b0', 'p2b0']] }] }
  assert.equal(applyLayoutPlan(base, plan, { inferContinuations: true }).merged, 0)
  base.pages[0].blocks.pop()
  base.pages.splice(1, 0, { n: 2, layoutFailed: true, blocks: [{ kind: 'pageFigure', id: 'unknown' }] })
  base.pages[2].n = 3
  assert.equal(applyLayoutPlan(base, plan, { inferContinuations: true }).merged, 0)
})

test('a short final line and a complete sentence can settle a clear page break without a model', () => {
  const row = (y, w, x = .1) => ({ x, y, w, h:.015 })
  const left = {id:'a', kind:'paragraph', text:'The measurements are complete.',
    sourceRects:[row(.83,.76), row(.85,.16), row(.85,.19,.27)]}
  const right = {id:'b',kind:'paragraph',text:'We now discuss the next experiment.',
    sourceRects:[row(.12,.74),row(.14,.69)]}
  const pages = (a,b) => [{n:2,blocks:[a]}, {n:3,blocks:[b]}]
  const review = (a,b) => paragraphBoundaries(pages(a,b),new Set())
  assert.deepEqual(review(left,right),[])
  assert.deepEqual(review({...left,text:'He said “Select option X.”'},right),[])
  assert.deepEqual(review({...left,text:'测量已经完成。'},{...right,text:'下一组实验开始了。'}),[])
  for (const a of [
    {...left,text:'Previous studies by Dr.'}, {...left,text:'The comparison was performed in the U.S.'},
    {...left,sourceRects:[row(.83,.76),row(.85,.72)]},
    {...left,sourceRects:[row(.83,.76),row(.85,.16),row(.85,.56,.27)]},
    {...left,sourceRects:[row(.85,.35)]},
  ]) assert.equal(review(a,right).length,1)
  for (const b of [{...right,text:'the rest of the sentence.'},{...right,sourceRects:[row(.1,.33),row(.12,.3)]},
      {...right,mineruContinuation:{from:'a',to:'b'}}]) assert.equal(review(left,b).length,1)
  const saved={continuedPages:[2,3]}
  assert.equal(paragraphBoundaries(pages(left,right),new Set(),undefined,new Map([['a',saved],['b',saved]])).length,1)
  const open = {...left,text:'One conclusion follows from'}
  const rest = {...right,text:'these measurements.'}
  const joined=applyLayoutPlan({pages:pages(open,rest)},null,{inferContinuations:true})
  assert.equal(joined.content.pages[0].blocks[0].text,'One conclusion follows from these measurements.')
})

test('an introduction above a code listing does not swallow the prose that follows the example', () => {
  const lead = {id:'lead',kind:'paragraph',text:'Run this command:',sourceRect:{x:.1,y:.6,w:.32,h:.03}}
  const box = {id:'cmd',kind:'figure',structure:'listing',sourceRect:{x:.1,y:.65,w:.36,h:.22}}
  const next = {id:'next',kind:'paragraph',text:'The output indicates a stable connection.'}
  const flow = (block, prose=next) => applyLayoutPlan({pages:[
    {n:1,blocks:[lead,block]}, {n:2,blocks:[prose]},
  ]},null,{inferContinuations:true}).content
  assert.equal(flow(box).pages[1].blocks[0].id,'next')
  assert.equal(flow({...box,sourceRect:{...box.sourceRect,x:.55}}).pages[1].blocks.length,0)
  assert.equal(flow({...box,sourceRect:{...box.sourceRect,y:.82}}).pages[1].blocks.length,0)
  assert.equal(flow(box,{...next,text:'then check the result.'}).pages[1].blocks.length,0)
})

test('boundary review follows column order and waits for intervening float pages', () => {
  const paragraph = (id, text, y) => ({ id, kind: 'paragraph', text, sourceRect: { x: .15, y, w: .32, h: .05 } })
  const pages = [
    { n: 1, blocks: [paragraph('left-column', 'Earlier text from the left column.', .82), paragraph('tail', 'The classifier uses local features.', .4)] },
    { n: 2, blocks: [{ id: 'algorithm', kind: 'algorithm' }, { id: 'caption', kind: 'caption' }] },
    { n: 3, blocks: [paragraph('head', 'It combines these features over time.', .15), paragraph('other', 'The experiment yielded these results.', .6)] },
    { n: 4, blocks: [{ id: 'heading', kind: 'heading', text: 'Another section' }, paragraph('after-heading', 'A new paragraph.', .4)] },
    { n: 5, blocks: [{ ...paragraph('indented', 'A new indented paragraph.', .15),
      sourceRects: [{ x: .17, y: .15, w: .3, h: .02 }, { x: .15, y: .18, w: .32, h: .02 }] }] },
  ]
  assert.deepEqual(paragraphBoundaries(pages, new Set([2])), [])
  assert.deepEqual(paragraphBoundaries(pages, new Set(), 1), [{
    leftId: 'tail', rightId: 'head',
    evidence: { id: 'p1-p3', fromPage: 1, toPage: 3, tail: pages[0].blocks[1].text, head: pages[2].blocks[0].text },
  }])
  assert.equal(paragraphBoundaries(pages, new Set()).length, 1)
  const result = applyLayoutPlan({ pages }, null, { inferContinuations: true, boundaryJoins: new Map([
    ['head', 'tail'], ['after-heading', 'other'], ['indented', 'after-heading'],
  ]) })
  assert.equal(result.merged, 1)
  assert.deepEqual(result.content.pages[0].blocks[1].sourceIds, ['tail', 'head'])
  assert.deepEqual(result.content.pages[0].blocks[1].continuedPages, [1, 3])
  assert.equal(result.content.pages[2].blocks[0].id, 'other')
})

test('original float geometry and source-aligned math survive regrouping and retry', () => {
  const record = (text, variable, before, after) => ({
    source: text, segments: [{ type: 'text', text: before }, { type: 'math', source: variable, latex: variable, alignment: 'unique-prose-context' }, { type: 'text', text: after }],
  })
  const a = { id: 'a', kind: 'paragraph', text: 'The variable x measures',
    sourceRect: { x: .1, y: .1, w: .7, h: .02 }, parserInlineMath: record('The variable x measures', 'x', 'The variable ', ' measures') }
  const b = { id: 'b', kind: 'paragraph', text: 'motion and y is the result.',
    sourceRect: { x: .1, y: .6, w: .7, h: .02 }, parserInlineMath: record('motion and y is the result.', 'y', 'motion and ', ' is the result.') }
  const figure = { id: 'f', kind: 'figure', structure: 'figure', visionGenerated: true, visionRect: { x: .1, y: .2, w: .7, h: .3 } }
  const base = { pages: [{ n: 1, blocks: [a, b, figure] }] }
  const first = applyLayoutPlan(base, null, { inferContinuations: true }).content
  const merged = first.pages[0].blocks[0]
  assert.equal(merged.text, a.text + ' ' + b.text)
  assert.deepEqual(merged.sourceIds, ['a', 'b'])
  assert.equal(merged.parserInlineMath.source, merged.text)
  assert.deepEqual(merged.parserInlineMath.segments.filter(segment => segment.type === 'math').map(segment => segment.source), ['x', 'y'])
  assert.deepEqual(first.pages[0].blocks[1], figure)
  assert.deepEqual(applyLayoutPlan(first, null, { inferContinuations: true }).content, first)
})

test('same-page columns join open prose locally and leave complete paragraphs and ambiguous labels alone', () => {
  const left = { id: 'left', kind: 'paragraph', text: 'The method retains', sourceRect: { x: .08, y: .79, w: .4, h: .1 } }
  const right = { id: 'right', kind: 'paragraph', text: 'all calibrated measurements.', sourceRect: { x: .53, y: .1, w: .4, h: .12 } }
  const run = (a, b, before = []) => {
    const pages = [{ n: 1, blocks: [...before, a, b] }]
    assert.deepEqual(paragraphBoundaries(pages, new Set()), [])
    return applyLayoutPlan({ pages }, null, { inferContinuations: true }).merged
  }
  assert.equal(run(left, right), 1)
  assert.equal(run({ ...left, text: 'The results were consistent.' }, { ...right, text: 'Further studies are needed.' }), 0)
  const lines = (x, y, indent = 0) => [{ x: x+indent, y, w: .38-indent, h: .015 }, { x, y: y+.025, w: .38, h: .015 }]
  assert.equal(run(
    { ...left, text: 'The model from these evaluation rounds was selected.', sourceRects: lines(.08, .79) },
    { ...right, text: 'Training epochs were empirically validated.', sourceRects: lines(.53, .1) },
    [{ id: 'before', kind: 'paragraph', text: 'Earlier material.', sourceRects: lines(.08, .6, .025) }],
  ), 0)
  assert.equal(run({ ...left, text: 'Ablation A' }, { ...right, text: 'pH measurements.' }), 0)
  assert.equal(run(left, { ...right, sourceRect: { ...right.sourceRect, y: .79 } }), 0)
  assert.equal(run(left, { ...right, sourceRect: { ...right.sourceRect, x: .08 } }), 0)
})

test('MinerU physical text hints survive recognition and bind to the retained tail on a single-page retry', () => {
  const pdf = (id, text, x, y, w) => ({ id, kind: 'paragraph', text, sourceRect: { x, y, w, h: .04 } })
  const parserBlock = (run, continues = false) => {
    const { x, y, w, h } = run.sourceRect
    return { type: 'text', bbox: [x, y, x+w, y+h], content: [{ type: 'text', content: run.text }], continues_prev: continues }
  }
  const left = pdf('left', 'Several research groups have attempted', .08, .85, .4)
  const right = pdf('right', 'to study this process in a realistic setting. This approach', .53, .1, .4)
  const symbol = pdf('symbol', '∥x', .02, .6, .02)
  const next = pdf('next', 'allows heterogeneity in the experimental conditions.', .11, .08, .75)
  const pages = [{ n: 1, blocks: [left, right, symbol] }, { n: 2, blocks: [next] }]
  const parsedPages = [{ page_idx: 0, blocks: [parserBlock(left), parserBlock(right, true)] }, { page_idx: 1, blocks: [parserBlock(next, true)] }]
  let current = { pages }
  for (const i of [0, 1]) {
    const layout = mineruLayout({ pages: [pages[i]] }, { pages: [parsedPages[i]] })
    current = applyVisionLayout(current, layout).content
  }
  assert.deepEqual(current.pages[0].blocks[1].mineruContinuation, { to: 'right', from: 'left' })
  assert.equal(current.pages[0].vision.bodyTailSourceId, 'right')
  assert.equal(current.pages[0].blocks[2].unassignedMathFragment, true)
  const flow = input => applyLayoutPlan(input, null, { inferContinuations: true }).content
  const merged = flow(current)
  assert.equal(merged.pages[0].blocks[0].text, [left.text, right.text, next.text].join(' '))
  assert.deepEqual(merged.pages[0].blocks.map(b => b.id), ['left', 'symbol'])
  assert.deepEqual(merged.pages[0].blocks[0].sourceIds, ['left', 'right', 'next'])
  assert.deepEqual(flow(merged), merged)
  const float = { id: 'float', kind: 'figure', structure: 'table' }
  const withTable = { ...current, pages: [{ ...current.pages[0], blocks: [...current.pages[0].blocks, float] }, current.pages[1]] }
  assert.ok(flow(withTable).pages[0].blocks[0].text.includes(next.text))
  assert.ok(flow(withTable).pages[0].blocks.some(block => block.id === 'float'))
  for (const barrier of [{ id: 'actual', kind: 'paragraph', text: 'A different reading flow.' },
    { id: 'section', kind: 'heading', text: 'New section' }, { id: 'equation', kind: 'formula', text: 'x = y' }]) {
    const blocked = { ...current, pages: [{ ...current.pages[0], blocks: [...current.pages[0].blocks, barrier] }, current.pages[1]] }
    assert.equal(flow(blocked).pages[1].blocks[0].id, 'next')
  }
  const failed = { ...current, pages: [{ ...current.pages[0], layoutFailed: true }, current.pages[1]] }
  assert.equal(flow(failed).pages[1].blocks[0].id, 'next')
})

const failed = results.filter((entry) => entry.ok === false)
console.log(`\n${results.length - failed.length}/${results.length} layout-plan tests passed`)
if (failed.length > 0) process.exitCode = 1
