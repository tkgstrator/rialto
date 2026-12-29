/**
 * Upstream failures in two readings: what the client is told, and what they
 * mean for the account.
 */
import { AISDKError, APICallError } from '@ai-sdk/provider'
import { z } from 'zod'
import { type AccountErrorInfo, classifyAccountError } from '@/core/account-errors'
import { GatewayError, type GatewayErrorCode } from '@/core/ir'

const MAX_MESSAGE_CHARS = 500

/** An upstream's words, without the addresses and keys that are not the client's. */
export const redactMessage = (message: string): string =>
  message
    .replace(/https?:\/\/[^\s"']+/gi, '[url]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, '[key]')
    .replace(/\b(?:sk|rk|pk|gsk|rlt|key)[-_][A-Za-z0-9_*+/=-]+(?:\.[A-Za-z0-9_*+/=-]+)*/gi, '[key]')
    .replace(/\bAIza[A-Za-z0-9_-]+/g, '[key]')
    .replace(
      /\b(x-api-key|x-goog-api-key|api[_-]?key|access[_-]?token|authorization)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]+["']?/gi,
      '$1=[key]'
    )
    .slice(0, MAX_MESSAGE_CHARS)

// Errors inside a stream are plain objects, not Error instances.
const ThrownSchema = z.looseObject({ message: z.string().min(0) })
const GoogleBodySchema = z.object({ error: z.object({ message: z.string().min(0) }) })

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** @google/genai puts the whole response body in its message. */
const readableMessage = (error: unknown): string => {
  const thrown = ThrownSchema.safeParse(error)
  if (!thrown.success) return ''
  const { message } = thrown.data
  const google = GoogleBodySchema.safeParse(parseJson(message))
  return redactMessage(google.success ? google.data.error.message : message)
}

const bodyOf = (error: unknown): string => {
  if (APICallError.isInstance(error)) return error.responseBody === undefined ? '' : error.responseBody
  return error instanceof Error ? error.message : ''
}

/** Full searchable text for 400 sub-classification, across wrapped causes. */
const errorText = (error: unknown, depth = 3): string => {
  if (depth === 0 || error === null || error === undefined) return ''
  const parts: string[] = []
  const body = bodyOf(error)
  if (body.length > 0) parts.push(body)
  const msg = readableMessage(error)
  if (msg.length > 0) parts.push(msg)
  if (typeof error === 'object' && 'cause' in error && error.cause !== undefined) {
    parts.push(errorText(error.cause, depth - 1))
  }
  return parts.join(' ')
}

const AUTH_400 = /api key not valid|api_key_invalid|invalid_api_key|invalid api key/i
const CREDIT_400 = /credit balance is too low|insufficient_quota|insufficient credit/i

/** Some vendors report bad keys or exhausted credit as HTTP 400. */
const effectiveKind = (error: unknown, info: AccountErrorInfo): AccountErrorInfo['kind'] => {
  if (info.kind !== 'request' || info.status !== 400) return info.kind
  const text = errorText(error)
  if (AUTH_400.test(text)) return 'auth'
  if (CREDIT_400.test(text)) return 'rate_limit'
  return info.kind
}

/** Google names the wait in the body only: `"retryDelay": "37s"`. */
const retryAfterMsOf = (error: unknown, info: AccountErrorInfo): number | undefined => {
  if (info.retryAfterMs !== undefined) return info.retryAfterMs
  const match = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(bodyOf(error))
  return match === null ? undefined : Number(match[1]) * 1000
}

/** Raised by an SDK before anything is sent: it cannot express the request. */
const REFUSED_BY_SDK: ReadonlySet<string> = new Set([
  'AI_InvalidArgumentError',
  'AI_InvalidPromptError',
  'AI_NoSuchProviderReferenceError',
  'AI_TypeValidationError',
  'AI_UnsupportedFunctionalityError'
])

const requestError = (error: unknown, status: number | undefined): GatewayError => {
  const message = readableMessage(error)
  const detail = message.length === 0 ? 'The upstream refused the request.' : message
  // Safe to pass on: it is about the client's own request, and clients act
  // on it (Claude Code compacts when it reads "prompt is too long").
  if (status === 413) return new GatewayError('request_too_large', detail, { cause: error })
  if (status === 404) return new GatewayError('model_not_found', detail, { cause: error })
  return new GatewayError('invalid_request', detail, { cause: error })
}

/** What the client is told. The original stays attached as the cause. */
export const toUpstreamError = (error: unknown): GatewayError => {
  if (error instanceof GatewayError) return error
  const info = classifyAccountError(error)
  switch (effectiveKind(error, info)) {
    case 'rate_limit': {
      const retryAfterMs = retryAfterMsOf(error, info)
      return new GatewayError('upstream_rate_limited', 'The upstream account is over its limit.', {
        cause: error,
        retryAfterSeconds: retryAfterMs === undefined ? undefined : Math.max(1, Math.ceil(retryAfterMs / 1000))
      })
    }
    case 'auth':
    case 'forbidden':
      return new GatewayError('upstream_auth_failed', 'The upstream refused the credential of its account.', {
        cause: error
      })
    case 'upstream':
      return info.status === undefined && error instanceof Error && error.name === 'TimeoutError'
        ? new GatewayError('upstream_timeout', 'The upstream did not answer in time.', { cause: error })
        : new GatewayError('upstream_error', 'The upstream failed to answer.', { cause: error })
    case 'request':
      return requestError(error, info.status)
    case 'aborted':
      return new GatewayError('upstream_error', 'The request was cancelled.', { cause: error })
    case 'unknown':
      return AISDKError.isInstance(error) && REFUSED_BY_SDK.has(error.name)
        ? requestError(error, undefined)
        : new GatewayError('internal_error', 'The upstream answer could not be read.', { cause: error })
  }
}

export type FailureVerdict =
  /** Rest the account and try the next. */
  | { action: 'cooldown'; reason: string; retryAfterMs: number | undefined }
  /** The account needs a new credential; try the next. */
  | { action: 'invalid'; reason: string }
  /** Nothing to hold against the account, but the next one may do better. */
  | { action: 'skip' }
  /** The target itself cannot serve this model; try the next target. */
  | { action: 'skip_target' }
  | { action: 'stop' }
  /** The client went away. */
  | { action: 'abandon' }

const ACTION_BY_CODE: Partial<Record<GatewayErrorCode, 'cooldown' | 'invalid' | 'skip' | 'skip_target'>> = {
  upstream_rate_limited: 'cooldown',
  upstream_error: 'cooldown',
  upstream_timeout: 'cooldown',
  upstream_auth_failed: 'invalid',
  // An account that cannot be used the way it is configured.
  service_unavailable: 'skip',
  // A target whose upstream model is missing should not abort other targets.
  model_not_found: 'skip_target'
}

/** CLI harnesses have no HTTP status to read; what they found is the code. */
const judgeByCode = (error: GatewayError, reason: string): FailureVerdict => {
  const action = ACTION_BY_CODE[error.code]
  if (action === undefined) return { action: 'stop' }
  if (action === 'skip' || action === 'skip_target') return { action }
  if (action === 'invalid') return { action, reason }
  const { retryAfterSeconds: seconds } = error
  return { action, reason, retryAfterMs: seconds === undefined ? undefined : seconds * 1000 }
}

/** Whether, and how, to go on after `error`. */
export const judgeFailure = (error: unknown): FailureVerdict => {
  const original = error instanceof GatewayError && error.cause !== undefined ? error.cause : error
  const reason = readableMessage(original)
  if (original instanceof GatewayError) return judgeByCode(original, reason)
  const info = classifyAccountError(original)
  switch (effectiveKind(original, info)) {
    case 'rate_limit':
    case 'upstream':
      return { action: 'cooldown', reason, retryAfterMs: retryAfterMsOf(original, info) }
    case 'auth':
      return { action: 'invalid', reason }
    // One model an account may not use says nothing about the others, so a
    // client must not be able to take the account out by asking for it.
    case 'forbidden':
      return { action: 'skip' }
    case 'request':
      return info.status === 404 ? { action: 'skip_target' } : { action: 'stop' }
    case 'aborted':
      return { action: 'abandon' }
    case 'unknown':
      return error instanceof GatewayError ? judgeByCode(error, reason) : { action: 'stop' }
  }
}
