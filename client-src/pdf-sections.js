// Initial (non-AI) reading view only. A consecutive series of printed chapter
// numbers and common typography can recover a missing outline in two-column PDFs.
const roman = ['I','II','III','IV','V','VI','VII','VIII','IX','X','XI','XII','XIII','XIV','XV','XVI','XVII','XVIII','XIX','XX']
const mainHeading = /^([IVX]+)\.\s+([\p{Lu}][\p{Lu}\p{N}\p{M}\p{Pd} &/,:()’'‐]{3,110})$/u
const subHeading = /^([A-Z])\.\s+(\p{Lu}[^.!?;]{1,95})$/u
const appendixOrEnd = /^(?:REFERENCES|BIBLIOGRAPHY|ACKNOWLEDG(?:E)?MENTS?|APPENDIX(?:\s+[A-Z])?)$/u
const normalize = text => String(text ?? '').replace(/\s+/gu, ' ').trim()
const similar = (a,b) => a > 0 && b > 0 && Math.abs(a-b) <= Math.max(a,b) * .13

function printedStarts(page) {
  // Long body lines in the same column establish its center even when page
  // margins differ, or a single-column page alternates with double columns.
  const source = page.sourceBlocks ?? page.visionSourceBlocks ?? []
  const byId = new Map(source.map(line => [line.id,line]))
  const longLines = source.filter(line => line.sourceRect?.w >= .24 && line.text?.length >= 38)
  return (page.blocks ?? []).map(block => {
    const line = byId.get(block.id)
    if (!line?.sourceRect || !['paragraph','heading','list'].includes(block.kind)) return {block}
    const text = normalize(line.text), prose = normalize(block.text)
    if (prose !== text && !prose.startsWith(text+' ')) return {block}
    const entry = {block,line,text}
    const main = mainHeading.exec(text)
    if (!main && !appendixOrEnd.test(text)) return entry
    const r = line.sourceRect, center = r.x + r.w/2
    const peers = longLines.filter(other => {
      const box = other.sourceRect
      return other.id !== line.id && center > box.x && center < box.x+box.w &&
        Math.abs(center-box.x-box.w/2) < .045
    })
    if (peers.length >= 3) {
      if (main) entry.rank = roman.indexOf(main[1]) + 1
      else entry.endHeading = true
    }
    return entry
  })
}

export function printedSectionOutline(pages, fallback) {
  const rows = pages.flatMap(page => printedStarts(page))
  const mains = rows.filter(row => row.rank)
  if (mains.length < 3 || mains.some((row,i) => row.rank !== i+1 || !similar(row.line.fontSize, mains[0].line.fontSize))) return fallback
  const byBlock = new Map(fallback.map(entry => [entry.blockId, entry]))
  const found = new Map()
  const add = (row,level) => found.set(row.block.id, {id:'print-'+row.block.id, title:row.text, page:row.block.page, blockId:row.block.id, level})
  let chapter, letters = []
  const closeSection = () => {
    if (letters.length >= 2) for (const row of letters) add(row,2)
    letters = []
  }
  for (const row of rows) {
    if (row.rank || row.endHeading && chapter && similar(row.line.fontSize,chapter.line.fontSize)) {
      closeSection()
      add(row,1)
      chapter = row.rank ? row : null
    } else if (chapter && row.text) {
      const letter = subHeading.exec(row.text)?.[1]
      if (letter && letter.charCodeAt(0)-65 === letters.length &&
          (!letters.length || similar(row.line.fontSize,letters[0].line.fontSize))) letters.push(row)
    }
  }
  closeSection()
  return rows.flatMap(({block,line,text}) => {
    if (found.has(block.id)) return [found.get(block.id)]
    const old = byBlock.get(block.id)
    if (!old) return []
    // Repeated cell labels with different numerical values are not chapter
    // names. Run-in labels fused with an explanatory sentence are not reliable
    // standalone headings either.
    if (line && text !== normalize(old.title)) {
      const tail = normalize(old.title).slice(text.length).trim()
      const shape = s => s.replace(/[\d.,]+/gu,'#').replace(/\s+/gu,' ').toLowerCase()
      if (/\d/u.test(text) && shape(text) === shape(tail) ||
          /^\d+\)\s+.+:\s+\p{Lu}/u.test(old.title)) return []
    }
    return [old]
  })
}
