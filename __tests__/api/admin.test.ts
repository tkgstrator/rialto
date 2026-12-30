/**
 * The admin API over in-memory stores. Responses are read through the schemas
 * the web UI uses, so a drift between the two sides fails here.
 */
import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import type { z } from 'zod'
import type { AccountRecord, AdminAccountStore } from '@/api/admin/accounts'
import type { AdminHarnessService } from '@/api/admin/harness-bridge'
import { createAdminRoutes } from '@/api/admin/index'
import type { ModelRouteStore, RouteRecord } from '@/api/admin/models'
import type { TokenRecord, TokenStore } from '@/api/admin/tokens'
import { isErrorLog, type LogsFilter, type UsageSlot, type UsageStore } from '@/api/admin/usage'
import {
  AccountListSchema,
  AccountResultSchema,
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
  TokenResultSchema
} from '@/app/api-client'
import { bareModelName } from '@/core/auth'
import { decryptSecret, hashToken } from '@/core/crypto'
import type { HarnessVendor, LoginOutcome, LoginSession, LoginSessionSnapshot } from '@/gateway/harnesses'
import type { AccountProbe } from '@/gateway/harnesses/quota'
import dayjs from '@/lib/dayjs'
import { formatQuotaWindowLabel } from '@/pages/UsagePage'

const NOW = dayjs('2026-12-29T10:20:00Z').valueOf()
const at = (iso: string): Date => dayjs(iso).toDate()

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

const setup = (slots: UsageSlot[] = []) => {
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
        createdAt: at('2026-12-01T00:00:00Z'),
        rotatedAt: null
      }),
    update: async (id, data) => tokens.put({ ...tokens.get(id), ...data })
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
    create: async ({ targets, ...data }) => models.put({ ...data, id: models.nextId(), targets: toTargets(targets) }),
    update: async (id, { targets, ...data }) => {
      const current = models.get(id)
      return models.put({ ...current, ...data, targets: targets === undefined ? current.targets : toTargets(targets) })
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

const read = async <T extends z.ZodType>(schema: T, response: Response): Promise<z.output<T>> => {
  const parsed = schema.safeParse(await response.json())
  if (!parsed.success) throw new Error(`HTTP ${response.status}: ${parsed.error.message}`)
  return parsed.data
}

const claudeKey = { kind: 'api_key', name: 'claude', vendor: 'anthropic', apiKey: 'sk-ant-very-secret' }

describe('tokens', () => {
  test('the plaintext is returned once and only its hash is kept', async () => {
    const { call, tokens } = setup()
    const response = await call('POST', '/tokens', { name: 'laptop' })
    expect(response.status).toBe(201)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const issued = await read(IssuedTokenSchema, response)
    expect(issued.token).toStartWith('rialto_')
    expect(issued.accessToken).toMatchObject({ restrictModels: false, allowedModels: [], rpmLimit: null })
    expect(tokens.get(issued.accessToken.id).tokenHash).toBe(hashToken(issued.token))

    const listed = await call('GET', '/tokens')
    const text = await listed.clone().text()
    expect(text).not.toContain('tokenHash')
    expect(text).not.toContain(issued.token)
    expect(text).not.toContain(hashToken(issued.token))
    expect((await read(TokenListSchema, listed)).tokens).toHaveLength(1)
  })

  test.each([
    ['no name', {}],
    ['a blank name', { name: '  ' }],
    ['a zero limit', { name: 't', rpmLimit: 0 }],
    ['a fractional limit', { name: 't', tpmLimit: 1.5 }],
    ['a past expiry', { name: 't', expiresAt: '2026-01-01T00:00:00Z' }],
    ['a chosen hash', { name: 't', tokenHash: 'abc' }]
  ])('refuses %s', async (_name, body) => {
    const { call, tokens } = setup()
    expect((await call('POST', '/tokens', body)).status).toBe(400)
    expect(tokens.rows.size).toBe(0)
  })

  test('a patch changes only what it names', async () => {
    const { call } = setup()
    const { accessToken } = await read(
      IssuedTokenSchema,
      await call('POST', '/tokens', { name: 't', restrictModels: true, allowedModels: ['a', 'a'], rpmLimit: 5 })
    )
    expect(accessToken.allowedModels).toEqual(['a'])
    const patched = await read(TokenResultSchema, await call('PATCH', `/tokens/${accessToken.id}`, { tpmLimit: 100 }))
    expect(patched.accessToken).toMatchObject({
      restrictModels: true,
      allowedModels: ['a'],
      rpmLimit: 5,
      tpmLimit: 100
    })
    const lifted = await read(TokenResultSchema, await call('PATCH', `/tokens/${accessToken.id}`, { rpmLimit: null }))
    expect(lifted.accessToken.rpmLimit).toBeNull()
    expect((await call('PATCH', `/tokens/${accessToken.id}`, { requestCount: 0 })).status).toBe(400)
  })

  test('rotating replaces the secret', async () => {
    const { call, tokens } = setup()
    const first = await read(IssuedTokenSchema, await call('POST', '/tokens', { name: 't' }))
    const second = await read(IssuedTokenSchema, await call('POST', `/tokens/${first.accessToken.id}/rotate`))
    expect(second.token).not.toBe(first.token)
    expect(tokens.get(first.accessToken.id).tokenHash).toBe(hashToken(second.token))
    expect(tokens.get(first.accessToken.id).rotatedAt).toEqual(dayjs(NOW).toDate())
  })

  test('unknown ids are 404', async () => {
    const { call } = setup()
    expect((await call('PATCH', '/tokens/nope', { name: 'x' })).status).toBe(404)
    expect((await call('POST', '/tokens/nope/rotate')).status).toBe(404)
    expect((await call('DELETE', '/tokens/nope')).status).toBe(404)
  })

  test('a write that a cross-site form could send is refused', async () => {
    const { app, tokens } = setup()
    const response = await app.request('/api/tokens', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ name: 'forged' })
    })
    expect(response.status).toBe(400)
    expect(tokens.rows.size).toBe(0)
  })
})

