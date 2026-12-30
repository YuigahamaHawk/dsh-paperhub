// A paper change is committed to an ancestor of the text. Capture the old
// geometry before React mutates that ancestor, even when a modal covers it.
const REFLOW_KEYS = ['fontFamily', 'fontSize', 'lineHeight', 'paragraphSpacing', 'pageWidth', 'wideMode', 'justify', 'hyphenate']

export function changesReadingGeometry(before, after) {
  return !!before.docId && before.docId === after.docId && (
    before.sidebarWidth !== after.sidebarWidth ||
    REFLOW_KEYS.some(key => before.appearance[key] !== after.appearance[key])
  )
}

// If the paragraph extends above the window, keeping its top fixed can
// move the current sentence several screens. Pin a glyph on the reading line.
function visibleGlyph(block, line) {
  const doc = block.ownerDocument
  const walker = doc.createTreeWalker(block, 4 /* SHOW_TEXT */)
  const range = doc.createRange()
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    if (!text.data.trim() || text.parentElement.closest('button, .dr-inline-tools, .katex-mathml')) continue
    range.selectNodeContents(text)
    const bounds = range.getBoundingClientRect()
    if (!bounds.height || bounds.bottom < line) continue
    const glyphAt = index => {
      range.setStart(text, index)
      range.setEnd(text, index + 1)
      return range.getBoundingClientRect()
    }
    const firstAt = y => {
      let start = 0, end = text.length
      while (start < end) {
        const mid = (start + end) >>> 1
        if (glyphAt(mid).bottom < y) start = mid + 1
        else end = mid
      }
      return start
    }
    const from = firstAt(line)
    if (from === text.length) continue
    const to = firstAt(glyphAt(from).bottom + 1)
    if (glyphAt((from + to - 1) >>> 1).height) return range
  }
  return null
}

function currentRect(root, point) {
  if (!point || !root?.contains(point.block)) return null
  if (point.glyph && (point.glyph.collapsed || !point.block.contains(point.glyph.startContainer))) return null
  return (point.glyph || point.block).getBoundingClientRect()
}

export function snapshotReadingPosition(root, previous) {
  if (!root || !root.clientHeight || root.scrollTop <= 0) return null
  const top = root.getBoundingClientRect().top
  // A drag can trigger dozens of commits. Reuse the original point until the
  // user scrolls, so pixel rounding and line wraps do not accumulate.
  const previousRect = currentRect(root, previous)
  if (previousRect && Math.abs(previousRect.top - top - previous.offset) < 1) return previous
  const line = top + Math.min(140, root.clientHeight / 3)
  const items = root.querySelectorAll('.dr-reader-content [data-block-id], .dr-pdf-page-sep')
  // Only the mounted ranges of a long document are present. Avoid measuring
  // thousands of preceding paragraphs on every movement of a slider.
  let start = 0, end = items.length
  while (start < end) {
    const mid = (start + end) >>> 1
    if (items[mid].getBoundingClientRect().bottom < line) start = mid + 1
    else end = mid
  }
  const block = items[start]
  if (!block) return null
  const rect = block.getBoundingClientRect()
  const glyph = rect.top < top && rect.height > root.clientHeight / 2 ? visibleGlyph(block, line) : null
  return { block, glyph, offset: (glyph?.getBoundingClientRect().top ?? rect.top) - top }
}

export function restoreReadingPosition(root, point) {
  const rect = currentRect(root, point)
  if (!rect?.height) return
  const delta = rect.top - root.getBoundingClientRect().top - point.offset
  if (Math.abs(delta) >= 0.5) root.scrollTop += delta
}
