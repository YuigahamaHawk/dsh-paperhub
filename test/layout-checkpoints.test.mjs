import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, readFile, readdir, writeFile, rm, cp, mkdir, stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {ReaderStore} from '../host/store.js'
import {createRpcSurface} from '../host/rpc.js'
import {createApi} from '../client-src/api.js'
import {CONTENT_REVISION} from '../client-src/content-revision.js'
import {createTabContentCache} from '../client-src/tab-content.js'

const id='checkpoint-test'
const baseline={kind:'pdf', pageCount:3, toc:[], figurePages:[], parser:{engine:'mineru'},
  pages:[{n:1,blocks:[{id:'joined',text:'across pages'}],flowBaseBlocks:[{id:'source-1',text:'across'}]},
    {n:2,blocks:[],flowBaseBlocks:[{id:'source-2',text:'pages'}]},
    {n:3,blocks:[{id:'source-3',text:'A new paragraph.'}]}]}
const page=n=>({n,blocks:[{id:'layout-'+n,text:'new '+n}],vision:{version:1}})
const meta=n=>({toc:[{title:'After page '+n}],figurePages:[n],visionLayoutModel:'fixture',visionLayoutErrors:[]})

async function fixture(t) {
  const dir=await mkdtemp(join(tmpdir(),'paperhub-checkpoints-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const store=new ReaderStore(dir)
  await store.init()
  const original=join(dir,'test.pdf')
  await writeFile(original,'%PDF-test')
  await store.addDoc({id,format:'pdf',name:'Test.pdf',storedPath:original,content:baseline})
  return {dir,store,base:store.paths.content(id),progress:store.paths.layoutProgress(id)}
}

test('a tab hit skips the body read, but sees fresh metadata, checkpoints, saves and restores', async t => {
  const {store,base}=await fixture(t)
  const route=createRpcSurface({store,version:'test'}).routes[0]
  const api=createApi({fetchImpl:(_url,options)=>route.fetch(new Request('http://local/api/dsh-reader/rpc', options))})
  t.after(()=>api.dispose())
  const cache=createTabContentCache()
  const initial=await cache.read(api,id)
  cache.remember(id,initial)
  assert.equal(initial.contentBytes,(await stat(base)).size)
  const read=store.readCurrentSnapshot.bind(store)
  let reads=0
  store.readCurrentSnapshot=(...args)=>{reads++;return read(...args)}
  await api.rpc('library.update',{id,patch:{title:'Updated'}})
  const hit=await cache.read(api,id)
  assert.equal(hit.doc.title,'Updated')
  assert.equal(hit.content,initial.content)
  assert.equal(reads,0)
  assert.equal((await api.rpc('library.get',{id,ifRevision:hit.revision})).content,undefined)
  await store.backupContent(id)
  const {runId}=await store.beginLayout(id,hit.revision)
  await store.saveLayoutPage(id,runId,page(2),meta(2))
  const partial=await cache.read(api,id)
  assert.notEqual(partial.revision,hit.revision)
  assert.deepEqual(partial.content.pages[1],page(2))
  assert.equal(partial.contentBytes,undefined)
  await store.saveContentSnapshot(id,{...partial.content,visionLayoutStatus:'complete'},runId)
  const final=await cache.read(api,id)
  cache.remember(id,final)
  assert.equal((await cache.read(api,id)).content,final.content)
  await store.restoreContentSnapshot(id)
  assert.deepEqual(JSON.parse(JSON.stringify((await cache.read(api,id)).content)),baseline)
  await store.removeDoc(id)
  await assert.rejects(cache.read(api,id),{code:'not-found'})
})

test('browser RPC keeps the revision through a layout, rejects stale edits and restores the backup', async t => {
  const {store}=await fixture(t)
  const route=createRpcSurface({store, version:'test'}).routes[0]
  const api=createApi({fetchImpl:(_url, options)=>route.fetch(new Request('http://local/api/dsh-reader/rpc', options))})
  t.after(()=>api.dispose())
  const stale=(await api.rpc('library.get',{id})).content
  const {runId}=await api.rpc('content.beginLayout',{id,expectedRevision:stale[CONTENT_REVISION]})
  await api.rpc('content.backup',{id,runId})
  await api.rpc('content.saveLayoutPage',{id,runId,page:page(3),meta:meta(3)})
  const {content:partial,revision}=await api.rpc('library.get',{id})
  assert.equal(partial[CONTENT_REVISION],revision)
  assert.deepEqual(partial.pages[2],page(3))
  await assert.rejects(api.rpc('content.save',{id,content:{...stale}}),{code:'layout-conflict'})
  await assert.rejects(api.rpc('content.backup',{id,expectedRevision:stale[CONTENT_REVISION]}),{code:'layout-conflict'})
  const final={...partial,visionLayoutStatus:'complete'}
  const saved=await api.rpc('content.save',{id,runId,content:final})
  assert.equal(final[CONTENT_REVISION],saved.revision)
  assert.ok(!JSON.stringify(final).includes(saved.revision))
  const restored=(await api.rpc('content.restore',{id})).content
  assert.deepEqual(JSON.parse(JSON.stringify(restored)),baseline)
  assert.notEqual(restored[CONTENT_REVISION],saved.revision)
  await assert.rejects(api.rpc('content.beginLayout',{id,expectedRevision:saved.revision}),{code:'layout-conflict'})
})

test('legacy envelope is unchanged during page writes; restart and backup materialize the same partial content',async t=>{
  const {dir,store,base,progress}=await fixture(t)
  const legacy=JSON.stringify({version:1,savedAt:123,content:baseline})
  await writeFile(base,legacy)
  const {runId}=await store.beginLayout(id)
  assert.deepEqual(await store.getContent(id),baseline)
  await store.saveLayoutPage(id,runId,page(3),meta(3))
  assert.equal(await readFile(base,'utf8'),legacy)
  assert.equal((await readdir(progress)).length,2)
  const partial=await store.getContent(id)
  assert.deepEqual(partial.pages.map(p=>p.blocks[0].id),['source-1','source-2','layout-3'])
  assert.equal(partial.visionLayoutStatus,'partial')
  assert.ok(!('parser' in partial))
  assert.deepEqual(partial.figurePages,[3])
  const reopened=new ReaderStore(dir)
  await reopened.init()
  assert.deepEqual(await reopened.getContent(id),partial)
  await reopened.backupContent(id)
  const next=(await reopened.beginLayout(id)).runId
  await assert.rejects(store.saveLayoutPage(id,runId,page(1),meta(1)),{code:'layout-conflict'})
  await reopened.saveLayoutPage(id,next,page(2),meta(2))
  assert.deepEqual((await reopened.getContent(id)).pages[2],page(3))
  assert.deepEqual(await reopened.restoreContent(id),partial)
  assert.deepEqual(await reopened.getContent(id),partial)
  await assert.rejects(store.saveContent(id,baseline,next),{code:'layout-conflict'})
})

test('crash between final base rename and checkpoint cleanup cannot replay old pages',async t=>{
  const {dir,store,progress}=await fixture(t)
  const {runId}=await store.beginLayout(id)
  await store.saveLayoutPage(id,runId,page(1),meta(1))
  const stale=join(dir,'stale-index')
  await cp(progress,stale,{recursive:true})
  await store.saveContent(id,{...baseline,visionLayoutStatus:'complete'},runId)
  await assert.rejects(stat(progress),{code:'ENOENT'})
  // Simulate seeing the old directory after the atomic publication of the new base.
  await cp(stale,progress,{recursive:true})
  const reopened=new ReaderStore(dir)
  await reopened.init()
  assert.deepEqual((await reopened.getContent(id)).pages,baseline.pages)
  await assert.rejects(reopened.saveLayoutPage(id,runId,page(2),meta(2)),{code:'layout-conflict'})
  const fresh=(await reopened.beginLayout(id)).runId
  await reopened.saveLayoutPage(id,fresh,page(2),meta(2))
  assert.equal((await reopened.getContent(id)).pages[0].blocks[0].id,'source-1')
})

test('concurrent page checkpoints and retries retain the last confirmed version of each page',async t=>{
  const {store,progress}=await fixture(t)
  const {runId}=await store.beginLayout(id)
  await Promise.all([2,1,3,1].map(n=>store.saveLayoutPage(id,runId,page(n),meta(n))))
  const partial=await store.getContent(id)
  assert.deepEqual(partial.pages,[page(1),page(2),page(3)])
  assert.deepEqual(partial.toc,meta(3).toc,'replaying page 1 preserves the latest document metadata')
  assert.equal((await readdir(progress)).length,4)
  // Invalid and uncommitted page files never replace acknowledged pages.
  await assert.rejects(store.saveLayoutPage(id,runId,{n:2,blocks:[]},meta(2)))
  await writeFile(join(progress,'orphan.json'),'partial')
  assert.deepEqual(await store.getContent(id),partial)
  await store.removeDoc(id)
  await assert.rejects(store.saveLayoutPage(id,runId,page(2),meta(2)))
  await assert.rejects(stat(store.paths.docDir(id)),{code:'ENOENT'})
})

test('index write failure preserves the prior page, and a subsequent retry commits', async t => {
  const {store,progress}=await fixture(t)
  const {runId}=await store.beginLayout(id)
  await store.saveLayoutPage(id,runId,page(1),meta(1))
  const original=await store.getContent(id)
  const timestamp=Date.now()
  const obstruction=join(progress,`index.json.${process.pid}.${timestamp}.tmp`)
  await mkdir(obstruction)
  const now=t.mock.method(Date,'now',()=>timestamp)
  try {
    await assert.rejects(store.saveLayoutPage(id,runId,page(2),meta(2)))
    assert.deepEqual(await store.getContent(id),original)
  } finally {
    now.mock.restore()
    await rm(obstruction,{recursive:true})
  }
  await store.saveLayoutPage(id,runId,page(2),meta(2))
  const recovered=await store.getContent(id)
  assert.deepEqual(recovered.pages.slice(0,2),[page(1),page(2)])
  assert.deepEqual(recovered.toc,meta(2).toc)
})

test('writers compare the exact content they opened; a restart keeps the acknowledged revision', async t => {
  const {dir,store}=await fixture(t)
  const opened=await store.getContentSnapshot(id)
  assert.deepEqual(opened.content,baseline)
  const first=await store.beginLayout(id,opened.revision)
  assert.equal((await store.getContentSnapshot(id)).revision,opened.revision)
  const one=await store.saveLayoutPage(id,first.runId,page(1),meta(1))
  const two=await store.saveLayoutPage(id,first.runId,page(2),meta(2))
  assert.notEqual(two.revision,one.revision)
  assert.notEqual(two.revision,opened.revision)
  const replay=await store.saveLayoutPage(id,first.runId,page(1),meta(1))
  assert.equal(replay.revision,two.revision)
  const other=new ReaderStore(dir)
  await other.init()
  const latest=await other.getContentSnapshot(id)
  assert.equal(latest.revision,two.revision)
  assert.deepEqual(latest.content.toc,meta(2).toc)
  await assert.rejects(other.beginLayout(id,opened.revision),{code:'layout-conflict'})
  await assert.rejects(other.saveContentSnapshot(id,baseline,undefined,one.revision),{code:'layout-conflict'})
  const resumed=await other.beginLayout(id,two.revision)
  assert.equal((await other.getContentSnapshot(id)).revision,two.revision)
  await assert.rejects(store.saveContentSnapshot(id,baseline,first.runId,two.revision),{code:'layout-conflict'})
  await other.backupContent(id)
  const committed=await other.saveContentSnapshot(id,{...latest.content,visionLayoutStatus:'complete'},resumed.runId,two.revision)
  assert.equal((await store.getContentSnapshot(id)).revision,committed.revision)
  const restored=await other.restoreContentSnapshot(id)
  assert.deepEqual(restored.content,latest.content)
  assert.notEqual(restored.revision,committed.revision)
  assert.notEqual(restored.revision,two.revision)
  await assert.rejects(store.beginLayout(id,committed.revision),{code:'layout-conflict'})
  assert.deepEqual(await store.getContentSnapshot(id),restored)
})
