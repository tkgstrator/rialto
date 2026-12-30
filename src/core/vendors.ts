/**
 * Every upstream vendor, and which kind of account each one takes.
 *
 * Bundled into the browser as well, so only types may come from Prisma here.
 */
import type { Account } from '@/generated/prisma/client'

/** The database's own list, which this one has to cover. */
type StoredVendor = Account['vendor']

/** Served through a vendor SDK, with an API key. */
export const API_KEY_VENDORS = ['anthropic', 'openai', 'gemini', 'openai_compat'] as const satisfies StoredVendor[]
export type ApiKeyVendor = (typeof API_KEY_VENDORS)[number]

/** Served by the vendor's own CLI, signed in to a subscription. */
export const CLI_VENDORS = ['claude_cli', 'codex_cli', 'agy_cli'] as const satisfies StoredVendor[]
export type CliVendor = (typeof CLI_VENDORS)[number]

export const VENDORS = [...API_KEY_VENDORS, ...CLI_VENDORS] as const

// Does not compile once the database knows a vendor that neither list has.
type Covering<_All extends Listed, Listed extends string> = Listed
export type Vendor = Covering<StoredVendor, (typeof VENDORS)[number]>

export const isApiKeyVendor = (vendor: Vendor): vendor is ApiKeyVendor =>
  API_KEY_VENDORS.some((known) => known === vendor)

export const isCliVendor = (vendor: Vendor): vendor is CliVendor => CLI_VENDORS.some((known) => known === vendor)
