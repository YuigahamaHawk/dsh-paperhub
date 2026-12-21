import {test} from 'node:test'
import assert from 'node:assert/strict'
import {deflateRawSync} from 'node:zlib'
import {EventEmitter} from 'node:events'
import https from 'node:https'
import {zipStored,crc} from '../shared/zip-writer.js'
import {prepareImportFiles,collectDroppedFiles,abortImport} from '../client-src/import-sources.js'
import {openDocumentArchive} from '../client-src/epub.js'
import {publicAddress,normalizeImportUrl,documentLinks,fetchDocument,readPublicUrl} from '../host/remote-import.js'
import {createApi} from '../client-src/api.js'
import {loadPdfjs} from '../client-src/pdf-engine.js'
import {ReaderStore} from '../host/store.js'
import {createRpcSurface} from '../host/rpc.js'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,dirname,resolve} from 'node:path'

const bytes=text=>new TextEncoder().encode(text)
const file=(name,data)=>({name,size:data.byteLength,arrayBuffer:async()=>data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength)})

test('desktop PDF assets use the authenticated app origin, even with a loopback stream endpoint',t=>{
 const original=globalThis.window
 t.after(()=>{if(original===undefined)delete globalThis.window;else globalThis.window=original})
 globalThis.window={location:{href:'dsh-app://app/index.html',origin:'null',protocol:'dsh-app:'},__DSH_TRANSPORT__:{streamBaseUrl:'http://127.0.0.1:61598'}}
 const api=createApi()
 for(const path of ['pdf/pdf.mjs','pdf/pdf.worker.mjs','pdf/cmaps/','pdf/standard_fonts/']){
  assert.equal(api.assetUrl(path),'dsh-app://app/dsh-reader-assets/'+path)
 }
 window.location=new URL('https://reader.example/sub/page')
 assert.equal(api.assetUrl('/pdf/pdf.mjs'),'https://reader.example/dsh-reader-assets/pdf/pdf.mjs')
})

test('desktop PDF loader rejects auth and worker failures, retries and shares the successful module',async t=>{
 const moduleUrl='dsh-app://app/dsh-reader-assets/pdf/pdf.mjs',workerUrl='dsh-app://app/dsh-reader-assets/pdf/pdf.worker.mjs'
 const assets={moduleUrl,workerUrl},requests=[],revoked=[]
 const js=source=>new Response(source,{headers:{'content-type':'text/javascript; charset=utf-8'}})
 const source='export function getDocument(){};export const GlobalWorkerOptions={}'
 const queue=[new Response(null,{status:401}),new Response('<html>'),js(''),js(source),new Response(null,{status:404}),js(source),js('worker')]
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  requests.push(url)
  assert.equal(options.credentials,'same-origin')
  assert.equal(options.redirect,'error')
  return queue.shift()
 })
 // Node's ESM loader accepts data URLs in place of browser-only blob imports.
 const dataUrl='data:text/javascript,'+encodeURIComponent(source)
 t.mock.method(URL,'createObjectURL',blob=>blob.size===source.length?dataUrl:'blob:worker')
 t.mock.method(URL,'revokeObjectURL',url=>revoked.push(url))
 for(const pattern of [/401/,/格式/,/为空/,/404/])await assert.rejects(loadPdfjs(assets),pattern)
 const [first,second]=await Promise.all([loadPdfjs(assets),loadPdfjs(assets)])
 assert.equal(first,second)
 assert.equal(first.GlobalWorkerOptions.workerSrc,'blob:worker')
 assert.deepEqual(requests,[moduleUrl,moduleUrl,moduleUrl,moduleUrl,workerUrl,moduleUrl,workerUrl])
 assert.deepEqual(revoked,[dataUrl,dataUrl])
})

