import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkFigureGeometry } from '../client-src/figure-geometry.js'
import { constrainMediaCaptions, pairCheckedMedia } from '../client-src/layout-captions.js'
import { includeNativeCaptionLabels, parserHasBareCaptionLabel } from '../client-src/pdf-caption-labels.js'
import { applyVisionLayout } from '../client-src/vision-layout.js'
import { cropRegionCanvas } from '../client-src/region-crop.js'
import { runVisualLayout } from '../client-src/layout-pipeline.js'
import { buildMediaIndex, mediaCatalog } from '../shared/media-index.js'

const size = 1000
function raster(boxes) {
  const pixels = new Uint8Array(size * size)
  for (const [left, top, right, bottom] of boxes) {
    for (let y = top; y < bottom; y++) pixels.fill(1, y * size + left, y * size + right)
  }
  return { width: size, height: size, pixels }
}
function source(id, text, [left, top, right, bottom]) {
  return { id, kind:'paragraph', text, page:1, rect:{ x:left, y:top, w:right-left, h:bottom-top } }
}
const figure = (id, bbox, captionId = null) => ({ id, kind:'figure', bbox, captionId, renderAs:'image', candidateIds:[] })

function verifyCaptions(blocks, regions, ink, links) {
  const textBlocks = blocks.map(b => ({ kind: b.kind, ids: [b.id] }))
  return constrainMediaCaptions({ n: 1, sourceBlocks: blocks }, { n: 1, regions, textBlocks }, ink, links)
}
const caption = (id, text, box) => ({ ...source(id, text, box), kind: 'caption' })

for (const engine of ['vision', 'mineru']) for (const kind of ['figure', 'table']) {
  test(`${engine} preserves prose and a separately verified figure alongside an unpaired ${kind}`, async () => {
    const boxes = [[.1,.07,.8,.10], [.1,.16,.8,.30], [.1,.31,.8,.34], [.1,.60,.8,.73], [.1,.80,.8,.82]]
    const blocks = [
      source('intro','The input is collected before each trial.', boxes[0]),
      source('plot','Signal A', boxes[1]),
      caption('label','Figure 1. A trace of the signal.', boxes[2]),
      source('excerpt','Signal B', boxes[3]),
      source('end','This discussion should remain selectable.', boxes[4]),
    ]
    const content = {kind:'pdf', pageCount:1, pages:[{n:1,sourceBlocks:blocks,blocks}]}
    const original = structuredClone(content)
    const answer = {n:1, regions:[
      {kind:'figure', bbox:boxes[1], candidateIds:['plot'], captionId:'label'},
      {kind, bbox:boxes[3], candidateIds:['excerpt']},
    ],textBlocks: [0,2,4].map(i => ({kind:blocks[i].kind, ids:[blocks[i].id]}))}
    const item = (i, type) => ({type, index:i, bbox:boxes[i], content:blocks[i].text})
    const parsed = {page_idx:0, blocks:[
      item(0,'text'), {...item(1,'image'), content:[item(1,'image_body'),item(2,'image_caption')]},
      item(3,kind === 'table' ? 'table' : 'image'), item(4,'text'),
    ]}
    const checkpoints = []
    const api = {
      async rpc(method, params) {
        if (method === 'parser.status') return {engine}
        if (method === 'content.beginLayout') return {runId:'local'}
        if (method === 'content.saveLayoutPage') { checkpoints.push(params); return {ok:true} }
      },
      async stream(method) {
        assert.equal(method, engine === 'mineru' ? 'parser.parse' : 'ai.visionLayout')
        return engine === 'mineru' ? {middle:{pages:[parsed]}} : {model:'test', pages:[answer]}
      },
    }
    const options = {api, content, doc:{id:'partial'}, renderPages:async ({onPage}) => onPage({n:1,candidates:blocks}),
      renderInkPages:async () => {}}
    const result = await runVisualLayout(options)
    assert.equal(result.complete, false)
    assert.equal(result.content.visionLayoutPages, 0)
    assert.equal(result.content.visionLayoutStatus, 'partial')
    assert.match(result.errors[0].message, /unique caption/)
    const page = result.content.pages[0]
    assert.equal(page.vision.mediaFallback, true)
    assert.equal(page.vision.mediaContract, false)
    assert.equal(page.layoutFailed, true)
    assert.deepEqual(page.blocks.map(b => b.kind), ['paragraph','figure','caption','pageFigure','paragraph'])
    assert.equal(page.blocks[0].text, blocks[0].text)
    assert.equal(page.blocks[4].text, blocks[4].text)
    const excerpt = page.blocks[3]
    assert.equal(excerpt.mediaFallback, true)
    assert.equal(excerpt.captionId, undefined)
    assert.ok(excerpt.cropRect.h < .2)
    assert.deepEqual(page.blocks.flatMap(b => b.sourceIds), blocks.map(b => b.id))
    const entries = buildMediaIndex(page.blocks)
    assert.equal(entries.find(e => e.id === 'excerpt').caption, '')
    assert.deepEqual(mediaCatalog(entries).map(e => e.id), ['plot'])
    if (engine === 'vision') {
      assert.equal(checkpoints.length, 1)
      assert.equal(checkpoints[0].meta.visionLayoutErrors[0].page, 1)
      assert.equal(checkpoints[0].page.vision.mediaFallback, true)
    }
    const retry = await runVisualLayout({...options, content:result.content, retryFailed:true})
    assert.deepEqual(retry.content.pages[0].blocks, page.blocks)
    assert.deepEqual(content, original)
  })
}

