/**
 * Usage windows: what a token on a plan has spent in the current 5-hour
 * and 7-day windows, and whether it may spend more.
 *
 * Modelled on the subscription quotas rather than on a sliding window.
 * A window opens at the first request counted while none is open and
 * lasts a fixed length from there; once `startedAt` + length has passed
 * it is over, and the next admission opens a fresh one. That makes "when
 * does it reset" a single timestamp an operator and a client can both be
 * told, which a sliding window cannot offer.
 *
 * Two quantities per window. Requests are counted at admission, before
 * the call; spend is only known after it, so it is added when the cost is
 * recorded — a call that pushes a window over its spend limit completes,
 * and the next one is refused.
 *
 * Every timestamp comes from dayjs (so from the process clock, which
 * tests move with `setSystemTime`), never from Postgres `now()`.
 */

import { z } from 'zod'
import { getPrismaClient } from '../db/client'
import type { Prisma } from '../generated/prisma/client'
import dayjs, { type Dayjs } from '../lib/dayjs'
import { buildPriceMap, computeCosts } from './cost-service'

export const UsageWindowSchema = z.enum(['5h', '7d'])
export type UsageWindow = z.infer<typeof UsageWindowSchema>

export const USAGE_WINDOWS: readonly UsageWindow[] = UsageWindowSchema.options

const WINDOW_HOURS: Readonly<Record<UsageWindow, number>> = { '5h': 5, '7d': 7 * 24 }

/** USD cap per window. Null means no limit. */
export type PlanLimits = Readonly<Record<UsageWindow, number | null>>

/** The two spend limit columns as the window-keyed shape the gate reads. */
export const planLimitsOf = (plan: {
  fiveHourSpendLimitUsd: number | null
  sevenDaySpendLimitUsd: number | null
}): PlanLimits => ({
  '5h': plan.fiveHourSpendLimitUsd,
  '7d': plan.sevenDaySpendLimitUsd
})

export const hasAnyLimit = (limits: PlanLimits): boolean => USAGE_WINDOWS.some((window) => limits[window] !== null)

const resetOf = (window: UsageWindow, startedAt: Date): Dayjs => dayjs(startedAt).add(WINDOW_HOURS[window], 'hour')

/** Whether a window that started at `startedAt` is still the current one at `now`. */
const isOpen = (window: UsageWindow, startedAt: Date, now: Dayjs): boolean => resetOf(window, startedAt).isAfter(now)

interface StoredWindow {
  window: UsageWindow
  startedAt: Date
  requests: number
  costUsd: number
}

/** A token's stored rows, with any row whose window id is not one we know dropped. */
async function storedWindows(
  client: Pick<ReturnType<typeof getPrismaClient>, 'accessTokenUsageWindow'>,
  tokenId: string
): Promise<StoredWindow[]> {
  const rows = await client.accessTokenUsageWindow.findMany({ where: { accessTokenId: tokenId } })
  return rows.flatMap((row) => {
    const window = UsageWindowSchema.safeParse(row.window)
    return window.success
      ? [{ window: window.data, startedAt: row.startedAt, requests: row.requests, costUsd: row.costUsd }]
      : []
  })
}

export type Admission =
  | { outcome: 'allowed' }
  | { outcome: 'exhausted'; window: UsageWindow; resetsAt: string; retryAfterSeconds: number }
  | { outcome: 'unavailable' }

interface Exhaustion {
  window: UsageWindow
  resetsAt: Dayjs
}

/** What stops an open window from admitting one more request, or null. */
function exhaustionOf(row: StoredWindow, spendLimit: number | null, now: Dayjs): Exhaustion | null {
  if (spendLimit === null || row.costUsd < spendLimit || !isOpen(row.window, row.startedAt, now)) return null
  return { window: row.window, resetsAt: resetOf(row.window, row.startedAt) }
}

// A namespace for pg_advisory_xact_lock's two-key form, so this lock can
// never collide with one taken on the same hash for some other purpose.
const ADMISSION_LOCK_NAMESPACE = 0x52_57_49_4e

async function lockTokenWindows(client: Pick<ReturnType<typeof getPrismaClient>, '$queryRaw'>, tokenId: string) {
  await client.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock_shared(${ADMISSION_LOCK_NAMESPACE}::bigint)`
  await client.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(${ADMISSION_LOCK_NAMESPACE}::int, hashtext(${tokenId}))`
}

