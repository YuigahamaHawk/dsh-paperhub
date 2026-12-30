import { validateInlineMath } from '../shared/inline-math.js'
import { readInlineRecord } from '../shared/inline-math-record.js'

export const LAYOUT_PLAN_VERSION = 6
export const PARAGRAPH_BOUNDARY_PLAN_VERSION = 8

const TEXTUAL = new Set(['paragraph', 'list', 'caption', 'heading'])
const FLOATS = new Set(['figure', 'table', 'algorithm', 'code', 'listing', 'caption', 'footnote', 'artifact'])
const TERMINAL = /[.!?。！？]["'”’）)\]]*$/u
const OPEN_END = /[,，、:：;；\u00ad-]$|\b(?:and|or|of|for|to|by|in|is|with|using|that|the|a|an)$/iu
const CJK_END = /[\p{Script=Han}，、；：]$/u
const CJK_START = /^\p{Script=Han}/u
const visualKind = block => block.structure ?? block.kind
const mediaRect = block => block.visionRect ?? block.sourceRect ?? block.rect

function isPageNumber(block) {
  const rect = block.sourceRect ?? block.rect
  return ['paragraph', 'footnote', 'artifact'].includes(block.kind) && rect && rect.w < .20 && (rect.y < .07 || rect.y + rect.h > .93) &&
    /^(?:page\s+|第\s*)?(?:\d+|[ivxlcdm]+)(?:\s*(?:[/／]|of)\s*\d+|\s*页)?$/iu.test(String(block.text ?? '').trim())
}

export function buildLayoutWindows(content, options = {}) {
  const pages = restoreParagraphFlow(content)?.pages ?? []
  const size = Math.max(2, Math.min(10, Number(options.size) || 6))
  const stride = Math.max(1, Math.min(size, Number(options.stride) || 4))
  const windows = []
  for (let start = 0; start < pages.length; start += stride) {
    const prepared = pages.slice(start, start + size).map(page => ({
      n: Number(page.n),
      blocks: (page.blocks ?? []).flatMap(block => {
        if (typeof block?.id !== 'string' || !block.id || isPageNumber(block)) return []
        const kind = visualKind(block)
        if (TEXTUAL.has(kind) && String(block.text ?? '').trim()) return [{ id: block.id, kind, text: block.text.slice(0, 6000) }]
        // Tell the model why adjacent prose is separated without sending image labels or table cells.
        return FLOATS.has(kind) || ['formula', 'pageFigure'].includes(kind)
          ? [{ id: block.id, kind, text: '[' + kind + ']' }] : []
      }),
    }))
    if (prepared.some(page => page.blocks.some(block => block.kind === 'paragraph'))) windows.push({ id: 'w' + (windows.length + 1), pages: prepared })
    if (start + size >= pages.length) break
  }
  return windows
}

function edgeLine(block, tail = false) {
  const rects = block.sourceRects
  if (!rects?.length) return null
  const first = tail ? rects.at(-1) : rects[0]
  const sameLine = rect => Math.abs(rect.y + rect.h / 2 - first.y - first.h / 2) <= .004
  const line = rects.filter(sameLine)
  const next = tail ? rects.find(rect => !sameLine(rect)) : rects.find(rect => rect.y > first.y + .004)
  if (!next) return null
  return { left: Math.min(...line.map(rect => rect.x)), right: Math.max(...line.map(rect => rect.x + rect.w)), next }
}

function hasIndent(block) {
  const line = edgeLine(block)
  return line && line.left - line.next.x > .012 && line.left - line.next.x < .065
}

function hasFloatingGap(left, right, floats) {
  const tail = left.sourceRects?.at(-1) ?? mediaRect(left)
  const head = right.sourceRects?.[0] ?? mediaRect(right)
  if (!tail || !head || head.y - tail.y - tail.h < .015) return false
  return floats.some(rect => {
    const sharesColumn = [tail, head].every(line => line.x + line.w > rect.x && line.x < rect.x + rect.w)
    return sharesColumn && Math.min(rect.y + rect.h, head.y) - Math.max(rect.y, tail.y + tail.h) > .012
  })
}

// In reading order a column wrap moves right to a disjoint column and back up
// the page. Keep full-width blocks and aligned, side-by-side labels out.
function wrapsToNextColumn(left, right) {
  const a = mediaRect(left), b = mediaRect(right)
  if (!a || !b || a.w < .16 || b.w < .16 || a.w > .57 || b.w > .57) return false
  return b.x - a.x >= .20 && b.x >= a.x + a.w - .015 && a.y + a.h - b.y >= .20
}

function continuesSentence(left, right) {
  if (TERMINAL.test(left) || !right) return false
  if (CJK_END.test(left) && CJK_START.test(right)) return true
  if (/^[\p{Ll}]/u.test(right)) return true
  return OPEN_END.test(left) && /^(?:[\p{L}\d("“‘$]|\\)/u.test(right)
}

function continuesIndentedFlow(left, right, nearby) {
  const tail = edgeLine(left, true), head = edgeLine(right)
  if (!tail || !head || Math.abs(head.left - head.next.x) > .006) return false
  // In a document that indents new paragraphs, a flush-left continuation
  // after a full line can carry on even when the break falls between sentences.
  const columnWidth = tail.next.w
  return columnWidth > .24 && tail.right - tail.left >= .90 * columnWidth &&
    nearby.some(block => block !== left && block !== right && hasIndent(block))
}

// A typeset paragraph that ends well before the right margin could have
// accommodated more prose. Require consistent full lines on BOTH pages.
// A single box, an abbreviation or a short caption is insufficient evidence.
function clearParagraphBreak(left, right) {
  const end = left.text.trimEnd(), start = right.text.trimStart()
  if (!TERMINAL.test(end) || !/^[“‘"'(（]?[\p{Lu}\p{Script=Han}]/u.test(start)) return false
  if (/\b[a-z]\.$/iu.test(end) || /(?:\b(?:figs?|eqs?|sec|ch|dr|mr|mrs|prof|vs|cf|al|no|st|vol|pp)|\.\w|\.)\.["'”’）)\]]*$/iu.test(end)) return false
  const tail = edgeLine(left, true), head = edgeLine(right)
  if (!tail || !head) return false
  const { x, w } = tail.next
  if (!(w >= .24) || Math.abs(tail.left - x) > .01 || Math.abs(head.left - head.next.x) > .01) return false
  const last = left.sourceRects.at(-1), first = right.sourceRects[0]
  if (!(last.y > tail.next.y && first.h > 0 && Math.abs(last.h - first.h) <= .2 * first.h)) return false
  const headWidth = head.right - head.left
  return Math.abs(headWidth - w) <= .10 * w && tail.right - tail.left <= .8 * Math.min(w, headWidth)
}

// A colon immediately above a block can introduce the block itself. Joining
// the next paragraph before that block would put the explanation before the
// example. Ignore unrelated floats in a different column or at a distance.
function introducesMedia(before, media) {
  if (!/[:：]\s*$/u.test(before.text) || !['figure','table','code','listing','algorithm'].includes(visualKind(media))) return false
  const line = before.sourceRects?.at(-1) ?? mediaRect(before), box = mediaRect(media)
  if (!line || !box) return false
  const gap = box.y - line.y - line.h
  const overlap = Math.min(line.x + line.w, box.x + box.w) - Math.max(line.x, box.x)
  return gap >= -.005 && gap <= .04 && overlap > .5 * Math.min(line.w, box.w)
}

function joinParagraphs(members) {
  let text = ''
  const formulas = [], gaps = [], sourceRanges = []
  let origin, legacyPending = false
  for (const { block, pageNumber } of members) {
    const original = String(block.text ?? ''), part = original.trim()
    const record = readInlineRecord(block.parserInlineMath,original)
    if (text && /[\p{L}][\u00ad\u2010-]$/u.test(text) && /^\p{Ll}/u.test(part) &&
        !/[\p{L}][-\u2010][\p{L}]+[-\u2010]$/u.test(text) && formulas.at(-1)?.end !== text.length) {
      text = text.slice(0, -1)
      if (sourceRanges.length) sourceRanges.at(-1).end = text.length
    } else if (text && !(CJK_END.test(text) && CJK_START.test(part))) {
      text += ' '
    }
    if (record?.source === original && Array.isArray(record.segments)) {
      let offset = text.length - (original.length - original.trimStart().length)
      for (const gap of record.gaps ?? []) {
        const start = Math.max(text.length,offset + gap.start), end = Math.min(text.length + part.length,offset + gap.end)
        if (start < end) gaps.push({...gap,start,end})
      }
      legacyPending ||= !!record.legacyPending
      for (const segment of record.segments) {
        const value = segment?.type === 'math' ? segment.source : segment?.text
        if (typeof value !== 'string') break
        const end = offset + value.length
        if (segment.type === 'math') formulas.push({ start: offset, end, segment })
        offset = end
      }
      origin ??= record.origin
    }
    const offset = text.length - (original.length - original.trimStart().length)
    const ranges = block.sourceRanges ?? [{ id:block.id, page:pageNumber ?? block.page, start:0, end:original.length }]
    for (const range of ranges) {
      const start = Math.max(text.length, offset + range.start), end = Math.min(text.length + part.length, offset + range.end)
      if (end > start) sourceRanges.push({ ...range, start, end })
    }
    text += part
  }
  if (!formulas.length && !gaps.length && !legacyPending) return { text, sourceRanges, parserInlineMath: undefined }
  const segments = []
  let offset = 0
  for (const { start, end, segment } of formulas) {
    if (start < offset || text.slice(start, end) !== segment.source) continue
    if (start > offset) segments.push({ type: 'text', text: text.slice(offset, start) })
    segments.push(segment)
    offset = end
  }
  if (offset < text.length) segments.push({ type: 'text', text: text.slice(offset) })
  try {
    const record = validateInlineMath({ segments }, text, { sourceAlignedParser: true })
    return { text, sourceRanges, parserInlineMath: { ...record, origin, gaps, legacyPending, enabled: true, request: null } }
  } catch {
    return { text, sourceRanges, parserInlineMath: undefined }
  }
}

export function combinedParagraph(members) {
  const continuedPages = [...new Set(members.flatMap(({ block, pageNumber }) => block.continuedPages ?? [pageNumber ?? block.page]))]
  const sourceIds = [...new Set(members.flatMap(({ block }) => [block.id, ...(block.sourceIds ?? [])]))]
  return { ...joinParagraphs(members), continuedPages, sourceIds }
}

// Undo only the paragraph presentation layer. Per-page retry always starts
// from the recognized blocks, including fragments previously moved off-page.
export function restoreParagraphFlow(content) {
  if (!content?.pages?.some(page => Array.isArray(page.flowBaseBlocks))) return content
  const pages = content.pages.map(page => {
    if (!Array.isArray(page.flowBaseBlocks)) return page
    const { flowBaseBlocks, ...base } = page
    return { ...base, blocks: flowBaseBlocks }
  })
  return { ...content, pages }
}

function scanParagraphFlow(pages, inferContinuations, unavailable) {
  const entries = new Map(), edges = new Map(), pageNumbers = []
  let previous = null, interrupted = false, mathGap = false, previousPage = null, introduced = false
  for (const [pageIndex, page] of pages.entries()) {
    if (previousPage !== null && Number(page.n) !== previousPage + 1) previous = null
    previousPage = Number(page.n)
    if (page.layoutFailed || unavailable.has(previousPage) || !page.blocks?.length) {
      previous = null
      continue
    }
    const floats = page.blocks.filter(block => FLOATS.has(visualKind(block)) && block.visionGenerated).map(mediaRect).filter(Boolean)
    for (const block of page.blocks) {
      if (inferContinuations && isPageNumber(block)) {
        pageNumbers.push({ id: block.id, pageIndex })
        interrupted = true
        continue
      }
      if (FLOATS.has(visualKind(block))) {
        if (previous?.pageIndex === pageIndex && introducesMedia(previous.block, block)) introduced = true
        interrupted = true
        continue
      }
      if (inferContinuations && block.unassignedMathFragment) {
        mathGap = true
        continue
      }
      if (block.kind !== 'paragraph' || block.separateBody || !String(block.text ?? '').trim()) {
        previous = null
        continue
      }
      const entry = { block, pageIndex, order: entries.size }
      entries.set(block.id, entry)
      if (previous) {
        const leftPage = pages[previous.pageIndex]
        const hint = block.mineruContinuation
        const from = hint?.from ?? (hint?.fromPage === Number(leftPage.n) ? leftPage.vision?.bodyTailSourceId : null)
        const parserEdge = hint?.to === block.id && from === previous.block.id
        // Unclaimed mathematical glyphs are kept on the page; neither endpoint
        // may reach across them without the parser's matching source anchors.
        const afterExample = introduced && /^[\p{Lu}\p{Script=Han}]/u.test(block.text.trimStart())
        if (parserEdge || (!mathGap && !hint && !afterExample)) edges.set(block.id, {
          left: previous, right: entry, parserEdge,
          columnWrap: previous.pageIndex === pageIndex && wrapsToNextColumn(previous.block, block),
          interrupted: interrupted || previous.pageIndex !== pageIndex || hasFloatingGap(previous.block, block, floats),
        })
      }
      previous = entry
      introduced = false
      interrupted = false
      mathGap = false
    }
  }
  return { entries, edges, pageNumbers }
}

function localContinuation({ left, right, interrupted, columnWrap, parserEdge }, pages) {
  if ((!interrupted && !columnWrap && !parserEdge) || hasIndent(right.block)) return false
  const tail = left.block.text.trimEnd(), head = right.block.text.trimStart()
  // Column geometry alone also matches adjacent cards and short labels.
  // Require prose or a syntactically open ending for a geometry-only wrap.
  if (columnWrap && !interrupted && !parserEdge) {
    if (TERMINAL.test(tail)) return false
    const openEnding = OPEN_END.test(tail) && !/\p{Lu}$/u.test(tail)
    if (!openEnding && !/\p{L}+\s+\p{L}+\s+\p{L}|\p{Script=Han}{4}/u.test(tail)) return false
  }
  if (continuesSentence(tail, head)) return true
  const nearby = [...pages[left.pageIndex].blocks, ...pages[right.pageIndex].blocks].filter(block => block.kind === 'paragraph')
  return continuesIndentedFlow(left.block, right.block, nearby) ? true : null
}

// A page arriving out of order can only unlock the boundary on either side,
// including a run of ready pages containing only floats or page numbers.
export function paragraphBoundaries(pages, unavailable, pageIndex, previousJoins) {
  if (pageIndex !== undefined) {
    const floating = index => {
      const page = pages[index]
      return page && !page.layoutFailed && !unavailable.has(Number(page.n)) && page.blocks?.length &&
        page.blocks.every(block => FLOATS.has(visualKind(block)) || isPageNumber(block))
    }
    let start = pageIndex - 1, end = pageIndex + 1
    while (floating(start)) start--
    while (floating(end)) end++
    pages = pages.slice(Math.max(0, start), end + 1)
  }
  const { edges } = scanParagraphFlow(pages, true, unavailable)
  return [...edges.values()].flatMap(edge => {
    const { left, right } = edge
    if (left.pageIndex === right.pageIndex || localContinuation(edge, pages) !== null) return []
    const preserved = previousJoins?.get(left.block.id)
    if (!edge.parserEdge && !(preserved && preserved === previousJoins.get(right.block.id)) &&
        clearParagraphBreak(left.block, right.block)) return []
    const fromPage = Number(pages[left.pageIndex].n), toPage = Number(pages[right.pageIndex].n)
    return [{
      leftId: left.block.id, rightId: right.block.id,
      evidence: {
        id: `p${fromPage}-p${toPage}`, fromPage, toPage,
        tail: left.block.text.trimEnd().slice(-600), head: right.block.text.trimStart().slice(0, 600),
      },
    }]
  })
}

export function applyLayoutPlan(content, plan, { inferContinuations = false, paragraphsOnly = false, failedPages = [], boundaryJoins } = {}) {
  const source = restoreParagraphFlow(content)
  if (!Array.isArray(source?.pages)) return { content, merged: 0, captions: 0, windows: 0 }
  const pages = source.pages.map(page => ({ ...page, blocks: (page.blocks ?? []).map(block => ({ ...block })) }))
  const windows = Array.isArray(plan?.windows) ? plan.windows.filter(window => window && !window.error) : []
  let captionCount = 0
  if (!paragraphsOnly && windows.length) {
    const byId = new Map(pages.flatMap(page => page.blocks.map(block => [block.id, block])))
    const paired = new Set(pages.flatMap(page => page.blocks.map(block => block.captionId).filter(Boolean)))
    for (const window of windows) {
      for (const id of window.demoteCaptions ?? []) {
        const block = byId.get(id)
        if (block?.kind === 'caption' && !paired.has(id)) block.kind = 'paragraph'
      }
      for (const id of window.captions ?? []) {
        const block = byId.get(id)
        if (block && ['paragraph', 'caption'].includes(block.kind) && !(window.demoteCaptions ?? []).includes(id)) {
          block.kind = 'caption'
          captionCount++
        }
      }
    }
  }

  const { entries, edges, pageNumbers } = scanParagraphFlow(pages, inferContinuations, new Set(failedPages.map(Number)))
  const removed = new Set(pageNumbers.map(({ id }) => id))
  const changed = new Set(pageNumbers.map(({ pageIndex }) => pageIndex))
  const accepted = new Map()
  const accept = edge => accepted.set(edge.right.block.id, edge.left.block.id)
  if (inferContinuations) for (const edge of edges.values()) {
    const { left, right } = edge
    const local = localContinuation(edge, pages)
    if (local === true || (local === null && left.pageIndex !== right.pageIndex &&
      boundaryJoins?.get(right.block.id) === left.block.id)) accept(edge)
  }
  for (const window of windows) for (const group of window.groups ?? []) {
    if (!Array.isArray(group)) continue
    const members = [...new Set(group)].map(id => entries.get(id)).filter(Boolean).sort((a, b) => a.order - b.order)
    if (members.length < 2) continue
    const joins = members.slice(1).map(member => edges.get(member.block.id))
    if (joins.some((edge, index) => edge?.left !== members[index])) continue
    if (joins.some(({ left, right, interrupted }) => hasIndent(right.block) ||
        !interrupted && TERMINAL.test(left.block.text.trimEnd()))) continue
    for (const edge of joins) accept(edge)
  }

  const groups = new Map(), roots = new Map()
  for (const [id, entry] of entries) {
    const root = roots.get(accepted.get(id)) ?? id
    roots.set(id, root)
    if (root === id) groups.set(root, [])
    groups.get(root).push(entry)
  }
  let merged = 0
  for (const members of groups.values()) {
    if (members.length < 2) continue
    const anchor = members[0].block
    Object.assign(anchor, combinedParagraph(members.map(({block,pageIndex}) => ({block,pageNumber:Number(pages[pageIndex].n)}))))
    for (const { pageIndex } of members) changed.add(pageIndex)
    for (const { block } of members.slice(1)) removed.add(block.id)
    merged++
  }
  for (const [index, page] of pages.entries()) {
    if (!changed.has(index)) continue
    page.blocks = page.blocks.filter(block => !removed.has(block.id))
    if (inferContinuations) page.flowBaseBlocks = source.pages[index].blocks
  }
  return { content: { ...source, pages }, merged, captions: captionCount, windows: windows.length }
}
