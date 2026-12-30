import { applyVisionLayout, VISION_LAYOUT_VERSION } from './vision-layout.js'
import { renderVisionPages, renderLayoutInkPages, recoverPrintedLabels } from './vision-render.js'
import { parserHasBareCaptionLabel } from './pdf-caption-labels.js'
import { applyLayoutPlan, paragraphBoundaries, restoreParagraphFlow, PARAGRAPH_BOUNDARY_PLAN_VERSION } from './layout-plan.js'
import {mineruLayout,MINERU_LAYOUT_VERSION} from '../shared/mineru-layout.js'
import { PARAGRAPH_BOUNDARY_BATCH_SIZE, isParagraphBoundaryDecision } from '../shared/paragraph-boundaries.js'
import { constrainMediaCaptions } from './layout-captions.js'
import { brokenTableLinks, recoverContinuedTables } from './continued-tables.js'
import { CONTENT_REVISION } from './content-revision.js'
import { hasScanBodyInk } from './scan-page.js'
import { isModelPaused, modelFailureCode } from '../shared/model-failures.js'
import { affectedPages, isCaptionIssue, layoutPagePlan } from './layout-retry.js'
import { visionIssueCode } from './layout-issues.js'

const VISION_PAGE_CONCURRENCY = 4

export const hasCurrentVisualLayout=content=>content?.visionLayoutStatus==='complete'&&content.visionLayoutVersion===VISION_LAYOUT_VERSION&&(content.parser?.engine!=='mineru'||content.parser.version===MINERU_LAYOUT_VERSION)
export const hasFailedVisualLayout = content => content?.visionLayoutStatus === 'partial' && !!content.visionLayoutErrors?.length
export const hasOnlyParagraphReviewFailures = content => hasFailedVisualLayout(content) && content.visionLayoutErrors.every(error => error.stage === 'paragraphs')

// An incremental snapshot may have recorded one unresolved caption long before
// processing the last page. A bypass labelled "failed pages" must not start it.
export const layoutRetryPlan = content => layoutPagePlan(content, VISION_LAYOUT_VERSION)
export const canRefreshFailedPages = content => hasFailedVisualLayout(content) && layoutRetryPlan(content).canRefresh

export function keepFailedPagesOriginal(content,errors){
  const failed=new Map(errors.filter(error=>error.page).map(error=>[Number(error.page),error]))
  return {...content,pages:content.pages.map(page=>{
    const error=failed.get(Number(page.n))
    const previousReadable = page.blocks?.length || page.flowBaseBlocks?.length
    if(!error||!error.brokenTableLink&&previousReadable&&page.vision?.version===VISION_LAYOUT_VERSION&&(!error.original||page.vision.mediaContract||page.vision.mediaFallback))return page
    const sourceBlocks=page.sourceBlocks??page.visionSourceBlocks??page.blocks??[]
    return {...page,sourceBlocks,flowBaseBlocks:undefined,vision:undefined,layoutFailed:true,layoutError:error.message,blocks:[{
      id:`p${page.n}unparsed`,kind:'pageFigure',page:page.n,layoutFailed:true,text:sourceBlocks.map(block=>block.text??'').join(' '),
      rect:{x:0,y:0,w:1,h:1},pageWidth:page.width,pageHeight:page.height,
    }]}
  })}
}

function finishParagraphs(content, errors, boundaryJoins) {
  const base = keepFailedPagesOriginal(restoreParagraphFlow(content), errors)
  return applyLayoutPlan(base, null, { inferContinuations: true, paragraphsOnly: true, failedPages: affectedPages(errors), boundaryJoins }).content
}

// One owner and one serial writer for the document. Model calls may overlap;
// state publication never does. Every publish transforms the latest content.
export function runVisualLayout(options) {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  if (options.signal?.aborted) cancel()
  else options.signal?.addEventListener('abort', cancel, { once: true })
  return layoutDocument(options, controller).finally(() => options.signal?.removeEventListener('abort', cancel))
}

