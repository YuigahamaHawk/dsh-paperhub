import { captionLabel } from './caption-label.js'

// Keep the figure and the bounded conversation below the streaming request limit.
export const CHAT_FIGURE_LIMIT = 5 * 1024 * 1024

const encoder = new TextEncoder()
const byteLength = text => encoder.encode(text).length
const omittedKinds = new Set(['artifact', 'figure', 'image', 'pageFigure', 'table', 'formula'])
const ignoredWords = new Set(('of is as on or in do be to at an by me it we if so my us the and for are can how why was from into what which where does with about these those their that this they its have has explain tell show shown using passage document paper please figure figures table tables fig figs ' +
  '这个 那个 什么 如何 哪些 为什么 为什 么样 解释 分析 说明 文章 论文 作者 文中 我的 你的 我们 他们 它们 上述 可以 请问 有何 一个 提到 这一 这种 为何 多少 是否 怎样 详细').split(' '))
const escapeRegex = value => value.replace(/[.*+?^$()|[\]\\]/g, '\\$&')

// Common paper sections help cross-language queries even before the user
// translates anything. A current cached translation can match arbitrary terms.
const academicTerms = [
  [/摘要|概述|主要内容/, 'abstract overview'],
  [/背景|引言|动机|研究问题/, 'introduction motivation background'],
  [/目标|目的/, 'objective aim'],
  [/贡献|创新/, 'contribution contributions novel'],
  [/方法|算法|架构|模型/, 'method methods methodology architecture algorithm'],
  [/数据集|数据来源/, 'dataset datasets data'],
  [/训练|学习率/, 'training learning'],
  [/实验|评估|评价/, 'experiments experimental evaluation'],
  [/对比|基线/, 'comparison baseline baselines'],
  [/消融/, 'ablation'],
  [/结果|性能|表现/, 'results performance'],
  [/局限|不足|缺陷|限制/, 'limitations limitation weaknesses'],
  [/结论|总结|展望|未来/, 'conclusion conclusions discussion future'],
]

function prefix(text, limit) {
  if (text.length * 3 <= limit || byteLength(text) <= limit) return text
  const { read } = encoder.encodeInto(text, new Uint8Array(Math.max(0, limit)))
  return text.slice(0, read)
}

function withinBudget(text, limit) {
  return byteLength(text) <= limit ? text : prefix(text, limit - 3) + '…'
}

function keywords(text, max = 28) {
  const terms = new Set()
  const add = word => { if (!ignoredWords.has(word)) terms.add(word) }
  for (const match of text.toLowerCase().matchAll(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}_])+/gu)) {
    const word = match[0]
    if (/^\p{Script=Han}/u.test(word)) {
      const chars = Array.from(word)
      for (let i = 1; i < chars.length && terms.size < max; i++) add(chars[i - 1] + chars[i])
    } else if (word.length > 1) add(word)
    if (terms.size >= max) break
  }
  return [...terms]
}

// Citation numbers are scoped to a single reply. Don't replay them as if they
// referred to the next set of passages. Keep the current question verbatim.
export const citationPattern = /\[\s*S\d+(?:\s*[,，、;；]\s*S\d+)*\s*\]/gi
const cleanHistory = value => String(value ?? '').replace(citationPattern, '').trim()
const citationIds = text => new Set((text.match(citationPattern) ?? []).flatMap(marker => marker.toUpperCase().match(/S\d+/g)))