test('a caption without any crop keeps its own anchor and a link to the original, without replacing an accepted page', () => {
  const blocks = [caption('cap','Table 3. Summary.',[.1,.12,.6,.14]), source('prose','A detailed comparison follows.',[.1,.6,.7,.63])]
  const checked = verifyCaptions(blocks, [])
  assert.match(checked.error, /table for its caption/)
  const content = {pages:[{n:1, sourceBlocks:blocks, blocks}]}
  const partial = applyVisionLayout(content, {pages:[checked]}).content.pages[0]
  assert.equal(partial.blocks[0].originalFigurePage, true)
  assert.equal(partial.blocks[0].kind, 'caption')
  assert.equal(partial.blocks[1].text, blocks[1].text)
  assert.equal(buildMediaIndex(partial.blocks).length, 0)
  const fixed = verifyCaptions(blocks, [{kind:'table', bbox:[.1,.15,.6,.40], captionId:'cap'}])
  const accepted = applyVisionLayout({pages:[partial]}, {pages:[fixed]}).content.pages[0]
  assert.equal(accepted.layoutFailed, false)
  assert.equal(accepted.vision.mediaContract, true)
  assert.ok(accepted.blocks.every(b => !b.mediaFallback))
  assert.equal(applyVisionLayout({pages:[accepted]}, {pages:[checked]}).content.pages[0], accepted)
})

test('inline panel markers stay in the printed caption when PDF text runs split at each marker', () => {
  const sourceBlocks = [
    caption('number', 'Figure 1:', [.18,.41,.23,.42]),
    caption('a', '(a)', [.238,.41,.255,.42]),
    caption('first', 'Initial model.', [.26,.41,.44,.42]),
    caption('b', '(b)', [.445,.41,.463,.42]),
    caption('second', 'Expanded model.', [.468,.41,.75,.42]),
  ]
  const ids = sourceBlocks.map(block => block.id)
  const check = () => constrainMediaCaptions({ n:1, sourceBlocks }, {
    n:1, regions:[figure('diagram', [.26,.12,.74,.40], 'number')], textBlocks:[{ kind:'caption', ids }],
  })
  const result = check()
  assert.equal(result.error, undefined)
  assert.equal(result.regions[0].captionId, 'number')
  assert.deepEqual(result.textBlocks.map(group => group.ids), [ids])
  // A panel on a different line or across a column gap cannot extend a bare label.
  sourceBlocks[1].rect.y = .45
  assert.match(check().error, /unique caption/)
  sourceBlocks[1].rect.y = .41
  sourceBlocks[1].rect.x = .52
  assert.match(check().error, /unique caption/)
})

