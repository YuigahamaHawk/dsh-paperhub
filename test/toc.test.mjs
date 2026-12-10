import assert from 'node:assert/strict'
import { test } from 'node:test'
import { outlineLevels, readingOutline, remapPdfBookmarks } from '../client-src/toc.js'
import { applyVisionLayout } from '../client-src/vision-layout.js'

test('old base imports recover a continuous printed IEEE outline without overriding native or parsed outlines', () => {
  const make = (id,text,x,w,kind='paragraph') => ({id,text,kind,page:1,fontSize:10,sourceRect:{x,y:.4,w,h:.012}})
  const rows = []
  for (const [i,title] of ['I. OVERVIEW','II. SYSTEM MODEL','III. EVALUATION'].entries()) {
    rows.push(make('chapter'+i,title,.19,.16))
    rows.push(make('a'+i,'A. Methods',.08,.22),make('b'+i,'B. Results',.08,.23))
    rows.push(make('body'+i,'We evaluated the proposed model under a series of scenarios.',.08,.38))
  }
  const cell=make('cell','75 (Scenario 1)',.12,.13)
  const page={n:1,sourceBlocks:[...rows,cell],blocks:[...rows,{...cell,text:'75 (Scenario 1) 20 (Scenario 2)'}]}
  const old=[{id:'h-toc-1',blockId:'cell',title:page.blocks.at(-1).text}]
  assert.deepEqual(readingOutline({kind:'pdf',pages:[page],toc:old}).map(e=>[e.blockId,e.level]),[
    ['chapter0',1],['a0',2],['b0',2],['chapter1',1],['a1',2],['b1',2],['chapter2',1],['a2',2],['b2',2],
  ])
  assert.equal(readingOutline({pages:[page],toc:old,visionLayoutStatus:'completed'}),old)
  const broken={...page,sourceBlocks:page.sourceBlocks.filter(b=>b.id!=='chapter1')}
  assert.equal(readingOutline({pages:[broken],toc:old}),old)
})

test('flat scientific headings show decimal, IEEE and appendix nesting', () => {
  const titles = [
    '1 Introduction', '2. Methods', '2.1 Dataset', '2.1.1 Preprocessing', '2.2 Model', '3. Results',
    'I. Introduction', 'II. Method', 'A. Overview', '1) Routing', 'B. Procedure', 'III. Results',
    'Appendix A', 'A.1 Extra experiments', 'A.1.1 Additional details', 'Appendix B', 'B.1 Related tables',
  ]
  const entries = titles.map(title => ({ title, level: 2 }))
  assert.deepEqual(outlineLevels(entries, 'pdf'), [1, 1, 2, 3, 2, 1, 1, 1, 2, 3, 2, 1, 1, 2, 3, 1, 2])
})

test('native EPUB and PDF outlines retain their authored depths', () => {
  const entries = [{ title: 'Part 1', level: 2 }, { title: '1. Introduction', level: 3 }, { title: 'A. Details', level: 4 }]
  assert.deepEqual(outlineLevels(entries, 'epub'), [1, 2, 3])
  assert.deepEqual(outlineLevels(entries.map((entry, index) => ({ ...entry, id: 'pdf-toc-' + index })), 'pdf'), [1, 2, 3])
})

test('PDF bookmarks recover exact headings on the same page after reflow', () => {
  const pages = [{ n: 3, blocks: [{ id: 'old-first', kind: 'paragraph', text: 'First body' }] }]
  const toc = [
    { id: 'pdf-toc-0', blockId: 'old-first', title: 'Method', level: 1 },
    { id: 'pdf-toc-1', blockId: 'old-first', title: 'Data  Sources', level: 2 },
  ]
  const content = { kind: 'pdf', pages, toc }
  const newPage = { n: 3, blocks: [
    { id: 'new-body', kind: 'paragraph', text: 'First body' },
    { id: 'method', kind: 'heading', text: 'Method', level: 2 },
    { id: 'data', kind: 'heading', text: 'Data Sources', level: 2 },
  ] }
  const remapped = remapPdfBookmarks(content, [newPage])
  assert.deepEqual(remapped.map(entry => [entry.id, entry.blockId, entry.level, entry.page]), [
    ['pdf-toc-0', 'method', 1, 3], ['pdf-toc-1', 'data', 2, 3],
  ])
  const result = applyVisionLayout({ ...content, pages: [newPage], toc: remapped }, { pages: [] })
  assert.deepEqual(result.content.toc, remapped)
})