function chatHistory(messages, question) {
  const recent = messages.slice(-6)
  if (recent[0]?.role === 'assistant') recent.shift()
  const budget = 6000
  const history = recent.map((message, i) => {
    const quote = message.role === 'user' && message.quote ? withinBudget(cleanHistory(message.quote), 240) : ''
    const content = cleanHistory(message.content) + (quote ? '\n> ' + quote : '')
    const recentPair = i >= recent.length - 2
    return { role: message.role, content: withinBudget(content, recentPair ? 1400 : 540) }
  })
  if (history.length && messages.length > recent.length) {
    // Local extractive memory: retain the topic opener, relevant older turns
    // and recent topics, without a separate model call or rewriting the log.
    const terms = keywords(question, 12)
    const earlier = messages.slice(0, -recent.length)
    const notes = earlier.flatMap((message, i) => {
      if (message.role !== 'user') return []
      const reply = earlier[i + 1]
      const prompt = cleanHistory(message.content.slice(0, 512))
      const answer = reply?.role === 'assistant' ? cleanHistory(reply.content.slice(0, 512)) : ''
      const note = withinBudget(prompt, 105) + (answer ? ' → ' + withinBudget(answer, 115) : '')
      const score = terms.filter(term => note.toLowerCase().includes(term)).length
      return [{ i, note, score: score + (i === 0 ? 1 : 0) }]
    }).sort((a, b) => b.score - a.score || b.i - a.i).slice(0, 4).sort((a, b) => a.i - b.i)
    if (notes.length) {
      const available = budget - history.reduce((sum, m) => sum + byteLength(m.content), 0) - 2
      const memory = 'Earlier conversation excerpts:\n' + notes.map(item => item.note).join('\n')
      history[0].content = withinBudget(memory, available) + '\n\n' + history[0].content
    }
  }
  return [...history.filter(m => m.content), { role: 'user', content: question }]
}

function sourceIndex(blocks, id) {
  if (!id) return -1
  return blocks.findIndex(block => block.id === id || block.sourceIds?.includes(id))
}

// The reader shows one uninterrupted paragraph, but evidence labels still
// describe physical PDF pages. Split only if the saved ranges cover the
// entire paragraph without guessing at missing text or page boundaries.
export function chatSourceParts(block) {
  const ranges = block.sourceRanges
  if (!Array.isArray(ranges) || !ranges.some(r => r?.page !== block.page) || !block.text) return [block]
  const parts = []
  let end = 0
  for (const r of ranges) {
    if (!r?.id || (r.id !== block.id && !block.sourceIds?.includes(r.id)) ||
        !Number.isInteger(r.page) || r.page < 1 || !Number.isInteger(r.start) || !Number.isInteger(r.end) ||
        r.start < end || r.end <= r.start || r.end > block.text.length || block.text.slice(end, r.start).trim()) return [block]
    const prev = parts.at(-1)
    if ((prev && r.page < prev.page) || (!prev && r.page !== block.page)) return [block]
    if (prev?.page === r.page) prev.end = r.end
    else parts.push({...r})
    end = r.end
  }
  if (block.text.slice(end).trim()) return [block]
  return parts.map(({id, page, start, end}) => ({...block, id, page, text:block.text.slice(start, end)}))
}

function collectRows({ blocks, source, activeBlockId, activeSection, toc, scope }, legacy) {
  let anchor = sourceIndex(blocks, source?.blockId ?? source?.id)
  if (source && anchor < 0 && source.page) {
    const onPage = block => Number(block.page) === Number(source.page)
    anchor = blocks.findIndex(block => onPage(block) && source.text && block.text?.includes(source.text))
    if (anchor < 0) anchor = blocks.findIndex(onPage)
  } else if (!source) {
    anchor = sourceIndex(blocks, activeBlockId)
    if (anchor < 0) anchor = sourceIndex(blocks, activeSection?.blockId ?? activeSection)
  }
  const headings = new Map(toc.filter(item => item?.blockId).map(item => [item.blockId, item.title]))
  let section = '', sectionStart = 0, focusSection = 0
  const rows = []
  for (const [index, block] of blocks.entries()) {
    const text = typeof block.text === 'string' ? block.text.trim() : ''
    if (headings.has(block.id) || block.kind === 'heading') {
      section = withinBudget(String(headings.get(block.id) || text), 120)
      sectionStart = index
    }
    if (index === anchor) focusSection = sectionStart
    if (!text || omittedKinds.has(block.kind) || (legacy ? text === source?.text : !block.id)) continue
    for (const part of chatSourceParts(block)) {
      const label = [part.page ? 'P' + part.page : '', section || (!part.page ? '¶' + (index + 1) : '')].filter(Boolean).join(' · ')
      rows.push({ index, block:part, text:part.text.trim(), label, sectionStart, section })
    }
  }
  const inSection = row => row.sectionStart === focusSection && (!source || anchor >= 0)
  return { rows: scope === 'section' ? rows.filter(inSection) : rows, anchor, focusSection }
}