/** Seed missing or expired windows from completed requests visible at plan save. */
export async function backfillPlanUsage(tx: Prisma.TransactionClient, planId: string): Promise<void> {
  const tokens = await tx.accessToken.findMany({ where: { planId }, select: { id: true }, orderBy: { id: 'asc' } })
  if (tokens.length === 0) return
  const tokenIds = tokens.map((token) => token.id)
  for (const tokenId of tokenIds) await lockTokenWindows(tx, tokenId)
  const now = dayjs()
  for (const window of USAGE_WINDOWS) {
    await backfillWindow(tx, tokenIds, window, now)
  }
}

async function backfillWindow(
  tx: Prisma.TransactionClient,
  tokenIds: string[],
  window: UsageWindow,
  now: Dayjs
): Promise<void> {
  const cutoff = now.subtract(WINDOW_HOURS[window], 'hour').toDate()
  const existing = await tx.accessTokenUsageWindow.findMany({
    where: { accessTokenId: { in: tokenIds }, window, startedAt: { gt: cutoff } },
    select: { accessTokenId: true }
  })
  const open = new Set(existing.map((row) => row.accessTokenId))
  const missing = tokenIds.filter((tokenId) => !open.has(tokenId))
  if (missing.length === 0) return
  const rows = await tx.requestLog.groupBy({
    by: ['accessTokenId', 'provider', 'model'],
    where: {
      accessTokenId: { in: missing },
      createdAt: { gt: cutoff, lte: now.toDate() },
      status: { gte: 200, lt: 300 }
    },
    _min: { createdAt: true },
    _count: { _all: true },
    _sum: {
      inputTokens: true,
      outputTokens: true,
      cacheReadTokens: true,
      cacheWriteTokens: true,
      cacheWrite1hTokens: true
    }
  })
  const prices = await buildPriceMap(tx, [...new Set(rows.map(({ provider, model }) => `${provider}||${model}`))])
  const totals = new Map<string, Pick<StoredWindow, 'startedAt' | 'requests' | 'costUsd'>>()
  for (const { accessTokenId, provider, model, _min, _count, _sum } of rows) {
    if (accessTokenId === null || _min.createdAt === null) continue
    const cost = computeCosts(
      {
        provider,
        model,
        inputTokens: Number(_sum.inputTokens),
        outputTokens: Number(_sum.outputTokens),
        cacheReadTokens: Number(_sum.cacheReadTokens),
        cacheWriteTokens: Number(_sum.cacheWriteTokens),
        cacheWrite1hTokens: Number(_sum.cacheWrite1hTokens)
      },
      prices
    ).totalCostUsd
    const previous = totals.get(accessTokenId)
    if (previous === undefined) {
      totals.set(accessTokenId, { startedAt: _min.createdAt, requests: _count._all, costUsd: Number(cost) })
    } else {
      if (_min.createdAt < previous.startedAt) previous.startedAt = _min.createdAt
      previous.requests += _count._all
      previous.costUsd += Number(cost)
    }
  }
  for (const [accessTokenId, use] of totals) {
    await tx.accessTokenUsageWindow.upsert({
      where: { accessTokenId_window: { accessTokenId, window } },
      create: { accessTokenId, window, ...use },
      update: use
    })
  }
}

/**
 * Check a token's windows and, when neither is full, count one request in
 * both (opening or restarting whichever is not current).
 *
 * Serialised per token by a transaction-scoped advisory lock. A row lock
 * alone is not enough: before a window exists there is no row to lock,
 * so two requests racing to open one — or to restart one at the instant
 * it expires — could each open a new window and overwrite the other's
 * usage. Admission shares the lock with cost recording and resets.
 * Refusals write nothing. In-flight spend is added on completion.
 *
 * Fails closed: a ledger that cannot be written refuses ('unavailable'),
 * because the limits are the only thing bounding what a token may spend.
 */
export async function admitRequest(tokenId: string, limits: PlanLimits): Promise<Admission> {
  try {
    return await getPrismaClient().$transaction(async (tx): Promise<Admission> => {
      await lockTokenWindows(tx, tokenId)
      const now = dayjs()
      const rows = await storedWindows(tx, tokenId)

      // When both windows are full the client has to wait for the later
      // reset, so that is the one the refusal names.
      const full = rows
        .map((row) => exhaustionOf(row, limits[row.window], now))
        .filter((exhaustion): exhaustion is Exhaustion => exhaustion !== null)
        .sort((first, second) => second.resetsAt.valueOf() - first.resetsAt.valueOf())
      if (full.length > 0) {
        const first = full[0]
        return {
          outcome: 'exhausted',
          window: first.window,
          resetsAt: first.resetsAt.toISOString(),
          retryAfterSeconds: Math.max(1, Math.ceil(first.resetsAt.diff(now) / 1000))
        }
      }

      for (const window of USAGE_WINDOWS) {
        const row = rows.find((stored) => stored.window === window)
        const open = row !== undefined && isOpen(window, row.startedAt, now)
        const fresh = { startedAt: now.toDate(), requests: 1, costUsd: 0 }
        await tx.accessTokenUsageWindow.upsert({
          where: { accessTokenId_window: { accessTokenId: tokenId, window } },
          create: { accessTokenId: tokenId, window, ...fresh },
          // An expired row is restarted, not added to: its requests and
          // spend belong to a window that is over.
          update: open ? { requests: { increment: 1 } } : fresh
        })
      }
      return { outcome: 'allowed' }
    })
  } catch {
    return { outcome: 'unavailable' }
  }
}

