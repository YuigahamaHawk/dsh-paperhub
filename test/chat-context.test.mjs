import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildChatTurn, focusedChatContext } from '../shared/chat-context.js'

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

const background = () => Array.from({ length: 60 }, (_, i) => body('p' + i, i + 1,
  'Chapter ' + i + '. ' + 'Routine background information. '.repeat(42)))
const promptBytes = turn => Buffer.byteLength(turn.context.text + turn.context.passages +
  turn.history.slice(0, -1).map(m => m.content).join(''))

test('ordinary questions retrieve distant evidence and the current position without resending the prefix', () => {
  const blocks = background()
  blocks[58].text += 'The new detector is named LAST_HIDDEN_KEY.'
  const last = buildChatTurn({ blocks, activeBlockId: 'p31', question: 'What is LAST_HIDDEN_KEY?' })
  assert.equal(last.context.citations[0].blockId, 'p58')
  assert.match(last.context.passages, /\[S1\] P59 .*LAST_HIDDEN_KEY/)
  assert.ok(last.context.citations.some(item => item.blockId === 'p31'))
  assert.doesNotMatch(last.context.passages, /Chapter 0\./)
  assert.ok(promptBytes(last) <= 12000)
  for (const ref of last.context.citations) {
    assert.ok(blocks.find(block => block.id === ref.blockId).text.includes(ref.text))
    assert.ok(last.context.passages.includes(ref.text))
  }
  const other = buildChatTurn({ blocks, activeBlockId: 'p31', question: '第 23 页说了什么？' })
  assert.equal(other.context.citations[0].page, 23)
})

test('a single large paragraph is excerpted at the specific match, with exact UTF-8 evidence', () => {
  const article = 'Chapter 1. '.repeat(5500) + 'This chapter reveals LastHiddenKeyword. 🐋'
  const { context } = buildChatTurn({ blocks: [body('big', 8, article)], question: 'In which chapter is LastHiddenKeyword mentioned?' })
  assert.match(context.passages, /LastHiddenKeyword/)
  assert.ok(article.includes(context.citations[0].text))
})

test('Chinese questions find English section terms, figure references and valid cached translations', () => {
  const blocks = background()
  blocks[48].text = 'Limitations include the small sample size.'
  blocks[45].text = 'This is a study on sea turtles.'
  blocks[22].text = 'Figure 2.1 presents the alternate metric.'
  blocks[54].text = 'Figure 2 plots the yearly survival rate.'
  const entries = new Map([
    ['p45', { status: 'done', source: blocks[45].text, text: '这是关于海龟的研究。' }],
    ['p20', { status: 'done', source: 'previous layout', text: '海龟群体分析。' }],
  ])
  const ask = question => buildChatTurn({ blocks, entries, question }).context
  assert.equal(ask('这项工作有什么局限？').citations[0].blockId, 'p48')
  assert.equal(ask('解释图2的趋势').citations[0].blockId, 'p54')
  const turtles = ask('海龟的研究做了什么？')
  assert.equal(turtles.citations[0].blockId, 'p45')
  assert.doesNotMatch(turtles.passages, /海龟|Chapter 20\./)
})

test('follow-ups retain the prior answer evidence after deselection but new topics and stale sources do not', () => {
  const blocks = background()
  blocks[54].text = 'Thirty percent of cases were excluded.'
  blocks[34].text = 'The Sparrow criterion measures resilience.'
  const cited = { id: 'S3', page: 55, blockId: 'p54', text: blocks[54].text }
  const messages = [{ role: 'user', content: '解释这段话', quote: '该项比例变低' },
    { role: 'assistant', content: '下降了。[S3]', citations: [cited] }]
  const ask = question => buildChatTurn({ blocks, question, messages, activeBlockId: 'p4' })
  for (const question of ['为什么？', 'What explains this?', '它有什么含义？']) {
    const turn = ask(question)
    assert.equal(turn.context.citations[0].blockId, 'p54')
    assert.ok(turn.history[0].content.includes('该项比例变低'))
    assert.doesNotMatch(JSON.stringify(turn.history), /\[S3\]/)
  }
  const unrelated = ask('How is Sparrow defined?')
  assert.equal(unrelated.context.citations[0].blockId, 'p34')
  assert.ok(!unrelated.context.citations.some(ref => ref.blockId === 'p54'))
  blocks[54].text = 'A different paragraph now occupies this ID.'
  assert.ok(!ask('为什么？').context.citations.some(ref => ref.blockId === 'p54'))
})

test('section restriction precedes ranking, including saved references outside the current chapter', () => {
  const blocks = background()
  const toc = [{ blockId:'p0', title:'Methods' }, { blockId:'p24', title:'Results' }]
  const citation = { id:'S1', blockId:'p11', text: blocks[11].text.slice(0, 28) }
  const messages = [{role:'assistant',content:'See [S1]',citations:[citation]}]
  const turn = buildChatTurn({ blocks, toc, messages, scope:'section', activeSection:toc[1], question:'Why?' })
  assert.ok(turn.context.citations.length)
  assert.ok(turn.context.citations.every(ref => ref.section === 'Results' && ref.page >= 25))
  const selection = buildChatTurn({ blocks, toc, messages, scope:'section', activeBlockId:'p35',
    source:{kind:'text',blockId:'p3',text:blocks[3].text}, question:'Why?' })
  assert.ok(selection.context.citations.every(ref=>ref.section==='Methods' && ref.page < 25))
})