function mediaPattern(question, source) {
  const label = source?.kind === 'media' && (captionLabel(source.text) || captionLabel(source.title))
  const labels = label ? [label] : []
  for (const match of question.matchAll(/(?:\bfig(?:ure)?\.?|\btable\.?|表|图)\s*(?:[A-Z]?\d+(?:[.\-]\d+)*[a-z]?|[IVXLCDM]+|[〇零一二三四五六七八九十百]+)/giu)) {
    const ref = captionLabel(match[0])
    if (ref) labels.push(ref)
    if (labels.length === 4) break
  }
  const parts = labels.map(ref => (ref.kind === 'table' ? '(?:\\btables?\\.?|表)' : '(?:\\bfig(?:ure)?s?\\.?|图)') +
    '\\s*' + escapeRegex(ref.number) + (/\d$/u.test(ref.number) ? '[a-z]?' : '') +
    '(?![a-z\\d〇零一二三四五六七八九十百]|[.\\-]\\d)')
  return parts.length ? new RegExp(parts.join('|'), 'iu') : null
}

const followUp = /(?:它|这个|这种|上述|他们|前面|上面|刚才|这些|该方法|那[么呢]|继续|具体点|进一步|上[一个]轮|\b(?:it|that|they|this|these|those|its|them|their|further|elaborate|continue)\b)/iu

function rankRows(rows, { source, question, messages, entries, blocks }, anchor, focusSection) {
  const terms = new Map()
  function addTerms(text, weight, limit) {
    for (const word of keywords(text, limit)) if (!terms.has(word)) terms.set(word, weight)
  }
  addTerms(cleanHistory(question), 6, 30)
  const media = mediaPattern(question, source)
  const page = /第\s*(\d+)\s*页|\b(?:page|p)\.?\s*(\d+)\b/iu.exec(question)
  const requestedPage = Number(page?.[1] || page?.[2])
  const last = messages.at(-1)
  const previous = new Map()
  const requested = citationIds(question)
  const refersBack = requested.size || followUp.test(question) || !terms.size || /^(?:为什么|为何|why)[?？。!！\s]*$/iu.test(question)
  const newTopic = /(?:换个话题|换个问题|另外一个问题|\b(?:new topic|different question|unrelated)\b)/iu.test(question)
  if (!source && !media && !page && refersBack && !newTopic) {
    const prompt = messages.findLast(message => message.role === 'user')
    if (prompt) addTerms(cleanHistory(prompt.content + ' ' + (prompt.quote ?? '').slice(0, 500)), 4, 16)
    if (last?.role === 'assistant') {
      addTerms(cleanHistory(last.content.slice(0, 500)), 1, 10)
      const used = requested.size ? requested : citationIds(last.content)
      for (const ref of Array.isArray(last.citations) ? last.citations : []) {
        if (ref?.text && ref.blockId && (!used.size || used.has(String(ref.id).toUpperCase()))) previous.set(ref.blockId, ref)
      }
    }
  }
  for (const [topic, words] of academicTerms) if (topic.test(question)) addTerms(words, 4, 6)
  if (source?.text) addTerms(source.text.slice(0, 700), 2, 18)
  const pattern = [...terms.keys()].map(word => /^\w+$/i.test(word) ? '\\b' + word + '\\b' : escapeRegex(word))
  const matcher = pattern.length ? new RegExp(pattern.join('|'), 'giu') : null
  const frequency = new Map()
  const captionId = source?.kind === 'media' && blocks[anchor]?.captionId
  for (const row of rows) {
    const { block, index, text } = row
    const distance = anchor < 0 ? Infinity : Math.abs(index - anchor)
    const selected = !!source && (distance === 0 || block.id === captionId)
    const ref = previous.get(block.id)
    const cited = ref && (!ref.page || Number(ref.page) === Number(block.page)) ? text.indexOf(ref.text) : -1
    const mention = media?.exec(text)
    const quote = selected && source.text ? text.indexOf(source.text) : -1
    row.matched = selected || !!mention || cited >= 0 || Number(block.page) === requestedPage
    row.score = (selected ? 500 : 0) + (mention ? 180 : 0) + (cited >= 0 ? 160 : 0) +
      (Number(block.page) === requestedPage ? 120 : 0) + (distance <= 2 ? (source ? 18 : 6) - distance * 2 : 0) +
      (anchor >= 0 && row.sectionStart === focusSection ? 0.5 : 0)
    row.hit = quote >= 0 ? quote : mention?.index ?? cited
    if (!matcher) continue
    // Match translated wording locally only. All evidence comes from block.text.
    const translated = entries?.get?.(block.id)
    const hits = new Map()
    const match = (value, original) => {
      for (const found of value.matchAll(matcher)) {
        const word = found[0].toLowerCase()
        const hit = hits.get(word)
        if (hit) hit.count++
        else hits.set(word, { offset: original ? found.index : 0, count: 1 })
      }
    }
    match(text, true)
    if (translated?.status === 'done' && translated.source === block.text && translated.text) match(translated.text, false)
    for (const word of hits.keys()) frequency.set(word, (frequency.get(word) ?? 0) + 1)
    row.hits = hits
  }
  for (const row of rows) {
    let strongest = 0, location = 0
    for (const [word, { offset, count }] of row.hits ?? []) {
      if (frequency.get(word) < rows.length * .65 || rows.length <= 3) row.matched = true
      const weight = (terms.get(word) ?? 1) * (1 + Math.log((rows.length + 1) / (frequency.get(word) + 1)))
      row.score += weight
      // A query can name a very specific result in a long paragraph that also
      // repeats a general term many times. Center the excerpt on the rarer hit.
      const specificity = weight / (1 + Math.log(count))
      if (specificity > strongest) { strongest = specificity; location = offset }
    }
    if (row.hit < 0) row.hit = location
  }
  // A matching section heading alone doesn't explain a result. Include its
  // first two paragraphs, but never carry the boost over the next heading.
  for (const [index, row] of rows.entries()) {
    if (!row.section || row.index !== row.sectionStart || !row.hits?.size) continue
    for (const next of rows.slice(index + 1, index + 3)) {
      if (next.sectionStart === row.sectionStart) next.score += row.score / 2
    }
  }
  return rows.filter(row => row.score > 1).sort((a, b) => b.score - a.score || a.index - b.index)
}

