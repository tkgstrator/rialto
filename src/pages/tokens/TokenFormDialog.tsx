import { type FormEvent, type Ref, useId, useRef, useState } from 'react'
import { toast } from 'sonner'
import { api, messageOf, type Token } from '@/app/api-client'
import { FormField } from '@/app/layout'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { MultiCombobox } from '@/components/ui/multi-combobox'
import { Switch } from '@/components/ui/switch'
import dayjs from '@/lib/dayjs'
import { attemptSave, ConflictAlert, InlineAlert } from '../save-conflict'

export type TokenEditing = { mode: 'create' } | { mode: 'edit'; token: Token }

export interface IssuedToken {
  name: string
  secret: string
}

type InvalidField = 'name' | 'models' | 'rpm' | 'tpm' | 'expiry'

interface ValidationProblem {
  field: InvalidField
  message: string
}

const toDay = (iso: string | null): string => (iso === null ? '' : dayjs(iso).format('YYYY-MM-DD'))

const toDraft = (editing: TokenEditing) => {
  if (editing.mode === 'create') {
    const noModels: string[] = []
    return { name: '', allModels: true, models: noModels, rpm: '', tpm: '', expiry: '' }
  }
  const { token } = editing
  return {
    name: token.name,
    allModels: !token.restrictModels,
    models: token.allowedModels,
    rpm: token.rpmLimit === null ? '' : String(token.rpmLimit),
    tpm: token.tpmLimit === null ? '' : String(token.tpmLimit),
    expiry: toDay(token.expiresAt)
  }
}

export type Draft = ReturnType<typeof toDraft>

const isPositiveIntString = (value: string): boolean => Number.isInteger(Number(value)) && Number(value) > 0

/** What keeps the draft from being saved, if anything does. */
const problemWith = (draft: Draft, expiryChanged: boolean): ValidationProblem | undefined => {
  if (draft.name.trim().length === 0) return { field: 'name', message: 'Give the token a name.' }
  if (!draft.allModels && draft.models.length === 0) {
    return { field: 'models', message: 'Choose at least one model, or allow all of them.' }
  }
  if (draft.rpm !== '' && !isPositiveIntString(draft.rpm)) {
    return { field: 'rpm', message: 'Limits are whole numbers above zero. Leave one empty for no limit.' }
  }
  if (draft.tpm !== '' && !isPositiveIntString(draft.tpm)) {
    return { field: 'tpm', message: 'Limits are whole numbers above zero. Leave one empty for no limit.' }
  }
  if (expiryChanged && draft.expiry !== '' && draft.expiry < dayjs().format('YYYY-MM-DD')) {
    return { field: 'expiry', message: 'The expiry date has already passed.' }
  }
  return undefined
}

const toSettings = (draft: Draft) => ({
  name: draft.name.trim(),
  restrictModels: !draft.allModels,
  allowedModels: draft.allModels ? [] : draft.models,
  rpmLimit: draft.rpm === '' ? null : Number(draft.rpm),
  tpmLimit: draft.tpm === '' ? null : Number(draft.tpm)
})

const toExpiry = (day: string): string | null => (day === '' ? null : dayjs(day).endOf('day').toISOString())

const modelOptions = (enabled: string[], selected: string[]) => [
  ...enabled.map((name) => ({ label: name, value: name })),
  ...selected.filter((name) => !enabled.includes(name)).map((name) => ({ label: `${name} (not enabled)`, value: name }))
]

/** Whether the list the allowlist is chosen from has arrived. A failed lookup is not an empty one. */
export interface ModelLookup {
  enabledModels: string[]
  modelsLoading: boolean
  modelsError: string | null
  onRetryModels: () => void
}

/** Writes an edit on the version it was based on. */
export const updateToken = (token: Token, draft: Draft) => {
  // An untouched date is left out, so that its time of day survives.
  const expiry = draft.expiry === toDay(token.expiresAt) ? {} : { expiresAt: toExpiry(draft.expiry) }
  const version = token.version === undefined ? {} : { expectedVersion: token.version }
  return api.tokens.update(token.id, { ...toSettings(draft), ...expiry, ...version })
}

