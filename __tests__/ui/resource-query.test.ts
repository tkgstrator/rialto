import { afterEach, describe, expect, test } from 'bun:test'
import { type QueryClient, QueryObserver } from '@tanstack/react-query'
import { api, clearAdminToken, reloadResource, resourceQuery, selectResourceView } from '@/app/api-client'
import { clearOnAuthChange, createQueryClient } from '@/app/query-client'

type Load = (signal: AbortSignal) => Promise<string[]>

const originalFetch = globalThis.fetch
const cleanups: (() => void)[] = []

afterEach(() => {
  globalThis.fetch = originalFetch
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const openClient = (): QueryClient => {
  const client = createQueryClient()
  cleanups.push(() => client.clear())
  return client
}

/** Mounts a query the way `useResource` does and exposes what the screen would read. */
const mount = (client: QueryClient, load: Load, queryKey: string) => {
  const observer = new QueryObserver(client, resourceQuery(load, queryKey))
  const unmount = observer.subscribe(() => undefined)
  cleanups.push(unmount)
  return {
    view: () => selectResourceView(observer.getCurrentResult()),
    show: (nextLoad: Load, nextKey: string) => observer.setOptions(resourceQuery(nextLoad, nextKey)),
    unmount
  }
}

const settle = () => Bun.sleep(5)

/** Answers each call in turn, then keeps giving the last answer. */
const answering = (...answers: (string[] | Error)[]) => {
  const signals: AbortSignal[] = []
  const load: Load = async (signal) => {
    const answer = answers[Math.min(signals.length, answers.length - 1)]
    signals.push(signal)
    if (answer instanceof Error) throw answer
    return answer
  }
  return { load, signals }
}

/** Never answers by itself; rejects once aborted, like fetch. */
const hanging = () => {
  const signals: AbortSignal[] = []
  const load: Load = (signal) => {
    signals.push(signal)
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  }
  return { load, signals }
}

describe('resource queries', () => {
  test('never presents the data of A as B, before or after B fails', async () => {
    const screen = mount(openClient(), answering(['a']).load, 'A')
    await settle()
    expect(screen.view()).toEqual({ data: ['a'], error: undefined, errorSeq: 0, loading: false })

    screen.show(answering(new Error('B failed')).load, 'B')
    expect(screen.view()).toEqual({ data: undefined, error: undefined, errorSeq: 0, loading: true })

    await settle()
    expect(screen.view()).toEqual({ data: undefined, error: 'B failed', errorSeq: 1, loading: false })
  })

  test('aborts the request of A when the screen moves on to B', async () => {
    const a = hanging()
    const screen = mount(openClient(), a.load, 'A')
    screen.show(answering(['b']).load, 'B')
    await settle()
    expect(a.signals.map((signal) => signal.aborted)).toEqual([true])
    expect(screen.view().data).toEqual(['b'])
  })

  test('keeps stale data when a reload fails, counts each failure and recovers', async () => {
    const client = openClient()
    const boom = new Error('boom')
    const screen = mount(client, answering(['old'], boom, boom, ['new']).load, 'A')
    await settle()

    await reloadResource(client, 'A')
    expect(screen.view()).toEqual({ data: ['old'], error: 'boom', errorSeq: 1, loading: false })

    await reloadResource(client, 'A')
    expect(screen.view()).toEqual({ data: ['old'], error: 'boom', errorSeq: 2, loading: false })

    await reloadResource(client, 'A')
    expect(screen.view()).toEqual({ data: ['new'], error: undefined, errorSeq: 2, loading: false })
  })

  test('hides the last error while its retry is running', () => {
    const failed = { data: ['old'], error: new Error('boom'), errorUpdateCount: 1, isPending: false }
    expect(selectResourceView({ ...failed, isFetching: true })).toEqual({
      data: ['old'],
      error: undefined,
      errorSeq: 1,
      loading: true
    })
    expect(selectResourceView({ ...failed, isFetching: false }).error).toBe('boom')
  })

  test('ignores a Retry left over from A once the screen shows B', async () => {
    const client = openClient()
    const a = answering(['a'])
    const b = answering(['b'])
    const screen = mount(client, a.load, 'A')
    await settle()
    screen.show(b.load, 'B')
    await settle()

    await reloadResource(client, 'A')
    expect([a.signals.length, b.signals.length]).toEqual([1, 1])
    await reloadResource(client, 'B')
    expect([a.signals.length, b.signals.length]).toEqual([1, 2])
  })

  test('a reload during the first load starts over instead of joining it', async () => {
    const client = openClient()
    const slow = hanging()
    const fresh = answering(['after the write'])
    const screen = mount(client, (signal) => (slow.signals.length === 0 ? slow : fresh).load(signal), 'A')
    await reloadResource(client, 'A')
    expect(slow.signals.map((signal) => signal.aborted)).toEqual([true])
    expect(screen.view()).toEqual({ data: ['after the write'], error: undefined, errorSeq: 0, loading: false })
  })
})

describe('session boundary', () => {
  test('sign-out empties the cache and aborts what is in flight', async () => {
    const client = openClient()
    cleanups.push(clearOnAuthChange(client))
    const slow = hanging()
    const loaded = mount(client, answering(['secret']).load, 'A')
    const loading = mount(client, slow.load, 'B')
    await settle()

    clearAdminToken()
    expect(client.getQueryCache().getAll()).toEqual([])
    expect(slow.signals.map((signal) => signal.aborted)).toEqual([true])
    loaded.unmount()
    loading.unmount()

    const next = mount(client, answering(['next session']).load, 'A')
    expect(next.view()).toEqual({ data: undefined, error: undefined, errorSeq: 0, loading: true })
    await settle()
    expect(next.view().data).toEqual(['next session'])
  })

  test('a 401 empties the cache', async () => {
    const client = openClient()
    cleanups.push(clearOnAuthChange(client))
    mount(client, answering(['secret']).load, 'A')
    await settle()
    expect(client.getQueryCache().getAll()).toHaveLength(1)

    globalThis.fetch = Object.assign(
      async () => Response.json({ error: { message: 'Session expired' } }, { status: 401 }),
      { preconnect: originalFetch.preconnect }
    )
    await expect(api.tokens.list()).rejects.toThrow('Session expired')
    expect(client.getQueryCache().getAll()).toEqual([])
  })
})