test('ZIP batch reads nested Chinese names, skips unrelated files and checks member CRC',async()=>{
 const data=zipStored([['资料/论文.pdf',bytes('%PDF-fixture')],['book.epub',bytes('epub fixture')],['readme.txt','not a paper']])
 const pack=openDocumentArchive(data.buffer)
 assert.deepEqual(pack.files.map(item=>item.relativePath),['资料/论文.pdf','book.epub']);assert.deepEqual(pack.skipped,['readme.txt'])
 assert.equal(new TextDecoder().decode(await pack.files[0].arrayBuffer()),'%PDF-fixture')
 const bad=data.slice();bad[30+bytes('资料/论文.pdf').length]^=1
 await assert.rejects(openDocumentArchive(bad.buffer).files[0].arrayBuffer(),/校验失败/)
})

test('ZIP member decompression supports real deflate, independent of EPUB parsing',async()=>{
 const name=Buffer.from('compressed/paper.pdf'),input=Buffer.from('%PDF-compressed fixture '.repeat(100)),payload=deflateRawSync(input)
 const local=Buffer.alloc(30+name.length);local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);local.writeUInt16LE(0x800,6);local.writeUInt16LE(8,8);local.writeUInt32LE(crc(input),14);local.writeUInt32LE(payload.length,18);local.writeUInt32LE(input.length,22);local.writeUInt16LE(name.length,26);name.copy(local,30)
 const central=Buffer.alloc(46+name.length);central.writeUInt32LE(0x02014b50);central.writeUInt16LE(20,4);central.writeUInt16LE(20,6);central.writeUInt16LE(0x800,8);central.writeUInt16LE(8,10);central.writeUInt32LE(crc(input),16);central.writeUInt32LE(payload.length,20);central.writeUInt32LE(input.length,24);central.writeUInt16LE(name.length,28);name.copy(central,46)
 const end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(1,8);end.writeUInt16LE(1,10);end.writeUInt32LE(central.length,12);end.writeUInt32LE(local.length+payload.length,16)
 const zip=Buffer.concat([local,payload,central,end]),pack=openDocumentArchive(zip)
 assert.deepEqual(Buffer.from(await pack.files[0].arrayBuffer()),input)
})

test('batch preparation isolates bad archives, rejects excessive input and respects cancellation',async()=>{
 const good=file('paper.pdf',bytes('%PDF-test')),bad=file('broken.zip',bytes('not zip'))
 const result=await prepareImportFiles([good,bad,file('notes.txt',bytes('skip'))])
 assert.equal(result.files.length,1);assert.equal(result.errors.length,1);assert.equal(result.skipped.length,1)
 await assert.rejects(prepareImportFiles([{name:'huge.pdf',size:301*1024*1024}]),/300 MB/)
 const controller=new AbortController();controller.abort();assert.throws(()=>abortImport(controller.signal),{name:'AbortError'})
 await assert.rejects(prepareImportFiles([good],{signal:controller.signal}),{name:'AbortError'})
})

test('folder drops read every directory chunk and retain relative paths',async()=>{
 const doc=name=>({name,isFile:true,file:done=>done(file(name,bytes('%PDF-file')))})
 const chunks=[[doc('one.pdf')],[doc('two.epub')],[]]
 const directory={name:'papers',fullPath:'/papers',isDirectory:true,createReader:()=>({readEntries:done=>done(chunks.shift())})}
 const files=await collectDroppedFiles({items:[{webkitGetAsEntry:()=>directory}],files:[]})
 assert.deepEqual(files.map(item=>item.relativePath),['papers/one.pdf','papers/two.epub'])
})

