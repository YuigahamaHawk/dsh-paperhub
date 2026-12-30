import React from 'react'
import { loadPdfjs, renderPdfPage } from './pdf-engine.js'
import { protectInlineMath, translatedMathSegments, hasInlineMathGaps, inlineTokenTotal, inlineMathBatchBlocks, isInlineMathParagraph } from '../shared/inline-math.js'
import { readerMathMarkup } from './inline-typography.js'
import { paragraphCropPlan } from '../shared/inline-math-crops.js'
import { readInlineRecord } from '../shared/inline-math-record.js'
import { IconRefresh, IconSpark, IconCheck, Spinner } from './icons.jsx'
import { MenuItem } from './ui.jsx'
import { indexInlineRecords, inlineRecordUpdates } from '../shared/parser-inline.js'
import { isModelPaused, modelFailureCode, modelFailureMessage } from '../shared/model-failures.js'
import { useApp } from './store.jsx'
import { runInlineBatch } from './inline-batch.js'

const h = React.createElement

async function openInlinePdf(api, docId, signal) {
  const assets = { moduleUrl: api.assetUrl('pdf/pdf.mjs'), workerUrl: api.assetUrl('pdf/pdf.worker.mjs'), cMapUrl: api.assetUrl('pdf/cmaps/'), standardFontDataUrl: api.assetUrl('pdf/standard_fonts/') }
  const pdfjs = await loadPdfjs(assets)
  const response = await fetch(api.fileUrl(docId, 'original'), { signal })
  if (!response.ok) throw new Error(`PDF request failed (HTTP ${response.status})`)
  const bytes = await response.arrayBuffer()
  return pdfjs.getDocument({ data: new Uint8Array(bytes), cMapUrl: assets.cMapUrl, cMapPacked: true, standardFontDataUrl: assets.standardFontDataUrl }).promise
}

export async function renderParagraphImages({ api, docId, content, block, signal, sharedPdf, focusRecord }) {
  const {locations} = paragraphCropPlan(content,block,focusRecord)
  if (!locations.length || locations.length > 4) throw new Error('无法定位本段的原版区域，或本段超过4页')
  const pdf = sharedPdf ?? await openInlinePdf(api, docId, signal)
  const images = []
  let canvas, renderedPage
  try {
    for (const location of locations) {
      if (signal?.aborted) throw new Error('cancelled')
      if(location.page!==renderedPage) {
        if(canvas)canvas.width=canvas.height=1
        canvas=(await renderPdfPage(pdf, location.page, { scale: 2.5, dpr: 1, signal })).canvas
        renderedPage=location.page
      }
      const { x, y, w, h } = location.rect
      const crop = document.createElement('canvas')
      crop.width = Math.max(1, Math.ceil(canvas.width * w)); crop.height = Math.max(1, Math.ceil(canvas.height * h))
      const ctx = crop.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, crop.width, crop.height)
      ctx.drawImage(canvas, canvas.width * x, canvas.height * y, canvas.width * w, canvas.height * h, 0, 0, crop.width, crop.height)
      images.push({ ...location, imageBase64: crop.toDataURL('image/jpeg', 0.92).split(',')[1] })
      crop.width = crop.height = 1
    }
  } finally {
    if(canvas)canvas.width=canvas.height=1
    if (!sharedPdf) await pdf.destroy()
  }
  return images
}

