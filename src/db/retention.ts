/**
 * Periodic retention pruning for append-only Postgres tables (`RequestLog` and
 * `AccountQuotaSnapshot`). Deletes rows in bounded `ctid` batches so vacuum
 * and lock overhead stay small even after a backlog builds up.
 */
import { z } from 'zod'
import { readEnv } from '@/core/env'
import type { PrismaClient } from '@/generated/prisma/client'
import dayjs from '@/lib/dayjs'
import { logger } from '@/logger'
import { getPrismaClient } from './client'

export const DEFAULT_LOG_RETENTION_DAYS = 90
export const DEFAULT_QUOTA_SNAPSHOT_RETENTION_DAYS = 14
export const DEFAULT_RETENTION_BATCH_SIZE = 1_000
export const DEFAULT_RETENTION_INTERVAL_MS = 60 * 60_000

const RetentionDaysSchema = z.coerce.number().int().min(1).max(3650)

const readRetentionDays = (envName: string, fallback: number): number => {
  const raw = readEnv(envName)
  if (raw === undefined) return fallback
  const parsed = RetentionDaysSchema.safeParse(raw)
  if (!parsed.success) {
    throw new Error(`${envName} must be an integer between 1 and 3650, got "${raw}"`)
  }
  return parsed.data
}

export interface RetentionConfig {
  logRetentionDays: number
  quotaSnapshotRetentionDays: number
}

export const readRetentionConfig = (): RetentionConfig => ({
  logRetentionDays: readRetentionDays('RIALTO_LOG_RETENTION_DAYS', DEFAULT_LOG_RETENTION_DAYS),
  quotaSnapshotRetentionDays: readRetentionDays(
    'RIALTO_QUOTA_SNAPSHOT_RETENTION_DAYS',
    DEFAULT_QUOTA_SNAPSHOT_RETENTION_DAYS
  )
})

export interface RetentionOptions {
  logRetentionDays?: number
  quotaSnapshotRetentionDays?: number
  batchSize?: number
  now?: Date
  signal?: AbortSignal
}

export interface PruneResult {
  requestLogsDeleted: number
  quotaSnapshotsDeleted: number
}

const deleteInBatches = async (
  deleteBatch: () => Promise<number>,
  batchSize: number,
  signal?: AbortSignal
): Promise<number> => {
  const state = { total: 0 }
  for (;;) {
    if (signal?.aborted === true) break
    const deleted = await deleteBatch()
    state.total += deleted
    if (deleted < batchSize) break
  }
  return state.total
}

export const pruneExpiredRecords = async (
  prisma: PrismaClient,
  options: RetentionOptions = {}
): Promise<PruneResult> => {
  const logRetentionDays =
    options.logRetentionDays === undefined
      ? readRetentionDays('RIALTO_LOG_RETENTION_DAYS', DEFAULT_LOG_RETENTION_DAYS)
      : options.logRetentionDays
  const quotaSnapshotRetentionDays =
    options.quotaSnapshotRetentionDays === undefined
      ? readRetentionDays('RIALTO_QUOTA_SNAPSHOT_RETENTION_DAYS', DEFAULT_QUOTA_SNAPSHOT_RETENTION_DAYS)
      : options.quotaSnapshotRetentionDays
  const rawBatchSize = options.batchSize === undefined ? DEFAULT_RETENTION_BATCH_SIZE : options.batchSize
  const batchSize = Math.max(1, Math.trunc(rawBatchSize))
  const now = options.now === undefined ? dayjs() : dayjs(options.now)
  const logCutoff = now.subtract(logRetentionDays, 'day').toDate()
  const snapshotCutoff = now.subtract(quotaSnapshotRetentionDays, 'day').toDate()

  const requestLogsDeleted = await deleteInBatches(
    () =>
      prisma.$executeRaw`
        DELETE FROM "RequestLog"
        WHERE ctid IN (
          SELECT ctid
          FROM "RequestLog"
          WHERE "createdAt" < ${logCutoff}
          LIMIT ${batchSize}
        )`,
    batchSize,
    options.signal
  )

  const quotaSnapshotsDeleted = await deleteInBatches(
    () =>
      prisma.$executeRaw`
        DELETE FROM "AccountQuotaSnapshot"
        WHERE ctid IN (
          SELECT ctid
          FROM "AccountQuotaSnapshot"
          WHERE "capturedAt" < ${snapshotCutoff}
          LIMIT ${batchSize}
        )`,
    batchSize,
    options.signal
  )

  return { requestLogsDeleted, quotaSnapshotsDeleted }
}

export interface RetentionPruner {
  stop: () => Promise<void>
}

export const startRetentionPruner = (
  intervalMs: number = DEFAULT_RETENTION_INTERVAL_MS,
  prisma: () => PrismaClient = getPrismaClient
): RetentionPruner => {
  // Validate retention environment variables up front so misconfiguration fails closed at boot.
  const config = readRetentionConfig()
  const shutdown = new AbortController()
  const { signal } = shutdown
  const state: { running: Promise<void>; timer: ReturnType<typeof setTimeout> | undefined } = {
    running: Promise.resolve(),
    timer: undefined
  }

  const runOnce = async (): Promise<void> => {
    if (signal.aborted) return
    try {
      const result = await pruneExpiredRecords(prisma(), { ...config, signal })
      if (result.requestLogsDeleted > 0 || result.quotaSnapshotsDeleted > 0) {
        logger.info(result, 'pruned expired database records')
      }
    } catch (err) {
      if (!signal.aborted) logger.warn({ err }, 'could not prune expired database records')
    }
  }

  const round = (): void => {
    state.running = runOnce().then(() => {
      if (signal.aborted) return
      state.timer = setTimeout(round, intervalMs)
      state.timer.unref()
    })
  }
  round()

  return {
    stop: async () => {
      shutdown.abort()
      clearTimeout(state.timer)
      await state.running
    }
  }
}
