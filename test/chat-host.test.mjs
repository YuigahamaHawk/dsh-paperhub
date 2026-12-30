import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReaderStore } from '../host/store.js'
import { AiGateway } from '../host/ai.js'
import { createRpcSurface } from '../host/rpc.js'

async function fixture(t, stream) {
  const directory = await mkdtemp(join(tmpdir(), 'paperhub-assistant-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = await new ReaderStore(join(directory, 'store')).init()
  const storedPath = join(directory, 'sample.pdf')
  await writeFile(storedPath, '%PDF-1.4\n')
  const { id } = await store.addDoc({ name: 'test.pdf', format: 'pdf', storedPath })
  const services = {
    llm: { listProviders: () => [{ id: 'mock', name: 'Private provider' }], stream },
    agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'Private model' }) },
  }
  const ai = new AiGateway({ ctx: { get: key => services[key] }, store })
  const surface = createRpcSurface({ store, ai, version: 'test' })
  const rpc = (method, params = {}) => surface.unary[method]({ ...params, id })
  const frames = []
  const ask = (context, signal = new AbortController().signal) => surface.streaming['ai.chat']({
    context: { title: 'Private title', docId: id, ...context },
    messages: [{ role: 'user', content: 'Private question' }],
  }, (_event, value) => frames.push(value), signal)
  return { store, id, rpc, frames, ask }
}

