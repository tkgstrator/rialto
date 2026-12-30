import { describe, expect, test } from 'bun:test'
import { APICallError, type JSONObject } from '@ai-sdk/provider'
import { type AccountStore, classifyAccountError, createAccountPool, isRetryableError } from '@/core/account-pool'
import type { Account } from '@/generated/prisma/client'
import dayjs from '@/lib/dayjs'

const START = dayjs('2026-12-29T00:00:00Z').valueOf()
const at = (offsetMs: number) => dayjs(START + offsetMs).toDate()

const account = (id: string, overrides: Partial<Account> = {}): Account => ({
  id,
  name: id,
  kind: 'cli_harness',
  vendor: 'claude_cli',
  enabled: true,
  priority: 100,
  baseUrl: null,
  secretEnc: null,
  configDir: null,
  authStatus: 'live',
  authError: null,
  authCheckedAt: null,
  cooldownUntil: null,
  cooldownReason: null,
  consecutiveFailures: 0,
  quotaJson: null,
  quotaUpdatedAt: null,
  version: 0,
  createdAt: at(0),
  updatedAt: at(0),
  ...overrides
})

const quota = (utilizationPct: number, resetInMs = 3_600_000) => ({
  windows: [{ key: '5h', utilizationPct, resetAt: at(resetInMs).toISOString() }]
})

/** A pool over in-memory rows. `save: false` keeps writes from reaching them. */
const setup = (rows: Account[], { save = true } = {}) => {
  const clock = { ms: START }
  const table = new Map(rows.map((row) => [row.id, row]))
  const update = (id: string, change: Partial<Account>): void => {
    const row = table.get(id)
    if (save && row !== undefined) table.set(id, { ...row, ...change })
  }
  const store: AccountStore = {
    listEnabled: async (vendor) => [...table.values()].filter((row) => row.enabled && row.vendor === vendor),
    saveCooldown: async (id, record) => update(id, record),
    saveInvalid: async (id, { authError, authCheckedAt, ifUncheckedSince }) => {
      const row = table.get(id)
      if (
        ifUncheckedSince !== undefined &&
        row !== undefined &&
        row.authCheckedAt !== null &&
        row.authCheckedAt.getTime() >= ifUncheckedSince.getTime()
      ) {
        return
      }
      update(id, { authError, authCheckedAt, authStatus: 'invalid' })
    },
    saveLive: async (id, { authCheckedAt, ifUncheckedSince }) => {
      const row = table.get(id)
      if (row === undefined || row.authStatus !== 'unknown') return
      if (
        ifUncheckedSince !== undefined &&
        row.authCheckedAt !== null &&
        row.authCheckedAt.getTime() >= ifUncheckedSince.getTime()
      ) {
        return
      }
      update(id, { authStatus: 'live', authError: null, authCheckedAt })
    }
  }
  const pool = createAccountPool(store, () => clock.ms)
  const select = async (options = {}) =>
    (await pool.selectAccountsForVendor('claude_cli', options)).map((row) => row.id)
  return { clock, table, update, store, pool, select }
}

describe('ordering', () => {
  test('lower priority number first, then the most quota left, then name', async () => {
    const { select } = setup([
      account('spare', { priority: 200 }),
      account('busy', { quotaJson: quota(80) }),
      account('fresh-b', { quotaJson: quota(10) }),
      account('fresh-a', { quotaJson: quota(10) }),
      account('first', { priority: 1, quotaJson: quota(90) })
    ])
    expect(await select()).toEqual(['first', 'fresh-a', 'fresh-b', 'busy', 'spare'])
  })

  test('an exhausted account goes last whatever its priority, until its window resets', async () => {
    const { clock, select } = setup([
      account('exhausted', { priority: 1, quotaJson: quota(100, 60_000) }),
      account('other', { priority: 50 })
    ])
    expect(await select()).toEqual(['other', 'exhausted'])
    clock.ms += 60_000
    expect(await select()).toEqual(['exhausted', 'other'])
  })

  test('the fullest window decides, and an unreadable quota counts as unknown', async () => {
    const resetAt = at(3_600_000).toISOString()
    const { select } = setup([
      account('a', {
        quotaJson: {
          windows: [
            { key: '5h', utilizationPct: 5, resetAt },
            { key: '7d', utilizationPct: 70, resetAt }
          ]
        }
      }),
      account('b', { quotaJson: quota(50) }),
      account('c', { quotaJson: { unexpected: true } })
    ])
    expect(await select()).toEqual(['c', 'b', 'a'])
  })

  test('honours the vendor, a pin and accounts already tried', async () => {
    const { select } = setup([
      account('a'),
      account('b'),
      account('other', { vendor: 'openai' }),
      account('off', { enabled: false })
    ])
    expect(await select()).toEqual(['a', 'b'])
    expect(await select({ accountId: 'b' })).toEqual(['b'])
    expect(await select({ accountId: 'gone' })).toEqual([])
    expect(await select({ exclude: new Set(['a']) })).toEqual(['b'])
  })
})

