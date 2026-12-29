/**
 * Sliding-window request and token limits per access token.
 *
 * Kept in memory: Rialto runs as one process, and losing at most a minute of
 * counts on a restart is acceptable for a limit meant to stop runaway
 * clients. Entries are exact timestamps rather than fixed buckets, so a
 * client cannot double its allowance by bursting across a minute boundary.
 */
import dayjs from '@/lib/dayjs'

const WINDOW_MS = 60_000

export type RateLimitDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number }

interface TokenUse {
  at: number
  tokens: number
}

export interface RateLimiter {
  /** Counts the request when it is allowed. A refused one costs nothing. */
  checkAndConsumeRpm: (tokenId: string, rpmLimit: number | null) => RateLimitDecision
  /**
   * Whether the tokens already spent leave any room. A request's own size is
   * unknown until it finishes, so the one that crosses the limit succeeds
   * and the ones after it wait.
   */
  checkTpm: (tokenId: string, tpmLimit: number | null) => RateLimitDecision
  recordTokens: (tokenId: string, tokens: number) => void
  reset: () => void
}

const ALLOWED: RateLimitDecision = { allowed: true }

const refuseFor = (ms: number): RateLimitDecision => ({
  allowed: false,
  // At least 1: `retry-after: 0` invites an immediate retry.
  retryAfterSeconds: Math.max(1, Math.ceil(ms / 1000))
})

export const createRateLimiter = (now: () => number = () => dayjs().valueOf()): RateLimiter => {
  const requests = new Map<string, number[]>()
  const tokenUses = new Map<string, TokenUse[]>()
  const sweep = { lastAt: now() }

  // Without this, a token that stops calling would keep its entries forever.
  const sweepIdle = (at: number): void => {
    if (at - sweep.lastAt < WINDOW_MS) return
    sweep.lastAt = at
    for (const [id, times] of requests) {
      if (times.every((time) => time <= at - WINDOW_MS)) requests.delete(id)
    }
    for (const [id, uses] of tokenUses) {
      if (uses.every((use) => use.at <= at - WINDOW_MS)) tokenUses.delete(id)
    }
  }

  const recentRequests = (tokenId: string, at: number): number[] => {
    const times = requests.get(tokenId)
    return times === undefined ? [] : times.filter((time) => time > at - WINDOW_MS)
  }

  const recentUses = (tokenId: string, at: number): TokenUse[] => {
    const uses = tokenUses.get(tokenId)
    return uses === undefined ? [] : uses.filter((use) => use.at > at - WINDOW_MS)
  }

  return {
    checkAndConsumeRpm: (tokenId, rpmLimit) => {
      if (rpmLimit === null) return ALLOWED
      const at = now()
      sweepIdle(at)
      const recent = recentRequests(tokenId, at)
      if (recent.length < rpmLimit) {
        requests.set(tokenId, [...recent, at])
        return ALLOWED
      }
      requests.set(tokenId, recent)
      // There is room again once only `rpmLimit - 1` entries remain. The
      // limit may have been lowered since they were counted, so that is not
      // always the oldest one. A limit of 0 never has room.
      if (rpmLimit <= 0) return refuseFor(WINDOW_MS)
      return refuseFor(recent[recent.length - rpmLimit] + WINDOW_MS - at)
    },

    checkTpm: (tokenId, tpmLimit) => {
      if (tpmLimit === null) return ALLOWED
      const at = now()
      sweepIdle(at)
      const recent = recentUses(tokenId, at)
      const spent = recent.reduce((total, use) => total + use.tokens, 0)
      if (spent < tpmLimit) return ALLOWED
      // Walk forward to the entry whose expiry brings the total back under.
      const remaining = { tokens: spent }
      const releasing = recent.find((use) => {
        remaining.tokens -= use.tokens
        return remaining.tokens < tpmLimit
      })
      return refuseFor(releasing === undefined ? WINDOW_MS : releasing.at + WINDOW_MS - at)
    },

    recordTokens: (tokenId, tokens) => {
      if (!Number.isFinite(tokens) || tokens <= 0) return
      const at = now()
      sweepIdle(at)
      tokenUses.set(tokenId, [...recentUses(tokenId, at), { at, tokens }])
    },

    reset: () => {
      requests.clear()
      tokenUses.clear()
    }
  }
}

/** The process-wide limiter. */
export const rateLimiter: RateLimiter = createRateLimiter()
export const { checkAndConsumeRpm, checkTpm, recordTokens } = rateLimiter
