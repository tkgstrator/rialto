import { Copy, Pencil, Plus, RotateCw, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { api, type Token, useResource } from '@/app/api-client'
import {
  type Confirmation,
  ConfirmDialog,
  cellClass,
  DataTable,
  EmptyState,
  formatNumber,
  formatTime,
  mutate,
  numericClass,
  PageHeader,
  Pending
} from '@/app/layout'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import dayjs from '@/lib/dayjs'
import { type IssuedToken, type TokenEditing, TokenFormDialog } from './tokens/TokenFormDialog'

// --------------------------------------------------------------- secret

const copy = async (secret: string): Promise<void> => {
  try {
    // Undefined outside a secure context, which lands in the catch as well.
    await navigator.clipboard.writeText(secret)
    toast.success('Copied')
  } catch {
    toast.error('Copying is blocked here. Select the token and copy it by hand.')
  }
}

function SecretDialog({ issued, onClose }: { issued: IssuedToken | undefined; onClose: () => void }) {
  return (
    <Dialog open={issued !== undefined} onOpenChange={(open) => (open ? undefined : onClose())}>
      {issued === undefined ? null : (
        // A stray click must not throw away the only sight of the token.
        <DialogContent aria-describedby={undefined} onInteractOutside={(event) => event.preventDefault()}>
          <DialogHeader>
            <DialogTitle className='break-all'>Token for {issued.name}</DialogTitle>
          </DialogHeader>
          <p>Copy it now. It will not be shown again.</p>
          <div className='flex gap-2'>
            <Input
              readOnly
              aria-label='Access token'
              value={issued.secret}
              className='font-mono'
              onFocus={(event) => event.target.select()}
            />
            <Button type='button' onClick={() => copy(issued.secret)}>
              <Copy />
              Copy
            </Button>
          </div>
          <DialogFooter>
            <Button type='button' variant='outline' onClick={onClose}>
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  )
}

// ---------------------------------------------------------------- table

const COLUMNS = [
  { label: 'Name' },
  { label: 'Models' },
  { label: 'RPM / TPM', numeric: true },
  { label: 'Requests', numeric: true },
  { label: 'Last used' },
  { label: 'Expires' },
  { label: 'Actions' }
]

const modelSummary = (token: Token): string => {
  if (!token.restrictModels) return 'All enabled models'
  if (token.allowedModels.length === 0) return 'None'
  const shown = token.allowedModels.slice(0, 2).join(', ')
  const more = token.allowedModels.length - 2
  return more > 0 ? `${shown} +${more}` : shown
}

const limitText = (limit: number | null): string => (limit === null ? '—' : formatNumber(limit))

interface TokenRowProps {
  token: Token
  onEdit: () => void
  onRotate: () => void
  onDelete: () => void
}

function TokenRow({ token, onEdit, onRotate, onDelete }: TokenRowProps) {
  const expired = token.expiresAt !== null && dayjs(token.expiresAt).valueOf() <= Date.now()
  return (
    <tr>
      <td className={cellClass}>
        <div>{token.name}</div>
        <code className='font-mono text-xs text-muted-foreground'>{token.prefix}…</code>
      </td>
      <td className={cellClass}>
        <div className='max-w-48 truncate' title={token.restrictModels ? token.allowedModels.join(', ') : undefined}>
          {modelSummary(token)}
        </div>
      </td>
      <td className={numericClass}>
        {limitText(token.rpmLimit)} / {limitText(token.tpmLimit)}
      </td>
      <td className={numericClass}>{formatNumber(token.requestCount)}</td>
      <td className={cellClass}>{token.lastUsedAt === null ? 'Never' : formatTime(token.lastUsedAt)}</td>
      <td className={cellClass}>
        {expired ? <Badge variant='destructive'>Expired</Badge> : null}
        {token.expiresAt === null ? 'Never' : null}
        {!expired && token.expiresAt !== null ? dayjs(token.expiresAt).format('MMM D, YYYY') : null}
      </td>
      <td className={cellClass}>
        <div className='flex gap-1.5'>
          <Button type='button' variant='outline' size='sm' aria-label={`Rotate ${token.name}`} onClick={onRotate}>
            <RotateCw />
            Rotate
          </Button>
          <Button type='button' variant='outline' size='sm' aria-label={`Edit ${token.name}`} onClick={onEdit}>
            <Pencil />
            Edit
          </Button>
          <Button type='button' variant='destructive' size='sm' aria-label={`Delete ${token.name}`} onClick={onDelete}>
            <Trash2 />
            Delete
          </Button>
        </div>
      </td>
    </tr>
  )
}

// ----------------------------------------------------------------- page

export function TokensPage() {
  const tokens = useResource(api.tokens.list)
  const models = useResource(api.models.list)
  const [editing, setEditing] = useState<TokenEditing>()
  const [issued, setIssued] = useState<IssuedToken>()
  const [confirming, setConfirming] = useState<Confirmation>()
  const enabledModels =
    models.data === undefined ? [] : models.data.filter((model) => model.enabled).map((model) => model.modelName)

  const rotate = async (token: Token) => {
    const fresh: IssuedToken[] = []
    await mutate(async () => {
      const result = await api.tokens.rotate(token.id)
      fresh.push({ name: result.accessToken.name, secret: result.token })
    }, 'Token rotated')
    setIssued(fresh[0])
    await tokens.reload()
  }

  const remove = async (token: Token) => {
    await mutate(() => api.tokens.remove(token.id), 'Token deleted')
    await tokens.reload()
  }

  return (
    <>
      <PageHeader title='Tokens' purpose='Issue the keys your clients use and limit what each one may do.'>
        <Button type='button' onClick={() => setEditing({ mode: 'create' })}>
          <Plus />
          Create token
        </Button>
      </PageHeader>
      {tokens.data === undefined ? <Pending error={tokens.error} onRetry={tokens.reload} /> : null}
      {tokens.data !== undefined && tokens.data.length === 0 ? <EmptyState title='No tokens yet' /> : null}
      {tokens.data !== undefined && tokens.data.length > 0 ? (
        <DataTable label='Access tokens' columns={COLUMNS}>
          {tokens.data.map((token) => (
            <TokenRow
              key={token.id}
              token={token}
              onEdit={() => setEditing({ mode: 'edit', token })}
              onRotate={() =>
                setConfirming({
                  title: `Rotate ${token.name}?`,
                  body: 'The current token stops working at once. Clients need the new one.',
                  action: 'Rotate token',
                  run: () => rotate(token)
                })
              }
              onDelete={() =>
                setConfirming({
                  title: `Delete ${token.name}?`,
                  body: 'Clients using this token are refused from now on. This cannot be undone.',
                  action: 'Delete token',
                  run: () => remove(token)
                })
              }
            />
          ))}
        </DataTable>
      ) : null}

      <TokenFormDialog
        editing={editing}
        enabledModels={enabledModels}
        onClose={() => setEditing(undefined)}
        onSaved={(fresh) => {
          setEditing(undefined)
          setIssued(fresh)
          tokens.reload()
        }}
      />
      <SecretDialog issued={issued} onClose={() => setIssued(undefined)} />
      <ConfirmDialog pending={confirming} onClose={() => setConfirming(undefined)} />
    </>
  )
}
