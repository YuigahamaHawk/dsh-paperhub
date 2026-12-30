// Index existing reading blocks only. No PDF rendering or model requests are needed here.
export function buildMediaIndex(blocks = []) {
  const byId = new Map(blocks.map(block => [block.id, block]))
  let section
  return blocks.flatMap((block, index) => {
    if (block.kind === 'heading' && block.text?.trim()) section = block
    if (!['figure', 'table', 'formula', 'image', 'pageFigure'].includes(block.kind)) return []
    // A provisional PDF excerpt can still be enlarged. Never infer a caption
    // from an adjacent label or promote it to a verified catalog entry.
    if (block.mediaFallback) return [{ id: block.id, block, kind: 'page', page: block.page, caption: '' }]
    let caption = byId.get(block.captionId)
    const listing = ['algorithm', 'code', 'listing'].includes(block.structure)
    // PDF callouts use the same raster renderer as figures, but they do
    // not inherit a neighbouring chart's printed caption or index entry.
    const box = block.structure === 'box' && block.kind === 'figure'
    if (!caption && block.kind !== 'formula' && !listing && !box) {
      // Older extraction has no explicit association. Accept only an adjacent caption on the
      // same page/chapter; never search across intervening prose or another figure.
      caption = [blocks[index + 1], blocks[index - 1]].find(candidate =>
        candidate?.kind === 'caption' && candidate.page === block.page && candidate.chapter === block.chapter)
    }
    const text = caption?.text || block.alt || ''
    const kind = listing || box ? block.structure : block.kind === 'formula' ? 'formula' : block.kind==='table'||block.structure==='table'||/^(?:table|表)\s*[\dA-Z]/i.test(text.trim()) ? 'table' : block.kind === 'pageFigure' ? 'page' : 'figure'
    const entry = { id: block.id, block, kind, captionId: caption?.id, caption: text, number: block.number, page: block.page }
    if (!text && ['figure', 'table', 'box'].includes(kind)) {
      // Never promote preview text to a real caption or a translation key.
      const snippet = block.text?.trim().replace(/\s+/gu, ' ')
      if (snippet) entry.snippet = snippet
      else if (section && section.chapter === block.chapter) entry.section = section.text.trim()
    }
    return [entry]
  })
}

// A continued table's printed caption keeps its physical page and source ID.
// Change only reading order, leaving storage, retries and annotation anchors intact.
export function tableReadingOrder(pages) {
  const firstFragments = new Map()
  for (const page of pages) for (const block of page.blocks ?? []) {
    if (block.remoteTableCaption && !firstFragments.has(block.captionId)) firstFragments.set(block.captionId, block)
  }
  if (!firstFragments.size) return pages
  const moves = new Map(), moved = new Set()
  for (const page of pages) for (const caption of page.blocks ?? []) {
    const first = firstFragments.get(caption.id)
    if (caption.kind === 'caption' && first?.page < page.n) {
      moves.set(first, caption)
      moved.add(caption)
    }
  }
  if (!moves.size) return pages
  return pages.map(page => page.blocks?.some(b => moves.has(b) || moved.has(b))
    ? { ...page, blocks: page.blocks.flatMap(b => moved.has(b) ? [] : moves.has(b) ? [moves.get(b), b] : [b]) } : page)
}

export function mediaCatalog(entries) {
  const tables = new Map()
  for (const entry of entries) if (entry.block.remoteTableCaption && entry.captionId) tables.set(entry.captionId, [])
  const catalog = []
  for (const entry of entries) {
    if (entry.kind !== 'figure' && entry.kind !== 'table') continue
    const parts = entry.kind === 'table' && tables.get(entry.captionId)
    if (!parts) catalog.push(entry)
    else {
      if (!parts.length) catalog.push({ ...entry, parts })
      parts.push(entry)
    }
  }
  return catalog
}
