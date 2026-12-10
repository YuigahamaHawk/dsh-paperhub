// Unit tests for PDF extraction helpers that do not need a browser (formula fragment grouping).
import assert from 'node:assert/strict'
import { mergeFormulaFragments } from '../client-src/pdf-engine.js'
import { embeddedPdfTitle, printedPdfTitle, savedPdfTitleCandidate } from '../client-src/pdf-title.js'
import { embeddedImageRects, mixedPageFigures } from '../client-src/pdf-base-figures.js'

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

test('merges display-equation fragments and stops at prose', () => {
  const blocks = [
    { id: 'a', kind: 'formula', text: 'T_fill(q) ≈', page: 7, y: 100 },
    { id: 'b', kind: 'paragraph', text: 'qS BP', page: 7, y: 90 },
    { id: 'c', kind: 'paragraph', text: '(m − q)S BH − BP', page: 7, y: 80 },
    { id: 'd', kind: 'paragraph', text: '. (3)', page: 7, y: 70 },
    { id: 'e', kind: 'paragraph', text: 'Balancing the concurrent branches gives', page: 7, y: 50 },
  ]
  const merged = mergeFormulaFragments(blocks)
  assert.equal(merged.length, 2)
  assert.equal(merged[0].kind, 'formula')
  assert.equal(merged[0].id, 'a')
  assert.match(merged[0].text, /qS BP/)
  assert.match(merged[0].text, /\(3\)/)
  assert.equal(merged[1].id, 'e')
})

test('formula fragments do not consume a sentence containing math or two levels of section titles', () => {
  const blocks = [
    {id:'eq',kind:'formula',text:'x = y'},
    {id:'tail',kind:'paragraph',text:'i=1 are never shared in plaintext.'},
    {id:'eq2',kind:'formula',text:'K + 1'},
    {id:'chapter',kind:'paragraph',text:'III. MEASUREMENTS'},
    {id:'section',kind:'list',text:'A. Experimental Setup'},
  ]
  assert.deepEqual(mergeFormulaFragments(blocks), blocks)
})

test('PDF titles prefer useful metadata and recover an aligned printed title under a masthead', () => {
  assert.equal(embeddedPdfTitle('untitled', '  Source    Title  '), 'Source Title')
  assert.equal(embeddedPdfTitle('Document 1','main.pdf','未命名文档'), '')
  const page = {width:600,height:800,lines:[
    {text:'JOURNAL',x:25,y:750,width:100,fontSize:24},
    {text:'Inference for Multi-',x:60,y:683,width:260,fontSize:18},
    {text:'Agent Systems',x:60,y:661,width:220,fontSize:18},
  ]}
  assert.equal(printedPdfTitle(page,10),'Inference for Multi-Agent Systems')
  assert.equal(printedPdfTitle({...page,lines:[...page.lines,{...page.lines[2],y:500,text:'Unrelated title group'}]},10),'')
  assert.equal(printedPdfTitle({width:600,height:800,lines:[]},10),'')
  const doc = {format:'pdf',title:'main',source:'local'}
  const content = {meta:{title:'untitled'},pages:[{...page,n:1,fontSize:10,sourceBlocks:page.lines.map(l =>
    ({...l,sourceRect:{x:l.x/page.width,w:l.width/page.width}}))}]}
  assert.equal(savedPdfTitleCandidate(doc,content),'Inference for Multi-Agent Systems')
  assert.equal(savedPdfTitleCandidate({...doc,titleEdited:true},content),'')
  assert.equal(savedPdfTitleCandidate({...doc,title:'My notes'},content),'')
  assert.equal(savedPdfTitleCandidate({...doc,source:'zotero'},content),'')
})

test('mixed-column previews use form transforms and group native panels under their own caption', () => {
  const OPS = {save:1,restore:2,transform:3,paintFormXObjectBegin:4,paintFormXObjectEnd:5,paintImageXObject:6}
  const multiply = ([a,b,c,d,e,f],[g,h,i,j,k,l]) => [a*g+c*h,b*g+d*h,a*i+c*j,b*i+d*j,a*k+c*l+e,b*k+d*l+f]
  const boxes = embeddedImageRects({
    fnArray:[4,1,3,6,2,3,6,5],
    argsArray:[[[1,0,0,1,50,40]],null,[12,0,0,10,0,0],null,null,[12,0,0,10,14,0],null,null],
  },{width:100,height:100,transform:[1,0,0,-1,0,100]},{OPS,Util:{transform:multiply}})
  assert.deepEqual(boxes.map(r=>[r.x,r.y]),[[.5,.5],[.64,.5]])
  const make = (id,text,x,y,w,kind='paragraph') => ({id,text,kind,sourceRect:{x,y,w,h:.01}})
  const title=make('left','I. INTRODUCTION',.09,.5,.3)
  const c1=make('c1','Fig. 1. Experimental apparatus.',.5,.62,.37)
  const c2=make('c2','Fig. 2. Vector result.',.5,.86,.37)
  const c3=make('c3','Fig. 3. Other result.',.5,.95,.37)
  const r = mixedPageFigures([title,c1,c2,c3],[title,c1,c2,c3],boxes,2,b=>b.text.startsWith('Fig.'))
  assert.equal(r.count,1)
  assert.deepEqual(r.blocks.map(b=>b.id),['left','c1-image','c1','c2','c3'])
  assert.ok(Math.abs(r.blocks[1].rect.w-.26)<.00001)
  assert.deepEqual(r.blocks.filter(b=>b.originalFigurePage).map(b=>b.id),['c2'])
  assert.equal(r.blocks[0],title)
})

test('single short math paragraphs are left alone', () => {
  const blocks = [{ id: 'a', kind: 'paragraph', text: 'x = y + 1', page: 2, y: 10 }]
  const merged = mergeFormulaFragments(blocks)
  assert.equal(merged.length, 1)
  assert.equal(merged[0].kind, 'paragraph')
})

const failed = results.filter((entry) => entry.ok === false)
console.log(`\n${results.length - failed.length}/${results.length} pdf-extraction tests passed`)
if (failed.length > 0) process.exitCode = 1
