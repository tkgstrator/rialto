/**
 * What an upstream failure means for the account it happened on.
 *
 * Accepts whatever a vendor SDK, fetch or a CLI harness threw, and reads it
 * structurally: the AI SDK, `openai` and `@google/genai` each have their own
 * error classes, and only `status` / `statusCode` and headers are common.
 */
import dayjs from '@/lib/dayjs'

export type AccountErrorKind =
  /** Over a rate limit or out of quota: rest the account, try the next. */
  | 'rate_limit'
  /** The credential was refused: the account needs a new sign-in. */
  | 'auth'
  /** The credential works but may not do this: try the next account. */
  | 'forbidden'
  /** The upstream is failing or unreachable: try the next account. */
  | 'upstream'
  /** The request itself is wrong; every account would refuse it. */
  | 'request'
  /** The client went away; there is nobody left to answer. */
  | 'aborted'
  | 'unknown'

export interface AccountErrorInfo {
  kind: AccountErrorKind
  status: number | undefined
  /** How long the upstream asked to be left alone. */
  retryAfterMs: number | undefined
}

const RETRYABLE: ReadonlySet<AccountErrorKind> = new Set(['rate_limit', 'auth', 'forbidden', 'upstream'])

const NETWORK_CODES: ReadonlySet<string> = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
  // Bun's fetch
  'ConnectionClosed',
  'ConnectionRefused',
  'FailedToOpenSocket'
])

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/**
 * The error followed by what it wraps. SDK retry helpers and fetch both put
 * the informative error one or two levels down.
 */
const unwrap = (error: unknown, depth = 4): Record<string, unknown>[] => {
  if (!isRecord(error) || depth === 0) return []
  const inner = error.lastError === undefined ? error.cause : error.lastError
  return [error, ...unwrap(inner, depth - 1)]
}

const statusOf = (error: Record<string, unknown>): number | undefined =>
  [error.statusCode, error.status].find(
    (value): value is number => typeof value === 'number' && value >= 400 && value <= 599
  )

const headerOf = (error: Record<string, unknown>, name: string): string | undefined => {
  const headers = error.responseHeaders === undefined ? error.headers : error.responseHeaders
  if (headers instanceof Headers) {
    const value = headers.get(name)
    return value === null ? undefined : value
  }
  if (!isRecord(headers)) return undefined
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name)
  return entry !== undefined && typeof entry[1] === 'string' ? entry[1] : undefined
}

const nonNegative = (value: number): number | undefined => (Number.isFinite(value) && value >= 0 ? value : undefined)

/** `retry-after` is either seconds or an HTTP date. */
const retryAfterOf = (error: Record<string, unknown>, nowMs: number): number | undefined => {
  const inMs = headerOf(error, 'retry-after-ms')
  if (inMs !== undefined && inMs.trim().length > 0) return nonNegative(Number(inMs))
  const raw = headerOf(error, 'retry-after')
  if (raw === undefined || raw.trim().length === 0) return undefined
  const seconds = Number(raw)
  return Number.isFinite(seconds) ? nonNegative(seconds * 1000) : nonNegative(dayjs(raw).valueOf() - nowMs)
}

// Some vendors report bad keys or exhausted credit as HTTP 400.
const BAD_REQUEST_AUTH = /api key not valid|api_key_invalid|invalid_api_key|invalid api key|account is not active/i
const BAD_REQUEST_QUOTA = /credit balance is too low|insufficient_quota|insufficient credit|billing hard limit/i

const textOf = (value: unknown, depth = 2): string[] => {
  if (typeof value === 'string') return [value]
  if (!isRecord(value) || depth === 0) return []
  return [value.message, value.responseBody, value.code, value.error, value.body].flatMap((field) =>
    textOf(field, depth - 1)
  )
}

const kindOfBadRequest = (chain: Record<string, unknown>[]): AccountErrorKind => {
  const detail = chain.flatMap((error) => textOf(error)).join('\n')
  if (BAD_REQUEST_AUTH.test(detail)) return 'auth'
  if (BAD_REQUEST_QUOTA.test(detail)) return 'rate_limit'
  return 'request'
}

const kindOfStatus = (status: number, chain: Record<string, unknown>[]): AccountErrorKind => {
  if (status === 401) return 'auth'
  if (status === 403) return 'forbidden'
  // 402: the account is out of credit, which is a quota like any other.
  if (status === 402 || status === 429) return 'rate_limit'
  if (status === 408 || status === 425 || status >= 500) return 'upstream'
  if (status === 400) return kindOfBadRequest(chain)
  return 'request'
}

const kindWithoutStatus = (chain: Record<string, unknown>[]): AccountErrorKind => {
  const names = chain.map((error) => error.name)
  // Checked first: AbortSignal.timeout() is ours and says the upstream was
  // too slow, while a bare AbortError is the client hanging up.
  if (names.includes('TimeoutError')) return 'upstream'
  if (names.includes('AbortError')) return 'aborted'
  const unreachable = chain.some(
    (error) =>
      (typeof error.code === 'string' && NETWORK_CODES.has(error.code)) ||
      (error.name === 'TypeError' && error.message === 'fetch failed')
  )
  return unreachable ? 'upstream' : 'unknown'
}

export const classifyAccountError = (error: unknown, nowMs: number = dayjs().valueOf()): AccountErrorInfo => {
  const chain = unwrap(error)
  const source = chain.find((candidate) => statusOf(candidate) !== undefined)
  const status = source === undefined ? undefined : statusOf(source)
  if (source === undefined || status === undefined) {
    return { kind: kindWithoutStatus(chain), status: undefined, retryAfterMs: undefined }
  }
  return { kind: kindOfStatus(status, chain), status, retryAfterMs: retryAfterOf(source, nowMs) }
}

/**
 * Whether another account might succeed where this one failed. An error
 * nobody recognises is not retried: it is most likely a bug here, and
 * repeating it across every account would hide that and cool them all down.
 */
export const isRetryableError = (error: unknown): boolean => RETRYABLE.has(classifyAccountError(error).kind)
