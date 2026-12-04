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

const VISION_PAGE_CONCURRENCY = 4

export const hasCurrentVisualLayout=content=>content?.visionLayoutStatus==='complete'&&content.visionLayoutVersion===VISION_LAYOUT_VERSION&&(content.parser?.engine!=='mineru'||content.parser.version===MINERU_LAYOUT_VERSION)
export const hasFailedVisualLayout = content => content?.visionLayoutStatus === 'partial' && !!content.visionLayoutErrors?.length
export const hasOnlyParagraphReviewFailures = content => hasFailedVisualLayout(content) && content.visionLayoutErrors.every(error => error.stage === 'paragraphs')

export function keepFailedPagesOriginal(content,errors){
  const failed=new Map(errors.filter(error=>error.page).map(error=>[Number(error.page),error]))
  return {...content,pages:content.pages.map(page=>{
    const error=failed.get(Number(page.n))
    const previousReadable = page.blocks?.length || page.flowBaseBlocks?.length
    if(!error||!error.brokenTableLink&&previousReadable&&page.vision?.version===VISION_LAYOUT_VERSION&&(!error.original||page.vision.mediaContract))return page
    const sourceBlocks=page.sourceBlocks??page.visionSourceBlocks??page.blocks??[]
    return {...page,sourceBlocks,flowBaseBlocks:undefined,vision:undefined,layoutFailed:true,layoutError:error.message,blocks:[{
      id:`p${page.n}unparsed`,kind:'pageFigure',page:page.n,layoutFailed:true,text:sourceBlocks.map(block=>block.text??'').join(' '),
      rect:{x:0,y:0,w:1,h:1},pageWidth:page.width,pageHeight:page.height,
    }]}
  })}
}

