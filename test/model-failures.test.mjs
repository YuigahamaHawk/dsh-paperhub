import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AiGateway } from '../host/ai.js'
import { ProviderGuard } from '../host/provider-guard.js'
import { createRpcSurface } from '../host/rpc.js'
import { ReaderStore } from '../host/store.js'
import { isModelPaused, modelFailureCode, modelFailureMessage } from '../shared/model-failures.js'

const rejection = { message: '400: {"message":"upstream (http 401) <html><title>401 Authorization Required</title></html>"}' }
const request = { messages: [{ role: 'user', content: 'Question' }] }
const page = n => ({ n, imageBase64: 'YQ==', candidates: [{ id: 'body', text: 'Body' }] })
const boundary = id => ({ id, fromPage: 1, toPage: 2, tail: 'Tail', head: 'Head' })

function fixture() {
  const calls = [], images = [], cache = new Map()
  const state = { provider: 'workbuddy', failure: null }
  const llm = {
    listProviders: () => [{ id: 'workbuddy' }, { id: 'deepseek-account' }],
    listModels: async () => [{ id: 'test', inputModalities: ['text', 'image'] }],
    async *stream(config) {
      calls.push(config.provider)
      if (state.failure) {
        yield { type: 'finish', reason: { kind: 'error', failure: state.failure } }
        return
      }
      const text = config.system?.includes('professional translator') ? '["译文"]'
        : config.system?.includes('Determine whether each pair') ? '{"decisions":[{"id":"one","decision":"merge"}]}'
        : config.messages[0].content.length > 1 ? '{"page":1,"regions":[],"textBlocks":[{"kind":"paragraph","ids":[1]}]}' : 'Answer'
      yield { type: 'text-delta', text }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const services = {
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: state.provider, model: 'test' }) },
    attachments: { async saveImage(image) { images.push(image.name); return { attachmentId: 'x' } } },
  }
  const store = {
    getSettings: () => ({ ai: { active: {}, targetLang: 'zh-CN', translate: { batchSize: 6 } } }),
    getCachedReflow: async key => cache.get(key) ?? null, setCachedReflow: async (key, value) => cache.set(key, value),
    getCachedTranslation: async key => cache.get(key) ?? null, setCachedTranslation: async (key, value) => cache.set(key, value),
  }
  return { gateway: new AiGateway({ ctx: { get: name => services[name] }, store }), state, calls, images }
}

test('provider classification handles nested gateway errors, not article numbers or reader login', () => {
  for (const error of [rejection, { status: 401 }, { code: 'gateway_auth' }, { kind: 'AUTH' }, '401: sign in']) {
    assert.equal(modelFailureCode(error), 'model-auth')
    assert.doesNotMatch(modelFailureMessage(error), /html|400:/)
  }
  assert.equal(modelFailureCode({ code: 'quota_exceeded', message: 'code 6004' }), 'model-rate-limit')
  assert.equal(modelFailureCode('HTTP 429'), 'model-rate-transient')
  assert.equal(modelFailureCode({ code: 'insufficient_quota', status: 429 }), 'model-quota')
  assert.equal(modelFailureCode('HTTP 402'), 'model-quota')
  assert.equal(modelFailureCode({ status: 400, message: 'code 14018' }), 'model-quota')
  assert.equal(modelFailureCode('fetch failed'), 'model-network')
  assert.equal(modelFailureMessage({ code: 'model-auth-paused' }, key => key), 'ai.failure.authPaused')
  for (const code of ['unauthorized', 'inline-source', 'translate-incomplete', 'vision-ownership', 'aborted']) {
    assert.equal(modelFailureCode({ code, message: 'Missing number 6004 in HTTP 401' }), code)
    assert.equal(isModelPaused({ code }), false)
  }
})

test('PDF cache survives JPEG encoder changes but never a replaced PDF, route, candidate or rendering version', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'paperhub-cache-'))
  t.after(() => rm(dir, {recursive:true,force:true}))
  const store = new ReaderStore(dir)
  await store.init()
  const docId = '1234567890abcdef'
  store.library.docs.push({ id:docId, format:'pdf' })
  await mkdir(store.paths.docDir(docId),{recursive:true})
  const file = store.originalPath(docId)
  await writeFile(file, 'first PDF')
  const { gateway, calls, images, state } = fixture()
  gateway.store.pdfDigest = id => store.pdfDigest(id)
  const render = { ...page(1), renderVersion:43, width:900, height:1200 }
  const run = (diff, cacheOnly=true) => gateway.visionLayout({ docId, cacheOnly, pages:[{...render,...diff}] })
  const initial = await run({},false)
  assert.equal(initial.pages[0].error,undefined)
  const again = await run({imageBase64:'Yg=='})
  assert.equal(again.cachedPages,1)
  assert.equal(again.pages[0].evidence.imageHash,initial.pages[0].evidence.imageHash)
  for (const diff of [{renderVersion:44},{width:901},{candidates:[{id:'body',text:'Changed'}]}]) {
    assert.equal((await run(diff)).pages[0].code,'vision-cache-miss')
  }
  state.provider='deepseek-account'
  assert.equal((await run({})).pages[0].code,'vision-cache-miss')
  state.provider='workbuddy'
  await writeFile(file, 'a different PDF')
  assert.equal((await run({})).pages[0].code,'vision-cache-miss')
  assert.equal(calls.length,1)
  assert.equal(images.length,1)
})