async function layoutDocument({ api, doc, content, force = false, retryFailed = false, refreshFailed = false, retryPage, onProgress = () => {}, renderPages = renderVisionPages, renderInkPages = renderLayoutInkPages, onContent = () => {}, onPageTiming = () => {} }, controller) {
  const signal = controller.signal
  let current = content
  const allPages = restoreParagraphFlow(content).pages ?? []
  const sources = new Map(allPages.map(page => [Number(page.n), page]))
  const previousErrors = content.visionLayoutErrors ?? []
  const recheckOnly = new Map(previousErrors.filter(e => e.page != null && (e.cacheOnly || e.stage === 'validation' || e.original)).map(e => [Number(e.page),e]))
  const failedNumbers = new Set(affectedPages(previousErrors))
  if (retryPage !== undefined && !retryFailed) throw new Error('Individual retry requires an existing failure.')
  const { pending, retained, failures, review } = layoutPagePlan(content, VISION_LAYOUT_VERSION, { force, refreshFailed: retryFailed && refreshFailed, retryPage })
  if (!force && !pending.length && (refreshFailed || (retained.length && !failures.length))) {
    return { content, complete: false, errors: previousErrors, cachedPages: 0, regions: 0, model: content.visionLayoutModel }
  }
  // A new request can fail before producing a replacement. The persisted
  // page is still awaiting caption review, even after such an attempt.
  const priorReview = new Map(review.map(issue => [Number(issue.page), issue]))
  const keepReview = issue => {
    const previous = priorReview.get(issue.page)
    return previous && !issue.brokenTableLink && !isCaptionIssue(issue)
      ? { ...previous, refreshError: issue } : issue
  }
  const errors = retained.filter(error => error.page == null)
  let writer = Promise.resolve(), done = 0, cachedPages = 0
  let model = content.visionLayoutModel ?? '', regions = 0
  let runId, writeFailure
  const check = () => { if (signal.aborted) throw writeFailure ?? new Error('Layout cancelled') }
  const publish = (transform, pageIndex) => {
    const save = writer.then(async () => {
      check()
      const next = transform(current)
      if (runId && pageIndex !== undefined) {
        const { toc, figurePages, visionLayoutModel, visionLayoutErrors } = next
        try {
          const receipt = await api.rpc('content.saveLayoutPage', { id: doc.id, runId, page: next.pages[pageIndex],
            meta: { toc, figurePages, visionLayoutModel, visionLayoutErrors } })
          if (receipt?.ok !== true) throw Object.assign(new Error('Missing layout page receipt'), { code: 'bad-response' })
          if (receipt.revision != null) next[CONTENT_REVISION] = receipt.revision
        } catch (error) {
          // A newer writer owns the document, or the acknowledgement may have
          // been lost after a commit. A full write from this view could destroy that work.
          if (['layout-conflict', 'not-found', 'unauthorized', 'network', 'bad-response'].includes(error.code)) {
            writeFailure = error
            controller.abort()
          }
          throw error
        }
      } else {
        await api.rpc('content.save', { id: doc.id, content: next, ...(runId ? { runId } : {}) })
      }
      current = next
      onContent(current)
    })
    writer = save.catch(() => {})
    return save
  }
  let parser
  try{parser=await api.rpc('parser.status')}catch{/* Older hosts retain their existing vision route. */}
  const recordedModel = content.visionLayoutModel ?? ''
  const priorEngine = /^MinerU\b/.test(recordedModel) ? 'mineru' : recordedModel ? 'vision' : content.parser?.engine ?? allPages.find(page => page.vision?.engine)?.vision.engine
  const local = retryFailed && priorEngine ? priorEngine === 'mineru' : parser?.engine==='mineru'||parser?.engine==='auto'&&parser?.available
  check()
  if (!local) {
    // Only an explicit retry may release a paused provider before cooldown.
    if (retryFailed) {
      const attempted = refreshFailed ? review.map(issue => issue.refreshError).filter(Boolean) : failures
      const tasks = new Set(attempted.filter(error => isModelPaused(error)).map(error => error.stage === 'paragraphs' ? 'chat' : 'vision'))
      for (const task of tasks) {
        try { await api.rpc('ai.resumeProvider', { task }) } catch (error) {
          if (error.code !== 'unknown-method') throw error
        }
        check()
      }
    }
    try {
      const result = await api.rpc('content.beginLayout', { id: doc.id, expectedRevision: content[CONTENT_REVISION] })
      if (!result?.runId) throw new Error('Missing layout storage session')
      runId = result.runId
    } catch (error) {
      if (error.code !== 'unknown-method') throw error
      // An older Host only supports complete content snapshots.
    }
  }
  check()
  if (force || !content.visionLayoutStatus || content.parser?.engine==='mineru'&&content.parser.version!==MINERU_LAYOUT_VERSION) {
    await api.rpc('content.backup', { id: doc.id, runId, expectedRevision: content[CONTENT_REVISION] })
  }
  if(local){
    // A whole-document MinerU failure can leave every page of a previous layout readable.
    const retryWhole = retryFailed && !refreshFailed && failures.some(error => error.page == null) && !retained.length
    // Caption checks run after a successful parse. Replay that evidence on
    // retry instead of repeating OCR for the same PDF and tier.
    const retryParser = retryFailed && (refreshFailed || !previousErrors.every(error => error.original && error.page != null))
    const total = retryWhole ? allPages.length : pending.length
    onProgress({stage:'local-parser',done:0,total,engine:'mineru'})
    try{
      const pageNumbers = (retryFailed || retained.length) && !retryWhole && pending.length && pending.length < allPages.length ? pending : undefined
      let recoveryProfile
      const parsed = await api.stream('parser.parse', {id:doc.id, force:force || retryParser, pageNumbers}, {
        onProgress: progress => {
          if (progress.stage === 'recovering') recoveryProfile = progress.profile
          onProgress({...progress, stage:'local-parser', done:0, total, engine:'mineru', recoveryProfile})
        },
      }, signal)
      check()
      const base = restoreParagraphFlow(current)
      const selected = pageNumbers ? { ...base, pages: allPages.filter(page => pageNumbers.includes(page.n)) } : base
      const rawPages = new Map(parsed.middle?.pages?.map(page => [Number(page.page_idx) + 1, page]))
      const oldLabels = selected.pages.filter(p => !p.nativeCaptionLabelsChecked && parserHasBareCaptionLabel(rawPages.get(p.n)))
      const restoredLabels = await recoverPrintedLabels({ api, docId: doc.id, pages: oldLabels, signal }).catch(() => {
        check()
        return new Map()
      })
      const withSources = restoredLabels.size ? { ...selected, pages: selected.pages.map(p =>
        restoredLabels.has(p.n) ? { ...p, sourceBlocks: restoredLabels.get(p.n) } : p) } : selected
      const layout=mineruLayout(withSources,parsed.middle,{cached:parsed.cached,tier:parsed.tier})
      for (const page of layout.pages) if (restoredLabels.has(page.n)) page.sourceBlocks ??= restoredLabels.get(page.n)
      const targets = new Map(layout.pages.filter(page => !page.error && page.regions.some(region => region.kind === 'figure')).map(page => [page.n, page]))
      const checked = new Map()
      const checkMedia = (answer, ink) => {
        const source = sources.get(Number(answer.n))
        const result = constrainMediaCaptions(source, answer, ink)
        checked.set(answer.n, { checked: result, source })
      }
      if (targets.size) {
        try {
          await renderInkPages({ api, docId: doc.id, pageNumbers: [...targets.keys()], signal, onPage: (n, ink) => {
            checkMedia(targets.get(n), ink)
          } })
        } catch {
          check()
          // Rendering can fail on a locally parsed PDF. Keep its parser boxes.
        }
      }
      for (const page of layout.pages) if (!checked.has(page.n)) checkMedia(page)
      for (const page of recoverContinuedTables(allPages, checked, failedNumbers)) checked.set(page.n, { checked: page })
      layout.pages = layout.pages.map(page => checked.get(page.n).checked)
      const failed = [...retained, ...layout.pages.filter(page=>page.error).map(page=>{
        const issue = {page:page.n,message:page.error,original:page.original,stage:page.original?'validation':'mineru'}
        if (isCaptionIssue(issue)) issue.code = 'media-caption'
        return keepReview(issue)
      })]
      const applied=applyVisionLayout(base,layout)
      failed.push(...brokenTableLinks(applied.content.pages, failed))
      const failedPages = new Set(failed.map(page => page.page))
      const completed = applied.content.pages.filter(page => page.vision?.version === VISION_LAYOUT_VERSION && !failedPages.has(page.n))
      const complete = !failed.length && completed.length === allPages.length
      await publish(()=>({...finishParagraphs(applied.content,failed),aiRefined:true,visionLayoutStatus:complete?'complete':'partial',visionLayoutVersion:complete?VISION_LAYOUT_VERSION:undefined,visionLayoutAt:Date.now(),visionLayoutModel:layout.model,visionLayoutErrors:failed,visionLayoutPages:completed.length,visionLayoutRegions:completed.reduce((sum,page)=>sum+(page.vision?.regions??0),0),parser:{engine:'mineru',version:MINERU_LAYOUT_VERSION,parserVersion:layout.parserVersion,tier:parsed.tier,elapsedMs:parsed.elapsedMs,cached:parsed.cached,local:true,recovery:parsed.recovery}}))
      onProgress({stage:'local-parser',done:total,total,engine:'mineru'})
      return {content:current,complete,errors:failed,cachedPages:parsed.cached?layout.pages.length:0,regions:applied.regions,model:layout.model}
    }catch(error){
      check()
      const failed=allPages.filter(page=>retryFailed&&!retryWhole?pending.includes(page.n):!page.vision).map(page=>({page:page.n,message:String(error.message??error)}))
      if(!failed.length)failed.push({page:null,message:String(error.message??error)})
      await publish(latest=>({...keepFailedPagesOriginal(latest,failed),visionLayoutStatus:'partial',visionLayoutErrors:[...retained,...failed.map(keepReview)],visionLayoutModel:'MinerU · local'}))
      throw error
    }
  }
  // Restore prior cross-page joins once. Each subsequent page replaces only its
  // own immutable page object until the final paragraph pass.
  current = { ...current, pages: allPages }
  const indexes = { pageSummaries: new WeakMap(), bookmarkTargets: new WeakMap() }
  // Skipped pages stay in the saved diagnostics and block cross-page joins,
  // but never enter the PDF render queue or an image RPC.
  const active = new Set(), unavailable = new Set([...pending, ...affectedPages(retained)])
  const pageFailures = new Map(retained.filter(e => e.page != null).map(e => [Number(e.page), e]))
  const tableChecks = new Map()
  let paused, reviewPaused
  const pageIndexes = new Map(allPages.map((page, index) => [Number(page.n), index]))
  const reportVision = page => onProgress({ stage: 'vision', done, total: pending.length, cachedPages, errors: pageFailures.size, page })
  const failPage = (page, error, stage, original) => {
    unavailable.add(page)
    const code = stage === 'vision' ? modelFailureCode(error) : undefined
    const failure = { page, message: String(error?.message ?? error).slice(0, 240), stage, original, code }
    if (code === 'vision-invalid' && error?.visionIssue !== undefined) {
      // Persist only the known diagnostic category, never a model response or parser excerpt.
      failure.message = 'The visual model did not return a valid layout object.'
      const issue = visionIssueCode(error.visionIssue)
      if (issue) failure.visionIssue = issue
    }
    if (isCaptionIssue(failure)) failure.code = 'media-caption'
    if (recheckOnly.has(page) || stage === 'validation' || stage === 'save') failure.cacheOnly = true
    pageFailures.set(page, failure)
    if (stage === 'vision' && isModelPaused(failure)) paused ??= failure
  }
  const queue = [], queued = new Set(), boundaryJoins = new Map()
  let reviewTask, reviewDone = 0, reviewModel, visionDone = false
  const reportReview = () => onProgress({ stage: 'paragraphs', done: reviewDone, total: queued.size, cachedPages, errors: errors.length + pageFailures.size })
  const reviewBoundaries = async () => {
    while (queue.length && !signal?.aborted) {
      const batch = queue.splice(0, PARAGRAPH_BOUNDARY_BATCH_SIZE)
      let decisions, failure
      try {
        // A paused review must still restore confirmed joins from later batches.
        const result = await api.stream('ai.paragraphBoundaries', { title: doc.title, boundaries: batch.map(item => item.evidence),
          force: force && !reviewPaused, cacheOnly: !!reviewPaused }, {}, signal)
        decisions = new Map((result?.decisions ?? []).map(value => [value.id, value]))
        reviewModel = result?.model || reviewModel
      } catch (error) {
        failure = error
      }
      if (signal?.aborted) return
      for (const { evidence, leftId, rightId } of batch) {
        const saved = decisions?.get(evidence.id)
        const decision = saved?.code === 'review-cache-miss' && reviewPaused ? { code: reviewPaused.code, error: reviewPaused.message } : saved
        if (decision?.decision === 'merge') boundaryJoins.set(rightId, leftId)
        if (!isParagraphBoundaryDecision(decision?.decision)) {
          const detail = { page: null, stage: 'paragraphs', fromPage: evidence.fromPage, toPage: evidence.toPage,
            code: modelFailureCode(decision ?? failure),
            message: String(decision?.error ?? failure?.message ?? failure ?? 'No paragraph boundary decision returned').slice(0, 240) }
          errors.push(detail)
          if (isModelPaused(detail)) reviewPaused ??= detail
        }
      }
      reviewDone += batch.length
      if (visionDone) reportReview()
    }
  }
  const startReview = () => {
    if (reviewTask || !queue.length || signal?.aborted) return
    reviewTask = reviewBoundaries().finally(() => {
      reviewTask = undefined
      startReview()
    })
  }
  const queueReviews = boundaries => {
    for (const boundary of boundaries) {
      const id = boundary.evidence.id
      if (queued.has(id)) continue
      queued.add(id)
      queue.push(boundary)
    }
    startReview()
  }

  // Save a partial crop and its warning together. A closed tab must not turn
  // an unverified crop into a completed page on the next open.
  const saveAnswer = async (checked, pageModel) => {
    const n = checked.n
    let appliedRegions
    await publish(latest => {
      const applied = applyVisionLayout(latest, { pages: [checked], model: pageModel }, indexes)
      appliedRegions = applied.regions
      const outstanding = (latest.visionLayoutErrors ?? []).flatMap(error => {
        if (Number(error.page) === n) return []
        if (!error.deferredPages?.includes(n)) return [error]
        const deferredPages = error.deferredPages.filter(page => page !== n)
        return deferredPages.length ? [{ ...error, deferredPages }] : []
      })
      if (checked.error) outstanding.push(pageFailures.get(n))
      return { ...applied.content, aiRefined: true, parser: undefined, visionLayoutStatus: 'partial',
        visionLayoutModel: model, visionLayoutErrors: outstanding }
    }, pageIndexes.get(n))
    if (!checked.error) {
      regions += appliedRegions
      unavailable.delete(n)
      pageFailures.delete(n)
      queueReviews(paragraphBoundaries(current.pages, unavailable, pageIndexes.get(n)))
    }
  }

  // Recheck known local failures before a rejected remote request could halt
  // the queue. Final reading order still follows the original page numbers.
  if (retryFailed && !refreshFailed && !force && recheckOnly.size) {
    pending.sort((a,b) => Number(recheckOnly.has(b)) - Number(recheckOnly.has(a)))
  }
  reportVision()
  // Untouched boundaries from a finished pass already have a decision in
  // the saved reading order. Do not send them again if the text cache was
  // evicted or the user switched providers. A checkpoint may not have had
  // its final paragraph pass yet, so it must still complete the review.
  if (retryFailed && !force && pending.length && (retryPage !== undefined || content.visionLayoutPages === allPages.length - unavailable.size)) {
    const unresolved = new Set(failures.filter(e => e.stage === 'paragraphs').map(e => `p${e.fromPage}-p${e.toPage}`))
    const priorJoins = new Map()
    for (const page of content.pages) for (const block of page.blocks ?? []) {
      if (block.continuedPages?.length > 1) for (const id of block.sourceIds ?? []) priorJoins.set(id, block)
    }
    const toReview = paragraphBoundaries(allPages, unavailable, undefined, priorJoins).filter(({ evidence, leftId, rightId }) => {
      if (!refreshFailed && unresolved.has(evidence.id)) return true
      if (priorJoins.has(leftId) && priorJoins.get(leftId) === priorJoins.get(rightId)) boundaryJoins.set(rightId, leftId)
      queued.add(evidence.id)
      return false
    })
    reviewDone = queued.size
    queueReviews(toReview)
  } else queueReviews(paragraphBoundaries(allPages, unavailable))
  let renderError
  try {
    await renderPages({ api, docId: doc.id, content, pageNumbers: pending, signal, shouldStop: () => !!paused, captureInk: true, onPageError: (n, error) => {
      failPage(n, error, 'render')
      done++
      reportVision(n)
    }, onPage: async (page, ink, renderMs, recoveredSources) => {
      const readyAt=performance.now()
      while (active.size >= VISION_PAGE_CONCURRENCY) await Promise.race(active)
      check()
      if (paused) return
      const n = Number(page.n)
      const task = (async () => {
        const requestedAt=performance.now()
        let receivedAt
        let stage='vision'
        try {
          const bypass = force || (retryFailed && refreshFailed && failedNumbers.has(n))
          const cacheOnly = !bypass && recheckOnly.has(n)
          const result = await api.stream('ai.visionLayout', { docId: doc.id, title: doc.title, pages: [page], force: bypass, cacheOnly }, {}, signal)
          receivedAt=performance.now()
          const answer = result?.pages?.find(value => Number(value.n) === n)
          model = result.model ?? model
          if (answer?.code === 'vision-cache-miss') {
            failPage(n, answer.error, 'validation', true)
            pageFailures.get(n).code = answer.code
            return
          }
          if (!answer || answer.error || !Array.isArray(answer.regions)) {
            throw Object.assign(new Error(answer?.error ?? 'No visual result returned'), { code: answer?.code, visionIssue: answer?.visionIssue })
          }
          if (recoveredSources) answer.sourceBlocks = recoveredSources
          cachedPages += answer.cached ? 1 : 0
          stage='validation'
          const checked = constrainMediaCaptions(sources.get(n), answer, ink)
          if (checked.error) {
            if (checked.unpairedMedia === 'table') {
              tableChecks.set(n, { checked, source: sources.get(n), model: result.model })
            }
            failPage(n, checked.error, stage, checked.original)
            if (checked.mediaFallback && checked.unpairedMedia !== 'table') {
              stage = 'save'
              await saveAnswer(checked, result.model)
            }
            return
          }
          if (page.candidates?.length === 0 && !checked.regions.length && hasScanBodyInk(ink) !== false) {
            failPage(n, 'No text or visual regions could be verified on this page. Showing the original PDF page.', stage, true)
            return
          }
          stage='save'
          await saveAnswer(checked, result.model)
        } catch (error) {
          if (!signal?.aborted) failPage(n, error, stage)
        } finally {
          const finishedAt=performance.now()
          onPageTiming({page:n,renderMs,queueMs:Math.round(requestedAt-readyAt),requestMs:Math.round((receivedAt??finishedAt)-requestedAt),
            applyAndSaveMs:receivedAt===undefined?undefined:Math.round(finishedAt-receivedAt),
            outcome:signal?.aborted?'cancelled':pageFailures.get(n)?.stage??'ok'})
          done++
          reportVision(n)
        }
      })()
      active.add(task)
      task.finally(() => active.delete(task)).catch(() => {})
    } })
  } catch (error) {
    renderError = error
  }
  await Promise.allSettled(active)
  check()
  // At this point even out-of-order model replies have a stable adjacent page.
  // Recover the deferred crops with existing evidence and the ordinary page checks.
  const linked = new Map(recoverContinuedTables(current.pages, tableChecks, unavailable).map(answer => [answer.n, answer]))
  for (const [n, item] of tableChecks) {
    const checked = linked.get(n) ?? item.checked
    if (checked.error && !checked.mediaFallback) continue
    try {
      await saveAnswer(checked, item.model)
    } catch (error) {
      check()
      failPage(n, error, 'save')
    }
  }
  visionDone = true
  if (reviewTask && !signal?.aborted) reportReview()
  while (reviewTask) await reviewTask
  check()
  // Unsent pages keep their previous content. Record one resumable backlog
  // instead of generating a fictional model failure for every remaining page.
  const deferredPages = []
  for (const n of pending) {
    if (!unavailable.has(n)) continue
    if (pageFailures.has(n)) continue
    if (recheckOnly.has(n)) pageFailures.set(n, recheckOnly.get(n))
    else if (paused) deferredPages.push(n)
    else failPage(n, renderError ?? 'No rendered page returned', 'render')
  }
  if (deferredPages.length) errors.push({ ...paused, page: null, deferredPages })
  for (const error of brokenTableLinks(current.pages, [...unavailable].map(page => ({page})))) {
    unavailable.add(error.page)
    pageFailures.set(error.page, error)
  }
  const complete = errors.length === 0 && unavailable.size === 0
  errors.unshift(...[...pageFailures.values()].map(keepReview).sort((a, b) => a.page - b.page))
  await publish(latest => ({
    ...finishParagraphs(latest,errors,boundaryJoins), visionLayoutStatus: complete ? 'complete' : 'partial',
    layoutPlanAt: complete ? Date.now() : undefined,
    layoutPlanVersion: complete ? PARAGRAPH_BOUNDARY_PLAN_VERSION : undefined,
    layoutPlanModel: reviewModel,
    visionLayoutAt: complete ? Date.now() : undefined,
    visionLayoutVersion: complete ? VISION_LAYOUT_VERSION : undefined,
    visionLayoutModel: model, visionLayoutErrors: errors,
    visionLayoutPages: allPages.length - unavailable.size,
    visionLayoutRegions: latest.pages.reduce((sum, page) => sum + (unavailable.has(Number(page.n)) ? 0 : page.vision?.regions ?? 0), 0),
  }))
  return { content: current, complete, errors, cachedPages, regions, model }
}
