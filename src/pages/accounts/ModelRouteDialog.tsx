import { Plus, Trash2 } from 'lucide-react'
import { type FormEvent, useId, useRef, useState } from 'react'
import { toast } from 'sonner'
import { type Account, api, messageOf, VendorSchema } from '@/app/api-client'
import { FormField, VENDOR_LABELS } from '@/app/layout'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { VENDORS } from '@/core/vendors'
import { attemptSave, ConflictAlert } from '../save-conflict'
import {
  ANY_ACCOUNT,
  type InvalidField,
  type ModelDraft,
  type ModelEditing,
  modelProblem,
  newTarget,
  saveModel,
  type TargetDraft,
  toModelDraft
} from './model-route-draft'
import { type Choice, ChoiceSelect, dialogTitle, EditorDialog, FormFooter, Toggle } from './shared'

export type { ModelEditing } from './model-route-draft'

const accountChoices = (accounts: Account[], target: TargetDraft): Choice[] => {
  const own = accounts.filter((account) => account.vendor === target.vendor)
  const missing = target.accountId !== ANY_ACCOUNT && !own.some((account) => account.id === target.accountId)
  return [
    { value: ANY_ACCOUNT, label: 'Any account' },
    ...own.map((account) => ({ value: account.id, label: account.name })),
    ...(missing ? [{ value: target.accountId, label: 'Missing account' }] : [])
  ]
}

interface TargetFieldsProps {
  target: TargetDraft
  position: number
  accounts: Account[]
  invalidModel: boolean
  invalidPriority: boolean
  onChange: (change: Partial<TargetDraft>) => void
  onRemove: () => void
}

function TargetFields({
  target,
  position,
  accounts,
  invalidModel,
  invalidPriority,
  onChange,
  onRemove
}: TargetFieldsProps) {
  const id = useId()
  return (
    <fieldset className='flex min-w-0 flex-col gap-3 border-t pt-3'>
      <legend className='float-left mb-2 w-full text-xs font-medium text-muted-foreground'>Target {position}</legend>
      <div className='grid gap-3 sm:grid-cols-2'>
        <FormField label='Vendor' htmlFor={`${id}-vendor`}>
          <ChoiceSelect
            id={`${id}-vendor`}
            value={target.vendor}
            choices={VENDORS.map((vendor) => ({ value: vendor, label: VENDOR_LABELS[vendor] }))}
            onChange={(value) => {
              const vendor = VendorSchema.safeParse(value)
              // A pin belongs to one vendor's accounts.
              if (vendor.success) onChange({ vendor: vendor.data, accountId: ANY_ACCOUNT })
            }}
          />
        </FormField>
        <FormField label='Account' htmlFor={`${id}-account`}>
          <ChoiceSelect
            id={`${id}-account`}
            value={target.accountId}
            choices={accountChoices(accounts, target)}
            onChange={(accountId) => onChange({ accountId })}
          />
        </FormField>
        <FormField label='Upstream model' htmlFor={`${id}-model`}>
          <Input
            id={`${id}-model`}
            data-target-model={target.key}
            className='font-mono'
            autoComplete='off'
            aria-invalid={invalidModel}
            value={target.upstreamModel}
            onChange={(event) => onChange({ upstreamModel: event.target.value })}
          />
        </FormField>
        <FormField label='Priority' htmlFor={`${id}-priority`}>
          <Input
            id={`${id}-priority`}
            data-target-priority={target.key}
            type='number'
            min={0}
            max={10000}
            aria-invalid={invalidPriority}
            value={target.priority}
            onChange={(event) => onChange({ priority: event.target.value })}
          />
        </FormField>
      </div>
      <div className='flex items-center justify-between gap-2'>
        <Toggle label='Target enabled' checked={target.enabled} onChange={(enabled) => onChange({ enabled })} />
        <Button type='button' variant='outline' size='sm' aria-label={`Remove target ${position}`} onClick={onRemove}>
          <Trash2 />
          Remove
        </Button>
      </div>
    </fieldset>
  )
}

