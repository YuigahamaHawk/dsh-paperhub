import { validBox } from '../shared/vision-contract.js'
import { captionLabel as labelOf, isBareMediaLabel, isPanelLabel, startsWithMediaLabel as startsWithLabel } from '../shared/caption-label.js'
import { checkFigureGeometry } from './figure-geometry.js'

const isMedia = region => ['figure', 'table'].includes(region.kind) && region.renderAs !== 'text'
const overlap = (a0, a1, b0, b1) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0))
const intersection = (a, b) => overlap(a[0], a[2], b[0], b[2]) * overlap(a[1], a[3], b[1], b[3])
const area = b => (b[2] - b[0]) * (b[3] - b[1])
const isFigure = region => region.kind === 'figure' && isMedia(region) && validBox(region.bbox)
const envelope = boxes => boxes.length ? [
  Math.min(...boxes.map(b => b[0])), Math.min(...boxes.map(b => b[1])),
  Math.max(...boxes.map(b => b[2])), Math.max(...boxes.map(b => b[3])),
] : null

function blockBox(block) {
  const rect = block.sourceRect ?? block.rect
  return rect && validBox([rect.x, rect.y, rect.x + rect.w, rect.y + rect.h])
}

const isNumberedReference = text => startsWithLabel(text) && !labelOf(text)
const groupText = (group, byId) => group.ids.map(id => byId.get(id)?.text ?? '').join(' ').trim()
const groupBox = (group, byId) => envelope(group.ids.map(id => byId.get(id)).filter(Boolean).map(blockBox).filter(Boolean))

function tableHeaderRows(region, byId) {
  const cells = (region.candidateIds ?? []).map(id => byId.get(id)).filter(Boolean)
    .map(block => ({ text:String(block.text ?? '').normalize('NFKC').trim(), box:blockBox(block) }))
    .filter(cell => cell.text && cell.box)
    .sort((a,b) => a.box[1] - b.box[1] || a.box[0] - b.box[0])
  const rows = []
  for (const cell of cells) {
    const last = rows.at(-1)?.[0]?.box
    if (!last || cell.box[1] - last[1] > .45 * (last[3] - last[1])) {
      if (rows.length === 2) break
      rows.push([])
    }
    rows.at(-1).push(cell)
  }
  return rows.map(row => row.sort((a,b) => a.box[0] - b.box[0]))
}

