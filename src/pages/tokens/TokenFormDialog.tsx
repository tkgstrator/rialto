import { type FormEvent, useId, useRef, useState } from 'react'
import { toast } from 'sonner'
import { api, type Token } from '@/app/api-client'
import { FormField, mutate } from '@/app/layout'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { MultiCombobox } from '@/components/ui/multi-combobox'
import { Switch } from '@/components/ui/switch'
import dayjs from '@/lib/dayjs'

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

type Draft = ReturnType<typeof toDraft>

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

interface TokenFormProps {
  editing: TokenEditing
  enabledModels: string[]
  onSaved: (issued: IssuedToken | undefined) => void
  onCancel: () => void
}

function TokenForm({ editing, enabledModels, onSaved, onCancel }: TokenFormProps) {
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

  const save = async (event: FormEvent) => {
    event.preventDefault()
    const expiryChanged = editing.mode === 'create' || draft.expiry !== toDay(editing.token.expiresAt)
    const problem = problemWith(draft, expiryChanged)
    if (problem !== undefined) {
      setInvalidField(problem.field)
      toast.error(problem.message)
      focusField(problem.field)
      return
    }
    setSaving(true)
    const settings = toSettings(draft)
    const issued: IssuedToken[] = []
    const saved = await mutate(
      async () => {
        if (editing.mode === 'create') {
          const result = await api.tokens.create({ ...settings, expiresAt: toExpiry(draft.expiry) })
          issued.push({ name: result.accessToken.name, secret: result.token })
          return
        }
        // An untouched date is left out, so that its time of day survives.
        const expiry = expiryChanged ? { expiresAt: toExpiry(draft.expiry) } : {}
        await api.tokens.update(editing.token.id, { ...settings, ...expiry })
      },
      editing.mode === 'create' ? 'Token created' : 'Token saved'
    )
    setSaving(false)
    if (saved) onSaved(issued[0])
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
          // Keeps the dialog's scroll lock from swallowing the list's scrolling.
          <div onWheel={(event) => event.stopPropagation()} onTouchMove={(event) => event.stopPropagation()}>
            <MultiCombobox
              id={`${id}-models`}
              triggerRef={modelsRef}
              ariaLabel='Choose allowed models'
              ariaInvalid={invalidField === 'models'}
              options={modelOptions(enabledModels, draft.models)}
              value={draft.models}
              onChange={(models) => set({ models })}
              placeholder='Choose models'
              searchPlaceholder='Search models'
              emptyPlaceholder='No enabled models'
            />
          </div>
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

interface TokenFormDialogProps {
  editing: TokenEditing | undefined
  enabledModels: string[]
  onSaved: (issued: IssuedToken | undefined) => void
  onClose: () => void
}

export function TokenFormDialog({ editing, enabledModels, onSaved, onClose }: TokenFormDialogProps) {
  return (
    <Dialog open={editing !== undefined} onOpenChange={(open) => (open ? undefined : onClose())}>
      {editing === undefined ? null : (
        <DialogContent aria-describedby={undefined} className='max-h-[90dvh] overflow-y-auto'>
          <DialogHeader>
            <DialogTitle>{editing.mode === 'create' ? 'Create token' : 'Edit token'}</DialogTitle>
          </DialogHeader>
          <TokenForm editing={editing} enabledModels={enabledModels} onCancel={onClose} onSaved={onSaved} />
        </DialogContent>
      )}
    </Dialog>
  )
}
