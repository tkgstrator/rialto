/** Two operators editing the same token or model route at the same time. */
import { expect, test } from 'bun:test'
import { createAdminRoutes } from '@/api/admin/index'
import { prismaModelRouteStore } from '@/api/admin/models'
import { prismaTokenStore } from '@/api/admin/tokens'
import { createClientAuth } from '@/core/auth'
import { pendingWrites } from '@/core/pending-writes'
import { createRateLimiter } from '@/core/rate-limit'
import { getPrismaClient } from '@/db/client'
import { createServer } from '@/server'
import { describePostgres } from './postgres'

const call = (method: string, path: string, body?: unknown) =>
  createAdminRoutes().request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  })

const statusesOf = (responses: Response[]): number[] => responses.map(({ status }) => status).sort((a, b) => a - b)

const issueToken = async (): Promise<{ id: string; version: number; plaintext: string }> => {
  const { token, accessToken } = await (await call('POST', '/tokens', { name: 'shared' })).json()
  return { id: accessToken.id, version: accessToken.version, plaintext: token }
}

const target = (upstreamModel: string) => ({ vendor: 'openai', upstreamModel })

const createRoute = async (): Promise<{ id: string; version: number }> => {
  const response = await call('POST', '/models', { modelName: 'gpt', targets: [target('original')] })
  return (await response.json()).model
}

describePostgres('PostgreSQL 17 versions of tokens and model routes', () => {
  test('of two token edits made from the same version, one wins and the other is a 409', async () => {
    const { id, version } = await issueToken()
    expect(version).toBe(0)
    const names = ['first', 'second']
    const responses = await Promise.all(
      names.map((name) => call('PATCH', `/tokens/${id}`, { name, expectedVersion: version }))
    )
    expect(statusesOf(responses)).toEqual([200, 409])
    const winner = names[responses.findIndex(({ status }) => status === 200)]
    expect(await prismaTokenStore.find(id)).toMatchObject({ name: winner, version: 1 })
  })

  test('of two rotations, the loser does not replace the secret the winner was shown', async () => {
    const { id, version } = await issueToken()
    const responses = await Promise.all(
      [1, 2].map(() => call('POST', `/tokens/${id}/rotate`, { expectedVersion: version }))
    )
    expect(statusesOf(responses)).toEqual([200, 409])
    const issued = await responses.filter(({ status }) => status === 200)[0].json()
    const row = await getPrismaClient().accessToken.findUniqueOrThrow({ where: { id } })
    expect(row).toMatchObject({ version: 1, prefix: issued.accessToken.prefix })
  })

  test('an edit or a rotation without a version is a 400 that changes nothing', async () => {
    const { id } = await issueToken()
    const before = await getPrismaClient().accessToken.findUniqueOrThrow({ where: { id } })
    expect((await call('PATCH', `/tokens/${id}`, { name: 'blind' })).status).toBe(400)
    expect((await call('POST', `/tokens/${id}/rotate`)).status).toBe(400)
    expect(await getPrismaClient().accessToken.findUniqueOrThrow({ where: { id } })).toEqual(before)
  })

  test('using a token does not make an open edit of it stale', async () => {
    const { id, version, plaintext } = await issueToken()
    const app = createServer({ clientAuth: createClientAuth({ limiter: createRateLimiter() }) })
    const used = await app.request('/v1/models', { headers: { authorization: `Bearer ${plaintext}` } })
    expect(used.status).toBe(200)
    await pendingWrites.flush(5_000)
    const row = await getPrismaClient().accessToken.findUniqueOrThrow({ where: { id } })
    expect(row).toMatchObject({ requestCount: 1, version })
    expect(row.lastUsedAt).not.toBeNull()
    expect((await call('PATCH', `/tokens/${id}`, { rpmLimit: 5, expectedVersion: version })).status).toBe(200)
  })

  test('of two route edits made from the same version, only the winner replaces the targets', async () => {
    const { id, version } = await createRoute()
    const models = ['first', 'second']
    const responses = await Promise.all(
      models.map((name) => call('PATCH', `/models/${id}`, { targets: [target(name)], expectedVersion: version }))
    )
    expect(statusesOf(responses)).toEqual([200, 409])
    const winner = models[responses.findIndex(({ status }) => status === 200)]
    const row = await prismaModelRouteStore.find(id)
    expect(row?.version).toBe(1)
    expect(row?.targets.map(({ upstreamModel }) => upstreamModel)).toEqual([winner])
  })

  test('a failed route edit leaves the version alone, and one without a version is a 400', async () => {
    const { id } = await createRoute()
    await call('POST', '/models', { modelName: 'taken', targets: [target('x')] })
    expect((await call('PATCH', `/models/${id}`, { modelName: 'taken', expectedVersion: 0 })).status).toBe(409)
    expect((await prismaModelRouteStore.find(id))?.version).toBe(0)
    expect((await call('PATCH', `/models/${id}`, { enabled: false })).status).toBe(400)
    expect((await call('PATCH', `/models/${id}`, { enabled: false, expectedVersion: 0 })).status).toBe(200)
    expect(await prismaModelRouteStore.find(id)).toMatchObject({ enabled: false, version: 1 })
    expect(await prismaModelRouteStore.update(id, { enabled: true }, 0)).toBeNull()
  })
})