test('exact legacy hits can migrate, a validation-only retry never uploads an image on cache mismatch', async () => {
  const { gateway, calls } = fixture()
  await gateway.visionLayout({ pages: [page(1)] })
  gateway.store.pdfDigest = async () => 'pdf'
  const retry = imageBase64 => gateway.visionLayout({ docId:'pdf', cacheOnly:true, pages:[{ ...page(1), renderVersion:43, width:600,height:800,imageBase64 }] })
  assert.equal((await retry('Yg==')).pages[0].code,'vision-cache-miss')
  assert.equal((await retry('YQ==')).cachedPages,1)
  assert.equal((await retry('Yg==')).cachedPages,1)
  assert.equal(calls.length,1)
})

test('three rejected requests across tasks pause one DSH provider, preserve caches and resume via RPC', async () => {
  const { gateway, state, calls, images } = fixture()
  const one = { pages: [page(1)] }
  assert.equal((await gateway.visionLayout(one)).pages[0].error, undefined)
  await gateway.translate({ texts: ['Saved'] })
  await gateway.reviewParagraphBoundaries({ boundaries: [boundary('one')] })

  state.failure = rejection
  const rejected = await gateway.translate({ texts: ['A', 'B', 'C', 'D'] })
  assert.deepEqual(rejected.errors.map(e => e.code), Array(4).fill('model-auth'))
  assert.equal((await gateway.visionLayout({ pages: [page(2)] })).pages[0].code, 'model-auth')
  await assert.rejects(gateway.chat(request), { code: 'model-auth-paused' })
  const batch = await gateway.visionLayout({ pages: [page(1), page(2), page(3)] })
  assert.equal(batch.cachedPages, 1)
  assert.equal(batch.pages.find(p => p.n === 1).textBlocks[0].ids[0], 'body')
  assert.ok(batch.pages.filter(p => !p.cached).every(p => p.code === 'model-auth-paused' && !p.error.includes('<html>')))
  assert.deepEqual((await gateway.translate({ texts: ['Saved', 'New'] })).translations, ['译文', null])
  const { decisions } = await gateway.reviewParagraphBoundaries({ boundaries: [boundary('one'), boundary('two')] })
  assert.equal(decisions[0].decision, 'merge')
  assert.equal(decisions[1].code, 'model-auth-paused')
  assert.equal(calls.length, 6)
  assert.equal(images.length, 2)

  state.failure = null
  state.provider = 'deepseek-account'
  assert.equal((await gateway.chat(request)).text, 'Answer')
  state.provider = 'workbuddy'
  await assert.rejects(gateway.chat(request), { code: 'model-auth-paused' })
  const store = Object.create(ReaderStore.prototype)
  store.init = async () => {}
  const rpc = createRpcSurface({ store, ai: gateway, parser: {} }).unary['ai.resumeProvider']
  await assert.rejects(rpc({ task: 'invalid' }), { code: 'bad-request' })
  assert.deepEqual(await rpc({ task: 'translate' }), { resumed: true })
  assert.equal((await gateway.chat(request)).text, 'Answer')
  assert.equal(calls.length, 8)
})

test('late success cannot reopen a pause and stale failures cannot close a new session', async () => {
  let now = 0
  const guard = new ProviderGuard(() => now)
  const route = { kind: 'dsh', provider: 'workbuddy' }
  const run = send => guard.run(route, null, send)
  const auth = async () => { throw rejection }
  let succeed, reject
  const lateSuccess = run(() => new Promise(resolve => { succeed = resolve }))
  const lateFailure = run(() => new Promise((_, fail) => { reject = fail }))
  for (const code of ['model-auth', 'model-auth', 'model-auth-paused']) await assert.rejects(run(auth), { code })
  succeed('cached when complete')
  assert.equal(await lateSuccess, 'cached when complete')
  await assert.rejects(run(() => assert.fail('Paused route issued another request')), { code: 'model-auth-paused' })
  guard.resume(route)
  reject({ status: 402 })
  await assert.rejects(lateFailure, { code: 'model-quota' })
  assert.equal(await run(() => 'ok'), 'ok')
  await assert.rejects(run(auth), { code: 'model-auth' })
  await assert.rejects(run(auth), { code: 'model-auth' })
  await run(() => 'ok')
  await assert.rejects(run(auth), { code: 'model-auth' })
  await assert.rejects(run(() => { throw { status: 402 } }), { code: 'model-quota' })
  now = 59_999
  await assert.rejects(run(() => 'blocked'), { code: 'model-quota' })
  now++
  assert.equal(await run(() => 'available'), 'available')
})

