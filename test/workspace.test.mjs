import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {READER_CSS} from '../client-src/styles.js'
import {normalizeTabs,closeTab,moveTab} from '../shared/reader-tabs.js'
import {createTabContentCache} from '../client-src/tab-content.js'
import {CONTENT_REVISION} from '../client-src/content-revision.js'
import {readingBatches,revealReadingTarget,sectionLookup} from '../client-src/reflow-batches.js'
import {zipStored} from '../shared/zip-writer.js'
import {sanitizeMathElement} from '../shared/mathml.js'
import {findInBlocks,indexDocumentSearch} from '../shared/document-search.js'
import {readingContent,readingAnnotations} from '../client-src/reading-flow.js'
import {listRows,alignedListRows,listSegments,listMarkdown} from '../client-src/reading-list.js'
import {applyLayoutPlan} from '../client-src/layout-plan.js'
import {shellRenderHealth} from '../shared/render-health.js'
import {changesReadingGeometry,snapshotReadingPosition,restoreReadingPosition} from '../client-src/reflow-position.js'
import {PAPER_THEMES,resolvePaper} from '../client-src/util.js'
import {matchMathSpacing,resolveReadingAnchor, reflowBlockAtPdfPoint, pdfPointScrollTop, visiblePdfPoint, originalPointInBlock} from '../client-src/source-anchors.js'

test('tab bodies obey both limits and never substitute a stale or closed snapshot', async () => {
 const cache=createTabContentCache({limit:2,budget:10})
 const api={rpc:async (_, {id,ifRevision})=>ifRevision
   ? {doc:{id},unchanged:true,revision:ifRevision}
   : {doc:{id},content:{[CONTENT_REVISION]:id},revision:id,contentBytes:4}}
 const visit=async (id,size)=>{
   const snapshot=await cache.read(api,id)
   cache.remember(id,{...snapshot,contentBytes:size??snapshot.contentBytes})
   return snapshot.content
 }
 const first=await visit('a'),second=await visit('b')
 assert.equal(await visit('a'),first)
 await visit('c')
 assert.notEqual((await cache.read(api,'b')).content,second)
 const big=await visit('d',8)
 assert.notEqual((await cache.read(api,'a')).content,first)
 assert.equal((await cache.read(api,'d')).content,big)
 cache.retain(['a'])
 assert.notEqual((await cache.read(api,'d')).content,big)
 const tooBig=await visit('e',11)
 assert.notEqual((await cache.read(api,'e')).content,tooBig)
 const saved=await visit('f')
 saved[CONTENT_REVISION]='edited'
 assert.notEqual((await cache.read(api,'f')).content,saved)
 const legacy={doc:{id:'g'},content:{pages:[]}}
 assert.equal(await cache.read({rpc:async()=>legacy},'g'),legacy)
})

test('late reflow anchors need only nearby batches while section lookup covers hidden headings',()=>{
 const blocks=Array.from({length:1801},(_,i)=>({id:'b'+i,text:'Paragraph '+i}))
 blocks[400].sourceIds=['merged-heading']
 const batches=readingBatches(blocks)
 const target=1312
 const seen=revealReadingTarget(new Set(),target,blocks.length)
 assert.deepEqual([...seen],[40,41])
 assert.ok(batches[40].end===target&&batches[41].start===target)
 assert.equal(batches.at(-1).end,blocks.length)
 assert.equal(revealReadingTarget(seen,target,blocks.length),seen)
 const start=revealReadingTarget(seen,0,blocks.length)
 assert.deepEqual([...start],[40,41,0])
 assert.deepEqual([...revealReadingTarget(start,1800,blocks.length)],[40,41,0,56])
 const chapters=[{blockId:'b20'},{blockId:'merged-heading'},{blockId:'b1350'}]
 const section=sectionLookup(blocks,chapters)
 assert.equal(section('b0'),null)
 assert.equal(section('b1312'),chapters[1])
 assert.equal(section('b1350'),chapters[2])
})

test('paper selection overrides the reading theme in both directions and auto follows it',()=>{
  for (const dark of [true,false]) {
    const auto=dark ? PAPER_THEMES.dark : PAPER_THEMES.light
    assert.equal(resolvePaper({},dark),auto)
    assert.equal(resolvePaper({appearance:{paper:'auto'}},dark),auto)
    for(const [paper,palette] of Object.entries(PAPER_THEMES)) {
      assert.equal(resolvePaper({appearance:{paper}},dark),palette)
    }
  }
})

