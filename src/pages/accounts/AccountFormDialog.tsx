import { type FormEvent, useId, useRef, useState } from 'react'
import { toast } from 'sonner'
import { type Account, api, messageOf, type Vendor, VendorSchema } from '@/app/api-client'
import { FormField, VENDOR_LABELS } from '@/app/layout'
import { Input } from '@/components/ui/input'
import { isCliVendor } from '@/core/vendors'
import { attemptSave, ConflictAlert } from '../save-conflict'
import {
  ChoiceSelect,
  dialogTitle,
  EditorDialog,
  FormFooter,
  isWholeNumber,
  KIND_LABELS,
  type Kind,
  Toggle,
  useRefreshAfterConflict,
  vendorsOf
} from './shared'

export type AccountEditing = { mode: 'create' } | { mode: 'edit'; account: Account }

type InvalidField = 'name' | 'secret' | 'baseUrl' | 'priority'

interface AccountValidation {
  field: InvalidField
  message: string
}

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

const accountProblem = (editing: AccountEditing, draft: AccountDraft): AccountValidation | undefined => {
  const creating = editing.mode === 'create'
  if (draft.name.trim().length === 0) return { field: 'name', message: 'Give the account a name.' }
  if (!isWholeNumber(draft.priority)) {
    return { field: 'priority', message: 'Priority is a whole number from 0 to 10000.' }
  }
  if (draft.kind === 'cli_harness') return undefined
  if (creating && draft.secret.trim().length === 0) return { field: 'secret', message: 'Enter the API key.' }
  if (draft.vendor === 'openai_compat' && draft.baseUrl.trim().length === 0) {
    return { field: 'baseUrl', message: 'Enter the base URL.' }
  }
  if (editing.mode === 'edit' && editing.account.hasSecret && draft.secret.trim().length === 0) {
    const nextBaseUrl = draft.baseUrl.trim() === '' ? null : draft.baseUrl.trim()
    if (originOf(nextBaseUrl) !== originOf(editing.account.baseUrl)) {
      return { field: 'secret', message: 'Provide a new API key when changing the base URL host.' }
    }
  }
  return undefined
}

export const saveAccount = (editing: AccountEditing, draft: AccountDraft) => {
  const shared = { name: draft.name.trim(), priority: Number(draft.priority), enabled: draft.enabled }
  const baseUrl = draft.baseUrl.trim() === '' ? null : draft.baseUrl.trim()
  const secret = draft.secret.trim()
  if (editing.mode === 'edit') {
    const expectedVersion = editing.account.version
    if (draft.kind === 'cli_harness') return api.accounts.update(editing.account.id, { ...shared, expectedVersion })
    return api.accounts.update(editing.account.id, {
      ...shared,
      baseUrl,
      ...(secret === '' ? {} : { secret }),
      expectedVersion
    })
  }
  const { vendor } = draft
  if (isCliVendor(vendor)) {
    return api.accounts.create({ ...shared, kind: 'cli_harness', vendor })
  }
  return api.accounts.create({ ...shared, kind: 'api_key', vendor, apiKey: secret, baseUrl })
}

/** The saved account as it is now, or nothing once it has been deleted. */
export const latestAccount = async (id: string): Promise<AccountEditing | undefined> => {
  const account = (await api.accounts.list()).find((candidate) => candidate.id === id)
  return account === undefined ? undefined : { mode: 'edit', account }
}

function AccountForm({
  editing: opened,
  onStale,
  onDone
}: {
  editing: AccountEditing
  /** The account changed under the dialog, so the list behind it is out of date. */
  onStale: () => void
  onDone: (saved: boolean) => void
}) {
  const id = useId()
  const nameRef = useRef<HTMLInputElement>(null)
  const secretRef = useRef<HTMLInputElement>(null)
  const baseUrlRef = useRef<HTMLInputElement>(null)
  const priorityRef = useRef<HTMLInputElement>(null)
  // The saved account the draft started from; reloading after a conflict replaces it.
  const [editing, setEditing] = useState(opened)
  const [conflict, setConflict] = useState<string | undefined>(undefined)
  const [reloading, setReloading] = useState(false)
  const [draft, setDraft] = useState(() => toAccountDraft(editing))
  const [invalidField, setInvalidField] = useState<InvalidField | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const creating = editing.mode === 'create'
  const set = (change: Partial<AccountDraft>) => {
    setDraft((previous) => ({ ...previous, ...change }))
    setInvalidField(undefined)
  }

  const setKind = (value: string) => {
    const kind: Kind = value === 'cli_harness' ? 'cli_harness' : 'api_key'
    set({ kind, vendor: vendorsOf(kind)[0] })
  }

  const focusField = (field: InvalidField) => {
    const targets: Record<InvalidField, HTMLInputElement | null> = {
      name: nameRef.current,
      secret: secretRef.current,
      baseUrl: baseUrlRef.current,
      priority: priorityRef.current
    }
    targets[field]?.focus()
  }

  const reloadLatest = async () => {
    if (editing.mode === 'create') return
    setReloading(true)
    try {
      const next = await latestAccount(editing.account.id)
      if (next === undefined) {
        toast.error('This account no longer exists.')
        onDone(true)
        return
      }
      setEditing(next)
      setDraft(toAccountDraft(next))
      setInvalidField(undefined)
      setConflict(undefined)
    } catch (error) {
      toast.error(messageOf(error))
    } finally {
      setReloading(false)
    }
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const problem = accountProblem(editing, draft)
    if (problem !== undefined) {
      setInvalidField(problem.field)
      toast.error(problem.message)
      focusField(problem.field)
      return
    }
    setSaving(true)
    setConflict(undefined)
    const outcome = await attemptSave(
      () => saveAccount(editing, draft),
      creating ? 'Account added' : 'Account saved',
      !creating
    )
    setSaving(false)
    if (outcome.status === 'saved') onDone(true)
    if (outcome.status === 'conflict') {
      setConflict(outcome.message)
      onStale()
    }
  }

  return (
    <form onSubmit={submit} noValidate className='flex flex-col gap-4'>
      <FormField label='Name' htmlFor={`${id}-name`}>
        <Input
          ref={nameRef}
          id={`${id}-name`}
          aria-invalid={invalidField === 'name'}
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
              ref={secretRef}
              id={`${id}-secret`}
              type='password'
              autoComplete='new-password'
              aria-invalid={invalidField === 'secret'}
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
              ref={baseUrlRef}
              id={`${id}-url`}
              type='url'
              placeholder='https://'
              aria-invalid={invalidField === 'baseUrl'}
              value={draft.baseUrl}
              onChange={(event) => set({ baseUrl: event.target.value })}
            />
          </FormField>
        </>
      ) : null}
      <FormField label='Priority (lower is tried first)' htmlFor={`${id}-priority`}>
        <Input
          ref={priorityRef}
          id={`${id}-priority`}
          type='number'
          min={0}
          max={10000}
          aria-invalid={invalidField === 'priority'}
          value={draft.priority}
          onChange={(event) => set({ priority: event.target.value })}
        />
      </FormField>
      <Toggle label='Enabled' checked={draft.enabled} onChange={(enabled) => set({ enabled })} />
      {conflict === undefined ? null : (
        <ConflictAlert message={conflict} reloading={reloading} onReload={() => void reloadLatest()} />
      )}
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
  const { done, markStale } = useRefreshAfterConflict(onDone)
  return (
    <EditorDialog title={dialogTitle(editing, 'account')} onClose={() => done(false)}>
      {editing === undefined ? null : <AccountForm editing={editing} onStale={markStale} onDone={done} />}
    </EditorDialog>
  )
}
