import { describe, expect, test } from 'bun:test'
import { createPendingWrites, pendingWrites } from '@/core/pending-writes'
import type { ChatExecutor, ImageExecutor } from '@/gateway/sdk'
import { createRequestGate, createShutdown, readDrainMs, type ShutdownDeps } from '@/shutdown'
import { withEnv } from './core/env-vars'
import { account, createGateway, route } from './gateway/helpers'
import { CHAT, FINISH, text } from './gateway/scripted'
import { waitForCondition } from './harnesses/helpers'

const setup = (overrides: Partial<ShutdownDeps> = {}) => {
  const steps: string[] = []
  const note = (step: string) => async (): Promise<void> => {
    steps.push(step)
  }
  const shutdown = createShutdown({
    server: { stop: async (force) => void steps.push(force === true ? 'force' : 'stop') },
    gate: {
      close: () => void steps.push('gate'),
      settle: async () => {
        steps.push('settle')
        return true
      }
    },
    background: [{ stop: note('collector') }, { stop: note('pruner') }],
    stopChildren: note('children'),
    writes: {
      flush: async () => {
        steps.push('flush')
        return true
      }
    },
    disconnect: note('disconnect'),
    flushLogs: async () => undefined,
    exit: (code) => void steps.push(`exit ${code}`),
    drainMs: 50,
    ...overrides
  })
  return { steps, shutdown }
}

const never = (): Promise<never> => new Promise(() => undefined)

/** A gate with a request that will never end. */
const createStuckGate = () => {
  const gate = createRequestGate(never)
  void gate.fetch(new Request('http://x/'), undefined)
  return gate
}

describe('the order of a shutdown', () => {
  test('requests, then CLIs and log writes, then the database, then the process', async () => {
    const { steps, shutdown } = setup()
    await shutdown()
    expect(steps[0]).toBe('gate')
    expect(steps).toContain('stop')
    expect(steps).not.toContain('force')
    expect(steps.indexOf('children')).toBeGreaterThan(steps.indexOf('stop'))
    expect(steps.indexOf('settle')).toBeGreaterThan(steps.indexOf('stop'))
    expect(steps.filter((step) => step === 'flush')).toHaveLength(1)
    expect(steps.slice(-3)).toEqual(['flush', 'disconnect', 'exit 0'])
  })

  test('the log on disk is written last, and cannot hold up the exit', async () => {
    const { steps, shutdown } = setup({
      disconnect: () => Promise.reject(new Error('no')),
      flushLogs: () => {
        steps.push('logs')
        return never()
      }
    })
    await shutdown()
    expect(steps.slice(-3)).toEqual(['flush', 'logs', 'exit 0'])
  })

  test('a second signal does not start it again', async () => {
    const { steps, shutdown } = setup()
    await Promise.all([shutdown(), shutdown()])
    expect(steps.filter((step) => step === 'stop')).toHaveLength(1)
    expect(steps.filter((step) => step === 'exit 0')).toHaveLength(1)
  })

  test('requests past the deadline are closed, and what cannot finish does not hold it up', async () => {
    const stops: string[] = []
    const { steps, shutdown } = setup({
      server: {
        stop: (force) => {
          stops.push(force === true ? 'force' : 'stop')
          return never()
        }
      },
      disconnect: never
    })
    const startedAt = performance.now()
    await shutdown()
    expect(stops).toEqual(['stop', 'force'])
    expect(steps.at(-1)).toBe('exit 0')
    expect(performance.now() - startedAt).toBeLessThan(2_000)
  })

  test('with everything stuck, all steps but the drain leave Docker’s ten seconds room for it', async () => {
    const writes = createPendingWrites()
    writes.track(never())
    const { steps, shutdown } = setup({
      server: { stop: never },
      gate: createStuckGate(),
      stopChildren: never,
      writes,
      disconnect: never,
      flushLogs: never,
      drainMs: 0
    })
    const startedAt = performance.now()
    await shutdown()
    expect(steps.at(-1)).toBe('exit 0')
    // The default drain takes four of the ten.
    expect(performance.now() - startedAt).toBeLessThan(6_000)
  }, 8_000)

  test('one step failing does not skip the rest', async () => {
    const { steps, shutdown } = setup({ stopChildren: () => Promise.reject(new Error('no')) })
    await shutdown()
    expect(steps.slice(-2)).toEqual(['disconnect', 'exit 0'])
  })
})

describe('pending writes', () => {
  test('flush waits for writes that lead to more writes, and for failures', async () => {
    const writes = createPendingWrites()
    const done: string[] = []
    writes.track(
      Bun.sleep(10).then(() => {
        done.push('first')
        writes.track(Bun.sleep(10).then(() => done.push('second')))
      })
    )
    writes.track(Promise.reject(new Error('lost')))
    expect(await writes.flush(1_000)).toBe(true)
    expect(done).toEqual(['first', 'second'])
  })

  test('flush gives up at its limit, and says so', async () => {
    const writes = createPendingWrites()
    writes.track(never())
    expect(await writes.flush(10)).toBe(false)
  })
})