test('paper controls, secondary text and active accents stay legible on the page and on raised surfaces',()=>{
  function luminance(hex) {
    const [r,g,b]=hex.slice(1).match(/../g).map(channel=>{
      const v=parseInt(channel,16)/255
      return v<=.04045 ? v/12.92 : ((v+.055)/1.055)**2.4
    })
    return .2126*r+.7152*g+.0722*b
  }
  for(const [paper,palette] of Object.entries(PAPER_THEMES)) {
    for(const color of ['fg','muted','accent']) for(const layer of ['bg','surface']) {
      const a=luminance(palette[color]),b=luminance(palette[layer])
      assert.ok((Math.max(a,b)+.05)/(Math.min(a,b)+.05)>=4.5,paper+' '+color+' on '+layer)
    }
  }
})

test('reflow preserves the reading line only for geometry changes in the same active document',()=>{
 const initial={docId:'a',appearance:{fontSize:18},sidebarWidth:320}
 for(const key of ['pageWidth','wideMode','fontFamily','fontSize','paragraphSpacing','lineHeight']) {
   assert.equal(changesReadingGeometry(initial,{...initial,appearance:{...initial.appearance,[key]:22}}),true)
 }
 assert.equal(changesReadingGeometry(initial,{...initial,sidebarWidth:0}),true)
 assert.equal(changesReadingGeometry(initial,{...initial,appearance:{...initial.appearance,paper:'dark'}}),false)
 assert.equal(changesReadingGeometry(initial,{...initial,docId:'b',sidebarWidth:0}),false)
 assert.equal(changesReadingGeometry(initial,{...initial,docId:null,sidebarWidth:0}),false)
})

test('font and width changes keep the paragraph at its viewport offset without accumulating rounding error',()=>{
 let height=120, measures=0
 const root={clientHeight:690,scrollTop:120000-45,getBoundingClientRect:()=>({top:80}),
   querySelectorAll:()=>items,contains:el=>items.includes(el)}
 const items=Array.from({length:1400},(_,idx)=>({getBoundingClientRect:()=>{
   measures++
   const top=80+height*idx-root.scrollTop
   return {top,bottom:top+height,height}
 }}))
 const point=snapshotReadingPosition(root)
 assert.equal(point.block,items[1000])
 assert.equal(point.offset,45)
 assert.ok(measures<20)
 height=180.0004
 restoreReadingPosition(root,point)
 root.scrollTop=Math.round(root.scrollTop)
 assert.equal(root.scrollTop,179955)
 assert.equal(snapshotReadingPosition(root,point),point)
 root.scrollTop+=180
 assert.equal(snapshotReadingPosition(root,point).block,items[1001])
 root.scrollTop=0
 assert.equal(snapshotReadingPosition(root,point),null)
 items.length=0
 restoreReadingPosition(root,point)
 assert.equal(root.scrollTop,0)
})

test('a long paragraph follows a character on the current line across a large change of line wrapping',()=>{
 let width=100
 const root={clientHeight:690,scrollTop:700,getBoundingClientRect:()=>({top:0}),querySelectorAll:()=>[block],contains:el=>el===block}
 const text={length:9000,data:'line',parentElement:{closest:()=>null}}
 const block={contains:node=>node===text,getBoundingClientRect:()=>({top:-root.scrollTop,bottom:2000,height:2700}),
   ownerDocument:{
     createTreeWalker:()=>({nextNode:()=>text}),
     createRange:()=>({
       startContainer:text,selectNodeContents(){},setStart(node,index){this.index=index},setEnd(){},
       getBoundingClientRect(){
         if(this.index===undefined)return block.getBoundingClientRect()
         const top=Math.floor(this.index/width)*30-root.scrollTop
         return {top,bottom:top+25,height:25}
       },
     })
   }
 }
 const point=snapshotReadingPosition(root)
 assert.equal(point.glyph.index,2849)
 width=50
 restoreReadingPosition(root,point)
 assert.equal(point.glyph.getBoundingClientRect().top,140)
})

