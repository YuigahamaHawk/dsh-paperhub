// Old content.json files stored both unpaired media and request failures in
// visionLayoutErrors. Classify them without rewriting the user's library.
export function isCaptionIssue(error) {
  if (error?.page == null || error.brokenTableLink) return false
  if (error.code === 'media-caption') return true
  if (error.stage !== 'validation' && !(error.original && !error.stage)) return false
  return /caption/i.test(error.message ?? '')
}

export function splitLayoutIssues(content) {
  const review = [], failures = []
  const preserved = new Set((content?.pages ?? []).filter(page => page.vision?.mediaFallback).map(page => Number(page.n)))
  for (const error of content?.visionLayoutErrors ?? []) {
    if (isCaptionIssue(error)) review.push(error)
    // A cache miss or failed refresh in an older build could replace the
    // message even though the partial layout itself was still intact.
    else if (!error.brokenTableLink && preserved.has(Number(error.page))) {
      review.push({page:Number(error.page),stage:'validation',code:'media-caption',original:true,cacheOnly:true,refreshError:error})
    }
    else failures.push(error)
  }
  return { review, failures }
}

export function affectedPages(errors) {
  return errors.flatMap(error => error.page != null ? [Number(error.page)] : (error.deferredPages ?? []).map(Number))
}

// Ordinary retries exclude every unresolved caption, including original-page
// fallbacks. An explicit refresh of those captions excludes unrelated failures.
// Only a full, user-confirmed rebuild may process all three sets together.
export function layoutPagePlan(content, version, { force = false, refreshFailed = false, retryPage } = {}) {
  const pages = content?.pages ?? []
  const { review, failures } = splitLayoutIssues(content)
  const reviewPages = new Set(affectedPages(review))
  const failed = new Set(affectedPages(failures))
  const pending = [], refresh = []
  let unfinished = false
  for (const page of pages) {
    const n = Number(page.n)
    const needsReview = reviewPages.has(n)
    if (needsReview || (!review.length && failed.has(n))) refresh.push(n)
    if (force) pending.push(n)
    else if (!needsReview && (failed.has(n) || page.layoutFailed || page.vision?.version !== version)) {
      pending.push(n)
      if (!failed.has(n)) unfinished = true
    }
  }
  const targetOnly = !force && refreshFailed
  const retained = force ? [] : targetOnly ? (review.length ? failures : []) : review
  const canRefresh = !unfinished && refresh.length > 0 && (review.length > 0 ||
    failures.every(e => e.page != null && (e.stage === 'validation' || e.cacheOnly || e.original)))
  // A one-page retry must not resume a paused provider, re-OCR an entire
  // book or re-evaluate an unrelated, unfinished paragraph review.
  const singlePages = !force && !refreshFailed && !unfinished && failures.every(e => e.page != null) &&
    content.parser?.engine !== 'mineru' && content.visionLayoutModel && !/^MinerU\b/i.test(content.visionLayoutModel)
    ? failures.filter(e => e.stage === 'vision' && e.code === 'vision-invalid' && !e.cacheOnly && !e.original &&
        pending.includes(e.page) && !reviewPages.has(e.page)).map(e => e.page) : []
  if (retryPage !== undefined) {
    if (!singlePages.includes(retryPage)) throw new Error('This page is unavailable for individual retry.')
    return {pending:[retryPage], retained:[...retained,...failures.filter(e=>e.page!==retryPage)], failures:failures.filter(e=>e.page===retryPage), review}
  }
  return { pending: targetOnly ? refresh : pending, retained, refresh, canRefresh, review, failures, singlePages }
}
