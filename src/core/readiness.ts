/**
 * Whether requests can be served, which takes the database: accounts, routes
 * and access tokens all live there. Separate from /health, because restarting
 * a server does not bring its database back.
 */
import { getPrismaClient } from '@/db/client'
import { logger } from '@/logger'

/** Rejects when the server is not ready. */
export type ReadinessProbe = () => Promise<unknown>

const databaseProbe: ReadinessProbe = async () => getPrismaClient().$queryRaw`SELECT 1`

// Shorter than the probes that ask usually wait, so they get an answer.
const DEFAULT_TIMEOUT_MS = 3_000

const failAfter = (ms: number): { expired: Promise<never>; clear: () => void } => {
  const state: { timer: ReturnType<typeof setTimeout> | undefined } = { timer: undefined }
  const expired = new Promise<never>((_resolve, reject) => {
    state.timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms)
  })
  return { expired, clear: () => clearTimeout(state.timer) }
}

export const createReadiness = (
  probe: ReadinessProbe = databaseProbe,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): (() => Promise<boolean>) => {
  const state: { running: Promise<unknown> | null } = { running: null }

  // Anyone may ask, so all who ask at once share one query. A database that
  // hangs would otherwise lose a pooled connection to each of them.
  const runOnce = (): Promise<unknown> => {
    if (state.running !== null) return state.running
    const running = probe().finally(() => {
      state.running = null
    })
    state.running = running
    return running
  }

  return async () => {
    const { expired, clear } = failAfter(timeoutMs)
    try {
      await Promise.race([runOnce(), expired])
      return true
    } catch (err) {
      logger.warn({ err }, 'not ready: the database does not answer')
      return false
    } finally {
      clear()
    }
  }
}
