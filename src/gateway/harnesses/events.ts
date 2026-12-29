/**
 * Turning what a CLI prints into canonical events and errors.
 */
import type { CanonicalFinishReason, CanonicalStreamEvent } from '@/core/ir'
import { GatewayError, type GatewayErrorCode } from '@/core/ir'

/** CLIs mix log lines into their JSON output; those come back undefined. */
export const parseJsonLine = (line: string): unknown => {
  if (!line.trimStart().startsWith('{')) return undefined
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

// ----------------------------------------------------------------- blocks

type BlockKind = 'text' | 'reasoning'

export interface BlockWriter {
  /** Adds to the block `key` names, closing any other one that is open. */
  write: (kind: BlockKind, key: string, delta: string) => CanonicalStreamEvent[]
  close: () => CanonicalStreamEvent[]
}

/**
 * Opens a block on its first text rather than when the CLI announces it:
 * Claude announces thinking blocks whose text it then withholds.
 */
export const createBlockWriter = (): BlockWriter => {
  const state: { open: { kind: BlockKind; key: string; id: string } | null; count: number } = { open: null, count: 0 }

  const close = (): CanonicalStreamEvent[] => {
    const { open } = state
    if (open === null) return []
    state.open = null
    return [{ type: `${open.kind}-end`, id: open.id }]
  }

  const start = (kind: BlockKind, key: string): { id: string; events: CanonicalStreamEvent[] } => {
    const { open } = state
    if (open !== null && open.kind === kind && open.key === key) return { id: open.id, events: [] }
    const closing = close()
    const id = `${kind}-${state.count}`
    state.count += 1
    state.open = { kind, key, id }
    return { id, events: [...closing, { type: `${kind}-start`, id }] }
  }

  return {
    write: (kind, key, delta) => {
      if (delta.length === 0) return []
      const { id, events } = start(kind, key)
      return [...events, { type: `${kind}-delta`, id, delta }]
    },
    close
  }
}

export const FINISHED: CanonicalFinishReason = { unified: 'stop', raw: undefined }

// ----------------------------------------------------------------- errors

const MESSAGES = {
  upstream_rate_limited: 'The upstream account is over its usage limit.',
  upstream_auth_failed: 'The upstream account needs a new sign-in.',
  service_unavailable: 'The upstream account cannot serve this request.',
  model_not_found: 'The upstream account does not offer this model.',
  invalid_request: 'The upstream refused the request as invalid.',
  upstream_error: 'The CLI harness could not complete the request.'
} as const satisfies Partial<Record<GatewayErrorCode, string>>

type HarnessErrorCode = keyof typeof MESSAGES

const RATE_LIMITED =
  /rate.?limit|usage limit|hit your .{0,40}limit|limit reached|quota|resource.?exhausted|too many requests|credit balance|out of credits|(?:status|code|error|http)[:\s]+429/i
const AUTH_FAILED =
  /not (?:logged|signed) in|please (?:log|sign) in|(?:log|sign) in again|(?:log ?in|sign ?in) required|failed to authenticate|authentication (?:required|failed)|unauthori[sz]ed|invalid_grant|invalid api[-_ ]?key|incorrect api[-_ ]?key|(?:access |oauth |refresh )?token (?:is |has |was )?(?:been )?(?:expired|invalid|revoked)|(?:expired|revoked) (?:access |oauth |refresh )?token|(?:status|code|error|http)[:\s]+401/i
const FORBIDDEN =
  /permission.?denied|permission_error|forbidden|access denied|not permitted|not authorized to (?:use|access)|(?:status|code|error|http)[:\s]+403/i
const MODEL_MISSING =
  /invalid model|unknown model|model .{0,200}?(?:not (?:found|supported|recognized|available|exist)|does not exist)/i
const BAD_REQUEST = /context (?:window|length)|prompt is too long|too many tokens|invalid_request/i

const codeOfStatus = (status: number | undefined): HarnessErrorCode | undefined => {
  if (status === undefined) return undefined
  if (status === 402 || status === 429) return 'upstream_rate_limited'
  if (status === 401) return 'upstream_auth_failed'
  return undefined
}

const codeOfMessage = (message: string, status: number | undefined): HarnessErrorCode => {
  if (RATE_LIMITED.test(message)) return 'upstream_rate_limited'
  if (AUTH_FAILED.test(message)) return 'upstream_auth_failed'
  if (status === 403 || FORBIDDEN.test(message)) return 'service_unavailable'
  if (status === 404 || MODEL_MISSING.test(message)) return 'model_not_found'
  if (status === 400 || status === 413 || status === 422 || BAD_REQUEST.test(message)) return 'invalid_request'
  return 'upstream_error'
}

const UNIT_SECONDS = new Map([
  ['ms', 0.001],
  ['s', 1],
  ['m', 60],
  ['h', 3600],
  ['d', 86_400]
])

/** "try again in 3 days 4 hours", "Resets in 2h13m5s" → seconds. */
export const parseRetryAfterSeconds = (message: string): number | undefined => {
  const phrase = /(?:try again|retry|resets?|refresh)\s+(?:in|after)\s+(\d[\d.a-z\s,]*)/i.exec(message)
  if (phrase === null) return undefined
  const seconds = [...phrase[1].matchAll(/(\d+(?:\.\d+)?)\s*(ms|d|h|m|s)/gi)].reduce((total, [, amount, unit]) => {
    const factor = UNIT_SECONDS.get(unit.toLowerCase())
    return factor === undefined ? total : total + Number(amount) * factor
  }, 0)
  return seconds > 0 ? Math.ceil(seconds) : undefined
}

const SECRETS = /sk-[\w-]{4,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|ya29\.[\w-]+|1\/\/[\w-]{20,}|bearer\s+\S+/gi
const MAX_DETAIL_CHARS = 500

/** For logs and Account.authError, which must not hold credentials. */
export const redactDetail = (text: string): string =>
  text.replace(SECRETS, '[REDACTED]').trim().slice(0, MAX_DETAIL_CHARS)

export interface HarnessFailure {
  /** What the CLI said. Kept as the logged cause, never sent to the client. */
  message: string
  /** The HTTP status the CLI reported, when it did. */
  status?: number
  retryAfterSeconds?: number
}

/**
 * A CLI reports every failure as prose, so the wording decides whether the
 * router tries the next account or gives the client its error back.
 */
export const harnessError = ({ message, status, retryAfterSeconds }: HarnessFailure): GatewayError => {
  const byStatus = codeOfStatus(status)
  const code = byStatus === undefined ? codeOfMessage(message, status) : byStatus
  const cause = new Error(redactDetail(message))
  if (code !== 'upstream_rate_limited') return new GatewayError(code, MESSAGES[code], { cause })
  const wait = retryAfterSeconds === undefined ? parseRetryAfterSeconds(message) : retryAfterSeconds
  return new GatewayError(code, MESSAGES[code], { cause, retryAfterSeconds: wait })
}

/**
 * Worth giving up on at once. The CLIs retry these for up to 20 seconds, on
 * the same account, while another account could already be answering.
 */
export const isAccountFailure = (error: GatewayError): boolean =>
  error.code === 'upstream_rate_limited' ||
  error.code === 'upstream_auth_failed' ||
  error.code === 'service_unavailable'
