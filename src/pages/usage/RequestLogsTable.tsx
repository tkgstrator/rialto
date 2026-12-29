import { cn } from 'cn'
import { Repeat } from 'lucide-react'
import { type Account, api, type RequestLogRow, useResource } from '@/app/api-client'
import { cellClass, DataTable, EmptyState, formatNumber, formatTime, numericClass, Pending } from '@/app/layout'
import { Badge } from '@/components/ui/badge'

const LOG_COLUMNS = [
  { label: 'Time' },
  { label: 'Model' },
  { label: 'Account' },
  { label: 'Status' },
  { label: 'Input', numeric: true },
  { label: 'Output', numeric: true },
  { label: 'Cache', numeric: true },
  { label: 'Duration', numeric: true }
]

const formatDuration = (ms: number): string => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`)

const isServerError = (log: RequestLogRow): boolean =>
  (log.status >= 400 && log.status !== 499) || (log.errorCode !== null && log.status !== 499)

const statusBadgeVariant = (log: RequestLogRow): 'destructive' | 'secondary' | 'outline' => {
  if (isServerError(log)) return 'destructive'
  return log.status === 499 ? 'secondary' : 'outline'
}

const statusBadgeLabel = (log: RequestLogRow): string => {
  if (log.status === 499) return '499 · Cancelled'
  if (log.status < 400 && log.errorCode !== null) return `${log.status} · ${log.errorCode}`
  return String(log.status)
}

function LogRow({ log, accountName }: { log: RequestLogRow; accountName: string }) {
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
        <span className='flex gap-1'>
          <Badge variant={statusBadgeVariant(log)} title={log.errorCode === null ? undefined : log.errorCode}>
            {statusBadgeLabel(log)}
          </Badge>
          {log.failoverCount === 0 ? null : (
            <Badge variant='secondary'>
              <Repeat />
              {log.failoverCount} failover
            </Badge>
          )}
        </span>
      </td>
      <td className={numericClass}>{formatNumber(log.inputTokens)}</td>
      <td className={numericClass}>{formatNumber(log.outputTokens)}</td>
      <td className={numericClass}>{formatNumber(log.cacheReadTokens + log.cacheWriteTokens)}</td>
      <td className={numericClass}>{formatDuration(log.durationMs)}</td>
    </tr>
  )
}

export function RecentRequests({ accounts }: { accounts: Account[] }) {
  const logs = useResource(api.usage.logs)
  const names = new Map(accounts.map((account) => [account.id, account.name]))
  const nameOf = (accountId: string | null): string => {
    if (accountId === null) return '—'
    const name = names.get(accountId)
    return name === undefined ? 'Deleted account' : name
  }
  return (
    <div className='flex flex-col gap-3'>
      <h2 className='text-base font-medium'>Recent requests</h2>
      {logs.data === undefined ? <Pending error={logs.error} onRetry={logs.reload} /> : null}
      {logs.data !== undefined && logs.data.length === 0 ? <EmptyState title='No requests yet' /> : null}
      {logs.data !== undefined && logs.data.length > 0 ? (
        <DataTable label='Recent requests' columns={LOG_COLUMNS}>
          {logs.data.map((log) => (
            <LogRow key={log.id} log={log} accountName={nameOf(log.accountId)} />
          ))}
        </DataTable>
      ) : null}
    </div>
  )
}