test('saved tabs discard duplicates, missing documents and invalid ids and bound open sessions',()=>{
 assert.deepEqual(normalizeTabs(['a','b','a','missing',null],['a','b']),['a','b'])
 assert.equal(normalizeTabs(Array.from({length:80},(_,i)=>'doc'+i)).length,32)
})
test('closing the active tab selects its neighbor; closing another preserves the active tab',()=>{
 assert.deepEqual(closeTab(['a','b','c'],'b','b'),{tabs:['a','c'],nextId:'c'})
 assert.deepEqual(closeTab(['a','b','c'],'c','c'),{tabs:['a','b'],nextId:'b'})
 assert.deepEqual(closeTab(['a'],'a','a'),{tabs:[],nextId:null})
 assert.deepEqual(closeTab(['a','b','c'],'a','c'),{tabs:['b','c'],nextId:'c'})
 assert.deepEqual(moveTab(['a','b','c'],'c','a'),['c','a','b'])
})

test('first PDF batch and opening scroll resolve the same reading anchor after reflow', () => {
 const blocks = [{id:'a',page:1}, {id:'joined',page:4,sourceIds:['p4-old']}, {id:'b',page:5}]
 const saved = {locator:'a'}
 assert.deepEqual(resolveReadingAnchor(blocks, {}, saved), {index:0,blockId:'a',offset:40})
 assert.deepEqual(resolveReadingAnchor(blocks, {locator:'p4-old',blockOffset:20}, saved), {index:1,blockId:'joined',offset:-20})
 assert.deepEqual(resolveReadingAnchor(blocks, {locator:'p4-removed',blockOffset:150}, saved), {index:1,blockId:'joined',offset:40})
 assert.equal(resolveReadingAnchor(blocks, {locator:null,scrollTop:0}, saved), null)
 assert.equal(resolveReadingAnchor(blocks, {}, {locator:'removed-epub-block'}), null)
})

test('switching an original PDF page back to reflow follows its source region, including merged blocks', () => {
 const first = {id:'start', page:1, sourceIds:['tail'], sourceRect:{y:0.8, h:0.1}}
 const tail = {id:'tail', page:2, sourceRect:{y:0.05, h:0.16}}
 const figure = {id:'figure', page:2, rect:{y:0.55, h:0.25}}
 const pages = [{n:1,blocks:[first]}, {n:2,flowBaseBlocks:[tail,figure],blocks:[figure]}, {n:3,blocks:[{id:'legacy'}]}]
 assert.equal(reflowBlockAtPdfPoint(pages,2,0.14), 'start')
 assert.equal(reflowBlockAtPdfPoint(pages,2,0.72), 'figure')
 assert.equal(reflowBlockAtPdfPoint(pages,2,0.48), 'figure')
 assert.equal(reflowBlockAtPdfPoint(pages,3,0.50), 'legacy')
 assert.equal(reflowBlockAtPdfPoint(pages,4,0.50), null)
})

test('original PDF zoom keeps the same physical point under the reading line and clamps document edges', () => {
 const page = {dataset:{page:'9'},getBoundingClientRect:()=>({top:-216,bottom:584,height:800})}
 const root = {scrollTop:2400,scrollHeight:6000,clientHeight:640,getBoundingClientRect:()=>({top:100}),querySelectorAll:()=>[page]}
 const point = visiblePdfPoint(root)
 assert.deepEqual(point, {page:9,y:0.5})
 assert.equal(pdfPointScrollTop(root,page,point.y),2400)
 const resized = {getBoundingClientRect:()=>({top:784,bottom:1984,height:1200})}
 assert.equal(pdfPointScrollTop(root,resized,point.y),3600)
 assert.equal(pdfPointScrollTop({...root,scrollHeight:3000},resized,point.y),2360)
})
test('EPUB archive starts with uncompressed mimetype and writes Unicode names and valid offsets',()=>{
 const data=zipStored([['mimetype','application/epub+zip'],['目录.xhtml','123456789']]),view=new DataView(data.buffer)
 assert.equal(view.getUint32(0,true),0x04034b50)
 assert.equal(view.getUint16(8,true),0)
 assert.equal(new TextDecoder().decode(data.slice(30,38)),'mimetype')
 const second=30+8+20
 assert.equal(view.getUint32(second+14,true),0xcbf43926)
 assert.equal(view.getUint16(second+6,true),0x800)
 const end=data.length-22,central=view.getUint32(end+16,true)
 assert.equal(view.getUint32(central,true),0x02014b50)
 assert.equal(view.getUint16(end+10,true),2)
 assert.throws(()=>zipStored([['../escape','x']]),/Invalid archive path/)
})

