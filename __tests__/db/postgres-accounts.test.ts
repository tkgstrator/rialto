/** Optimistic concurrency on accounts, and the CAS guard of quota probes. */
import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { createAccountRoutes, prismaAdminAccountStore } from '@/api/admin/accounts'
import { GatewayError } from '@/core/ir'
import { getPrismaClient } from '@/db/client'
import { prismaProbeStore } from '@/gateway/harnesses/quota'
import dayjs from '@/lib/dayjs'
import { sk } from '../synthetic-secrets'
import { describePostgres } from './postgres'

describePostgres('PostgreSQL 17 stores integration', () => {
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
        apiKey: sk('ant', 'initial'),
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
        apiKey: sk('ant', 'dup')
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
      body: JSON.stringify({ secret: sk('ant', 'stale'), expectedVersion: 1 })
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
})
