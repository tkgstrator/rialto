/** /api/usage: the overview's buckets and the request log. */
import { describe, expect, test } from 'bun:test'
import type { UsageSlot } from '@/api/admin/usage'
import { LogListSchema, OverviewSchema } from '@/app/api-client'
import { isErrorLog } from '@/core/request-outcome'
import { formatQuotaWindowLabel } from '@/pages/UsagePage'
import { at, read, setup } from './admin-helpers'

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
    // The billed attempts of a request that ended in the next slot.
    const attempts = setup([slot('2026-12-29T10:00:00Z', { requests: 0, costUsd: null })])
    const { totals } = await read(OverviewSchema, await attempts.call('GET', '/usage/overview'))
    expect(totals).toMatchObject({ requests: 0, inputTokens: 100, costUsd: null })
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
