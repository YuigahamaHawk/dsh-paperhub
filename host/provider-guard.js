import { isModelPaused, modelFailureCode, modelFailureMessage } from '../shared/model-failures.js'
import { ReaderError } from './util.js'

const AUTH_THRESHOLD = 3
const PAUSE_MS = 60_000

// DSH's current-model route and its pinned account route can refer to the same
// provider. Do not use a task name, document id, model label or secret as a key.
function scope(route) {
  if (route.kind === 'dsh') return 'dsh:' + route.provider
  return JSON.stringify([route.kind, route.providerId, route.baseURL ?? route.scope])
}

function failure(code) {
  return new ReaderError(code, modelFailureMessage(code))
}

/** One in-memory circuit per actual provider in this host, shared by all documents. */
export class ProviderGuard {
  #states = new Map()
  constructor(now = Date.now) { this.now = now }

  resume(route) {
    const key = scope(route)
    if (!this.#states.get(key)?.paused) return false
    return this.#states.delete(key)
  }

  pausedCode(route) {
    const state = this.#states.get(scope(route))
    return state?.paused && this.now() < state.until ? state.paused : ''
  }

  check(route) {
    const code = this.pausedCode(route)
    if (code) throw failure(code)
  }

  async run(route, signal, send) {
    const key = scope(route)
    this.check(route)
    let state = this.#states.get(key)
    if (!state || state.paused || state.until <= this.now()) {
      state = { consecutive: 0, until: Infinity }
      this.#states.set(key, state)
    }
    try {
      const result = await send()
      state.consecutive = 0
      return result
    } catch (error) {
      if (signal?.aborted || error?.code === 'aborted' || error?.name === 'AbortError') throw error
      let code = modelFailureCode(error)
      if (code === 'model-auth' || code === 'model-rate-transient') {
        state.consecutive = code === state.last ? state.consecutive + 1 : 1
        state.last = code
        state.until = this.now() + PAUSE_MS
        if (code === 'model-auth' && state.consecutive >= AUTH_THRESHOLD) code = 'model-auth-paused'
        if (code === 'model-rate-transient' && state.consecutive >= 2) code = 'model-rate-limit'
      } else {
        state.consecutive = 0
      }
      // Replace, rather than mutate, the record. A late completion from a
      // concurrent request cannot reopen or re-pause a manually resumed route.
      if (isModelPaused(code) && this.#states.get(key) === state) {
        this.#states.set(key, { paused: code, until: this.now() + PAUSE_MS })
      }
      if (error?.code === 'model-timeout' || error?.code === 'model-idle-timeout') throw error
      if (modelFailureMessage(code)) throw failure(code)
      throw error
    }
  }
}