test('MathML preserves formula structure but drops active content and untrusted attributes',()=>{
 const token=text=>({nodeType:3,nodeValue:text})
 const el=(localName,children=[],attributes=[])=>({nodeType:1,localName,childNodes:children,attributes:attributes.map(([name,value])=>({name,value}))})
 const root=el('math',[el('mfrac',[el('mi',[token('x')]),el('mn',[token('2')])]),el('annotation-xml',[el('script',[token('evil()')])])],[['display','inline'],['onclick','evil()'],['href','https://external.invalid']])
 const result=sanitizeMathElement(root)
 assert.match(result.html,/<mfrac><mi>x<\/mi><mn>2<\/mn><\/mfrac>/);assert.equal(result.text,'x2')
 assert.ok(!/onclick|href|script|annotation|evil/.test(result.html))
})

function seam() {
 const fragment = (n,text,y) => {
   const rect = {x:.1,y,w:.77,h:.025}
   const id = 'b'+n, block={id,kind:'paragraph',text,page:n,sourceRect:rect,sourceIds:[id]}
   return {n,vision:{mediaFallback:true},layoutFailed:true,blocks:[block],visionSourceBlocks:[{...block}]}
 }
 const pages = [fragment(7,'Recruit the team and',.91),fragment(8,'check the reports.',.04)]
 pages[0].blocks.unshift({id:'box',kind:'pageFigure',page:7,mediaFallback:true,rect:{x:.1,y:.1,w:.8,h:.4}})
 return {pages,visionLayoutErrors:pages.map(p=>({page:p.n,stage:'validation',code:'media-caption'}))}
}
test('a verified seam projects one natural paragraph with page-specific search and annotation offsets',()=>{
 const doc=seam(),copy=structuredClone(doc)
 const view=readingContent(doc),blocks=view.pages.flatMap(p=>p.blocks)
 const hit = findInBlocks(blocks,'team and\ncheck the')[0]
 assert.deepEqual([hit.blockId,hit.page,hit.endPage,hit.match],['b7',7,8,'team and check the'])
 assert.equal(findInBlocks(blocks,'reports')[0].page,8)
 assert.equal(findInBlocks(blocks,'Recruit')[0].endPage,undefined)
 assert.equal(view.pages[1].blocks.length,0)
 assert.equal(reflowBlockAtPdfPoint(view.pages,8,.05),'b7')
 assert.equal(originalPointInBlock(view.pages,blocks.at(-1),.1,findInBlocks(blocks,'reports')[0]).page,8)
 assert.equal(originalPointInBlock(view.pages,blocks.at(-1),.1).page,7)
 const original={text:'check',target:{blockId:'b8',kind:'reflow',start:0,end:5}}
 const [note]=readingAnnotations([original],blocks)
 assert.equal(note.target.blockId,'b7')
 assert.equal(blocks.at(-1).text.slice(note.target.start,note.target.end),'check')
 assert.equal(original.target.blockId,'b8')
 assert.deepEqual(doc,copy)
})
test('reading projection rejects uncertain text, unrelated pages and unverified material at the seam',()=>{
 for(const edit of [
   d=>d.pages[1].n++,
   d=>d.pages[1].blocks[0].kind='heading',
   d=>d.pages[0].blocks[0].rect.h=.85,
   d=>d.pages[1].visionSourceBlocks=[],
   d=>d.pages[1].vision.mediaFallback=false,
   d=>d.pages[0].blocks.at(-1).text='No.',
   d=>d.visionLayoutErrors.push({page:7,brokenTableLink:true}),
 ]) {
   const doc=seam();edit(doc)
   assert.equal(readingContent(doc).pages[1].blocks.length,1)
 }
})
test('ordinary joins and older saved flow bases share exact page offsets after dehyphenation',()=>{
 const doc=seam(); doc.visionLayoutErrors=[]
 for (const page of doc.pages) {page.layoutFailed=false;page.vision={}}
 doc.pages[0].blocks.at(-1).text='A cross-'
 doc.pages[1].blocks[0].text='ing.'
 const saved=applyLayoutPlan(doc,null,{inferContinuations:true}).content
 const joined=saved.pages[0].blocks.at(-1)
 assert.equal(joined.text,'A crossing.')
 assert.equal(joined.sourceRanges[0].end,7)
 delete joined.sourceRanges
 assert.equal(findInBlocks(readingContent(saved).pages[0].blocks,'ing.')[0].page,8)
})
test('list items follow the original lines and nesting without changing the indexed text or formula spans',()=>{
 const text='1. Example x. (a) Check. 2. Finish.'
 const lines=['1. Example x.','(a) Check.','2. Finish.']
 const src = new Map(lines.map((s,i)=>[i,{text:s,sourceRect:{x:i===1?.15:.1}}]))
 const rows=listRows({text,sourceIds:[0,1,2]},src)
 assert.deepEqual(rows.map(r=>r.depth),[0,1,0])
 assert.deepEqual(listMarkdown(text,rows).split('\n'),[lines[0],'    '+lines[1],lines[2]])
 const segs=listSegments(rows,[{type:'text',text:'1. Example '},{type:'math',source:'x'},{type:'text',text:'. (a) Check. 2. Finish.'}])
 assert.equal(segs.flat().map(s=>s.source??s.text).join(''),text)
 assert.equal(segs[0][1].source,'x')
 assert.equal(alignedListRows(rows,'1. 示例 (a) 检查 2. 结束').length,3)
 assert.equal(alignedListRows(rows,'1. 示例 3. 结束'),null)
 assert.equal(listRows({text:'1. Value 3.14 was observed. 4.2 is larger.'},new Map()),null)
})

