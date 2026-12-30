import { describe, expect, test } from 'bun:test'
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