interface AllowlistProps extends ModelLookup {
  id: string
  triggerRef: Ref<HTMLButtonElement>
  invalid: boolean
  selected: string[]
  onChange: (models: string[]) => void
}

function Allowlist({ id, triggerRef, invalid, selected, onChange, ...lookup }: AllowlistProps) {
  if (lookup.modelsError !== null) {
    return (
      <InlineAlert
        title='Could not load models'
        detail={lookup.modelsError}
        action='Retry'
        onAction={lookup.onRetryModels}
      />
    )
  }
  if (lookup.modelsLoading) {
    return (
      <p role='status' className='text-sm text-muted-foreground'>
        Loading models…
      </p>
    )
  }
  return (
    // Keeps the dialog's scroll lock from swallowing the list's scrolling.
    <div onWheel={(event) => event.stopPropagation()} onTouchMove={(event) => event.stopPropagation()}>
      <MultiCombobox
        id={id}
        triggerRef={triggerRef}
        ariaLabel='Choose allowed models'
        ariaInvalid={invalid}
        options={modelOptions(lookup.enabledModels, selected)}
        value={selected}
        onChange={onChange}
        placeholder='Choose models'
        searchPlaceholder='Search models'
        emptyPlaceholder='No enabled models'
      />
    </div>
  )
}

interface TokenFormProps extends ModelLookup {
  editing: TokenEditing
  /** The token changed under the dialog, so the list behind it is out of date. */
  onStale: () => void
  onSaved: (issued: IssuedToken | undefined) => void
  onCancel: () => void
}

