// Use an embedded title first. Some PDF writers emit a default value even when
// the printed title is present on page one.
export function embeddedPdfTitle(...values) {
  for (const value of values) {
    if (typeof value !== 'string') continue
    const text = value.replace(/\s+/gu, ' ').trim()
    if (text && !/^(?:(?:microsoft (?:word|powerpoint)\s*[-–—]\s*)?(?:untitled(?: document| presentation)?|document\s*\d*|presentation\s*\d*|main)(?:\.\w{2,4})?|未命名(?:文档)?\d*)$/iu.test(text)) return text.slice(0, 400)
  }
  return ''
}

/** Infer only a single prominent, aligned title group near the top of page one.
 * Comparably prominent unrelated groups leave the filename fallback available. */
export function printedPdfTitle(page, bodyFont) {
  if (!page?.width || !page.height || !(bodyFont > 0)) return ''
  const candidates = page.lines.filter(line => {
    const top = 1 - (line.y + line.fontSize) / page.height
    return top >= .018 && top <= .55 && line.fontSize >= bodyFont * 1.27 &&
      line.width >= page.width * .09 && line.width <= page.width && /\p{L}/u.test(line.text)
  }).sort((a, b) => b.y - a.y || a.x - b.x)
  if (!candidates.length) return ''
  let largest = Math.max(...candidates.map(line => line.fontSize))
  let lines = candidates.filter(line => line.fontSize >= largest * .92)
  // Some journals place a single-word masthead above the article title.
  // Retry the next type size only for this physically separate header.
  if (lines.length === 1 && lines[0].y === candidates[0].y && /^\p{L}{1,16}$/u.test(lines[0].text) &&
      1-(lines[0].y+lines[0].fontSize)/page.height < .12) {
    const rest = candidates.filter(line => line.y < lines[0].y-largest)
    if (!rest.length) return ''
    largest = Math.max(...rest.map(line => line.fontSize))
    lines = rest.filter(line => line.fontSize >= largest * .92)
  }
  if (lines.length > 9 || 1 - (lines[0].y + largest)/page.height > .39) return ''
  for (let i = 1; i < lines.length; i++) {
    const a = lines[i-1], b = lines[i]
    const left = Math.abs(a.x - b.x)
    const center = Math.abs((a.x + a.width/2) - (b.x + b.width/2))
    if (a.y - b.y < largest * .65 || a.y - b.y > largest * 1.85 ||
        Math.min(left, center) > page.width * .065) return ''
  }
  const text = lines.reduce((title,line) => title + (title && !/[-‐]$/.test(title) ? ' ' : '') + line.text.trim(), '')
  if (text.length > 310 || text.length < 10 || (text.match(/\p{L}/gu)?.length ?? 0) < 8 ||
      !(text.split(/\s+/u).length >= 3 || /\p{Script=Han}{5}/u.test(text)) ||
      /^(?:abstract|introduction|references|appendix|table of contents|proceedings of|transactions on|journal of)\b/i.test(text) ||
      /(?:@|\b(?:copyright|all rights reserved|vol\.\s*\d))|^\s*(?:fig(?:ure)?\.?|table)\s*\d/iu.test(text)) return ''
  return text
}

// Old libraries do not record whether "main" came from a filename or was
// chosen by the reader. Offer a candidate for explicit adoption; no reparse.
export function savedPdfTitleCandidate(doc, content) {
  if (doc?.format !== 'pdf' || doc.source === 'zotero' || doc.titleEdited || embeddedPdfTitle(doc.title)) return ''
  const meta = embeddedPdfTitle(content?.meta?.title)
  if (meta) return meta
  const page = content?.pages?.find(p => p.n === 1)
  if (!page?.width || !page.height) return ''
  const lines = (page.sourceBlocks ?? page.visionSourceBlocks ?? []).filter(b => b.sourceRect && b.fontSize > 0)
    .map(b => ({text:b.text, fontSize:b.fontSize, x:b.sourceRect.x*page.width, y:b.y, width:b.sourceRect.w*page.width}))
  return printedPdfTitle({width:page.width,height:page.height,lines},page.fontSize)
}
