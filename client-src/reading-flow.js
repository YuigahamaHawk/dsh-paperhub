import { combinedParagraph } from './layout-plan.js'
import { splitLayoutIssues, affectedPages } from './layout-retry.js'
import { listRows } from './reading-list.js'

// Never reinterpret an image as text. Only an adjacent, independently sourced
// pair of prose lines at the physical page seam may bypass a *remote* caption
// warning in the reading view. The saved layout and retry plan stay unchanged.
function confirmedEdge(page, block, tail) {
  if (!page.vision || (page.layoutFailed && !page.vision.mediaFallback) ||
      !block || block.kind !== 'paragraph' || block.separateBody || block.unassignedMathFragment ||
      block.mediaFallback || block.html || !block.sourceIds?.length || !block.text?.trim()) return null
  const id = tail ? block.sourceIds.at(-1) : block.sourceIds[0]
  const line = (page.visionSourceBlocks ?? page.sourceBlocks)?.find(item => item.id === id)
  const rect = line?.sourceRect ?? line?.rect
  const exact = line?.text?.trim().replace(/\s+/g, ' ')
  if (!rect || !exact || !block.text.trim()[tail ? 'endsWith' : 'startsWith'](exact)) return null
  if (!(tail ? rect.y + rect.h >= .81 : rect.y <= .17)) return null
  for (const other of page.blocks) {
    if (!other.mediaFallback) continue
    const area = other.visionRect ?? other.rect ?? other.sourceRect
    if (!area || (tail ? area.y + area.h > rect.y : area.y < rect.y + rect.h)) return null
  }
  return rect
}

function connects(page, next, last, first) {
  if (Number(next.n) !== Number(page.n) + 1 || !(page.vision?.mediaFallback || next.vision?.mediaFallback)) return false
  const a = confirmedEdge(page, last, true), b = confirmedEdge(next, first, false)
  if (!a || !b || a.h / b.h < .72 || a.h / b.h > 1.38) return false
  const tail = last.text.trimEnd(), head = first.text.trimStart()
  if (/[.!?。！？:：]["'”’）)\]]*$/u.test(tail) || first.mineruContinuation?.from && first.mineruContinuation.from !== last.id) return false
  if (!/^\p{Ll}/u.test(head) && !(/\p{Script=Han}$/u.test(tail) && /^\p{Script=Han}/u.test(head))) return false
  if (first.sourceRects?.length > 1 && b.x - first.sourceRects[1].x > .012) return false
  return /[,，、\u00ad‐-]$|\b(?:and|or|of|for|to|by|in|is|with|using|that|the|a|an)$/iu.test(tail) ||
    (last.sourceRects?.length > 1 && a.w >= .93 * last.sourceRect?.w && a.w > .24)
}

// Existing verified joins predate per-character page ranges. Rebuild offsets
// only if the saved base fragments reproduce every character of the join.
function recoverRanges(block, bases) {
  if (block.sourceRanges || !block.continuedPages?.length || !block.sourceIds) return block
  const members = block.sourceIds.map(id => bases.get(id)).filter(Boolean)
  if (members.length < 2) return block
  const joined = combinedParagraph(members)
  return joined.text === block.text ? { ...block, sourceRanges:joined.sourceRanges } : block
}

export function readingContent(content) {
  if (!Array.isArray(content?.pages) || !content.pages.length) return content
  const bases = new Map()
  for (const page of content.pages) for (const block of page.flowBaseBlocks ?? []) {
    bases.set(block.id, {block, pageNumber:Number(page.n)})
  }
  const blocked = new Set(affectedPages(splitLayoutIssues(content).failures))
  const pages = content.pages.map(page => {
    if (!page.blocks?.length) return page
    let sources
    const blocks = page.blocks.map(block => {
      if (block.kind === 'list' && !block.html) {
        sources ??= new Map((page.visionSourceBlocks ?? page.sourceBlocks ?? []).map(b => [b.id,b]))
        const rows = listRows(block, sources)
        if (rows) return { ...block, listRows:rows }
      }
      return recoverRanges(block, bases)
    })
    return { ...page, blocks }
  })
  // Work backwards so a paragraph spanning three sheets keeps all its offsets.
  for (let i = pages.length - 2; i >= 0; i--) {
    const page = pages[i], next = pages[i+1]
    if (blocked.has(Number(page.n)) || blocked.has(Number(next.n))) continue
    const last = page.blocks?.at(-1), first = next.blocks?.[0]
    if (!connects(page, next, last, first)) continue
    const joined = combinedParagraph([{block:last}, {block:first}])
    if ((last.parserInlineMath || first.parserInlineMath) && !joined.parserInlineMath) continue
    page.flowBaseBlocks ??= content.pages[i].blocks
    next.flowBaseBlocks ??= content.pages[i+1].blocks
    page.blocks[page.blocks.length-1] = { ...last, ...joined }
    next.blocks.shift()
  }
  return { ...content, pages }
}

export function readingAnnotations(annotations, blocks) {
  const targets = new Map()
  for (const block of blocks) for (const range of block.sourceRanges ?? []) {
    if (range.id !== block.id) targets.set(range.id, { block, range })
  }
  return annotations.map(annotation => {
    const target = annotation.target
    if (target?.kind !== 'reflow' || target.layer === 'translation') return annotation
    const owner = targets.get(target.blockId)
    if (!owner) return annotation
    const { block, range } = owner
    const start = range.start + Number(target.start), end = range.start + Number(target.end)
    if (!annotation.text || start < range.start || end > range.end || block.text.slice(start,end) !== annotation.text) return annotation
    return { ...annotation, target:{ ...target, blockId:block.id, start, end } }
  })
}
