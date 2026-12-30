/** What the /accounts endpoints accept, and which vendors take what. */
import { z } from 'zod'
import type { HarnessVendor, HeadlessLoginVendor } from '@/gateway/harnesses'
import type { Vendor } from '@/generated/prisma/client'
import { NameSchema } from './tokens'
import type { ApiKeyVendor } from './url-policy'

const API_KEY_VENDORS = ['anthropic', 'openai', 'gemini', 'openai_compat'] as const
const CLI_VENDORS = ['claude_cli', 'codex_cli', 'agy_cli'] as const
export const CREDENTIAL_FILE_NAMES: Record<'claude_cli' | 'codex_cli', string> = {
  claude_cli: '.credentials.json',
  codex_cli: 'auth.json'
}

export const isApiKeyVendor = (vendor: Vendor): vendor is ApiKeyVendor =>
  API_KEY_VENDORS.some((candidate) => candidate === vendor)

export const isCliVendor = (vendor: Vendor): vendor is HarnessVendor =>
  CLI_VENDORS.some((candidate) => candidate === vendor)

export const isHeadlessLoginVendor = (vendor: Vendor): vendor is HeadlessLoginVendor =>
  vendor === 'codex_cli' || vendor === 'agy_cli'

export const PrioritySchema = z.number().int().min(0).max(10_000)
const BaseUrlSchema = z.url({ protocol: /^https?$/ })
const SecretSchema = z.string().trim().nonempty().max(8192)

const commonFields = {
  name: NameSchema,
  priority: PrioritySchema.default(100),
  enabled: z.boolean().default(true)
}

const ApiKeyAccountSchema = z.strictObject({
  ...commonFields,
  kind: z.literal('api_key'),
  vendor: z.enum(API_KEY_VENDORS),
  apiKey: SecretSchema,
  baseUrl: BaseUrlSchema.nullable().default(null)
})

const CliAccountSchema = z.strictObject({
  ...commonFields,
  kind: z.literal('cli_harness'),
  vendor: z.enum(CLI_VENDORS)
})

export const AccountCreateSchema = z
  .discriminatedUnion('kind', [ApiKeyAccountSchema, CliAccountSchema])
  .refine((input) => !(input.kind === 'api_key' && input.vendor === 'openai_compat' && input.baseUrl === null), {
    path: ['baseUrl'],
    message: 'an OpenAI-compatible account needs a base URL'
  })

export const AccountPatchSchema = z
  .strictObject({
    name: NameSchema,
    enabled: z.boolean(),
    priority: PrioritySchema,
    baseUrl: BaseUrlSchema.nullable(),
    secret: SecretSchema,
    expectedVersion: z.number().int().min(0)
  })
  .partial()

export const LoginCodeSchema = z.strictObject({
  code: z.string().trim().nonempty().max(4096)
})

export const CredentialsInputSchema = z
  .strictObject({
    token: z.string().trim().nonempty().max(8192).optional(),
    filename: z.string().trim().nonempty().max(255).optional(),
    content: z.string().trim().nonempty().max(1_000_000).optional()
  })
  .refine(
    (input) => (input.token !== undefined) !== (input.content !== undefined),
    'Provide either a token or credential file content, not both.'
  )

export type AccountCreateInput = z.input<typeof AccountCreateSchema>
export type AccountPatchInput = z.input<typeof AccountPatchSchema>
export type CredentialsInput = z.input<typeof CredentialsInputSchema>
