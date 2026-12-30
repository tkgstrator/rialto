import { describe, expect, test } from 'bun:test'
import { createResourceController, messageOf, selectResourceView } from '@/app/api-client'
import type { ResourceState } from '@/app/resource-controller'
import { buildLogsQueryString, paginateLogs } from '@/app/ui-helpers'
import { resolveTokensStatus } from '@/pages/UsagePage'
import { formatDuration, resolveTokenLabel, statusBadgeLabel, statusBadgeVariant } from '@/pages/usage/RequestLogsTable'

describe('RequestLogsTable query, pagination & formatting helpers', () => {
  test('builds query string with filters, range and offset', () => {
    expect(
      buildLogsQueryString({
        limit: 26,
        offset: 50,
        since: '2026-12-29T00:00:00.000Z',
        model: 'claude-sonnet',
        accountId: 'acc-1',
        accessTokenId: 'tok-1'
      })
    ).toBe(
      'limit=26&offset=50&since=2026-12-29T00%3A00%3A00.000Z&model=claude-sonnet&accountId=acc-1&accessTokenId=tok-1'
    )
    expect(buildLogsQueryString({ limit: 26, offset: 0 })).toBe('limit=26')
  })

  test('uses limit+1 pagination to detect next page without changing API schema', () => {
    expect(paginateLogs(['a', 'b', 'c'], 2)).toEqual({ items: ['a', 'b'], hasNext: true })
    expect(paginateLogs(['a', 'b'], 2)).toEqual({ items: ['a', 'b'], hasNext: false })
  })

  test('resolves token labels across loading, error, ready (found) and ready (confirmed deleted)', () => {
    const tokens = new Map([['t1', { name: 'CI Bot', prefix: 'rlt_abc' }]])
    expect(resolveTokenLabel('t1', tokens, 'ready')).toEqual({ primary: 'CI Bot', prefix: 'rlt_abc', muted: false })
    expect(resolveTokenLabel(null, tokens, 'ready')).toEqual({ primary: '—', prefix: null, muted: true })
    expect(resolveTokenLabel('gone', tokens, 'ready')).toEqual({ primary: 'Deleted token', prefix: null, muted: true })
    expect(resolveTokenLabel('t1', new Map(), 'loading')).toEqual({ primary: 'Loading…', prefix: null, muted: true })
    expect(resolveTokenLabel('t1', new Map(), 'error')).toEqual({ primary: 'Unavailable', prefix: null, muted: true })
    expect(formatDuration(450)).toBe('450 ms')
    expect(formatDuration(1850)).toBe('1.9 s')
    expect(statusBadgeVariant({ status: 200, errorCode: null })).toBe('outline')
    expect(statusBadgeVariant({ status: 200, errorCode: 'stream_cut' })).toBe('destructive')
    expect(statusBadgeVariant({ status: 499, errorCode: null })).toBe('secondary')
    expect(statusBadgeLabel({ status: 499, errorCode: null })).toBe('499 · Cancelled')
  })

  test('keeps retained token labels visible during refresh/error while avoiding false Deleted token for unseen tokens', () => {
    const retainedData = [{ id: 'tok-a', name: 'Token A', prefix: 'rlt_aaa' }]
    const retainedMap = new Map([['tok-a', { name: 'Token A', prefix: 'rlt_aaa' }]])

    // Refresh in-flight with retained token data -> loading takes precedence over stale data.
    const loadingStatus = resolveTokensStatus({ data: retainedData, error: undefined, loading: true })
    expect(loadingStatus).toBe('loading')
    expect(resolveTokenLabel('tok-a', retainedMap, loadingStatus)).toEqual({
      primary: 'Token A',
      prefix: 'rlt_aaa',
      muted: false
    })
    expect(resolveTokenLabel('tok-b', retainedMap, loadingStatus)).toEqual({
      primary: 'Loading…',
      prefix: null,
      muted: true
    })

    // Refresh failed with retained token data -> error takes precedence over stale data.
    const errorStatus = resolveTokensStatus({ data: retainedData, error: 'Failed to refresh tokens', loading: false })
    expect(errorStatus).toBe('error')
    expect(resolveTokenLabel('tok-a', retainedMap, errorStatus)).toEqual({
      primary: 'Token A',
      prefix: 'rlt_aaa',
      muted: false
    })
    expect(resolveTokenLabel('tok-b', retainedMap, errorStatus)).toEqual({
      primary: 'Unavailable',
      prefix: null,
      muted: true
    })

    // Only when tokens are freshly ready is an unseen token marked as Deleted token.
    const readyStatus = resolveTokensStatus({ data: retainedData, error: undefined, loading: false })
    expect(readyStatus).toBe('ready')
    expect(resolveTokenLabel('tok-a', retainedMap, readyStatus)).toEqual({
      primary: 'Token A',
      prefix: 'rlt_aaa',
      muted: false
    })
    expect(resolveTokenLabel('tok-b', retainedMap, readyStatus)).toEqual({
      primary: 'Deleted token',
      prefix: null,
      muted: true
    })

    // Initial state without data defaults to loading.
    expect(resolveTokensStatus({ data: undefined, error: undefined, loading: false })).toBe('loading')
  })
})

