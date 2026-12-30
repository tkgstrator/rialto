import { GatewayError } from '@/core/ir'
import { type CliVendor, isCliVendor } from '@/core/vendors'
import type { Vendor } from '@/generated/prisma/client'
import { agyCliProvider } from './agy-cli'
import { claudeCliProvider } from './claude-cli'
import type { CliProvider } from './cli-base'
import { codexCliProvider } from './codex-cli'

export const CLI_PROVIDERS: Record<CliVendor, CliProvider> = {
  claude_cli: claudeCliProvider,
  codex_cli: codexCliProvider,
  agy_cli: agyCliProvider
}

export const getCliProvider = (vendor: Vendor): CliProvider => {
  if (!isCliVendor(vendor)) throw new GatewayError('internal_error', `${vendor} is not served by a CLI harness`)
  return CLI_PROVIDERS[vendor]
}
