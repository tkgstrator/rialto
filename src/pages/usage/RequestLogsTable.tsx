import { ChevronLeft, ChevronRight, RotateCcw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { type Account, api, type RequestLogRow, type Token, useResource } from '@/app/api-client'
import { DataTable, EmptyState, formatCost, formatNumber, formatTime, Pending, useReloadErrorToast } from '@/app/layout'
import { buildLogsQueryString, paginateLogs } from '@/app/ui-helpers'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  formatDuration,
  LogRow,
  LogStatusBadges,
  resolveTokenLabel,
  type TokenLabel,
  type TokensLoadStatus
} from './log-helpers'

export {
  formatDuration,
  LogStatusBadges,
  resolveTokenLabel,
  statusBadgeLabel,
  statusBadgeVariant,
  type TokenLabel,
  type TokensLoadStatus
} from './log-helpers'

const ALL_VALUE = '__all__'
const PAGE_SIZES = [25, 50, 100] as const

const LOG_COLUMNS = [
  { label: 'Time' },
  { label: 'Model' },
  { label: 'Account' },
  { label: 'Token' },
  { label: 'Status' },
  { label: 'Input', numeric: true },
  { label: 'Output', numeric: true },
  { label: 'Cache', numeric: true },
  { label: 'Cost', numeric: true },
  { label: 'Duration', numeric: true }
]

interface FilterSelectProps {
  ariaLabel: string
  value: string
  allLabel: string
  options: Array<{ value: string; label: string }>
  disabled?: boolean
  onChange: (value: string) => void
}

