import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReaderStore } from '../host/store.js'
import { AiGateway } from '../host/ai.js'
import { candidatesForPage } from '../client-src/vision-render.js'
import { mapVisionReferences, buildVisionLayoutInput } from '../host/vision-prompt.js'
import { decodeVisionReply } from '../host/vision-response.js'
import { applyVisionLayout } from '../client-src/vision-layout.js'

const results = []
async function test(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`  ok  ${name}`)
  } catch (error) {
    results.push({ name, ok: false })
    console.error(`FAIL  ${name}: ${error?.stack ?? error}`)
  }
}

function content() {
  return {
    pages: [
      {
        n: 3,
        blocks: [
          { id: 'p3b0', kind: 'paragraph', text: 'body before' },
          { id: 'p3b1', kind: 'paragraph', text: 'caption candidate', rect: { x: 0.1, y: 0.2, w: 0.3, h: 0.05 } },
          { id: 'p3b2', kind: 'caption', text: 'Figure 2 caption' },
        ],
      },
    ],
  }
}

await test('vision region replaces an existing candidate rect and role', () => {
  const out = applyVisionLayout(content(), {
    pages: [{ n: 3, regions: [{ id: 'r1', kind: 'figure', candidateIds: ['p3b1'], bbox: [0.05, 0.1, 0.95, 0.6], captionId: 'p3b2', confidence: 0.9 }] }],
  })
  const block = out.content.pages[0].blocks.find((item) => item.id === 'p3b1')
  assert.equal(block.kind, 'figure')
  assert.ok(Math.abs(block.rect.x - 0.05) < 1e-9)
  assert.ok(Math.abs(block.rect.w - 0.9) < 1e-9)
  assert.equal(block.rect.y, 0.1)
  assert.equal(out.content.pages[0].blocks.find((item) => item.id === 'p3b2').kind, 'caption')
  assert.equal(out.regions, 1)
})

await test('vision region without a candidate becomes a new image block at its anchor', () => {
  const out = applyVisionLayout(content(), {
    pages: [{ n: 3, regions: [{ id: 'r1', kind: 'algorithm', candidateIds: [], bbox: [0.1, 0.1, 0.9, 0.5], afterBlockId: 'p3b0', number: '1', renderAs: 'image' }] }],
  })
  const created = out.content.pages[0].blocks.find((block) => block.id.startsWith('p3vision'))
  assert.ok(created)
  assert.equal(created.kind, 'figure')
  assert.equal(created.structure, 'algorithm')
  assert.equal(created.number, '1')
  assert.equal(out.created, 1)
})

await test('frame caption fix demotes a body reference', () => {
  const out = applyVisionLayout(content(), { pages: [{ n: 3, captionFixes: [{ id: 'p3b2', kind: 'paragraph' }] }] })
  assert.equal(out.content.pages[0].blocks.find((block) => block.id === 'p3b2').kind, 'paragraph')
})