test('aligned names inside a pixel-verified numbered figure belong to its legend; an isolated label still requires verification', () => {
  const blocks = [
    caption('left', 'Locations served', [.16,.41,.31,.43]),
    caption('right', 'Unserved locations', [.53,.41,.71,.43]),
    caption('below', 'Charging locations', [.53,.44,.72,.46]),
    caption('printed', 'Figure 8. Distribution of locations.', [.12,.56,.82,.59]),
  ]
  const region = { ...figure('plot', [.08,.13,.87,.52], 'printed'), clipBox:[.06,.10,.90,.55] }
  const run = sourceBlocks => pairCheckedMedia({ n:1, sourceBlocks }, {
    regions:[region], textBlocks:sourceBlocks.map(b => ({kind:'caption', captionKind:'figure', ids:[b.id]})),
  }, new Map())
  const result = run(blocks)
  assert.equal(result.error, undefined)
  assert.equal(result.regions[0].captionId, 'printed')
  assert.deepEqual(new Set(result.regions[0].candidateIds), new Set(['left', 'right', 'below']))
  assert.deepEqual(result.textBlocks.flatMap(g => g.ids), ['printed'])
  assert.match(run([blocks[0],blocks[3]]).error, /Cannot verify/)
})

test('internal table groups share a printed caption only with matching columns, group names and uninterrupted geometry', () => {
  const table = (captionId, bbox, candidateIds) => ({ kind:'table', captionId, bbox, candidateIds })
  const blocks = [
    caption('title','Table 2. Model performance.',[.2,.11,.8,.13]),
    source('group1','Dataset group 1',[.42,.16,.58,.18]),
    caption('group2','Dataset group 2',[.42,.31,.58,.33]),
  ]
  for (const [prefix, y] of [['a',.20], ['b',.35]]) {
    for (const [i, name] of ['Method','Precision','Recall'].entries()) {
      blocks.push(source(prefix+i, name, [.15+i*.24,y,.31+i*.24,y+.016]))
    }
  }
  const regions = [table('title',[.10,.15,.89,.30],['group1','a0','a1','a2']),
    table('group2',[.10,.34,.89,.47],['b0','b1','b2'])]
  const run = rows => constrainMediaCaptions({n:1,sourceBlocks:rows},{n:1,regions,
    textBlocks:rows.filter(b=>b.kind==='caption').map(b=>({kind:'caption', captionKind:'table',ids:[b.id]}))})
  const merged = run(blocks)
  assert.equal(merged.error, undefined)
  assert.equal(merged.regions.length, 1)
  assert.equal(merged.regions[0].captionId, 'title')
  assert.ok(merged.regions[0].candidateIds.includes('group2'))
  const separate = run(blocks.map(b=>b.id==='group2'?{...b,text:'Table 3. Model performance.'}:b))
  assert.equal(separate.regions.length, 2)
  const changedColumn = run(blocks.map(b=>b.id==='b2'?{...b,text:'Accuracy'}:b))
  assert.equal(changedColumn.regions.length, 2)
})

test('a printed table rule stays out of the next plot even when the renderer grows its crop', () => {
  const blocks = [
    caption('table-label','Table 1: Scores by dataset.',[.15,.08,.82,.105]),
    caption('figure-label','Figure 2: Runtime by sample size.',[.14,.465,.84,.490]),
  ]
  const table = {kind:'table',bbox:[.18,.125,.81,.295],captionId:'table-label'}
  const fig = figure('plot',[.15,.308,.83,.45],'figure-label')
  const ink = raster([[180,125,810,270],[180,294,810,295],[150,307,830,309],[151,323,826,450]])
  const verified = verifyCaptions(blocks,[table,fig],ink)
  assert.equal(verified.error,undefined)
  const page = {n:1,width:600,height:800,sourceBlocks:blocks}
  const asset = applyVisionLayout({pages:[page]},{pages:[{...verified,n:1}]}).content.pages[0].blocks.find(b=>b.structure==='figure')
  const [top,bottom] = asset.cropYBounds
  assert.ok(top > .295 && top < .307 && bottom > .450 && bottom < .465)
  const draws = []
  const previous = globalThis.document
  try {
    // Force ink on every border at every attempt, so all four growth steps run.
    globalThis.document = {createElement:() => ({getContext:() => ({
      fillRect(){}, drawImage(_page,x,y,w,h){draws.push({y,h})},
      getImageData(_x,_y,w,h){return {data:new Uint8ClampedArray(w*h*4)}},
    })})}
    cropRegionCanvas({width:size,height:size},asset.cropRect,{...asset,masks:[]})
  } finally {
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  }
  assert.ok(draws.length > 1)
  for (const {y,h} of draws) {
    assert.ok(y >= Math.floor(top*size) && y+h <= Math.ceil(bottom*size))
    assert.ok(y <= 307 && y+h >= 450,'retain the plot’s own top rule and its last row')
  }
})