describe('accounts', () => {
  test('the secret is stored sealed and never returned', async () => {
    const { call, accounts } = setup()
    const response = await call('POST', '/accounts', claudeKey)
    const text = await response.clone().text()
    const { account } = await read(AccountResultSchema, response)
    expect(account).toMatchObject({ hasSecret: true, priority: 100, enabled: true, authStatus: 'unknown' })
    const sealed = accounts.get(account.id).secretEnc
    expect(sealed === null ? null : decryptSecret(sealed)).toBe('sk-ant-very-secret')

    const listed = await call('GET', '/accounts')
    for (const body of [text, await listed.clone().text()]) {
      expect(body).not.toContain('secretEnc')
      expect(body).not.toContain('very-secret')
      expect(body).not.toContain(String(sealed))
    }
    expect((await read(AccountListSchema, listed)).accounts).toHaveLength(1)
  })

  test('a CLI harness account derives configDir server-side and refuses operator-supplied configDir', async () => {
    const { call } = setup()
    const rejected = await call('POST', '/accounts', {
      kind: 'cli_harness',
      name: 'cc',
      vendor: 'claude_cli',
      configDir: '/etc/shadow'
    })
    expect(rejected.status).toBe(400)

    const { account } = await read(
      AccountResultSchema,
      await call('POST', '/accounts', { kind: 'cli_harness', name: 'cc', vendor: 'claude_cli' })
    )
    expect(account).toMatchObject({
      hasSecret: false,
      configDir: `claude_cli/${account.id}`,
      baseUrl: null
    })
    expect((await call('PATCH', `/accounts/${account.id}`, { secret: 'x' })).status).toBe(400)
    expect((await call('PATCH', `/accounts/${account.id}`, { configDir: '/tmp/other' })).status).toBe(400)
  })

  test.each([
    ['a CLI vendor on an API key account', { ...claudeKey, vendor: 'claude_cli' }],
    ['an API vendor on a CLI account', { kind: 'cli_harness', name: 'x', vendor: 'openai' }],
    ['a secret on a CLI account', { kind: 'cli_harness', name: 'x', vendor: 'agy_cli', apiKey: 'k' }],
    ['openai_compat without a base URL', { ...claudeKey, vendor: 'openai_compat' }],
    ['a base URL that is not http', { ...claudeKey, baseUrl: 'file:///etc/passwd' }],
    ['no key', { kind: 'api_key', name: 'x', vendor: 'openai' }],
    ['embedded username in baseUrl', { ...claudeKey, baseUrl: 'https://user@proxy.example.com' }],
    ['embedded credentials in baseUrl', { ...claudeKey, baseUrl: 'https://user:pass@proxy.example.com' }],
    ['plain http for anthropic', { ...claudeKey, baseUrl: 'http://proxy.example.com' }],
    ['loopback host for anthropic', { ...claudeKey, baseUrl: 'https://127.0.0.1:8080' }],
    ['localhost for openai', { ...claudeKey, vendor: 'openai', baseUrl: 'https://localhost:8080' }],
    ['RFC1918 host for gemini', { ...claudeKey, vendor: 'gemini', baseUrl: 'https://192.168.1.10/v1' }],
    ['Tailscale IP for anthropic', { ...claudeKey, baseUrl: 'https://100.64.1.2/v1' }],
    ['Tailscale domain for anthropic', { ...claudeKey, baseUrl: 'https://mac.tailnet.ts.net/v1' }],
    ['AWS IMDS for openai_compat', { ...claudeKey, vendor: 'openai_compat', baseUrl: 'http://169.254.169.254/latest' }],
    ['IPv6 link-local for openai_compat', { ...claudeKey, vendor: 'openai_compat', baseUrl: 'http://[fe80::1]/v1' }],
    [
      'GCP metadata host for openai_compat',
      { ...claudeKey, vendor: 'openai_compat', baseUrl: 'http://metadata.google.internal/computeMetadata' }
    ],
    ['0.0.0.0 for openai_compat', { ...claudeKey, vendor: 'openai_compat', baseUrl: 'http://0.0.0.0:8080/v1' }],
    [
      'IPv4-mapped IPv6 metadata for openai_compat',
      { ...claudeKey, vendor: 'openai_compat', baseUrl: 'http://[::ffff:169.254.169.254]/latest' }
    ]
  ])('refuses %s', async (_name, body) => {
    const { call, accounts } = setup()
    expect((await call('POST', '/accounts', body)).status).toBe(400)
    expect(accounts.rows.size).toBe(0)
  })

  test('allows local, RFC1918, and Tailscale baseUrls for openai_compat', async () => {
    const { call } = setup()
    for (const [index, baseUrl] of [
      'http://127.0.0.1:8000/v1',
      'http://localhost:11434/v1',
      'http://192.168.1.50:8000/v1',
      'https://mac-studio.tailnet.ts.net:8000/v1'
    ].entries()) {
      const response = await call('POST', '/accounts', {
        kind: 'api_key',
        name: `compat-${index}`,
        vendor: 'openai_compat',
        apiKey: 'local-key',
        baseUrl
      })
      expect(response.status).toBe(201)
    }
  })

  test('changing baseUrl origin on PATCH requires a new secret when a secret is stored', async () => {
    const { call, accounts } = setup()
    const { account } = await read(
      AccountResultSchema,
      await call('POST', '/accounts', { ...claudeKey, baseUrl: 'https://proxy-a.example.com/v1' })
    )

    // Same origin, different path: allowed without a new secret.
    const sameOrigin = await call('PATCH', `/accounts/${account.id}`, { baseUrl: 'https://proxy-a.example.com/v2' })
    expect(sameOrigin.status).toBe(200)

    // Different host without a new secret: refused.
    const diffHost = await call('PATCH', `/accounts/${account.id}`, { baseUrl: 'https://evil.example.com/v2' })
    expect(diffHost.status).toBe(400)

    // Different port without a new secret: refused.
    const diffPort = await call('PATCH', `/accounts/${account.id}`, { baseUrl: 'https://proxy-a.example.com:8443/v2' })
    expect(diffPort.status).toBe(400)

    // Clearing baseUrl back to vendor default without a new secret: refused.
    const clearedUrl = await call('PATCH', `/accounts/${account.id}`, { baseUrl: null })
    expect(clearedUrl.status).toBe(400)

    // Different host WITH a new secret: allowed and seals the new secret.
    const withNewSecret = await read(
      AccountResultSchema,
      await call('PATCH', `/accounts/${account.id}`, {
        baseUrl: 'https://proxy-b.example.com/v1',
        secret: 'sk-ant-rotated-secret'
      })
    )
    expect(withNewSecret.account.baseUrl).toBe('https://proxy-b.example.com/v1')
    const sealed = accounts.get(account.id).secretEnc
    expect(sealed === null ? null : decryptSecret(sealed)).toBe('sk-ant-rotated-secret')
  })

  test('a taken name is a 409, not a crash', async () => {
    const { call } = setup()
    const first = await read(AccountResultSchema, await call('POST', '/accounts', claudeKey))
    const response = await call('POST', '/accounts', claudeKey)
    expect(response.status).toBe(409)
    expect(await response.text()).toContain('already in use')

    const second = await read(AccountResultSchema, await call('POST', '/accounts', { ...claudeKey, name: 'claude-2' }))
    const conflictPatch = await call('PATCH', `/accounts/${second.account.id}`, { name: first.account.name })
    expect(conflictPatch.status).toBe(409)
    expect(await conflictPatch.text()).toContain('already in use')
  })

  test('PATCH enforces optimistic concurrency with expectedVersion and returns 409 on stale writes', async () => {
    const { call } = setup()
    const created = await read(AccountResultSchema, await call('POST', '/accounts', claudeKey))
    expect(created.account.version).toBe(0)

    // Matching expectedVersion succeeds and increments version.
    const firstPatch = await read(
      AccountResultSchema,
      await call('PATCH', `/accounts/${created.account.id}`, {
        priority: 50,
        expectedVersion: created.account.version
      })
    )
    expect(firstPatch.account.priority).toBe(50)
    expect(firstPatch.account.version).toBe(1)

    // Reusing the stale expectedVersion returns 409.
    const stalePatch = await call('PATCH', `/accounts/${created.account.id}`, {
      secret: 'sk-ant-stale-rotation',
      expectedVersion: created.account.version
    })
    expect(stalePatch.status).toBe(409)
    expect(await stalePatch.text()).toContain('modified concurrently')
  })

  test('replacing the secret forgets the old refusal and cooldown', async () => {
    const { call, accounts, cleared } = setup()
    const { account } = await read(AccountResultSchema, await call('POST', '/accounts', claudeKey))
    accounts.put({
      ...accounts.get(account.id),
      authStatus: 'invalid',
      authError: 'refused',
      cooldownUntil: dayjs(NOW + 60_000).toDate(),
      cooldownReason: 'limit'
    })

    const renamed = await read(AccountResultSchema, await call('PATCH', `/accounts/${account.id}`, { name: 'c2' }))
    expect(renamed.account).toMatchObject({ authStatus: 'invalid', cooldownReason: 'limit' })
    expect(cleared).toEqual([])

    const rotated = await read(AccountResultSchema, await call('PATCH', `/accounts/${account.id}`, { secret: 'new' }))
    expect(rotated.account).toMatchObject({
      authStatus: 'unknown',
      authError: null,
      authCheckedAt: dayjs(NOW).toISOString(),
      cooldownUntil: null
    })
    expect(cleared).toEqual([account.id])
  })

  test('clear-cooldown goes through the pool', async () => {
    const { call, accounts, cleared } = setup()
    const { account } = await read(AccountResultSchema, await call('POST', '/accounts', claudeKey))
    accounts.put({ ...accounts.get(account.id), cooldownUntil: dayjs(NOW + 60_000).toDate() })
    const result = await read(AccountResultSchema, await call('POST', `/accounts/${account.id}/clear-cooldown`))
    expect(result.account.cooldownUntil).toBeNull()
    expect(cleared).toEqual([account.id])
    expect((await call('POST', '/accounts/nope/clear-cooldown')).status).toBe(404)
  })

  test('a cooldown that has passed reads as none, and unreadable quota as unknown', async () => {
    const { call, accounts } = setup()
    const { account } = await read(AccountResultSchema, await call('POST', '/accounts', claudeKey))
    accounts.put({
      ...accounts.get(account.id),
      cooldownUntil: dayjs(NOW - 1).toDate(),
      cooldownReason: 'old',
      quotaJson: { nonsense: true }
    })
    const [listed] = (await read(AccountListSchema, await call('GET', '/accounts'))).accounts
    expect(listed).toMatchObject({ cooldownUntil: null, cooldownReason: null, quotaJson: null })
  })

  test('CLI harness versions, probe, login lifecycle, credentials, and delete cleanup', async () => {
    const { call, accounts, cleared, evicted, removedDirs, savedTokens, savedFiles, cancelledLogins } = setup()

    // Harness versions.
    const versions = await read(HarnessVersionsSchema, await call('GET', '/accounts/harnesses'))
    expect(versions.harnesses).toEqual({ claude_cli: '2.1.0', codex_cli: '0.180.0', agy_cli: null })

    // Create Claude, Codex, agy, and API key accounts.
    const { account: claudeCli } = await read(
      AccountResultSchema,
      await call('POST', '/accounts', { kind: 'cli_harness', name: 'claude-sub', vendor: 'claude_cli' })
    )
    const { account: codexCli } = await read(
      AccountResultSchema,
      await call('POST', '/accounts', { kind: 'cli_harness', name: 'codex-sub', vendor: 'codex_cli' })
    )
    const { account: agyCli } = await read(
      AccountResultSchema,
      await call('POST', '/accounts', { kind: 'cli_harness', name: 'agy-sub', vendor: 'agy_cli' })
    )
    const { account: apiAcc } = await read(AccountResultSchema, await call('POST', '/accounts', claudeKey))

    // Probe works on CLI, rejected on API key.
    expect((await call('POST', `/accounts/${apiAcc.id}/probe`)).status).toBe(400)
    const probed = await read(ProbeResultSchema, await call('POST', `/accounts/${agyCli.id}/probe`))
    expect(probed.probe.auth).toEqual({ state: 'live' })
    expect(probed.account.authStatus).toBe('live')

    // Headless login: rejected for Claude CLI & API key; works for Codex & agy.
    expect((await call('POST', `/accounts/${claudeCli.id}/login/start`)).status).toBe(400)
    expect((await call('POST', `/accounts/${apiAcc.id}/login/start`)).status).toBe(400)

    const codexStart = await read(LoginStartSchema, await call('POST', `/accounts/${codexCli.id}/login/start`))
    expect(codexStart.instructions).toEqual({
      url: 'https://auth.openai.com/device',
      userCode: 'ABCD-1234',
      needsCode: false
    })
    const codexStatus = await read(LoginStatusSchema, await call('GET', `/accounts/${codexCli.id}/login/status`))
    expect(codexStatus.active).toBe(true)
    const codexCancel = await read(LoginCancelSchema, await call('POST', `/accounts/${codexCli.id}/login/cancel`))
    expect(codexCancel.cancelled).toBe(true)
    expect(cancelledLogins).toContain(codexCli.id)

    // agy login with code submission.
    const agyStart = await read(LoginStartSchema, await call('POST', `/accounts/${agyCli.id}/login/start`))
    expect(agyStart.instructions.needsCode).toBe(true)
    const agySubmitted = await read(
      LoginCodeResultSchema,
      await call('POST', `/accounts/${agyCli.id}/login/code`, { code: 'auth-code-xyz' })
    )
    expect(agySubmitted.outcome).toEqual({ status: 'signed-in' })
    expect(cleared).toContain(agyCli.id)
    const agyAfter = await read(LoginStatusSchema, await call('GET', `/accounts/${agyCli.id}/login/status`))
    expect(agyAfter.active).toBe(false)
    expect(agyAfter.outcome).toEqual({ status: 'signed-in' })

    // Credentials: Claude setup token & Codex auth.json; validation errors.
    accounts.put({ ...accounts.get(claudeCli.id), authStatus: 'invalid', authError: 'expired' })
    const savedTokenRes = await read(
      AccountResultSchema,
      await call('POST', `/accounts/${claudeCli.id}/credentials`, { token: 'sk-ant-oat01-secret' })
    )
    expect(savedTokenRes.account.authStatus).toBe('unknown')
    expect(savedTokens).toEqual([{ accountId: claudeCli.id, token: 'sk-ant-oat01-secret' }])

    const savedFileRes = await read(
      AccountResultSchema,
      await call('POST', `/accounts/${codexCli.id}/credentials`, {
        filename: 'auth.json',
        content: JSON.stringify({ OPENAI_API_KEY: 'sk-test' })
      })
    )
    expect(savedFileRes.account.authStatus).toBe('unknown')
    expect(savedFiles).toEqual([
      {
        vendor: 'codex_cli',
        accountId: codexCli.id,
        filename: 'auth.json',
        content: JSON.stringify({ OPENAI_API_KEY: 'sk-test' })
      }
    ])

    // Bad credential payloads are 400.
    expect((await call('POST', `/accounts/${codexCli.id}/credentials`, { token: 'sk-ant-oat01-x' })).status).toBe(400)
    expect((await call('POST', `/accounts/${codexCli.id}/credentials`, { content: '{not json' })).status).toBe(400)
    expect(
      (await call('POST', `/accounts/${codexCli.id}/credentials`, { filename: '../evil.json', content: '{}' })).status
    ).toBe(400)
    expect((await call('POST', `/accounts/${codexCli.id}/credentials`, {})).status).toBe(400)

    // Delete cleans up pool eviction for all accounts and directory removal for CLI accounts only.
    expect((await call('DELETE', `/accounts/${apiAcc.id}`)).status).toBe(200)
    expect((await call('DELETE', `/accounts/${claudeCli.id}`)).status).toBe(200)
    expect(evicted).toEqual([apiAcc.id, claudeCli.id])
    expect(removedDirs).toEqual([{ vendor: 'claude_cli', accountId: claudeCli.id }])
  })

  test('deleting', async () => {
    const { call, accounts, evicted } = setup()
    const { account } = await read(AccountResultSchema, await call('POST', '/accounts', claudeKey))
    expect((await call('DELETE', `/accounts/${account.id}`)).status).toBe(200)
    expect(accounts.rows.size).toBe(0)
    expect(evicted).toEqual([account.id])
    expect((await call('DELETE', `/accounts/${account.id}`)).status).toBe(404)
  })
})