describe('cooldown', () => {
  test('skips the account at once, before the write has landed', async () => {
    const { pool, select } = setup([account('a'), account('b')], { save: false })
    void pool.markAccountCooldown('a', { reason: '429' })
    expect(await select()).toEqual(['b'])
  })

  test('lasts as long as the upstream asked', async () => {
    const { clock, table, pool, select } = setup([account('a')])
    await pool.markAccountCooldown('a', { reason: 'rate limited', retryAfterMs: 90_000 })
    expect(table.get('a')).toMatchObject({
      cooldownUntil: at(90_000),
      cooldownReason: 'rate limited',
      consecutiveFailures: 1
    })
    clock.ms += 89_999
    expect(await select()).toEqual([])
    clock.ms += 1
    expect(await select()).toEqual(['a'])
  })

  test('backs off exponentially when it did not, up to 15 minutes', async () => {
    const { clock, table, pool } = setup([account('a')])
    const lengths: number[] = []
    for (const _ of Array.from({ length: 7 })) {
      await pool.markAccountCooldown('a', { reason: '429' })
      const until = table.get('a')?.cooldownUntil?.getTime()
      if (until === undefined) throw new Error('no cooldown was saved')
      lengths.push((until - clock.ms) / 1000)
      clock.ms = until
    }
    expect(lengths).toEqual([30, 60, 120, 240, 480, 900, 900])
  })

  test('uses a short 5s cooldown for an isolated 5xx, then escalates normally', async () => {
    const { clock, table, pool } = setup([account('a')])
    await pool.markAccountCooldown('a', { reason: '503 Service Unavailable' })
    expect(table.get('a')?.cooldownUntil).toEqual(at(5_000))
    clock.ms += 5_000
    await pool.markAccountCooldown('a', { reason: '503 Service Unavailable' })
    expect(table.get('a')?.cooldownUntil).toEqual(at(5_000 + 60_000))
  })

  test('requests that fail together count as one failure, and never shorten the cooldown', async () => {
    const { table, pool } = setup([account('a')])
    await Promise.all([
      pool.markAccountCooldown('a', { reason: '429', retryAfterMs: 60_000 }),
      pool.markAccountCooldown('a', { reason: '429' }),
      pool.markAccountCooldown('a', { reason: '429' })
    ])
    expect(table.get('a')).toMatchObject({ cooldownUntil: at(60_000), consecutiveFailures: 1 })
  })

  test('one saved before a restart still holds, and its back-off continues', async () => {
    const { clock, table, pool, select } = setup([account('a', { cooldownUntil: at(10_000), consecutiveFailures: 3 })])
    expect(await select()).toEqual([])
    clock.ms += 10_000
    expect(await select()).toEqual(['a'])
    await pool.markAccountCooldown('a', { reason: '529' })
    expect(table.get('a')).toMatchObject({ consecutiveFailures: 4, cooldownUntil: at(10_000 + 240_000) })
  })

  test('clearing returns the account to use', async () => {
    const { table, pool, select } = setup([account('a')])
    await pool.markAccountCooldown('a', { reason: '429' })
    await pool.clearAccountCooldown('a')
    expect(await select()).toEqual(['a'])
    expect(table.get('a')).toMatchObject({ cooldownUntil: null, cooldownReason: null, consecutiveFailures: 0 })
  })

  test('a success only clears a cooldown set before its attempt began', async () => {
    const { clock, pool, select } = setup([account('a')])
    const attemptStartedAtMs = clock.ms
    clock.ms += 5_000
    await pool.markAccountCooldown('a', { reason: '429', retryAfterMs: 60_000 })
    await pool.clearAccountCooldown('a', { attemptStartedAtMs })
    expect(await select()).toEqual([])
    clock.ms += 60_000
    await pool.clearAccountCooldown('a', { attemptStartedAtMs: clock.ms })
    expect(await select()).toEqual(['a'])
  })

  test('still applies when the database is down', async () => {
    const { store, clock } = setup([account('a')])
    const pool = createAccountPool(
      { ...store, saveCooldown: () => Promise.reject(new Error('database is down')) },
      () => clock.ms
    )
    await pool.markAccountCooldown('a', { reason: '429' })
    expect(await pool.selectAccountsForVendor('claude_cli')).toEqual([])
  })
})

