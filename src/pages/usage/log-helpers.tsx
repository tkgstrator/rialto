import { cn } from 'cn'
import { Info, Repeat } from 'lucide-react'
import type { RequestLogRow, Token } from '@/app/api-client'
import {
  cellClass,
  fluidCellClass,
  formatCost,
  formatNumber,
  formatTime,
  numericClass,
  StatusDetailPopover
} from '@/app/layout'
import { Badge } from '@/components/ui/badge'
import { isErrorLog } from '@/core/request-outcome'

export type TokensLoadStatus = 'loading' | 'error' | 'ready'

export interface TokenLabel {
  primary: string
  prefix: string | null
  muted: boolean
}

export const formatDuration = (ms: number): string => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`)

export const statusBadgeVariant = (
  log: Pick<RequestLogRow, 'status' | 'errorCode'>
): 'destructive' | 'secondary' | 'outline' => {
  if (isErrorLog(log)) return 'destructive'
  return log.status === 499 ? 'secondary' : 'outline'
}

export const statusBadgeLabel = (log: Pick<RequestLogRow, 'status' | 'errorCode'>): string => {
  if (log.status === 499) return '499 · Cancelled'
  if (log.status < 400 && log.errorCode !== null) return `${log.status} · ${log.errorCode}`
  return String(log.status)
}

export const resolveTokenLabel = (
  accessTokenId: string | null,
  tokenMap: ReadonlyMap<string, Pick<Token, 'name' | 'prefix'>>,
  tokensStatus: TokensLoadStatus = 'ready'
): TokenLabel => {
  if (accessTokenId === null) return { primary: '—', prefix: null, muted: true }
  const found = tokenMap.get(accessTokenId)
  if (found !== undefined) return { primary: found.name, prefix: found.prefix, muted: false }
  if (tokensStatus === 'loading') return { primary: 'Loading…', prefix: null, muted: true }
  if (tokensStatus === 'error') return { primary: 'Unavailable', prefix: null, muted: true }
  return { primary: 'Deleted token', prefix: null, muted: true }
}

export function LogStatusBadges({ log }: { log: RequestLogRow }) {
  const label = statusBadgeLabel(log)
  const badge = (
    <Badge variant={statusBadgeVariant(log)} className={log.errorCode === null ? undefined : 'cursor-pointer'}>
      <span className='truncate md:max-w-[104px]'>{label}</span>
      {log.errorCode === null ? null : <Info aria-hidden />}
    </Badge>
  )
  return (
    <span className='flex flex-wrap items-center gap-1 md:min-w-[116px]'>
      {log.errorCode === null ? (
        badge
      ) : (
        <StatusDetailPopover triggerLabel={`${label} — View error details`} heading='Error code' detail={log.errorCode}>
          {badge}
        </StatusDetailPopover>
      )}
      {log.isTerminal ? null : (
        <Badge variant='outline' className='text-muted-foreground' title='Billed attempt, retried on another target'>
          Retry
        </Badge>
      )}
      {log.failoverCount === 0 ? null : (
        <Badge variant='secondary'>
          <Repeat />
          {log.failoverCount} failover
        </Badge>
      )}
    </span>
  )
}

export function LogRow({
  log,
  accountName,
  tokenLabel
}: {
  log: RequestLogRow
  accountName: string
  tokenLabel: TokenLabel
}) {
  const cacheTokens = log.cacheReadTokens + log.cacheWriteTokens
  return (
    <tr>
      <td className={cellClass}>{formatTime(log.createdAt)}</td>
      <td className={cn(cellClass, fluidCellClass, 'font-mono text-xs')}>
        <div className='max-w-[160px] truncate min-[1440px]:max-w-none' title={log.requestedModel}>
          {log.requestedModel}
        </div>
        {log.upstreamModel === log.requestedModel ? null : (
          <div
            className='max-w-[160px] truncate text-muted-foreground min-[1440px]:max-w-none'
            title={log.upstreamModel}
          >
            → {log.upstreamModel}
          </div>
        )}
      </td>
      <td className={cellClass}>
        <div className='max-w-[150px] truncate' title={accountName}>
          {accountName}
        </div>
      </td>
      <td className={cellClass}>
        <div
          className={cn('max-w-[130px] truncate', tokenLabel.muted && 'text-muted-foreground')}
          title={tokenLabel.primary}
        >
          {tokenLabel.primary}
        </div>
        {tokenLabel.prefix === null ? null : (
          <code className='font-mono text-xs text-muted-foreground'>{tokenLabel.prefix}…</code>
        )}
      </td>
      <td className={cellClass}>
        <LogStatusBadges log={log} />
      </td>
      <td className={numericClass}>
        <div>
          {formatNumber(log.inputTokens)} / {formatNumber(log.outputTokens)}
        </div>
        {cacheTokens === 0 ? null : (
          <div className='text-xs text-muted-foreground'>{formatNumber(cacheTokens)} cache</div>
        )}
      </td>
      <td className={numericClass}>{formatCost(log.costUsd)}</td>
      <td className={numericClass}>{formatDuration(log.durationMs)}</td>
    </tr>
  )
}

export function LogCard({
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
