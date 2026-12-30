/**
 * The admin API over in-memory stores. Responses are read through the schemas
 * the web UI uses, so a drift between the two sides fails here.
 */
import { Hono } from 'hono'
import type { z } from 'zod'
import type { AccountRecord, AdminAccountStore } from '@/api/admin/accounts'
import type { AdminHarnessService } from '@/api/admin/harness-bridge'
import { createAdminRoutes } from '@/api/admin/index'
import type { ModelRouteStore, RouteRecord } from '@/api/admin/models'
import type { TokenRecord, TokenStore } from '@/api/admin/tokens'
import type { LogsFilter, UsageSlot, UsageStore } from '@/api/admin/usage'
import { bareModelName } from '@/core/model-name'
import type { HarnessVendor, LoginOutcome, LoginSession, LoginSessionSnapshot } from '@/gateway/harnesses'
import type { AccountProbe } from '@/gateway/harnesses/quota'
import dayjs from '@/lib/dayjs'
import { sk } from '../synthetic-secrets'

export const NOW = dayjs('2026-12-29T10:20:00Z').valueOf()
export const at = (iso: string): Date => dayjs(iso).toDate()

// What Prisma throws for a broken unique index.
const uniqueViolation = () => Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })

const memory = <T extends { id: string }>(nameOf: (row: T) => string) => {
  const rows = new Map<string, T>()
  const sequence = { value: 0 }
  const put = (row: T): T => {
    const clash = [...rows.values()].some((other) => other.id !== row.id && nameOf(other) === nameOf(row))
    if (clash) throw uniqueViolation()
    rows.set(row.id, row)
    return row
  }
  return {
    rows,
    put,
    nextId: (): string => {
      sequence.value += 1
      return `id-${sequence.value}`
    },
    get: (id: string): T => {
      const row = rows.get(id)
      if (row === undefined) throw new Error(`no row ${id}`)
      return row
    },
    list: async (): Promise<T[]> => [...rows.values()],
    find: async (id: string): Promise<T | null> => {
      const row = rows.get(id)
      return row === undefined ? null : row
    },
    remove: async (id: string): Promise<boolean> => rows.delete(id)
  }
}

type StoredToken = TokenRecord & { tokenHash: string; rotatedAt: Date | null }