describe('invalid credentials', () => {
  test('take the account out at once, and are saved', async () => {
    const { table, pool, select } = setup([account('a'), account('b')])
    const saved = pool.markAccountInvalid('a', 'token was revoked')
    expect(await select()).toEqual(['b'])
    await saved
    expect(table.get('a')).toMatchObject({
      authStatus: 'invalid',
      authError: 'token was revoked',
      authCheckedAt: at(0)
    })
  })

  test('never expire on their own, and end when a later check succeeds', async () => {
    const { clock, update, pool, select } = setup([account('a')])
    await pool.markAccountInvalid('a', 'revoked')
    clock.ms += 30 * 86_400_000
    expect(await select()).toEqual([])
    update('a', { authStatus: 'live', authError: null, authCheckedAt: dayjs(clock.ms).toDate() })
    expect(await select()).toEqual(['a'])
  })

  test('a stale "live" row does not bring the account back', async () => {
    const { pool, select } = setup([account('a', { authCheckedAt: at(-1_000) })], { save: false })
    await pool.markAccountInvalid('a', 'revoked')
    expect(await select()).toEqual([])
  })

  test('a stale in-flight failure does not invalidate a rotated credential', async () => {
    const { clock, table, update, pool, select } = setup([account('a', { authStatus: 'live', authCheckedAt: null })])
    const attemptStartedAtMs = clock.ms
    clock.ms += 1_000
    // Operator rotates the credential in DB and resets the pool.
    update('a', { authStatus: 'unknown', authError: null, authCheckedAt: dayjs(clock.ms).toDate() })
    await pool.clearAccountCooldown('a')
    clock.ms += 1_000
    await pool.markAccountInvalid('a', 'old key revoked', { attemptStartedAtMs })
    expect(table.get('a')).toMatchObject({ authStatus: 'unknown', authError: null, authCheckedAt: at(1_000) })
    expect(await select()).toEqual(['a'])
  })

  test('a stale in-flight failure is also guarded when rotation happened outside this process', async () => {
    const { clock, table, update, pool, select } = setup([account('a', { authStatus: 'live', authCheckedAt: null })])
    const attemptStartedAtMs = clock.ms
    clock.ms += 1_000
    update('a', { authStatus: 'unknown', authError: null, authCheckedAt: dayjs(clock.ms).toDate() })
    clock.ms += 1_000
    await pool.markAccountInvalid('a', 'old key revoked', { attemptStartedAtMs })
    expect(table.get('a')).toMatchObject({ authStatus: 'unknown', authError: null, authCheckedAt: at(1_000) })
    expect(await select()).toEqual(['a'])
  })

  test('promotes an unknown account to live on success, not on operator reset', async () => {
    const { clock, table, pool, select } = setup([
      account('a', { kind: 'api_key', vendor: 'claude_cli', authStatus: 'unknown', authCheckedAt: null })
    ])
    expect(await select()).toEqual(['a'])
    await pool.clearAccountCooldown('a')
    expect(table.get('a')).toMatchObject({ authStatus: 'unknown', authCheckedAt: null })

    clock.ms += 1_000
    await pool.clearAccountCooldown('a', { attemptStartedAtMs: clock.ms })
    expect(table.get('a')).toMatchObject({ authStatus: 'live', authError: null, authCheckedAt: at(1_000) })
  })

  test('evictAccount drops in-memory state after pending writes settle', async () => {
    const { clock, table, pool, select } = setup([account('a')])
    await pool.markAccountCooldown('a', { reason: '429', retryAfterMs: 60_000 })
    expect(await select()).toEqual([])
    // Simulate deletion + replacement with clean DB row, then evict stale memory state.
    table.set('a', account('a'))
    pool.evictAccount('a')
    await Promise.resolve()
    expect(await select()).toEqual(['a'])
    clock.ms += 1_000
    await pool.markAccountCooldown('a', { reason: '429' })
    expect(table.get('a')).toMatchObject({ consecutiveFailures: 1, cooldownUntil: at(1_000 + 30_000) })
  })
})

