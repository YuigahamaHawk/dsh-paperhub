import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { transform } from 'esbuild'
import { translatableIndex } from '../shared/translation-blocks.js'
import * as translationEngines from '../shared/translation-engines.js'
import * as modelFailures from '../shared/model-failures.js'

// Run the production service with its unused JSX rendering imports stubbed.
const defaults = { ai: { targetLang: 'zh-CN', translate: { auto: true, batchSize: 3, concurrency: 1 } } }
const deps = {
  react: { createElement() {} },
  './store.jsx': { DEFAULT_SETTINGS: defaults },
  './ui.jsx': {},
  './icons.jsx': {},
  './util.js': {},
  '../shared/translation-blocks.js': { translatableIndex },
  '../shared/translation-engines.js': translationEngines,
  '../shared/model-failures.js': modelFailures,
}
const source = await readFile(new URL('../client-src/translate.jsx', import.meta.url), 'utf8')
const { code } = await transform(source, { loader: 'jsx', format: 'cjs', target: 'node20' })
const module = { exports: {} }
new Function('require', 'module', 'exports', code)(id => deps[id], module, module.exports)
const { createTranslationService } = module.exports

test('tab returns share only identical in-flight translation cache reads',async t=>{
  const calls=[]
  const api={rpc(method,params){
    assert.equal(method,'ai.translationCache')
    return new Promise(resolve=>calls.push({params,resolve}))
  }}
  const blocks=[{id:'same',kind:'paragraph',text:'Initial text'}]
  const service=createTranslationService({api,settings:defaults,docId:'return',blocks})
  t.after(()=>service.dispose())
  const a=service.restoreCached(),b=service.restoreCached()
  assert.equal(calls.length,1)
  service.setBlocks([{...blocks[0],text:'Changed text'}])
  const c=service.restoreCached()
  service.setLang('fr')
  const d=service.restoreCached()
  assert.equal(calls.length,3)
  calls[0].resolve({translations:['旧文']})
  calls[1].resolve({translations:['新文']})
  calls[2].resolve({translations:[null]})
  assert.deepEqual(await Promise.all([a,b,c,d]),[0,0,0,0])
  const retry=service.restoreCached()
  assert.equal(calls[3].params.targetLang,'fr')
  calls[3].resolve({translations:['Nouveau texte']})
  assert.equal(await retry,1)
})

function setup(t, options = {}, useStream = false) {
  const blocks = Array.from({ length: 7 }, (_, n) => ({ id: String(n), kind: 'paragraph', text: 'Passage ' + n }))
  const calls = [], waiting = [], resumes = []
  const api = {
    rpc(method, params, {signal} = {}) {
      if (method === 'ai.resumeProvider') {
        resumes.push(params)
        return Promise.resolve({resumed:true})
      }
      return request(method, params, undefined, signal)
    },
  }
  if (useStream) api.stream = request
  function request(method, params, handlers, signal) {
      assert.equal(method, 'ai.translate')
      return new Promise((resolve, reject) => {
        const ids = params.texts.map(text => text.split(' ').at(-1))
        signal?.addEventListener('abort', () => reject(new Error('cancelled')), {once:true})
        calls.push({
          ids, signal, params, resolve,
          progress: (index, text) => handlers?.onProgress({items:[{index,text}]}),
          finish: () => resolve({ translations: ids.map(id => '译文 ' + id) }),
          fail: (error = new Error('connection closed')) => reject(error),
        })
        for (const listener of waiting.splice(0)) listener()
      })
  }
  const settings = { ai: { ...defaults.ai, translate: { ...defaults.ai.translate, ...options } } }
  const service = createTranslationService({ api, settings, blocks })
  t.after(() => service.dispose())
  return { service, blocks, calls, resumes, api, async at(index) {
    while (!calls[index]) await new Promise(resolve => waiting.push(resolve))
    return calls[index]
  } }
}