test('the assistant numbers retrieved sources without an explicit selection and reports only safe timing data', async t => {
  let request
  const { ask, frames, store, id } = await fixture(t, async function* (args) {
    request = args
    yield { type: 'reasoning-delta', text: 'Private reasoning' }
    yield { type: 'thinking-delta', delta: 'Private deliberation' }
    yield { type: 'text-delta', text: 'Private answer [S2]' }
    yield { type: 'usage', usage: { totalTokens: 18 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const passages = '[S2] P7 · Results\nPrivate findings.\n\n[S8] Printed reference.'
  await ask({ passages, citationIds: ['S2', 'S2', 'S1', 'Bad label.'] })
  assert.match(request.system, /Title: Private title/)
  assert.ok(request.system.includes(passages))
  assert.match(request.system, /only allowed labels for this answer are \[S2\]\./)
  assert.doesNotMatch(request.system, /\[S1\]|Bad label/)
  assert.deepEqual(frames.map(f => f.value?.stage ?? f.type), ['thinking', 'reasoning', 'delta', 'done'])
  assert.doesNotMatch(JSON.stringify(frames), /Private reasoning|Private deliberation/)
  assert.equal(frames.at(-1).value.text, 'Private answer [S2]')
  assert.equal(store.getDoc(id).stats.tokens, 18)
  const [timing] = await store.diagnosticsTail(1)
  assert.equal(timing.kind, 'ai-chat-timing')
  assert.equal(timing.payload.sources, 1)
  assert.equal(timing.payload.contextBytes, Buffer.byteLength(passages))
  assert.equal(timing.payload.inputBytes, Buffer.byteLength(request.system + 'Private question'))
  assert.equal(timing.payload.status, 'ok')
  assert.ok(Number.isFinite(timing.payload.firstReasoningMs) && Number.isFinite(timing.payload.firstTextMs))
  assert.ok(timing.payload.firstReasoningMs <= timing.payload.firstTextMs && timing.payload.firstTextMs <= timing.payload.totalMs)
  assert.equal(JSON.stringify(timing).includes(id), false)
  assert.doesNotMatch(JSON.stringify(timing), /Private|mock/)
})

test('only evidence within the byte limit is citeable and legacy clients keep their original stream sequence', async t => {
  const prompts = []
  const { ask, frames, store } = await fixture(t, async function* ({ system }) {
    prompts.push(system)
    yield { type: 'text-delta', text: 'answer' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  await store.patchSettings({ ai: { chat: { maxContextChars: 2000 } } })
  await ask({ sourceKind: 'media', text: '[S1] Figure 1', passages: '汉'.repeat(900) + '\n[S2] P12', citationIds: ['S1', 'S2'] })
  assert.match(prompts[0], /only allowed labels for this answer are \[S1\]\./)
  assert.doesNotMatch(prompts[0], /\[S2\]|�/)
  assert.match(prompts[0], /No figure or table image/)
  await ask({ citationIds: [], passages: 'No verifiable label.' })
  assert.match(prompts[1], /Do not add numbered source labels/)
  frames.length = 0
  await ask({ sourceKind: 'text', text: 'passage', passages: '[P7] Backing text' })
  assert.deepEqual(frames.map(f => f.type), ['delta', 'done'])
  assert.match(prompts[2], /Selected source[\s\S]*\[P7\] Backing text/)
})

test('a failed or cancelled request leaves a timing record without the upstream error or invented first text', async t => {
  const { ask, store } = await fixture(t, async function* () { throw new Error('Private error') })
  await assert.rejects(ask({ citationIds: [] }))
  await assert.rejects(ask({ citationIds: [] }, AbortSignal.abort()))
  const timings = await store.diagnosticsTail(2)
  assert.deepEqual(timings.map(timing => timing.payload.status), ['error', 'cancelled'])
  assert.ok(timings.every(timing => timing.payload.firstTextMs === null))
  assert.doesNotMatch(JSON.stringify(timings), /Private/)
})

test('OpenAI-compatible streams report reasoning once without exposing model reasoning', async t => {
  const { ask, store, frames } = await fixture(t)
  t.mock.method(globalThis, 'fetch', async () => {
    const deltas = [{ reasoning_content: 'Private reasoning' }, { reasoning: 'Private reasoning' }, { content: 'Answer' }]
    return new Response(deltas.map(delta => 'data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n').join('') + 'data: [DONE]\n\n')
  })
  await store.patchSettings({ ai: {
    providers: [{ id: 'test', baseURL: 'https://example.invalid', apiKey: 'test', models: ['mock'] }],
    active: { chat: { providerId: 'test', model: 'mock' } },
  } })
  await ask({ citationIds: [] })
  assert.deepEqual(frames.map(f => f.value?.stage ?? f.type), ['thinking', 'reasoning', 'delta', 'done'])
  assert.doesNotMatch(JSON.stringify(frames), /Private reasoning/)
  assert.equal(frames.at(-1).value.text, 'Answer')
})

test('compact chat append only acknowledges completed writes and propagates failures', async t => {
  const { rpc, store, id } = await fixture(t)
  const params = { compact: true, message: { id: 'u', role: 'user', content: 'Private question' } }
  assert.deepEqual(await rpc('aux.appendChat', params), { saved: true })
  assert.equal((await store.getAux(id)).chat[0].content, 'Private question')
  t.mock.method(store, 'mergeAux', async () => { throw new Error('write failed') })
  await assert.rejects(rpc('aux.appendChat', params), /write failed/)
})

test('append and replacement retain regeneration data, citation anchors and cached summary sources across reloads', async t => {
  const { rpc, store, id } = await fixture(t)
  const source = { kind: 'media', id: 'f12', title: 'Figure 12', page: 9, blockId: 'fig', mediaKind: 'figure', text: 'A caption' }
  const citations = [{ id: 'S1', blockId: 'p4', page: 9, section: 'Results', text: 'Original claim.' }]
  const user = { id: 'u', role: 'user', content: 'Explain', quote: 'A caption', task: 'chat', scope: 'section', source, createdAt: 1 }
  const assistant = { id: 'a', role: 'assistant', content: 'A claim [S1]', citations, model: 'Example', createdAt: 2 }
  await Promise.all([
    rpc('aux.appendChat', { message: { ...user, source: { ...source, figureImage: 'do not save' } } }),
    rpc('aux.set', { patch: { summary: assistant.content, summaryCitations: citations } }),
    rpc('aux.appendChat', { message: assistant }),
    rpc('aux.appendChat', { message: user }),
  ])
  const reopened = await new ReaderStore(store.dataDir).init()
  const aux = await reopened.getAux(id)
  assert.deepEqual(aux.chat, [user, assistant])
  assert.deepEqual(aux.summaryCitations, citations)
  await rpc('aux.set', { patch: { chat: aux.chat, summary: 'New summary' } })
  const updated = await store.getAux(id)
  assert.equal(updated.summaryCitations, undefined)
  assert.deepEqual(updated.chat, aux.chat)
})

test('chat notes survive clearing chat history and oversized or invalid metadata stays bounded', async t => {
  const { rpc } = await fixture(t)
  const note = '字'.repeat(35000)
  const target = { kind: 'chat', messageId: 'answer', blockId: 'b1', page: 4, excerpt: '🐳'.repeat(301) }
  const references = [
    { id: 'S1', blockId: '', text: 'invalid' },
    { id: 'S2', blockId: 'b1', text: 'x'.repeat(50000) },
    { id: 'S3', blockId: 'b2', text: 'y'.repeat(2000) },
  ]
  const { aux } = await rpc('aux.appendChat', { message: { id: 'answer', role: 'assistant', content: 'answer', citations: references } })
  assert.equal(aux.chat[0].citations.length, 1)
  assert.equal(aux.chat[0].citations[0].text.length, 48000)
  await rpc('annotations.save', { annotations: [
    { id: 'one', note, target },
    { id: 'two', note, target: { kind: 'chat' } },
    { id: 'three', note, target: { kind: 'reflow', start: 0, end: 1, blockId: 'b1' } },
  ] })
  await rpc('aux.set', { patch: { chat: [] } })
  const { annotations } = await rpc('annotations.list')
  assert.equal(annotations.length, 2)
  assert.deepEqual(annotations[0].target, { ...target, excerpt: '🐳'.repeat(300) })
  assert.equal(annotations[0].note, '字'.repeat(33333))
  assert.equal(annotations[1].note, '字'.repeat(6666))
})