test('Finder metadata does not consume the batch budget or get parsed as PDF, EPUB or ZIP',async()=>{
 const papers=Array.from({length:101},(_,i)=>file(i+'.pdf',bytes('%PDF-fixture')))
 const sidecars=papers.map(paper=>({...paper,name:'._'+paper.name}))
 const result=await prepareImportFiles([...papers,...sidecars,
  {name:'._书.epub',size:301*1024*1024},
  {name:'._资料.zip',arrayBuffer(){assert.fail('must not open an AppleDouble file')}},
  {name:'entry.pdf',webkitRelativePath:'论文/__MACOSX/entry.pdf'},
  {name:'.DS_Store'},
 ])
 assert.deepEqual(result.files,papers)
 assert.deepEqual(result.errors,[])
 assert.equal(result.skipped.length,105)
 assert.ok(result.skipped.includes('论文/__MACOSX/entry.pdf'))
})

test('URL normalization supports DOI/arXiv but rejects credentials and non-HTTP protocols',()=>{
 assert.equal(normalizeImportUrl('https://arxiv.org/html/2403.07816v1#S1').href,'https://arxiv.org/pdf/2403.07816v1')
 assert.equal(normalizeImportUrl('https://arxiv.org/abs/1701.06538?x=y').href,'https://arxiv.org/pdf/1701.06538')
 assert.equal(normalizeImportUrl('10.1234/abc').href,'https://doi.org/10.1234/abc')
 for(const url of ['file:///secret.pdf','https://user:pass@example.org/a.pdf','javascript:alert(1)'])assert.throws(()=>normalizeImportUrl(url),/HTTP/)
})

// Drive the response and its idle timer explicitly so no network or wall-clock sleeps are needed.
function downloadFixture(t) {
 const addresses=[{address:'1.1.1.1',family:4},{address:'2606:4700:4700::1111',family:6}]
 const response=Object.assign(new EventEmitter(),{statusCode:200,headers:{}})
 let elapsed=0,expire,remaining
 t.mock.method(globalThis,'setTimeout',(fn,ms)=>{
  expire=fn
  remaining=ms
  return {refresh(){remaining=ms}}
 })
 const started=new Promise(ready=>{
  t.mock.method(https,'request',(_url,options,onResponse)=>{
   const req=new EventEmitter()
   req.end=()=>{
    options.signal.addEventListener('abort',()=>req.emit('error',new DOMException('aborted','AbortError')),{once:true})
    onResponse(response)
    ready(options)
   }
   return req
  })
 })
 function tick(ms){elapsed+=ms;remaining-=ms;if(remaining<=0)expire()}
 const transport=(url,options)=>readPublicUrl(url,{...options,resolve:async()=>addresses})
 return {started,response,addresses,transport,tick,get elapsed(){return elapsed}}
}

test('progress keeps a slow download alive and only validated addresses reach the socket',async t=>{
 const fixture=downloadFixture(t)
 const pending=fetchDocument('https://example.org/paper.pdf',{transport:fixture.transport})
 const options=await fixture.started
 assert.equal(options.agent,false)
 assert.equal(options.autoSelectFamily,true)
 options.lookup('example.org',{all:true},(error,ips)=>{assert.ifError(error);assert.deepEqual(ips,fixture.addresses)})
 for(const chunk of ['%PDF-','1.7 ','data']){
  fixture.tick(30_000)
  fixture.response.emit('data',Buffer.from(chunk))
 }
 fixture.response.emit('end')
 assert.equal(fixture.elapsed,90_000)
 assert.equal((await pending).bytes.toString(),'%PDF-1.7 data')
})

test('a stalled download reports a recoverable import timeout',async t=>{
 const fixture=downloadFixture(t)
 const pending=fetchDocument('https://example.org/paper.pdf',{transport:fixture.transport})
 const {signal}=await fixture.started
 fixture.response.emit('data',Buffer.from('%PDF-'))
 fixture.tick(45_000)
 await assert.rejects(pending,{code:'import-timeout',message:/超时/})
 assert.ok(signal.aborted)
})