describe('with a real server', () => {
  const start = (drainMs: number) => {
    const upstream = { release: (): void => undefined }
    const released = new Promise<void>((resolve) => {
      upstream.release = resolve
    })
    const writes = createPendingWrites()
    const events: string[] = []
    const { app } = createGateway({
      accounts: [account('a', 'openai')],
      routes: [route('gpt', [{ vendor: 'openai', upstreamModel: 'm' }])],
      deps: {
        chatExecutor: async () =>
          (async function* () {
            yield text('begun')
            await released
            yield text(' and done')
            yield FINISH
          })(),
        store: {
          findRoute: async () => route('gpt', [{ vendor: 'openai', upstreamModel: 'm' }]),
          listEnabledRoutes: async () => [],
          saveLog: (entry) => {
            // As slow as a database can be.
            const saved = Bun.sleep(30).then(() => void events.push(`saved ${entry.status}`))
            writes.track(saved)
            return saved
          }
        }
      }
    })
    const gate = createRequestGate((request: Request) => app.fetch(request))
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: gate.fetch })
    const { shutdown } = setup({
      server,
      gate,
      writes,
      drainMs,
      disconnect: async () => void events.push('disconnect'),
      exit: () => void events.push('exit')
    })
    const ask = () =>
      fetch(`${server.url}v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...CHAT, stream: true })
      })
    return { ask, shutdown, upstream, events, gate }
  }

  test('an answer under way is finished and logged; new requests are not taken', async () => {
    const { ask, shutdown, upstream, events, gate } = start(2_000)
    const body = (await ask()).text()
    const stopped = shutdown()
    await expect(ask()).rejects.toThrow()
    // Over a connection the client kept, it would get this far.
    expect((await gate.fetch(new Request('http://x/v1/models'), undefined)).status).toBe(503)
    upstream.release()
    expect(await body).toContain('[DONE]')
    await stopped
    expect(events).toEqual(['saved 200', 'disconnect', 'exit'])
  })

  test('one that takes too long is cut off, and still logged', async () => {
    const { ask, shutdown, events } = start(50)
    const body = (await ask()).text().catch(() => 'cut off')
    await shutdown()
    expect(await body).toBe('cut off')
    expect(events).toEqual(['saved 499', 'disconnect', 'exit'])
  })
})

describe('a request that has not begun to answer', () => {
  /** Lets go some time after it is told to, as a CLI or a socket does. */
  const waitForAbort = (signal: AbortSignal): Promise<never> =>
    new Promise((_, reject) => {
      signal.addEventListener('abort', () => setTimeout(() => reject(signal.reason), 100), { once: true })
    })

  const stopWhileWaiting = async (path: string, body: object, graceMs?: number) => {
    const asked = { count: 0 }
    const waiting: ChatExecutor & ImageExecutor = ({ signal }) => {
      asked.count += 1
      return waitForAbort(signal)
    }
    const events: string[] = []
    const modality = path.includes('images') ? 'image' : 'chat'
    const { app } = createGateway({
      accounts: [account('a', 'openai')],
      routes: [],
      graceMs,
      deps: {
        chatExecutor: waiting,
        imageExecutor: waiting,
        store: {
          findRoute: async () => route('gpt', [{ vendor: 'openai', upstreamModel: 'm' }], { modality }),
          listEnabledRoutes: async () => [],
          saveLog: async ({ status, inputTokens }) => {
            await Bun.sleep(30)
            events.push(`saved ${status}, input ${Number(inputTokens) > 0 ? 'counted' : 'missing'}`)
          }
        }
      }
    })
    const gate = createRequestGate((request: Request) => app.fetch(request))
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: gate.fetch })
    const { shutdown } = setup({
      server,
      gate,
      writes: pendingWrites,
      disconnect: async () => void events.push('disconnect'),
      exit: () => void events.push('exit')
    })
    const answer = fetch(`${server.url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
      .then((response) => response.text())
      .catch(() => 'cut off')
    await waitForCondition(() => asked.count === 1, 'the upstream to be asked')
    if (graceMs !== undefined) await Bun.sleep(graceMs + 20)
    await shutdown()
    await answer
    return events
  }

  test.each([
    ['a blocking chat', 'v1/chat/completions', CHAT, undefined],
    ['a blocking image', 'v1/images/generations', { model: 'gpt', prompt: 'A cat' }, undefined],
    ['a stream before its first token', 'v1/chat/completions', { ...CHAT, stream: true }, undefined],
    ['a stream begun without one', 'v1/chat/completions', { ...CHAT, stream: true }, 10]
  ])('%s is in the log before the process exits', async (_, path, body, graceMs) => {
    expect(await stopWhileWaiting(path, body, graceMs)).toEqual(['saved 499, input counted', 'disconnect', 'exit'])
  })
})

test('RIALTO_SHUTDOWN_DRAIN_MS', async () => {
  await withEnv({ RIALTO_SHUTDOWN_DRAIN_MS: undefined }, () => expect(readDrainMs()).toBe(4_000))
  await withEnv({ RIALTO_SHUTDOWN_DRAIN_MS: '30000' }, () => expect(readDrainMs()).toBe(30_000))
  await withEnv({ RIALTO_SHUTDOWN_DRAIN_MS: 'soon' }, () => expect(() => readDrainMs()).toThrow('SHUTDOWN_DRAIN_MS'))
})