export const setup = (slots: UsageSlot[] = []) => {
  const tokens = memory<StoredToken>((row) => row.id)
  const accounts = memory<AccountRecord>((row) => row.name)
  const models = memory<RouteRecord>((row) => row.modelName)

  const tokenStore: TokenStore = {
    list: tokens.list,
    find: tokens.find,
    remove: tokens.remove,
    create: async (data) =>
      tokens.put({
        ...data,
        id: tokens.nextId(),
        lastUsedAt: null,
        requestCount: 0,
        version: 0,
        createdAt: at('2026-12-01T00:00:00Z'),
        rotatedAt: null
      }),
    update: async (id, data, expectedVersion) => {
      const current = tokens.get(id)
      if (expectedVersion !== undefined && current.version !== expectedVersion) return null
      return tokens.put({ ...current, ...data, version: current.version + 1 })
    }
  }

  const accountClock = { value: NOW }
  const findAccountCalls: string[] = []
  const findManyAccountCalls: string[][] = []
  const listModelCalls = { value: 0 }

  const accountStore: AdminAccountStore = {
    list: accounts.list,
    find: async (id) => {
      findAccountCalls.push(id)
      return accounts.find(id)
    },
    findMany: async (ids) => {
      findManyAccountCalls.push(ids)
      const wanted = new Set(ids)
      return [...accounts.rows.values()].filter((row) => wanted.has(row.id))
    },
    remove: accounts.remove,
    create: async (data) => {
      accountClock.value += 1
      return accounts.put({
        ...data,
        id: accounts.nextId(),
        authStatus: 'unknown',
        authError: null,
        authCheckedAt: null,
        cooldownUntil: null,
        cooldownReason: null,
        consecutiveFailures: 0,
        quotaJson: null,
        quotaUpdatedAt: null,
        version: 0,
        updatedAt: dayjs(accountClock.value).toDate()
      })
    },
    update: async (id, data, expectedVersion) => {
      const current = accounts.get(id)
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        return null
      }
      accountClock.value += 1
      return accounts.put({
        ...current,
        ...data,
        version: current.version + 1,
        updatedAt: dayjs(accountClock.value).toDate()
      })
    }
  }

  const toTargets = (targets: Omit<RouteRecord['targets'][number], 'id'>[]) =>
    targets.map((target) => ({ ...target, id: models.nextId() }))

  const modelStore: ModelRouteStore = {
    list: async () => {
      listModelCalls.value += 1
      return models.list()
    },
    find: models.find,
    findByName: async (modelName) => {
      const canonical = bareModelName(modelName)
      const foundRoute = [...models.rows.values()].find((row) => bareModelName(row.modelName) === canonical)
      return foundRoute === undefined ? null : foundRoute
    },
    remove: models.remove,
    create: async ({ targets, ...data }) =>
      models.put({ ...data, id: models.nextId(), version: 0, targets: toTargets(targets) }),
    update: async (id, { targets, ...data }, expectedVersion) => {
      const current = models.get(id)
      if (expectedVersion !== undefined && current.version !== expectedVersion) return null
      return models.put({
        ...current,
        ...data,
        version: current.version + 1,
        targets: targets === undefined ? current.targets : toTargets(targets)
      })
    }
  }

  const since: Date[] = []
  const filters: LogsFilter[] = []
  const usageStore: UsageStore = {
    aggregate: async (from) => {
      since.push(from)
      return slots
    },
    listLogs: async (filter) => {
      filters.push(filter)
      return [
        {
          id: 'log-1',
          accessTokenId: null,
          accountId: 'gone',
          vendor: 'anthropic',
          requestedModel: 'sonnet',
          upstreamModel: 'claude-sonnet',
          surface: 'openai-chat',
          modality: 'chat',
          status: 200,
          failoverCount: 1,
          isTerminal: true,
          inputTokens: 10,
          outputTokens: 20,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: null,
          durationMs: 850,
          errorCode: null,
          createdAt: at('2026-12-29T10:00:00Z')
        }
      ]
    }
  }

  const cleared: string[] = []
  const evicted: string[] = []
  const removedDirs: Array<{ vendor: HarnessVendor; accountId: string }> = []
  const savedTokens: Array<{ accountId: string; token: string }> = []
  const savedFiles: Array<{ vendor: HarnessVendor; accountId: string; filename: string; content: string }> = []
  const cancelledLogins: string[] = []
  const loginSnapshots = new Map<string, LoginSessionSnapshot>()
  const activeResolvers = new Map<string, (outcome: LoginOutcome) => void>()

  const harnesses: AdminHarnessService = {
    getHarnessVersions: async () => ({ claude_cli: '2.1.0', codex_cli: '0.180.0', agy_cli: null }),
    probeAccountQuota: async (account): Promise<AccountProbe> => {
      const quota = {
        windows: [{ key: 'agy.gemini-5h', utilizationPct: 42, resetAt: '2026-12-29T15:00:00.000Z' }]
      }
      accounts.put({
        ...accounts.get(account.id),
        authStatus: 'live',
        authError: null,
        authCheckedAt: dayjs(NOW).toDate(),
        quotaJson: quota,
        quotaUpdatedAt: dayjs(NOW).toDate()
      })
      return { auth: { state: 'live' }, quota }
    },
    startHeadlessLogin: async (vendor, accountId) => {
      const deferred: { resolve: (outcome: LoginOutcome) => void } = { resolve: () => undefined }
      const outcome = new Promise<LoginOutcome>((resolve) => {
        deferred.resolve = resolve
      })
      const instructions =
        vendor === 'codex_cli'
          ? { url: 'https://auth.openai.com/device', userCode: 'ABCD-1234', needsCode: false }
          : { url: 'https://accounts.google.com/o/oauth2/auth', needsCode: true }
      const snapshot: LoginSessionSnapshot = {
        accountId,
        vendor,
        status: 'pending',
        instructions,
        startedAtMs: NOW
      }
      loginSnapshots.set(accountId, snapshot)
      activeResolvers.set(accountId, deferred.resolve)
      const session: LoginSession = {
        accountId,
        vendor,
        instructions,
        startedAtMs: NOW,
        submitCode: () => undefined,
        outcome,
        cancel: () => {
          loginSnapshots.set(accountId, { ...snapshot, status: 'cancelled', completedAtMs: NOW })
          activeResolvers.delete(accountId)
        }
      }
      return session
    },
    getLoginSession: (accountId) => {
      const snapshot = loginSnapshots.get(accountId)
      return snapshot === undefined ? null : snapshot
    },
    submitLoginCode: async (accountId, code) => {
      const snapshot = loginSnapshots.get(accountId)
      const resolve = activeResolvers.get(accountId)
      if (snapshot === undefined || snapshot.status !== 'pending' || resolve === undefined) {
        return { status: 'failed', reason: 'No active session' }
      }
      activeResolvers.delete(accountId)
      const outcome: LoginOutcome =
        code === 'bad-code' ? { status: 'failed', reason: 'Rejected' } : { status: 'signed-in' }
      if (outcome.status === 'signed-in') {
        accounts.put({ ...accounts.get(accountId), authStatus: 'live', authError: null })
        loginSnapshots.set(accountId, { ...snapshot, status: 'succeeded', completedAtMs: NOW })
      } else if (outcome.status === 'failed') {
        loginSnapshots.set(accountId, { ...snapshot, status: 'failed', error: outcome.reason, completedAtMs: NOW })
      }
      resolve(outcome)
      return outcome
    },
    cancelLoginSession: (accountId) => {
      cancelledLogins.push(accountId)
      const snapshot = loginSnapshots.get(accountId)
      if (snapshot === undefined || snapshot.status !== 'pending') return false
      loginSnapshots.set(accountId, { ...snapshot, status: 'cancelled', completedAtMs: NOW })
      activeResolvers.delete(accountId)
      return true
    },
    saveClaudeToken: async (accountId, token) => {
      savedTokens.push({ accountId, token })
    },
    saveCredentialFile: async (vendor, accountId, filename, content) => {
      savedFiles.push({ vendor, accountId, filename, content })
    },
    removeAccountDirectory: async (vendor, accountId) => {
      removedDirs.push({ vendor, accountId })
    }
  }

  const app = new Hono()
  app.route(
    '/api',
    createAdminRoutes({
      tokens: tokenStore,
      accounts: accountStore,
      models: modelStore,
      usage: usageStore,
      harnesses,
      pool: {
        clearAccountCooldown: async (id) => {
          cleared.push(id)
          accounts.put({ ...accounts.get(id), cooldownUntil: null, cooldownReason: null, consecutiveFailures: 0 })
        },
        evictAccount: (id) => {
          evicted.push(id)
        }
      },
      now: () => NOW
    })
  )

  const call = (method: string, path: string, body?: unknown) =>
    app.request(`/api${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    })

  return {
    app,
    call,
    tokens,
    accounts,
    models,
    cleared,
    evicted,
    removedDirs,
    savedTokens,
    savedFiles,
    cancelledLogins,
    since,
    filters,
    findAccountCalls,
    findManyAccountCalls,
    listModelCalls
  }
}

export const read = async <T extends z.ZodType>(schema: T, response: Response): Promise<z.output<T>> => {
  const parsed = schema.safeParse(await response.json())
  if (!parsed.success) throw new Error(`HTTP ${response.status}: ${parsed.error.message}`)
  return parsed.data
}

export const claudeKey = { kind: 'api_key', name: 'claude', vendor: 'anthropic', apiKey: sk('ant', 'very', 'secret') }
