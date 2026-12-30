/** The log line behind a 5xx, whose response deliberately explains nothing. */
import type { Context } from 'hono'
import { logger } from '@/logger'
import type { GatewayError } from './ir'
import { describeError } from './redact'

const REQUEST_ID = 'reqId'

export const setRequestId = (c: Context, reqId: string): void => c.set(REQUEST_ID, reqId)

const requestIdOf = (c: Context): string | undefined => {
  const reqId: unknown = c.get(REQUEST_ID)
  return typeof reqId === 'string' ? reqId : undefined
}

/** `error` is what was thrown; `shown` is what the client is told. */
export const logServerError = (c: Context, error: unknown, shown: GatewayError, message: string): void => {
  logger.error(
    {
      reqId: requestIdOf(c),
      method: c.req.method,
      path: c.req.path,
      code: shown.code,
      status: shown.status,
      err: describeError(error)
    },
    message
  )
}
