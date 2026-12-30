/**
 * Pure UI helpers shared across screens and directly unit-tested.
 */
import type { Account, ProbeAuthState } from './api-schemas'

export const routeTitle = (pathname: string): string => {
  if (pathname === '/tokens') return 'Tokens · Rialto'
  if (pathname === '/accounts') return 'Accounts · Rialto'
  return 'Usage · Rialto'
}

export type AccountStatusKind =
  | 'disabled'
  | 'invalid'
  | 'cooldown'
  | 'credentials_found'
  | 'needs_sign_in'
  | 'not_tested'
  | 'ready'

export interface AccountStatusView {
  kind: AccountStatusKind
  label: string
  detail: string | null
  needsAttention: boolean
}

const detailOf = (text: string | null): string | null => (text !== null && text.trim().length > 0 ? text : null)

export const resolveAccountStatus = (
  account: Pick<Account, 'enabled' | 'kind' | 'authStatus' | 'authError' | 'cooldownUntil' | 'cooldownReason'>,
  probeState?: ProbeAuthState
): AccountStatusView => {
  if (!account.enabled) {
    return { kind: 'disabled', label: 'Disabled', detail: null, needsAttention: false }
  }
  if (account.authStatus === 'invalid') {
    return {
      kind: 'invalid',
      // An API key has no sign-in step: it is the key itself the upstream turned down.
      label: account.kind === 'api_key' ? 'API key refused' : 'Sign-in refused',
      detail: detailOf(account.authError),
      needsAttention: true
    }
  }
  if (account.cooldownUntil !== null) {
    return {
      kind: 'cooldown',
      label: 'Cooling down',
      detail: detailOf(account.cooldownReason),
      needsAttention: true
    }
  }
  if (account.kind === 'cli_harness' && account.authStatus === 'unknown') {
    if (probeState === 'present') {
      return {
        kind: 'credentials_found',
        label: 'Credentials found',
        detail: null,
        needsAttention: false
      }
    }
    return { kind: 'needs_sign_in', label: 'Needs sign-in', detail: null, needsAttention: true }
  }
  // Saving a key proves nothing about it, so it is not Ready until an upstream has accepted it.
  if (account.kind === 'api_key' && account.authStatus === 'unknown') {
    return { kind: 'not_tested', label: 'Not tested', detail: null, needsAttention: false }
  }
  return { kind: 'ready', label: 'Ready', detail: null, needsAttention: false }
}

// ------------------------------------------------ session probe cache

interface CachedProbe {
  state: ProbeAuthState
  authCheckedAt: string | null
}

const probeCache = new Map<string, CachedProbe>()
const probeListeners = new Set<() => void>()

export const recordAccountProbeState = (
  accountId: string,
  state: ProbeAuthState,
  authCheckedAt: string | null
): void => {
  if (state === 'present') {
    probeCache.set(accountId, { state, authCheckedAt })
  } else {
    probeCache.delete(accountId)
  }
  for (const listener of probeListeners) listener()
}

export const readAccountProbeState = (
  account: Pick<Account, 'id' | 'authStatus' | 'authCheckedAt'>
): ProbeAuthState | undefined => {
  if (account.authStatus !== 'unknown') return undefined
  const entry = probeCache.get(account.id)
  if (entry === undefined) return undefined
  if (entry.authCheckedAt !== account.authCheckedAt) return undefined
  return entry.state
}

export const clearAccountProbeCache = (): void => {
  probeCache.clear()
  for (const listener of probeListeners) listener()
}

export const subscribeProbeCache = (listener: () => void): (() => void) => {
  probeListeners.add(listener)
  return () => {
    probeListeners.delete(listener)
  }
}

// --------------------------------------------- concurrent pending sets

export const addPendingId = (current: ReadonlySet<string>, id: string): ReadonlySet<string> => {
  if (current.has(id)) return current
  const next = new Set(current)
  next.add(id)
  return next
}

export const removePendingId = (current: ReadonlySet<string>, id: string): ReadonlySet<string> => {
  if (!current.has(id)) return current
  const next = new Set(current)
  next.delete(id)
  return next
}

// ------------------------------------------- async confirmation runner

export interface ConfirmRunResult {
  close: boolean
  error: unknown
}

export const executeConfirmation = async (run: () => Promise<boolean> | boolean): Promise<ConfirmRunResult> => {
  try {
    const ok = await run()
    return { close: ok, error: undefined }
  } catch (error) {
    return { close: false, error }
  }
}

// --------------------------------------------------- logs query params

export interface LogsQueryParams {
  limit?: number
  offset?: number
  since?: string
  model?: string
  accountId?: string
  accessTokenId?: string
}

export const buildLogsQueryString = (params: LogsQueryParams = {}): string => {
  const search = new URLSearchParams()
  const limit = params.limit === undefined ? 50 : params.limit
  search.set('limit', String(limit))
  if (params.offset !== undefined && params.offset > 0) search.set('offset', String(params.offset))
  if (params.since !== undefined && params.since.length > 0) search.set('since', params.since)
  if (params.model !== undefined && params.model.length > 0) search.set('model', params.model)
  if (params.accountId !== undefined && params.accountId.length > 0) search.set('accountId', params.accountId)
  if (params.accessTokenId !== undefined && params.accessTokenId.length > 0) {
    search.set('accessTokenId', params.accessTokenId)
  }
  return search.toString()
}

export const paginateLogs = <T>(rows: readonly T[], pageSize: number): { items: T[]; hasNext: boolean } => ({
  items: rows.slice(0, pageSize),
  hasNext: rows.length > pageSize
})