await test('host visionLayout saves an image and sends an image block', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-reader-vision-'))
  try {
    const store = new ReaderStore(join(dir, 'reader'))
    await store.init()
    let captured = null
    const saved = { attachmentId: 'sha256:test-image', mediaType: 'image/jpeg', width: 1200, height: 1600 }
    const llm = {
      listProviders: () => [{ id: 'deepseek-account', name: 'DeepSeek Account' }],
      listModels: async () => [{ id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', inputModalities: ['text', 'image'] }],
      stream: async function* (options) {
        captured = options
        yield { type: 'text-delta', text: JSON.stringify({ page: 1, regions: [{ id: 'r1', kind: 'formula', candidateIds: [1], bbox: [0.2, 0.3, 0.8, 0.4], number: '4', renderAs: 'image', confidence: 0.95 }], captionFixes: [], paragraphs: [], warnings: [] }) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const ctx = {
      get(name) {
        if (name === 'llm') return llm
        if (name === 'attachments') return { saveImage: async (input) => { assert.equal(input.mediaType, 'image/jpeg'); return saved } }
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) }
        return undefined
      },
    }
    const gateway = new AiGateway({ ctx, store })
    const result = await gateway.visionLayout({
      title: 'test',
      pages: [{ n: 1, imageBase64: Buffer.from('fake-jpeg').toString('base64'), width: 1200, height: 1600, candidates: [{ id: 'p1b0', kind: 'formula', text: 'x = 1', bbox: [0.1, 0.1, 0.9, 0.2] }] }],
    })
    assert.equal(result.pages.length, 1)
    assert.equal(result.pages[0].regions.length, 1)
    assert.ok(captured)
    const user = captured.messages[captured.messages.length - 1]
    const image = user.content.find((part) => part.type === 'image')
    assert.deepEqual(image?.attachment, saved)
    assert.match(user.content.find((part) => part.type === 'text')?.text ?? '', /candidates/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('dense page transmits all fragments and expands compact references exactly', () => {
  const blocks = Array.from({ length: 2003 }, (_, i) => ({
    id: `pdf-item-${i * 3}`, kind: 'paragraph', text: i === 4 ? 'x'.repeat(6100) : 'α',
    rect: { x: 0.1234567, y: 0.5234567, w: 0.05, h: 0.01 },
  }))
  const candidates = candidatesForPage({ blocks })
  const { candidates: wire } = JSON.parse(buildVisionLayoutInput({ candidates }))
  assert.equal(wire.length, blocks.length)
  assert.equal(wire[4].at(-1).length, 6100)
  assert.deepEqual(wire[0].slice(0, 6), [1, 'paragraph', .1235, .5235, .1735, .5335])
  const layout = { regions: [{ kind: 'figure', candidateIds: ['3-2002'], captionId: 2003, afterBlockId: 1 }], textBlocks: [{ ids: [2, 1] }] }
  const restored = mapVisionReferences(layout, candidates)
  assert.deepEqual(restored.regions[0].candidateIds, blocks.slice(2, -1).map(block => block.id))
  assert.equal(restored.regions[0].captionId, blocks.at(-1).id)
  assert.deepEqual(restored.textBlocks[0].ids,[blocks[1].id,blocks[0].id])
  for (const bad of ['3-9000000000', '5-3', 0, 'paper-id']) {
    assert.throws(() => mapVisionReferences({ regions: [], textBlocks: [{ ids: [bad] }] }, candidates), { code: 'vision-ownership' })
  }
})

const missingFinish = { kind: 'error', failure: { message: 'Stream ended without finish_reason' } }
const validWire = { page: 1, regions: [], textBlocks: [{ kind: 'paragraph', ids: [1] }], captionFixes: [], warnings: [] }

async function withVisionStream(responses, inspect) {
  const dir = await mkdtemp(join(tmpdir(), 'paperhub-vision-stream-'))
  try {
    const store = new ReaderStore(dir)
    await store.init()
    const calls = []
    const llm = {
      listProviders: () => [{ id: 'test', name: 'Test' }],
      listModels: async () => [{ id: 'vision', inputModalities: ['text', 'image'] }],
      async *stream(request) {
        const response = responses[calls.length]
        calls.push(request)
        assert.ok(response, 'unexpected extra model request')
        yield { type: 'text-delta', text: response.text }
        if (response.thrown) throw new Error(response.thrown)
        yield { type: 'finish', reason: response.reason ?? { kind: 'stop' } }
      },
    }
    const services = { llm, attachments: { saveImage: async () => ({ attachmentId: 'test' }) },
      agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'vision' }) } }
    const gateway = new AiGateway({ ctx: { get: name => services[name] }, store })
    const run = (size = 1) => gateway.visionLayout({ pages: [{ n: 1, imageBase64: 'eA==',
      candidates: Array.from({length:size}, (_, i) => ({id:'original-' + (i + 1), text:'One line.'})) }] })
    await inspect({ run, calls, gateway, store })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

await test('completed single-page envelopes and trailing commas still require full visual validation', async () => {
  const clean = JSON.stringify({...validWire,warnings:['Literal comma,] inside a string']})
  for (const text of ['{"pages":[' + clean + ']}',clean.replace('[1]', '[1,]').replace(/}$/,',}')]) {
    await withVisionStream([{text}],async ({run,calls}) => {
      const page = (await run()).pages[0]
      assert.equal(page.error,undefined)
      assert.deepEqual(page.textBlocks[0].ids,['original-1'])
      assert.equal(page.warnings[0],'Literal comma,] inside a string')
      assert.equal((await run()).cachedPages,1)
      assert.equal(calls.length,1)
    })
  }
  for (const text of ['{"pages":[' + clean,JSON.stringify({pages:[validWire,validWire]}),JSON.stringify([{...validWire,page:2}])]) {
    await withVisionStream([{text},{text:clean}],async ({run,calls}) => {
      assert.ok((await run()).pages[0].error)
      assert.equal((await run()).cachedPages,0)
      assert.equal(calls.length,2)
    })
  }
})

await test('bare ranges in both wire reference lists are repaired locally without touching quoted contents', async () => {
  const warning = 'literal "ids":[4-9],] and x=3-4, [10–20]'
  const text = '{"page":1,"regions":[{"kind":"code","bbox":[0.1,0.2,0.6,0.7],"candidateIds":[4-5,6,]}],' +
    '"textBlocks":[{"kind":"paragraph","ids":[1 – 2,3,"7-8"]}],"warnings":[' + JSON.stringify(warning) + '],}'
  await withVisionStream([{text}], async ({run,calls,store}) => {
    const records = []
    store.appendDiagnostic = async (type, row) => { if(type === 'ai-vision-attempt') records.push(row) }
    const first = (await run(8)).pages[0]
    assert.equal(first.error,undefined)
    assert.deepEqual(first.regions[0].candidateIds,['original-4','original-5','original-6'])
    assert.deepEqual(first.textBlocks[0].ids,['original-1','original-2','original-3','original-7','original-8'])
    assert.deepEqual(first.warnings,[warning])
    assert.equal(records[0].normalizedRanges,2)
    assert.equal(records[0].trailingCommas,2)
    assert.equal(records[0].finish,'stop')
    assert.equal(JSON.stringify(records).includes('literal'),false)
    assert.equal((await run(8)).cachedPages,1)
    assert.equal(calls.length,1)
  })
})

await test('malformed bounds, ambiguous owners and partial regions do not enter the layout cache', async () => {
  const prefix = '{"page":1,"regions":[],"textBlocks":[{"kind":"paragraph","ids":'
  for (const ids of ['[1-3000000]', '[2-1]', '[1-2]', '[1-3]},{"kind":"paragraph","ids":[2]']) {
    const text = prefix + ids + '}]}'
    await withVisionStream([{text},{text},{text:prefix+'[1,2,3]}]}'}], async ({run,calls}) => {
      const first = (await run(3)).pages[0]
      assert.equal(first.code,'vision-ownership')
      assert.equal(calls.length,2)
      assert.equal((await run(3)).cachedPages,0)
    })
  }
  const mixed = (prefix+'[1-3]}]}').replace('"regions":[]','"regions":[{"kind":"figure","bbox":[0,0,1,0.5]},{"kind":"table","bbox":[0,0,1,2]}]')
  await withVisionStream([{text:mixed}],async ({run,calls})=>{
    assert.equal((await run(3)).pages[0].code,'vision-invalid')
    assert.equal(calls.length,1)
  })
  for (const malformed of ['"page":1-2','"bbox":[0,0,1-3,1]','"number":2-4','"warnings":[3-5]']) {
    assert.throws(()=>decodeVisionReply('{"regions":[],'+malformed+'}',1),{visionIssue:'syntax'})
  }
})

await test('a completed malformed layout shares one correction with ownership errors', async () => {
  const malformed = {text:'{"page":1,"regions":[] "textBlocks":[],"warnings":["discard-me"]}'}
  const missing = {text:'{"page":1,"textBlocks":[{"ids":[1],"kind":"paragraph"}]}'}
  for (const first of [malformed, missing]) {
    await withVisionStream([first,{text:JSON.stringify(validWire)}],async ({run,calls})=>{
      assert.equal((await run()).pages[0].request.attempts,2)
      const repair = calls[1].messages.at(-1).content[0].text
      assert.match(repair,/separate integer IDs/)
      assert.doesNotMatch(repair,/discard-me|Previous JSON/)
      assert.equal((await run()).cachedPages,1)
      assert.equal(calls.length,2)
    })
  }
  for(const [first,second,code] of [[malformed,{text:'{"page":1,"regions":[]}'},'vision-ownership'],
    [{text:'{"page":1,"regions":[]}'},malformed,'vision-invalid']]) {
    await withVisionStream([first,second],async ({run,calls})=>{
      const page = (await run()).pages[0]
      assert.equal(page.code,code)
      if (code === 'vision-invalid') assert.equal(page.visionIssue,'syntax')
      assert.equal(calls.length,2)
    })
  }
})

await test('unstructured, wrong-page or interrupted data never triggers paid format repair', async () => {
  for(const [text,issue] of [['','empty'],['No answer','non-json'],['{"page":1,"regions":[{}','incomplete'],
      ['{"page":1,"regions":[]}{}','incomplete'],['{"page":3,"regions":[]}', 'wrong-page'],
      ['{"page":42,"regions":[] "textBlocks":[]}', 'syntax'],['{"page":1}', 'missing-regions']]) {
    await withVisionStream([{text}],async ({run,calls})=>{
      assert.equal((await run()).pages[0].visionIssue,issue)
      assert.equal(calls.length,1)
    })
  }
  for(const reason of [missingFinish,{kind:'max-tokens'},{kind:'aborted'},{kind:'error',failure:{message:'Network error'}}]) {
    const text = '{"page":1,"regions":[],"textBlocks":[{"kind":"paragraph","ids":[1-3]}]}'
    await withVisionStream([{text,reason}],async ({run,calls})=>{
      assert.ok((await run(3)).pages[0].error)
      assert.equal(calls.length,1)
    })
  }
})

await test('a complete DSH visual reply without a finish marker validates and caches in one call', async () => {
  for (const ending of [{ reason: missingFinish }, { thrown: missingFinish.failure.message }]) {
    await withVisionStream([{ text: JSON.stringify(validWire), ...ending }], async ({ run, calls }) => {
      const first = (await run()).pages[0]
      assert.equal(first.error, undefined)
      assert.deepEqual(first.textBlocks[0].ids, ['original-1'])
      assert.equal(first.request.finishReasonMissing, true)
      assert.deepEqual(first.request.usages, [null])
      assert.equal((await run()).cachedPages, 1)
      assert.equal(calls.length, 1)
    })
  }
})

await test('interrupted, ambiguous or misaddressed layouts remain retryable and uncached', async () => {
  for (const text of [JSON.stringify(validWire).slice(0, -1), JSON.stringify(validWire) + ' stray text',
    JSON.stringify({ ...validWire, page: 2 }), JSON.stringify({ ...validWire, textBlocks: [] }),
    JSON.stringify({ ...validWire, textBlocks: [...validWire.textBlocks, { kind: 'artifact', ids: [1] }] }),
    JSON.stringify({ ...validWire, regions: [{ kind: 'figure', bbox: [2, 0, 3, 1] }] })]) {
    await withVisionStream([{ text, reason: missingFinish }, { text: JSON.stringify(validWire) }], async ({ run, calls }) => {
      assert.match((await run()).pages[0].error ?? '', /finish_reason/)
      assert.equal(calls.length, 1)
      const retried = await run()
      assert.equal(retried.cachedPages, 0)
      assert.equal(retried.pages[0].error, undefined)
    })
  }
})

await test('other chat and visual stream failures keep their original errors', async () => {
  for (const [reason, message] of [[{ kind: 'error', failure: { message: 'Network error' } }, /Network error/],
    [{ kind: 'max-tokens' }, /token limit/], [{ kind: 'aborted' }, /aborted/]]) {
    await withVisionStream([{ text: JSON.stringify(validWire), reason }], async ({ run }) => {
      assert.match((await run()).pages[0].error, message)
    })
  }
  await withVisionStream([{ text: JSON.stringify(validWire), reason: missingFinish }], async ({ gateway }) => {
    await assert.rejects(gateway.chat({ messages: [{ role: 'user', content: 'test' }] }), /finish_reason/)
  })
})

await test('empty classifications use a single ownership repair and preserve validated cache hits', async () => {
  const empty = { text: JSON.stringify({ ...validWire, textBlocks: [] }) }
  await withVisionStream([empty, { text: JSON.stringify(validWire) }], async ({ run, calls }) => {
    const first = (await run()).pages[0]
    assert.equal(first.error, undefined)
    assert.equal(first.request.attempts, 2)
    assert.match(calls[1].messages.at(-1).content[0].text, /omitted 1 candidate lines: 1/)
    assert.equal((await run()).cachedPages, 1)
    assert.equal(calls.length, 2)
  })
  await withVisionStream([empty, empty], async ({ run, calls }) => {
    assert.match((await run()).pages[0].error, /omitted 1 candidate lines/)
    assert.equal(calls.length, 2)
  })
})

await test('completed replies repair a line also assigned to page furniture in either order', async () => {
  const furniture = { kind: 'artifact', ids: [1] }
  for (const textBlocks of [[furniture, ...validWire.textBlocks], [...validWire.textBlocks, furniture]]) {
    const duplicate = { text: JSON.stringify({ ...validWire, textBlocks }) }
    await withVisionStream([duplicate, { text: JSON.stringify(validWire) }], async ({ run, calls }) => {
      const answer = (await run()).pages[0]
      assert.equal(answer.request.attempts, 2)
      assert.deepEqual(answer.textBlocks, [{ kind: 'paragraph', ids: ['original-1'], level: 2 }])
      assert.match(calls[1].messages.at(-1).content[0].text, /multiple text groups/)
      assert.equal((await run()).cachedPages, 1)
    })
  }
})

const failed = results.filter((result) => !result.ok)
if (failed.length > 0) {
  console.error(`${failed.length}/${results.length} vision tests failed`)
  process.exitCode = 1
} else {
  console.log(`${results.length}/${results.length} vision tests passed`)
}
