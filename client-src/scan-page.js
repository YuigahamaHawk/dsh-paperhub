// With no native text or detected regions, only the original PDF can show the page.
// Running headers, folios and a few scanner specks alone do not indicate a lost body.
export function hasScanBodyInk(ink) {
  if (!ink?.pixels || !ink.width || !ink.height) return null
  const { width, height, pixels } = ink
  let rows = 0
  const minimumRows = Math.max(2, Math.ceil(height * .005))
  const minimumRowInk = Math.max(2, Math.ceil(width * .005))
  const left = Math.floor(width * .03), right = Math.ceil(width * .97)
  for (let y = Math.floor(height * .1); y < Math.ceil(height * .9); y++) {
    let count = 0
    for (let x = left; x < right; x++) {
      if (pixels[y * width + x] && ++count >= minimumRowInk) {
        if (++rows >= minimumRows) return true
        break
      }
    }
  }
  return false
}

// Read-time compatibility for previously completed visual pages. Do not re-run a model
// or reinsert pages whose text was intentionally joined into an adjacent paragraph.
export function restoreEmptyScanPages(content) {
  if (content?.kind !== 'pdf' || !Array.isArray(content.pages) || content.parser?.engine === 'mineru') return content
  let changed = false
  const pages = content.pages.map(page => {
    if (!page || page.blocks?.length || page.flowBaseBlocks?.length || page.sourceBlocks?.length || page.visionSourceBlocks?.length) return page
    if (!page.vision && content.visionLayoutStatus !== 'complete') return page
    changed = true
    return { ...page, sourceBlocks: [], blocks: [{
      id: `p${page.n}originalscan`, kind: 'pageFigure', page: page.n, text: '',
      rect: { x: 0, y: 0, w: 1, h: 1 }, pageWidth: page.width, pageHeight: page.height,
    }] }
  })
  return changed ? { ...content, pages } : content
}
