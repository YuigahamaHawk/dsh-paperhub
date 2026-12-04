import { captionLabel } from '../shared/caption-label.js'
import { pairCheckedMedia } from './layout-captions.js'

const nextMarker = /^(?:continued(?:\s+on (?:the )?next page)?|cont[’']?d|续下页)$/iu
const previousMarker = /^(?:continued from (?:the )?previous page|接上页|续表)$/iu
const rectOf = block => block.sourceRect ?? block.rect
const bounds = rect => rect && [rect.x, rect.y, rect.x + rect.w, rect.y + rect.h]
const norm = text => String(text ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()

function tableEvidence(page, answer) {
  const source = answer?.sourceBlocks ?? page.sourceBlocks ?? page.visionSourceBlocks ?? page.blocks ?? []
  const regions = answer ? answer.regions ?? [] : (page.blocks ?? []).filter(b => b.structure === 'table' && b.visionGenerated)
    .map(b => ({ kind: 'table', bbox: bounds(b.visionRect ?? b.rect), candidateIds: b.sourceIds,
      captionId: b.captionId, number: b.number, continuesPreviousTable: b.continuesPreviousTable }))
  const roles = new Map()
  for (const g of answer?.textBlocks ?? page.blocks ?? []) {
    for (const id of g.ids ?? [g.id, ...(g.sourceIds ?? [])]) roles.set(id, g.kind)
  }
  return regions.filter(r => r.kind === 'table' && r.bbox).map(region => {
    const box = region.bbox, ids = new Set(region.candidateIds), caption = source.find(b => b.id === region.captionId)
    const label = captionLabel(caption?.text)
    const headerLines = [], outside = []
    let toNext = false, fromPrevious = false
    for (const block of source) {
      const rect = rectOf(block), text = norm(block.text)
      const role = roles.get(block.id) ?? block.kind
      if (!rect || !text || role === 'artifact') continue
      const cx = rect.x + rect.w / 2, cy = rect.y + rect.h / 2
      if (cx < box[0] - .01 || cx > box[2] + .01) continue
      const marker = text.replace(/^[（(]\s*|\s*[)）.。]+$/gu, '')
      if (nextMarker.test(marker) && cy >= box[3] - .07 && cy <= box[3] + .055) toNext = true
      if (previousMarker.test(marker) && cy >= box[1] - .055 && cy <= box[1] + .04) fromPrevious = true
      if (role === 'caption' || nextMarker.test(marker) || previousMarker.test(marker)) continue
      if (ids.has(block.id) && cy >= box[1] - .012 && cy <= box[1] + .075) headerLines.push({ text, x: rect.x, cy, height: rect.h })
      if (!ids.has(block.id) && block.id !== region.captionId &&
        (role === 'heading' || /\p{L}{2,}/u.test(text))) outside.push(cy)
    }
    headerLines.sort((a, b) => a.cy - b.cy)
    const first = headerLines[0]
    const header = headerLines.filter(row => row.cy - first.cy <= Math.max(.004, first.height * .55)).sort((a, b) => a.x - b.x)
    return { page: page.n, region, box, header, toNext, fromPrevious,
      before: outside.some(y => y > .035 && y < box[1] - .01),
      after: outside.some(y => y > box[3] + .01 && y < .965),
      anchor: label?.kind === 'table' && (!answer || answer.mediaContract === true) ? { captionId: caption.id, number: label.number } : null }
  })
}

function continues(left, right) {
  if (!(left.toNext || right.fromPrevious || right.region.continuesPreviousTable) || left.after || right.before) return false
  if (left.box[3] < .65 || right.box[1] > .32 || Math.abs(left.box[0] - right.box[0]) > .04 || Math.abs(left.box[2] - right.box[2]) > .04) return false
  const header = left.header
  return header.length >= 2 && header.length === right.header.length && header.some(cell => /\p{L}/u.test(cell.text)) &&
    header.every((cell, i) => cell.text === right.header[i].text && Math.abs(cell.x - right.header[i].x) <= .035)
}

// Only a caption verified on its own page can establish the identity of a chain.
// Keep every crop in its original coordinate system. A repeated header alone is
// common across unrelated tables and cannot establish a continuation.
export function recoverContinuedTables(pages, checks, unavailable = new Set()) {
  const recoverable = [...checks.values()].filter(({ checked }) => checked.unpairedMedia === 'table')
  if (!recoverable.length) return []
  const pending = new Set(recoverable.map(item => item.checked.n))
  const needed = new Set([...pending].flatMap(n => [n - 1, n, n + 1]))
  // A single-page retry may be separated from the printed caption by several
  // previously verified fragments. Include their source evidence.
  const linkedCaptions = new Set()
  for (const page of pages) if (needed.has(page.n)) for (const block of page.blocks ?? []) {
    if (block.remoteTableCaption) linkedCaptions.add(block.captionId)
  }
  if (linkedCaptions.size) for (const page of pages) {
    if (page.blocks?.some(b => b.structure === 'table' && linkedCaptions.has(b.captionId))) needed.add(page.n)
  }
  const byPage = new Map()
  for (const page of pages) {
    if (!needed.has(page.n)) continue
    const answer = checks.get(page.n)?.checked
    if (answer ? answer.error && !pending.has(page.n) : unavailable.has(page.n) || page.layoutFailed || !page.vision?.mediaContract) continue
    byPage.set(page.n, tableEvidence(page, answer))
  }
  const next = new Map(), previous = new Map()
  for (const [n, tables] of byPage) {
    const peers = byPage.get(n + 1) ?? []
    for (const left of tables) {
      const matches = peers.filter(right => continues(left, right))
      if (matches.length !== 1 || tables.filter(t => continues(t, matches[0])).length !== 1) continue
      previous.set(matches[0], left)
      next.set(left, matches[0])
    }
  }
  const proposals = new Map()
  const dependencies = new Map()
  for (const tables of byPage.values()) for (const first of tables) {
    if (previous.has(first) || !next.has(first)) continue
    const chain = []
    for (let table = first; table; table = next.get(table)) chain.push(table)
    const anchors = chain.filter(table => table.anchor)
    if (anchors.length !== 1) continue
    for (const table of chain.filter(table => pending.has(table.page))) {
      const { captionId, number } = anchors[0].anchor
      if (table.region.number && norm(table.region.number) !== norm(number)) continue
      if (!proposals.has(table.page)) proposals.set(table.page, new Map())
      proposals.get(table.page).set(JSON.stringify(table.box), { captionId, number })
      if (!dependencies.has(table.page)) dependencies.set(table.page, new Set())
      for (const peer of chain) if (pending.has(peer.page)) dependencies.get(table.page).add(peer.page)
    }
  }
  const recovered = new Map()
  for (const item of recoverable) {
    const n = item.checked.n, links = proposals.get(n)
    if (!links) continue
    const { error, original, unpairedMedia, ...geometry } = item.checked
    const checked = pairCheckedMedia(item.source, geometry, links)
    if (!checked.error) recovered.set(n, checked)
  }
  // A failed middle page breaks the chain, including chains sharing that page.
  let changed
  do {
    changed = false
    for (const n of recovered.keys()) if ([...dependencies.get(n)].some(peer => !recovered.has(peer))) {
      recovered.delete(n)
      changed = true
    }
  } while (changed)
  return [...recovered.values()]
}

// A retry may replace an accepted neighbor. The remote reference then needs a
// continuous sequence of readable table fragments back to its printed caption.
export function brokenTableLinks(pages, failures) {
  const blocked = new Set(failures.filter(e => e.page != null).map(e => Number(e.page)))
  const linked = new Set(pages.flatMap(page => (page.blocks ?? []).filter(b => b.remoteTableCaption).map(b => b.captionId)))
  if (!linked.size) return []
  const groups = new Map(), broken = new Set()
  for (const page of pages) {
    if (blocked.has(page.n) || page.layoutFailed) continue
    if (!page.blocks?.some(b => b.structure === 'table' && linked.has(b.captionId))) continue
    for (const table of tableEvidence(page)) {
      const id = table.region.captionId
      if (!linked.has(id)) continue
      if (!groups.has(id)) groups.set(id, [])
      groups.get(id).push(table)
    }
  }
  for (const parts of groups.values()) {
    const anchors = parts.filter(p => p.anchor)
    const owner = anchors.length === 1 ? parts.indexOf(anchors[0]) : -1
    let first = owner, last = owner
    const adjacent = (left, right) => right.page === left.page + 1 && continues(left, right)
    if (owner >= 0) {
      while (first > 0 && adjacent(parts[first - 1], parts[first])) first--
      while (last + 1 < parts.length && adjacent(parts[last], parts[last + 1])) last++
    }
    parts.forEach((p, i) => { if (!p.anchor && (owner < 0 || i < first || i > last)) broken.add(p.page) })
  }
  return [...broken].map(page => ({ page, stage:'validation', original:true, brokenTableLink:true,
    message:'The continued table could not be linked to a verified caption after reprocessing its neighboring pages.' }))
}
