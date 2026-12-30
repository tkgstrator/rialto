/**
 * /usage: what was spent, and by whom.
 *
 * A request that failed over has a row for each attempt that was billed. Only
 * its terminal row counts as a request, an error or failovers; tokens and cost
 * were spent by every one of them.
 *
 * The database sums RequestLog into 15-minute slots per model, so the number
 * of rows read does not grow with traffic. The slots are then folded into the
 * buckets of the chart here, in the viewer's time zone: every UTC offset in
 * use is a multiple of 15 minutes.
 */
import { Hono } from 'hono'
import { z } from 'zod'
import { getPrismaClient } from '@/db/client'
import type { RequestLog } from '@/generated/prisma/client'
import dayjs from '@/lib/dayjs'
import { type AdminAccountStore, toAccountView } from './accounts'
import { parseInput } from './tokens'

const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS

const RANGES = {
  '24h': { bucket: 'hour', sizeMs: HOUR_MS, count: 24 },
  '7d': { bucket: 'day', sizeMs: DAY_MS, count: 7 },
  '30d': { bucket: 'day', sizeMs: DAY_MS, count: 30 }
} as const

type Range = keyof typeof RANGES

// --------------------------------------------------------------- schemas

const OverviewQuerySchema = z.object({
  range: z.enum(['24h', '7d', '30d']).default('24h'),
  /** Minutes east of UTC, so that a "day" is the viewer's day. */
  utcOffset: z.coerce.number().int().min(-840).max(840).default(0)
})

const LogsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(50),
  offset: z.coerce.number().int().min(0).max(10_000).optional(),
  since: z.iso.datetime({ offset: true }).optional(),
  model: z.string().nonempty().optional(),
  accountId: z.string().nonempty().optional(),
  accessTokenId: z.string().nonempty().optional()
})

export type LogsFilter = z.output<typeof LogsQuerySchema>

const SlotSchema = z.object({
  slotStart: z.date(),
  model: z.string().nonempty(),
  requests: z.number(),
  errors: z.number(),
  failovers: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  /** Null when no request in the slot has a price. */
  costUsd: z.number().nullable(),
  /** Successful requests whose price is unknown. */
  unpriced: z.number()
})

export type UsageSlot = z.output<typeof SlotSchema>

// ----------------------------------------------------------------- store

export interface UsageStore {
  aggregate: (since: Date) => Promise<UsageSlot[]>
  /** Newest first. */
  listLogs: (filter: LogsFilter) => Promise<RequestLog[]>
}

