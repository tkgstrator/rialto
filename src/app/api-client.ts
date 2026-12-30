/**
 * The browser's side of /api.
 *
 * Every response is checked against a schema here, so a screen never renders a
 * shape it was not written for. Request bodies are typed by the server's own
 * schemas; those imports are types only and nothing of the server is bundled.
 */
import { type QueryClient, queryOptions, type UseQueryResult, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback } from 'react'
import { z } from 'zod'
import type { AccountCreateInput, AccountPatchInput, CredentialsInput } from '@/api/admin/account-schemas'
import type { ModelCreateInput, ModelPatchInput } from '@/api/admin/models'
import type { TokenCreateInput, TokenPatchInput } from '@/api/admin/tokens'
import {
  AccountListSchema,
  AccountResultSchema,
  DeletedSchema,
  HarnessVersionsSchema,
  IssuedTokenSchema,
  LoginCancelSchema,
  LoginCodeResultSchema,
  LoginStartSchema,
  LoginStatusSchema,
  LogListSchema,
  ModelListSchema,
  ModelResultSchema,
  OverviewSchema,
  ProbeResultSchema,
  TokenListSchema,
  TokenResultSchema,
  type UsageRange
} from './api-schemas'
import { buildLogsQueryString, type LogsQueryParams } from './ui-helpers'

export * from './api-schemas'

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

/** A refusal from the server. The status lets a screen tell a stale write from any other failure. */
export class ApiError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

/**
 * The version the edit was based on. The server requires it on every account, model and token
 * update or rotation: 400 when it is left out, 409 when the row has moved on.
 */
export interface ExpectedVersion {
  expectedVersion: number
}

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
    throw new ApiError(message, response.status)
  }
  const parsed = schema.safeParse(body)
  if (!parsed.success) throw new Error('The server sent a response this page does not understand.')
  return parsed.data
}

export type AuthCheckOutcome =
  | { status: 'authenticated' }
  | { status: 'unauthorized' }
  | { status: 'error'; message: string }

/** Lightweight initial session check before mounting dashboard screens. */
export const checkAdminAuth = async (signal?: AbortSignal): Promise<AuthCheckOutcome> => {
  try {
    const response = await fetch('/api/accounts', {
      signal,
      headers: buildHeaders(getAdminToken())
    })
    if (response.status === 401) return { status: 'unauthorized' }
    if (response.ok) return { status: 'authenticated' }
    const body: unknown = await response.json().catch(() => null)
    return { status: 'error', message: errorMessageOf(body, response.status) }
  } catch (cause) {
    if (signal?.aborted === true) throw cause
    return { status: 'error', message: 'Could not reach Rialto. Check the connection, then try again.' }
  }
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
    update: (key: string, input: TokenPatchInput & ExpectedVersion) =>
      send(TokenResultSchema, 'PATCH', at('tokens', key), input),
    rotate: (key: string, input: ExpectedVersion) =>
      send(IssuedTokenSchema, 'POST', `${at('tokens', key)}/rotate`, input),
    remove: (key: string) => send(DeletedSchema, 'DELETE', at('tokens', key))
  },
  accounts: {
    list: async (signal?: AbortSignal) => (await request(AccountListSchema, '/accounts', { signal })).accounts,
    harnesses: async (signal?: AbortSignal) =>
      (await request(HarnessVersionsSchema, '/accounts/harnesses', { signal })).harnesses,
    create: (input: AccountCreateInput) => send(AccountResultSchema, 'POST', '/accounts', input),
    update: (key: string, input: AccountPatchInput & ExpectedVersion) =>
      send(AccountResultSchema, 'PATCH', at('accounts', key), input),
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
    update: (key: string, input: ModelPatchInput & ExpectedVersion) =>
      send(ModelResultSchema, 'PATCH', at('models', key), input),
    remove: (key: string) => send(DeletedSchema, 'DELETE', at('models', key))
  },
  usage: {
    overview: (range: UsageRange, utcOffset: number, signal?: AbortSignal) =>
      request(OverviewSchema, `/usage/overview?range=${range}&utcOffset=${utcOffset}`, { signal }),
    logs: async (params: LogsQueryParams = {}, signal?: AbortSignal) =>
      (await request(LogListSchema, `/usage/logs?${buildLogsQueryString(params)}`, { signal })).logs
  }
}

// ------------------------------------------------------------------ hook

/** What a screen reads of a query. */
type ResourceResult<T> = Pick<UseQueryResult<T>, 'data' | 'error' | 'errorUpdateCount' | 'isFetching' | 'isPending'>

export const resourceQuery = <T>(load: (signal: AbortSignal) => Promise<T>, queryKey: string) =>
  queryOptions({ queryKey: [queryKey], queryFn: ({ signal }) => load(signal) })

/** An error is hidden while its retry runs, so a screen shows either the failure or the progress. */
export const selectResourceView = <T>(result: ResourceResult<T>) => ({
  data: result.data,
  error: result.isFetching || result.error === null ? undefined : messageOf(result.error),
  errorSeq: result.errorUpdateCount,
  loading: result.isFetching || result.isPending
})

/**
 * Fetches the query again if a screen still shows it, so a Retry left over from an earlier query
 * does nothing. A first load in flight is cancelled rather than joined: it may predate the write
 * this reload follows.
 */
export const reloadResource = async (queryClient: QueryClient, queryKey: string): Promise<void> => {
  const filters = { queryKey: [queryKey], exact: true, type: 'active' } as const
  await queryClient.cancelQueries(filters)
  await queryClient.refetchQueries(filters)
}

/**
 * Loads what `load` returns, again whenever `queryKey` changes or `reload` is called. The key
 * names the data across the whole app: everything `load` depends on has to be part of it.
 */
export const useResource = <T>(load: (signal: AbortSignal) => Promise<T>, queryKey: string) => {
  const queryClient = useQueryClient()
  const result = useQuery(resourceQuery(load, queryKey))
  const reload = useCallback(() => reloadResource(queryClient, queryKey), [queryClient, queryKey])
  return { ...selectResourceView(result), reload }
}
