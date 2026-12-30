// These codes cross the JSON/SSE boundary. Prefer them to the legacy text matcher:
// an upstream gateway can wrap a real 401 in a local HTTP 400 or 502 response.
const messages = {
  'model-auth': ['ai.failure.auth', 'Model authentication failed. Check your sign-in or API key.'],
  'model-auth-paused': ['ai.failure.authPaused', 'Requests paused after repeated authentication failures. Check your sign-in or authorization and retry.'],
  'model-quota': ['ai.failure.quota', 'Requests paused. Check your remaining credits or choose a different provider.'],
  'model-rate-transient': ['ai.failure.transientRate', 'The model service is temporarily rate limited. Try again shortly.'],
  'model-rate-limit': ['ai.failure.rate', 'Requests paused due to a rate limit. Try again later.'],
  'model-network': ['ai.failure.network', 'Network error contacting the model service. Check your connection and try again.'],
  'model-timeout': ['ai.failure.timeout', 'The model service timed out. Try again later.'],
}

export function modelFailureCode(error) {
  const code = String(typeof error === 'string' && Object.hasOwn(messages, error) ? error : error?.code ?? '')
  if (Object.hasOwn(messages, code)) return code
  if (code === 'translation-rate-limit') return 'model-rate-limit'
  if (code === 'translation-network') return 'model-network'
  if (code === 'translation-timeout') return 'model-timeout'
  if (code === 'model-idle-timeout') return 'model-timeout'
  // Reader authentication, cancellation and layout contract errors are unrelated to model credentials.
  if (['unauthorized', 'aborted', 'network', 'invalid-paragraph-review'].includes(code) || /^(?:vision-|layout-|inline-|translate-|study-)/.test(code)) return code
  const message = String(error?.message ?? error?.error ?? error ?? '').slice(0, 4096)
  const statuses = new Set([Number(error?.status ?? error?.statusCode), Number(code)])
  for (const match of message.matchAll(/(?:^\s*|\b(?:http(?:\/\d(?:\.\d)?)?|status(?:code)?)["'\s:=]+)(401|402|429)\b/gi)) {
    statuses.add(Number(match[1]))
  }
  const info = [code, error?.kind, error?.type, error?.cause?.code, message].join(' ')
  const kind = String(error?.kind ?? code).toLowerCase()
  if (statuses.has(401) || kind === 'auth' || /\b(?:401 authorization required|unauthorized|unauthenticated|gateway[_-]auth|session[_-]dead|credential[_-]rejected|invalid[_ -]api[_ -]key|authentication[_ -](?:failed|error|required)|sign[_ -]?in required|12153)\b|鉴权失败|认证失败|网关认证拒绝|登录(?:已)?失效|密钥无效/i.test(info)) return 'model-auth'
  // WorkBuddy 6004 is a temporary limit even when an older connector labels it quota_exceeded.
  if (/\b(?:6004|soft[_-]rate)\b/i.test(info)) return 'model-rate-limit'
  if (statuses.has(402) || kind === 'quota' || /\b(?:14018|hard[_-]credit|insufficient[_ -](?:quota|balance|credits?)|quota[_ -](?:exceeded|exhausted)|credits? exhausted|payment required)\b|(?:积分|余额|额度)(?:已)?(?:不足|耗尽|用尽|用完)/i.test(info)) return 'model-quota'
  if (statuses.has(429) || /\b(?:rate[_ -]?limit(?:ed|ing|[_ -]exceeded)?|too many requests|rate_limit_error)\b|限流|请求过于频繁/i.test(info)) {
    const waitMs = error?.retryAfterMs ?? 1000 * Number(info.match(/retry-after:\s*(\d+)/i)?.[1] ?? 0)
    return waitMs > 5000 ? 'model-rate-limit' : 'model-rate-transient'
  }
  if (/\b(?:fetch failed|failed to fetch|network error|networkerror|econnreset|econnrefused|enotfound|eai_again|und_err_socket)\b|网络连接失败/i.test(info)) return 'model-network'
  if (/\b(?:etimedout|timed out|request timeout)\b/i.test(info)) return 'model-timeout'
  return code
}

export function isModelPaused(error) {
  return ['model-auth-paused', 'model-quota', 'model-rate-limit'].includes(modelFailureCode(error))
}

export function modelFailureMessage(error, t = (_key, fallback) => fallback) {
  const code = modelFailureCode(error)
  return Object.hasOwn(messages, code) ? t(...messages[code]) : ''
}
