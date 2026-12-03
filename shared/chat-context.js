import { captionLabel } from './caption-label.js'

// Keep the figure and the bounded conversation below the streaming request limit.
export const CHAT_FIGURE_LIMIT = 5 * 1024 * 1024

const encoder = new TextEncoder()
const byteLength = text => encoder.encode(text).length
const ignoredWords = new Set('this that with from what which where these those their about explain fig figs figure figures table tables passage results shown paper document model shows using'.split(' '))
const omittedKinds = new Set(['artifact', 'figure', 'image', 'pageFigure', 'table', 'formula'])
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function withinBudget(text, budget) {
  if (byteLength(text) <= budget) return text
  // encodeInto writes complete Unicode characters.
  const { read } = encoder.encodeInto(text, new Uint8Array(Math.max(0, budget - 3)))
  return text.slice(0, read) + '…'
}

function keywords(text) {
  const terms = new Set()
  for (const match of text.toLowerCase().matchAll(/[\p{Script=Han}]+|[\p{L}\p{N}][\p{L}\p{N}-]*/gu)) {
    const word = match[0]
    if (/^\p{Script=Han}/u.test(word)) {
      for (let i = 1; i < word.length && terms.size < 48; i++) terms.add(word.slice(i - 1, i + 1))
    } else if (word.length > 2 && !ignoredWords.has(word)) terms.add(word)
    if (terms.size >= 48) break
  }
  return [...terms]
}

/** Build bounded context from the active reader's blocks, keeping focus and evidence separate. */
export function focusedChatContext({ blocks = [], source, quote, question, scope = 'doc', toc = [], maxContextChars = 48000 }) {
  const budget = Math.min(48000, Math.max(2000, maxContextChars || 48000))
  const focus = withinBudget(quote, Math.floor(budget / 2))
  const remaining = budget - byteLength(focus)
  const sourceId = source.blockId ?? source.id
  let anchor = sourceId ? blocks.findIndex(block => block.id === sourceId || block.sourceIds?.includes(sourceId)) : -1
  if (anchor < 0 && source.page) {
    const onPage = block => Number(block.page) === Number(source.page)
    anchor = blocks.findIndex(block => onPage(block) && source.text && block.text?.includes(source.text))
    if (anchor < 0) anchor = blocks.findIndex(onPage)
  }

  const headings = new Map(toc.filter(item => item.blockId).map(item => [item.blockId, item.title]))
  let section = '', sectionStart = 0, focusSection = 0
  let rows = []
  for (const [index, block] of blocks.entries()) {
    const text = (block.text ?? '').trim()
    if (headings.has(block.id) || block.kind === 'heading') {
      section = String(headings.get(block.id) || text).slice(0, 100)
      sectionStart = index
    }
    if (index === anchor) focusSection = sectionStart
    if (!text || omittedKinds.has(block.kind) || text === source.text) continue
    const label = [block.page ? 'P' + block.page : '', section || (!block.page ? '¶' + (index + 1) : '')].filter(Boolean).join(' · ')
    rows.push({ index, text, label, sectionStart })
  }
  if (scope === 'section') rows = rows.filter(row => anchor >= 0 && row.sectionStart === focusSection)
  // Short documents/sections fit as-is, including passages after the selected object.
  let bytes = 0
  const format = row => '[' + row.label + '] ' + row.text
  const fits = rows.every((row, index) => {
    bytes += byteLength(format(row)) + (index ? 2 : 0)
    return bytes <= remaining
  })
  if (fits) return { text: focus, passages: rows.map(format).join('\n\n') }

  // In a long paper favor explicit references (including distant results), the source
  // paragraph, its neighbors, and passages sharing terms with the user's question.
  const label = source.kind === 'media' && (captionLabel(source.text) || captionLabel(source.title))
  const ref = label ? new RegExp((label.kind === 'table' ? '(?:\\btables?\\.?|表)' : '(?:\\bfig(?:ure)?s?\\.?|图)') +
    '\\s*' + escapeRegex(label.number) + (/\d$/u.test(label.number) ? '[a-z]?' : '') +
    '(?![a-z\\d〇零一二三四五六七八九十百]|[.\\-]\\d)', 'iu') : null
  const words = keywords((question || '') + ' ' + (source.text || '').slice(0, 700))
  const wordPattern = words.length ? new RegExp(words.map(escapeRegex).join('|'), 'giu') : null
  const ranked = rows.map(row => {
    const reference = ref?.exec(row.text)
    const matched = new Set()
    let termIndex = -1
    if (wordPattern) {
      for (const hit of row.text.matchAll(wordPattern)) {
        if (termIndex < 0) termIndex = hit.index
        matched.add(hit[0].toLowerCase())
      }
    }
    const distance = Math.abs(row.index - anchor)
    const proximity = anchor < 0 ? 0 : distance === 0 ? 1000 : distance <= 2 ? 30 - distance : 0
    const score = proximity + (reference ? 120 : 0) + matched.size * 4 + (row.sectionStart === focusSection ? 1 : 0)
    const quoteIndex = distance === 0 && source.text ? row.text.indexOf(source.text) : -1
    return { ...row, score, hit: reference?.index ?? (quoteIndex >= 0 ? quoteIndex : termIndex) }
  }).sort((a, b) => b.score - a.score || a.index - b.index)

  const picked = []
  const excerptBudget = Math.min(2000, Math.floor(remaining / 3))
  const seen = new Set()
  let left = Math.min(remaining, 16000)
  for (const row of ranked) {
    if (left < 128 || picked.length === 12) break
    if (seen.has(row.text)) continue
    seen.add(row.text)
    // A long paragraph can mention the figure near its end. Keep the actual mention.
    const limit = Math.min(left, excerptBudget)
    let start = Math.max(0, row.hit - Math.min(160, Math.floor(limit / 12)))
    if (start > 0 && /[\uDC00-\uDFFF]/u.test(row.text[start])) start--
    const passage = withinBudget(format({ ...row, text: (start ? '…' : '') + row.text.slice(start) }), limit)
    picked.push({ index: row.index, passage })
    left -= byteLength(passage) + 2
  }
  return { text: focus, passages: picked.sort((a, b) => a.index - b.index).map(row => row.passage).join('\n\n') }
}
