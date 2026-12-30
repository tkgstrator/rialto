/** What was spent must survive a database that is away for a moment. */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { pendingWrites } from '@/core/pending-writes'
import type { RequestLogEntry } from '@/gateway/router'
import { type Call, createRecorder } from '@/gateway/router-helpers'
import { logger } from '@/logger'
import { account, route, TOKEN } from './helpers'
import { USAGE } from './scripted'

const NOW_MS = 1_000
const errorSpy = spyOn(logger, 'error')

beforeEach(() => {
  errorSpy.mockReset()
  errorSpy.mockImplementation(() => undefined)
})
afterEach(() => {
  errorSpy.mockReset()
})

const call: Call = {
  token: TOKEN,
  signal: new AbortController().signal,
  model: 'gpt',
  surface: 'openai-chat',
  modality: 'chat',
  startedAtMs: 0,
  estimateInput: () => USAGE
}

/** Records one answer with a store whose first `failures` writes fail. */
const recordWith = async (failures: number, saveRetryDelaysMs?: readonly number[]) => {
  const attempts: RequestLogEntry[] = []
  const recorded: number[] = []
  const record = createRecorder(
    {
      store: {
        saveLog: async (entry) => {
          attempts.push(entry)
          if (attempts.length <= failures) throw new Error(`refused ${attempts.length}`)
        }
      },
      limiter: { recordTokens: (_id, tokens) => recorded.push(tokens) },
      now: () => NOW_MS,
      saveRetryDelaysMs
    },
    call,
    route('gpt', [], { inputPer1M: 1_000_000, outputPer1M: 1_000_000 })
  )
  const target = { vendor: 'openai' as const, accountId: null, upstreamModel: 'm' }
  record(
    { target, account: account('a', 'openai'), failoverCount: 1, startedAtMs: 0 },
    { status: 200, errorCode: null, usage: USAGE }
  )
  // What a shutdown waits for.
  expect(await pendingWrites.flush(5_000)).toBe(true)
  return { attempts, recorded }
}

test('a write that succeeds is made once', async () => {
  const { attempts } = await recordWith(0, [0, 0])
  expect(attempts).toHaveLength(1)
  expect(errorSpy).not.toHaveBeenCalled()
})

test('a failed write is repeated for the same row, without counting the tokens again', async () => {
  const { attempts, recorded } = await recordWith(2, [0, 0])
  expect(attempts).toHaveLength(3)
  expect(attempts[0].id).toBeString()
  expect(new Set(attempts.map(({ id }) => id)).size).toBe(1)
  expect(recorded).toEqual([5])
  expect(errorSpy).not.toHaveBeenCalled()
})

test('by default there are two more attempts, a moment apart', async () => {
  const startedAt = performance.now()
  expect((await recordWith(2)).attempts).toHaveLength(3)
  expect(performance.now() - startedAt).toBeGreaterThanOrEqual(190)
})

test('an entry given up on is in the log, complete and without secrets', async () => {
  const { attempts } = await recordWith(3, [0, 0])
  expect(attempts).toHaveLength(3)
  expect(errorSpy).toHaveBeenCalledTimes(1)
  const [fields] = errorSpy.mock.calls[0]
  expect(fields).toEqual({
    err: new Error('refused 3'),
    id: attempts[0].id,
    requestedModel: 'gpt',
    upstreamModel: 'm',
    vendor: 'openai',
    accessTokenId: 'token-1',
    accountId: 'a',
    surface: 'openai-chat',
    modality: 'chat',
    status: 200,
    failoverCount: 1,
    isTerminal: true,
    inputTokens: 3,
    outputTokens: 2,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 5,
    durationMs: NOW_MS,
    errorCode: null
  })
})

test('a flush waits for the retries of a write', async () => {
  const { attempts } = await recordWith(1, [30])
  expect(attempts).toHaveLength(2)
})