// Reserve evidence across the paper even with a narrow budget. Long single
// extraction blocks are sampled at multiple offsets of that same source.
function distributed(rows, count, anchor) {
  const prose = rows.filter(row => row.block.kind !== 'heading')
  const pool = (prose.length >= count ? prose : rows).flatMap(row => {
    if (rows.length >= count || row.text.length <= 2400) return [row]
    const parts = []
    const step = Math.ceil(row.text.length / Math.min(count, Math.ceil(row.text.length / 1800)))
    for (let start = 0; start < row.text.length;) {
      let end = start + step
      if (/[\uDC00-\uDFFF]/u.test(row.text[end])) end++
      parts.push({ ...row, text: row.text.slice(start, end), hit: 0 })
      start = end
    }
    return parts
  })
  if (pool.length <= count) return pool
  const picked = new Set([pool[0], pool.at(-1)])
  function include(row) { if (row && picked.size < count) picked.add(row) }
  include(pool.find(row => row.index === anchor))
  for (const pattern of [
    /contributions?|innovation|贡献|创新/iu, /methods?|algorithm|方法|算法/iu,
    /results?|evaluation|findings|结果|实验/iu, /conclusion|limitations?|结论|局限/iu,
  ]) {
    include(pool.find(row => pattern.test(row.section) || pattern.test(row.text.slice(0, 150))))
  }
  const slots = count - picked.size
  for (let i = 1; i <= slots; i++) include(pool[Math.round(i * (pool.length - 1) / (slots + 1))])
  return pool.filter(row => picked.has(row))
}

const overviewQuestion = /(?:概述|摘要|总结全文|总结这篇|讲了什么|主要内容|整体思路|大意|\b(?:summarize|summarise|summary|overview|main idea)\b)/iu

