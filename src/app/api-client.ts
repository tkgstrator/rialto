/**
 * The browser's side of /api.
 *
 * Every response is checked against a schema here, so a screen never renders a
 * shape it was not written for. Request bodies are typed by the server's own
 * schemas; those imports are types only and nothing of the server is bundled.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import type { AccountCreateInput, AccountPatchInput, CredentialsInput } from '@/api/admin/accounts'
import type { ModelCreateInput, ModelPatchInput } from '@/api/admin/models'
import type { TokenCreateInput, TokenPatchInput } from '@/api/admin/tokens'

// --------------------------------------------------------------- schemas

// May be empty: an upstream's error message is stored as it came.
const text = z.string().max(1_000_000)
const id = z.string().nonempty()
const timestamp = z.iso.datetime({ offset: true })

export const VENDORS = ['anthropic', 'openai', 'gemini', 'openai_compat', 'claude_cli', 'codex_cli', 'agy_cli'] as const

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
  createdAt: timestamp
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
  quotaUpdatedAt: timestamp.nullable()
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

const ProbeAuthSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('live') }),
  z.object({ state: z.literal('present') }),
  z.object({ state: z.literal('invalid'), reason: text }),
  z.object({ state: z.literal('unknown'), reason: text })
])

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
  targets: z.array(TargetSchema)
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

const DeletedSchema = z.object({ deleted: z.literal(true) })

// ------------------------------------------------------------ admin auth

const ADMIN_TOKEN_KEY = 'rialto_admin_token'

interface AuthEvent {
  unauthorized: boolean
  message?: string
}

type AuthListener = (event: AuthEvent) => void
const authListeners = new Set<AuthListener>()

const notifyAuth = (event: AuthEvent): void => {
  for (const listener of authListeners) listener(event)
}

export const subscribeAuthState = (listener: AuthListener): (() => void) => {
  authListeners.add(listener)
  return () => {
    authListeners.delete(listener)
  }
}

export const getAdminToken = (): string | null => {
  if (typeof sessionStorage === 'undefined') return null
  try {
    const value = sessionStorage.getItem(ADMIN_TOKEN_KEY)
    return value !== null && value.length > 0 ? value : null
  } catch {
    return null
  }
}

export const setAdminToken = (token: string): void => {
  if (typeof sessionStorage !== 'undefined') {
    try {
      sessionStorage.setItem(ADMIN_TOKEN_KEY, token)
    } catch {
      // Storage may be disabled in restricted browser contexts.
    }
  }
  notifyAuth({ unauthorized: false })
}

export const clearAdminToken = (): void => {
  if (typeof sessionStorage !== 'undefined') {
    try {
      sessionStorage.removeItem(ADMIN_TOKEN_KEY)
    } catch {
      // Ignore storage removal errors.
    }
  }
  notifyAuth({ unauthorized: false })
}

// --------------------------------------------------------------- transport

const ErrorBodySchema = z.object({ error: z.object({ message: z.string().nonempty() }) })

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const buildHeaders = (token: string | null): Record<string, string> => ({
  accept: 'application/json',
  'content-type': 'application/json',
  ...(token === null ? {} : { authorization: `Bearer ${token}` })
})

const errorMessageOf = (body: unknown, status: number): string => {
  const failure = ErrorBodySchema.safeParse(body)
  return failure.success ? failure.data.error.message : `The request failed (${status}).`
}

const request = async <T extends z.ZodType>(schema: T, path: string, init: RequestInit = {}): Promise<z.output<T>> => {
  const response = await fetch(`/api${path}`, {
    ...init,
    headers: buildHeaders(getAdminToken())
  }).catch((cause: unknown) => {
    if (init.signal?.aborted === true) throw cause
    throw new Error('Could not reach Rialto. Check the connection, then reload the page.', { cause })
  })
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const message = errorMessageOf(body, response.status)
    if (response.status === 401) notifyAuth({ unauthorized: true, message })
    throw new Error(message)
  }
  const parsed = schema.safeParse(body)
  if (!parsed.success) throw new Error('The server sent a response this page does not understand.')
  return parsed.data
}

/** Verifies a candidate admin token against /api/accounts before saving it. */
export const verifyAdminToken = async (token: string): Promise<void> => {
  const trimmed = token.trim()
  if (trimmed.length === 0) throw new Error('Enter the admin token.')
  const response = await fetch('/api/accounts', { headers: buildHeaders(trimmed) }).catch((cause: unknown) => {
    throw new Error('Could not reach Rialto. Check the connection, then try again.', { cause })
  })
  const body: unknown = await response.json().catch(() => null)
  if (response.status === 401) throw new Error('Invalid admin token.')
  if (!response.ok) throw new Error(errorMessageOf(body, response.status))
  setAdminToken(trimmed)
}

