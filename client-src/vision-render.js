// Rasterize requested PDF pages one at a time. The caller controls how many
// resulting images can be in flight to the visual model.

import { loadPdfjs, renderPdfPage, PDF_ENGINE_VERSION } from './pdf-engine.js'
import { pageInk } from './figure-geometry.js'
import { readNativeCaptionLabels } from './pdf-caption-labels.js'

function pdfAssets(api) {
  return {
    moduleUrl: api.assetUrl('pdf/pdf.mjs'),
    workerUrl: api.assetUrl('pdf/pdf.worker.mjs'),
    cMapUrl: api.assetUrl('pdf/cmaps/'),
    standardFontDataUrl: api.assetUrl('pdf/standard_fonts/'),
  }
}

/** Every page is eligible, including pages without extracted text or assets. */
export function visionPageNumbers(content, limit = Infinity) {
  const pages = Array.isArray(content?.pages) ? content.pages : []
  const picked = []
  for (const page of pages) {
    picked.push(Number(page.n))
  }
  return [...new Set(picked)].sort((a, b) => a - b).slice(0, Math.max(1, limit))
}

export function candidatesForPage(page) {
  const blocks = page?.sourceBlocks ?? page?.visionSourceBlocks ?? page?.blocks ?? []
  return blocks
    .filter((block) => block !== null && typeof block === 'object' && typeof block.id === 'string')
    .map((block) => ({
      id: block.id,
      kind: typeof block.kind === 'string' ? block.kind : 'paragraph',
      bbox: (block.sourceRect ?? block.rect) !== undefined && (block.sourceRect ?? block.rect) !== null
        ? [Number((block.sourceRect ?? block.rect).x) || 0, Number((block.sourceRect ?? block.rect).y) || 0, (Number((block.sourceRect ?? block.rect).x) || 0) + (Number((block.sourceRect ?? block.rect).w) || 0), (Number((block.sourceRect ?? block.rect).y) || 0) + (Number((block.sourceRect ?? block.rect).h) || 0)]
        : undefined,
      text: typeof block.text === 'string' ? block.text : '',
    }))
}

/**
 * @returns {Promise<Array<{n:number,imageBase64:string,width:number,height:number,pageCount:number,candidates:Array}>>}
 */
export async function renderVisionPages({ api, docId, content, limit = Infinity, pageNumbers, signal, onPage, onPageError, shouldStop, captureInk = false, onProgress = () => undefined }) {
  const numbers = pageNumbers ?? visionPageNumbers(content, limit)
  const pages = []
  await forRenderedPages({ api, docId, numbers, signal, shouldStop }, async (n, canvas, pdf, index, started, pdfPage) => {
    const source = pdfjsPage(content, n)
    const previous = source.sourceBlocks ?? source.visionSourceBlocks ?? source.blocks
    const blocks = await readNativeCaptionLabels(source, pdfPage).catch(() => previous)
    const recovered = blocks === previous ? undefined : blocks
    const payload = {
      n,
      renderVersion: PDF_ENGINE_VERSION,
      imageBase64: canvas.toDataURL('image/jpeg', 0.88).replace(/^data:image\/jpeg;base64,/, ''),
      width: canvas.width,
      height: canvas.height,
      pageCount: Number(content?.pageCount) || pdf.numPages,
      candidates: candidatesForPage(recovered ? { sourceBlocks: recovered } : source),
    }
    const ink=captureInk ? pageInk(canvas) : undefined
    if (onPage) await onPage(payload, ink, Math.round(performance.now()-started), recovered)
    else pages.push(payload)
    onProgress({ done: index + 1, total: numbers.length, page: n })
  }, onPageError)
  return pages
}

export async function renderLayoutInkPages({ api, docId, pageNumbers, signal, onPage }) {
  await forRenderedPages({ api, docId, numbers: pageNumbers, signal }, (n, canvas) => onPage(n, pageInk(canvas)))
}

async function withOriginalPdf({ api, docId, signal }, visit) {
  const response = await fetch(api.fileUrl(docId, 'original'), { signal })
  if (!response.ok) throw new Error(`Could not load original PDF (HTTP ${response.status})`)
  const buffer = await response.arrayBuffer()
  const assets = pdfAssets(api)
  const pdfjs = await loadPdfjs(assets)
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(buffer), cMapUrl: assets.cMapUrl, cMapPacked: true, standardFontDataUrl: assets.standardFontDataUrl }).promise
  try {
    return await visit(pdf)
  } finally {
    await pdf.destroy()
  }
}

// Existing documents may lack standalone labels in their immutable source.
// Read just the claimed pages' native text layer. No vision render or OCR.
export async function recoverPrintedLabels({ api, docId, pages, signal }) {
  const restored = new Map()
  if (!pages.length) return restored
  await withOriginalPdf({ api, docId, signal }, async pdf => {
    for (const page of pages) {
      if (signal?.aborted) throw new Error('Layout cancelled')
      let pdfPage
      try {
        pdfPage = await pdf.getPage(page.n)
        const blocks = await readNativeCaptionLabels(page, pdfPage)
        if (blocks !== (page.sourceBlocks ?? page.visionSourceBlocks ?? page.blocks)) restored.set(page.n, blocks)
      } catch (error) {
        if (signal?.aborted) throw error
        // Other pages can still recover. This page retains its original sources.
      } finally { pdfPage?.cleanup() }
    }
  })
  return restored
}

async function forRenderedPages({ api, docId, numbers, signal, shouldStop }, visit, onPageError) {
  if (!numbers.length) return
  await withOriginalPdf({ api, docId, signal }, async pdf => {
    for (const [index, n] of numbers.entries()) {
      if (signal?.aborted) throw new Error('Layout cancelled')
      if (shouldStop?.()) break
      let page, rendered
      const started=performance.now()
      try {
        page = await pdf.getPage(n)
        const base = page.getViewport({ scale: 1 })
        rendered = await renderPdfPage(pdf, n, { scale: Math.min(2, 1500 / base.height), dpr: 1, signal })
        await visit(n, rendered.canvas, pdf, index, started, page)
      } catch (error) {
        if (!onPageError || signal?.aborted) throw error
        onPageError(n, error)
      } finally {
        page?.cleanup()
        if (rendered) rendered.canvas.width = rendered.canvas.height = 1
      }
    }
  })
}

function pdfjsPage(content, n) {
  return (Array.isArray(content?.pages) ? content.pages : []).find((page) => Number(page?.n) === Number(n)) ?? { n, blocks: [] }
}