describe('error classification', () => {
  const apiError = (
    statusCode: number,
    responseHeaders: Record<string, string> = {},
    requestBodyValues: JSONObject = {},
    message = 'failed',
    responseBody?: string
  ) =>
    new APICallError({
      message,
      url: 'https://upstream.test',
      requestBodyValues,
      statusCode,
      responseHeaders,
      responseBody
    })
  const named = (name: string) => Object.assign(new Error(name), { name })

  test.each([
    [401, 'auth', true],
    [402, 'rate_limit', true],
    [403, 'forbidden', true],
    [429, 'rate_limit', true],
    [408, 'upstream', true],
    [500, 'upstream', true],
    [503, 'upstream', true],
    [529, 'upstream', true],
    [400, 'request', false],
    [404, 'request', false],
    [422, 'request', false]
  ] as const)('HTTP %i is %s', (status, kind, retryable) => {
    expect(classifyAccountError(apiError(status))).toMatchObject({ kind, status })
    // `openai` and `@google/genai` call it `status`.
    expect(classifyAccountError(Object.assign(new Error('failed'), { status })).kind).toBe(kind)
    expect(isRetryableError(apiError(status))).toBe(retryable)
  })

  test.each([
    ['API key not valid. Please pass a valid API key.', 'auth'],
    ['Error: invalid_api_key', 'auth'],
    ['API_KEY_INVALID', 'auth'],
    ['Invalid API key', 'auth'],
    ['This account is not active', 'auth'],
    ['Your credit balance is too low to access the Anthropic API', 'rate_limit'],
    ['Billing hard limit has been reached', 'rate_limit'],
    ['insufficient_quota', 'rate_limit'],
    ['Insufficient credit', 'rate_limit']
  ] as const)('HTTP 400 account failure %p is classified as %s and retryable', (message, kind) => {
    const err = apiError(400, {}, {}, message)
    expect(classifyAccountError(err)).toMatchObject({ kind, status: 400 })
    expect(isRetryableError(err)).toBe(true)

    const bodyErr = apiError(400, {}, {}, 'Bad Request', JSON.stringify({ error: { message } }))
    expect(classifyAccountError(bodyErr)).toMatchObject({ kind, status: 400 })
    expect(isRetryableError(bodyErr)).toBe(true)
  })

  test('a timeout is the upstream; an abort is the client', () => {
    expect(classifyAccountError(named('TimeoutError')).kind).toBe('upstream')
    expect(classifyAccountError(named('AbortError')).kind).toBe('aborted')
    expect(isRetryableError(named('AbortError'))).toBe(false)
  })

  test('finds a network error or a status under wrapper errors', () => {
    const reset = Object.assign(new Error('reset'), { code: 'ECONNRESET' })
    expect(isRetryableError(new TypeError('fetch failed', { cause: reset }))).toBe(true)
    const exhausted = Object.assign(new Error('gave up after 3 attempts'), { lastError: apiError(429) })
    expect(classifyAccountError(exhausted).kind).toBe('rate_limit')
  })

  test.each([new Error('bug'), new TypeError('x is not a function'), 'text', null, undefined])(
    'does not retry %p',
    (error) => expect(isRetryableError(error)).toBe(false)
  )

  test.each([
    [{ 'retry-after': '30' }, 30_000],
    [{ 'Retry-After': '30' }, 30_000],
    [{ 'retry-after-ms': '1500', 'retry-after': '2' }, 1_500],
    [{ 'retry-after': 'Tue, 29 Dec 2026 00:01:00 GMT' }, 60_000],
    [{ 'retry-after': 'soon' }, undefined],
    [{ 'retry-after': '-5' }, undefined],
    [{}, undefined]
  ])('reads retry-after from %p', (headers, expected) => {
    expect(classifyAccountError(apiError(429, { ...headers }), START).retryAfterMs).toBe(expected)
  })

  test('reads retry-after from a Headers object', () => {
    const error = Object.assign(new Error('failed'), { status: 429, headers: new Headers({ 'Retry-After': '7' }) })
    expect(classifyAccountError(error, START).retryAfterMs).toBe(7_000)
  })
})