const send = <T extends z.ZodType>(schema: T, method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) =>
  request(schema, path, { method, body: body === undefined ? undefined : JSON.stringify(body) })

const at = (resource: string, key: string): string => `/${resource}/${encodeURIComponent(key)}`

export const api = {
  tokens: {
    list: async (signal?: AbortSignal) => (await request(TokenListSchema, '/tokens', { signal })).tokens,
    create: (input: TokenCreateInput) => send(IssuedTokenSchema, 'POST', '/tokens', input),
    update: (key: string, input: TokenPatchInput) => send(TokenResultSchema, 'PATCH', at('tokens', key), input),
    rotate: (key: string) => send(IssuedTokenSchema, 'POST', `${at('tokens', key)}/rotate`),
    remove: (key: string) => send(DeletedSchema, 'DELETE', at('tokens', key))
  },
  accounts: {
    list: async (signal?: AbortSignal) => (await request(AccountListSchema, '/accounts', { signal })).accounts,
    harnesses: async (signal?: AbortSignal) =>
      (await request(HarnessVersionsSchema, '/accounts/harnesses', { signal })).harnesses,
    create: (input: AccountCreateInput) => send(AccountResultSchema, 'POST', '/accounts', input),
    update: (key: string, input: AccountPatchInput) => send(AccountResultSchema, 'PATCH', at('accounts', key), input),
    clearCooldown: (key: string) => send(AccountResultSchema, 'POST', `${at('accounts', key)}/clear-cooldown`),
    probe: (key: string) => send(ProbeResultSchema, 'POST', `${at('accounts', key)}/probe`),
    startLogin: (key: string) => send(LoginStartSchema, 'POST', `${at('accounts', key)}/login/start`),
    getLoginStatus: (key: string, signal?: AbortSignal) =>
      request(LoginStatusSchema, `${at('accounts', key)}/login/status`, { signal }),
    submitLoginCode: (key: string, code: string) =>
      send(LoginCodeResultSchema, 'POST', `${at('accounts', key)}/login/code`, { code }),
    cancelLogin: (key: string) => send(LoginCancelSchema, 'POST', `${at('accounts', key)}/login/cancel`),
    saveCredentials: (key: string, input: CredentialsInput) =>
      send(AccountResultSchema, 'POST', `${at('accounts', key)}/credentials`, input),
    remove: (key: string) => send(DeletedSchema, 'DELETE', at('accounts', key))
  },
  models: {
    list: async (signal?: AbortSignal) => (await request(ModelListSchema, '/models', { signal })).models,
    create: (input: ModelCreateInput) => send(ModelResultSchema, 'POST', '/models', input),
    update: (key: string, input: ModelPatchInput) => send(ModelResultSchema, 'PATCH', at('models', key), input),
    remove: (key: string) => send(DeletedSchema, 'DELETE', at('models', key))
  },
  usage: {
    overview: (range: UsageRange, utcOffset: number, signal?: AbortSignal) =>
      request(OverviewSchema, `/usage/overview?range=${range}&utcOffset=${utcOffset}`, { signal }),
    logs: async (signal?: AbortSignal) => (await request(LogListSchema, '/usage/logs?limit=50', { signal })).logs
  }
}

// ------------------------------------------------------------------ hook

interface Resource<T> {
  data: T | undefined
  error: string | undefined
  loading: boolean
}

/**
 * Loads what `load` returns, again whenever `load` changes or `reload` is
 * called. Only the latest request may write, so a slow answer never replaces a
 * newer one. `load` must be stable (useCallback).
 */
export const useResource = <T>(load: (signal: AbortSignal) => Promise<T>) => {
  const [state, setState] = useState<Resource<T>>({ data: undefined, error: undefined, loading: true })
  const latest = useRef<AbortController | null>(null)

  const reload = useCallback(async () => {
    latest.current?.abort()
    const controller = new AbortController()
    latest.current = controller
    setState((previous) => ({ ...previous, loading: true }))
    try {
      const data = await load(controller.signal)
      if (!controller.signal.aborted) setState({ data, error: undefined, loading: false })
    } catch (error) {
      if (!controller.signal.aborted) {
        setState((previous) => ({ data: previous.data, error: messageOf(error), loading: false }))
      }
    }
  }, [load])

  useEffect(() => {
    reload()
    return () => latest.current?.abort()
  }, [reload])

  return { ...state, reload }
}
