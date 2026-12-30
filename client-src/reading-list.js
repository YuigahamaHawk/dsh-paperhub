// Display rows refer to offsets in the original block. Do not introduce new
// characters or ids: annotations, translation keys and search all use that text.
const marker = /^(?:\(?(\d{1,3})[.)、．]|[（(]([a-zA-Z\d]{1,3})[）)]|([•●▪◦‣·–-]))(?=\s|[\p{Script=Han}])/u
const markerKey = match => match[1] || match[2] || '*'
export function listRows(block, sources) {
  const text = block.text
  if (!text) return null
  const numbered = marker.test(text)
  const rows = [], indents = []
  let cursor = 0, prior
  for (const id of block.sourceIds ?? [block.id]) {
    const source = sources.get(id)
    const line = source?.text?.trim().replace(/\s+/g,' ')
    if (!line) continue
    const at = text.indexOf(line, cursor)
    if (at < 0) continue
    cursor = at + line.length
    const rect = source.sourceRect ?? source.rect
    const match = marker.exec(line)
    // Some PDFs draw bullets as paths. Only use line spacing inside an
    // already classified list, and never across columns or unrelated boxes.
    const gap = prior && rect && rect.h > 0 && Math.abs(rect.x-prior.x) < .012 &&
      rect.y - prior.y > 1.6 * Math.max(rect.h,prior.h) && rect.y - prior.y < 3.5 * rect.h
    prior = rect
    if (numbered ? !match : at !== 0 && !gap) continue
    const x = rect?.x
    if (Number.isFinite(x)) {
      while (indents.length && x < indents.at(-1) - .012) indents.pop()
      if (!indents.length || x > indents.at(-1) + .012) indents.push(x)
    }
    rows.push({ start:at, key:numbered ? markerKey(match) : null, depth:Math.max(0,Math.min(4,indents.length-1)) })
  }
  if (rows.length >= 2 && rows[0].start === 0) return rows
  // Older parsers may supply a single list block without per-line boxes.
  // Require consecutive numbering; never split prose on arbitrary digits.
  const matches = [...text.matchAll(/(?:^|(?<=\s))(\d{1,3})[.)、．](?=\s|[\p{Script=Han}])/gu)]
  if (matches.length < 2 || matches[0].index !== 0 || matches.some((m,i) => Number(m[1]) !== Number(matches[0][1]) + i)) return null
  return matches.map(m => ({ start:m.index, key:m[1], depth:0 }))
}

export function alignedListRows(rows, text) {
  if (!rows?.length || !text || !rows[0].key) return null
  const matches = []
  for (const token of text.matchAll(/(?:^|(?<=\s))\S+/gu)) {
    const match = marker.exec(text.slice(token.index,token.index+10))
    if (match) matches.push({ start:token.index, key:markerKey(match) })
  }
  if (matches.length !== rows.length || matches[0].start !== 0 || rows.some((r,i) => r.key !== matches[i].key)) return null
  return rows.map((row,i) => ({ ...row, start:matches[i].start }))
}

export function listSegments(rows, segments) {
  if (!rows || !segments) return null
  const result = rows.map(() => [])
  let offset = 0, index = 0
  for (const segment of segments) {
    const text = segment.type === 'math' ? segment.source : segment.text
    let cursor = 0
    while (index+1 < rows.length && offset + text.length > rows[index+1].start) {
      const split = rows[index+1].start - offset
      if (split > cursor) {
        if (segment.type === 'math') return null
        result[index].push({type:'text', text:text.slice(cursor,split)})
      }
      index++
      cursor = split
    }
    result[index].push(cursor ? {type:'text', text:text.slice(cursor)} : segment)
    offset += text.length
  }
  return result.every(row => row.length) ? result : null
}

export function listMarkdown(text, rows) {
  if (!rows) return text
  return rows.map((row,i) => '    '.repeat(row.depth) + text.slice(row.start,rows[i+1]?.start).trim()).join('\n')
}