test('both subtitles below stacked tables keep their own table, in either detector order', () => {
  const blocks = [
    caption('first', 'Table 1. First measurement.', [.09,.29,.88,.38]),
    caption('second', 'Table 2. Second measurement.', [.09,.54,.88,.61]),
  ]
  const tables = [
    {kind:'table', bbox:[.14,.085,.83,.28], captionId:'first', number:'1'},
    {kind:'table', bbox:[.14,.40,.85,.525], captionId:'second', number:'2'},
  ]
  for (const regions of [tables, [...tables].reverse()]) {
    const result = verifyCaptions(blocks, regions)
    assert.equal(result.error, undefined)
    assert.deepEqual(result.regions.map(r => r.captionId), regions.map(r => r.captionId))
  }
})

test('side captions preserve the full raster, and extended links cannot cross prose', () => {
  const box = [.39,.06,.92,.26], cap = caption('side', 'Fig. 2. Test images.', [.08,.10,.28,.18])
  const region = {...figure('plot', box, cap.id), number:'2'}
  const image = raster([[400,64,890,252]])
  const verified = verifyCaptions([cap], [region], image)
  assert.equal(verified.error, undefined)
  assert.deepEqual(verified.regions[0].bbox, box)
  const between = source('prose', 'Evidence from another column.', [.29,.125,.37,.15])
  assert.equal(verifyCaptions([cap,between], [region], image).original, true)
  const below = caption('far', 'Fig. 2. Test images.', [.38,.41,.92,.45])
  const claimed = {...region,captionId:'far'}
  assert.equal(verifyCaptions([below], [claimed]).error, undefined)
  assert.equal(verifyCaptions([below,source('prose','An intervening body paragraph.',[.4,.33,.88,.36])], [claimed]).original, true)
})

test('two neighboring same-number captions that fit both tables stay unresolved', () => {
  const caps = [
    caption('a','Table 1. First sample.',[.12,.26,.61,.28]),
    caption('b','Table 1. Second sample.',[.38,.26,.87,.28]),
  ]
  const regions = [
    {kind:'table', bbox:[.12,.30,.61,.56], captionId:'a', number:'1'},
    {kind:'table', bbox:[.38,.30,.87,.56], captionId:'b', number:'1'},
  ]
  assert.equal(verifyCaptions(caps, regions).unpairedMedia, 'table')
})

test('disconnected objects cannot absorb the whitespace between them as one shared figure', () => {
  const cap = caption('c','Fig. 1. Global output.',[.08,.44,.9,.47])
  const unmapped = verifyCaptions([cap], [
    figure('a',[.08,.17,.30,.42],'c'), figure('b',[.65,.17,.88,.42],'c'),
  ])
  assert.equal(unmapped.original, true)
})

test('a standalone printed label and aligned title form a table caption but do not consume header cells', () => {
  const h = {...source('heading','Table A1',[.08,.251,.15,.262]),kind:'heading'}
  const title = source('title','Summary of weekly station traffic.',[.08,.265,.45,.276])
  const table = {kind:'table',bbox:[.08,.283,.92,.46]}
  const parsed = verifyCaptions([h,title], [table])
  assert.equal(parsed.error, undefined)
  assert.deepEqual(parsed.textBlocks, [{ids:['heading','title'],kind:'caption'}])
  assert.equal(parsed.regions[0].number, 'A1')
  const headerInside = source('cell','Station name',[.08,.287,.24,.299])
  assert.equal(verifyCaptions([h,headerInside], [table]).original, true)
})