test('reflow reusing a fragment ID and object cannot retain a partial or late translation', { timeout: 3000 }, async t => {
  const { service, blocks, at } = setup(t, { batchSize: 3 }, true)
  service.setEnabled(true)
  const original = await at(0)
  original.progress(0, '旧片段')
  blocks[0].text += ' joined with its continuation.'
  blocks[2].text += ' and a second part.'
  service.setBlocks([blocks[0], blocks[2]])
  assert.equal(service.get('0'), undefined)
  original.progress(1, '已移除')
  original.progress(2, '延迟的旧译文')
  original.finish()
  const rerun = await at(1)
  assert.deepEqual(rerun.params.texts, [blocks[0].text, blocks[2].text])
  assert.equal(service.get('1'), undefined)
  assert.equal(service.get('2').status, 'loading')
  rerun.progress(0, '完整自然段')
  assert.equal(service.get('0').text, '完整自然段')
  assert.equal(service.get('0').source, blocks[0].text)
  rerun.finish()
})

test('one visible batch starts first and free slots translate off-screen paragraphs without scrolling', { timeout: 3000 }, async t => {
  const { service, at } = setup(t, { concurrency: 2 })
  service.setViewport(['4', '5'])
  service.setEnabled(true)
  assert.equal(service.stats.queued, 7)
  assert.equal(service.autoPending('0'), false)
  const visible = await at(0), background = await at(1)
  assert.deepEqual(visible.ids, ['4', '5'])
  assert.deepEqual(background.ids, ['0', '1', '2'])
  background.finish()
  assert.deepEqual((await at(2)).ids, ['3', '6'])
  assert.equal(service.get('4').status, 'loading')
})

test('the next request favors the new viewport over unsent work from the old viewport', { timeout: 3000 }, async t => {
  const { service, calls, at } = setup(t, { batchSize: 1 })
  service.setViewport(['3', '4'])
  service.setEnabled(true)
  const first = await at(0)
  assert.deepEqual(first.ids, ['3'])
  service.setViewport(['6', '5'])
  first.finish()
  assert.deepEqual((await at(1)).ids, ['6'])
  assert.equal(calls.length, 2)
})

test('automatic work pauses with translation off and resumes without repeating completed results', { timeout: 3000 }, async t => {
  const { service, calls, at } = setup(t, { batchSize: 1 })
  service.setViewport(['3', '4'])
  service.setEnabled(true)
  const first = await at(0)
  service.setEnabled(false)
  first.finish()
  await new Promise(setImmediate)
  assert.equal(service.get('3').status, 'done')
  assert.equal(service.stats.queued, 0)
  assert.equal(calls.length, 1)
  service.setEnabled(true)
  assert.deepEqual((await at(1)).ids, ['4'])
})

test('manual full-document translation uses viewport priority with automatic translation disabled', { timeout: 3000 }, async t => {
  const { service, calls, at } = setup(t, { auto: false })
  service.setViewport(['5'])
  service.setEnabled(true)
  assert.equal(service.stats.queued, 0)
  assert.equal(calls.length, 0)
  service.requestAll()
  const first = await at(0)
  assert.deepEqual(first.ids, ['5'])
  first.finish()
  assert.deepEqual((await at(1)).ids, ['0', '1', '2'])
})

test('streamed results display immediately and survive a later failure in the same request', { timeout:3000 }, async t=>{
  const {service,at}=setup(t,{},true)
  service.setViewport(['4','5'])
  service.setEnabled(true)
  const batch=await at(0)
  batch.progress(0,'已完成的译文')
  assert.equal(service.get('4').text,'已完成的译文')
  assert.equal(service.get('5').status,'loading')
  batch.fail()
  await at(1)
  assert.equal(service.get('4').status,'done')
  assert.equal(service.get('5').status,'error')
})

test('changing translation language cancels obsolete requests and rejects their late results', {timeout:3000}, async t=>{
  const {service,at}=setup(t,{batchSize:1},true)
  service.setViewport(['5'])
  service.setEnabled(true)
  const old=await at(0)
  service.setLang('ja')
  assert.equal(old.signal.aborted,true)
  const next=await at(1)
  assert.deepEqual(next.ids,['5'])
  old.progress(0,'旧译文')
  assert.equal(service.get('5').status,'loading')
  next.progress(0,'新しい訳文')
  assert.equal(service.get('5').text,'新しい訳文')
})

test('updated concurrency applies to the current document while a batch is running', {timeout:3000}, async t=>{
  const {service,at}=setup(t,{batchSize:1},true)
  service.setEnabled(true)
  const first=await at(0)
  service.setScheduling({batchSize:2,concurrency:2})
  const second=await at(1)
  assert.deepEqual(first.ids,['0'])
  assert.deepEqual(second.ids,['1','2'])
  assert.equal(service.get('0').status,'loading')
})