test('DNS stalls time out and cancellation also interrupts the fallback resolver',async t=>{
 const fixture=downloadFixture(t),url=new URL('https://example.org/paper.pdf')
 const pending=readPublicUrl(url,{resolve:()=>new Promise(()=>{})})
 fixture.tick(45_000)
 await assert.rejects(pending,{code:'import-timeout'})
 const controller=new AbortController()
 const fallback=readPublicUrl(url,{
  signal:controller.signal,
  resolve:async()=>[{address:'198.18.1.1',family:4}],
  fallbackResolve:()=>{controller.abort();return new Promise(()=>{})},
 })
 await assert.rejects(fallback,{code:'aborted'})
})

test('a landing page preserves timeout details and can still use another candidate',async()=>{
 const input='https://example.org/landing'
 const transport=async url=>{
  if(url.pathname==='/landing')return {status:200,headers:{},bytes:Buffer.from('<html><a href="/a.pdf"><a href="/b.pdf">')}
  throw Object.assign(new Error('网址拉取超时'),{code:'import-timeout'})
 }
 await assert.rejects(fetchDocument(input,{transport}),{code:'import-timeout'})
 const result=await fetchDocument(input,{transport:url=>url.pathname==='/b.pdf'
  ? {status:200,headers:{},bytes:Buffer.from('%PDF-fixture')}
  : transport(url)})
 assert.equal(result.name,'b.pdf')
})

test('user cancellation interrupts an active download immediately',async t=>{
 const fixture=downloadFixture(t),controller=new AbortController()
 const pending=fetchDocument('https://example.org/paper.pdf',{transport:fixture.transport,signal:controller.signal})
 await fixture.started
 controller.abort()
 await assert.rejects(pending,{code:'aborted'})
})

test('the document deadline spans redirects and stops further landing page requests',async t=>{
 const deadline=new AbortController(),visited=[]
 const clock=t.mock.method(AbortSignal,'timeout',()=>deadline.signal)
 const transport=async(url,{signal})=>{
  visited.push(url.pathname)
  assert.equal(signal,deadline.signal)
  if(url.pathname==='/start')return {status:302,headers:{location:'/landing'}}
  if(url.pathname==='/landing')return {status:200,headers:{},bytes:Buffer.from('<html><a href="/a.pdf"><a href="/b.pdf">')}
  deadline.abort()
  signal.throwIfAborted()
 }
 await assert.rejects(fetchDocument('https://example.org/start',{transport}),{code:'import-timeout'})
 assert.deepEqual(visited,['/start','/landing','/a.pdf'])
 assert.equal(clock.mock.callCount(),1)
 assert.equal(clock.mock.calls[0].arguments[0],300_000)
})

test('remote imports block private, mapped, reserved and mixed public/private DNS addresses',async()=>{
 for(const address of ['127.0.0.1','10.1.1.1','169.254.169.254','192.168.1.1','172.16.0.1','100.64.0.1','::1','::ffff:127.0.0.1','fe80::1','2001:0db8::1'])assert.equal(publicAddress(address),false,address)
 assert.equal(publicAddress('1.1.1.1'),true);assert.equal(publicAddress('2606:4700:4700::1111'),true)
 await assert.rejects(readPublicUrl(new URL('http://127.0.0.1/private.pdf')),/内网/)
 await assert.rejects(readPublicUrl(new URL('https://example.org/a.pdf'),{resolve:async()=>[{address:'1.1.1.1',family:4},{address:'127.0.0.1',family:4}]}),/内网/)
 let fallbackCalled=false
 await assert.rejects(readPublicUrl(new URL('https://example.org/a.pdf'),{resolve:async()=>[{address:'198.18.1.1',family:4}],fallbackResolve:async()=>{fallbackCalled=true;return[{address:'127.0.0.1',family:4}]}}),/内网/)
 assert.equal(fallbackCalled,true)
})

