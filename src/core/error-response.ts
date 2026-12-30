/**
 * Errors in the envelope the calling SDK parses.
 *
 * Each client family reads a different body for the same status, and one it
 * cannot read is reported to the user as an unexplained failure.
 */
import type { Context } from 'hono'
import { GatewayError, type GatewayErrorStatus } from './ir'

type ErrorFamily = 'anthropic' | 'openai' | 'google'

const familyForPath = (path: string): ErrorFamily => {
  if (path === '/v1beta' || path.startsWith('/v1beta/')) return 'google'
  return path === '/v1/messages' || path.startsWith('/v1/messages/') ? 'anthropic' : 'openai'
}

const ANTHROPIC_TYPES: Record<GatewayErrorStatus, string> = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  403: 'permission_error',
  404: 'not_found_error',
  409: 'invalid_request_error',
  413: 'request_too_large',
  429: 'rate_limit_error',
  500: 'api_error',
  501: 'api_error',
  502: 'api_error',
  503: 'overloaded_error',
  504: 'timeout_error'
}

const GOOGLE_STATUSES: Record<GatewayErrorStatus, string> = {
  400: 'INVALID_ARGUMENT',
  401: 'UNAUTHENTICATED',
  403: 'PERMISSION_DENIED',
  404: 'NOT_FOUND',
  409: 'ALREADY_EXISTS',
  413: 'INVALID_ARGUMENT',
  429: 'RESOURCE_EXHAUSTED',
  500: 'INTERNAL',
  501: 'UNIMPLEMENTED',
  502: 'UNAVAILABLE',
  503: 'UNAVAILABLE',
  504: 'DEADLINE_EXCEEDED'
}

const openaiType = (status: GatewayErrorStatus): string => {
  if (status === 429) return 'rate_limit_error'
  return status >= 500 ? 'server_error' : 'invalid_request_error'
}

/** The error body alone; streaming surfaces send it as their last event. */
export const errorBody = (error: GatewayError, path: string): Record<string, unknown> => {
  const { message, status, code } = error
  const family = familyForPath(path)
  if (family === 'google') return { error: { code: status, message, status: GOOGLE_STATUSES[status] } }
  if (family === 'anthropic') return { type: 'error', error: { type: ANTHROPIC_TYPES[status], message } }
  return {
    error: {
      message,
      type: openaiType(status),
      param: null,
      // OpenAI's own name for a refused key; its SDKs branch on it.
      code: code === 'authentication_failed' ? 'invalid_api_key' : code
    }
  }
}

export const errorResponse = (c: Context, error: GatewayError): Response => {
  if (error.retryAfterSeconds !== undefined) c.header('retry-after', String(error.retryAfterSeconds))
  return c.json(errorBody(error, c.req.path), error.status)
}

/** Anything that is not already a GatewayError keeps its details private. */
export const toGatewayError = (error: unknown): GatewayError =>
  error instanceof GatewayError
    ? error
    : new GatewayError('internal_error', 'Rialto hit an unexpected error. The server log has the details.', {
        cause: error
      })
