import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {READER_CSS} from '../client-src/styles.js'
import {normalizeTabs,closeTab,moveTab} from '../shared/reader-tabs.js'
import {zipStored} from '../shared/zip-writer.js'
import {sanitizeMathElement} from '../shared/mathml.js'
import {findInBlocks,indexDocumentSearch} from '../shared/document-search.js'
import {shellRenderHealth} from '../shared/render-health.js'
import {matchMathSpacing,resolveReadingAnchor, reflowBlockAtPdfPoint, pdfPointScrollTop, visiblePdfPoint} from '../client-src/source-anchors.js'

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