test('document search includes completed Chinese translations and bounds large result sets',()=>{
 const blocks=[{id:'network',text:'Network scale.',page:11},{id:'bad',text:'Incomplete.'}]
 const entries=new Map([['network',{status:'done',text:'网络规模。公式为 ⟦DSHMATH_A⟧。'}],['bad',{status:'loading',text:'网络规模。'}]])
 assert.equal(findInBlocks(blocks,'网络规模',{entries}).length,0)
 assert.deepEqual(findInBlocks(blocks,'网络规模',{entries,translated:true}).map(hit=>[hit.blockId,hit.translated]),[['network',true]])
 assert.equal(findInBlocks(blocks,'DSHMATH',{entries,translated:true}).length,0)
 assert.equal(findInBlocks([{id:'many',text:'test '.repeat(200)}],'test').length,80)
})

test('search pages every match, including repeated words with different offsets in a block',()=>{
 const blocks=[{id:'a',page:1,text:'İ [a] '.repeat(82)},{id:'b',page:2,text:'[A] '.repeat(81)}]
 const results=indexDocumentSearch(blocks,'[a]')
 assert.equal(results.total,163)
 assert.deepEqual([results.slice(0).length,results.slice(80).length,results.slice(160).length],[80,80,3])
 assert.deepEqual(results.slice(80,3).map(h=>[h.blockId,h.start,h.match]),[['a',482,'[a]'],['a',488,'[a]'],['b',0,'[A]']])
 assert.deepEqual(results.slice(162,1),results.slice(160).slice(-1))
 assert.deepEqual(results.slice(163),[])
 assert.equal(indexDocumentSearch(blocks,' ').total,0)
})

test('search translated formulas at displayed offsets and skip translations of an older source',()=>{
 const record={enabled:true,maths:1,source:'x + z ends',segments:[{type:'math',source:'x + z',latex:'x+z'},{type:'text',text:' ends'}]}
 const blocks=[{id:'b',text:record.source}]
 const entries=new Map([['b',{status:'done',source:'⟦DSHMATH_A⟧ ends',text:'值 ⟦DSHMATH_A⟧ 结束'}]])
 const options={entries,translated:true,inlineEntries:{b:{record}}}
 assert.deepEqual(indexDocumentSearch(blocks,'结束',options).slice(0,1).map(h=>[h.translated,h.start]),[[true,8]])
 assert.equal(indexDocumentSearch(blocks,'DSHMATH',options).total,0)
 entries.get('b').source='a previous equation'
 assert.equal(indexDocumentSearch(blocks,'结束',options).total,0)
})

