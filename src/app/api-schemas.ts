/**
 * Zod schemas and shared view types for the browser's /api client.
 */
import { z } from 'zod'
import { VENDORS } from '@/core/vendors'

// Disable Zod v4's JIT eval probe before defining browser schemas so strict CSP emits zero violations.
z.config({ jitless: true })

// May be empty: an upstream's error message is stored as it came.
const text = z.string().max(1_000_000)
const id = z.string().nonempty()
const timestamp = z.iso.datetime({ offset: true })
// Sent back as expectedVersion on every write, so a row without one cannot be edited safely.
const rowVersion = z.number().int().nonnegative()

export const VendorSchema = z.enum(VENDORS)
export type Vendor = z.infer<typeof VendorSchema>

export const TokenSchema = z.object({
  id,
  name: id,
  prefix: id,
  restrictModels: z.boolean(),
  allowedModels: z.array(id),
  rpmLimit: z.number().nullable(),
  tpmLimit: z.number().nullable(),
  expiresAt: timestamp.nullable(),
  lastUsedAt: timestamp.nullable(),
  requestCount: z.number(),
  createdAt: timestamp,
  version: rowVersion
})
export type Token = z.infer<typeof TokenSchema>

export const TokenListSchema = z.object({ tokens: z.array(TokenSchema) })
export const TokenResultSchema = z.object({ accessToken: TokenSchema })
export const IssuedTokenSchema = z.object({ token: id, accessToken: TokenSchema })

const QuotaJsonSchema = z
  .object({
    windows: z.array(z.object({ key: id, utilizationPct: z.number(), resetAt: timestamp.nullable() }))
  })
  .nullable()

export const AccountSchema = z.object({
  id,
  name: id,
  kind: z.enum(['api_key', 'cli_harness']),
  vendor: VendorSchema,
  enabled: z.boolean(),
  priority: z.number(),
  baseUrl: text.nullable(),
  configDir: text.nullable(),
  hasSecret: z.boolean(),
  authStatus: z.enum(['unknown', 'live', 'invalid']),
  authError: text.nullable(),
  authCheckedAt: timestamp.nullable(),
  cooldownUntil: timestamp.nullable(),
  cooldownReason: text.nullable(),
  consecutiveFailures: z.number(),
  quotaJson: QuotaJsonSchema,
  quotaUpdatedAt: timestamp.nullable(),
  version: rowVersion,
  updatedAt: timestamp
})
export type Account = z.infer<typeof AccountSchema>

export const AccountListSchema = z.object({ accounts: z.array(AccountSchema) })
export const AccountResultSchema = z.object({ account: AccountSchema })

export const HarnessVersionsSchema = z.object({
  harnesses: z.object({
    claude_cli: id.nullable(),
    codex_cli: id.nullable(),
    agy_cli: id.nullable()
  })
})
export type HarnessVersions = z.infer<typeof HarnessVersionsSchema>['harnesses']

export const ProbeAuthSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('live') }),
  z.object({ state: z.literal('present') }),
  z.object({ state: z.literal('invalid'), reason: text }),
  z.object({ state: z.literal('unknown'), reason: text })
])
export type ProbeAuthState = z.infer<typeof ProbeAuthSchema>['state']

export const ProbeResultSchema = z.object({
  account: AccountSchema,
  probe: z.object({
    auth: ProbeAuthSchema,
    quota: QuotaJsonSchema
  })
})
export type ProbeResult = z.infer<typeof ProbeResultSchema>

export const LoginInstructionsSchema = z.object({
  url: id,
  userCode: id.nullable(),
  needsCode: z.boolean()
})
export type LoginInstructionsView = z.infer<typeof LoginInstructionsSchema>

export const LoginOutcomeSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('signed-in') }),
  z.object({ status: z.literal('failed'), reason: text }),
  z.object({ status: z.literal('cancelled') })
])
export type LoginOutcomeView = z.infer<typeof LoginOutcomeSchema>

export const LoginStartSchema = z.object({
  active: z.literal(true),
  instructions: LoginInstructionsSchema
})

export const LoginStatusSchema = z.object({
  active: z.boolean(),
  instructions: LoginInstructionsSchema.nullable(),
  outcome: LoginOutcomeSchema.nullable(),
  account: AccountSchema
})
export type LoginStatusView = z.infer<typeof LoginStatusSchema>

export const LoginCodeResultSchema = z.object({
  outcome: LoginOutcomeSchema,
  account: AccountSchema
})

export const LoginCancelSchema = z.object({
  cancelled: z.boolean()
})

const TargetSchema = z.object({
  id,
  vendor: VendorSchema,
  accountId: id.nullable(),
  upstreamModel: id,
  priority: z.number(),
  enabled: z.boolean()
})

export const ModelSchema = z.object({
  id,
  modelName: id,
  enabled: z.boolean(),
  modality: z.enum(['chat', 'image']),
  supportsTools: z.boolean(),
  inputPer1M: z.number().nullable(),
  outputPer1M: z.number().nullable(),
  targets: z.array(TargetSchema),
  version: rowVersion
})
export type ModelRoute = z.infer<typeof ModelSchema>

export const ModelListSchema = z.object({ models: z.array(ModelSchema) })
export const ModelResultSchema = z.object({ model: ModelSchema })

const totalsShape = {
  requests: z.number(),
  errors: z.number(),
  failoverCount: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  costUsd: z.number().nullable(),
  unpricedRequests: z.number()
}

export const OverviewSchema = z.object({
  range: z.enum(['24h', '7d', '30d']),
  bucket: z.enum(['hour', 'day']),
  from: timestamp,
  totals: z.object(totalsShape),
  series: z.array(z.object({ start: timestamp, ...totalsShape })),
  models: z.array(z.object({ model: text, ...totalsShape })),
  accounts: z.array(AccountSchema)
})
export type Overview = z.infer<typeof OverviewSchema>
export type UsageRange = Overview['range']

const LogSchema = z.object({
  id,
  accessTokenId: id.nullable(),
  accountId: id.nullable(),
  vendor: VendorSchema,
  requestedModel: text,
  upstreamModel: text,
  surface: text,
  modality: z.enum(['chat', 'image']),
  status: z.number(),
  failoverCount: z.number(),
  isTerminal: z.boolean(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  costUsd: z.number().nullable(),
  durationMs: z.number(),
  errorCode: text.nullable(),
  createdAt: timestamp
})
export type RequestLogRow = z.infer<typeof LogSchema>

export const LogListSchema = z.object({ logs: z.array(LogSchema) })
export const DeletedSchema = z.object({ deleted: z.literal(true) })