test('missing born-digital caption labels get stable additional IDs only once and require a real nearby title', () => {
  const title = source('existing-title', 'Summary of methods used.', [.1,.24,.43,.26])
  const labelBox = { x:.1, y:.216, w:.06, h:.020 }
  const lines = [{text:'Table 2',sourceRects:[labelBox]}, {text:'2',sourceRects:[labelBox]},
    {text:'Table 2 shows that methods differ.',sourceRects:[labelBox]}]
  const old = [title], recovered = includeNativeCaptionLabels(3, old, lines)
  assert.equal(old.length, 1)
  assert.deepEqual(recovered.map(b => b.text), ['Table 2',title.text])
  assert.equal(recovered[1], title)
  assert.equal(includeNativeCaptionLabels(3, recovered, lines), recovered)
  assert.equal(parserHasBareCaptionLabel({blocks:[{type:'text',content:[{type:'text',content:'Table 2'}]}]}), true)
  assert.equal(parserHasBareCaptionLabel({blocks:[{type:'table',content:[{type:'table_body',content:'Table 2'}]}]}), false)
  const table = {kind:'table',bbox:[.1,.267,.9,.54],captionId:recovered[0].id}
  assert.equal(verifyCaptions(recovered,[table]).error, undefined)
  const decorative = [{ ...recovered[0], kind:'caption' }]
  assert.equal(verifyCaptions(decorative,[table]).original,true)
})

test('one caption reunites vector fragments across both columns while a neighboring single-column figure stays separate', () => {
  const blocks = [
    source('one', 'Fig. 5 | The left plot.', [.07,.30,.48,.36]),
    source('body', 'A separate right column explains the computation in words.', [.53,.18,.92,.37]),
    source('two', 'Fig. 6 | The cross-column comparison covers the control,', [.07,.84,.48,.90]),
    source('continued', 'the alternatives, and the legend for all panels.', [.53,.84,.92,.89]),
  ]
  const page = { n:1, sourceBlocks:blocks, width:600, height:800, fontSize:10 }
  const answer = { n:1, textBlocks:blocks.map(({id}) => ({ids:[id],kind:id==='body'?'paragraph':'caption'})), regions:[
    figure('single',[.14,.13,.48,.28],'one'),
    figure('left',[.13,.42,.49,.81],'two'),
    figure('right',[.54,.40,.90,.79],'continued'),
    figure('legend',[.26,.805,.80,.82]),
  ] }
  const ink = raster([[80,120,480,280],[530,180,920,370],[100,400,480,625],[520,400,910,625],[100,637,910,795],[255,805,800,823]])
  const repaired = checkFigureGeometry(page,answer,ink)
  assert.deepEqual(repaired.regions.map(region => [region.number,region.bbox]),[
    ['5',[.08,.12,.48,.28]],
    ['6',[.10,.40,.91,.823]],
  ])
  assert.deepEqual(repaired.textBlocks.find(group => group.ids.includes('two')).ids, ['two','continued'])
  const [result] = applyVisionLayout({pages:[page]}, {pages:[repaired]}).content.pages
  assert.equal(result.blocks.find(block => block.id==='body').text, blocks[1].text)
  assert.equal(result.blocks.filter(block => block.kind==='caption').length, 2)
  assert.ok(result.blocks.find(block => block.number==='5').cropRect.x + result.blocks.find(block => block.number==='5').cropRect.w <= .5)
  assert.deepEqual(answer.regions[1].bbox, [.13,.42,.49,.81])
})

test('the crop excludes an isolated running rule even if it is close enough to join figure ink', () => {
  const blocks = [source('cap', 'Fig. 4 | The composite plot.', [.07,.55,.94,.61])]
  const page = { n:1, sourceBlocks:blocks, width:600, height:800, fontSize:10 }
  const answer = { n:1, textBlocks:[{kind:'caption',ids:['cap']}], regions:[figure('a',[.1,.06,.91,.52],'cap')] }
  const ink = raster([[65,32,250,39],[880,30,943,38],[65,45,944,47],[100,59,910,536]])
  const repaired = checkFigureGeometry(page,answer,ink)
  assert.deepEqual(repaired.regions[0].bbox,[.10,.059,.91,.536])
  const result = applyVisionLayout({pages:[page]}, {pages:[repaired]}).content.pages[0]
  assert.ok(result.blocks.find(block => block.visionGenerated).cropRect.y > .047)
})

