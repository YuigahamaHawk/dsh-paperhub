import { CONTENT_REVISION } from './content-revision.js'

// Keep only recently used parsed bodies, never a mounted tree, PDF handle,
// annotations or chat state. The budget counts serialized bytes, not JS heap.
export function createTabContentCache({ limit = 4, budget = 64 * 1024 * 1024 } = {}) {
  const entries = new Map()
  let bytes = 0
  function drop(id) {
    const entry = entries.get(id)
    if (!entry) return
    bytes -= entry.size
    entries.delete(id)
  }
  return {
    drop,
    retain(ids) {
      for (const id of entries.keys()) if (!ids.includes(id)) drop(id)
    },
    async read(api, id) {
      const previous = entries.get(id)
      const ifRevision = previous?.revision ?? ''
      const result = await api.rpc('library.get', { id, ifRevision })
      if (!result.unchanged) return result
      // The request holds its own reference across eviction. Never attach a
      // body to the wrong tab or use a revision changed by a concurrent save.
      if (previous && result.doc?.id === id && result.revision === ifRevision &&
          previous.content[CONTENT_REVISION] === ifRevision) {
        return { doc: result.doc, content: previous.content, revision: ifRevision, contentBytes: previous.size }
      }
      return api.rpc('library.get', { id })
    },
    // Called only after the app has checked the open sequence. A late response
    // for a closed tab must not repopulate the cache or evict the active tab.
    remember(id, { doc, content, revision, contentBytes: size }) {
      drop(id)
      if (doc?.id !== id || !revision || content?.[CONTENT_REVISION] !== revision ||
          !Number.isSafeInteger(size) || size <= 0 || size > budget || limit < 1) return
      while (entries.size >= limit || bytes + size > budget) drop(entries.keys().next().value)
      entries.set(id, {content, revision, size})
      bytes += size
    },
  }
}