test('opening a cached PDF resolves each bookmark to its unique printed line owner', () => {
  const sourceBlocks = [
    { id: 'first', kind: 'paragraph', text: 'Overview of the chapter.' },
    { id: 'th', kind: 'paragraph', text: 'Theoretical model' },
    { id: 'ex', kind: 'paragraph', text: 'Experimental setup' },
  ]
  const page = { n: 2, sourceBlocks, blocks: [
    sourceBlocks[0],
    { id: 'g1', kind: 'heading', text: 'Theoretical model This section introduces the model.', sourceIds: ['th', 'body1'] },
    { id: 'g2', kind: 'paragraph', text: 'Experimental setup Four tasks were evaluated.', sourceIds: ['ex', 'body2'] },
  ] }
  const toc = sourceBlocks.slice(1).map((block, i) => ({ id: 'pdf-toc-' + i, title: block.text, page: 2, level: 3, blockId: 'first' }))
  const content = { pages: [page], toc: [...toc, { id: 'custom', title: 'Saved place', blockId: 'first' }] }
  const cache = new WeakMap()
  assert.deepEqual(readingOutline(content, cache).map(entry => entry.blockId), ['g1', 'g2', 'first'])
  assert.deepEqual(readingOutline(content, cache).map(entry => entry.blockId), ['g1', 'g2', 'first'])
  assert.deepEqual(content.toc.map(entry => entry.blockId), ['first', 'first', 'first'])

  // A second physical occurrence is ambiguous even if one is inside a heading.
  const ambiguous = { ...page, sourceBlocks: [...sourceBlocks, { ...sourceBlocks[1], id: 'repeat' }] }
  assert.equal(readingOutline({ ...content, pages: [ambiguous] }, cache)[0].blockId, 'first')
})

test('a complete native bookmark line and a type-size change separate the title from body source IDs', () => {
  const source = [
    { id: 'title', kind: 'paragraph', text: 'Experimental setup', fontSize: 11, sourceRect: { x: 0.1, y: 0.2, w: 0.5, h: 0.02 } },
    { id: 'line-1', kind: 'paragraph', text: 'We ran', fontSize: 10, sourceRect: { x: 0.1, y: 0.24, w: 0.5, h: 0.02 } },
    { id: 'line-2', kind: 'paragraph', text: 'four tasks.', fontSize: 10, sourceRect: { x: 0.1, y: 0.27, w: 0.5, h: 0.02 } },
  ]
  const bookmark = { id: 'pdf-toc-1', page: 2, title: source[0].text, level: 3 }
  const reflow = (candidates, toc, extras = {}) => {
    const content = { pages: [{ n: 2, sourceBlocks: candidates, blocks: candidates }], toc }
    const group = { ids: ['title', 'line-1', 'line-2'], kind: 'paragraph', ...extras }
    return applyVisionLayout(content, { pages: [{ n: 2, textBlocks: [group] }] }).content.pages[0].blocks
  }
  for (const kind of ['paragraph', 'heading']) {
    const result = reflow(source, [bookmark], { kind })
    assert.deepEqual(result.map(b => [b.kind, b.text, b.sourceIds]), [
      ['heading', 'Experimental setup', ['title']], ['paragraph', 'We ran four tasks.', ['line-1', 'line-2']],
    ])
    assert.equal(result[0].level, 3)
    assert.deepEqual(result.map(b => b.sourceRects.length), [1, 2])
  }
  const unsplit = result => assert.deepEqual(result[0].sourceIds, ['title', 'line-1', 'line-2'])
  unsplit(reflow(source, [{ ...bookmark, title: 'Experimental' }]))
  unsplit(reflow(source, [{ ...bookmark, page: 3 }]))
  unsplit(reflow(source, [{ ...bookmark, id: 'toc-from-parser' }]))
  unsplit(reflow(source, [bookmark, { ...bookmark, id: 'pdf-toc-2' }]))
  unsplit(reflow([...source, { ...source[0], id: 'repeat' }], [bookmark]))
  unsplit(reflow(source.map(b => ({ ...b, fontSize: 10 })), [bookmark]))
  unsplit(reflow(source, [bookmark], { parserSpans: [{ type: 'equation_inline', content: 'x' }] }))
})
