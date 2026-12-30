import { type CanonicalUsage, GatewayError } from '@/core/ir'

/**
 * A failed attempt the upstream charges for all the same. Carries the usage
 * out, so that it is recorded for the account it was spent on.
 */
export class BilledError extends GatewayError {
  readonly usage: CanonicalUsage

  constructor(error: GatewayError, usage: CanonicalUsage) {
    super(error.code, error.message, {
      cause: error.cause === undefined ? error : error.cause,
      retryAfterSeconds: error.retryAfterSeconds
    })
    this.usage = usage
  }
}