function FilterSelect({ ariaLabel, value, allLabel, options, disabled = false, onChange }: FilterSelectProps) {
  return (
    <Select value={value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger aria-label={ariaLabel} size='sm' className='w-full min-w-0 sm:w-44'>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={ALL_VALUE}>{allLabel}</SelectItem>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

const tokenFilterAllLabel = (status: TokensLoadStatus): string => {
  if (status === 'loading') return 'Loading tokens…'
  if (status === 'error') return 'Tokens unavailable'
  return 'All tokens'
}

function LogCard({
  log,
  accountName,
  tokenLabel
}: {
  log: RequestLogRow
  accountName: string
  tokenLabel: TokenLabel
}) {
  return (
    <li className='flex flex-col gap-2.5 p-4'>
      <div className='flex items-start justify-between gap-2'>
        <div className='min-w-0 font-mono text-xs'>
          <div className='truncate font-medium'>{log.requestedModel}</div>
          {log.upstreamModel === log.requestedModel ? null : (
            <div className='truncate text-muted-foreground'>→ {log.upstreamModel}</div>
          )}
        </div>
        <span className='shrink-0 text-xs text-muted-foreground'>{formatTime(log.createdAt)}</span>
      </div>
      <LogStatusBadges log={log} />
      <dl className='grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs'>
        <div>
          <dt className='text-muted-foreground'>Account</dt>
          <dd className='truncate'>{accountName}</dd>
        </div>
        <div>
          <dt className='text-muted-foreground'>Token</dt>
          <dd className={tokenLabel.muted ? 'truncate text-muted-foreground' : 'truncate'}>
            {tokenLabel.primary}
            {tokenLabel.prefix === null ? '' : ` (${tokenLabel.prefix}…)`}
          </dd>
        </div>
        <div>
          <dt className='text-muted-foreground'>Tokens (in / out / cache)</dt>
          <dd className='tabular-nums'>
            {formatNumber(log.inputTokens)} / {formatNumber(log.outputTokens)} /{' '}
            {formatNumber(log.cacheReadTokens + log.cacheWriteTokens)}
          </dd>
        </div>
        <div>
          <dt className='text-muted-foreground'>Cost · Duration</dt>
          <dd className='tabular-nums'>
            {formatCost(log.costUsd)} · {formatDuration(log.durationMs)}
          </dd>
        </div>
      </dl>
    </li>
  )
}

function LogsPagination({
  page,
  pageSize,
  hasNext,
  loading,
  onPageChange,
  onPageSizeChange
}: {
  page: number
  pageSize: number
  hasNext: boolean
  loading: boolean
  onPageChange: (nextPage: number) => void
  onPageSizeChange: (nextSize: number) => void
}) {
  return (
    <div className='flex flex-wrap items-center justify-between gap-3'>
      <div className='flex items-center gap-2 text-xs text-muted-foreground'>
        <span>Rows per page</span>
        <Select
          value={String(pageSize)}
          onValueChange={(value) => {
            const nextSize = Number(value)
            if (PAGE_SIZES.some((size) => size === nextSize)) onPageSizeChange(nextSize)
          }}
        >
          <SelectTrigger aria-label='Rows per page' size='sm' className='w-20'>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {PAGE_SIZES.map((size) => (
              <SelectItem key={size} value={String(size)}>
                {size}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className='flex items-center gap-2'>
        <span className='text-xs text-muted-foreground tabular-nums'>Page {page + 1}</span>
        <Button
          type='button'
          variant='outline'
          size='sm'
          disabled={page === 0 || loading}
          onClick={() => onPageChange(Math.max(0, page - 1))}
        >
          <ChevronLeft />
          Previous
        </Button>
        <Button
          type='button'
          variant='outline'
          size='sm'
          disabled={!hasNext || loading}
          onClick={() => onPageChange(page + 1)}
        >
          Next
          <ChevronRight />
        </Button>
      </div>
    </div>
  )
}

interface RecentRequestsProps {
  since: string
  accounts: Account[]
  tokens: Token[] | undefined
  tokensStatus: TokensLoadStatus
  models: string[]
  refreshGeneration: number
}

export function RecentRequests({
  since,
  accounts,
  tokens,
  tokensStatus,
  models,
  refreshGeneration
}: RecentRequestsProps) {
  const [modelFilter, setModelFilter] = useState(ALL_VALUE)
  const [accountFilter, setAccountFilter] = useState(ALL_VALUE)
  const [tokenFilter, setTokenFilter] = useState(ALL_VALUE)
  const [pageSize, setPageSize] = useState<number>(25)
  const [page, setPage] = useState(0)
  const [trackedSince, setTrackedSince] = useState(since)

  // Reset pagination synchronously when the parent time range changes.
  if (trackedSince !== since) {
    setTrackedSince(since)
    setPage(0)
  }

  const queryParams = useMemo(
    () => ({
      limit: pageSize + 1,
      offset: page * pageSize,
      since,
      model: modelFilter === ALL_VALUE ? undefined : modelFilter,
      accountId: accountFilter === ALL_VALUE ? undefined : accountFilter,
      accessTokenId: tokenFilter === ALL_VALUE ? undefined : tokenFilter
    }),
    [since, modelFilter, accountFilter, tokenFilter, pageSize, page]
  )

  const load = useCallback((signal: AbortSignal) => api.usage.logs(queryParams, signal), [queryParams])
  const logs = useResource(load, `usage/logs?${buildLogsQueryString(queryParams)}`)
  const reloadLogs = logs.reload
  const loadedGeneration = useRef(refreshGeneration)

  useEffect(() => {
    if (loadedGeneration.current === refreshGeneration) return
    loadedGeneration.current = refreshGeneration
    void reloadLogs()
  }, [refreshGeneration, reloadLogs])

  useReloadErrorToast(logs.data !== undefined, logs.error, logs.errorSeq, logs.reload)

  const accountNames = useMemo(() => new Map(accounts.map((account) => [account.id, account.name])), [accounts])
  const tokenMap = useMemo(
    () =>
      new Map(
        (tokens === undefined ? [] : tokens).map((token) => [token.id, { name: token.name, prefix: token.prefix }])
      ),
    [tokens]
  )

  const accountNameOf = (accountId: string | null): string => {
    if (accountId === null) return '—'
    const name = accountNames.get(accountId)
    return name === undefined ? 'Deleted account' : name
  }

  const modelOptions = useMemo(() => {
    const unique = new Set(models)
    if (modelFilter !== ALL_VALUE) unique.add(modelFilter)
    return [...unique].sort((a, b) => a.localeCompare(b)).map((name) => ({ value: name, label: name }))
  }, [models, modelFilter])

  const tokenOptions = useMemo(
    () =>
      tokensStatus === 'ready' && tokens !== undefined
        ? tokens.map((token) => ({ value: token.id, label: `${token.name} (${token.prefix}…)` }))
        : [],
    [tokens, tokensStatus]
  )

  const hasFilters = modelFilter !== ALL_VALUE || accountFilter !== ALL_VALUE || tokenFilter !== ALL_VALUE
  const paginated = logs.data === undefined ? { items: [], hasNext: false } : paginateLogs(logs.data, pageSize)

  const resetFilters = () => {
    setModelFilter(ALL_VALUE)
    setAccountFilter(ALL_VALUE)
    setTokenFilter(ALL_VALUE)
    setPage(0)
  }

  return (
    <div className='flex flex-col gap-3'>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <h2 className='text-base font-medium'>Recent requests</h2>
        <div className='grid w-full grid-cols-1 gap-2 sm:flex sm:w-auto sm:flex-wrap sm:items-center'>
          <FilterSelect
            ariaLabel='Filter by model'
            value={modelFilter}
            allLabel='All models'
            options={modelOptions}
            onChange={(value) => {
              setModelFilter(value)
              setPage(0)
            }}
          />
          <FilterSelect
            ariaLabel='Filter by account'
            value={accountFilter}
            allLabel='All accounts'
            options={accounts.map((account) => ({ value: account.id, label: account.name }))}
            onChange={(value) => {
              setAccountFilter(value)
              setPage(0)
            }}
          />
          <FilterSelect
            ariaLabel='Filter by token'
            value={tokensStatus === 'ready' ? tokenFilter : ALL_VALUE}
            allLabel={tokenFilterAllLabel(tokensStatus)}
            options={tokenOptions}
            disabled={tokensStatus !== 'ready'}
            onChange={(value) => {
              setTokenFilter(value)
              setPage(0)
            }}
          />
          {hasFilters ? (
            <Button type='button' variant='outline' size='sm' onClick={resetFilters}>
              <RotateCcw />
              Clear filters
            </Button>
          ) : null}
        </div>
      </div>

      {logs.data === undefined ? <Pending error={logs.error} onRetry={logs.reload} /> : null}
      {logs.data !== undefined && paginated.items.length === 0 ? (
        <EmptyState title={hasFilters ? 'No requests match these filters' : 'No requests in this time range'}>
          {hasFilters ? (
            <Button type='button' variant='outline' onClick={resetFilters}>
              Clear filters
            </Button>
          ) : null}
        </EmptyState>
      ) : null}
      {logs.data !== undefined && paginated.items.length > 0 ? (
        <>
          <div className='hidden md:block'>
            <DataTable label='Recent requests' columns={LOG_COLUMNS}>
              {paginated.items.map((log) => (
                <LogRow
                  key={log.id}
                  log={log}
                  accountName={accountNameOf(log.accountId)}
                  tokenLabel={resolveTokenLabel(log.accessTokenId, tokenMap, tokensStatus)}
                />
              ))}
            </DataTable>
          </div>
          <section aria-label='Recent requests' className='md:hidden'>
            <ul className='divide-y rounded-lg border bg-card'>
              {paginated.items.map((log) => (
                <LogCard
                  key={log.id}
                  log={log}
                  accountName={accountNameOf(log.accountId)}
                  tokenLabel={resolveTokenLabel(log.accessTokenId, tokenMap, tokensStatus)}
                />
              ))}
            </ul>
          </section>
          <LogsPagination
            page={page}
            pageSize={pageSize}
            hasNext={paginated.hasNext}
            loading={logs.loading}
            onPageChange={setPage}
            onPageSizeChange={(nextSize) => {
              setPageSize(nextSize)
              setPage(0)
            }}
          />
        </>
      ) : null}
    </div>
  )
}
