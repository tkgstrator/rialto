/** Passing a stream on, while keeping account of how it ends. */
import type { CanonicalChatRequest, CanonicalStreamEvent } from '@/core/ir'
import type { Account } from '@/generated/prisma/client'
import { type Answer, applyFailure, billedUsageOf } from './failover'
import type { GatewayDeps } from './router'
import { ABANDONED, type Outcome, type Recorder } from './router-helpers'
import { type OpenStream, readStream } from './sdk'
import { completeUsage, createUsageMeter, type UsageMeter } from './usage-meter'

/** Counts what the upstream sends, whether or not the client reads it. */
const metered = ({ buffered, rest }: OpenStream, meter: UsageMeter): OpenStream => {
  buffered.forEach(meter.observe)
  return {
    buffered,
    rest: {
      next: async () => {
        const next = await rest.next()
        if (next.done !== true) meter.observe(next.value)
        return next
      },
      return: async (value) => {
        await rest.return?.(value)
        return { done: true, value }
      }
    }
  }
}

interface FollowOptions {
  request: CanonicalChatRequest
  record: Recorder
  /** Aborted when the client goes away. */
  signal: AbortSignal
}

/** Passes the stream on and records how it ended, whoever ended it. */
export const followStream = (
  { pool }: Pick<GatewayDeps, 'pool'>,
  { value: opened, attempt }: Answer<OpenStream>,
  account: Account,
  { request, record, signal }: FollowOptions
): AsyncGenerator<CanonicalStreamEvent> => {
  const meter = createUsageMeter(request)
  const stream = metered(opened, meter)
  const state = { isRecorded: false }
  const settle = (outcome: Outcome): void => {
    if (state.isRecorded) return
    state.isRecorded = true
    record(attempt, outcome)
  }
  // Not left to the generator: closed before its first step, a generator
  // skips its `finally`, and one that waits for the upstream never gets
  // there. The upstream is let go here as well, for the same reason.
  const abandon = (): void => {
    settle({ ...ABANDONED, usage: meter.estimate() })
    stream.rest.return?.().catch(() => undefined)
  }
  if (signal.aborted) abandon()
  else signal.addEventListener('abort', abandon, { once: true })

  return (async function* () {
    try {
      for await (const event of readStream(stream)) {
        if (event.type === 'finish') {
          const measured = completeUsage(event.usage, meter.estimate)
          settle({ status: 200, errorCode: null, ...measured })
          pool.clearAccountCooldown(account.id, { attemptStartedAtMs: attempt.startedAtMs })
          // The client is told the counts it is charged for, estimated or not.
          yield { ...event, usage: measured.usage }
          continue
        }
        if (event.type === 'error' && !signal.aborted) {
          const reported = billedUsageOf(event.error)
          // The headers said 200 before this happened.
          settle({
            status: 200,
            errorCode: event.error.code,
            usage: reported === undefined ? meter.estimate() : reported
          })
          applyFailure(pool, account, event.error, attempt.startedAtMs)
        }
        yield event
      }
    } finally {
      settle({ ...ABANDONED, usage: meter.estimate() })
      signal.removeEventListener('abort', abandon)
    }
  })()
}
