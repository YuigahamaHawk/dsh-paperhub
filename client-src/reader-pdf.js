import { openPdfUrl } from './pdf-engine.js'

function pdfAssetsFor(api) {
  const asset = api.assetUrl ?? (relative => '/dsh-reader-assets/' + relative)
  return {
    moduleUrl: asset('pdf/pdf.mjs'), workerUrl: asset('pdf/pdf.worker.mjs'),
    cMapUrl: asset('pdf/cmaps/'), standardFontDataUrl: asset('pdf/standard_fonts/'),
  }
}

/** Read-only views share one pdf.js worker per original, scoped to the current reader API. */
export function createReadingPdfPool(open) {
  const scopes = new WeakMap()
  return async function acquire(api, docId) {
    if (!scopes.has(api)) scopes.set(api, new Map())
    const documents = scopes.get(api)
    let entry = documents.get(docId)
    if (!entry) {
      entry = { opening: open(api.fileUrl(docId, 'original'), pdfAssetsFor(api)), users: 0 }
      documents.set(docId, entry)
    }
    entry.users++
    try {
      const handle = await entry.opening
      let released = false
      return {
        pdf: handle.pdf, mod: handle.mod,
        release() {
          if (released) return
          released = true
          if (--entry.users !== 0) return
          // The new view can acquire the old view's handle during the same React commit.
          queueMicrotask(() => {
            if (entry.users || documents.get(docId) !== entry) return
            documents.delete(docId)
            handle.destroy().catch(() => undefined)
          })
        },
      }
    } catch (error) {
      if (documents.get(docId) === entry) documents.delete(docId)
      throw error
    }
  }
}

export const acquireReadingPdf = createReadingPdfPool(openPdfUrl)
