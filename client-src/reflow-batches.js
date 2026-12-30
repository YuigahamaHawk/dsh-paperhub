// Indices always refer to the full reading order (including moved table captions).
// Only the DOM is lazy. Search, translation, citations and export keep all blocks.
export const BATCH_SIZE = 32

export function readingBatches(blocks) {
  const batches = []
  for (let start = 0; start < blocks.length; start += BATCH_SIZE) {
    const end = Math.min(start + BATCH_SIZE, blocks.length)
    let height = 0
    for (let i = start; i < end; i++) {
      const block = blocks[i]
      if (['figure','pageFigure','image'].includes(block?.kind)) height += 22
      else if (block?.kind === 'formula') height += 6
      else height += 1 + Math.max(1, Math.ceil((block?.text?.length || 0) / 88)) * 1.8
    }
    batches.push({ start, end, height })
  }
  return batches
}

// Include a margin when the reading line falls near the edge of a batch.
export function revealReadingTarget(shown, index, length) {
  if (index < 0 || index >= length) return shown
  const first = Math.floor(Math.max(0, index - 8) / BATCH_SIZE)
  const last = Math.floor(Math.min(length - 1, index + 8) / BATCH_SIZE)
  let next = shown
  for (let i = first; i <= last; i++) {
    if (next.has(i)) continue
    if (next === shown) next = new Set(shown)
    next.add(i)
  }
  return next
}

// The previous heading can be hundreds of blocks above the visible batch.
// Use logical order, including source IDs retained by joined paragraphs.
export function sectionLookup(blocks, chapters) {
  const order = new Map(blocks.map((block, i) => [block.id, i]))
  blocks.forEach((block, i) => {
    for (const id of block.sourceIds ?? []) if (!order.has(id)) order.set(id, i)
  })
  const headings = chapters.filter(entry => order.has(entry.blockId))
    .map(entry => ({ entry, at: order.get(entry.blockId) }))
    .sort((a, b) => a.at - b.at)
  return locator => {
    const at = order.get(locator)
    if (at == null) return null
    let lo = 0, hi = headings.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (headings[mid].at <= at) lo = mid + 1
      else hi = mid
    }
    return headings[lo - 1]?.entry ?? null
  }
}