test('restored search selection follows its source when translations add earlier matches',()=>{
 const blocks=[{id:'a',text:'graph'},{id:'b',text:'A graph in a graph.'}]
 const query='graph', original=indexDocumentSearch(blocks,query)
 const hit=original.slice(2,1)[0]
 assert.equal(original.positionOf(hit),2)
 const options={entries:new Map([['a',{status:'done',source:'graph',text:'graph graph'}]]),translated:true}
 const bilingual=indexDocumentSearch(blocks,query,options)
 assert.equal(bilingual.positionOf(hit),4)
 assert.equal(bilingual.positionOf(bilingual.slice(1,1)[0]),1)
 assert.equal(bilingual.positionOf({...hit,query:'unrelated'}),-1)
 assert.equal(indexDocumentSearch([{id:'b',text:'A graph in a graph changes.'}],query).positionOf(hit),-1)
})

test('annotations survive math glyph spacing changes and refuse ambiguous or altered prose',()=>{
 const prefix='Here, ', math='α k = 0 . 1 min ( k / 200 , 1 )', tail=' at iteration'
 const text=prefix+math+tail, quote='Here, αk = 0.1 min(k/200, 1) at iteration'
 const spans=[{element:{},start:prefix.length,end:prefix.length+math.length}]
 assert.deepEqual(matchMathSpacing(text,quote,spans),{start:0,length:text.length})
 assert.equal(matchMathSpacing(text+' '+text,quote,spans),null)
 assert.equal(matchMathSpacing(text,quote.replace('iteration','itera tion'),spans),null)
 assert.equal(matchMathSpacing(text,quote.replace('200','100'),spans),null)
})

test('startup recognizes the workspace tab header and list cards, and still rejects missing chrome',()=>{
 const body='<main class="dr-root"><header class="dr-workspace-bar"></header><section class="dr-library"><div class="dr-listrow">'+ 'Saved document. '.repeat(80)+'</div></section></main>'
 const result=shellRenderHealth(body)
 assert.equal(result.ok,true);assert.equal(result.hasHeader,true);assert.equal(result.hasCards,true)
 assert.equal(shellRenderHealth(body.replace('dr-workspace-bar','missing')).ok,false)
})

// Opt into real CSS layout without making Chromium a required build dependency.
test('window controls clear the library and scrolling tabs at both toolbar breakpoints', {
  skip: !process.env.PAPERHUB_CHROME && 'Set PAPERHUB_CHROME to a Chrome or Chromium executable',
}, t => {
  const dir = mkdtempSync(join(tmpdir(), 'paperhub-bar-'))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  const file = join(dir, 'bar.html')
  writeFileSync(file, `<!doctype html><style>body{margin:0}${READER_CSS}</style>
    <div class="dr-root" style="--dsh-frame-top-clearance:56px"><header class="dr-workspace-bar">
      <div class="dr-document-tabs">
        <button class="dr-document-tab dr-library-tab">Library</button>
        <div class="dr-document-strip">${'<div class="dr-document-tab-wrap">Paper</div>'.repeat(12)}</div>
      </div>
    </header><div class="dr-body"></div></div>
    <script>
      const strip = document.querySelector('.dr-document-strip')
      const library = document.querySelector('.dr-library-tab')
      function measure(platform, clearance) {
        document.documentElement.dataset.platform = platform
        document.body.style.setProperty('--dsh-frame-leading-clearance', clearance)
        strip.scrollLeft = strip.scrollWidth
        const body = document.querySelector('.dr-body').getBoundingClientRect()
        return [library.getBoundingClientRect().left, body.left, body.top, strip.scrollLeft > 0,
          strip.getBoundingClientRect().left >= library.getBoundingClientRect().right]
      }
      const results = [measure('darwin','160px'), measure('darwin','84px'), measure('darwin',''),
        measure('darwin','173px'), measure('win32','84px'), measure('','48px')]
      document.body.textContent = JSON.stringify(results)
    </script>`)
  for (const [width, gutter] of [[1280,12],[600,6]]) {
    const html = execFileSync(process.env.PAPERHUB_CHROME, [
      '--headless','--disable-background-networking','--no-first-run','--dump-dom',
      '--user-data-dir='+join(dir,'profile'), '--window-size='+width+',700', pathToFileURL(file).href,
    ], {encoding:'utf8', timeout:20000, stdio:['ignore','pipe','pipe']})
    const actual = JSON.parse(html.match(/<body[^>]*>([^<]*)<\/body>/)[1])
    assert.deepEqual(actual, [160,84,gutter,173,gutter,gutter].map((x,i)=>[x,0,i<4?56:43,true,true]))
  }
})
