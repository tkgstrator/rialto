import { cn } from 'cn'
import { ArrowUpRight, RefreshCw } from 'lucide-react'
import { useCallback, useState, useSyncExternalStore } from 'react'
import { Link } from 'react-router-dom'
import { type Account, api, type Overview, type UsageRange, useResource } from '@/app/api-client'
import {
  AccountStatus,
  EmptyState,
  formatCompact,
  formatCost,
  formatNumber,
  formatTime,
  PageHeader,
  Pending,
  useReloadErrorToast,
  VENDOR_LABELS
} from '@/app/layout'
import { readAccountProbeState, resolveAccountStatus, subscribeProbeCache } from '@/app/ui-helpers'
import { Button } from '@/components/ui/button'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import dayjs from '@/lib/dayjs'
import { RecentRequests, type TokensLoadStatus } from './usage/RequestLogsTable'
import { ModelBreakdown, Traffic } from './usage/UsageCharts'

const RANGE_LABELS = { '24h': '24 hours', '7d': '7 days', '30d': '30 days' } as const
const RANGES = ['24h', '7d', '30d'] as const

const isRange = (value: string): value is UsageRange => RANGES.some((range) => range === value)

const WINDOW_PERIOD_LABELS: Record<string, string> = {
  '5h': '5-hour quota',
  '7d': 'Weekly quota',
  '24h': 'Daily quota',
  '1d': 'Daily quota'
}

const titleCase = (word: string): string => (word.length === 0 ? '' : `${word[0].toUpperCase()}${word.slice(1)}`)

export const formatQuotaWindowLabel = (key: string): string => {
  if (Object.hasOwn(WINDOW_PERIOD_LABELS, key)) return WINDOW_PERIOD_LABELS[key]
  const match = /^(.+?)[._-](5h|7d|24h|1d)$/i.exec(key)
  if (match !== null) {
    const prefix = match[1]
      .split(/[._-]+/)
      .filter((part) => part.length > 0)
      .map(titleCase)
      .join(' ')
    const period = WINDOW_PERIOD_LABELS[match[2].toLowerCase()]
    if (period !== undefined && prefix.length > 0) return `${prefix} · ${period}`
  }
  return `${key} quota`
}

// ------------------------------------------------------- account health

type QuotaWindow = NonNullable<Account['quotaJson']>['windows'][number]

const meterTone = (pct: number): string => {
  if (pct >= 100) return 'bg-destructive'
  return pct >= 80 ? 'bg-amber-500' : 'bg-primary'
}

function QuotaMeter({ window }: { window: QuotaWindow }) {
  const label = formatQuotaWindowLabel(window.key)
  const over = window.resetAt !== null && dayjs(window.resetAt).valueOf() <= Date.now()
  const pct = over ? 0 : Math.round(window.utilizationPct)
  return (
    <div className='flex flex-col gap-1'>
      <div className='flex justify-between gap-2 text-xs'>
        <span>{label}</span>
        <span className='tabular-nums'>{over ? 'Reset since last reading' : `${pct}% used`}</span>
      </div>
      <div className='h-1.5 overflow-hidden rounded-full bg-muted' aria-hidden>
        <div className={cn('h-full rounded-full', meterTone(pct))} style={{ width: `${Math.min(100, pct)}%` }} />
      </div>
      {window.resetAt === null || over ? null : (
        <span className='text-xs text-muted-foreground'>Resets {formatTime(window.resetAt)}</span>
      )}
    </div>
  )
}

export function AccountHealthCard({ account }: { account: Account }) {
  const probeState = useSyncExternalStore(
    subscribeProbeCache,
    () => readAccountProbeState(account),
    () => readAccountProbeState(account)
  )
  const status = resolveAccountStatus(account, probeState)

  return (
    <li className='flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-4'>
      <div className='flex items-start justify-between gap-2'>
        <div className='flex min-w-0 flex-col items-start gap-1.5'>
          {/* Wraps rather than truncates: names often differ only at the end. */}
          <div className='flex max-w-full flex-wrap items-baseline gap-x-2 gap-y-0.5'>
            <span className='min-w-0 font-medium break-words' title={account.name}>
              {account.name}
            </span>
            <span className='shrink-0 text-xs text-muted-foreground'>{VENDOR_LABELS[account.vendor]}</span>
          </div>
          <AccountStatus account={account} probeState={probeState} />
        </div>
        {status.needsAttention ? (
          <Button asChild variant='outline' size='sm' className='shrink-0'>
            <Link to='/accounts' aria-label={`Manage ${account.name} in Accounts`}>
              Accounts
              <ArrowUpRight aria-hidden />
            </Link>
          </Button>
        ) : null}
      </div>
      {account.quotaJson === null || account.quotaJson.windows.length === 0 ? (
        <p className='text-xs text-muted-foreground'>No quota reported</p>
      ) : (
        account.quotaJson.windows.map((window) => <QuotaMeter key={window.key} window={window} />)
      )}
    </li>
  )
}