test('auth failures pause only when the host trips, preserve streamed and in-flight results, then resume missing work', {timeout:3000}, async t=>{
  const {service,at,calls,resumes}=setup(t,{concurrency:2,batchSize:2},true)
  service.setEnabled(true)
  const first=await at(0),other=await at(1)
  first.resolve({errors:Array(2).fill({code:'model-auth',message:'HTTP 401'})})
  const last=await at(2)
  assert.equal(service.stats.pausedCode,'')
  last.progress(0,'完成 4')
  last.resolve({errors:[null,{code:'model-auth-paused',message:'Sign in again.'}]})
  await new Promise(setImmediate)
  other.finish()
  await new Promise(setImmediate)
  assert.equal(service.stats.pausedCode,'model-auth-paused')
  assert.equal(service.get('4').text,'完成 4')
  assert.equal(service.stats.done,3)
  assert.equal(service.stats.errors,3)
  assert.equal(service.stats.queued,1)
  assert.equal(calls.length,3)
  service.setViewport(['6'])
  service.setScheduling({batchSize:4,concurrency:1})
  service.setEnabled(false)
  service.setEnabled(true)
  await new Promise(resolve=>setTimeout(resolve,65))
  assert.equal(calls.length,3)
  await Promise.all([service.resume(),service.resume()])
  assert.deepEqual(resumes,[{task:'translate',modelRef:{providerId:'dsh',model:''}}])
  assert.equal(service.stats.pausedCode,'')
  const visible=await at(3)
  assert.deepEqual(visible.ids,['6'])
  visible.finish()
  const missing=await at(4)
  assert.deepEqual(missing.ids,['0','1','5'])
  assert.equal(missing.params.force,false)
  missing.finish()
  await new Promise(setImmediate)
  assert.equal(service.stats.done,7)
})

test('one paragraph retry after quota exhaustion does not restart automatic document translation', {timeout:3000}, async t=>{
  const {service,at,calls,resumes}=setup(t,{batchSize:1},true)
  service.setEnabled(true)
  ;(await at(0)).fail({code:'model-quota',message:'HTTP 402'})
  await new Promise(setImmediate)
  assert.equal(service.stats.pausedCode,'model-quota')
  const retry=service.retry('0')
  const only=await at(1)
  assert.deepEqual(only.ids,['0'])
  assert.equal(only.params.force,false)
  only.finish()
  await retry
  assert.equal(resumes.length,1)
  assert.equal(calls.length,2)
  assert.equal(service.stats.errors,0)
  assert.equal(service.stats.queued,6)
  assert.equal(service.stats.pausedCode,'model-quota')
  await service.resume()
  assert.deepEqual((await at(2)).ids,['1'])
})

test('rate-limited manual work stays paused when reset fails, and a new provider discards that pause', {timeout:3000}, async t=>{
  const {service,at,calls,api}=setup(t,{auto:false,batchSize:1},true)
  service.setEnabled(true)
  service.requestAll()
  ;(await at(0)).fail({code:'model-rate-limit',message:'Try later.'})
  await new Promise(setImmediate)
  assert.equal(service.stats.pausedCode,'model-rate-limit')
  assert.equal(service.autoPending('1'),false)
  api.rpc=async()=>{throw new Error('offline')}
  await service.resume()
  assert.equal(service.stats.resumeError,'offline')
  assert.equal(service.stats.pausedCode,'model-rate-limit')
  assert.equal(calls.length,1)
  service.setModelRef({providerId:'different',model:'example'})
  const first=await at(1)
  assert.equal(service.stats.pausedCode,'')
  assert.equal(service.stats.resumeError,'')
  assert.equal(first.params.modelRef.providerId,'different')
})

test('resume catches the first transient rate-limited passage as well as the later provider pause', {timeout:3000}, async t=>{
  const {service,at}=setup(t,{batchSize:1},true)
  service.setEnabled(true)
  ;(await at(0)).fail({code:'model-rate-transient',message:'HTTP 429'})
  ;(await at(1)).fail({code:'model-rate-limit',message:'HTTP 429'})
  await new Promise(setImmediate)
  assert.equal(service.stats.pausedCode,'model-rate-limit')
  service.setScheduling({batchSize:7,concurrency:1})
  await service.resume()
  const next=await at(2)
  assert.deepEqual(next.ids.toSorted(),service.blockIds)
  assert.equal(next.params.force,false)
})
