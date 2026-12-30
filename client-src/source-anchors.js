// Formula visuals are atomic source spans. Existing annotation offsets stay in the
// unchanged extraction text, rather than MathML's DOM text or toolbar labels.
const EXCLUDE = '.dr-block-translation,[data-annotation-layer="translation"],.dr-highlight-layer,.dr-inline-tools'

/** Resolve a saved reflow position against the current blocks, including revised PDF layouts. */
export function resolveReadingAnchor(blocks, ui, progress) {
  const locator = ui?.locator === null ? null : ui?.locator ?? progress?.locator
  if (!locator) return null
  let index = blocks.findIndex(block => block.id === locator || block.sourceIds?.includes(locator))
  if (index >= 0) {
    return { index, blockId: blocks[index].id, offset: typeof ui?.blockOffset === 'number' ? -ui.blockOffset : 40 }
  }
  const page = Number(String(locator).match(/^p(\d+)/)?.[1])
  if (!page) return null
  index = blocks.findIndex(block => Number(block.page) >= page)
  return index >= 0 ? { index, blockId: blocks[index].id, offset: 40 } : null
}

// Keep a common reading line below both the PDF zoom toolbar and the reader header.
export const PDF_READING_LINE = 84

// Resolve a position inside a merged paragraph before switching to the
// original PDF. An active source-text hit is more precise than scroll height.
export function originalPointInBlock(pages, block, fraction, hit) {
  const exact = hit?.blockId === block?.id && !hit?.translated && Number.isInteger(hit?.start)
  const offset = exact ? hit.start : Math.floor(fraction * (block?.text?.length ?? 0))
  const part = block?.sourceRanges?.find(r => offset >= r.start && offset < r.end)
  const source = part && pages?.find(p => p.n === part.page)?.flowBaseBlocks?.find(b => b.id === part.id)
  const rect = source?.sourceRect ?? source?.rect ?? block?.sourceRect ?? block?.rect
  const relative = source ? (offset-part.start)/(part.end-part.start) : fraction
  return {page:source ? part.page : block?.page, y:Number.isFinite(rect?.y) ? Math.min(1,Math.max(0,rect.y + relative * (rect.h ?? 0))) : 0}
}

export function visiblePdfPoint(root) {
  if (!root) return null
  const line = root.getBoundingClientRect().top + PDF_READING_LINE
  const pages = root.querySelectorAll('.dr-pdf-page[data-page]')
  for (let i = 0; i < pages.length; i++) {
    const rect = pages[i].getBoundingClientRect()
    if (rect.height > 0 && (rect.bottom >= line || i === pages.length - 1)) {
      return { page: Number(pages[i].dataset.page), y: Math.max(0, Math.min(1, (line - rect.top) / rect.height)) }
    }
  }
  return null
}

export function pdfPointScrollTop(root, element, y) {
  const rect = element.getBoundingClientRect()
  const top = root.scrollTop + rect.top - root.getBoundingClientRect().top
  const offset = Number.isFinite(y) ? rect.height * y - PDF_READING_LINE : -8
  return Math.max(0, Math.min(root.scrollHeight - root.clientHeight, top + offset))
}

/** Map an original-page position to its displayed block, including continuations owned by an earlier page. */
export function reflowBlockAtPdfPoint(pages, pageNumber, y) {
  const page = pages?.find(item => item.n === pageNumber)
  if (!page) return null
  const displayed = page.blocks ?? []
  const sources = page.flowBaseBlocks ?? displayed
  let nearest = null, distance = Infinity
  for (const block of sources) {
    const rect = block.sourceRect ?? block.rect
    if (!Number.isFinite(rect?.y) || !Number.isFinite(rect.h)) continue
    const gap = Math.max(0, rect.y - y, y - (rect.y + rect.h))
    if (gap < distance) { nearest = block; distance = gap }
  }
  const id = (nearest ?? sources[0])?.id
  if (id && displayed.some(block => block.id === id)) return id
  if (id) {
    for (const item of pages) {
      const owner = item.blocks?.find(block => block.sourceIds?.includes(id))
      if (owner) return owner.id
    }
  }
  return displayed[0]?.id ?? null
}

