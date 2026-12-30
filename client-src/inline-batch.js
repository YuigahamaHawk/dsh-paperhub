import { isModelPaused, modelFailureMessage } from '../shared/model-failures.js'

// A batch is always started by the reader. Release a previous pause at most
// once, before opening the PDF. Never reset a provider between paragraphs.
export async function runInlineBatch({ blocks, entries, signal, resume, openPdf, run, onProgress, t }) {
  const result = { total: blocks.length, processed: 0, partial: 0, failed: 0, error: '' }
  if (!blocks.length || signal.aborted) return result
  onProgress({ ...result })
  let sharedPdf
  try {
    if (blocks.some(block => isModelPaused(entries[block.id]?.errorCode))) {
      await resume()
      signal.throwIfAborted()
    }
    sharedPdf = await openPdf()
    for (const block of blocks) {
      if (signal.aborted) break
      const outcome = await run(block, false, { sharedPdf, signal })
      if (signal.aborted || !outcome) break
      result.processed++
      if (!outcome.ok) result.failed++
      else if (outcome.partial) result.partial++
      onProgress({ ...result })
      if (isModelPaused(outcome.code)) {
        result.error = t('inline.batchPaused', 'Inline math paused after {processed} of {total} passages. {reason} Run the batch again to continue.',
          { processed: result.processed, total: result.total, reason: modelFailureMessage(outcome.code, t) })
        break
      }
      if (['model-not-configured', 'model-unavailable', 'vision-unsupported', 'vision-unavailable', 'unauthorized', 'network'].includes(outcome.code)) {
        result.error = outcome.message
        break
      }
    }
  } catch (error) {
    if (!signal.aborted) result.error = String(error?.message ?? error)
  } finally {
    try { await sharedPdf?.destroy() } catch { /* the batch is already finished */ }
  }
  return result
}
