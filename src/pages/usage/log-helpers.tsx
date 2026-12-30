import { cn } from 'cn'
import { Info, Repeat } from 'lucide-react'
import type { RequestLogRow, Token } from '@/app/api-client'
import { cellClass, formatCost, formatNumber, formatTime, numericClass, StatusDetailPopover } from '@/app/layout'
import { Badge } from '@/components/ui/badge'

export type TokensLoadStatus = 'loading' | 'error' | 'ready'

export interface TokenLabel {
  primary: string
  prefix: string | null
  muted: boolean
}

export const formatDuration = (ms: number): string => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`)

const isServerError = (log: Pick<RequestLogRow, 'status' | 'errorCode'>): boolean =>
  (log.status >= 400 && log.status !== 499) || (log.errorCode !== null && log.status !== 499)

export const statusBadgeVariant = (
  log: Pick<RequestLogRow, 'status' | 'errorCode'>
): 'destructive' | 'secondary' | 'outline' => {
  if (isServerError(log)) return 'destructive'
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
      {label}
      {log.errorCode === null ? null : <Info aria-hidden />}
    </Badge>
  )
  return (
    <span className='flex flex-wrap items-center gap-1'>
      {log.errorCode === null ? (
        badge
      ) : (
        <StatusDetailPopover triggerLabel={`${label} — View error details`} heading='Error code' detail={log.errorCode}>
          {badge}
        </StatusDetailPopover>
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
  return (
    <tr>
      <td className={cellClass}>{formatTime(log.createdAt)}</td>
      <td className={cn(cellClass, 'font-mono text-xs')}>
        {log.requestedModel}
        {log.upstreamModel === log.requestedModel ? null : (
          <span className='text-muted-foreground'> → {log.upstreamModel}</span>
        )}
      </td>
      <td className={cellClass}>{accountName}</td>
      <td className={cellClass}>
        <div className={tokenLabel.muted ? 'text-muted-foreground' : undefined}>{tokenLabel.primary}</div>
        {tokenLabel.prefix === null ? null : (
          <code className='font-mono text-xs text-muted-foreground'>{tokenLabel.prefix}…</code>
        )}
      </td>
      <td className={cellClass}>
        <LogStatusBadges log={log} />
      </td>
      <td className={numericClass}>{formatNumber(log.inputTokens)}</td>
      <td className={numericClass}>{formatNumber(log.outputTokens)}</td>
      <td className={numericClass}>{formatNumber(log.cacheReadTokens + log.cacheWriteTokens)}</td>
      <td className={numericClass}>{formatCost(log.costUsd)}</td>
      <td className={numericClass}>{formatDuration(log.durationMs)}</td>
    </tr>
  )
}