test('URL retrieval follows redirects, recognizes file signatures and discovers citation PDF links',async()=>{
 const visited=[]
 const transport=async url=>{
  visited.push(url.href)
  if(url.pathname==='/doi')return{status:302,headers:{location:'/paper'},bytes:Buffer.alloc(0)}
  if(url.pathname==='/paper')return{status:200,headers:{'content-type':'text/html'},bytes:Buffer.from('<html><head><meta content="A &amp; B" name="citation_title"><meta name="citation_pdf_url" content="/download?id=1&amp;format=pdf"></head></html>')}
  return{status:200,headers:{'content-type':'application/octet-stream','content-disposition':"attachment; filename*=UTF-8''%E8%AE%BA%E6%96%87.pdf"},bytes:Buffer.from('%PDF-1.7 fixture')}
 }
 const document=await fetchDocument('https://papers.example/doi',{transport})
 assert.equal(document.format,'pdf');assert.equal(document.name,'论文.pdf');assert.equal(document.title,'A & B');assert.equal(visited.length,3);assert.match(visited[2],/id=1&format=pdf/)
 assert.deepEqual(documentLinks('<meta name="citation_pdf_url" content="file:///private.pdf">','https://x.example').urls,[])
 await assert.rejects(fetchDocument('https://x.example/no-file',{transport:async()=>({status:200,headers:{},bytes:Buffer.from('<html><p>Sign in required</p></html>')})}),/未提供/)
})

test('cancelling a URL RPC is not a connection failure and is never retried',async()=>{
 let calls=0
 const api=createApi({fetchImpl:async(_url,init)=>{calls++;return new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(new Error('cancelled'))))}})
 const controller=new AbortController(),request=api.rpc('import.fetchUrl',{url:'https://x.example/a.pdf'},{signal:controller.signal})
 controller.abort();await assert.rejects(request,error=>error.code==='aborted');assert.equal(calls,1);assert.equal(api.getConnection().status,'connected');api.dispose()
})

test('download staging is readable by token and a commit assigns its target folder atomically',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'reader-import-test-')),store=new ReaderStore(dir)
 try{
  await store.init();const surface=createRpcSurface({store,version:'test'}),folder=await store.createFolder('Batch')
  const staged=await store.saveUpload('paper.pdf','pdf',Buffer.from('%PDF-staged fixture'))
  const fileRoute=surface.routes.find(route=>route.path.endsWith('/file'))
  const response=await fileRoute.fetch(new Request('http://local/api/dsh-reader/file?uploadId='+staged.uploadId))
  assert.equal(await response.text(),'%PDF-staged fixture');assert.equal(response.headers.get('cache-control'),'no-store')
  await assert.rejects(surface.unary['upload.commit']({uploadId:staged.uploadId,folderId:'missing-folder'}),/文件夹/)
  assert.equal(store.listDocs().length,0)
  const committed=await surface.unary['upload.commit']({uploadId:staged.uploadId,folderId:folder.id,meta:{title:'Staged'},content:{kind:'pdf',pages:[]}})
  assert.equal(committed.doc.folderId,folder.id)
  assert.equal((await fileRoute.fetch(new Request('http://local/api/dsh-reader/file?uploadId='+staged.uploadId))).status,404)
  assert.equal((await fileRoute.fetch(new Request('http://local/api/dsh-reader/file?uploadId=../../private'))).status,404)
 }finally{assert.equal(dirname(resolve(dir)),resolve(tmpdir()));await rm(dir,{recursive:true,force:true})}
})

test('ZIP traversal paths are rejected and member limits are enforced before reading file bytes',async()=>{
 const zip=zipStored([['ab/p.pdf',bytes('%PDF-fixture')]])
 for(let i=0;i<zip.length-8;i++)if(new TextDecoder().decode(zip.subarray(i,i+8))==='ab/p.pdf')zip.set(bytes('../p.pdf'),i)
 assert.throws(()=>openDocumentArchive(zip.buffer),/不安全/)
 await assert.rejects(prepareImportFiles(Array.from({length:201},(_,i)=>file(i+'.pdf',bytes('x')))),/200/)
})
