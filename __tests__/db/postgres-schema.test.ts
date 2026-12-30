/**
 * What the database itself enforces: pins, cascades, CHECK constraints,
 * server-side timeouts, and the rights of a role that is not a superuser.
 */
import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { prismaAdminAccountStore } from '@/api/admin/accounts'
import { createAdminRoutes } from '@/api/admin/index'
import { prismaModelRouteStore } from '@/api/admin/models'
import { createPrismaClient, getPrismaClient } from '@/db/client'
import { assertSafeTestDatabaseUrl } from '../../e2e/db-guard'
import { describePostgres, requireUrl, settled } from './postgres'

describePostgres('PostgreSQL 17 stores integration', () => {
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
      settled(
        prisma.account.create({
          data: { name: 'neg-priority', kind: 'api_key', vendor: 'openai', priority: -1 }
        })
      )
    ).rejects.toThrow()

    await expect(
      settled(
        prisma.accessToken.create({
          data: { name: 'zero-rpm', tokenHash: 'hash-zero-rpm', prefix: 'rialto_0', rpmLimit: 0 }
        })
      )
    ).rejects.toThrow()

    await expect(
      settled(
        prisma.accessToken.create({
          data: { name: 'neg-tpm', tokenHash: 'hash-neg-tpm', prefix: 'rialto_1', tpmLimit: -5 }
        })
      )
    ).rejects.toThrow()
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
      await expect(settled(shortTimeoutClient.$queryRaw`SELECT pg_sleep(2)`)).rejects.toThrow(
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
    const dbName = assertSafeTestDatabaseUrl(baseUrl.toString())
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