function finishParagraphs(content, errors, boundaryJoins) {
  const base = keepFailedPagesOriginal(restoreParagraphFlow(content), errors)
  return applyLayoutPlan(base, null, { inferContinuations: true, paragraphsOnly: true, failedPages: errors.map(error => error.page), boundaryJoins }).content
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

async function layoutDocument({ api, doc, content, force = false, retryFailed = false, onProgress = () => {}, renderPages = renderVisionPages, renderInkPages = renderLayoutInkPages, onContent = () => {}, onPageTiming = () => {} }, controller) {
  const signal = controller.signal
  let current = content
  const allPages = restoreParagraphFlow(content).pages ?? []
  const sources = new Map(allPages.map(page => [Number(page.n), page]))
  const failedNumbers = new Set((content.visionLayoutErrors ?? []).filter(error => error.page != null).map(error => Number(error.page)))
  const pending = allPages.filter(page => force || page.layoutFailed || failedNumbers.has(Number(page.n)) || page.vision?.version !== VISION_LAYOUT_VERSION).map(page => Number(page.n))
  const errors = []
  let writer = Promise.resolve(), done = allPages.length - pending.length, cachedPages = 0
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
    const previousErrors = content.visionLayoutErrors ?? []
    const retryWhole = retryFailed && previousErrors.some(error => error.page == null)
    // Caption checks run after a successful parse. Replay that evidence on
    // retry instead of repeating OCR for the same PDF and tier.
    const retryParser = retryFailed && !(previousErrors.length && previousErrors.every(error => error.original && error.page != null))
    onProgress({stage:'local-parser',done:0,total:allPages.length,engine:'mineru'})
    try{
      const pageNumbers = retryFailed && !retryWhole && pending.length && pending.length < allPages.length ? pending : undefined
      let recoveryProfile
      const parsed = await api.stream('parser.parse', {id:doc.id, force:force || retryParser, pageNumbers}, {
        onProgress: progress => {
          if (progress.stage === 'recovering') recoveryProfile = progress.profile
          onProgress({...progress, stage:'local-parser', done:0, total:allPages.length, engine:'mineru', recoveryProfile})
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
      const failed=layout.pages.filter(page=>page.error).map(page=>({page:page.n,message:page.error,original:page.original}))
      const applied=applyVisionLayout(base,layout)
      failed.push(...brokenTableLinks(applied.content.pages, failed))
      const failedPages = new Set(failed.map(page => page.page))
      const completed = applied.content.pages.filter(page => page.vision?.version === VISION_LAYOUT_VERSION && !failedPages.has(page.n))
      const complete = completed.length === allPages.length
      await publish(()=>({...finishParagraphs(applied.content,failed),aiRefined:true,visionLayoutStatus:complete?'complete':'partial',visionLayoutVersion:complete?VISION_LAYOUT_VERSION:undefined,visionLayoutAt:Date.now(),visionLayoutModel:layout.model,visionLayoutErrors:failed,visionLayoutPages:completed.length,visionLayoutRegions:completed.reduce((sum,page)=>sum+(page.vision?.regions??0),0),parser:{engine:'mineru',version:MINERU_LAYOUT_VERSION,parserVersion:layout.parserVersion,tier:parsed.tier,elapsedMs:parsed.elapsedMs,cached:parsed.cached,local:true,recovery:parsed.recovery}}))
      onProgress({stage:'local-parser',done:allPages.length,total:allPages.length,engine:'mineru'})
      return {content:current,complete,errors:failed,cachedPages:parsed.cached?layout.pages.length:0,regions:applied.regions,model:layout.model}
    }catch(error){
      check()
      const failed=allPages.filter(page=>retryFailed&&!retryWhole?pending.includes(page.n):!page.vision).map(page=>({page:page.n,message:String(error.message??error)}))
      if(!failed.length)failed.push({page:null,message:String(error.message??error)})
      await publish(latest=>({...keepFailedPagesOriginal(latest,failed),visionLayoutStatus:'partial',visionLayoutErrors:failed,visionLayoutModel:'MinerU · local'}))
      throw error
    }
  }
  // Restore prior cross-page joins once. Each subsequent page replaces only its
  // own immutable page object until the final paragraph pass.
  current = { ...current, pages: allPages }
  const indexes = { pageSummaries: new WeakMap(), bookmarkTargets: new WeakMap() }
  const active = new Set(), unavailable = new Set(pending), pageFailures = new Map()
  const tableChecks = new Map()
  const pageIndexes = new Map(allPages.map((page, index) => [Number(page.n), index]))
  const reportVision = page => onProgress({ stage: 'vision', done, total: allPages.length, cachedPages, errors: pageFailures.size, page })
  const failPage = (page, error, stage, original) => {
    unavailable.add(page)
    pageFailures.set(page, { page, message: String(error?.message ?? error).slice(0, 240), stage, original })
  }
  const queue = [], queued = new Set(), boundaryJoins = new Map()
  let reviewTask, reviewDone = 0, reviewModel, visionDone = false
  const reportReview = () => onProgress({ stage: 'paragraphs', done: reviewDone, total: queued.size, cachedPages, errors: errors.length + pageFailures.size })
  const reviewBoundaries = async () => {
    while (queue.length && !signal?.aborted) {
      const batch = queue.splice(0, PARAGRAPH_BOUNDARY_BATCH_SIZE)
      let decisions, failure
      try {
        const result = await api.stream('ai.paragraphBoundaries', { title: doc.title, boundaries: batch.map(item => item.evidence), force }, {}, signal)
        decisions = new Map((result?.decisions ?? []).map(value => [value.id, value]))
        reviewModel = result?.model || reviewModel
      } catch (error) {
        failure = String(error?.message ?? error).slice(0, 240)
      }
      if (signal?.aborted) return
      for (const { evidence, leftId, rightId } of batch) {
        const decision = decisions?.get(evidence.id)
        if (decision?.decision === 'merge') boundaryJoins.set(rightId, leftId)
        if (!isParagraphBoundaryDecision(decision?.decision)) errors.push({
          page: null, stage: 'paragraphs', fromPage: evidence.fromPage, toPage: evidence.toPage,
          message: decision?.error ?? failure ?? 'No paragraph boundary decision returned',
        })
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

  reportVision()
  queueReviews(paragraphBoundaries(allPages, unavailable))
  let renderError
  try {
    await renderPages({ api, docId: doc.id, content, pageNumbers: pending, signal, captureInk: true, onPageError: (n, error) => {
      failPage(n, error, 'render')
      done++
      reportVision(n)
    }, onPage: async (page, ink, renderMs, recoveredSources) => {
      const readyAt=performance.now()
      while (active.size >= VISION_PAGE_CONCURRENCY) await Promise.race(active)
      check()
      const n = Number(page.n)
      const task = (async () => {
        const requestedAt=performance.now()
        let receivedAt
        let stage='vision'
        try {
          const result = await api.stream('ai.visionLayout', { docId: doc.id, title: doc.title, pages: [page], force: force || retryFailed }, {}, signal)
          receivedAt=performance.now()
          const answer = result?.pages?.find(value => Number(value.n) === n)
          if (!answer || answer.error || !Array.isArray(answer.regions)) throw new Error(answer?.error ?? 'No visual result returned')
          if (recoveredSources) answer.sourceBlocks = recoveredSources
          model = result.model ?? model
          cachedPages += answer.cached ? 1 : 0
          stage='validation'
          const checked = constrainMediaCaptions(sources.get(n), answer, ink)
          if (checked.error) {
            if (checked.unpairedMedia === 'table') {
              tableChecks.set(n, { checked, source: sources.get(n), model: result.model })
            }
            failPage(n, checked.error, stage, checked.original)
            return
          }
          if (page.candidates?.length === 0 && !checked.regions.length && hasScanBodyInk(ink) !== false) {
            failPage(n, 'No text or visual regions could be verified on this page. Showing the original PDF page.', stage, true)
            return
          }
          let appliedRegions
          stage='save'
          await publish(latest => {
            const applied = applyVisionLayout(latest, { ...result, pages: [checked] }, indexes)
            appliedRegions = applied.regions
            return { ...applied.content, aiRefined: true, parser: undefined, visionLayoutStatus: 'partial', visionLayoutModel: model,
              visionLayoutErrors: (latest.visionLayoutErrors ?? []).filter(error => Number(error.page) !== n) }
          }, pageIndexes.get(n))
          regions += appliedRegions
          unavailable.delete(n)
          queueReviews(paragraphBoundaries(current.pages, unavailable, pageIndexes.get(n)))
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
  for (const checked of recoverContinuedTables(current.pages, tableChecks, unavailable)) {
    const n = checked.n
    let appliedRegions
    try {
      await publish(latest => {
        const applied = applyVisionLayout(latest, { pages: [checked], model: tableChecks.get(n).model }, indexes)
        appliedRegions = applied.regions
        return { ...applied.content, aiRefined: true, parser: undefined, visionLayoutStatus: 'partial', visionLayoutModel: model,
          visionLayoutErrors: (latest.visionLayoutErrors ?? []).filter(error => Number(error.page) !== n) }
      }, pageIndexes.get(n))
    } catch (error) {
      check()
      failPage(n, error, 'save')
      continue
    }
    unavailable.delete(n)
    pageFailures.delete(n)
    regions += appliedRegions
    queueReviews(paragraphBoundaries(current.pages, unavailable, pageIndexes.get(n)))
  }
  visionDone = true
  if (reviewTask && !signal?.aborted) reportReview()
  while (reviewTask) await reviewTask
  check()
  for (const n of unavailable) {
    if (!pageFailures.has(n)) failPage(n, renderError ?? 'No rendered page returned', 'render')
  }
  for (const error of brokenTableLinks(current.pages, [...pageFailures.values()])) {
    unavailable.add(error.page)
    pageFailures.set(error.page, error)
  }
  const complete = errors.length === 0 && unavailable.size === 0
  errors.unshift(...[...pageFailures.values()].sort((a, b) => a.page - b.page))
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
