import { isModelPaused, modelFailureCode, modelFailureMessage } from '../shared/model-failures.js'
import { isCaptionIssue, splitLayoutIssues } from './layout-retry.js'

const visionIssues = {
  empty: ['reader.layout.visionEmpty', 'The visual model returned an empty response.'],
  'non-json': ['reader.layout.visionNonJson', 'The visual model did not return structured layout data.'],
  incomplete: ['reader.layout.visionIncomplete', 'The layout data ended before the page was complete.'],
  syntax: ['reader.layout.visionSyntax', 'The layout data contains a formatting error that could not be repaired.'],
  envelope: ['reader.layout.visionEnvelope', 'The response could not be matched to a single PDF page.'],
  'wrong-page': ['reader.layout.visionWrongPage', 'The returned page number does not match the requested page.'],
  'missing-regions': ['reader.layout.visionMissingRegions', 'The response has no valid list of page regions.'],
}

export function visionIssueCode(value) {
  return typeof value === 'string' && Object.hasOwn(visionIssues, value) ? value : undefined
}

export function layoutErrorText(error, t) {
  if (error.code === 'vision-cache-miss') {
    return t('reader.layout.cacheMiss', 'No matching cache. The page was not sent. Reprocess without cache to request a new result.')
  }
  if (isCaptionIssue(error)) {
    return t('reader.layout.caption', 'Could not match a figure or table to a unique caption. Check the original page.')
  }
  if (error.code === 'vision-invalid' && (error.visionIssue !== undefined || /did not return a valid layout object/i.test(error.message))) {
    const issue = visionIssueCode(error.visionIssue)
    if (issue) return t(...visionIssues[issue])
    return t('reader.layout.invalidResponse', 'The visual model returned invalid layout data.')
  }
  if (error.stage === 'vision' || error.stage === 'paragraphs' || !error.stage) {
    const hint = modelFailureMessage(error, t)
    if (hint) return hint
  }
  // Older saves can contain a complete HTML gateway error.
  return String(error.message ?? '').split(/<html\b/i)[0].slice(0, 240)
}

function failureSummary(content, errors, t) {
  const issue = errors.find(isModelPaused) ?? errors.find(e => modelFailureMessage(e, t))
  if (issue) {
    const workbuddy = (issue.stage !== 'paragraphs' && /workbuddy/i.test(content.visionLayoutModel ?? '')) || /workbuddy/i.test(issue.message)
    if (workbuddy && modelFailureCode(issue).startsWith('model-auth')) {
      if (isModelPaused(issue)) {
        return t('reader.layout.wbAuthPaused', 'Layout paused after repeated WorkBuddy authentication failures. Check the account status and retry.')
      }
      return t('reader.layout.wbAuth', 'WorkBuddy authentication failed. Check the account status and retry.')
    }
    return layoutErrorText(issue, t)
  }
  if (errors.length && errors.every(e => e.stage === 'paragraphs')) return t('reader.visualParagraphsPartial')
  if (errors.length && errors.every(e => e.page != null)) {
    const count = new Set(errors.map(e => Number(e.page))).size
    return t('reader.layout.pageFailures', count === 1 ? 'Layout failed on one page. Use Retry layout in More.' : 'Layout failed on {count} pages. Use Retry layout in More.', { count })
  }
  return t('reader.visualPartial', 'Some pages failed. Completed pages are saved. Retry to continue.')
}

export function layoutIssueSummary(content, t, { failures, review } = splitLayoutIssues(content)) {
  const parts = []
  if (failures.length) parts.push(failureSummary(content, failures, t))
  if (review.length) {
    if (review.some(e => e.refreshError)) parts.push(t('reader.layout.refreshError', 'Last reprocessing attempt failed.'))
    const count = new Set(review.map(e => Number(e.page))).size
    parts.push(t('reader.layout.captionSummary', count === 1 ? 'One page needs caption review. Retry layout skips this page.' : '{count} pages need caption review. Retry layout skips these pages.', { count }))
  }
  return parts.join(' ')
}

// Keep repeated errors compact without hiding the affected pages, paragraph
// boundaries or the backlog of pages that were never sent.
export function groupLayoutFailures(failures, t) {
  const groups = []
  const byReason = new Map()
  for (const error of failures) {
    const message = layoutErrorText(error, t)
    if (error.page == null || error.deferredPages?.length || error.fromPage != null) {
      groups.push({ error, message })
      continue
    }
    const key = JSON.stringify([error.stage, message])
    if (!byReason.has(key)) {
      const group = { error, message, pages: [] }
      byReason.set(key, group)
      groups.push(group)
    }
    byReason.get(key).pages.push(error.page)
  }
  return groups
}

export function groupCaptionPages(pages, review) {
  const pageMap = new Map(pages.map(page => [Number(page.n), page]))
  const groups = { partial: [], original: [], previous: [], unknown: [] }
  for (const n of new Set(review.map(e => Number(e.page)))) {
    const page = pageMap.get(n)
    if (page?.vision?.mediaFallback) groups.partial.push(n)
    else if (page?.layoutFailed) groups.original.push(n)
    else if (page?.vision?.mediaContract) groups.previous.push(n)
    else groups.unknown.push(n)
  }
  return groups
}

export function pageRanges(pages, t) {
  const sorted = [...new Set(pages.map(Number))].sort((a,b) => a-b)
  const ranges = []
  for (let i = 0; i < sorted.length; i++) {
    const start = sorted[i]
    while (sorted[i + 1] === sorted[i] + 1) i++
    ranges.push(start === sorted[i] ? String(start) : `${start}–${sorted[i]}`)
  }
  return ranges.join(t.locale?.startsWith('zh') ? '、' : ', ')
}
