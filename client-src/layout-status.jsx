import React from 'react'
import {hasFailedVisualLayout,hasOnlyParagraphReviewFailures} from './layout-pipeline.js'
import {PDF_ENGINE_VERSION} from './pdf-engine.js'

function failureLocation(error,t) {
  if(error.fromPage!=null && error.toPage!=null) {
    return t('reader.layout.boundary','Pages {from}–{to}',{from:error.fromPage,to:error.toPage})
  }
  return error.page!=null
    ? t('reader.layout.page','Page {page}',{page:error.page})
    : t('reader.layout.document','Document')
}

export function LayoutStatus({content,t,onResume}) {
  const pages=content?.pages??[]
  const failed=hasFailedVisualLayout(content)
  const paused=content?.visionLayoutStatus==='partial' && !failed
  const ready=!content?.visionLayoutStatus && pages.length>0 && content.engineVersion>=PDF_ENGINE_VERSION
  const local=/^MinerU\b/i.test(content?.visionLayoutModel??'') || content?.parser?.engine==='mineru'
  const stages={
    render:t('reader.layout.render','PDF rendering'),vision:t('reader.layout.vision','Visual layout'),
    paragraphs:t('reader.layout.paragraphs','Paragraph review'),mineru:t('reader.layout.mineru','Local parsing'),
    validation:t('reader.layout.validation','Layout validation'),save:t('reader.layout.save','Saving layout'),
  }
  const receipt=pages.some(page=>page.vision?.request)
    ? t('reader.visualReceipt','Saved layout results are reused when reopening. Recorded route: {model}. Image requests during generation: {count}.',{
      model:content.visionLayoutModel??'',count:pages.reduce((sum,page)=>sum+(page.vision?.request?.attempts??0),0),
    }) : undefined
  let message=t('reader.visualPending','Preparing AI visual layout…')
  if(failed) {
    message=hasOnlyParagraphReviewFailures(content)
      ? t('reader.visualParagraphsPartial','Some paragraph reviews failed. Use Retry layout in More.')
      : t('reader.visualPartial','Some pages failed. Completed pages are saved. Use Retry layout in More.')
  } else if(paused) {
    message=t('reader.layout.paused','Layout progress saved')
  } else if(ready) {
    message=t('reader.layout.ready','Ready for layout')
  } else if(content?.visionLayoutStatus==='complete') {
    const engine=content.parser?.engine==='mineru' && !pages.some(page=>page.vision?.engine==='vision')
      ? t('parser.complete','Local structure parsing complete') : t('reader.visualComplete','AI visual layout complete')
    message=[engine,`${content.visionLayoutPages}/${content.pageCount} ${t('reader.visualPages','Visual pages')}`,content.visionLayoutModel].filter(Boolean).join(' · ')
  }
  return <div className={'dr-layout-status'+(failed?' is-partial':'')}>
    <span role="status" title={receipt}>{message}</span>
    {(paused || ready) && <button className="dr-layout-resume" type="button" onClick={onResume}>{paused?t('reader.layout.resume','Resume layout'):t('reader.layout.start','Start layout')}</button>}
    {failed && <details className="dr-layout-errors">
      <summary>{t('reader.layout.details','Failure details ({count})',{count:content.visionLayoutErrors.length})}</summary>
      <ul>{content.visionLayoutErrors.map((error,i)=><li key={i}><strong>{failureLocation(error,t)} · {stages[error.stage]??(local?stages.mineru:stages.vision)}</strong>
        <div>{error.message}</div></li>)}</ul>
    </details>}
  </div>
}
