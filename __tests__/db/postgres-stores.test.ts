/**
 * Real PostgreSQL 17 integration tests covering raw SQL aggregation,
 * optimistic concurrency, CAS probe guards, batched pin validation,
 * cascade deletes, batched retention pruning, CHECK constraints, and
 * server-side statement_timeout enforcement.
 *
 * Skipped cleanly when TEST_DATABASE_URL is unset so unit-only runs do not
 * require a local Postgres instance.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { createAccountRoutes, prismaAdminAccountStore } from '@/api/admin/accounts'
import { createAdminRoutes } from '@/api/admin/index'
import { prismaModelRouteStore } from '@/api/admin/models'
import { prismaUsageStore } from '@/api/admin/usage'
import { readEnv } from '@/core/env'
import { GatewayError } from '@/core/ir'
import { createPrismaClient, disconnectPrisma, getPrismaClient } from '@/db/client'
import { pruneExpiredRecords, readRetentionConfig } from '@/db/retention'
import { prismaProbeStore } from '@/gateway/harnesses/quota'
import dayjs from '@/lib/dayjs'
import { withEnv } from '../core/env-vars'

const testDatabaseUrl = readEnv('TEST_DATABASE_URL')

const assertSafeTestDatabase = (url: string): string => {
  const dbName = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''))
  if (!dbName.toLowerCase().includes('test')) {
    throw new Error(`Refusing to truncate non-test database "${dbName}" from TEST_DATABASE_URL`)
  }
  return dbName
}

describe('retention config fail-closed validation', () => {
  test.each(['0', '-1', '1.5', 'not-a-number', '3651'])(
    'throws on invalid RIALTO_LOG_RETENTION_DAYS=%s',
    async (bad) => {
      await withEnv({ RIALTO_LOG_RETENTION_DAYS: bad }, () => {
        expect(() => readRetentionConfig()).toThrow(/RIALTO_LOG_RETENTION_DAYS must be an integer between 1 and 3650/)
      })
    }
  )

  test.each(['0', '-7', '2.25', 'abc', '4000'])(
    'throws on invalid RIALTO_QUOTA_SNAPSHOT_RETENTION_DAYS=%s',
    async (bad) => {
      await withEnv({ RIALTO_QUOTA_SNAPSHOT_RETENTION_DAYS: bad }, () => {
        expect(() => readRetentionConfig()).toThrow(
          /RIALTO_QUOTA_SNAPSHOT_RETENTION_DAYS must be an integer between 1 and 3650/
        )
      })
    }
  )

  test('accepts valid integer retention env vars', async () => {
    await withEnv({ RIALTO_LOG_RETENTION_DAYS: '30', RIALTO_QUOTA_SNAPSHOT_RETENTION_DAYS: '7' }, () => {
      expect(readRetentionConfig()).toEqual({ logRetentionDays: 30, quotaSnapshotRetentionDays: 7 })
    })
  })
})

describe.skipIf(testDatabaseUrl === undefined)('PostgreSQL 17 stores integration', () => {
  const savedDatabaseUrl = process.env.DATABASE_URL

  const requireUrl = (): string => {
    if (testDatabaseUrl === undefined) throw new Error('TEST_DATABASE_URL is not set')
    return testDatabaseUrl
  }

  beforeAll(async () => {
    assertSafeTestDatabase(requireUrl())
    await disconnectPrisma()
    process.env.DATABASE_URL = requireUrl()
  })

  afterAll(async () => {
    await disconnectPrisma()
    if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = savedDatabaseUrl
  })

  beforeEach(async () => {
    assertSafeTestDatabase(requireUrl())
    const prisma = getPrismaClient()
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "AccountQuotaSnapshot", "RequestLog", "ModelRouteTarget", "ModelRoute", "AccessToken", "Account" CASCADE'
    )
  })

  test('prismaUsageStore.aggregate bins by 15 minutes, counts midstream errorCode, and excludes 499', async () => {
    const prisma = getPrismaClient()
    const slotBase = dayjs('2026-12-29T10:00:00.000Z')
    const baseRow = {
      vendor: 'anthropic' as const,
      requestedModel: 'claude-sonnet',
      upstreamModel: 'claude-sonnet-4-5',
      surface: 'openai-chat',
      modality: 'chat' as const,
      durationMs: 120
    }

    await prisma.requestLog.createMany({
      data: [
        {
          ...baseRow,
          status: 200,
          failoverCount: 0,
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 20,
          cacheWriteTokens: 10,
          costUsd: 0.25,
          errorCode: null,
          createdAt: slotBase.add(2, 'minute').toDate()
        },
        {
          ...baseRow,
          status: 200,
          failoverCount: 0,
          inputTokens: 40,
          outputTokens: 10,
          costUsd: null,
          errorCode: null,
          createdAt: slotBase.add(5, 'minute').toDate()
        },
        {
          ...baseRow,
          status: 200,
          failoverCount: 1,
          inputTokens: 30,
          outputTokens: 5,
          costUsd: null,
          errorCode: 'upstream_error',
          createdAt: slotBase.add(7, 'minute').toDate()
        },
        {
          ...baseRow,
          status: 499,
          failoverCount: 0,
          inputTokens: 10,
          outputTokens: 0,
          costUsd: null,
          errorCode: null,
          createdAt: slotBase.add(9, 'minute').toDate()
        },
        {
          ...baseRow,
          status: 499,
          failoverCount: 0,
          inputTokens: 10,
          outputTokens: 0,
          costUsd: null,
          errorCode: 'upstream_error',
          createdAt: slotBase.add(10, 'minute').toDate()
        },
        {
          ...baseRow,
          status: 502,
          failoverCount: 2,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: null,
          errorCode: 'upstream_error',
          createdAt: slotBase.add(12, 'minute').toDate()
        }
      ]
    })

    const slots = await prismaUsageStore.aggregate(slotBase.subtract(1, 'minute').toDate())
    expect(slots).toHaveLength(1)
    expect(slots[0]).toEqual({
      slotStart: slotBase.toDate(),
      model: 'claude-sonnet',
      requests: 6,
      // 200 + midstream errorCode and 502 count; both 499 cancellations are excluded.
      errors: 2,
      failovers: 3,
      inputTokens: 190,
      outputTokens: 65,
      cacheReadTokens: 20,
      cacheWriteTokens: 10,
      costUsd: 0.25,
      // Only the successful 200 row with costUsd === null and errorCode === null is unpriced.
      unpriced: 1
    })
  })

  test('prismaAdminAccountStore enforces monotonic version CAS under overlapping concurrent transactions and rapid same-ms writes', async () => {
    const capturedErrors: unknown[] = []
    const app = new Hono()
    app.onError((err, c) => {
      capturedErrors.push(err)
      const status = err instanceof GatewayError ? err.status : 500
      return c.json({ error: { message: err instanceof Error ? err.message : String(err) } }, status)
    })
    app.route(
      '/api/accounts',
      createAccountRoutes({
        store: prismaAdminAccountStore,
        pool: {
          clearAccountCooldown: async () => undefined,
          evictAccount: () => undefined
        },
        now: () => dayjs('2026-12-30T00:00:00.000Z').valueOf()
      })
    )

    const createRes = await app.request('/api/accounts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'api_key',
        name: 'pg-concurrency',
        vendor: 'anthropic',
        apiKey: 'sk-ant-initial',
        baseUrl: 'https://proxy-a.example.com/v1'
      })
    })
    expect(createRes.status).toBe(201)
    const { account: created } = await createRes.json()
    expect(created.version).toBe(0)

    // Duplicate name maps P2002 to 409 conflict.
    const dupRes = await app.request('/api/accounts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'api_key',
        name: 'pg-concurrency',
        vendor: 'anthropic',
        apiKey: 'sk-ant-dup'
      })
    })
    expect(dupRes.status).toBe(409)
    capturedErrors.length = 0

    // Real overlapping concurrent transactions using the exact same initial version (0).
    const [resA, resB] = await Promise.all([
      app.request(`/api/accounts/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ priority: 11, expectedVersion: created.version })
      }),
      app.request(`/api/accounts/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ priority: 22, expectedVersion: created.version })
      })
    ])

    const statuses = [resA.status, resB.status].sort((a, b) => a - b)
    expect(statuses).toEqual([200, 409])

    const winnerRes = resA.status === 200 ? resA : resB
    const loserRes = resA.status === 409 ? resA : resB
    const { account: winner } = await winnerRes.json()
    expect(winner.version).toBe(1)
    expect(await loserRes.text()).toContain('modified concurrently')

    // Confirm the losing concurrent request threw GatewayError with status 409.
    expect(capturedErrors).toHaveLength(1)
    expect(capturedErrors[0]).toBeInstanceOf(GatewayError)
    if (capturedErrors[0] instanceof GatewayError) {
      expect(capturedErrors[0].status).toBe(409)
    }

    // Same-millisecond rapid writes without any sleep still conflict deterministically.
    const rapidSuccess = await app.request(`/api/accounts/${created.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ priority: 33, expectedVersion: 1 })
    })
    expect(rapidSuccess.status).toBe(200)
    const { account: afterRapid } = await rapidSuccess.json()
    expect(afterRapid.version).toBe(2)

    const rapidStale = await app.request(`/api/accounts/${created.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: 'sk-ant-stale', expectedVersion: 1 })
    })
    expect(rapidStale.status).toBe(409)

    // Direct store update with stale version returns null.
    const direct = await prismaAdminAccountStore.update(created.id, { priority: 99 }, 1)
    expect(direct).toBeNull()
  })

  test('prismaProbeStore CAS guard blocks an older live probe from overwriting a newer invalid auth status', async () => {
    const prisma = getPrismaClient()
    const newerCheckedAt = dayjs('2026-12-29T12:00:00.000Z')
    const olderStartedAtMs = newerCheckedAt.subtract(5, 'second').valueOf()
    const newerStartedAtMs = newerCheckedAt.add(5, 'second').valueOf()

    const account = await prisma.account.create({
      data: {
        name: 'agy-cas-test',
        kind: 'cli_harness',
        vendor: 'agy_cli',
        authStatus: 'invalid',
        authError: 'token revoked',
        authCheckedAt: newerCheckedAt.toDate()
      }
    })

    const quota = {
      windows: [{ key: 'gemini-5h', utilizationPct: 35, resetAt: '2026-12-29T17:00:00.000Z' }]
    }

    // Older live probe must NOT overwrite newer invalid status or write snapshots.
    await prismaProbeStore.save(account.id, { auth: { state: 'live' }, quota }, olderStartedAtMs)
    const afterStale = await prisma.account.findUniqueOrThrow({ where: { id: account.id } })
    expect(afterStale.authStatus).toBe('invalid')
    expect(afterStale.authError).toBe('token revoked')
    expect(afterStale.authCheckedAt?.getTime()).toBe(newerCheckedAt.valueOf())
    expect(await prisma.accountQuotaSnapshot.count({ where: { accountId: account.id } })).toBe(0)

    // Newer live probe DOES update status and records snapshot.
    await prismaProbeStore.save(account.id, { auth: { state: 'live' }, quota }, newerStartedAtMs)
    const afterFresh = await prisma.account.findUniqueOrThrow({ where: { id: account.id } })
    expect(afterFresh.authStatus).toBe('live')
    expect(afterFresh.authError).toBeNull()
    expect(await prisma.accountQuotaSnapshot.count({ where: { accountId: account.id } })).toBe(1)
  })

  test('prismaModelRouteStore batched pin validation, ModelRouteTarget cascade, and DB constraints', async () => {
    const prisma = getPrismaClient()
    const app = new Hono()
    app.route(
      '/api',
      createAdminRoutes({
        accounts: prismaAdminAccountStore,
        models: prismaModelRouteStore,
        pool: {
          clearAccountCooldown: async () => undefined,
          evictAccount: () => undefined
        }
      })
    )

    const a1 = await prisma.account.create({
      data: { name: 'pin-anthropic', kind: 'api_key', vendor: 'anthropic', secretEnc: 'enc-1' }
    })
    const a2 = await prisma.account.create({
      data: { name: 'pin-openai', kind: 'api_key', vendor: 'openai', secretEnc: 'enc-2' }
    })

    const createdRes = await app.request('/api/models', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        modelName: 'multi-pin',
        targets: [
          { vendor: 'anthropic', upstreamModel: 'claude-sonnet', accountId: a1.id, priority: 10 },
          { vendor: 'openai', upstreamModel: 'gpt-5', accountId: a2.id, priority: 20 }
        ]
      })
    })
    expect(createdRes.status).toBe(201)
    const { model } = await createdRes.json()
    expect(await prisma.modelRouteTarget.count({ where: { routeId: model.id } })).toBe(2)

    // Wrong vendor pin is rejected cleanly.
    const badPinRes = await app.request('/api/models', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        modelName: 'bad-pin',
        targets: [{ vendor: 'openai', upstreamModel: 'gpt-5', accountId: a1.id }]
      })
    })
    expect(badPinRes.status).toBe(400)

    // Deleting the route cascades to ModelRouteTarget.
    const delRes = await app.request(`/api/models/${model.id}`, { method: 'DELETE' })
    expect(delRes.status).toBe(200)
    expect(await prisma.modelRouteTarget.count({ where: { routeId: model.id } })).toBe(0)

    // Partial index, capturedAt index, and CHECK constraints from 20261230000000_db_hardening are active.
    const indexes = await prisma.$queryRaw<Array<{ indexname: string }>>`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = current_schema()
        AND indexname IN ('ModelRouteTarget_accountId_idx', 'AccountQuotaSnapshot_capturedAt_idx')
      ORDER BY indexname`
    expect(indexes.map((row) => row.indexname)).toEqual([
      'AccountQuotaSnapshot_capturedAt_idx',
      'ModelRouteTarget_accountId_idx'
    ])

    await expect(
      prisma.account.create({
        data: { name: 'neg-priority', kind: 'api_key', vendor: 'openai', priority: -1 }
      })
    ).rejects.toThrow()

    await expect(
      prisma.accessToken.create({
        data: { name: 'zero-rpm', tokenHash: 'hash-zero-rpm', prefix: 'rialto_0', rpmLimit: 0 }
      })
    ).rejects.toThrow()

    await expect(
      prisma.accessToken.create({
        data: { name: 'neg-tpm', tokenHash: 'hash-neg-tpm', prefix: 'rialto_1', tpmLimit: -5 }
      })
    ).rejects.toThrow()
  })

  test('pruneExpiredRecords removes old rows in bounded batches while keeping recent rows', async () => {
    const prisma = getPrismaClient()
    const now = dayjs('2026-12-30T00:00:00.000Z')
    const account = await prisma.account.create({
      data: { name: 'retention-acct', kind: 'cli_harness', vendor: 'agy_cli' }
    })

    const oldLogTime = now.subtract(95, 'day').toDate()
    const freshLogTime = now.subtract(5, 'day').toDate()
    await prisma.requestLog.createMany({
      data: [
        ...Array.from({ length: 5 }, (_, index) => ({
          vendor: 'anthropic' as const,
          requestedModel: `old-${index}`,
          upstreamModel: 'claude-sonnet',
          surface: 'openai-chat',
          status: 200,
          durationMs: 50,
          createdAt: oldLogTime
        })),
        ...Array.from({ length: 2 }, (_, index) => ({
          vendor: 'anthropic' as const,
          requestedModel: `fresh-${index}`,
          upstreamModel: 'claude-sonnet',
          surface: 'openai-chat',
          status: 200,
          durationMs: 50,
          createdAt: freshLogTime
        }))
      ]
    })

    const oldSnapTime = now.subtract(20, 'day').toDate()
    const freshSnapTime = now.subtract(2, 'day').toDate()
    await prisma.accountQuotaSnapshot.createMany({
      data: [
        ...Array.from({ length: 5 }, (_, index) => ({
          accountId: account.id,
          windowKey: `old-w-${index}`,
          utilizationPct: 50,
          capturedAt: oldSnapTime
        })),
        ...Array.from({ length: 2 }, (_, index) => ({
          accountId: account.id,
          windowKey: `fresh-w-${index}`,
          utilizationPct: 25,
          capturedAt: freshSnapTime
        }))
      ]
    })

    const result = await pruneExpiredRecords(prisma, {
      logRetentionDays: 90,
      quotaSnapshotRetentionDays: 14,
      batchSize: 2,
      now: now.toDate()
    })
    expect(result).toEqual({ requestLogsDeleted: 5, quotaSnapshotsDeleted: 5 })
    expect(await prisma.requestLog.count()).toBe(2)
    expect(await prisma.accountQuotaSnapshot.count()).toBe(2)
  })

  test('statement_timeout, lock_timeout, and application_name are configured and cancel slow queries', async () => {
    const prisma = getPrismaClient()
    const settings = await prisma.$queryRaw<
      Array<{ statement_timeout: string; lock_timeout: string; application_name: string }>
    >`
      SELECT
        current_setting('statement_timeout') AS statement_timeout,
        current_setting('lock_timeout') AS lock_timeout,
        current_setting('application_name') AS application_name`
    expect(settings).toEqual([
      {
        statement_timeout: '25s',
        lock_timeout: '5s',
        application_name: 'rialto'
      }
    ])

    const shortTimeoutClient = createPrismaClient(requireUrl(), { statementTimeoutMs: 150 })
    try {
      const startedAt = performance.now()
      await expect(shortTimeoutClient.$queryRaw`SELECT pg_sleep(2)`).rejects.toThrow(
        /canceling statement due to statement timeout/i
      )
      expect(performance.now() - startedAt).toBeLessThan(1_500)
    } finally {
      await shortTimeoutClient.$disconnect()
    }
  })

  test('non-superuser runtime role supports Prisma DML CRUD and is denied DDL with SQLSTATE 42501', async () => {
    const prisma = getPrismaClient()
    const baseUrl = new URL(requireUrl())
    const dbName = assertSafeTestDatabase(baseUrl.toString())
    const roleName = `rialto_app_test_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const rolePassword = `rialto_app_pw_${randomUUID().replace(/-/g, '')}`
    let created = false
    let runtimeClient: ReturnType<typeof createPrismaClient> | null = null

    try {
      await prisma.$executeRawUnsafe(
        `CREATE ROLE "${roleName}" LOGIN PASSWORD '${rolePassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION`
      )
      created = true

      await prisma.$executeRawUnsafe(`
        DO $$
        BEGIN
          REVOKE CREATE ON SCHEMA public FROM PUBLIC;
          REVOKE CREATE ON SCHEMA public FROM "${roleName}";
          GRANT CONNECT ON DATABASE "${dbName}" TO "${roleName}";
          GRANT USAGE ON SCHEMA public TO "${roleName}";
          GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${roleName}";
          GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO "${roleName}";
          IF to_regclass('public."_prisma_migrations"') IS NOT NULL THEN
            REVOKE ALL ON TABLE public."_prisma_migrations" FROM "${roleName}";
          END IF;
        END
        $$;
      `)

      const runtimeUrl = new URL(baseUrl.toString())
      runtimeUrl.username = roleName
      runtimeUrl.password = rolePassword
      runtimeClient = createPrismaClient(runtimeUrl.toString())

      const createdAccount = await runtimeClient.account.create({
        data: { name: 'least-priv-account', kind: 'api_key', vendor: 'openai', secretEnc: 'enc-secret' }
      })
      expect(createdAccount.version).toBe(0)

      const fetched = await runtimeClient.account.findUniqueOrThrow({ where: { id: createdAccount.id } })
      expect(fetched.name).toBe('least-priv-account')

      const updated = await runtimeClient.account.update({
        where: { id: createdAccount.id },
        data: { priority: 55, version: { increment: 1 } }
      })
      expect(updated.priority).toBe(55)
      expect(updated.version).toBe(1)

      await runtimeClient.account.delete({ where: { id: createdAccount.id } })
      expect(await runtimeClient.account.findUnique({ where: { id: createdAccount.id } })).toBeNull()

      const ddlError = await runtimeClient
        .$executeRawUnsafe('CREATE TABLE rialto_forbidden_ddl (id INTEGER PRIMARY KEY)')
        .then(
          () => null,
          (error: unknown) => error
        )
      expect(ddlError).not.toBeNull()
      const ddlText = JSON.stringify(ddlError, Object.getOwnPropertyNames(ddlError))
      expect(ddlText).toMatch(/42501|permission denied/i)
    } finally {
      if (runtimeClient !== null) {
        await runtimeClient.$disconnect()
      }
      if (created) {
        await prisma.$executeRawUnsafe(`
          DO $$
          BEGIN
            REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM "${roleName}";
            REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM "${roleName}";
            REVOKE ALL PRIVILEGES ON SCHEMA public FROM "${roleName}";
            REVOKE ALL PRIVILEGES ON DATABASE "${dbName}" FROM "${roleName}";
            DROP OWNED BY "${roleName}";
            DROP ROLE "${roleName}";
          END
          $$;
        `)
      }
    }
  })
})
