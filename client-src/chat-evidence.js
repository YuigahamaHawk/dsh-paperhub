import { citationPattern, chatSourceParts } from '../shared/chat-context.js'
export { citationPattern }

// Saved reference numbers are local to one answer. Never treat a bare page
// number or a model-supplied block ID as an instruction to navigate.
const plain = value => String(value ?? '').replace(/\s+/gu, ' ').trim()
const literal = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|``[^`]*``|`[^`\n]*`|\\\$|\$\$[^$]+\$\$|\$(?![\s$])[^$]+(?<![\s\\])\$(?!\d)|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/
const markers = new RegExp(literal.source + '|(' + citationPattern.source + ')(?!\\()', 'gi')

// Some models print the page from the prompt next to the source tag, in
// either order. Drop only an adjacent label corroborated by this answer's
// evidence. Leave prose, page ranges, different pages, code and links alone.
const pageTag = /(?:\([ \t]*p\.?[ \t]*\d+[ \t]*\)|（[ \t]*p\.?[ \t]*\d+[ \t]*）|\[[ \t]*p\.?[ \t]*\d+[ \t]*\])/i
const adjacentPage = new RegExp([
  literal.source, /\[[^\]\n]+\]\((?!p\.?[ \t]*\d+\))[^)\n]+\)/.source,
  '(' + pageTag.source + ')[ \\t]*(' + citationPattern.source + ')(?!\\()',
  '(' + citationPattern.source + ')[ \\t]*(' + pageTag.source + ')(?!\\()',
].join('|'), 'gi')

export function compactCitationPages(content, byId) {
  const text = String(content ?? '')
  if (!byId.size || !pageTag.test(text)) return text
  return text.replace(adjacentPage, (token, before, afterId, beforeId, after) => {
    const ids = afterId || beforeId
    if (!ids) return token
    const page = Number((before || after).match(/\d+/)[0])
    return ids.toUpperCase().match(/S\d+/g).some(id => Number(byId.get(id)?.page) === page) ? ids : token
  })
}

export function citationTarget(blocks, citation) {
  const excerpt = plain(citation?.text ?? citation?.excerpt)
  if (!citation?.blockId || !excerpt) return null
  const matches = block => chatSourceParts(block).some(part =>
    (!citation.page || Number(part.page) === Number(citation.page)) && plain(part.text).includes(excerpt))
  const direct = blocks.find(block => block.id === citation.blockId)
  if (direct && matches(direct)) return direct
  // Reflow may have absorbed the original block or assigned a new ID.
  // Do not guess when repeated words could point at different paragraphs.
  const candidates = blocks.filter(block => matches(block) &&
    (block.sourceIds?.includes(citation.blockId) || (citation.page && excerpt.length >= 24)))
  return candidates.length === 1 ? candidates[0] : null
}

export function answerEvidence(content, citations = []) {
  const byId = new Map(citations.map(c => [c.id, c]))
  const used = new Map()
  const text = compactCitationPages(content, byId).replace(markers,
    (token, group) => {
      if (!group) return token
      const ids = group.toUpperCase().match(/S\d+/g)
      if (!ids.some(id => byId.has(id))) return token
      const labels = ids.map(id => {
        const ref = byId.get(id)
        if (!ref) return id
        used.set(id, ref)
        return ref.page ? 'P' + ref.page : ref.section || id
      })
      return '[' + [...new Set(labels)].join(', ') + ']'
    },
  )
  return { text, citations: [...used.values()] }
}

export function answerNote(message, question, label) {
  const { text, citations } = answerEvidence(message.content, message.citations)
  const first = citations[0]
  return {
    color: 'blue',
    text: question?.content || label,
    note: text,
    target: {
      kind: 'chat', messageId: message.id,
      ...(first ? { blockId: first.blockId, page: first.page, excerpt: first.text.slice(0, 300) } : {}),
    },
  }
}

// Only the explicitly requested document summary is exportable. Ordinary
// chat answers and key points have separate lifecycles.
export function savedSummary(aux) {
  return typeof aux?.summary === 'string' ? aux.summary.trim() : ''
}
