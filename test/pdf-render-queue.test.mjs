import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderPdfPage } from '../client-src/pdf-engine.js'
import { createReadingPdfPool } from '../client-src/reader-pdf.js'
import { createPdfRenderQueue, PDF_PAGE_TIMEOUT } from '../client-src/pdf-render-queue.js'

test('a queued page starts its timeout only after the prior draw releases the queue', async context => {
  const timers = context.mock.method(globalThis, 'setTimeout', () => 1)
  context.mock.method(globalThis, 'clearTimeout', () => {})
  const enqueue = createPdfRenderQueue()
  let finishFirst, finishSecond
  const first = enqueue(() => new Promise(resolve => { finishFirst = resolve }))
  const second = enqueue(() => new Promise(resolve => { finishSecond = resolve }))
  await Promise.resolve()
  assert.equal(timers.mock.callCount(), 1)
  assert.equal(finishSecond, undefined)
  finishFirst('first')
  assert.equal(await first, 'first')
  await Promise.resolve()
  assert.equal(timers.mock.callCount(), 2)
  finishSecond('second')
  assert.equal(await second, 'second')
})

test('an actively stalled page is cancelled and the next page can draw', async () => {
  const enqueue = createPdfRenderQueue(20)
  let activeSignal
  const stalled = enqueue(signal => {
    activeSignal = signal
    return new Promise(() => {})
  })
  const later = enqueue(() => 'next page')
  await assert.rejects(stalled, { code: PDF_PAGE_TIMEOUT })
  assert.equal(activeSignal.aborted, true)
  assert.equal(await later, 'next page')
})

test('a cancelled PDF page lookup does not start a late canvas draw', async () => {
  let resolvePage
  const pdf = { getPage: () => new Promise(resolve => { resolvePage = resolve }) }
  const controller = new AbortController()
  const rendered = renderPdfPage(pdf, 1, { signal: controller.signal })
  controller.abort()
  resolvePage({ getViewport: () => assert.fail('A cancelled page must not allocate a canvas') })
  await assert.rejects(rendered, { name: 'AbortError' })
})

test('multiple read views share one open, release independently and isolate different documents and sessions', async () => {
  const opens = [], destroyed = []
  const acquire = createReadingPdfPool(async url => {
    opens.push(url)
    return { pdf: {}, destroy: async () => { destroyed.push(url) } }
  })
  const api = { fileUrl: id => id }
  const [reflow, catalog] = await Promise.all([acquire(api, 'A'), acquire(api, 'A')])
  assert.equal(reflow.pdf, catalog.pdf)
  reflow.release()
  catalog.release()
  const original = await acquire(api, 'A')
  assert.equal(original.pdf, reflow.pdf)
  const other = await acquire(api, 'B')
  const separate = await acquire({ ...api }, 'A')
  assert.notEqual(other.pdf, original.pdf)
  assert.notEqual(separate.pdf, original.pdf)
  assert.deepEqual(opens, ['A', 'B', 'A'])
  assert.deepEqual(destroyed, [])
  for (const view of [original, original, other, separate]) view.release()
  await Promise.resolve()
  assert.deepEqual(destroyed, opens)
})

test('a transient open error is shared and the next attempt opens a fresh PDF', async () => {
  let calls = 0
  const acquire = createReadingPdfPool(async () => {
    if (++calls === 1) throw new Error('temporarily unavailable')
    return { pdf: 'recovered', destroy: async () => {} }
  })
  const api = { fileUrl: id => id }
  const results = await Promise.allSettled([acquire(api, 'A'), acquire(api, 'A')])
  assert.deepEqual(results.map(r => r.status), ['rejected', 'rejected'])
  const next = await acquire(api, 'A')
  assert.equal(calls, 2)
  assert.equal(next.pdf, 'recovered')
  next.release()
})
