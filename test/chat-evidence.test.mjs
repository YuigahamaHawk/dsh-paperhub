import { test } from 'node:test'
import assert from 'node:assert/strict'
import { citationTarget, answerEvidence, answerNote } from '../client-src/chat-evidence.js'
import { buildChatTurn, chatSourceParts } from '../shared/chat-context.js'
import { notesToMarkdown, summaryToMarkdown, exportSummary } from '../client-src/export.js'

const first = { id: 'S1', blockId: 'a', page: 13, text: 'This passage describes the sampling method.' }
const second = { id: 'S2', blockId: 'b', page: 27, text: 'These results confirm the earlier prediction.' }
const citations = [first, second]

test('answer links and exported page labels only use the evidence available to that answer', () => {
  const raw = 'Result [s2, S1] [S999] and [S1].'
  const result = answerEvidence(raw, citations)
  assert.deepEqual(result.citations, [second, first])
  assert.equal(result.text, 'Result [P27, P13] [S999] and [P13].')
  assert.deepEqual(answerEvidence(raw, []).citations, [])
})

test('copy drops adjacent redundant page labels only for sources from this turn', () => {
  const text = 'A（P13）[S1]. B[s2] (p. 27). C [P27] [S1, S2]. D (P27) [S1]. E [S404]（P13）.'
  assert.deepEqual(answerEvidence(text, citations), {
    text: 'A[P13]. B[P27]. C [P13, P27]. D (P27) [P13]. E [S404]（P13）.',
    citations,
  })
  assert.equal(answerEvidence(text).text, text)
  const literal = '`(P13)[S1]` $[S2](P27)$ [S2](https://example.com) [P13](https://example.org)'
  assert.equal(answerEvidence(literal, citations).text, literal)
})

test('summary export cannot download a placeholder or substitute ordinary conversation', () => {
  const doc = {title:'Example'}
  const aux = {chat:[{content:'Not part of the summary'}],keypoints:{title:'Study map'}}
  for (const summary of [undefined, '  ', null]) {
    assert.equal(exportSummary({doc, aux:{...aux, summary}}), false)
  }
  const saved = {...aux, summary:'  Independent result (P13) [S1]  ', summaryCitations:citations}
  assert.equal(summaryToMarkdown({doc, aux:saved}), '# Example — AI 摘要\n\nIndependent result [P13]\n')
})

test('copy and save leave code, formulas and link labels literal', () => {
  const text = ['`[S1]`', '``[S1]``', '~~~js\n[S2]\n~~~', '```python\n[S2]\n```', '$A[S2]$', '\\(x[S1]\\)', '[S2](https://example.com)'].join('\n')
  assert.deepEqual(answerEvidence(text, citations), {text, citations: []})
  assert.equal(answerEvidence('$5 and $6 [S1]', citations).text, '$5 and $6 [P13]')
})

test('citation jumps validate text, page and identity after reflow, avoiding ambiguous matches', () => {
  const current = { id: 'a', page: 13, text: 'This passage\n describes the sampling method.' }
  assert.equal(citationTarget([current], first), current)
  assert.equal(citationTarget([{ ...current, text: 'Completely different text.' }], first), null)
  assert.equal(citationTarget([{ ...current, page: 15 }], first), null)
  const merged = { ...current, id: 'merged', sourceIds: ['a'] }
  assert.equal(citationTarget([merged], first), merged)
  assert.equal(citationTarget([{ ...current, id: 'x' }, { ...current, id: 'y' }], first), null)
})

test('a joined paragraph keeps distinct page labels, including references saved before joining', () => {
  const left = 'Use the best configuration and'
  const right = 'repeat the validation procedure.'
  const text = left + ' ' + right
  const merged = {id:'left',kind:'paragraph',page:41,text,sourceIds:['left','right'],sourceRanges:[
    {id:'left',page:41,start:0,end:left.length},
    {id:'right',page:42,start:left.length+1,end:text.length},
  ]}
  const { context } = buildChatTurn({blocks:[merged], question:'Which validation?'})
  assert.deepEqual(context.citations.map(c => [c.blockId,c.page,c.text]), [['left',41,left],['right',42,right]])
  for (const c of context.citations) assert.equal(citationTarget([merged], c),merged)
  const old = {id:'S2',page:42,blockId:'right',text:'repeat the validation'}
  assert.equal(citationTarget([merged], old),merged)
  assert.equal(citationTarget([merged], {...old,page:41}),null)
  const invalid = {...merged,sourceRanges:[merged.sourceRanges[0],{...merged.sourceRanges[1],start:left.length+6}]}
  assert.deepEqual(chatSourceParts(invalid),[invalid])
  assert.equal(citationTarget([invalid], old),null)
})

test('bookmarked answers survive clearing chat and export independently of text highlights', () => {
  const message = { id: 'answer', content: 'First result [S2]. Second result [S1].', citations }
  const note = answerNote(message, { content: 'What happened?' }, 'AI')
  assert.equal(note.target.messageId, 'answer')
  assert.equal(note.target.blockId, second.blockId)
  assert.equal(note.target.excerpt, second.text)
  const notes = notesToMarkdown({doc:{title:'Paper'}, annotations:[note], aux:{chat:[], summary:'Study [S1]',summaryCitations:citations}})
  assert.match(notes, /Study \[P13\]/)
  assert.match(notes, /What happened\?\n\nFirst result \[P27\]. Second result \[P13\]./)
  assert.doesNotMatch(notes, /黄色|蓝色|\[S\d\]/)
  const unlinked = answerNote({id:'free',content:'No source'}, null, 'AI')
  assert.deepEqual(unlinked.target, {kind:'chat',messageId:'free'})
})