export function collectSourceSegments(root) {
  const segments = []; let text = ''
  function visit(node) {
    if (node.nodeType === 1) {
      if (node.matches(EXCLUDE) && !(node===root&&root.getAttribute('data-annotation-layer')==='translation')) return
      if (node.hasAttribute('data-math-source')) {
        const value = node.getAttribute('data-math-source')
        segments.push({ element: node, start: text.length, end: text.length + value.length })
        text += value; return
      }
    }
    if (node.nodeType === 3) {
      const value = node.nodeValue ?? ''
      if (value) segments.push({ node, start: text.length, end: text.length + value.length })
      text += value; return
    }
    for (const child of node.childNodes ?? []) visit(child)
  }
  if (root) visit(root)
  return { segments, text }
}

// A parser can insert spaces between the glyphs in an inline formula. Accept
// a unique quote only if every changed gap belongs to an actual formula span.
export function matchMathSpacing(text, quote, segments) {
  const formulas = segments.filter(segment => segment.element)
  if (!formulas.length) return null
  const offsets = value => Array.from(value.matchAll(/\S/g), match => match.index)
  const actual = offsets(text), wanted = offsets(quote)
  if (!wanted.length) return null
  const haystack = text.replace(/\s/g, ''), needle = quote.replace(/\s/g, '')
  const at = haystack.indexOf(needle)
  if (at < 0 || haystack.indexOf(needle, at + 1) >= 0) return null
  for (let i = 1; i < wanted.length; i++) {
    const previous = actual[at + i - 1], current = actual[at + i]
    if ((current > previous + 1) === (wanted[i] > wanted[i - 1] + 1)) continue
    if (!formulas.some(span => previous >= span.start && current < span.end)) return null
  }
  return { start:actual[at], length:actual[at + wanted.length - 1] + 1 - actual[at] }
}

export function sourcePoint(segments, offset, edge = 'start') {
  const segment = segments.find(s => offset >= s.start && (offset < s.end || offset === s.end && edge === 'end')) ?? segments.at(-1)
  if (!segment) return null
  if (segment.node) return { node: segment.node, offset: Math.max(0, Math.min(segment.end - segment.start, offset - segment.start)) }
  const element = segment.element, parent = element.parentNode
  const index = [...parent.childNodes].indexOf(element)
  return { node: parent, offset: index + (offset >= segment.end || edge === 'end' && offset > segment.start ? 1 : 0) }
}

/** Resolve a search hit against the visible original/translated layer without disturbing selections. */
export function searchHitRange(blockElement, hit) {
  if (!blockElement || !hit?.match || blockElement.hasAttribute('data-region')) return null
  const root = hit.translated ? blockElement.querySelector('[data-annotation-layer="translation"]') : blockElement
  if (!root) return null
  const { segments, text } = collectSourceSegments(root)
  let at = hit.start
  if (text.slice(at, at + hit.match.length) !== hit.match) {
    // EPUB markup can use different whitespace to its text index. Move only
    // to an occurrence we can identify, never to the first repeated word.
    let active = -1
    for (let i = text.indexOf(hit.match); i >= 0; i = text.indexOf(hit.match, i + hit.match.length)) {
      if (!text.endsWith(hit.before, i) || !text.startsWith(hit.after, i + hit.match.length)) continue
      if (active >= 0) return null
      active = i
    }
    if (active < 0) return null
    at = active
  }
  const start = sourcePoint(segments, at), end = sourcePoint(segments, at + hit.match.length, 'end')
  if (!start || !end) return null
  const range = root.ownerDocument.createRange()
  range.setStart(start.node, start.offset)
  range.setEnd(end.node, end.offset)
  return range
}

export function sourceOffset(root, container, offset, edge = 'start') {
  const { segments, text } = collectSourceSegments(root)
  for (const segment of segments) {
    if (segment.node === container) return segment.start + Math.min(offset, segment.end - segment.start)
    if (segment.element?.contains(container)) return edge === 'end' ? segment.end : segment.start
  }
  // Element-boundary selections (including select-all) need a logical prefix.
  try {
    const range = document.createRange(); range.selectNodeContents(root); range.setEnd(container, offset)
    return collectSourceSegments(range.cloneContents()).text.length
  } catch { return text.length }
}
