import { describe, expect, test } from 'bun:test'
import { createRateLimiter } from '@/core/rate-limit'

const setup = () => {
  const clock = { ms: 1_000_000 }
  return { clock, limiter: createRateLimiter(() => clock.ms) }
}
const allowed = { allowed: true } as const
const refused = (retryAfterSeconds: number) => ({ allowed: false, retryAfterSeconds })

describe('requests per minute', () => {
  test('allows up to the limit, then says when to retry', () => {
    const { clock, limiter } = setup()
    expect(limiter.checkAndConsumeRpm('a', 2)).toEqual(allowed)
    clock.ms += 10_000
    expect(limiter.checkAndConsumeRpm('a', 2)).toEqual(allowed)
    clock.ms += 5_000
    expect(limiter.checkAndConsumeRpm('a', 2)).toEqual(refused(45))
  })

  test('the window slides: each request frees its own slot after a minute', () => {
    const { clock, limiter } = setup()
    limiter.checkAndConsumeRpm('a', 2)
    clock.ms += 59_000
    limiter.checkAndConsumeRpm('a', 2)
    clock.ms += 1_000
    expect(limiter.checkAndConsumeRpm('a', 2)).toEqual(allowed)
    expect(limiter.checkAndConsumeRpm('a', 2)).toEqual(refused(59))
  })

  test('refused requests do not push the retry time back', () => {
    const { clock, limiter } = setup()
    limiter.checkAndConsumeRpm('a', 1)
    for (const _ of Array.from({ length: 5 })) {
      clock.ms += 10_000
      expect(limiter.checkAndConsumeRpm('a', 1).allowed).toBe(false)
    }
    clock.ms += 10_000
    expect(limiter.checkAndConsumeRpm('a', 1)).toEqual(allowed)
  })

  test('a limit lowered mid-window waits for enough requests to expire', () => {
    const { clock, limiter } = setup()
    for (const _ of Array.from({ length: 3 })) {
      limiter.checkAndConsumeRpm('a', 3)
      clock.ms += 10_000
    }
    // Sent at 0s, 10s and 20s; now 30s. A limit of 1 needs all three gone.
    expect(limiter.checkAndConsumeRpm('a', 1)).toEqual(refused(50))
  })

  test('tokens are counted separately, null is unlimited and 0 allows nothing', () => {
    const { limiter } = setup()
    limiter.checkAndConsumeRpm('a', 1)
    expect(limiter.checkAndConsumeRpm('b', 1)).toEqual(allowed)
    expect(limiter.checkAndConsumeRpm('a', null)).toEqual(allowed)
    expect(limiter.checkAndConsumeRpm('c', 0)).toEqual(refused(60))
  })
})

describe('tokens per minute', () => {
  test('refuses once the recorded tokens reach the limit', () => {
    const { clock, limiter } = setup()
    limiter.recordTokens('a', 99)
    expect(limiter.checkTpm('a', 100)).toEqual(allowed)
    clock.ms += 20_000
    limiter.recordTokens('a', 1)
    expect(limiter.checkTpm('a', 100)).toEqual(refused(40))
  })

  test('checking spends nothing', () => {
    const { limiter } = setup()
    limiter.recordTokens('a', 50)
    for (const _ of Array.from({ length: 10 })) expect(limiter.checkTpm('a', 51)).toEqual(allowed)
  })

  test('retry-after is when enough has expired, not when the first entry has', () => {
    const { clock, limiter } = setup()
    limiter.recordTokens('a', 10)
    clock.ms += 30_000
    limiter.recordTokens('a', 500)
    expect(limiter.checkTpm('a', 100)).toEqual(refused(60))
    clock.ms += 60_000
    expect(limiter.checkTpm('a', 100)).toEqual(allowed)
  })

  test('null is unlimited, and nonsense counts are ignored', () => {
    const { limiter } = setup()
    limiter.recordTokens('a', 1_000_000)
    expect(limiter.checkTpm('a', null)).toEqual(allowed)
    limiter.recordTokens('b', Number.NaN)
    limiter.recordTokens('b', -5)
    expect(limiter.checkTpm('b', 1)).toEqual(allowed)
  })
})

/** The definition the limiter has to agree with: look at every use, each time. */
const createReference = (now: () => number) => {
  const requests: number[] = []
  const uses: { at: number; tokens: number }[] = []
  const refuse = (ms: number) => refused(Math.max(1, Math.ceil(ms / 1000)))
  return {
    checkAndConsumeRpm: (_: string, limit: number) => {
      const at = now()
      const recent = requests.filter((time) => time > at - 60_000)
      requests.splice(0, requests.length, ...recent)
      if (recent.length < limit) {
        requests.push(at)
        return allowed
      }
      return limit <= 0 ? refuse(60_000) : refuse(recent[recent.length - limit] + 60_000 - at)
    },
    checkTpm: (_: string, limit: number) => {
      const at = now()
      const recent = uses.filter((use) => use.at > at - 60_000)
      const spentAfter = (count: number): number => recent.slice(count).reduce((total, use) => total + use.tokens, 0)
      if (spentAfter(0) < limit) return allowed
      const releasing = recent.find((_use, index) => spentAfter(index + 1) < limit)
      return refuse(releasing === undefined ? 60_000 : releasing.at + 60_000 - at)
    },
    recordTokens: (_: string, tokens: number) => {
      const at = now()
      uses.splice(0, uses.length, ...uses.filter((use) => use.at > at - 60_000), { at, tokens })
    }
  }
}

/** The same numbers on every run. */
const createRandom = () => {
  const seed = { value: 42 }
  const random = (): number => {
    seed.value = (seed.value * 16_807) % 2_147_483_647
    return seed.value / 2_147_483_647
  }
  return { random, pick: (max: number): number => Math.floor(random() * max) }
}

describe('against the definition', () => {
  test.each([
    ['a clock that only goes forward', 0],
    ['a clock that is set back now and then', 0.02]
  ])('decides the same with %s', (_, setBack) => {
    const { clock, limiter } = setup()
    const reference = createReference(() => clock.ms)
    const { random, pick } = createRandom()
    const advance = (): number => (random() < setBack ? -pick(90_000) : pick(random() < 0.01 ? 90_000 : 2_000))
    const counts = { allowed: 0, refused: 0 }
    for (const step of Array.from({ length: 5_000 }).keys()) {
      clock.ms += advance()
      const limits = { rpm: pick(50), tpm: pick(30_000) }
      const tokens = 1 + pick(1_000)
      const actual = [limiter.checkAndConsumeRpm('a', limits.rpm), limiter.checkTpm('a', limits.tpm)]
      const expected = [reference.checkAndConsumeRpm('a', limits.rpm), reference.checkTpm('a', limits.tpm)]
      expect({ step, decisions: actual }).toEqual({ step, decisions: expected })
      limiter.recordTokens('a', tokens)
      reference.recordTokens('a', tokens)
      for (const decision of actual) counts[decision.allowed ? 'allowed' : 'refused'] += 1
    }
    expect(Math.min(counts.allowed, counts.refused)).toBeGreaterThan(500)
  })
})
