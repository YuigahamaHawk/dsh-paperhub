import { isBareMediaLabel } from '../shared/caption-label.js'
import { unionRects, viewportTextItems } from './pdf-geometry.js'
import { groupTextItems } from './reflow.js'

// Keep legacy IDs stable. Printed labels that were removed as page furniture
// get their own source coordinates and never displace or renumber older runs.
export function includeNativeCaptionLabels(n, source, lines) {
  const additions = []
  for (const line of lines) {
    if (!isBareMediaLabel(line.text)) continue
    const rect = unionRects(line.sourceRects ?? [])
    if (!rect) continue
    const id = `p${n}media-${[rect.x, rect.y, rect.w, rect.h].map(v => Math.round(v * 100000)).join('-')}`
    const key = line.text.replace(/\s+/g, '').toLowerCase()
    const present = [...source, ...additions].some(b => {
      if (b.id === id) return true
      if (!(b.text ?? '').replace(/\s+/g, '').toLowerCase().includes(key)) return false
      const cx = rect.x + rect.w / 2, cy = rect.y + rect.h / 2
      return (b.sourceRects?.length ? b.sourceRects : [b.sourceRect ?? b.rect]).some(r =>
        r && cx >= r.x && cx <= r.x + r.w && cy >= r.y && cy <= r.y + r.h)
    })
    if (!present) additions.push({ id, kind: 'paragraph', text: line.text, page: n, fontSize: line.fontSize,
      x: line.x, y: line.y, sourceOrigin: 'pdf-caption-label', sourceRects: line.sourceRects, sourceRect: rect })
  }
  if (!additions.length) return source
  const result = [...source]
  for (const label of additions) {
    const r = label.sourceRect
    const next = source.filter(b => {
      const box = b.sourceRect ?? b.rect
      return box && Math.abs(box.x - r.x) < .025 && box.y >= r.y && box.y - (r.y + r.h) < .025
    }).sort((a, b) => (a.sourceRect ?? a.rect).y - (b.sourceRect ?? b.rect).y)[0]
    result.splice(next ? result.indexOf(next) : result.length, 0, label)
  }
  return result
}

export async function readNativeCaptionLabels(page, pdfPage) {
  const blocks = page.sourceBlocks ?? page.visionSourceBlocks ?? page.blocks ?? []
  if (page.nativeCaptionLabelsChecked || !blocks.some(b => b.text?.trim())) return blocks
  const layer = await pdfPage.getTextContent()
  const items = viewportTextItems(layer.items ?? [], layer.styles, pdfPage.getViewport({ scale: 1 }))
  return includeNativeCaptionLabels(page.n, blocks, groupTextItems(items))
}

export function parserHasBareCaptionLabel(page) {
  const text = content => typeof content === 'string' ? content :
    Array.isArray(content) ? content.map(span => text(span?.content)).join('') : ''
  return page?.blocks?.some(b => ['text', 'paragraph_title'].includes(b.type)
    ? isBareMediaLabel(text(b.content))
    : Array.isArray(b.content) && b.content.some(s => /_caption$/.test(s.type) && isBareMediaLabel(text(s.content))))
}