describe('useResource query-associated state & stale Retry invalidation', () => {
  test('does not present query A data as query B when A -> B fails', async () => {
    const states: Array<ResourceState<string[]>> = []
    const loadA = async () => ['row-a1', 'row-a2']
    const loadB = async () => {
      throw new Error('Query B failed')
    }

    const controller = createResourceController('query-A', loadA, (next) => states.push(next), messageOf)
    const idA = controller.activate('query-A', loadA)
    await controller.run(idA)
    expect(selectResourceView(controller.getState(), 'query-A')).toEqual({
      data: ['row-a1', 'row-a2'],
      error: undefined,
      errorSeq: 0,
      loading: false,
      queryId: idA
    })

    // Switching to query B immediately hides A's data even before run(idB) resolves.
    expect(selectResourceView(controller.getState(), 'query-B')).toEqual({
      data: undefined,
      error: undefined,
      errorSeq: 0,
      loading: true,
      queryId: idA
    })

    const idB = controller.activate('query-B', loadB)
    await controller.run(idB)
    expect(selectResourceView(controller.getState(), 'query-B')).toEqual({
      data: undefined,
      error: 'Query B failed',
      errorSeq: 1,
      loading: false,
      queryId: idB
    })
    expect(states.length).toBeGreaterThan(0)
  })

  test('ignores a stale Retry closure captured during query A after switching A -> B -> C', async () => {
    const calls: string[] = []
    const loadA = async () => {
      calls.push('A')
      return ['row-a']
    }
    const loadB = async () => {
      calls.push('B')
      throw new Error('B boom')
    }
    const loadC = async () => {
      calls.push('C')
      return ['row-c']
    }

    const controller = createResourceController('query-A', loadA, () => undefined, messageOf)
    const idA = controller.activate('query-A', loadA)
    await controller.run(idA)
    const staleRetryA = controller.reloadFor(idA)

    const idB = controller.activate('query-B', loadB)
    await controller.run(idB)

    const idC = controller.activate('query-C', loadC)
    await controller.run(idC)
    expect(selectResourceView(controller.getState(), 'query-C').data).toEqual(['row-c'])

    // Invoking the stale Retry captured during A must be ignored and never touch C.
    await staleRetryA()
    expect(calls).toEqual(['A', 'B', 'C'])
    expect(selectResourceView(controller.getState(), 'query-C')).toEqual({
      data: ['row-c'],
      error: undefined,
      errorSeq: 0,
      loading: false,
      queryId: idC
    })

    // A fresh Retry captured for the active query C still executes normally.
    const activeRetryC = controller.reloadFor(idC)
    await activeRetryC()
    expect(calls).toEqual(['A', 'B', 'C', 'C'])
  })
})
