import { Plus } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { api, type Token, useResource } from '@/app/api-client'
import {
  type Confirmation,
  ConfirmDialog,
  EmptyState,
  mutate,
  PageHeader,
  Pending,
  useReloadErrorToast
} from '@/app/layout'
import { addPendingId, removePendingId } from '@/app/ui-helpers'
import { Button } from '@/components/ui/button'
import { attemptSave } from './save-conflict'
import { SecretDialog } from './tokens/SecretDialog'
import { type IssuedToken, type TokenEditing, TokenFormDialog } from './tokens/TokenFormDialog'
import { TokensTable } from './tokens/TokensTable'

const EMPTY_PENDING: ReadonlySet<string> = new Set()

export function TokensPage() {
  const tokens = useResource(api.tokens.list)
  const models = useResource(api.models.list)
  const [editing, setEditing] = useState<TokenEditing>()
  const [issued, setIssued] = useState<IssuedToken>()
  const [confirming, setConfirming] = useState<Confirmation>()
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(EMPTY_PENDING)

  useReloadErrorToast(tokens.data !== undefined, tokens.error, tokens.errorSeq, tokens.reload)

  const enabledModels =
    models.data === undefined ? [] : models.data.filter((model) => model.enabled).map((model) => model.modelName)
  const isEmpty = tokens.data !== undefined && tokens.data.length === 0

  const withRowPending = async (tokenId: string, work: () => Promise<boolean>): Promise<boolean> => {
    setPendingIds((current) => addPendingId(current, tokenId))
    try {
      return await work()
    } finally {
      setPendingIds((current) => removePendingId(current, tokenId))
    }
  }

  const rotate = (token: Token): Promise<boolean> =>
    withRowPending(token.id, async () => {
      const fresh: IssuedToken[] = []
      const outcome = await attemptSave(
        async () => {
          const version = token.version === undefined ? undefined : { expectedVersion: token.version }
          const result = await api.tokens.rotate(token.id, version)
          fresh.push({ name: result.accessToken.name, secret: result.token })
        },
        'Token rotated',
        token.version !== undefined
      )
      if (outcome.status === 'saved') {
        setIssued(fresh[0])
        await tokens.reload()
        return true
      }
      if (outcome.status === 'failed') return false
      // The confirmation was asked about a token that has since changed: close it and show the current one.
      toast.error(outcome.message)
      await tokens.reload()
      return true
    })

  const remove = (token: Token): Promise<boolean> =>
    withRowPending(token.id, async () => {
      const ok = await mutate(() => api.tokens.remove(token.id), 'Token deleted')
      if (ok) await tokens.reload()
      return ok
    })

  return (
    <>
      <PageHeader title='Tokens' purpose='Issue the keys your clients use and limit what each one may do.'>
        <Button type='button' variant={isEmpty ? 'outline' : 'default'} onClick={() => setEditing({ mode: 'create' })}>
          <Plus />
          Create token
        </Button>
      </PageHeader>
      {tokens.data === undefined ? <Pending error={tokens.error} onRetry={tokens.reload} /> : null}
      {isEmpty ? (
        <EmptyState title='No tokens yet'>
          <Button type='button' onClick={() => setEditing({ mode: 'create' })}>
            <Plus />
            Create token
          </Button>
        </EmptyState>
      ) : null}
      {tokens.data !== undefined && tokens.data.length > 0 ? (
        <TokensTable
          tokens={tokens.data}
          pendingIds={pendingIds}
          onEdit={(token) => setEditing({ mode: 'edit', token })}
          onRotate={(token) =>
            setConfirming({
              title: `Rotate ${token.name}?`,
              body: 'The current token stops working at once. Clients need the new one.',
              action: 'Rotate token',
              run: () => rotate(token)
            })
          }
          onDelete={(token) =>
            setConfirming({
              title: `Delete ${token.name}?`,
              body: 'Clients using this token are refused from now on. This cannot be undone.',
              action: 'Delete token',
              run: () => remove(token)
            })
          }
        />
      ) : null}

      <TokenFormDialog
        editing={editing}
        enabledModels={enabledModels}
        modelsLoading={models.loading}
        modelsError={models.error === undefined ? null : models.error}
        onRetryModels={() => void models.reload()}
        onStale={() => void tokens.reload()}
        onClose={() => setEditing(undefined)}
        onSaved={(fresh) => {
          setEditing(undefined)
          setIssued(fresh)
          void tokens.reload()
        }}
      />
      <SecretDialog issued={issued} onClose={() => setIssued(undefined)} />
      <ConfirmDialog pending={confirming} onClose={() => setConfirming(undefined)} />
    </>
  )
}