describe('models', () => {
  const route = {
    modelName: 'sonnet',
    targets: [
      { vendor: 'openai', upstreamModel: 'fallback', priority: 20 },
      { vendor: 'anthropic', upstreamModel: 'claude-sonnet', priority: 10 }
    ]
  }

  test('create, list in priority order, patch and delete', async () => {
    const { call, models } = setup()
    const { model } = await read(ModelResultSchema, await call('POST', '/models', route))
    expect(model).toMatchObject({ modality: 'chat', supportsTools: true, enabled: true, inputPer1M: null })
    expect(model.targets.map((target) => target.upstreamModel)).toEqual(['claude-sonnet', 'fallback'])

    const toggled = await read(ModelResultSchema, await call('PATCH', `/models/${model.id}`, { enabled: false }))
    expect(toggled.model).toMatchObject({ enabled: false, supportsTools: true })
    expect(toggled.model.targets).toHaveLength(2)

    const replaced = await read(
      ModelResultSchema,
      await call('PATCH', `/models/${model.id}`, {
        inputPer1M: 3,
        targets: [{ vendor: 'gemini', upstreamModel: 'flash' }]
      })
    )
    expect(replaced.model.inputPer1M).toBe(3)
    expect(replaced.model.targets).toMatchObject([{ vendor: 'gemini', priority: 100, accountId: null }])
    expect((await read(ModelListSchema, await call('GET', '/models'))).models).toHaveLength(1)

    expect((await call('DELETE', `/models/${model.id}`)).status).toBe(200)
    expect(models.rows.size).toBe(0)
    expect((await call('DELETE', `/models/${model.id}`)).status).toBe(404)
  })

  test.each([
    ['no targets', { modelName: 'm' }],
    ['an empty target list', { modelName: 'm', targets: [] }],
    ['the same target twice', { modelName: 'm', targets: [route.targets[0], route.targets[0]] }],
    ['a negative price', { ...route, outputPer1M: -1 }],
    ['an unknown modality', { ...route, modality: 'audio' }],
    ['a pin to no account', { modelName: 'm', targets: [{ ...route.targets[0], accountId: 'nope' }] }]
  ])('refuses %s', async (_name, body) => {
    const { call, models } = setup()
    expect((await call('POST', '/models', body)).status).toBe(400)
    expect(models.rows.size).toBe(0)
  })

  test('a pin must match the vendor, but a route outlives its pinned account', async () => {
    const { call } = setup()
    const { account } = await read(AccountResultSchema, await call('POST', '/accounts', claudeKey))
    const pinned = { vendor: 'anthropic', upstreamModel: 'claude-sonnet', accountId: account.id }
    const wrong = { modelName: 'm', targets: [{ ...pinned, vendor: 'openai' }] }
    expect((await call('POST', '/models', wrong)).status).toBe(400)

    const { model } = await read(ModelResultSchema, await call('POST', '/models', { ...route, targets: [pinned] }))
    await call('DELETE', `/accounts/${account.id}`)
    expect((await call('PATCH', `/models/${model.id}`, { inputPer1M: 1, targets: [pinned] })).status).toBe(200)
  })

  test('canonicalizes modelName on POST and PATCH and returns 409 on duplicate collision', async () => {
    const { call } = setup()
    const created = await read(
      ModelResultSchema,
      await call('POST', '/models', { ...route, modelName: 'models/gemini-2.5-pro' })
    )
    expect(created.model.modelName).toBe('gemini-2.5-pro')

    // Duplicate POST with either bare or prefixed name returns 409.
    expect((await call('POST', '/models', { ...route, modelName: 'gemini-2.5-pro' })).status).toBe(409)
    expect((await call('POST', '/models', { ...route, modelName: 'models/gemini-2.5-pro' })).status).toBe(409)

    // Patching the same route to its own canonical name succeeds.
    const selfPatched = await read(
      ModelResultSchema,
      await call('PATCH', `/models/${created.model.id}`, { modelName: 'models/gemini-2.5-pro' })
    )
    expect(selfPatched.model.modelName).toBe('gemini-2.5-pro')

    // Patching another route to collide after canonicalization returns 409.
    const other = await read(ModelResultSchema, await call('POST', '/models', { ...route, modelName: 'claude-sonnet' }))
    expect((await call('PATCH', `/models/${other.model.id}`, { modelName: 'models/gemini-2.5-pro' })).status).toBe(409)

    // Patching to a non-colliding prefixed name canonicalizes and succeeds.
    const renamed = await read(
      ModelResultSchema,
      await call('PATCH', `/models/${other.model.id}`, { modelName: 'models/gemini-2.5-flash' })
    )
    expect(renamed.model.modelName).toBe('gemini-2.5-flash')
  })

  test('batches pin lookups via findMany and validates uniqueness via findByName without list scan', async () => {
    const { call, findAccountCalls, findManyAccountCalls, listModelCalls } = setup()
    const { account: a1 } = await read(AccountResultSchema, await call('POST', '/accounts', claudeKey))
    const { account: a2 } = await read(
      AccountResultSchema,
      await call('POST', '/accounts', { kind: 'api_key', name: 'oa', vendor: 'openai', apiKey: 'sk-oa-secret' })
    )

    findAccountCalls.length = 0
    findManyAccountCalls.length = 0
    listModelCalls.value = 0

    const response = await call('POST', '/models', {
      modelName: 'batched-model',
      targets: [
        { vendor: 'anthropic', upstreamModel: 'claude-sonnet', accountId: a1.id, priority: 10 },
        { vendor: 'openai', upstreamModel: 'gpt-5', accountId: a2.id, priority: 20 }
      ]
    })
    expect(response.status).toBe(201)
    expect(findAccountCalls).toEqual([])
    expect(findManyAccountCalls).toEqual([[a1.id, a2.id]])
    expect(listModelCalls.value).toBe(0)
  })
})

