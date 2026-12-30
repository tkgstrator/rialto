import { Pencil, RotateCw, Trash2 } from 'lucide-react'
import type { Token } from '@/app/api-client'
import { cellClass, DataTable, formatNumber, formatTime, numericClass } from '@/app/layout'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import dayjs from '@/lib/dayjs'
import { destructiveOutlineClass } from '@/pages/accounts/shared'

const COLUMNS = [
  { label: 'Name' },
  { label: 'Models' },
  { label: 'RPM / TPM', numeric: true },
  { label: 'Requests', numeric: true },
  { label: 'Last used' },
  { label: 'Expires' },
  { label: 'Actions' }
]

export const modelSummary = (token: Pick<Token, 'restrictModels' | 'allowedModels'>): string => {
  if (!token.restrictModels) return 'All enabled models'
  if (token.allowedModels.length === 0) return 'None'
  const shown = token.allowedModels.slice(0, 2).join(', ')
  const more = token.allowedModels.length - 2
  return more > 0 ? `${shown} +${more}` : shown
}

const limitText = (limit: number | null): string => (limit === null ? '—' : formatNumber(limit))

const isExpired = (token: Token): boolean => token.expiresAt !== null && dayjs(token.expiresAt).valueOf() <= Date.now()

function ExpiryLabel({ token }: { token: Token }) {
  if (isExpired(token)) return <Badge variant='destructive'>Expired</Badge>
  if (token.expiresAt === null) return <span>Never</span>
  return <span>{dayjs(token.expiresAt).format('MMM D, YYYY')}</span>
}

interface TokenActionsProps {
  token: Token
  busy: boolean
  wrap?: boolean
  onEdit: () => void
  onRotate: () => void
  onDelete: () => void
}

function TokenActions({ token, busy, wrap = false, onEdit, onRotate, onDelete }: TokenActionsProps) {
  return (
    <div
      className={
        wrap ? 'flex flex-wrap items-center gap-1.5' : 'flex flex-nowrap items-center gap-1.5 whitespace-nowrap'
      }
    >
      <Button
        type='button'
        variant='outline'
        size='sm'
        className='shrink-0'
        disabled={busy}
        aria-label={`Rotate ${token.name}`}
        onClick={onRotate}
      >
        <RotateCw />
        Rotate
      </Button>
      <Button
        type='button'
        variant='outline'
        size='sm'
        className='shrink-0'
        disabled={busy}
        aria-label={`Edit ${token.name}`}
        onClick={onEdit}
      >
        <Pencil />
        Edit
      </Button>
      <Button
        type='button'
        variant='outline'
        size='sm'
        className={destructiveOutlineClass}
        disabled={busy}
        aria-label={`Delete ${token.name}`}
        onClick={onDelete}
      >
        <Trash2 />
        Delete
      </Button>
    </div>
  )
}

interface TokensTableProps {
  tokens: Token[]
  pendingIds: ReadonlySet<string>
  onEdit: (token: Token) => void
  onRotate: (token: Token) => void
  onDelete: (token: Token) => void
}

export function TokensTable({ tokens, pendingIds, onEdit, onRotate, onDelete }: TokensTableProps) {
  return (
    <>
      <div className='hidden md:block'>
        <DataTable label='Access tokens' columns={COLUMNS}>
          {tokens.map((token) => (
            <tr key={token.id}>
              <td className={cellClass}>
                <div>{token.name}</div>
                <code className='font-mono text-xs text-muted-foreground'>{token.prefix}…</code>
              </td>
              <td className={cellClass}>
                <div
                  className='max-w-48 truncate'
                  title={token.restrictModels ? token.allowedModels.join(', ') : undefined}
                >
                  {modelSummary(token)}
                </div>
              </td>
              <td className={numericClass}>
                {limitText(token.rpmLimit)} / {limitText(token.tpmLimit)}
              </td>
              <td className={numericClass}>{formatNumber(token.requestCount)}</td>
              <td className={cellClass}>{token.lastUsedAt === null ? 'Never' : formatTime(token.lastUsedAt)}</td>
              <td className={cellClass}>
                <ExpiryLabel token={token} />
              </td>
              <td className={cellClass}>
                <TokenActions
                  token={token}
                  busy={pendingIds.has(token.id)}
                  onEdit={() => onEdit(token)}
                  onRotate={() => onRotate(token)}
                  onDelete={() => onDelete(token)}
                />
              </td>
            </tr>
          ))}
        </DataTable>
      </div>
      <section aria-label='Access tokens' className='md:hidden'>
        <ul className='divide-y rounded-lg border bg-card'>
          {tokens.map((token) => (
            <li key={token.id} className='flex flex-col gap-3 p-4'>
              <div className='min-w-0'>
                <div className='truncate font-medium'>{token.name}</div>
                <code className='font-mono text-xs text-muted-foreground'>{token.prefix}…</code>
              </div>
              <dl className='grid grid-cols-2 gap-x-4 gap-y-2 text-xs'>
                <div className='col-span-2'>
                  <dt className='text-muted-foreground'>Models</dt>
                  <dd className='truncate'>{modelSummary(token)}</dd>
                </div>
                <div>
                  <dt className='text-muted-foreground'>RPM / TPM</dt>
                  <dd className='tabular-nums'>
                    {limitText(token.rpmLimit)} / {limitText(token.tpmLimit)}
                  </dd>
                </div>
                <div>
                  <dt className='text-muted-foreground'>Requests</dt>
                  <dd className='tabular-nums'>{formatNumber(token.requestCount)}</dd>
                </div>
                <div>
                  <dt className='text-muted-foreground'>Last used</dt>
                  <dd>{token.lastUsedAt === null ? 'Never' : formatTime(token.lastUsedAt)}</dd>
                </div>
                <div>
                  <dt className='text-muted-foreground'>Expires</dt>
                  <dd>
                    <ExpiryLabel token={token} />
                  </dd>
                </div>
              </dl>
              <TokenActions
                token={token}
                busy={pendingIds.has(token.id)}
                wrap
                onEdit={() => onEdit(token)}
                onRotate={() => onRotate(token)}
                onDelete={() => onDelete(token)}
              />
            </li>
          ))}
        </ul>
      </section>
    </>
  )
}
