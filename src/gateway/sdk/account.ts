/** What an API key account needs before an SDK client can be made for it. */
import { decryptSecret } from '@/core/crypto'
import { GatewayError } from '@/core/ir'
import type { Account } from '@/generated/prisma/client'

/** Refuses the account without blaming it: the router moves on to the next. */
const misconfigured = (cause: unknown): GatewayError =>
  new GatewayError('service_unavailable', 'The upstream account is not set up correctly.', { cause })

export const apiKeyOf = (account: Pick<Account, 'id' | 'secretEnc'>): string => {
  if (account.secretEnc === null) throw misconfigured(`account ${account.id} has no API key`)
  try {
    return decryptSecret(account.secretEnc).trim()
  } catch (cause) {
    throw misconfigured(cause)
  }
}

/**
 * Always explicit. Left out, the SDKs read OPENAI_BASE_URL and the like,
 * and would send a stored key wherever the environment points.
 */
export const baseUrlOf = (account: { id: string; baseUrl?: string | null }, fallback?: string): string => {
  const configured = account.baseUrl?.trim()
  if (configured !== undefined && configured.length > 0) return configured
  if (fallback === undefined) throw misconfigured(`account ${account.id} has no base URL`)
  return fallback
}