function ModelForm({
  editing: opened,
  accounts,
  onStale,
  onDone
}: {
  editing: ModelEditing
  accounts: Account[]
  /** The route changed under the dialog, so the list behind it is out of date. */
  onStale: () => void
  onDone: (saved: boolean) => void
}) {
  const id = useId()
  const formRef = useRef<HTMLFormElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)
  const inputPriceRef = useRef<HTMLInputElement>(null)
  const outputPriceRef = useRef<HTMLInputElement>(null)
  const addTargetRef = useRef<HTMLButtonElement>(null)
  // The saved route the draft started from; reloading after a conflict replaces it.
  const [editing, setEditing] = useState(opened)
  const [conflict, setConflict] = useState<string | undefined>(undefined)
  const [reloading, setReloading] = useState(false)
  const [draft, setDraft] = useState(() => toModelDraft(editing))
  const [invalidField, setInvalidField] = useState<InvalidField | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const creating = editing.mode === 'create'
  const set = (change: Partial<ModelDraft>) => {
    setDraft((previous) => ({ ...previous, ...change }))
    setInvalidField(undefined)
  }
  const setTarget = (key: string, change: Partial<TargetDraft>) =>
    set({ targets: draft.targets.map((target) => (target.key === key ? { ...target, ...change } : target)) })

  const addTarget = () => {
    const last = draft.targets.reduce((highest, target) => Math.max(highest, Number(target.priority)), 90)
    set({ targets: [...draft.targets, newTarget(Math.min(10_000, last + 10))] })
  }

  const focusInvalid = (field: InvalidField) => {
    const directRefs: Partial<Record<InvalidField['kind'], HTMLElement | null>> = {
      modelName: nameRef.current,
      inputPer1M: inputPriceRef.current,
      outputPer1M: outputPriceRef.current,
      targets: addTargetRef.current
    }
    const direct = directRefs[field.kind]
    if (direct !== undefined) {
      direct?.focus()
      return
    }
    const selector =
      field.kind === 'targetModel'
        ? `[data-target-model="${field.key}"]`
        : field.kind === 'targetPriority'
          ? `[data-target-priority="${field.key}"]`
          : undefined
    if (selector === undefined) return
    const node = formRef.current?.querySelector(selector)
    if (node instanceof HTMLElement) node.focus()
  }

  const reloadLatest = async () => {
    if (editing.mode === 'create') return
    setReloading(true)
    try {
      const latest = (await api.models.list()).find((model) => model.id === editing.model.id)
      if (latest === undefined) {
        toast.error('This model route no longer exists.')
        onDone(true)
        return
      }
      const next: ModelEditing = { mode: 'edit', model: latest }
      setEditing(next)
      setDraft(toModelDraft(next))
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
    const problem = modelProblem(draft)
    if (problem !== undefined) {
      setInvalidField(problem.field)
      toast.error(problem.message)
      focusInvalid(problem.field)
      return
    }
    setSaving(true)
    setConflict(undefined)
    const outcome = await attemptSave(
      () => saveModel(editing, draft),
      creating ? 'Model added' : 'Model saved',
      editing.mode === 'edit' && editing.model.version !== undefined
    )
    setSaving(false)
    if (outcome.status === 'saved') onDone(true)
    if (outcome.status === 'conflict') {
      setConflict(outcome.message)
      onStale()
    }
  }

  return (
    <form ref={formRef} onSubmit={submit} noValidate className='flex min-w-0 flex-col gap-4'>
      <div className='grid gap-3 sm:grid-cols-2'>
        <FormField label='Model name clients send' htmlFor={`${id}-name`}>
          <Input
            ref={nameRef}
            id={`${id}-name`}
            className='font-mono'
            autoComplete='off'
            aria-invalid={invalidField?.kind === 'modelName'}
            value={draft.modelName}
            onChange={(event) => set({ modelName: event.target.value })}
          />
        </FormField>
        <FormField label='Modality' htmlFor={`${id}-modality`}>
          <ChoiceSelect
            id={`${id}-modality`}
            value={draft.modality}
            choices={[
              { value: 'chat', label: 'Chat' },
              { value: 'image', label: 'Image' }
            ]}
            onChange={(value) => set({ modality: value === 'image' ? 'image' : 'chat' })}
          />
        </FormField>
        <FormField label='Input price, USD per 1M tokens' htmlFor={`${id}-in`}>
          <Input
            ref={inputPriceRef}
            id={`${id}-in`}
            type='number'
            min={0}
            step='any'
            placeholder='Unknown'
            aria-invalid={invalidField?.kind === 'inputPer1M'}
            value={draft.inputPer1M}
            onChange={(event) => set({ inputPer1M: event.target.value })}
          />
        </FormField>
        <FormField label='Output price, USD per 1M tokens' htmlFor={`${id}-out`}>
          <Input
            ref={outputPriceRef}
            id={`${id}-out`}
            type='number'
            min={0}
            step='any'
            placeholder='Unknown'
            aria-invalid={invalidField?.kind === 'outputPer1M'}
            value={draft.outputPer1M}
            onChange={(event) => set({ outputPer1M: event.target.value })}
          />
        </FormField>
      </div>
      <div className='flex flex-wrap gap-6'>
        <Toggle label='Enabled' checked={draft.enabled} onChange={(enabled) => set({ enabled })} />
        <Toggle
          label='Supports tools'
          checked={draft.supportsTools}
          onChange={(supportsTools) => set({ supportsTools })}
        />
      </div>
      {draft.targets.map((target, index) => (
        <TargetFields
          key={target.key}
          target={target}
          position={index + 1}
          accounts={accounts}
          invalidModel={invalidField?.kind === 'targetModel' && invalidField.key === target.key}
          invalidPriority={invalidField?.kind === 'targetPriority' && invalidField.key === target.key}
          onChange={(change) => setTarget(target.key, change)}
          onRemove={() => set({ targets: draft.targets.filter((other) => other.key !== target.key) })}
        />
      ))}
      <Button ref={addTargetRef} type='button' variant='outline' className='self-start' onClick={addTarget}>
        <Plus />
        Add target
      </Button>
      {conflict === undefined ? null : (
        <ConflictAlert message={conflict} reloading={reloading} onReload={() => void reloadLatest()} />
      )}
      <FormFooter submit={creating ? 'Add model' : 'Save changes'} saving={saving} onCancel={() => onDone(false)} />
    </form>
  )
}

export function ModelRouteDialog({
  editing,
  accounts,
  onDone
}: {
  editing: ModelEditing | undefined
  accounts: Account[]
  onDone: (saved: boolean) => void
}) {
  // After a conflict, closing has to refresh the list just as saving does.
  const stale = useRef(false)
  const done = (saved: boolean) => {
    const refresh = saved || stale.current
    stale.current = false
    onDone(refresh)
  }
  const markStale = () => {
    stale.current = true
  }
  return (
    <EditorDialog title={dialogTitle(editing, 'model')} wide onClose={() => done(false)}>
      {editing === undefined ? null : (
        <ModelForm editing={editing} accounts={accounts} onStale={markStale} onDone={done} />
      )}
    </EditorDialog>
  )
}
