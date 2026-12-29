import { type FormEvent, useId, useState } from 'react'
import { toast } from 'sonner'
import { type Account, api, type Vendor, VendorSchema } from '@/app/api-client'
import { FormField, mutate, VENDOR_LABELS } from '@/app/layout'
import { Input } from '@/components/ui/input'
import {
  ChoiceSelect,
  dialogTitle,
  EditorDialog,
  FormFooter,
  isCliVendor,
  isWholeNumber,
  KIND_LABELS,
  type Kind,
  Toggle,
  vendorsOf
} from './shared'

export type AccountEditing = { mode: 'create' } | { mode: 'edit'; account: Account }

const originOf = (baseUrl: string | null): string | null => {
  if (baseUrl === null) return null
  try {
    return new URL(baseUrl).origin
  } catch {
    return baseUrl
  }
}

const toAccountDraft = (editing: AccountEditing) => {
  const account = editing.mode === 'edit' ? editing.account : undefined
  const kind: Kind = account === undefined ? 'api_key' : account.kind
  const vendor: Vendor = account === undefined ? 'anthropic' : account.vendor
  return {
    name: account === undefined ? '' : account.name,
    kind,
    vendor,
    secret: '',
    baseUrl: account === undefined || account.baseUrl === null ? '' : account.baseUrl,
    priority: account === undefined ? '100' : String(account.priority),
    enabled: account === undefined ? true : account.enabled
  }
}

type AccountDraft = ReturnType<typeof toAccountDraft>

const accountProblem = (editing: AccountEditing, draft: AccountDraft): string | undefined => {
  const creating = editing.mode === 'create'
  if (draft.name.trim().length === 0) return 'Give the account a name.'
  if (!isWholeNumber(draft.priority)) return 'Priority is a whole number from 0 to 10000.'
  if (draft.kind === 'cli_harness') return undefined
  if (creating && draft.secret.trim().length === 0) return 'Enter the API key.'
  if (draft.vendor === 'openai_compat' && draft.baseUrl.trim().length === 0) return 'Enter the base URL.'
  if (editing.mode === 'edit' && editing.account.hasSecret && draft.secret.trim().length === 0) {
    const nextBaseUrl = draft.baseUrl.trim() === '' ? null : draft.baseUrl.trim()
    if (originOf(nextBaseUrl) !== originOf(editing.account.baseUrl)) {
      return 'Provide a new API key when changing the base URL host.'
    }
  }
  return undefined
}

const saveAccount = (editing: AccountEditing, draft: AccountDraft) => {
  const shared = { name: draft.name.trim(), priority: Number(draft.priority), enabled: draft.enabled }
  const baseUrl = draft.baseUrl.trim() === '' ? null : draft.baseUrl.trim()
  const secret = draft.secret.trim()
  if (editing.mode === 'edit') {
    if (draft.kind === 'cli_harness') return api.accounts.update(editing.account.id, shared)
    return api.accounts.update(editing.account.id, { ...shared, baseUrl, ...(secret === '' ? {} : { secret }) })
  }
  const { vendor } = draft
  if (isCliVendor(vendor)) {
    return api.accounts.create({ ...shared, kind: 'cli_harness', vendor })
  }
  return api.accounts.create({ ...shared, kind: 'api_key', vendor, apiKey: secret, baseUrl })
}

function AccountForm({ editing, onDone }: { editing: AccountEditing; onDone: (saved: boolean) => void }) {
  const id = useId()
  const [draft, setDraft] = useState(() => toAccountDraft(editing))
  const [saving, setSaving] = useState(false)
  const creating = editing.mode === 'create'
  const set = (change: Partial<AccountDraft>) => setDraft((previous) => ({ ...previous, ...change }))

  const setKind = (value: string) => {
    const kind: Kind = value === 'cli_harness' ? 'cli_harness' : 'api_key'
    set({ kind, vendor: vendorsOf(kind)[0] })
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const problem = accountProblem(editing, draft)
    if (problem !== undefined) {
      toast.error(problem)
      return
    }
    setSaving(true)
    const saved = await mutate(() => saveAccount(editing, draft), creating ? 'Account added' : 'Account saved')
    setSaving(false)
    if (saved) onDone(true)
  }

  return (
    <form onSubmit={submit} noValidate className='flex flex-col gap-4'>
      <FormField label='Name' htmlFor={`${id}-name`}>
        <Input
          id={`${id}-name`}
          value={draft.name}
          maxLength={100}
          autoComplete='off'
          onChange={(event) => set({ name: event.target.value })}
        />
      </FormField>
      {creating ? (
        <div className='grid grid-cols-2 gap-3'>
          <FormField label='Type' htmlFor={`${id}-kind`}>
            <ChoiceSelect
              id={`${id}-kind`}
              value={draft.kind}
              choices={[
                { value: 'api_key', label: KIND_LABELS.api_key },
                { value: 'cli_harness', label: KIND_LABELS.cli_harness }
              ]}
              onChange={setKind}
            />
          </FormField>
          <FormField label='Vendor' htmlFor={`${id}-vendor`}>
            <ChoiceSelect
              id={`${id}-vendor`}
              value={draft.vendor}
              choices={vendorsOf(draft.kind).map((vendor) => ({ value: vendor, label: VENDOR_LABELS[vendor] }))}
              onChange={(value) => {
                const vendor = VendorSchema.safeParse(value)
                if (vendor.success) set({ vendor: vendor.data })
              }}
            />
          </FormField>
        </div>
      ) : (
        <p className='text-sm text-muted-foreground'>
          {VENDOR_LABELS[draft.vendor]} · {KIND_LABELS[draft.kind]}
          {editing.account.configDir === null ? '' : ` · ${editing.account.configDir}`}
        </p>
      )}
      {draft.kind === 'api_key' ? (
        <>
          <FormField label={creating ? 'API key' : 'Replace API key'} htmlFor={`${id}-secret`}>
            <Input
              id={`${id}-secret`}
              type='password'
              autoComplete='new-password'
              placeholder={creating ? undefined : 'Leave empty to keep the current key'}
              value={draft.secret}
              onChange={(event) => set({ secret: event.target.value })}
            />
          </FormField>
          <FormField
            label={draft.vendor === 'openai_compat' ? 'Base URL' : 'Base URL (optional)'}
            htmlFor={`${id}-url`}
          >
            <Input
              id={`${id}-url`}
              type='url'
              placeholder='https://'
              value={draft.baseUrl}
              onChange={(event) => set({ baseUrl: event.target.value })}
            />
          </FormField>
        </>
      ) : null}
      <FormField label='Priority (lower is tried first)' htmlFor={`${id}-priority`}>
        <Input
          id={`${id}-priority`}
          type='number'
          min={0}
          max={10000}
          value={draft.priority}
          onChange={(event) => set({ priority: event.target.value })}
        />
      </FormField>
      <Toggle label='Enabled' checked={draft.enabled} onChange={(enabled) => set({ enabled })} />
      <FormFooter submit={creating ? 'Add account' : 'Save changes'} saving={saving} onCancel={() => onDone(false)} />
    </form>
  )
}

export function AccountFormDialog({
  editing,
  onDone
}: {
  editing: AccountEditing | undefined
  onDone: (saved: boolean) => void
}) {
  return (
    <EditorDialog title={dialogTitle(editing, 'account')} onClose={() => onDone(false)}>
      {editing === undefined ? null : <AccountForm editing={editing} onDone={onDone} />}
    </EditorDialog>
  )
}
