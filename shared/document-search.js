import { MATH_TOKEN_RE, protectInlineMath, translatedMathSegments } from './inline-math.js'

export const SEARCH_PAGE_SIZE = 80

/** Count by source block. Only the requested page of matches needs snippets or hit objects. */
export function indexDocumentSearch(blocks, query, { entries, translated = false, inlineEntries } = {}) {
  const needle = String(query ?? '').trim()
  const groups = []
  let total = 0
  const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g,'\\s+'), 'giu')
  function add(block, text, translated) {
    let count = 0
    while (pattern.exec(text)) count++
    if (!count) return
    groups.push({ block, text, translated, first: total, count })
    total += count
  }
  if (needle) for (const block of blocks) {
    add(block, String(block.text ?? ''), false)
    const entry = translated && entries?.get?.(block.id)
    if (entry?.status !== 'done' || !entry.text) continue
    const saved = inlineEntries?.[block.id]?.record
    const record = saved?.enabled && saved.source === block.text && saved.maths ? saved : null
    if (entry.source && entry.source !== (record ? protectInlineMath(record) : block.text)) continue
    const segments = record && translatedMathSegments(entry.text, record)
    const visible = segments ? segments.map(s => s.type === 'math' ? s.source : s.text).join('')
      : String(entry.text).replace(MATH_TOKEN_RE, '〔公式〕')
    add(block, visible, true)
  }

  function slice(start = 0, limit = SEARCH_PAGE_SIZE) {
    const end = Math.min(total, start + limit), results = []
    if (start >= end) return results
    for (const group of groups) {
      if (group.first + group.count <= start) continue
      if (group.first >= end) break
      const { text, block } = group
      let index = group.first
      // A previous slice can stop in the middle of this group.
      pattern.lastIndex = 0
      let match
      while (index < end && (match = pattern.exec(text))) {
        if (index++ < start) continue
        const at = match.index, after = at + match[0].length
        const ranges = block.sourceRanges?.filter(range => group.translated || (range.end > at && range.start < after))
        const page = ranges?.[0]?.page ?? block.page, last = ranges?.at(-1)?.page
        results.push({ query:needle, blockId: block.id, page, ...(last && last !== page ? {endPage:last} : {}), translated: group.translated, start: at,
          before: text.slice(Math.max(0, at - 40), at), match: match[0], after: text.slice(after, after + 60) })
      }
    }
    return results
  }
  function positionOf(hit) {
    if (!hit || hit.query !== needle) return -1
    const group = groups.find(g => g.block.id === hit.blockId && g.translated === hit.translated)
    if (!group || !group.text.endsWith(hit.before, hit.start) || !group.text.startsWith(hit.match + hit.after, hit.start)) return -1
    pattern.lastIndex = 0
    let index = group.first, match
    while ((match = pattern.exec(group.text)) && match.index <= hit.start) {
      if (match.index === hit.start) return index
      index++
    }
    return -1
  }
  return { query: needle, total, slice, positionOf }
}

export function findInBlocks(blocks, query, options = {}) {
  return indexDocumentSearch(blocks, query, options).slice(0, options.limit ?? SEARCH_PAGE_SIZE)
}