test('paused automatic vision keeps the actual image model cache without querying the catalog', async () => {
  const { gateway, state, calls } = fixture()
  let catalogs = 0
  gateway.llm().listModels = async () => {
    catalogs++
    return [{ id: 'test', inputModalities: ['text'] }, { id: 'camera', inputModalities: ['image'] }]
  }
  const input = { pages: [page(1)] }
  const first = await gateway.visionLayout(input)
  assert.equal(first.pages[0].request.model, 'camera')
  state.failure = { code: 'hard_credit' }
  await assert.rejects(gateway.chat(request), { code: 'model-quota' })
  const cached = await gateway.visionLayout(input)
  assert.equal(cached.cachedPages, 1)
  assert.equal(cached.pages[0].request.model, 'camera')
  assert.equal(calls.length, 2)
  assert.equal(catalogs, 1)
  gateway.resumeProvider('vision')
  await gateway.visionLayout(input)
  assert.equal(catalogs, 2)
})

test('per-unit translation repair stops at the third failed request and keeps streamed results', async () => {
  const { gateway } = fixture()
  const calls = [], progress = []
  gateway.llm().stream = async function* (config) {
    calls.push(config)
    if (calls.length === 1) yield { type: 'text-delta', text: '{"index":0,"text":"已完成部分"}\n' }
    else { yield { type: 'finish', reason: { kind: 'error', failure: rejection } }; return }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const texts = ['Finished', 'Next', 'Another', 'Final', 'Pending', 'Waiting', 'Later']
  const result = await gateway.translate({ texts, onProgress: p => progress.push(...p.items) })
  assert.equal(calls.length, 4)
  assert.deepEqual(progress.map(item => item.text), ['已完成部分'])
  assert.deepEqual(result.errors.map(e => e?.code), [
    undefined, 'model-auth', 'model-auth', 'model-auth-paused', 'model-auth-paused', 'model-auth-paused', 'model-auth-paused',
  ])
  const cached = await gateway.translate({ texts })
  assert.equal(cached.translations[0], '已完成部分')
  assert.equal(cached.cached[0], true)
  assert.equal(calls.length, 4)
})

test('a blocked provider does not prevent the successful pages already in flight from being cached', async () => {
  const { gateway } = fixture()
  let resolve, requests = 0
  const first = new Promise(done => { resolve = done })
  gateway.llm().stream = async function* (config) {
    requests++
    if (config.messages[0].content[1].attachment.attachmentId === 'reader-page-1.jpg') {
      await first
      yield { type: 'text-delta', text: '{"page":1,"regions":[],"textBlocks":[{"kind":"paragraph","ids":[1]}]}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } else {
      yield { type: 'finish', reason: { kind: 'error', failure: rejection } }
    }
  }
  gateway.ctx.get('attachments').saveImage = async image => ({ attachmentId: image.name })
  const batch = await gateway.visionLayout({
    pages: Array.from({ length: 24 }, (_, i) => page(i + 1)),
    onProgress: ({ suggestion }) => { if (suggestion.code === 'model-auth-paused') resolve() },
  })
  assert.ok(requests <= 6 && requests >= 4, 'only in-flight calls may finish after pausing')
  assert.ok(batch.pages.find(p => p.n === 1).request)
  const count = requests
  const again = await gateway.visionLayout({ pages: [page(1), page(2)] })
  assert.equal(again.cachedPages, 1)
  assert.equal(again.pages.find(p => p.n === 2).code, 'model-auth-paused')
  assert.equal(requests, count)
})

test('custom HTTP and streaming failures distinguish brief limits, repeated limits and quota', async t => {
  const settings = { ai: { active: { chat: { providerId: 'custom' } }, providers: [
    { id: 'custom', name: 'Test', models: ['m'], baseURL: 'https://example.invalid', apiKey: 'fixture' },
  ] } }
  const gateway = new AiGateway({ store: { getSettings: () => settings } })
  const responses = [
    () => new Response('', { status: 429, headers: { 'Retry-After': '1' } }),
    () => new Response('', { status: 429 }),
    () => new Response('data: {"error":{"type":"insufficient_quota"}}\n\n'),
    () => new Response('', { status: 429, headers: { 'Retry-After': '30' } }),
  ]
  const fetch = t.mock.method(globalThis, 'fetch', async () => responses.shift()())
  await assert.rejects(gateway.chat(request), { code: 'model-rate-transient' })
  await assert.rejects(gateway.chat(request), { code: 'model-rate-limit' })
  await assert.rejects(gateway.chat(request), { code: 'model-rate-limit' })
  assert.equal(fetch.mock.callCount(), 2)
  gateway.resumeProvider('chat')
  await assert.rejects(gateway.chat(request), { code: 'model-quota' })
  await assert.rejects(gateway.chat(request), { code: 'model-quota' })
  assert.equal(fetch.mock.callCount(), 3)
  gateway.resumeProvider('chat')
  await assert.rejects(gateway.chat(request), { code: 'model-rate-limit' })
})