test('a long conversation preserves the user question, recent dialogue, and compressed early topics within budget', () => {
  const messages = Array.from({length:30}, (_,i) => [
    {role:'user', content:'Topic '+i+' '+ '供应链'.repeat(1000)},
    {role:'assistant', content:'Answer '+i+' [S25] '+ '💡'.repeat(1000)},
  ]).flat()
  const question = 'Explain the findings 📖'
  const turn = buildChatTurn({ blocks: background(), messages, question })
  assert.equal(turn.history.length, 7)
  assert.deepEqual(turn.history.at(-1),{role:'user',content:question})
  assert.match(turn.history[0].content,/Topic 0 /)
  assert.match(turn.history.at(-2).content,/Answer 29 /)
  assert.ok(promptBytes(turn) <= 18000)
  for (const message of turn.history) {
    assert.doesNotMatch(message.content, /\[S25\]/)
    assert.equal(message.content,Buffer.from(message.content).toString())
  }
})

test('summaries sample the full reading order rather than the open chapter', () => {
  const blocks = background()
  const turn = buildChatTurn({ blocks, summarize:true, question:'Summarize', scope:'section',
    messages:[{role:'user',content:'An earlier question'}, {role:'assistant',content:'Unrelated earlier response'}],
    toc:[{blockId:'p0',title:'Intro'},{blockId:'p57',title:'Results'}],activeBlockId:'p58' })
  assert.deepEqual(turn.history, [{role:'user',content:'Summarize'}])
  assert.equal(turn.context.citations[0].page,1)
  assert.equal(turn.context.citations.at(-1).page,60)
  assert.ok(turn.context.citations.some(ref => Math.abs(ref.page - 30) < 3))
  assert.ok(promptBytes(turn) <= 36000)
})

test('short papers stay intact, media is anchored through the actual caption, and scans never invent citations', () => {
  const blocks = [body('t',1,'Full article title'), body('fig', 2, '', {kind:'figure',captionId:'cap'}),
    body('cap',2,figure.text,{kind:'caption'}),body('end',4,'Later conclusion.')]
  const { context } = buildChatTurn({ blocks, source:figure, question:'解释这张图' })
  assert.equal(context.text,figure.text)
  assert.deepEqual(context.citations.map(c=>c.blockId),['t','cap','end'])
  assert.ok(context.citations.every(ref=>blocks.find(b=>b.id===ref.blockId).text===ref.text))
  const noText = buildChatTurn({ source:figure, question:'Which color?' })
  assert.equal(noText.context.text,figure.text)
  assert.deepEqual(noText.context.citations,[])
})

test('mixed citation groups are scoped to the prior reply and cleaned from chat history', () => {
  const blocks = background()
  const citations = [10, 20, 30, 40, 50, 55, 58].map((n,i) => ({
    id: 'S' + (i + 1), blockId: 'p' + n, page: n + 1, text: blocks[n].text.slice(0, 30),
  }))
  const messages = [{role:'user', content:'这是什么？'}, {role:'assistant',content:'示例[s1，S2、s3;S4；S5, s6]。',citations}]
  const turn = buildChatTurn({blocks, messages, question:'为什么？'})
  assert.deepEqual(turn.context.citations.map(ref => ref.blockId), ['p10','p20','p30','p40','p50','p55'])
  assert.equal(turn.history[1].content, '示例。')
  const first = buildChatTurn({blocks, messages, question:'请解释 [s2]。'})
  assert.equal(first.context.citations[0].blockId,'p20')
})

test('open-ended questions and unmatched topics cover the paper beyond the current viewport', () => {
  const blocks = background()
  blocks[14].text = 'Our contributions include an experiment.'
  blocks[29].text = 'The proposed algorithm is hierarchical.'
  blocks[38].text = 'Results: error dropped.'
  blocks[48].text = 'Limitations are substantial.'
  for (const question of ['This paper, in summary?', '文章讲了什么？', 'ZZZ-未知词']) {
    const turn = buildChatTurn({blocks,question,activeBlockId:'p3'})
    const indexes = turn.context.citations.map(c=>c.blockId)
    for (const n of [0,3,14,29,38,48,59]) assert.ok(indexes.includes('p'+n), 'expected p'+n+' in '+question)
    assert.ok(promptBytes(turn) <= 12000)
  }
})

test('a summary of a single extraction block contains its beginning and end without breaking Unicode', () => {
  const article = 'BEGIN ' + '文献📕'.repeat(11500) + ' END'
  const turn = buildChatTurn({blocks:[body('long', 1, article)],question:'概述',summarize:true})
  assert.match(turn.context.passages,/BEGIN/)
  assert.match(turn.context.passages,/END/)
  for (const c of turn.context.citations) {
    assert.ok(article.includes(c.text))
    assert.equal(Buffer.from(c.text).toString(), c.text)
  }
  assert.ok(promptBytes(turn) <= 36000)
})

test('academic heading matches include body evidence while respecting chapter boundaries', () => {
  const blocks=background()
  blocks[42] = body('h',43,'Limitations',{kind:'heading'})
  blocks[43] = body('ev',43,'The sample has only twenty subjects.')
  blocks[44] = body('next',44,'Conclusion',{kind:'heading'})
  const turn=buildChatTurn({blocks,question:'研究有哪些局限？'})
  assert.match(turn.context.passages,/twenty subjects/)
  assert.doesNotMatch(turn.context.passages,/Conclusion/)
})
