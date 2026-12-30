import { cn } from 'cn'
import { Activity, LogIn, PlugZap } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { type Account, api, type HarnessVersions, messageOf, type ProbeResult } from '@/app/api-client'
import {
  AccountStatus,
  type Confirmation,
  cellClass,
  DataTable,
  fluidCellClass,
  mutate,
  numericClass,
  VENDOR_LABELS
} from '@/app/layout'
import { addPendingId, recordAccountProbeState, removePendingId } from '@/app/ui-helpers'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { CLI_VENDORS } from '@/core/vendors'
import { writeSwitch } from '../save-conflict'
import { KIND_LABELS, RowActions } from './shared'

const ACCOUNT_COLUMNS = [
  { label: 'Name' },
  { label: 'Vendor' },
  { label: 'Priority', numeric: true },
  { label: 'Status' },
  { label: 'Enabled' },
  { label: 'Actions' }
]

const EMPTY_SET: ReadonlySet<string> = new Set()

const describeKeyTest = ({ account, probe: { auth } }: ProbeResult): { ok: boolean; text: string } => {
  if (auth.state === 'invalid') return { ok: false, text: `${account.name}: API key refused: ${auth.reason}` }
  if (auth.state === 'unknown') return { ok: false, text: `${account.name}: test inconclusive: ${auth.reason}` }
  return { ok: true, text: `${account.name}: API key accepted.` }
}

const describeProbe = (result: ProbeResult): { ok: boolean; text: string } => {
  if (result.account.kind === 'api_key') return describeKeyTest(result)
  const { auth } = result.probe
  if (auth.state === 'live') return { ok: true, text: 'Probe succeeded: credential is live.' }
  if (auth.state === 'present') return { ok: true, text: 'Probe succeeded: CLI credentials found.' }
  if (auth.state === 'invalid') return { ok: false, text: `Sign-in invalid: ${auth.reason}` }
  return { ok: false, text: `Probe inconclusive: ${auth.reason}` }
}

const harnessVersionLabel = (version: string | null | undefined): string => {
  if (version === undefined) return '—'
  if (version === null) return 'Not installed'
  return version === 'disabled' ? 'Disabled' : version
}

// Rendered before the versions arrive too, so that their arrival does not push the table down.
export function HarnessVersionBar({ harnesses }: { harnesses: HarnessVersions | undefined }) {
  return (
    <section className='flex min-h-[28px] flex-wrap items-center gap-2 text-xs' aria-label='Installed CLI harnesses'>
      <span className='text-muted-foreground'>CLI harnesses:</span>
      {CLI_VENDORS.map((vendor) => {
        const version = harnesses === undefined ? undefined : harnesses[vendor]
        return (
          <Badge key={vendor} variant={typeof version === 'string' && version !== 'disabled' ? 'secondary' : 'outline'}>
            {VENDOR_LABELS[vendor]}: {harnessVersionLabel(version)}
          </Badge>
        )
      })}
    </section>
  )
}

interface AccountRowActionsProps {
  account: Account
  probing: boolean
  wrap?: boolean
  onSignIn: () => void
  onProbe: () => void
  onEdit: () => void
  onDelete: () => void
}

function AccountRowActions({ account, probing, wrap, onSignIn, onProbe, onEdit, onDelete }: AccountRowActionsProps) {
  return (
    <RowActions name={account.name} wrap={wrap} onEdit={onEdit} onDelete={onDelete}>
      {account.kind === 'cli_harness' ? (
        <>
          <Button
            type='button'
            variant='outline'
            size='sm'
            className='shrink-0'
            aria-label={`Sign in ${account.name}`}
            onClick={onSignIn}
          >
            <LogIn />
            Sign in
          </Button>
          <Button
            type='button'
            variant='outline'
            size='sm'
            className='shrink-0'
            aria-label={`Probe ${account.name}`}
            disabled={probing}
            onClick={onProbe}
          >
            <Activity className={cn(probing && 'animate-pulse')} />
            {probing ? 'Probing…' : 'Probe'}
          </Button>
        </>
      ) : (
        <Button
          type='button'
          variant='outline'
          size='sm'
          className='shrink-0'
          aria-label={`Test ${account.name}`}
          disabled={probing}
          onClick={onProbe}
        >
          <PlugZap className={cn(probing && 'animate-pulse')} />
          {probing ? 'Testing…' : 'Test'}
        </Button>
      )}
    </RowActions>
  )
}

interface AccountsTableProps {
  accounts: Account[]
  harnesses: HarnessVersions | undefined
  reload: () => Promise<void>
  onEdit: (account: Account) => void
  onSignIn: (account: Account) => void
  onConfirm: (confirmation: Confirmation) => void
}

export const toggleAccount = (account: Account, enabled: boolean, reload: () => Promise<void>) =>
  writeSwitch(
    () => api.accounts.update(account.id, { enabled, expectedVersion: account.version }),
    enabled ? 'Account enabled' : 'Account disabled',
    reload
  )