export function useInlineMath({ api, doc, content, settings, onLayout, session }) {
  const { t } = useApp()
  // Use the same entries for first paint and the effect. Replacing them with
  // identical copies forces a second translation index and cache lookup.
  const initial = React.useMemo(() => {
    const index = indexInlineRecords(content)
    const entries = {}
    for (const [id, record] of Object.entries(index.parser)) entries[id] = { record, cached: true, parserSeed: true }
    for (const [id, entry] of Object.entries(session?.inlineEntries ?? {})) {
      // A new layout may improve a formula without changing the paragraph text.
      if (entry.parserSeed) continue
      const block = index.byId.get(id)
      if (!block) continue
      const record = entry.record && readInlineRecord(entry.record, block.text)
      if (!entry.record || record) entries[id] = { ...entry, record }
    }
    return { index, entries }
  }, [doc?.id, !!content, content?.visionLayoutAt, content?.parser?.version])
  const [entries, setEntries] = React.useState(initial.entries)
  const [ready, setReady] = React.useState(false)
  const [batch, setBatch] = React.useState(null)
  const batchRun = React.useRef(null)
  const controllers = React.useRef(new Map()), epoch = React.useRef(0)
  const snapshot = React.useRef(null); snapshot.current = { content, settings, entries, ready }
  React.useEffect(() => {
    const generation = ++epoch.current
    setReady(false)
    setBatch(null)
    setEntries(initial.entries)
    if (doc?.format === 'pdf' && content) api.rpc('inline.list', { id: doc.id, storedOnly: true }).then(result => {
      if (generation !== epoch.current) return
      const index = snapshot.current.content === content ? initial.index : indexInlineRecords(snapshot.current.content)
      const updates = Object.entries(inlineRecordUpdates(index, result.blocks, result.storedOnly === true))
      if (!updates.length) return
      setEntries(current => {
        let next = current
        for (const [id, record] of updates) {
          // A toggle or manual run may already have changed this block while loading.
          if (current[id] !== initial.entries[id] || current[id]?.pending) continue
          if (next === current) next = { ...current }
          next[id] = { record, cached: true }
        }
        return next
      })
    }).catch(() => {}).finally(() => { if (generation === epoch.current) setReady(true) })
    return () => {
      epoch.current++
      batchRun.current?.abort()
      batchRun.current = null
      for (const c of controllers.current.values()) c.abort()
      controllers.current.clear()
      if (session?.inlineEntries) {
        session.inlineEntries = Object.fromEntries(Object.entries(session.inlineEntries)
          .filter(([, entry]) => !entry.parserSeed)
          .map(([id, entry]) => [id, entry.pending ? { ...entry, pending: false } : entry]))
      }
    }
  }, [api, doc?.id, doc?.format, initial])
  React.useEffect(() => { onLayout?.() }, [entries, onLayout])
  React.useEffect(()=>{if(session)session.inlineEntries=entries},[session,entries])

  const run = React.useCallback(async (block, force = false, { sharedPdf, signal } = {}) => {
    if (signal?.aborted || (batchRun.current && !signal) || controllers.current.size >= 2 || controllers.current.has(block.id)) return null
    const controller = new AbortController(), generation = epoch.current
    const abort = () => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    controllers.current.set(block.id, controller)
    setEntries(current => ({ ...current, [block.id]: { ...current[block.id], pending: true, error: '' } }))
    let requestingModel = false
    try {
      const { content, settings, entries } = snapshot.current
      const modelRef = settings.ai.active?.vision
      if (!sharedPdf && isModelPaused(entries[block.id]?.errorCode)) {
        await api.rpc('ai.resumeProvider', { task: 'vision', modelRef }, { signal: controller.signal })
        controller.signal.throwIfAborted()
      }
      const focusGaps=!!sharedPdf && !force
      const images = await renderParagraphImages({ api, docId: doc.id, content, block, signal: controller.signal, sharedPdf, focusRecord:focusGaps?entries[block.id]?.record:null })
      controller.signal.throwIfAborted()
      requestingModel = true
      const result = await api.stream('ai.inlineMath', { docId: doc.id, blockId: block.id, source: block.text, images, force, focusGaps, modelRef }, {}, controller.signal)
      if (generation !== epoch.current || controller.signal.aborted) return null
      setEntries(current => ({ ...current, [block.id]: { record: result.record, cached: result.cached, pending: false } }))
      return { ok: true, partial: hasInlineMathGaps(result.record) }
    } catch (error) {
      const code = requestingModel ? modelFailureCode(error) : error?.code
      const message = String(error?.message ?? error)
      if (generation === epoch.current) setEntries(current => ({ ...current, [block.id]: { ...current[block.id], pending: false, error: controller.signal.aborted ? '' : message, errorCode: code, failedRequest: controller.signal.aborted ? null : error?.request } }))
      return controller.signal.aborted ? null : { ok: false, code, message }
    } finally {
      signal?.removeEventListener('abort', abort)
      if (controllers.current.get(block.id) === controller) controllers.current.delete(block.id)
      if (controller.signal.aborted && generation === epoch.current) {
        setEntries(current => current[block.id]?.pending ? { ...current, [block.id]: { ...current[block.id], pending: false } } : current)
      }
    }
  }, [api, doc?.id])
  const runBatch = React.useCallback(async () => {
    const { content, entries, ready, settings } = snapshot.current
    if (doc?.format !== 'pdf' || !ready || batchRun.current || controllers.current.size) return null
    const blocks = inlineMathBatchBlocks(content, entries)
    const controller = new AbortController(), generation = epoch.current
    batchRun.current = controller
    try {
      const result = await runInlineBatch({
        blocks, entries, signal: controller.signal, run, onProgress: setBatch, t,
        resume: () => api.rpc('ai.resumeProvider', { task: 'vision', modelRef: settings.ai.active?.vision }, { signal: controller.signal }),
        openPdf: () => openInlinePdf(api, doc.id, controller.signal),
      })
      return generation === epoch.current && !controller.signal.aborted ? result : null
    } finally {
      if (batchRun.current === controller) {
        batchRun.current = null
        setBatch(null)
      }
    }
  }, [api, doc?.id, doc?.format, run, t])
  const toggle = React.useCallback(async (block, enabled) => {
    const generation = epoch.current
    try {
      const result = await api.rpc('inline.enabled', { id: doc.id, blockId: block.id, enabled })
      if (generation !== epoch.current) return
      setEntries(current => ({ ...current, [block.id]: { ...current[block.id], record: result.record, parserSeed: false } }))
    } catch (error) { if (generation === epoch.current) setEntries(current => ({ ...current, [block.id]: { ...current[block.id], error: String(error.message) } })) }
  }, [api, doc?.id])
  return { entries, run, toggle, ready, batch, runBatch, cancelBatch: () => batchRun.current?.abort(),
    busy: batch ? 2 : Object.values(entries).filter(entry => entry.pending).length,
    cancel: id => controllers.current.get(id)?.abort(),
    available: block => doc?.format === 'pdf' && isInlineMathParagraph(block),
    record: block => { const r = entries[block.id]?.record; return r?.enabled && r.source === block.text ? r : null },
  }
}