describe('usage', () => {
  const slot = (start: string, over: Partial<UsageSlot> = {}): UsageSlot => ({
    slotStart: at(start),
    model: 'sonnet',
    requests: 1,
    errors: 0,
    failovers: 0,
    inputTokens: 100,
    outputTokens: 10,
    cacheReadTokens: 5,
    cacheWriteTokens: 2,
    costUsd: 0.5,
    unpriced: 0,
    ...over
  })

  test('classifies midstream errorCode as error and excludes 499 client cancellations', () => {
    expect(isErrorLog({ status: 200, errorCode: null })).toBe(false)
    expect(isErrorLog({ status: 200, errorCode: 'upstream_error' })).toBe(true)
    expect(isErrorLog({ status: 502, errorCode: 'upstream_error' })).toBe(true)
    expect(isErrorLog({ status: 400, errorCode: null })).toBe(true)
    expect(isErrorLog({ status: 499, errorCode: null })).toBe(false)
    expect(isErrorLog({ status: 499, errorCode: 'client_cancelled' })).toBe(false)
  })

  test('formats standard and prefixed quota window keys', () => {
    expect(formatQuotaWindowLabel('5h')).toBe('5-hour quota')
    expect(formatQuotaWindowLabel('7d')).toBe('Weekly quota')
    expect(formatQuotaWindowLabel('gemini-5h')).toBe('Gemini · 5-hour quota')
    expect(formatQuotaWindowLabel('agy.gemini-5h')).toBe('Agy Gemini · 5-hour quota')
    expect(formatQuotaWindowLabel('custom')).toBe('custom quota')
  })

  test('hourly buckets end with the current hour and add up to the totals', async () => {
    const { call, since } = setup([
      slot('2026-12-29T10:15:00Z'),
      slot('2026-12-29T10:00:00Z', { model: 'haiku', requests: 3, failovers: 2, costUsd: null, unpriced: 3 }),
      slot('2026-12-28T11:00:00Z', { errors: 1 })
    ])
    const overview = await read(OverviewSchema, await call('GET', '/usage/overview'))
    expect(since).toEqual([at('2026-12-28T11:00:00Z')])
    expect(overview).toMatchObject({ range: '24h', bucket: 'hour' })
    expect(overview.series).toHaveLength(24)
    expect(overview.series[0]).toMatchObject({ start: '2026-12-28T11:00:00.000Z', requests: 1, errors: 1 })
    expect(overview.series[23]).toMatchObject({ start: '2026-12-29T10:00:00.000Z', requests: 4 })
    expect(overview.totals).toMatchObject({
      requests: 5,
      errors: 1,
      failoverCount: 2,
      inputTokens: 300,
      outputTokens: 30,
      cacheReadTokens: 15,
      cacheWriteTokens: 6,
      costUsd: 1,
      unpricedRequests: 3
    })
    expect(overview.models.map((model) => [model.model, model.requests, model.costUsd])).toEqual([
      ['haiku', 3, null],
      ['sonnet', 2, 1]
    ])
  })

  test("a day is the viewer's day", async () => {
    // 15:30Z on the 28th is already the 29th nine hours east of UTC.
    const { call, since } = setup([slot('2026-12-28T15:30:00Z')])
    const overview = await read(OverviewSchema, await call('GET', '/usage/overview?range=7d&utcOffset=540'))
    expect(since).toEqual([at('2026-12-22T15:00:00Z')])
    expect(overview.series).toHaveLength(7)
    expect(overview.series[6]).toMatchObject({ start: '2026-12-28T15:00:00.000Z', requests: 1 })
  })

  test('nothing to price costs nothing, and no price at all is unknown', async () => {
    const empty = await read(OverviewSchema, await setup().call('GET', '/usage/overview?range=30d'))
    expect(empty.series).toHaveLength(30)
    expect(empty.totals.costUsd).toBe(0)
    const unpriced = setup([slot('2026-12-29T10:00:00Z', { costUsd: null, unpriced: 1 })])
    expect((await read(OverviewSchema, await unpriced.call('GET', '/usage/overview'))).totals.costUsd).toBeNull()
  })

  test('logs take filters, ignoring empty ones', async () => {
    const { call, filters } = setup()
    const { logs } = await read(LogListSchema, await call('GET', '/usage/logs?model=&accountId=a1'))
    expect(logs).toMatchObject([{ id: 'log-1', failoverCount: 1, createdAt: '2026-12-29T10:00:00.000Z' }])
    await call('GET', '/usage/logs?limit=5&model=sonnet&accessTokenId=t1')
    await call('GET', '/usage/logs?limit=26&offset=25&since=2026-12-28T11:00:00.000Z')
    expect(filters).toEqual([
      { limit: 50, accountId: 'a1' },
      { limit: 5, model: 'sonnet', accessTokenId: 't1' },
      { limit: 26, offset: 25, since: '2026-12-28T11:00:00.000Z' }
    ])
  })

  test.each([
    '/usage/overview?range=1y',
    '/usage/overview?utcOffset=9000',
    '/usage/logs?limit=0',
    '/usage/logs?limit=501'
  ])('refuses %s', async (path) => {
    expect((await setup().call('GET', path)).status).toBe(400)
  })
})

test('an unexpected failure does not leak its message', async () => {
  const app = createAdminRoutes({
    tokens: {
      list: () => Promise.reject(new Error('postgres.internal refused')),
      find: async () => null,
      create: () => Promise.reject(new Error('unused')),
      update: () => Promise.reject(new Error('unused')),
      remove: async () => false
    }
  })
  const response = await app.request('/tokens')
  expect(response.status).toBe(500)
  expect(await response.text()).not.toContain('postgres.internal')
})
