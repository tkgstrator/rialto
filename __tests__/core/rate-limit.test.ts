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
