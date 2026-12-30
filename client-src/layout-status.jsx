import React from 'react'
import {canRefreshFailedPages,hasFailedVisualLayout} from './layout-pipeline.js'
import {splitLayoutIssues} from './layout-retry.js'
import {groupCaptionPages, groupLayoutFailures, layoutIssueSummary, pageRanges} from './layout-issues.js'
import {PDF_ENGINE_VERSION} from './pdf-engine.js'

function failureLocation({error,pages},t) {
  if (error.deferredPages?.length) return t('reader.layout.deferred','{count} pages waiting to resume',{count:error.deferredPages.length})
  if(error.fromPage!=null && error.toPage!=null) {
    return t('reader.layout.boundary','Pages {from}–{to}',{from:error.fromPage,to:error.toPage})
  }
  if (pages?.length>1) return t('reader.layout.pages','Pages {pages}',{pages:pageRanges(pages,t)})
  return error.page!=null
    ? t('reader.layout.page','Page {page}',{page:error.page})
    : t('reader.layout.document','Document')
}

function CaptionReview({pages,review,t,refresh}) {
  const groups=groupCaptionPages(pages,review)
  const failedRefreshes=review.map(e=>e.refreshError).filter(Boolean)
  const labels={
    partial:t('reader.layout.retainedPartial','Usable content retained'),
    original:t('reader.layout.retainedOriginal','Original PDF page shown'),
    previous:t('reader.layout.retainedPrevious','Previous verified layout retained'),
    unknown:t('reader.layout.retainedUnknown','Check the original PDF'),
  }
  return <details name="dr-layout-issues" className="dr-layout-errors is-review">
    <summary>{t('reader.layout.reviewDetails','Caption review')}</summary>
    <ul>
      <li>{t('reader.layout.reviewHint','Some figures or tables have no unique caption match. Check the original page. Retry layout skips these pages.')}</li>
      {refresh}
      {groupLayoutFailures(failedRefreshes,t).map((group,i)=><li key={i}>
        <strong>{t('reader.layout.refreshError','Last reprocessing attempt failed.')} {failureLocation(group,t)}</strong>
        <div>{group.message}</div>
      </li>)}
      {Object.entries(groups).map(([type,numbers])=>numbers.length>0 && <li key={type}>
        <strong>{labels[type]} · {t('reader.layout.countPages','{count} pages',{count:numbers.length})}</strong>
        <div>{pageRanges(numbers,t)}</div>
      </li>)}
    </ul>
  </details>
}

export function LayoutStatus({content,t,onResume,onRefreshFailed}) {
  const pages=content?.pages??[]
  const partial=hasFailedVisualLayout(content)
  const issues=partial?splitLayoutIssues(content):{failures:[],review:[]}
  const {failures,review}=issues
  const paused=content?.visionLayoutStatus==='partial' && !partial
  const ready=!content?.visionLayoutStatus && pages.length>0 && content.engineVersion>=PDF_ENGINE_VERSION
  const local=/^MinerU\b/i.test(content?.visionLayoutModel??'') || content?.parser?.engine==='mineru'
  const stages={
    render:t('reader.layout.render','PDF rendering'),vision:t('reader.layout.vision','Visual layout'),
    paragraphs:t('reader.layout.paragraphs','Paragraph review'),mineru:t('reader.layout.mineru','Local parsing'),
    validation:t('reader.layout.validation','Layout validation'),save:t('reader.layout.save','Saving layout'),
  }
  const requests=pages.map(page=>page.vision?.request).filter(Boolean)
  const receipt=requests.length
    ? t('reader.visualReceipt','{model} · Saved page results record {count} historical image requests. This excludes requests without a saved result and does not measure this run.',{
      model:[...new Set(requests.map(req=>req.routeLabel || [req.provider,req.model].filter(Boolean).join(' · ')))].join(', '),
      count:requests.reduce((sum,req)=>sum+(req.attempts??0),0),
    }) : undefined
  let message=t('reader.visualPending','Preparing AI visual layout…')
  if(partial) {
    message=layoutIssueSummary(content,t,issues)
  } else if(paused) {
    message=t('reader.layout.paused','Layout progress saved')
  } else if(ready) {
    message=t('reader.layout.ready','Ready for layout')
  } else if(content?.visionLayoutStatus==='complete') {
    const engine=content.parser?.engine==='mineru' && !pages.some(page=>page.vision?.engine==='vision')
      ? t('parser.complete','Local structure parsing complete') : t('reader.visualComplete','AI visual layout complete')
    message=[engine,`${content.visionLayoutPages}/${content.pageCount} ${t('reader.visualPages','Visual pages')}`,content.visionLayoutModel].filter(Boolean).join(' · ')
  }
  let refresh
  if(onRefreshFailed && partial && canRefreshFailedPages(content)) {
    const count=new Set((review.length?review:failures).map(e=>e.page)).size
    const label=local ? t('reader.layout.parseFailed','Parse these {count} pages again with MinerU…',{count})
      : review.length ? t('reader.layout.refreshReview','Reprocess {count} pages needing review (may incur charges)…',{count})
      : t('reader.layout.refreshFailed','Reprocess {count} failed pages without cache (may incur charges)…',{count})
    refresh=<li><button type="button" className="dr-layout-resume" onClick={onRefreshFailed}>{label}</button></li>
  }
  return <div className={'dr-layout-status'+(failures.length?' is-partial':'')}>
    <span role="status" title={receipt}>{message}</span>
    {(paused || ready) && <button className="dr-layout-resume" type="button" onClick={onResume}>{paused?t('reader.layout.resume','Resume layout'):t('reader.layout.start','Start layout')}</button>}
    {failures.length>0 && <details name="dr-layout-issues" className="dr-layout-errors">
      <summary>{t('reader.layout.details','Failure details ({count})',{count:failures.length})}</summary>
      <ul>
        {!review.length && refresh}
        {groupLayoutFailures(failures,t).map((group,i)=><li key={i}>
          <strong>{failureLocation(group,t)} · {stages[group.error.stage]??(local?stages.mineru:stages.vision)}</strong>
          <div>{group.message}</div>
        </li>)}
      </ul>
    </details>}
    {review.length>0 && <CaptionReview pages={pages} review={review} t={t} refresh={refresh}/>}
  </div>
}