function AccountHealth({ accounts }: { accounts: Account[] }) {
  if (accounts.length === 0) {
    return (
      <EmptyState title='No accounts yet'>
        <Button asChild>
          <Link to='/accounts'>Add an account</Link>
        </Button>
      </EmptyState>
    )
  }
  return (
    <ul className='grid gap-3 sm:grid-cols-2 xl:grid-cols-3'>
      {accounts.map((account) => (
        <AccountHealthCard key={account.id} account={account} />
      ))}
    </ul>
  )
}

// --------------------------------------------------------------- totals

function Totals({ totals }: { totals: Overview['totals'] }) {
  const items = [
    { label: 'Requests', value: formatNumber(totals.requests) },
    { label: 'Errors', value: formatNumber(totals.errors) },
    { label: 'Failovers', value: formatNumber(totals.failoverCount) },
    { label: 'Input tokens', value: formatCompact(totals.inputTokens) },
    { label: 'Output tokens', value: formatCompact(totals.outputTokens) },
    { label: 'Cache tokens', value: formatCompact(totals.cacheReadTokens + totals.cacheWriteTokens) },
    { label: 'Estimated cost', value: formatCost(totals.costUsd) }
  ]
  return (
    <div className='flex flex-col gap-1'>
      <dl className='grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-4 lg:grid-cols-7'>
        {items.map((item) => (
          <div key={item.label} className='bg-card p-3 last:max-lg:col-span-2'>
            <dt className='text-xs text-muted-foreground'>{item.label}</dt>
            <dd className='text-lg font-medium tabular-nums'>{item.value}</dd>
          </div>
        ))}
      </dl>
      {totals.unpricedRequests === 0 ? null : (
        <p className='text-xs text-muted-foreground'>
          Cost leaves out {formatNumber(totals.unpricedRequests)} requests to models without a price.
        </p>
      )}
    </div>
  )
}

// ----------------------------------------------------------------- page

export const resolveTokensStatus = (tokens: {
  data: unknown
  error: string | undefined
  loading: boolean
}): TokensLoadStatus => {
  if (tokens.error !== undefined) return 'error'
  if (tokens.loading) return 'loading'
  if (tokens.data !== undefined) return 'ready'
  return 'loading'
}

export function UsagePage() {
  const [range, setRange] = useState<UsageRange>('24h')
  const [generation, setGeneration] = useState(0)
  const load = useCallback((signal: AbortSignal) => api.usage.overview(range, dayjs().utcOffset(), signal), [range])
  const overview = useResource(load, `usage/overview?range=${range}`)
  const tokens = useResource(api.tokens.list, 'tokens')
  const { data, error } = overview

  const tokensStatus = resolveTokensStatus(tokens)

  useReloadErrorToast(data !== undefined, error, overview.errorSeq, overview.reload)
  useReloadErrorToast(true, tokens.error, tokens.errorSeq, tokens.reload, 'Could not load tokens')

  const refresh = () => {
    setGeneration((value) => value + 1)
    void overview.reload()
    void tokens.reload()
  }

  return (
    <>
      <PageHeader title='Usage' purpose='See what has been used and which accounts can take requests right now.'>
        <Tabs value={range} onValueChange={(value) => (isRange(value) ? setRange(value) : undefined)}>
          <TabsList aria-label='Time range'>
            {RANGES.map((value) => (
              <TabsTrigger key={value} value={value}>
                {RANGE_LABELS[value]}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <Button type='button' variant='outline' onClick={refresh} disabled={overview.loading}>
          <RefreshCw className={cn(overview.loading && 'animate-spin')} />
          Refresh
        </Button>
      </PageHeader>
      {data === undefined ? (
        <Pending error={error} onRetry={overview.reload} />
      ) : (
        <>
          <div className='flex flex-col gap-3'>
            <h2 className='text-base font-medium'>Accounts</h2>
            <AccountHealth accounts={data.accounts} />
          </div>
          <Totals totals={data.totals} />
          {data.totals.requests === 0 ? (
            <EmptyState title={`No requests in the last ${RANGE_LABELS[data.range]}`} />
          ) : (
            <>
              <Traffic overview={data} />
              <ModelBreakdown models={data.models} />
            </>
          )}
          <RecentRequests
            since={data.from}
            accounts={data.accounts}
            tokens={tokens.data}
            tokensStatus={tokensStatus}
            models={data.models.map((row) => row.model)}
            refreshGeneration={generation}
          />
        </>
      )}
    </>
  )
}