export const prismaUsageStore: UsageStore = {
  aggregate: async (since) => {
    // ::int and ::float8 keep Postgres from answering with bigint.
    const rows = await getPrismaClient().$queryRaw`
      SELECT date_bin('15 minutes', "createdAt", TIMESTAMP '2000-01-01') AS "slotStart",
             "requestedModel" AS "model",
             (count(*) FILTER (WHERE "isTerminal"))::int AS "requests",
             (count(*) FILTER (WHERE "isTerminal" AND ("status" >= 400 OR "errorCode" IS NOT NULL) AND "status" <> 499))::int AS "errors",
             coalesce(sum("failoverCount") FILTER (WHERE "isTerminal"), 0)::int AS "failovers",
             sum("inputTokens")::float8 AS "inputTokens",
             sum("outputTokens")::float8 AS "outputTokens",
             sum("cacheReadTokens")::float8 AS "cacheReadTokens",
             sum("cacheWriteTokens")::float8 AS "cacheWriteTokens",
             sum("costUsd")::float8 AS "costUsd",
             (count(*) FILTER (WHERE "isTerminal" AND "costUsd" IS NULL AND "status" < 400
                                       AND "errorCode" IS NULL))::int AS "unpriced"
      FROM "RequestLog"
      WHERE "createdAt" >= ${since}
      GROUP BY 1, 2`
    return parseRows(rows)
  },
  listLogs: ({ limit, offset, since, model, accountId, accessTokenId }) =>
    getPrismaClient().requestLog.findMany({
      where: {
        requestedModel: model,
        accountId,
        accessTokenId,
        ...(since === undefined ? {} : { createdAt: { gte: dayjs(since).toDate() } })
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      ...(offset === undefined ? {} : { skip: offset })
    })
}

// A row of the wrong shape is a bug in the query above, not bad input.
const parseRows = (rows: unknown): UsageSlot[] => {
  const parsed = z.array(SlotSchema).safeParse(rows)
  if (!parsed.success) throw new Error('The usage query returned an unexpected shape', { cause: parsed.error })
  return parsed.data
}

// ------------------------------------------------------------ aggregation

const emptyTotals = () => ({
  requests: 0,
  errors: 0,
  failoverCount: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  pricedCostUsd: 0,
  priced: false,
  unpricedRequests: 0
})

type Totals = ReturnType<typeof emptyTotals>

const add = (totals: Totals, slot: UsageSlot): Totals => ({
  requests: totals.requests + slot.requests,
  errors: totals.errors + slot.errors,
  failoverCount: totals.failoverCount + slot.failovers,
  inputTokens: totals.inputTokens + slot.inputTokens,
  outputTokens: totals.outputTokens + slot.outputTokens,
  cacheReadTokens: totals.cacheReadTokens + slot.cacheReadTokens,
  cacheWriteTokens: totals.cacheWriteTokens + slot.cacheWriteTokens,
  pricedCostUsd: totals.pricedCostUsd + (slot.costUsd === null ? 0 : slot.costUsd),
  priced: totals.priced || slot.costUsd !== null,
  unpricedRequests: totals.unpricedRequests + slot.unpriced
})

// A slot can hold the billed attempts of a request that ended in the next.
const hasSpending = ({ requests, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }: Totals): boolean =>
  requests + inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens > 0

// Unknown is not free: with something spent but no price for it, say null.
const finish = (totals: Totals) => {
  const { pricedCostUsd, priced, ...shown } = totals
  return { ...shown, costUsd: !priced && hasSpending(totals) ? null : pricedCostUsd }
}

const groupBy = (slots: UsageSlot[], keyOf: (slot: UsageSlot) => string): Map<string, Totals> => {
  const groups = new Map<string, Totals>()
  for (const slot of slots) {
    const key = keyOf(slot)
    const current = groups.get(key)
    groups.set(key, add(current === undefined ? emptyTotals() : current, slot))
  }
  return groups
}

/** The chart's buckets, oldest first; the last one holds `nowMs`. */
const bucketStarts = (range: Range, nowMs: number, utcOffset: number): number[] => {
  const { sizeMs, count } = RANGES[range]
  const offsetMs = utcOffset * 60_000
  const current = Math.floor((nowMs + offsetMs) / sizeMs) * sizeMs - offsetMs
  return Array.from({ length: count }, (_, index) => current - (count - 1 - index) * sizeMs)
}

const summarize = (slots: UsageSlot[], range: Range, starts: number[]) => {
  const { bucket, sizeMs } = RANGES[range]
  const first = starts[0]
  const buckets = groupBy(slots, (slot) => String(Math.floor((slot.slotStart.getTime() - first) / sizeMs)))
  const models = [...groupBy(slots, (slot) => slot.model)]
    .map(([model, totals]) => ({ model, ...finish(totals) }))
    .sort((a, b) => b.requests - a.requests || a.model.localeCompare(b.model))
  return {
    range,
    bucket,
    from: dayjs(first).toISOString(),
    totals: finish(slots.reduce(add, emptyTotals())),
    series: starts.map((start, index) => {
      const totals = buckets.get(String(index))
      return { start: dayjs(start).toISOString(), ...finish(totals === undefined ? emptyTotals() : totals) }
    }),
    models
  }
}

// ---------------------------------------------------------------- routes

const toLogView = (log: RequestLog) => ({
  id: log.id,
  accessTokenId: log.accessTokenId,
  accountId: log.accountId,
  vendor: log.vendor,
  requestedModel: log.requestedModel,
  upstreamModel: log.upstreamModel,
  surface: log.surface,
  modality: log.modality,
  status: log.status,
  failoverCount: log.failoverCount,
  isTerminal: log.isTerminal,
  inputTokens: log.inputTokens,
  outputTokens: log.outputTokens,
  cacheReadTokens: log.cacheReadTokens,
  cacheWriteTokens: log.cacheWriteTokens,
  costUsd: log.costUsd,
  durationMs: log.durationMs,
  errorCode: log.errorCode,
  createdAt: log.createdAt.toISOString()
})

// `?model=` is a filter left empty, not a model named "".
const nonEmpty = (query: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(query).filter(([, value]) => value.length > 0))

export const createUsageRoutes = (
  store: UsageStore,
  accounts: Pick<AdminAccountStore, 'list'>,
  now: () => number
): Hono => {
  const app = new Hono()

  app.get('/overview', async (c) => {
    const { range, utcOffset } = parseInput(OverviewQuerySchema, nonEmpty(c.req.query()))
    const nowMs = now()
    const starts = bucketStarts(range, nowMs, utcOffset)
    const [slots, records] = await Promise.all([store.aggregate(dayjs(starts[0]).toDate()), accounts.list()])
    return c.json({
      ...summarize(slots, range, starts),
      accounts: records.map((account) => toAccountView(account, nowMs))
    })
  })

  app.get('/logs', async (c) => {
    const filter = parseInput(LogsQuerySchema, nonEmpty(c.req.query()))
    return c.json({ logs: (await store.listLogs(filter)).map(toLogView) })
  })

  return app
}
