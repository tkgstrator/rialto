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

interface Use {
  at: number
  tokens: number
}

/**
 * The uses of one token within the last minute, oldest first. Expired ones
 * are skipped by moving `head`, and dropped once they are half of the array:
 * every use is then moved at most once on average, however high the limit.
 */
const createWindow = () => {
  const state: { uses: Use[]; head: number; tokens: number; isOrdered: boolean } = {
    uses: [],
    head: 0,
    tokens: 0,
    isOrdered: true
  }

  const refill = (uses: Use[]): void => {
    state.uses = uses
    state.head = 0
    state.tokens = uses.reduce((total, use) => total + use.tokens, 0)
    state.isOrdered = uses.every((use, index) => index === 0 || uses[index - 1].at <= use.at)
  }

  return {
    size: () => state.uses.length - state.head,
    tokens: () => state.tokens,
    at: (index: number): number => state.uses[state.head + index].at,

    add: (use: Use): void => {
      const { uses } = state
      if (uses.length > state.head && uses[uses.length - 1].at > use.at) state.isOrdered = false
      uses.push(use)
      state.tokens += use.tokens
    },

    expire: (at: number): void => {
      const cutoff = at - WINDOW_MS
      // The wall clock was set back in between, so the oldest use is not
      // necessarily the first. Looks at each until they are in order again.
      if (!state.isOrdered) {
        refill(state.uses.slice(state.head).filter((use) => use.at > cutoff))
        return
      }
      for (; state.head < state.uses.length && state.uses[state.head].at <= cutoff; ) {
        state.tokens -= state.uses[state.head].tokens
        state.head += 1
      }
      if (state.head > 0 && state.head * 2 >= state.uses.length) {
        state.uses = state.uses.slice(state.head)
        state.head = 0
      }
    },

    /** When enough has expired for the total to be below `limit`. */
    belowAt: (limit: number): number | undefined => {
      const scan = { index: state.head, tokens: state.tokens }
      for (; scan.index < state.uses.length; scan.index += 1) {
        const use = state.uses[scan.index]
        scan.tokens -= use.tokens
        if (scan.tokens < limit) return use.at + WINDOW_MS
      }
      return undefined
    }
  }
}

type SlidingWindow = ReturnType<typeof createWindow>

export const createRateLimiter = (now: () => number = () => dayjs().valueOf()): RateLimiter => {
  const requests = new Map<string, SlidingWindow>()
  const tokenUses = new Map<string, SlidingWindow>()
  const sweep = { lastAt: now() }

  // Without this, a token that stops calling would keep its entries forever.
  const sweepIdle = (at: number): void => {
    if (at - sweep.lastAt < WINDOW_MS) return
    sweep.lastAt = at
    for (const windows of [requests, tokenUses]) {
      for (const [id, window] of windows) {
        window.expire(at)
        if (window.size() === 0) windows.delete(id)
      }
    }
  }

  const windowOf = (windows: Map<string, SlidingWindow>, tokenId: string, at: number): SlidingWindow => {
    const known = windows.get(tokenId)
    if (known !== undefined) {
      known.expire(at)
      return known
    }
    const created = createWindow()
    windows.set(tokenId, created)
    return created
  }

  return {
    checkAndConsumeRpm: (tokenId, rpmLimit) => {
      if (rpmLimit === null) return ALLOWED
      const at = now()
      sweepIdle(at)
      const recent = windowOf(requests, tokenId, at)
      if (recent.size() < rpmLimit) {
        recent.add({ at, tokens: 0 })
        return ALLOWED
      }
      // There is room again once only `rpmLimit - 1` entries remain. The
      // limit may have been lowered since they were counted, so that is not
      // always the oldest one. A limit of 0 never has room.
      if (rpmLimit <= 0) return refuseFor(WINDOW_MS)
      return refuseFor(recent.at(recent.size() - rpmLimit) + WINDOW_MS - at)
    },

    checkTpm: (tokenId, tpmLimit) => {
      if (tpmLimit === null) return ALLOWED
      const at = now()
      sweepIdle(at)
      const recent = windowOf(tokenUses, tokenId, at)
      if (recent.tokens() < tpmLimit) return ALLOWED
      const belowAt = recent.belowAt(tpmLimit)
      return refuseFor(belowAt === undefined ? WINDOW_MS : belowAt - at)
    },

    recordTokens: (tokenId, tokens) => {
      if (!Number.isFinite(tokens) || tokens <= 0) return
      const at = now()
      sweepIdle(at)
      windowOf(tokenUses, tokenId, at).add({ at, tokens })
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