function retrieve(options, legacy = false) {
  const { source, quote, maxContextChars, summarize } = options
  const budget = Math.min(legacy ? 48000 : summarize ? 36000 : 12000, Math.max(2000, maxContextChars || 48000))
  const focus = withinBudget(quote ?? source?.text ?? '', Math.floor(budget / 2))
  const remaining = budget - byteLength(focus)
  const { rows, anchor, focusSection } = collectRows(options, legacy)
  const count = summarize ? 24 : 12
  const label = (row, n) => legacy ? '[' + row.label + '] ' : '[S' + n + '] ' + row.label + ' · '
  let total = 0
  const fits = (legacy || rows.length <= count) && rows.every((row, i) => {
    total += byteLength(label(row, i + 1) + row.text) + (i ? 2 : 0)
    return total <= remaining
  })
  let candidates = rows, overview = summarize || (!source && overviewQuestion.test(options.question))
  if (!fits && !overview) {
    candidates = rankRows(rows, options, anchor, focusSection)
    // Never fill the whole budget from the current viewport merely because
    // an open question has no lexical match in the original language.
    overview = !source && !candidates.some(row => row.matched)
    if (!candidates.length && rows.length) overview = true
  }
  if (!fits && overview) {
    candidates = distributed(rows, Math.min(count, Math.floor(remaining / 400)), summarize ? -1 : anchor)
  }
  const seen = new Set(), picked = []
  let left = remaining
  const chunkLimit = fits ? remaining : overview
    ? Math.floor(remaining / Math.max(1, candidates.length))
    : Math.min(2000, Math.floor(remaining / 3))
  for (const row of candidates) {
    if (left < 1 || ((!legacy || !fits) && picked.length >= count)) break
    if (!fits && seen.has(row.text)) continue
    const space = Math.min(chunkLimit, left) - byteLength(label(row, picked.length + 1)) - (picked.length ? 2 : 0)
    if (space < 1) continue
    let start = 0
    if (!fits && row.hit > 0 && byteLength(row.text) > space) {
      start = Math.max(0, row.hit - Math.min(180, Math.floor(space / 9)))
    } else if (!fits && overview && row === candidates.at(-1) && byteLength(row.text) > space) {
      start = Math.max(0, row.text.length - Math.floor((space - 3) / 3))
    }
    if (/[\uDC00-\uDFFF]/u.test(row.text[start])) start++
    const text = prefix(row.text.slice(start), space - (start ? 3 : 0))
    if (!text.trim()) continue
    const excerpt = (start ? '…' : '') + text
    seen.add(row.text)
    picked.push({ row, text, excerpt })
    left -= byteLength(label(row, picked.length) + excerpt) + (picked.length > 1 ? 2 : 0)
  }
  if (legacy) picked.sort((a, b) => a.row.index - b.row.index)
  const passages = picked.map(({ row, excerpt }, i) => label(row, i + 1) + excerpt).join('\n\n')
  if (legacy) return { text: focus, passages }
  const citations = picked.map(({ row, text }, i) => ({
    id: 'S' + (i + 1), blockId: row.block.id, page: row.block.page, section: row.section, text,
  }))
  return { text: focus, passages, citations }
}

/** Backward-compatible focused quote and supporting passages, without numbered citations. */
export function focusedChatContext({ blocks = [], source, quote, question = '', scope = 'doc', toc = [], maxContextChars }) {
  return retrieve({ blocks, source, quote, question, scope, toc, maxContextChars, messages: [] }, true)
}

/** Build one bounded, stateless model call from the active document and its local dialogue. */
export function buildChatTurn({ blocks = [], toc = [], source, quote, question = '', scope = 'doc', activeSection,
  activeBlockId, messages = [], maxContextChars, summarize = false, entries } = {}) {
  // A saved document summary must be independent of the questions asked
  // before pressing Summarize. Ordinary follow-up turns still use history.
  const dialogue = summarize ? [] : messages.filter(m => (m?.role === 'user' || m?.role === 'assistant') && typeof m.content === 'string')
  const context = retrieve({ blocks, toc, source, quote, question, scope: summarize ? 'doc' : scope,
    activeSection, activeBlockId, messages: dialogue, maxContextChars, summarize, entries })
  return { history: chatHistory(dialogue, question), context }
}
