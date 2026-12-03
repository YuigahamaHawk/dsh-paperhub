// Rasterize requested PDF pages one at a time. The caller controls how many
// resulting images can be in flight to the visual model.

import { loadPdfjs, renderPdfPage } from './pdf-engine.js'
import { pageInk } from './figure-geometry.js'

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
export async function renderVisionPages({ api, docId, content, limit = Infinity, pageNumbers, signal, onPage, onPageError, captureInk = false, onProgress = () => undefined }) {
  const numbers = pageNumbers ?? visionPageNumbers(content, limit)
  const pages = []
  await forRenderedPages({ api, docId, numbers, signal }, async (n, canvas, pdf, index, started) => {
    const payload = {
      n,
      imageBase64: canvas.toDataURL('image/jpeg', 0.88).replace(/^data:image\/jpeg;base64,/, ''),
      width: canvas.width,
      height: canvas.height,
      pageCount: Number(content?.pageCount) || pdf.numPages,
      candidates: candidatesForPage(pdfjsPage(content, n)),
    }
    const ink=captureInk ? pageInk(canvas) : undefined
    if (onPage) await onPage(payload, ink, Math.round(performance.now()-started))
    else pages.push(payload)
    onProgress({ done: index + 1, total: numbers.length, page: n })
  }, onPageError)
  return pages
}

export async function renderLayoutInkPages({ api, docId, pageNumbers, signal, onPage }) {
  await forRenderedPages({ api, docId, numbers: pageNumbers, signal }, (n, canvas) => onPage(n, pageInk(canvas)))
}

async function forRenderedPages({ api, docId, numbers, signal }, visit, onPageError) {
  if (!numbers.length) return
  const response = await fetch(api.fileUrl(docId, 'original'), { signal })
  if (!response.ok) throw new Error(`Could not load original PDF (HTTP ${response.status})`)
  const buffer = await response.arrayBuffer()
  const assets = pdfAssets(api)
  const pdfjs = await loadPdfjs(assets)
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(buffer), cMapUrl: assets.cMapUrl, cMapPacked: true, standardFontDataUrl: assets.standardFontDataUrl }).promise
  try {
    for (const [index, n] of numbers.entries()) {
      if (signal?.aborted) throw new Error('Layout cancelled')
      let page, rendered
      const started=performance.now()
      try {
        page = await pdf.getPage(n)
        const base = page.getViewport({ scale: 1 })
        rendered = await renderPdfPage(pdf, n, { scale: Math.min(2, 1500 / base.height), dpr: 1, signal })
        await visit(n, rendered.canvas, pdf, index, started)
      } catch (error) {
        if (!onPageError || signal?.aborted) throw error
        onPageError(n, error)
      } finally {
        page?.cleanup()
        if (rendered) rendered.canvas.width = rendered.canvas.height = 1
      }
    }
  } finally {
    await pdf.destroy()
  }
}

function pdfjsPage(content, n) {
  return (Array.isArray(content?.pages) ? content.pages : []).find((page) => Number(page?.n) === Number(n)) ?? { n, blocks: [] }
}
