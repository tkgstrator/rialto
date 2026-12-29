import { cn } from 'cn'
import { Activity, LogIn } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { type Account, api, type HarnessVersions, messageOf, type ProbeResult } from '@/app/api-client'
import {
  AccountStatus,
  type Confirmation,
  cellClass,
  DataTable,
  mutate,
  numericClass,
  VENDOR_LABELS
} from '@/app/layout'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { CLI_VENDORS, KIND_LABELS, RowActions } from './shared'

const AUTH_LABELS = { unknown: 'Not checked', live: 'Live', invalid: 'Refused' } as const

const ACCOUNT_COLUMNS = [
  { label: 'Name' },
  { label: 'Vendor' },
  { label: 'Priority', numeric: true },
  { label: 'Sign-in' },
  { label: 'Status' },
  { label: 'Enabled' },
  { label: 'Actions' }
]

const describeProbe = (result: ProbeResult): { ok: boolean; text: string } => {
  const { auth } = result.probe
  if (auth.state === 'live') return { ok: true, text: 'Probe succeeded: credential is live.' }
  if (auth.state === 'present') return { ok: true, text: 'Probe succeeded: CLI credentials found.' }
  if (auth.state === 'invalid') return { ok: false, text: `Sign-in invalid: ${auth.reason}` }
  return { ok: false, text: `Probe inconclusive: ${auth.reason}` }
}

export function HarnessVersionBar({ harnesses }: { harnesses: HarnessVersions | undefined }) {
  if (harnesses === undefined) return null
  return (
    <section className='flex flex-wrap items-center gap-2 text-xs' aria-label='Installed CLI harnesses'>
      <span className='text-muted-foreground'>CLI harnesses:</span>
      {CLI_VENDORS.map((vendor) => {
        const version = harnesses[vendor]
        return (
          <Badge key={vendor} variant={version === null ? 'outline' : 'secondary'}>
            {VENDOR_LABELS[vendor]}: {version === null ? 'Not installed' : version}
          </Badge>
        )
      })}
    </section>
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

export function AccountsTable({ accounts, harnesses, reload, onEdit, onSignIn, onConfirm }: AccountsTableProps) {
  const [probingId, setProbingId] = useState<string | null>(null)

  const change = async (work: () => Promise<unknown>, done: string) => {
    await mutate(work, done)
    await reload()
  }

  const probe = async (account: Account) => {
    setProbingId(account.id)
    try {
      const result = await api.accounts.probe(account.id)
      const summary = describeProbe(result)
      if (summary.ok) toast.success(summary.text)
      else toast.error(summary.text)
      await reload()
    } catch (error) {
      toast.error(messageOf(error))
    } finally {
      setProbingId(null)
    }
  }

  return (
    <div className='flex flex-col gap-3'>
      <HarnessVersionBar harnesses={harnesses} />
      <DataTable label='Accounts' columns={ACCOUNT_COLUMNS}>
        {accounts.map((account) => {
          const probing = probingId === account.id
          return (
            <tr key={account.id}>
              <td className={cellClass}>
                <div>{account.name}</div>
                <div className='max-w-48 truncate font-mono text-xs text-muted-foreground'>
                  {account.kind === 'cli_harness' ? account.configDir : account.baseUrl}
                </div>
              </td>
              <td className={cellClass}>
                <Badge variant='secondary'>{VENDOR_LABELS[account.vendor]}</Badge>
                <div className='mt-0.5 text-xs text-muted-foreground'>{KIND_LABELS[account.kind]}</div>
              </td>
              <td className={numericClass}>{account.priority}</td>
              <td className={cellClass}>
                <Badge
                  variant={account.authStatus === 'invalid' ? 'destructive' : 'outline'}
                  title={account.authError === null ? undefined : account.authError}
                >
                  {AUTH_LABELS[account.authStatus]}
                </Badge>
              </td>
              <td className={cellClass}>
                <div className='flex flex-col items-start gap-1.5'>
                  <AccountStatus account={account} />
                  {account.cooldownUntil === null ? null : (
                    <Button
                      type='button'
                      variant='outline'
                      size='sm'
                      onClick={() => change(() => api.accounts.clearCooldown(account.id), 'Cooldown cleared')}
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
                  onCheckedChange={(enabled) =>
                    change(
                      () => api.accounts.update(account.id, { enabled }),
                      enabled ? 'Account enabled' : 'Account disabled'
                    )
                  }
                />
              </td>
              <td className={cellClass}>
                <RowActions
                  name={account.name}
                  onEdit={() => onEdit(account)}
                  onDelete={() =>
                    onConfirm({
                      title: `Delete ${account.name}?`,
                      body: 'Its stored credential is erased and model targets pinned to it stop matching. This cannot be undone.',
                      action: 'Delete account',
                      run: () => change(() => api.accounts.remove(account.id), 'Account deleted')
                    })
                  }
                >
                  {account.kind === 'cli_harness' ? (
                    <>
                      <Button
                        type='button'
                        variant='outline'
                        size='sm'
                        aria-label={`Sign in ${account.name}`}
                        onClick={() => onSignIn(account)}
                      >
                        <LogIn />
                        Sign in
                      </Button>
                      <Button
                        type='button'
                        variant='outline'
                        size='sm'
                        aria-label={`Probe ${account.name}`}
                        disabled={probing}
                        onClick={() => probe(account)}
                      >
                        <Activity className={cn(probing && 'animate-pulse')} />
                        {probing ? 'Probing…' : 'Probe'}
                      </Button>
                    </>
                  ) : null}
                </RowActions>
              </td>
            </tr>
          )
        })}
      </DataTable>
    </div>
  )
}