export function TokenForm({ editing, onStale, onSaved, onCancel, ...lookup }: TokenFormProps) {
  const id = useId()
  const formId = `${id}-form`
  const nameRef = useRef<HTMLInputElement>(null)
  const modelsRef = useRef<HTMLButtonElement>(null)
  const rpmRef = useRef<HTMLInputElement>(null)
  const tpmRef = useRef<HTMLInputElement>(null)
  const expiryRef = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState(() => toDraft(editing))
  const [invalidField, setInvalidField] = useState<InvalidField | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  // The saved token this draft started from; reloading after a conflict replaces it.
  const [base, setBase] = useState(() => (editing.mode === 'edit' ? editing.token : undefined))
  const [conflict, setConflict] = useState<string | undefined>(undefined)
  const [reloading, setReloading] = useState(false)

  const set = (change: Partial<Draft>) => {
    setDraft((previous) => ({ ...previous, ...change }))
    setInvalidField(undefined)
  }

  const focusField = (field: InvalidField) => {
    const targets: Record<InvalidField, HTMLElement | null> = {
      name: nameRef.current,
      models: modelsRef.current,
      rpm: rpmRef.current,
      tpm: tpmRef.current,
      expiry: expiryRef.current
    }
    targets[field]?.focus()
  }

  const reloadLatest = async (stale: Token) => {
    setReloading(true)
    try {
      const latest = (await api.tokens.list()).find((token) => token.id === stale.id)
      if (latest === undefined) {
        toast.error('This token no longer exists.')
        onStale()
        onCancel()
        return
      }
      setBase(latest)
      setDraft(toDraft({ mode: 'edit', token: latest }))
      setInvalidField(undefined)
      setConflict(undefined)
    } catch (error) {
      toast.error(messageOf(error))
    } finally {
      setReloading(false)
    }
  }

  const save = async (event: FormEvent) => {
    event.preventDefault()
    const expiryChanged = base === undefined || draft.expiry !== toDay(base.expiresAt)
    const problem = problemWith(draft, expiryChanged)
    if (problem !== undefined) {
      setInvalidField(problem.field)
      toast.error(problem.message)
      focusField(problem.field)
      return
    }
    setSaving(true)
    setConflict(undefined)
    const issued: IssuedToken[] = []
    const outcome = await attemptSave(
      async () => {
        if (base === undefined) {
          const result = await api.tokens.create({ ...toSettings(draft), expiresAt: toExpiry(draft.expiry) })
          issued.push({ name: result.accessToken.name, secret: result.token })
          return
        }
        await updateToken(base, draft)
      },
      base === undefined ? 'Token created' : 'Token saved',
      base?.version !== undefined
    )
    setSaving(false)
    if (outcome.status === 'saved') onSaved(issued[0])
    if (outcome.status === 'conflict') {
      setConflict(outcome.message)
      onStale()
    }
  }

  return (
    <>
      <form id={formId} onSubmit={save} noValidate />
      <FormField label='Name' htmlFor={`${id}-name`}>
        <Input
          ref={nameRef}
          id={`${id}-name`}
          form={formId}
          aria-invalid={invalidField === 'name'}
          value={draft.name}
          maxLength={100}
          autoComplete='off'
          onChange={(event) => set({ name: event.target.value })}
        />
      </FormField>
      <FormField label='Model access'>
        <div className='flex items-center gap-2'>
          <Switch id={`${id}-all`} checked={draft.allModels} onCheckedChange={(allModels) => set({ allModels })} />
          <label htmlFor={`${id}-all`}>All enabled models</label>
        </div>
        {draft.allModels ? null : (
          <Allowlist
            {...lookup}
            id={`${id}-models`}
            triggerRef={modelsRef}
            invalid={invalidField === 'models'}
            selected={draft.models}
            onChange={(models) => set({ models })}
          />
        )}
      </FormField>
      <div className='grid grid-cols-2 gap-3'>
        <FormField label='Requests per minute' htmlFor={`${id}-rpm`}>
          <Input
            ref={rpmRef}
            id={`${id}-rpm`}
            form={formId}
            type='number'
            min={1}
            aria-invalid={invalidField === 'rpm'}
            placeholder='No limit'
            value={draft.rpm}
            onChange={(event) => set({ rpm: event.target.value })}
          />
        </FormField>
        <FormField label='Tokens per minute' htmlFor={`${id}-tpm`}>
          <Input
            ref={tpmRef}
            id={`${id}-tpm`}
            form={formId}
            type='number'
            min={1}
            aria-invalid={invalidField === 'tpm'}
            placeholder='No limit'
            value={draft.tpm}
            onChange={(event) => set({ tpm: event.target.value })}
          />
        </FormField>
      </div>
      <FormField label='Expires (optional)' htmlFor={`${id}-expiry`}>
        <Input
          ref={expiryRef}
          id={`${id}-expiry`}
          form={formId}
          type='date'
          aria-invalid={invalidField === 'expiry'}
          value={draft.expiry}
          onChange={(event) => set({ expiry: event.target.value })}
        />
      </FormField>
      {conflict === undefined || base === undefined ? null : (
        <ConflictAlert message={conflict} reloading={reloading} onReload={() => void reloadLatest(base)} />
      )}
      <DialogFooter>
        <Button type='button' variant='outline' onClick={onCancel}>
          Cancel
        </Button>
        <Button type='submit' form={formId} disabled={saving}>
          {editing.mode === 'create' ? 'Create token' : 'Save changes'}
        </Button>
      </DialogFooter>
    </>
  )
}

interface TokenFormDialogProps extends ModelLookup {
  editing: TokenEditing | undefined
  onStale: () => void
  onSaved: (issued: IssuedToken | undefined) => void
  onClose: () => void
}

export function TokenFormDialog({ editing, onClose, ...form }: TokenFormDialogProps) {
  return (
    <Dialog open={editing !== undefined} onOpenChange={(open) => (open ? undefined : onClose())}>
      {editing === undefined ? null : (
        <DialogContent aria-describedby={undefined} className='max-h-[90dvh] overflow-y-auto'>
          <DialogHeader>
            <DialogTitle>{editing.mode === 'create' ? 'Create token' : 'Edit token'}</DialogTitle>
          </DialogHeader>
          <TokenForm {...form} editing={editing} onCancel={onClose} />
        </DialogContent>
      )}
    </Dialog>
  )
}
