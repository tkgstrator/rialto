/**
 * agy is off unless the operator asks for it.
 *
 * It has no flag that removes its tools, only deny rules it is trusted to
 * follow, and it runs as the user whose files hold the other accounts'
 * sign-ins. Claude Code and Codex can be started without tools at all.
 */
import { readEnv } from '@/core/env'
import { GatewayError } from '@/core/ir'
import type { Vendor } from '@/generated/prisma/client'

const DISABLED = 'agy_cli accounts are disabled on this server. Set RIALTO_ENABLE_AGY_CLI=true to enable them.'

/** Why the vendor may not be used on this server; null when it may. */
export const vendorRefusal = (vendor: Vendor): string | null =>
  // Exactly "true": this one opens a door, so nothing else may.
  vendor === 'agy_cli' && readEnv('RIALTO_ENABLE_AGY_CLI') !== 'true' ? DISABLED : null

export const assertVendorEnabled = (vendor: Vendor): void => {
  const refusal = vendorRefusal(vendor)
  if (refusal !== null) throw new GatewayError('permission_denied', refusal)
}