export function inlineTranslationBlocks(blocks, entries) {
  return blocks.map(block => {
    if (!block) return block
    const record = entries[block.id]?.record
    return record?.enabled && record.source === block.text && record.maths ? { ...block, text: protectInlineMath(record) } : block
  })
}

export function InlineMathText({ segments, sourceAnchors = false }) {
  return segments.map((segment, index) => segment.type === 'text' ? segment.text : h('span', {
    key: index, className: 'dr-inline-math', 'data-latex': segment.latex,
    ...(sourceAnchors ? { 'data-math-source': segment.source } : {}),
    title: segment.latex, dangerouslySetInnerHTML: { __html: readerMathMarkup(segment.latex) },
  }))
}

export function InlineTranslation({ text, record }) {
  if (!record?.maths) return text
  const segments = translatedMathSegments(text, record)
  return segments ? h(InlineMathText, { segments, sourceAnchors:true }) : text
}

export function InlineMathTools({ block, service, t }) {
  const [open, setOpen] = React.useState(false)
  const [position, setPosition] = React.useState({})
  const root = React.useRef(null), trigger = React.useRef(null)
  const tooltipId = React.useId()
  React.useEffect(() => {
    if (!open) return
    const closeOutside = event => { if (!root.current?.contains(event.target)) setOpen(false) }
    const close = () => setOpen(false)
    const key = event => { if (event.key === 'Escape') { setOpen(false); trigger.current?.focus() } }
    document.addEventListener('pointerdown', closeOutside, true)
    document.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    window.addEventListener('keydown', key)
    return () => { document.removeEventListener('pointerdown', closeOutside, true); document.removeEventListener('scroll', close, true); window.removeEventListener('resize', close); window.removeEventListener('keydown', key) }
  }, [open])
  if (!service?.available(block)) return null
  const state = service.entries[block.id] ?? {}, record = state.record?.source === block.text ? state.record : null
  const tokens = inlineTokenTotal(record?.request), failedTokens = inlineTokenTotal(state.failedRequest)
  const tokenLabel = value => value === null ? t('inline.noUsage', 'Provider did not return token usage') : `${value.toLocaleString()} tokens`
  const usageLabel=record?.origin?.engine==='mineru'?t('inline.localUsage','MinerU local recognition · no additional model API call'):tokenLabel(tokens)
  const action = t('inline.action', 'Refine inline math')
  const status = state.pending ? t('inline.cancelHint', 'Recognizing… click to cancel')
    : state.error ? t('inline.errorHint', 'Recognition failed; original text kept. Click to retry.')
    : hasInlineMathGaps(record) ? t('inline.partial','Some formulas still need review')
    : record ? t(record.maths ? 'inline.completed' : 'inline.none', record.maths ? 'Completed' : 'No inline math found') : ''
  const errorReason = state.error ? `${t('inline.reason', 'Reason')}: ${modelFailureMessage({ code: state.errorCode }, t) || state.error}` : ''
  const openMenu = () => {
    const rect = trigger.current.getBoundingClientRect(), width = Math.min(280, window.innerWidth - 24)
    setPosition({ position: 'fixed', left: Math.max(12, Math.min(window.innerWidth - width - 12, rect.right - width)), top: Math.max(12, Math.min(window.innerHeight - 210, rect.bottom + 6)), width })
    setOpen(value => !value)
  }
  const click = () => {
    if (state.pending) service.cancel(block.id)
    else if (record) openMenu()
    else service.run(block)
  }
  const operate = callback => { setOpen(false); callback() }
  return h('div', { className: 'dr-inline-tools', ref: root, onMouseDown: event => event.stopPropagation(), 'data-state': state.pending ? 'loading' : state.error ? 'error' : record ? 'done' : 'idle' },
    h('button', { type: 'button', ref: trigger, className: `dr-inline-logo${record?.enabled ? ' is-done' : ''}${state.error ? ' is-error' : ''}`,
      'aria-label': state.pending ? t('inline.cancelLabel', 'Cancel inline math recognition') : action, 'aria-describedby': tooltipId,
      'aria-expanded': record ? open : undefined, 'aria-haspopup': record ? 'menu' : undefined,
      disabled: !record && !state.pending && service.busy >= 2, onClick: click,
      onContextMenu: event => { if (record) { event.preventDefault(); openMenu() } } },
      state.pending ? h(Spinner, { size: 16 }) : h(IconSpark, { size: 17 }),
      record?.enabled && !state.pending && !hasInlineMathGaps(record) ? h(IconCheck, { size: 8, className: 'dr-inline-done-badge' }) : null),
    h('div', { className: 'dr-inline-tooltip', id: tooltipId, role: 'tooltip', 'data-suppressed': open },
      h('strong', null, action), status ? h('div', null, status) : null,
      record ? h('div', null, `${t('inline.savedUsage', 'Saved recognition usage')}: ${usageLabel}`) : null,
      state.error ? h('div', null, `${t('inline.attemptUsage', 'Last attempt')}: ${tokenLabel(failedTokens)}`) : null,
      errorReason ? h('div', { className: 'dr-inline-error-detail' }, errorReason) : null,
      record ? h('div', { className: 'dr-inline-tooltip-note' }, t('inline.menuHint', 'Click for restore or recognition options; reopening uses the saved result.')) : null),
    open ? h('div', { className: 'dr-inline-menu', style: position, role: 'menu' },
      h('div', { className: 'dr-inline-menu-usage' }, `${action} · ${usageLabel}`),
      state.error ? h('div', { className: 'dr-inline-error-detail' }, errorReason) : null,
      h(MenuItem, { onClick: () => operate(() => service.toggle(block, !record.enabled)) }, record.enabled ? t('inline.restore', 'Restore extracted text') : t('inline.enable', 'Use refined formulas')),
      h(MenuItem, { icon: h(IconRefresh, { size: 14 }), disabled: service.busy >= 2, onClick: () => operate(() => service.run(block, true)) }, t('inline.forceMenu', 'Recognize again (uses tokens)')),
    ) : null)
}