// A detector can split a numbered table at an internal full-width group
// heading. Require a matching group heading inside the first part AND the
// same individually positioned column headers before absorbing the second.
function reuniteTableSections(answer, source, byId) {
  const tables = answer.regions.filter(r => r.kind === 'table' && r.renderAs !== 'text' && validBox(r.bbox))
  if (tables.length < 2) return answer
  const labels = new Map((answer.textBlocks ?? []).filter(g => g.kind === 'caption').flatMap(g => g.ids.map(id => [id,g])))
  const stem = text => /^(.*\p{L}.*?)[\s#._(-]+(?:\d+|[A-Z])\)?$/u.exec(text)?.[1]?.toLowerCase()
  const changes = new Map(), absorbed = new Set()
  for (const part of tables.sort((a,b) => a.bbox[1] - b.bbox[1])) {
    const group = labels.get(part.captionId)
    if (!group || group.ids.length !== 1 || part.number) continue
    const name = groupText(group,byId), key = stem(name), label = groupBox(group,byId)
    if (!key || !label || startsWithLabel(name)) continue
    const [columns] = tableHeaderRows(part,byId)
    if (!columns || columns.length < 3 || columns.filter(cell => /\p{L}/u.test(cell.text)).length < 2) continue
    const candidates = tables.filter(other => {
      const head = changes.get(other) ?? other
      const caption = labels.get(head.captionId)
      if (other === part || !caption || labelOf(groupText(caption,byId))?.kind !== 'table') return false
      const a = head.bbox, b = part.bbox, height = label[3] - label[1]
      if (Math.abs(a[0]-b[0]) > .018 || Math.abs(a[2]-b[2]) > .018 ||
          b[1] < a[3] - .003 || b[1] - a[3] > height * 2.5 + .005 ||
          label[1] < a[3] - .006 || label[3] > b[1] + .006) return false
      const [names, headers] = tableHeaderRows(head,byId), first = names?.[0]
      if (names?.length !== 1 || stem(first.text) !== key || first.text === name ||
          Math.abs((first.box[0]+first.box[2]-label[0]-label[2])/2) > .025 ||
          headers?.length !== columns.length || !headers.every((cell,i) =>
            cell.text === columns[i].text && Math.abs(cell.box[0]-columns[i].box[0]) <= .015)) return false
      const allowed = new Set([...head.candidateIds,...part.candidateIds,...group.ids])
      return !source.some(block => {
        if (allowed.has(block.id) || !block.text?.trim()) return false
        const box = blockBox(block)
        return box && (box[1]+box[3])/2 > a[3] && (box[1]+box[3])/2 < b[1] && overlap(a[0],a[2],box[0],box[2]) > 0
      }) && !answer.regions.some(r => r !== other && r !== part && validBox(r.bbox) &&
        (r.bbox[1]+r.bbox[3])/2 > a[3] && (r.bbox[1]+r.bbox[3])/2 < b[1] && overlap(a[0],a[2],r.bbox[0],r.bbox[2]) > 0)
    })
    if (candidates.length !== 1) continue
    const owner = candidates[0], head = changes.get(owner) ?? owner
    changes.set(owner,{...head,bbox:envelope([head.bbox,label,part.bbox]),candidateIds:[...new Set([...head.candidateIds,...group.ids,...part.candidateIds])]})
    changes.set(part,null)
    absorbed.add(part.captionId)
  }
  if (!changes.size) return answer
  return {...answer,regions:answer.regions.flatMap(r => changes.has(r) ? changes.get(r) ?? [] : r),
    textBlocks:answer.textBlocks.filter(g => !g.ids.every(id => absorbed.has(id))),
    captionFixes:answer.captionFixes?.filter(fix => !absorbed.has(fix.id))}
}

// A PDF can put "Figure 1:", "(a)" and the description in separate text runs.
// Keep the panel marker only when it continues a numbered caption on this line.
function continuesCaptionLine(previous, box) {
  if (!previous || !box) return false
  const height = Math.min(previous[3] - previous[1], box[3] - box[1])
  const gap = box[0] - previous[2]
  return gap >= -.002 && gap <= Math.min(.015, height) &&
    overlap(previous[1], previous[3], box[1], box[3]) >= .7 * height
}

function splitCaptionGroups(groups, blocks) {
  return groups.flatMap(group => {
    if (group.kind !== 'caption') return [group]
    const parts = []
    let ids = [], previous
    for (const id of group.ids) {
      const block = blocks.get(id)
      const box = block && blockBox(block)
      const separatePanel = isPanelLabel(block?.text) &&
        !(continuesCaptionLine(previous, box) && labelOf(blocks.get(ids[0])?.text))
      if (ids.length && (labelOf(block?.text) || separatePanel ||
          previous && box && box[1] - previous[3] > .023)) {
        parts.push({ ...group, ids })
        ids = []
      }
      ids.push(id)
      previous = box
    }
    if (ids.length) parts.push({ ...group, ids })
    return parts
  })
}

function readCaptions(source, answer) {
  const blocks = new Map(source.map(block => [block.id, block]))
  const fixes = new Map((answer.captionFixes ?? []).map(({ id, kind }) => [id, kind]))
  const claims = new Set(answer.regions.map(region => region.captionId).filter(Boolean))
  const captions = []
  const assigned = new Set()
  const add = (ids, group, explicit) => {
    const members = ids.filter(id => !assigned.has(id) && fixes.get(id) !== 'paragraph').map(id => blocks.get(id)).filter(Boolean)
    if (!members.length) return
    const text = members.map(block => String(block.text ?? '').trim()).join(' ').trim()
    if (!text || group?.captionKind !== 'table' && isPanelLabel(text)) return
    if (members.length === 1 && members[0].sourceOrigin === 'pdf-caption-label' && isBareMediaLabel(text)) return
    const label = labelOf(text)
    // A declared caption can be unnumbered. Short in-plot labels, panel letters
    // and body references cannot establish an unnumbered caption.
    const unnumbered = explicit && (['figure', 'table'].includes(group?.captionKind) || ids.some(id => claims.has(id))) &&
      !startsWithLabel(text) && (text.match(/\p{L}/gu)?.length ?? 0) >= 12
    if (!label && !unnumbered) return
    const memberIds = members.map(block => block.id)
    for (const id of memberIds) assigned.add(id)
    captions.push({
      ids: memberIds, group, label, kind: label?.kind ?? group?.captionKind, explicit,
      bbox: envelope(members.map(blockBox).filter(Boolean)),
    })
  }
  // A printed label and its title can be supplied as a heading and a separate
  // prose line. Only recover adjacent source lines visibly attached to one asset.
  const textGroups = answer.textBlocks ?? []
  for (let i = 0; i + 1 < textGroups.length; i++) {
    const group = textGroups[i], next = textGroups[i + 1]
    if (group.ids.length !== 1 || !['heading', 'paragraph', 'caption'].includes(group.kind) ||
        !['paragraph', 'caption'].includes(next.kind) || next.ids.some(id => assigned.has(id))) continue
    const text = groupText(group, blocks), kind = labelOf(text)?.kind
    const description = groupText(next, blocks)
    if (!kind || !isBareMediaLabel(text) || startsWithLabel(description) ||
        !/\p{L}/u.test(description) || isPanelLabel(description)) continue
    const head = groupBox(group, blocks), title = groupBox(next, blocks)
    if (!head || !title || title[1] < head[3] - .004 || title[1] - head[3] > .012 ||
        Math.abs(head[0] - title[0]) > .02 || title[3] - head[1] > .085) continue
    const combined = envelope([head, title])
    const assets = answer.regions.filter(r => isMedia(r) && r.kind === kind && validBox(r.bbox) &&
      (Math.abs(combined[3] - r.bbox[1]) <= .025 || Math.abs(r.bbox[3] - combined[1]) <= .025) &&
      intersection(r.bbox, title) <= .1 * area(title) &&
      overlap(r.bbox[0], r.bbox[2], title[0], title[2]) >= .65 * (title[2] - title[0]))
    if (assets.length === 1) add([...group.ids, ...next.ids], null, true)
  }
  for (const group of textGroups) if (group.kind === 'caption') add(group.ids, group, true)
  for (const block of source) {
    const label = labelOf(String(block.text ?? ''))
    const explicit = fixes.get(block.id) === 'caption' || block.kind === 'caption' && (label?.separated || claims.has(block.id))
    if (explicit || label && (label.separated || block.kind === 'caption' || claims.has(block.id))) {
      add([block.id], null, explicit)
    }
  }
  const groups = answer.textBlocks ?? []
  for (const caption of captions.filter(value => value.label && value.group && value.bbox)) {
    // Recover consecutive caption lines split into separate engine groups.
    // A new numbered label or a second explicit asset claim starts a new object.
    let index = groups.indexOf(caption.group) + 1
    for (; index < groups.length && groups[index].kind === 'caption'; index++) {
      const group = groups[index], members = group.ids.map(id => blocks.get(id)).filter(Boolean)
      const text = members.map(block => String(block.text ?? '')).join(' ').trim()
      if (!text || startsWithLabel(text) || isPanelLabel(text) || group.ids.some(id => assigned.has(id) || claims.has(id))) break
      const box = envelope(members.map(blockBox).filter(Boolean))
      const aligned = box && (Math.abs(box[0] - caption.bbox[0]) <= .025 ||
        Math.abs(box[0] + box[2] - caption.bbox[0] - caption.bbox[2]) <= .05)
      if (!aligned || box[1] < caption.bbox[3] - .004 ||
          box[1] - caption.bbox[3] > .016 || (text.match(/\p{L}/gu)?.length ?? 0) < 8) break
      caption.ids.push(...group.ids)
      caption.bbox = envelope([caption.bbox, box])
      for (const id of group.ids) assigned.add(id)
    }
  }
  return captions
}

function matchCaptions(regions, captions, answer, source) {
  const media = regions.filter(isMedia)
  const proseIds = new Set([...(answer.textBlocks ?? []).filter(g => ['paragraph', 'heading', 'quote', 'list', 'footnote'].includes(g.kind)).flatMap(g => g.ids),
    ...(answer.paragraphs ?? []).flat()])
  const obstacles = [
    ...source.filter(b => proseIds.has(b.id)).map(b => ({ id: b.id, box: blockBox(b) })).filter(b => b.box),
    ...regions.filter(r => r.renderAs !== 'text' && validBox(r.bbox)).map(r => ({ region: r, box: r.bbox })),
    ...captions.filter(c => c.bbox).map(c => ({ caption: c, box: c.bbox })),
  ]
  const compatible = (region, caption) => {
    if (caption.kind && caption.kind !== region.kind) return null
    const claimed = caption.ids.includes(region.captionId)
    const exact = Boolean(region.number && caption.label?.number.toUpperCase() === String(region.number).toUpperCase())
    const box = validBox(region.bbox), label = caption.bbox
    if (!box || !label) return claimed ? { caption, claimed, exact } : null
    if (!caption.label && !claimed) return null
    const width = Math.min(box[2] - box[0], label[2] - label[0])
    const height = Math.min(box[3] - box[1], label[3] - label[1])
    const xGap = Math.max(box[0], label[0]) - Math.min(box[2], label[2])
    const yGap = Math.max(box[1], label[1]) - Math.min(box[3], label[3])
    const supported = caption.label && (claimed || exact)
    const side = supported && xGap >= -.003 && xGap <= .14 && -yGap >= .6 * height
    const shortLeft = caption.label && label[0] < box[0] && label[2] - label[0] < .30 && -xGap >= .025 && yGap <= .04
    if (!side && (yGap < -.022 || yGap > (supported ? .20 : .085) || -xGap < .45 * width && !shortLeft)) return null
    const corridor = side
      ? [Math.min(box[2], label[2]), Math.max(box[1], label[1]), Math.max(box[0], label[0]), Math.min(box[3], label[3])]
      : [Math.max(box[0], label[0]), Math.min(box[3], label[3]), Math.min(box[2], label[2]), Math.max(box[1], label[1])]
    if (validBox(corridor) && obstacles.some(o => {
      if (o.region === region || o.caption === caption || caption.ids.includes(o.id)) return false
      if (!o.caption?.label && !side && yGap <= .085) return false
      // A different asset, paragraph or numbered caption between this pair
      // makes a distant or sideways association unsafe, even when the ID agrees.
      return intersection(corridor, o.box) >= .2 * Math.min(area(corridor), area(o.box))
    })) return null
    const normal = !side && (region.kind === 'figure' ? label[1] >= box[3] - .012 : label[3] <= box[1] + .012)
    return { caption, claimed, exact, normal }
  }
  const edges = new Map(media.map(r => [r, captions.map(c => compatible(r, c)).filter(Boolean)]))
  const owners = new Map(), used = new Map()
  const assign = (r, c) => {
    owners.set(r, c)
    if (!used.has(c)) used.set(c, [])
    used.get(c).push(r)
  }
  const samePanelGroup = (a, b, c) => {
    if (!isFigure(a) || !isFigure(b) || !c.bbox || !neighboringPanels(a.bbox, b.bbox)) return false
    return a.bbox[3] <= c.bbox[1] + .012 && b.bbox[3] <= c.bbox[1] + .012 ||
      a.bbox[1] >= c.bbox[3] - .012 && b.bbox[1] >= c.bbox[3] - .012
  }
  const free = (r, c) => !used.has(c) || used.get(c).some(peer => samePanelGroup(r, peer, c))
  // Singleton edges anchor the page before a second object can claim their
  // caption solely because it lies on the usual side. Keep shared panels for
  // mergePanels(), which also checks intervening prose and other assets.
  const singles = [...edges].filter(([, choices]) => choices.length === 1)
  for (const [r, [edge]] of singles) {
    // A caption separating two vertically stacked grids cannot describe rows
    // on both sides. Leave a weak reversed proposal for panel reconstruction.
    const anchoredElsewhere = !edge.claimed && !edge.exact && !edge.normal && singles.some(([peer, [other]]) =>
      other.caption === edge.caption && (other.claimed || other.exact || other.normal) &&
      !samePanelGroup(r, peer, edge.caption))
    if (!anchoredElsewhere) assign(r, edge.caption)
  }
  let changed
  do {
    changed = false
    const singles = []
    for (const [r, choices] of edges) {
      if (owners.has(r)) continue
      const available = choices.filter(({ caption }) => free(r, caption))
      if (available.length === 1) singles.push([r, available[0].caption])
    }
    for (const [r, c] of singles) { assign(r, c); changed = true }
  } while (changed)
  const preferredEdges = []
  for (const [r, choices] of edges) {
    if (owners.has(r)) continue
    const available = choices.filter(({ caption }) => free(r, caption))
    const exact = available.filter(e => e.exact)
    if (exact.length > 1) continue
    const claimed = available.filter(e => e.claimed)
    const usual = available.filter(e => e.normal)
    const preferred = exact.length ? exact : claimed.length ? claimed : usual
    if (preferred.length === 1) preferredEdges.push([r, preferred[0].caption])
  }
  for (const [r, c] of preferredEdges) {
    if (!preferredEdges.some(([other, preferred]) =>
      other !== r && preferred === c && !samePanelGroup(r, other, c))) assign(r, c)
  }
  return owners
}

function mergePanels(panels, caption, captions, answer, source) {
  if (panels.length === 1) return panels[0]
  const boxes = panels.map(panel => validBox(panel.bbox))
  if (panels[0].kind !== 'figure' || boxes.some(box => !box)) return null
  const connected = new Set([boxes[0]])
  for (const box of connected) for (const peer of boxes) if (neighboringPanels(box, peer)) connected.add(peer)
  if (connected.size !== boxes.length) return null
  const bbox = envelope(boxes)
  const owned = new Set(panels.flatMap(panel => panel.candidateIds ?? []))
  const captionIds = new Set(captions.flatMap(label => label.ids))
  const blocked = answer.regions.some(region => !panels.includes(region) && region.renderAs !== 'text' &&
    validBox(region.bbox) && intersection(bbox, region.bbox) > .2 * area(region.bbox))
  if (blocked || (caption.bbox && intersection(bbox, caption.bbox) > .2 * area(caption.bbox))) return null
  if (captions.some(other => other !== caption && other.bbox && intersection(bbox, other.bbox) > .2 * area(other.bbox))) return null
  const groups = [...(answer.textBlocks ?? []), ...(answer.paragraphs ?? []).map(ids => ({ ids, kind: 'paragraph' }))]
  const prose = new Set(groups.filter(group => ['paragraph', 'heading', 'list', 'quote', 'footnote'].includes(group.kind)).flatMap(group => group.ids))
  for (const block of source) {
    if (owned.has(block.id) || captionIds.has(block.id) || !prose.has(block.id)) continue
    const box = blockBox(block)
    if (box && intersection(bbox, box) > .2 * area(box) && (block.text?.length ?? 0) > 16) return null
  }
  return { ...panels[0], bbox, clipBox: undefined, cropYBounds: undefined, candidateIds: [...owned] }
}

function neighboringPanels(a, b) {
  const width = Math.min(a[2] - a[0], b[2] - b[0])
  const height = Math.min(a[3] - a[1], b[3] - b[1])
  const horizontalGap = Math.max(a[0], b[0]) - Math.min(a[2], b[2])
  const verticalGap = Math.max(a[1], b[1]) - Math.min(a[3], b[3])
  return horizontalGap >= -.014 && horizontalGap <= .15 && overlap(a[1], a[3], b[1], b[3]) >= .7 * height ||
    verticalGap >= -.012 && verticalGap <= .045 && overlap(a[0], a[2], b[0], b[2]) >= .7 * width
}

function ownedPlotLabels(answer, panels, caption, labels, byId) {
  const boxes = panels.map(panel => panel.bbox)
  const claimedBy = new Map(answer.regions.filter(region => region.captionId).map(region => [region.captionId, region]))
  return labels.filter(group => {
    const box = groupBox(group, byId), text = groupText(group, byId)
    if (!box || !text || startsWithLabel(text) ||
        caption.bbox && intersection(box, caption.bbox) > .15 * area(box)) return false
    const panel = isPanelLabel(text)
    const claimant = group.ids.map(id => claimedBy.get(id)).find(Boolean)
    const misplacedLegend = claimant && !isMedia(claimant) && /[+▲▼◆●■↑↓]/u.test(text) &&
      overlap(box[0], box[2], claimant.bbox[0], claimant.bbox[2]) === 0
    return boxes.some(bounds => {
      if (overlap(bounds[0], bounds[2], box[0], box[2]) < .65 * (box[2] - box[0])) return false
      if (panel) return box[1] >= bounds[3] - .012 && box[3] - bounds[3] <= .032
      return misplacedLegend && box[3] <= bounds[1] + .006 && bounds[1] - box[3] <= .022
    })
  })
}

function prepareFigurePanels(answer, captions, source) {
  const figures = answer.regions.filter(isFigure)
  const owners = new Map(figures.map(region => [region, captions.find(c => c.ids.includes(region.captionId))]))
  const proposals = new Map()
  for (const caption of new Set([...owners.values()].filter(value => value?.label && value.bbox))) {
    const seeds = figures.filter(region => owners.get(region) === caption)
    const above = seeds.every(region => region.bbox[3] <= caption.bbox[1] + .012)
    const below = seeds.every(region => region.bbox[1] >= caption.bbox[3] - .012)
    if (!above && !below) continue
    const reached = new Set(seeds)
    for (const region of reached) for (const peer of figures) {
      if (reached.has(peer) || owners.get(peer) || !neighboringPanels(region.bbox, peer.bbox)) continue
      if (above && peer.bbox[3] > caption.bbox[1] + .012 || below && peer.bbox[1] < caption.bbox[3] - .012) continue
      reached.add(peer)
      if (!proposals.has(peer)) proposals.set(peer, [])
      proposals.get(peer).push(caption)
    }
  }
  const replacements = new Map(), reassigned = new Set()
  const byId = new Map(source.map(block => [block.id, block]))
  const captionIds = new Set(captions.filter(caption => ['figure', 'table'].includes(caption.kind)).flatMap(caption => caption.ids))
  const labels = (answer.textBlocks ?? []).filter(group => group.kind === 'caption' && group.ids.every(id => !captionIds.has(id)))
  for (const caption of new Set([...owners.values()].filter(Boolean))) {
    const seeds = figures.filter(region => owners.get(region) === caption)
    const extra = figures.filter(region => proposals.get(region)?.length === 1 && proposals.get(region)[0] === caption)
    const panels = [...seeds, ...extra]
    const region = mergePanels(panels, caption, captions, answer, source)
    if (!region) continue
    const attached = ownedPlotLabels(answer, panels, caption, labels.filter(group => !reassigned.has(group)), byId)
    if (panels.length === 1 && !attached.length) continue
    for (const group of attached) reassigned.add(group)
    replacements.set(panels[0], {
      ...region, captionId: caption.ids[0], afterBlockId: null,
      bbox: envelope([region.bbox, ...attached.map(group => groupBox(group, byId))]),
      candidateIds: [...new Set([...(region.candidateIds ?? []), ...attached.flatMap(group => group.ids)])],
    })
    for (const panel of panels.slice(1)) replacements.set(panel, null)
  }
  const adopted = new Set([...reassigned].flatMap(group => group.ids))
  return {
    ...answer,
    textBlocks: (answer.textBlocks ?? []).filter(group => !reassigned.has(group)),
    captionFixes: (answer.captionFixes ?? []).filter(fix => !adopted.has(fix.id)),
    regions: answer.regions.map(region => replacements.has(region) ? replacements.get(region) : region).filter(Boolean)
      .map(region => adopted.has(region.captionId) ? { ...region, captionId: null, afterBlockId: null } : region),
  }
}

/** Apply the same source-backed figure/table contract after either recognizer. */
export function constrainMediaCaptions(page, answer, ink, linkedTables = new Map()) {
  if (answer.error) return answer
  const source = answer.sourceBlocks ?? page.sourceBlocks ?? page.visionSourceBlocks ?? page.blocks ?? []
  const referenceIds = new Set(source.filter(block => isNumberedReference(String(block.text ?? ''))).map(block => block.id))
  const byId = new Map(source.map(block => [block.id, block]))
  answer = {
    ...answer,
    textBlocks: splitCaptionGroups(answer.textBlocks ?? [], byId).map(group => group.kind === 'caption' && referenceIds.has(group.ids[0])
      ? { ...group, kind: 'paragraph', captionKind: undefined } : group),
    captionFixes: (answer.captionFixes ?? []).map(fix => referenceIds.has(fix.id) ? { ...fix, kind: 'paragraph' } : fix),
  }
  answer = reuniteTableSections(answer, source, byId)
  const captions = readCaptions(source, answer)
  const proposed = matchCaptions(answer.regions, captions, answer, source)
  // Discard unsupported associations while keeping the visual proposals.
  const prepared = { ...answer, regions: answer.regions.map(region => {
    if (!isMedia(region)) return region
    const caption = proposed.get(region)
    return { ...region, captionId: caption?.ids[0] ?? null }
  }) }
  const checked = checkFigureGeometry(page, ink ? prepareFigurePanels(prepared, captions, source) : prepared, ink)
  return pairCheckedMedia(page, checked, linkedTables)
}

// Page pixels have already served their purpose. If a continuation needs an
// adjacent page we can repeat this step from source IDs and verified boxes.
function figureLegendLabels(checked, captions, verified, source) {
  const byId = new Map(source.map(block => [block.id, block]))
  const candidates = new Map(), absorbed = new Map()
  for (const caption of captions) {
    const box = caption.bbox
    if (caption.label || caption.kind !== 'figure' || !box || caption.ids.length !== 1 ||
        caption.group?.ids.length !== 1) continue
    const text = byId.get(caption.ids[0])?.text?.trim() ?? ''
    if (!text || text.length > 60 || /[.!?。！？]$/u.test(text)) continue
    const owners = checked.regions.filter(r => isMedia(r) && validBox(r.bbox) && intersection(box, r.bbox) >= .995 * area(box))
    const region = owners[0]
    if (owners.length !== 1 || !region.clipBox || !isFigure(region) || !verified.get(region)?.label) continue
    if (!candidates.has(region)) candidates.set(region, [])
    candidates.get(region).push(caption)
  }
  for (const [region, labels] of candidates) {
    // A legend needs independent labels sharing a row. A stacked label also
    // needs a shared column edge and a small line gap to that confirmed row.
    const row = labels.filter(({ bbox: a }) => labels.some(({ bbox: b }) => a !== b &&
      overlap(a[1], a[3], b[1], b[3]) >= .6 * Math.min(a[3]-a[1], b[3]-b[1]) &&
      (a[2] < b[0] || b[2] < a[0])))
    const aligned = labels.filter(({ bbox: a }) => row.some(({ bbox: b }) =>
      a === b || Math.abs(a[0] - b[0]) <= .012 &&
      Math.max(a[1]-b[3], b[1]-a[3]) <= .8 * Math.max(a[3]-a[1], b[3]-b[1])))
    if (aligned.length) absorbed.set(region, aligned.flatMap(c => c.ids))
  }
  return absorbed
}

// Re-run pairing from the original geometry when a neighboring page supplies
// a continued-table caption. A provisional reading view is not new evidence.
export function pairCheckedMedia(page, { mediaFallback: _previous, ...checked }, linkedTables) {
  const source = checked.sourceBlocks ?? page.sourceBlocks ?? page.visionSourceBlocks ?? page.blocks ?? []
  const captions = readCaptions(source, checked)
  const verified = matchCaptions(checked.regions, captions, checked, source)
  const matches = new Map(), paired = new Map()
  const unpaired = new Set()
  let failure
  for (const region of checked.regions.filter(isMedia)) {
    const caption = verified.get(region)
    const linked = !caption && region.kind === 'table' && linkedTables.get(JSON.stringify(region.bbox))
    if (linked?.captionId) {
      paired.set(region, { ...region, captionId: linked.captionId, number: linked.number })
      continue
    }
    if (!caption) {
      unpaired.add(region)
      // A table may still be resolved from the adjacent page.
      if (!failure || region.kind === 'table') failure = { error: `Cannot verify a unique caption for ${region.kind}${region.number ? ' ' + region.number : ''}`, original: true, unpairedMedia: region.kind }
      continue
    }
    if (!matches.has(caption)) matches.set(caption, [])
    matches.get(caption).push(region)
  }
  const unmatched = captions.filter(caption => caption.explicit && ['figure', 'table'].includes(caption.kind) && !matches.has(caption))
  const legends = unmatched.length ? figureLegendLabels(checked, unmatched, verified, source) : new Map()
  const legendIds = new Set([...legends.values()].flat())
  const orphans = unmatched.filter(caption => !legendIds.has(caption.ids[0]))
  const missing = orphans[0]
  if (missing) failure ??= { error: `Cannot verify the ${missing.kind} for its caption${missing.label ? ' ' + missing.label.number : ''}`, original: true }

  for (const [caption, panels] of matches) {
    const region = mergePanels(panels, caption, captions, checked, source)
    if (!region) {
      failure ??= { error: 'Several visual regions compete for one caption', original: true }
      for (const panel of panels) unpaired.add(panel)
      continue
    }
    const extra = panels.flatMap(panel => legends.get(panel) ?? [])
    paired.set(panels[0], { ...region, ...(extra.length ? {candidateIds:[...new Set([...(region.candidateIds ?? []), ...extra])]} : {}),
      captionId: caption.ids[0], number: caption.label?.number ?? region.number })
    for (const panel of panels.slice(1)) paired.set(panel, null)
  }
  if (!paired.size && !failure) return { ...checked, mediaContract: true }
  if (failure) {
    // Never guess an association or a crop. A region with reliable bounds can
    // be shown as an excerpt of the source PDF, outside the figure catalog.
    // With no other readable content, showing the entire original is safer.
    const body = new Set([...(checked.textBlocks ?? []).filter(g => !['artifact', 'caption'].includes(g.kind)).flatMap(g => g.ids),
      ...(checked.paragraphs ?? []).flat(), ...(checked.captionFixes ?? []).filter(f => f.kind === 'paragraph').map(f => f.id)])
    for (const caption of orphans) for (const id of caption.ids) body.delete(id)
    const readable = source.some(b => body.has(b.id) && b.text?.trim()) ||
      checked.regions.some(r => !unpaired.has(r) && r.renderAs !== 'text' && validBox(r.bbox))
    if (!readable || [...unpaired].some(r => !validBox(r.bbox) || Number(r.confidence ?? 1) < .65)) return { ...checked, ...failure }
    for (const region of unpaired) {
      const extra = legends.get(region) ?? []
      paired.set(region, { ...region, mediaFallback: true, number: null, captionId: null,
        candidateIds: [...new Set([...(region.candidateIds ?? []), ...extra])] })
    }
  }

  // Keep each caption at its text-group position. Transfer its source IDs from
  // the previous owner, so the same text cannot also occur in prose or a crop.
  const labels = [...matches.keys(), ...orphans]
  const owner = new Map(labels.flatMap(caption => caption.ids.map(id => [id, caption])))
  const groups = [], placed = new Set()
  const place = caption => {
    if (placed.has(caption)) return
    placed.add(caption)
    groups.push({ ids: caption.ids, kind: 'caption', ...(orphans.includes(caption) && { mediaFallback: true }) })
  }
  const positions = new Map(source.map(({ id }, index) => [id, index]))
  const ungrouped = labels.filter(caption => !caption.group).sort((a, b) => positions.get(a.ids[0]) - positions.get(b.ids[0]))
  for (const group of checked.textBlocks ?? []) {
    if (group.ids.every(id => legendIds.has(id))) continue
    const first = positions.get(group.ids[0])
    while (ungrouped.length && positions.get(ungrouped[0].ids[0]) < first) place(ungrouped.shift())
    if (group.ids.every(id => !owner.has(id))) {
      groups.push(group)
      continue
    }
    let remaining = []
    const flush = () => {
      if (remaining.length) groups.push({ ...group, ids: remaining, parserSpans: undefined })
      remaining = []
    }
    for (const id of group.ids) {
      if (owner.has(id)) { flush(); place(owner.get(id)) }
      else remaining.push(id)
    }
    flush()
  }
  for (const caption of labels) place(caption)
  const layout = {
    mediaContract: !failure,
    textBlocks: groups,
    paragraphs: (checked.paragraphs ?? []).map(ids => ids.filter(id => !owner.has(id))).filter(ids => ids.length),
    captionFixes: (checked.captionFixes ?? []).filter(({ id }) => !owner.has(id) && !legendIds.has(id)),
    regions: checked.regions.map(region => paired.has(region) ? paired.get(region) : region).filter(Boolean)
      .map(region => ({ ...region, candidateIds: (region.candidateIds ?? []).filter(id => !owner.has(id)) })),
  }
  // Keep the failed page and its untouched region list for the continuation
  // pass. Only the reader may use the provisional representation below.
  return failure ? { ...checked, ...failure, mediaFallback: layout } : { ...checked, ...layout }
}
