import assert from 'node:assert/strict'
import { test } from 'node:test'
import { focusedChatContext } from '../shared/chat-context.js'

const body = (id, page, text, extra = {}) => ({ id, page, kind: 'paragraph', text, ...extra })
const figure = { kind: 'media', id: 'fig', title: 'Figure 2', text: 'Fig. 2 | Network throughput.', page: 2 }

test('a selected figure gets other sections of the same short document with citeable page labels', () => {
  const doc = [
    body('intro', 1, 'Methodology', { kind: 'heading' }),
    body('design', 1, 'The proposed algorithm uses a seven-day window.'),
    body('fig', 2, '', { kind: 'figure' }),
    body('caption', 2, figure.text, { kind: 'caption' }),
    body('results', 8, 'Results', { kind: 'heading' }),
    body('end', 8, 'The confidence interval excludes zero.'),
  ]
  const input = { source: figure, quote: figure.text, question: '解释这张图' }
  const { text, passages } = focusedChatContext({ ...input, blocks: doc })
  assert.equal(text, figure.text)
  assert.match(passages, /\[P1 · Methodology\] The proposed algorithm/)
  assert.match(passages, /\[P8 · Results\] The confidence interval/)
  assert.ok(!passages.includes(figure.text), 'the caption already appears in the focus')
  const other = focusedChatContext({ ...input, blocks: [body('other', 1, 'Independent paper.')] })
  assert.equal(other.passages, '[P1] Independent paper.')
})

test('long document retrieval finds exact remote figure references and excerpts around the mention', () => {
  const filler = 'Distant unrelated observations. '.repeat(140)
  const blocks = [body('fig', 2, '', { kind: 'figure' }),
    ...Array.from({ length: 22 }, (_, i) => body('b' + i, 3 + i, 'Section ' + i + '. ' + filler + 'Fig. 20 and Fig. 2.1 use other metrics.')),
    body('ref', 42, filler + 'Figure 2 demonstrates that the variance fell by half.'),
  ]
  const result = focusedChatContext({ blocks, source: figure, quote: figure.text, question: 'Explain this figure', maxContextChars: 2000 })
  assert.match(result.passages, /\[P42\] …[^\n]*Figure 2 demonstrates that the variance fell by half/)
  assert.ok(Buffer.byteLength(result.text + result.passages) <= 2000)
  assert.doesNotMatch(result.passages, /Fig\. 20 and Fig\. 2\.1/)
})

test('a long paper selected by passage can retrieve terminology from a distant result', () => {
  const source = { blockId: 'lead', kind: 'text', text: '前言' }
  const filler = Array.from({ length: 20 }, (_, i) => body(String(i), i + 2, '观测组' + i + '。' + '本地采集了温度。'.repeat(70)))
  const blocks = [body('lead', 1, source.text), ...filler, body('last', 23, '作者比对了数据。'.repeat(120) + '滞后效应在第三组最明显。')]
  const { passages } = focusedChatContext({ source, quote: source.text, blocks, question: '滞后效应出现在何处？', maxContextChars: 2000 })
  assert.match(passages, /\[P23\] …[^\n]*滞后效应在第三组最明显/)
})

test('section scope locates original-page selections, merged evidence IDs and EPUB outline anchors', () => {
  const blocks = [body('a', 1, 'First chapter'), body('one', 1, 'Preliminary data.'),
    body('b', 4, 'Findings'), body('p4', 4, 'Measured demand changed.', { sourceIds: ['legacy'] }), body('p5', 5, 'Impact persisted.')]
  const toc = [{ blockId: 'a', title: 'Study design' }, { blockId: 'b', title: 'Findings' }]
  const cases = [
    { kind: 'text', page: 4, text: 'demand' },
    { kind: 'point', blockId: 'legacy', text: '证据' },
  ]
  for (const source of cases) {
    const { passages } = focusedChatContext({ blocks, toc, source, quote: source.text, scope: 'section' })
    assert.match(passages, /\[P5 · Findings\] Impact persisted/)
    assert.doesNotMatch(passages, /Preliminary data/)
  }
  assert.match(focusedChatContext({ blocks: blocks.map(block => ({ ...block, page: undefined })), toc,
    source: cases[1], quote: '证据', scope: 'section' }).passages, /\[Findings\] Impact persisted/)
  assert.equal(focusedChatContext({ blocks, toc, source: { kind: 'point', blockId: 'obsolete' },
    quote: '老版本引文', scope: 'section' }).passages, '')
})

test('multilingual quotes and supporting excerpts share one UTF-8 budget, and scan-only input retains its focus', () => {
  const source = { kind: 'text', blockId: 'a', text: '电力需求充电📚'.repeat(2000) }
  const blocks = Array.from({ length: 9 }, (_, i) => body(String(i), i + 1, '研究发现🙂'.repeat(1000)))
  const { text, passages } = focusedChatContext({ blocks, source, quote: source.text, maxContextChars: 2000 })
  assert.ok(text.endsWith('…') && passages.includes('研究发现'))
  assert.ok(Buffer.byteLength(text + passages) <= 2000)
  assert.equal(Buffer.from(text + passages, 'utf8').toString('utf8'), text + passages)
  const scanned = focusedChatContext({ source: figure, quote: figure.text })
  assert.deepEqual(scanned, { text: figure.text, passages: '' })
})