/**
 * Add a priced cost to the token's current windows.
 *
 * Only windows still open at `now` take it. An increment rather than a
 * read-modify-write. Both increments share the admission and reset locks
 * so the two windows cannot straddle a reset.
 */
export async function addSpend(tokenId: string, costUsd: number): Promise<void> {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return
  await getPrismaClient().$transaction(async (tx) => {
    await lockTokenWindows(tx, tokenId)
    const now = dayjs()
    for (const window of USAGE_WINDOWS) {
      await tx.accessTokenUsageWindow.updateMany({
        where: {
          accessTokenId: tokenId,
          window,
          startedAt: { gt: now.subtract(WINDOW_HOURS[window], 'hour').toDate() }
        },
        data: { costUsd: { increment: costUsd } }
      })
    }
  })
}

/** What a completed call used, in the shape `computeCosts` prices. */
export interface CallUsage {
  accessTokenId: string | null
  provider: string
  model: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheWrite1hTokens: number
}

/**
 * Price a completed call the way the token's Cost column does and add it
 * to its open windows.
 *
 * Looks for an open window before pricing, so a token with none — no
 * plan, a plan with no limits, or a window that has lapsed — costs one
 * primary-key read and no price lookup. Never throws: spend accounting is
 * not a reason to disturb the response it follows.
 */
export async function recordCallSpend(usage: CallUsage): Promise<void> {
  const tokenId = usage.accessTokenId
  if (tokenId === null) return
  try {
    const now = dayjs()
    const rows = await storedWindows(getPrismaClient(), tokenId)
    if (!rows.some((row) => isOpen(row.window, row.startedAt, now))) return
    const priceMap = await buildPriceMap(getPrismaClient(), [`${usage.provider}||${usage.model}`])
    const cost = computeCosts(usage, priceMap).totalCostUsd
    if (cost === null) return
    await addSpend(tokenId, cost)
  } catch {
    // A missed increment under-counts one call; failing here would lose
    // the response the caller already has.
  }
}

/** One window as the admin page and the Codex MCP status tool report it. */
export interface WindowReport {
  window: UsageWindow
  /** Null while no window is open: nothing has been counted since the last one ended. */
  startedAt: string | null
  resetsAt: string | null
  requests: number
  costUsd: number
  spendLimitUsd: number | null
}

/** Both windows for a token, as they stand now. A lapsed window reads as empty. */
export async function readUsageWindows(tokenId: string, limits: PlanLimits | null): Promise<WindowReport[]> {
  const now = dayjs()
  const rows = limits === null || !hasAnyLimit(limits) ? [] : await storedWindows(getPrismaClient(), tokenId)
  return USAGE_WINDOWS.map((window) => {
    const row = rows.find((stored) => stored.window === window)
    const open = row !== undefined && isOpen(window, row.startedAt, now)
    const spendLimitUsd = limits === null ? null : limits[window]
    return {
      window,
      startedAt: open ? row.startedAt.toISOString() : null,
      resetsAt: open ? resetOf(window, row.startedAt).toISOString() : null,
      requests: open ? row.requests : 0,
      costUsd: open ? row.costUsd : 0,
      spendLimitUsd
    }
  })
}

/**
 * Forget a token's windows, or every token's. The next request opens
 * fresh ones. Returns how many rows went.
 */
export async function resetUsageWindows(tokenId: string | null): Promise<number> {
  return getPrismaClient().$transaction(async (tx) => {
    if (tokenId === null) {
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(${ADMISSION_LOCK_NAMESPACE}::bigint)`
    } else {
      await lockTokenWindows(tx, tokenId)
    }
    const { count } = await tx.accessTokenUsageWindow.deleteMany({
      where: tokenId === null ? {} : { accessTokenId: tokenId }
    })
    return count
  })
}
