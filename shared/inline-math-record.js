import { INLINE_MATH_VERSION, hasInlineMathSignal, validateInlineMath } from './inline-math.js'

function ranges(record) {
  const result = []
  let start = 0
  for (const segment of record.segments) {
    const value = segment.type === 'math' ? segment.source : segment.text
    if (segment.type === 'math') result.push({start, end:start + value.length, segment})
    start += value.length
  }
  return result
}

function segmentsAt(source, items) {
  const segments = []
  let at = 0
  for (const {start,end,segment} of items.sort((a,b) => a.start-b.start)) {
    if (at < start) segments.push({type:'text',text:source.slice(at,start)})
    segments.push(segment)
    at = end
  }
  if (at < source.length) segments.push({type:'text',text:source.slice(at)})
  return segments
}

const checked = new WeakMap()

/** Upgrade saved parser and visual records without changing the user's document.
 * A contradicted formula becomes its own source text; independently valid siblings survive. */
export function readInlineRecord(record, source) {
  if (!record || record.source !== source || !Array.isArray(record.segments) || record.segments.length > 301 ||
      ![1,INLINE_MATH_VERSION].includes(record.version ?? 1)) return null
  if (checked.has(record)) return checked.get(record)
  const kept = [], gaps = Array.isArray(record.gaps) ? record.gaps.filter(gap => gap &&
    Number.isInteger(gap.start) && Number.isInteger(gap.end) && gap.start >= 0 && gap.end <= source.length &&
    gap.start < gap.end && (gap.hint === undefined || typeof gap.hint === 'string')) : []
  let at = 0
  for (const segment of record.segments) {
    const value = segment?.type === 'math' ? segment.source : segment?.type === 'text' ? segment.text : null
    if (typeof value !== 'string' || !source.startsWith(value,at)) return null
    const end = at + value.length
    if (segment.type === 'math') {
      try {
        const validated = validateInlineMath({segments:[segment]},value,{sourceAlignedParser:segment.alignment === 'unique-prose-context'})
        kept.push({start:at,end,segment:validated.segments[0]})
      } catch { gaps.push({start:at,end}) }
    }
    at = end
  }
  if (at !== source.length) return null
  const segments = segmentsAt(source,kept)
  // V1 did not save rejected candidates. Revisit visibly mathematical text in
  // legacy MinerU records on an explicit batch; never bill when opening a book.
  const legacyPending = !!record.legacyPending || (record.version ?? 1) === 1 && record.origin?.engine === 'mineru' &&
    segments.some(s => s.type === 'text' && hasInlineMathSignal(s.text))
  const result = {...record,version:INLINE_MATH_VERSION,segments,maths:kept.length,gaps,legacyPending}
  checked.set(record,result)
  checked.set(result,result)
  return result
}

const compactLatex = value => value.replace(/\s/g,'')

export function limitInlineCorrections(record,targets) {
  if(!targets)return record
  const inTarget = item => targets.some(target => target.start <= item.start && item.end <= target.end)
  const kept = ranges(record).filter(inTarget)
  return {...record,segments:segmentsAt(record.source,kept),maths:kept.length,gaps:(record.gaps??[]).filter(inTarget)}
}

export function combineInlineRecords(base, update) {
  if (!base || base.source !== update.source) return update
  const kept = ranges(base), incoming = ranges(update)
  for (const item of incoming) {
    const overlaps = kept.filter(other => item.start < other.end && other.start < item.end)
    if (!overlaps.length) kept.push(item)
    else if (!base.gaps?.length && overlaps.length === 1 && item.start === overlaps[0].start && item.end === overlaps[0].end) {
      overlaps[0].segment = item.segment
    }
  }
  const gaps = [], used = new Set()
  // Reopening a merged record also brings back its original parser seed.
  // Keep the unresolved multiplicity without duplicating the same diagnosis.
  const pending = [...base.gaps ?? []], keys = pending.map(g => JSON.stringify([g.start,g.end,g.hint]))
  for (const gap of update.gaps ?? []) {
    const key = JSON.stringify([gap.start,gap.end,gap.hint]), index = keys.indexOf(key)
    if (index >= 0) keys.splice(index,1)
    else pending.push(gap)
  }
  for (const gap of pending) {
    const hit = kept.find(item => !used.has(item) && (gap.hint === undefined
      ? item.start <= gap.start && item.end >= gap.end
      : item.start >= gap.start && item.end <= gap.end && compactLatex(item.segment.latex) === compactLatex(gap.hint)))
    if (hit) used.add(hit)
    else gaps.push(gap)
  }
  return {...update,segments:segmentsAt(update.source,kept),maths:kept.length,gaps,
    legacyPending:!!update.legacyPending || !!base.legacyPending && !update.reviewedLegacy}
}
