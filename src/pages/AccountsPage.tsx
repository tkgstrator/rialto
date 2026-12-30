import { Plus } from 'lucide-react'
import { useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { type Account, api, type HarnessVersions, type ModelRoute, useResource } from '@/app/api-client'
import { type Confirmation, ConfirmDialog, EmptyState, PageHeader, Pending, useReloadErrorToast } from '@/app/layout'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { type AccountEditing, AccountFormDialog } from './accounts/AccountFormDialog'
import { AccountsTable, HarnessVersionBar } from './accounts/AccountsTable'
import { CliLoginDialog } from './accounts/CliLoginDialog'
import { type ModelEditing, ModelRouteDialog } from './accounts/ModelRouteDialog'
import { ModelsTable } from './accounts/ModelsTable'

interface AccountsPanelProps {
  accounts: ReturnType<typeof useResource<Account[]>>
  harnesses: HarnessVersions | undefined
  onAdd: () => void
  onEdit: (account: Account) => void
  onSignIn: (account: Account) => void
  onConfirm: (confirmation: Confirmation) => void
}

function AccountsPanel({ accounts, harnesses, onAdd, onEdit, onSignIn, onConfirm }: AccountsPanelProps) {
  if (accounts.data === undefined) return <Pending error={accounts.error} onRetry={accounts.reload} />
  if (accounts.data.length === 0) {
    return (
      <div className='flex flex-col gap-3'>
        <HarnessVersionBar harnesses={harnesses} />
        <EmptyState title='No accounts yet'>
          <Button type='button' onClick={onAdd}>
            <Plus />
            Add account
          </Button>
        </EmptyState>
      </div>
    )
  }
  return (
    <AccountsTable
      accounts={accounts.data}
      harnesses={harnesses}
      reload={accounts.reload}
      onEdit={onEdit}
      onSignIn={onSignIn}
      onConfirm={onConfirm}
    />
  )
}

interface ModelsPanelProps {
  models: ReturnType<typeof useResource<ModelRoute[]>>
  accounts: ReturnType<typeof useResource<Account[]>>
  onAdd: () => void
  onEdit: (model: ModelRoute) => void
  onConfirm: (confirmation: Confirmation) => void
}

function ModelsPanel({ models, accounts, onAdd, onEdit, onConfirm }: ModelsPanelProps) {
  if (models.data === undefined) return <Pending error={models.error} onRetry={models.reload} />
  if (models.data.length === 0) {
    return (
      <EmptyState title='No model routes yet'>
        <Button type='button' onClick={onAdd}>
          <Plus />
          Add model route
        </Button>
      </EmptyState>
    )
  }
  return (
    <ModelsTable
      models={models.data}
      accounts={accounts.data === undefined ? [] : accounts.data}
      reload={models.reload}
      onEdit={onEdit}
      onConfirm={onConfirm}
    />
  )
}

export function AccountsPage() {
  const accounts = useResource(api.accounts.list, 'accounts')
  const harnesses = useResource(api.accounts.harnesses, 'accounts/harnesses')
  const models = useResource(api.models.list, 'models')
  const [params, setParams] = useSearchParams()
  const tab = params.get('tab') === 'models' ? 'models' : 'accounts'
  const [accountEditing, setAccountEditing] = useState<AccountEditing>()
  const [modelEditing, setModelEditing] = useState<ModelEditing>()
  const [signingIn, setSigningIn] = useState<Account>()
  const [confirming, setConfirming] = useState<Confirmation>()

  useReloadErrorToast(accounts.data !== undefined, accounts.error, accounts.errorSeq, accounts.reload)
  useReloadErrorToast(models.data !== undefined, models.error, models.errorSeq, models.reload)

  const activeEmpty =
    tab === 'models'
      ? models.data !== undefined && models.data.length === 0
      : accounts.data !== undefined && accounts.data.length === 0

  const add = () => (tab === 'models' ? setModelEditing({ mode: 'create' }) : setAccountEditing({ mode: 'create' }))

  return (
    <>
      <PageHeader
        title='Accounts & models'
        purpose='Add the upstream credentials Rialto may use and choose which of them serves each model.'
      >
        <Button type='button' variant={activeEmpty ? 'outline' : 'default'} onClick={add}>
          <Plus />
          {tab === 'models' ? 'Add model route' : 'Add account'}
        </Button>
      </PageHeader>
      <Tabs value={tab} onValueChange={(value) => setParams({ tab: value }, { replace: true })} className='gap-4'>
        <TabsList>
          <TabsTrigger value='accounts'>Accounts</TabsTrigger>
          <TabsTrigger value='models'>Models</TabsTrigger>
        </TabsList>
        <TabsContent value='accounts'>
          <AccountsPanel
            accounts={accounts}
            harnesses={harnesses.data}
            onAdd={() => setAccountEditing({ mode: 'create' })}
            onConfirm={setConfirming}
            onEdit={(account) => setAccountEditing({ mode: 'edit', account })}
            onSignIn={setSigningIn}
          />
        </TabsContent>
        <TabsContent value='models'>
          <ModelsPanel
            models={models}
            accounts={accounts}
            onAdd={() => setModelEditing({ mode: 'create' })}
            onConfirm={setConfirming}
            onEdit={(model) => setModelEditing({ mode: 'edit', model })}
          />
        </TabsContent>
      </Tabs>

      <AccountFormDialog
        editing={accountEditing}
        onDone={(saved) => {
          setAccountEditing(undefined)
          if (saved) void accounts.reload()
        }}
      />
      <ModelRouteDialog
        editing={modelEditing}
        accounts={accounts.data === undefined ? [] : accounts.data}
        onDone={(saved) => {
          setModelEditing(undefined)
          if (saved) void models.reload()
        }}
      />
      <CliLoginDialog
        account={signingIn}
        onDone={(saved) => {
          setSigningIn(undefined)
          if (saved) void accounts.reload()
        }}
      />
      <ConfirmDialog pending={confirming} onClose={() => setConfirming(undefined)} />
    </>
  )
}
