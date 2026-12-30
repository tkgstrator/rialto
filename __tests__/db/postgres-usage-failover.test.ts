/** One client request is one request, however many accounts it was billed to. */
import { expect, test } from 'bun:test'
import { createAdminRoutes } from '@/api/admin/index'
import { prismaUsageStore } from '@/api/admin/usage'
import { OverviewSchema } from '@/app/api-client'
import type { CanonicalChatResponse } from '@/core/ir'
import { pendingWrites } from '@/core/pending-writes'
import { getPrismaClient } from '@/db/client'
import dayjs from '@/lib/dayjs'
import { read } from '../api/admin-helpers'
import { account, createGateway, route } from '../gateway/helpers'
import { CHAT } from '../gateway/scripted'
import { describePostgres } from './postgres'

const answer = (unified: 'stop' | 'error', inputTokens: number, outputTokens: number): CanonicalChatResponse => ({
  id: 'x',
  model: 'm',
  createdAtMs: 0,
  content: [{ type: 'text', text: 'Hi' }],
  finishReason: { unified, raw: undefined },
  usage: { inputTokens, outputTokens, cacheReadTokens: 100, cacheWriteTokens: 0, reasoningTokens: 0 },
  warnings: []
})

const gatewayOver = (answers: Record<string, CanonicalChatResponse>) => {
  const routes = [route('gpt', [{ vendor: 'openai', upstreamModel: 'm' }], { inputPer1M: 1_000, outputPer1M: 10_000 })]
  return createGateway({
    accounts: Object.keys(answers).map((id, priority) => account(id, 'openai', { priority })),
    routes,
    deps: {
      chatExecutor: async ({ account: { id } }) => answers[id],
      store: {
        findRoute: async () => routes[0],
        listEnabledRoutes: async () => routes,
        saveLog: async (data) => {
          await getPrismaClient().requestLog.create({ data })
        }
      }
    }
  })
}

const overview = async () => {
  await pendingWrites.flush(5_000)
  return read(OverviewSchema, await createAdminRoutes({ usage: prismaUsageStore }).request('/usage/overview'))
}

describePostgres('PostgreSQL 17 usage of failovers', () => {
  test('a success after two billed failures is 1 request, 0 errors, 2 failovers, and all that was spent', async () => {
    const { post } = gatewayOver({ a: answer('error', 10, 1), b: answer('error', 20, 2), c: answer('stop', 40, 4) })
    expect((await post('/v1/chat/completions', CHAT)).status).toBe(200)
    const { totals, models, series } = await overview()

    const spent = {
      requests: 1,
      errors: 0,
      failoverCount: 2,
      inputTokens: 70,
      outputTokens: 7,
      cacheReadTokens: 300,
      unpricedRequests: 0
    }
    expect(totals).toMatchObject(spent)
    // 70 uncached and 300 cached at a tenth of the price, then 7 of output.
    expect(totals.costUsd).toBeCloseTo((100 * 1_000 + 7 * 10_000) / 1_000_000, 10)
    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({ model: 'gpt', ...spent })
    expect(series.reduce((sum, { requests }) => sum + requests, 0)).toBe(1)

    const rows = await getPrismaClient().requestLog.findMany({ orderBy: { failoverCount: 'asc' } })
    expect(rows.map(({ accountId, isTerminal }) => [accountId, isTerminal])).toEqual([
      ['a', false],
      ['b', false],
      ['c', true]
    ])
  })

  test('three billed failures and no answer are 1 request and 1 error', async () => {
    const { post } = gatewayOver({ a: answer('error', 10, 1), b: answer('error', 20, 2), c: answer('error', 40, 4) })
    expect((await post('/v1/chat/completions', CHAT)).status).toBe(502)
    expect((await overview()).totals).toMatchObject({
      requests: 1,
      errors: 1,
      failoverCount: 2,
      inputTokens: 70,
      outputTokens: 7
    })
  })

  test('a slot that holds only the attempts of a later request counts none', async () => {
    const createdAt = dayjs('2026-12-29T10:01:00.000Z')
    await getPrismaClient().requestLog.create({
      data: {
        vendor: 'openai',
        requestedModel: 'gpt',
        upstreamModel: 'm',
        surface: 'openai-chat',
        status: 502,
        errorCode: 'upstream_error',
        failoverCount: 1,
        isTerminal: false,
        inputTokens: 10,
        durationMs: 1,
        createdAt: createdAt.toDate()
      }
    })
    const slots = await prismaUsageStore.aggregate(createdAt.subtract(1, 'minute').toDate())
    expect(slots).toMatchObject([{ requests: 0, errors: 0, failovers: 0, inputTokens: 10, unpriced: 0, costUsd: null }])
  })
})