test('panel letters, axes and unassigned legend text stay inside the complete captioned figure', () => {
  const blocks = [
    source('panel-a', 'a', [.075,.064,.085,.079]),
    source('panel-b', 'b', [.45,.064,.46,.079]),
    source('panel-title', 'Topology of the distributed test networks', [.63,.069,.82,.080]),
    source('axis-label', 'Time (h)', [.68,.523,.74,.536]),
    source('caption', 'Fig. 8 | Response across the four panels.', [.07,.55,.94,.585]),
    source('body', 'A body paragraph continues the argument below the complete figure caption.', [.07,.63,.49,.71]),
    source('vertical-axis', 'The performance of the model', [.082,.11,.096,.245]),
    source('legend-label', 'Method A', [.576,.385,.614,.399]),
  ]
  const page = { n:1, sourceBlocks:blocks, width:600, height:800, fontSize:10 }
  const answer = { n:1, textBlocks:[
    {kind:'caption', ids:['panel-a','panel-b']}, {kind:'paragraph', ids:['panel-title']},
    {kind:'caption', ids:['axis-label']}, {kind:'caption', ids:['caption']}, {kind:'paragraph', ids:['body']},
    {kind:'paragraph', ids:['vertical-axis']}, {kind:'paragraph', ids:['legend-label'], unassigned:true},
  ], regions:[
    figure('upper-left',[.11,.09,.43,.302],'panel-a'),
    figure('upper-right',[.61,.087,.94,.318]),
    figure('lower-left',[.08,.33,.43,.534],'caption'),
    figure('lower-middle',[.45,.33,.62,.521],'caption'),
    figure('lower-right',[.62,.33,.94,.524],'axis-label'),
  ] }
  const ink = raster([[75,67,85,76],[450,67,460,76],[630,70,820,79],
    [82,110,96,245],[110,90,430,302],[610,87,940,318],[80,330,940,521],[680,523,740,534]])
  const repaired = checkFigureGeometry(page,answer,ink)
  assert.deepEqual(repaired.regions.map(({bbox,number})=>[bbox,number]),[[[.075,.067,.94,.534],'8']])
  assert.deepEqual(repaired.textBlocks.map(group=>group.ids),[['caption'],['body']])
  const [result] = applyVisionLayout({pages:[page]}, {pages:[repaired]}).content.pages
  assert.deepEqual(result.blocks.map(block=>block.kind), ['figure','caption','paragraph'])
  assert.deepEqual(new Set(result.blocks[0].sourceIds),new Set(['panel-a','panel-b','panel-title','axis-label','vertical-axis','legend-label']))
  assert.equal(result.blocks[2].text,blocks[5].text)
})

test('a separate unnumbered caption remains a boundary between stacked figures', () => {
  const blocks = [
    source('independent', 'Baseline outputs', [.07,.28,.21,.298]),
    source('caption', 'Fig. 3 | The observed changes in all test systems.', [.07,.55,.94,.575]),
  ]
  const page = { n:1, sourceBlocks:blocks }
  const answer = { n:1, textBlocks:blocks.map(block=>({kind:'caption',ids:[block.id]})), regions:[
    figure('first',[.075,.10,.93,.27],'independent'),
    figure('second',[.075,.32,.93,.53],'caption'),
  ] }
  const ink = raster([[75,100,930,270],[70,282,210,296],[75,320,930,530]])
  const repaired = checkFigureGeometry(page,answer,ink)
  assert.equal(repaired.regions.length,2)
  assert.equal(repaired.regions[0],answer.regions[0])
  assert.deepEqual(repaired.regions[1].bbox,[.075,.32,.93,.53])
  assert.equal(repaired.textBlocks.length,2)
})

test('independently numbered neighboring figures keep their own crops on the same row', () => {
  const blocks = [
    source('left', 'Fig. 5 | The single-column experiment.', [.07,.51,.48,.55]),
    source('right', 'Fig. 6 | A separate single-column experiment.', [.53,.51,.94,.55]),
  ]
  const page = { n:1, sourceBlocks:blocks }
  const answer = { n:1, textBlocks:blocks.map(block=>({kind:'caption',ids:[block.id]})), regions:[
    figure('first',[.075,.15,.49,.49],'left'),
    figure('second',[.52,.15,.93,.49],'right'),
  ] }
  const ink = raster([[75,150,475,490],[525,150,930,490]])
  const repaired = checkFigureGeometry(page,answer,ink)
  assert.deepEqual(repaired.regions.map(({bbox,number})=>[bbox,number]),[
    [[.075,.15,.475,.49],'5'],
    [[.525,.15,.93,.49],'6'],
  ])
})