export function AccountsTable({ accounts, harnesses, reload, onEdit, onSignIn, onConfirm }: AccountsTableProps) {
  const [probingIds, setProbingIds] = useState<ReadonlySet<string>>(EMPTY_SET)
  const [togglingIds, setTogglingIds] = useState<ReadonlySet<string>>(EMPTY_SET)
  const [clearingIds, setClearingIds] = useState<ReadonlySet<string>>(EMPTY_SET)

  const change = async (work: () => Promise<unknown>, done: string): Promise<boolean> => {
    const ok = await mutate(work, done)
    if (ok) await reload()
    return ok
  }

  const toggleEnabled = async (account: Account, enabled: boolean) => {
    setTogglingIds((current) => addPendingId(current, account.id))
    try {
      await toggleAccount(account, enabled, reload)
    } finally {
      setTogglingIds((current) => removePendingId(current, account.id))
    }
  }

  const clearCooldown = async (account: Account) => {
    setClearingIds((current) => addPendingId(current, account.id))
    try {
      await change(() => api.accounts.clearCooldown(account.id), 'Cooldown cleared')
    } finally {
      setClearingIds((current) => removePendingId(current, account.id))
    }
  }

  const probe = async (account: Account) => {
    setProbingIds((current) => addPendingId(current, account.id))
    try {
      const result = await api.accounts.probe(account.id)
      recordAccountProbeState(result.account.id, result.probe.auth.state, result.account.authCheckedAt)
      const summary = describeProbe(result)
      if (summary.ok) toast.success(summary.text)
      else toast.error(summary.text)
      await reload()
    } catch (error) {
      toast.error(messageOf(error))
    } finally {
      setProbingIds((current) => removePendingId(current, account.id))
    }
  }

  const confirmDelete = (account: Account) =>
    onConfirm({
      title: `Delete ${account.name}?`,
      body: 'Its stored credential is erased and model targets pinned to it stop matching. This cannot be undone.',
      action: 'Delete account',
      run: () => change(() => api.accounts.remove(account.id), 'Account deleted')
    })

  return (
    <div className='flex flex-col gap-3'>
      <HarnessVersionBar harnesses={harnesses} />
      <div className='hidden xl:block'>
        <DataTable label='Accounts' columns={ACCOUNT_COLUMNS} compact>
          {accounts.map((account) => {
            const probing = probingIds.has(account.id)
            const toggling = togglingIds.has(account.id)
            const clearing = clearingIds.has(account.id)
            const location = account.kind === 'cli_harness' ? account.configDir : account.baseUrl
            return (
              <tr key={account.id}>
                <td className={cn(cellClass, fluidCellClass)}>
                  <div className='max-w-[210px] truncate min-[1440px]:max-w-none' title={account.name}>
                    {account.name}
                  </div>
                  <div
                    className='max-w-[210px] truncate font-mono text-xs text-muted-foreground min-[1440px]:max-w-none'
                    title={location === null ? undefined : location}
                  >
                    {location}
                  </div>
                </td>
                <td className={cellClass}>
                  <Badge variant='secondary'>{VENDOR_LABELS[account.vendor]}</Badge>
                  <div className='mt-0.5 text-xs text-muted-foreground'>{KIND_LABELS[account.kind]}</div>
                </td>
                <td className={numericClass}>{account.priority}</td>
                <td className={cellClass}>
                  <div className='flex flex-col items-start gap-1.5'>
                    <AccountStatus account={account} />
                    {account.cooldownUntil === null ? null : (
                      <Button
                        type='button'
                        variant='outline'
                        size='sm'
                        disabled={clearing}
                        onClick={() => void clearCooldown(account)}
                      >
                        Clear cooldown
                      </Button>
                    )}
                  </div>
                </td>
                <td className={cellClass}>
                  <Switch
                    aria-label={`${account.name} enabled`}
                    checked={account.enabled}
                    disabled={toggling}
                    onCheckedChange={(enabled) => void toggleEnabled(account, enabled)}
                  />
                </td>
                <td className={cellClass}>
                  <AccountRowActions
                    account={account}
                    probing={probing}
                    onSignIn={() => onSignIn(account)}
                    onProbe={() => void probe(account)}
                    onEdit={() => onEdit(account)}
                    onDelete={() => confirmDelete(account)}
                  />
                </td>
              </tr>
            )
          })}
        </DataTable>
      </div>
      <section aria-label='Accounts' className='xl:hidden'>
        <ul className='divide-y rounded-lg border bg-card'>
          {accounts.map((account) => {
            const probing = probingIds.has(account.id)
            const toggling = togglingIds.has(account.id)
            const clearing = clearingIds.has(account.id)
            return (
              <li key={account.id} className='flex flex-col gap-3 p-4'>
                <div className='flex items-start justify-between gap-3'>
                  <div className='min-w-0'>
                    <div className='truncate font-medium'>{account.name}</div>
                    <div className='truncate font-mono text-xs text-muted-foreground'>
                      {account.kind === 'cli_harness' ? account.configDir : account.baseUrl}
                    </div>
                  </div>
                  <div className='flex shrink-0 items-center gap-2'>
                    <span className='text-xs text-muted-foreground'>Enabled</span>
                    <Switch
                      aria-label={`${account.name} enabled`}
                      checked={account.enabled}
                      disabled={toggling}
                      onCheckedChange={(enabled) => void toggleEnabled(account, enabled)}
                    />
                  </div>
                </div>
                <div className='flex flex-wrap items-center gap-2'>
                  <Badge variant='secondary'>{VENDOR_LABELS[account.vendor]}</Badge>
                  <span className='text-xs text-muted-foreground'>{KIND_LABELS[account.kind]}</span>
                  <span className='text-xs text-muted-foreground tabular-nums'>Priority {account.priority}</span>
                </div>
                <div className='flex flex-wrap items-center gap-2'>
                  <AccountStatus account={account} />
                  {account.cooldownUntil === null ? null : (
                    <Button
                      type='button'
                      variant='outline'
                      size='sm'
                      disabled={clearing}
                      onClick={() => void clearCooldown(account)}
                    >
                      Clear cooldown
                    </Button>
                  )}
                </div>
                <AccountRowActions
                  account={account}
                  probing={probing}
                  wrap
                  onSignIn={() => onSignIn(account)}
                  onProbe={() => void probe(account)}
                  onEdit={() => onEdit(account)}
                  onDelete={() => confirmDelete(account)}
                />
              </li>
            )
          })}
        </ul>
      </section>
    </div>
  )
}
