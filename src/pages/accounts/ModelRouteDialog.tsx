import { Plus, Trash2 } from 'lucide-react'
import { type FormEvent, useId, useRef, useState } from 'react'
import { toast } from 'sonner'
import { type Account, api, type ModelRoute, type Vendor, VendorSchema } from '@/app/api-client'
import { FormField, mutate, VENDOR_LABELS } from '@/app/layout'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { VENDORS } from '@/core/vendors'
import { type Choice, ChoiceSelect, dialogTitle, EditorDialog, FormFooter, isWholeNumber, Toggle } from './shared'

type Modality = ModelRoute['modality']

// Radix Select has no empty value, so "any account" needs one of its own.
const ANY_ACCOUNT = 'any'

export type ModelEditing = { mode: 'create' } | { mode: 'edit'; model: ModelRoute }

interface TargetDraft {
  key: string
  vendor: Vendor
  accountId: string
  upstreamModel: string
  priority: string
  enabled: boolean
}

type InvalidField =
  | { kind: 'modelName' }
  | { kind: 'inputPer1M' }
  | { kind: 'outputPer1M' }
  | { kind: 'targets' }
  | { kind: 'targetModel'; key: string }
  | { kind: 'targetPriority'; key: string }

interface ModelValidation {
  field: InvalidField
  message: string
}

// Not crypto.randomUUID: it is missing when the page is served over plain HTTP.
const sequence = { value: 0 }
const nextKey = (): string => {
  sequence.value += 1
  return `target-${sequence.value}`
}

const newTarget = (priority: number): TargetDraft => ({
  key: nextKey(),
  vendor: 'anthropic',
  accountId: ANY_ACCOUNT,
  upstreamModel: '',
  priority: String(priority),
  enabled: true
})

const priceText = (price: number | null): string => (price === null ? '' : String(price))

const toModelDraft = (editing: ModelEditing) => {
  if (editing.mode === 'create') {
    const modality: Modality = 'chat'
    return {
      modelName: '',
      modality,
      supportsTools: true,
      enabled: true,
      inputPer1M: '',
      outputPer1M: '',
      targets: [newTarget(100)]
    }
  }
  const { model } = editing
  return {
    modelName: model.modelName,
    modality: model.modality,
    supportsTools: model.supportsTools,
    enabled: model.enabled,
    inputPer1M: priceText(model.inputPer1M),
    outputPer1M: priceText(model.outputPer1M),
    targets: model.targets.map(
      (target): TargetDraft => ({
        key: target.id,
        vendor: target.vendor,
        accountId: target.accountId === null ? ANY_ACCOUNT : target.accountId,
        upstreamModel: target.upstreamModel,
        priority: String(target.priority),
        enabled: target.enabled
      })
    )
  }
}

type ModelDraft = ReturnType<typeof toModelDraft>

const modelProblem = (draft: ModelDraft): ModelValidation | undefined => {
  if (draft.modelName.trim().length === 0) return { field: { kind: 'modelName' }, message: 'Give the model a name.' }
  if (draft.inputPer1M !== '' && !(Number(draft.inputPer1M) >= 0)) {
    return { field: { kind: 'inputPer1M' }, message: 'Prices cannot be negative.' }
  }
  if (draft.outputPer1M !== '' && !(Number(draft.outputPer1M) >= 0)) {
    return { field: { kind: 'outputPer1M' }, message: 'Prices cannot be negative.' }
  }
  if (draft.targets.length === 0) return { field: { kind: 'targets' }, message: 'Add at least one target.' }
  const missingModel = draft.targets.find((target) => target.upstreamModel.trim().length === 0)
  if (missingModel !== undefined) {
    return { field: { kind: 'targetModel', key: missingModel.key }, message: 'Every target needs an upstream model.' }
  }
  const badPriority = draft.targets.find((target) => !isWholeNumber(target.priority))
  if (badPriority !== undefined) {
    return {
      field: { kind: 'targetPriority', key: badPriority.key },
      message: 'Priority is a whole number from 0 to 10000.'
    }
  }
  return undefined
}

const saveModel = (editing: ModelEditing, draft: ModelDraft) => {
  const input = {
    modelName: draft.modelName.trim(),
    modality: draft.modality,
    supportsTools: draft.supportsTools,
    enabled: draft.enabled,
    inputPer1M: draft.inputPer1M === '' ? null : Number(draft.inputPer1M),
    outputPer1M: draft.outputPer1M === '' ? null : Number(draft.outputPer1M),
    targets: draft.targets.map((target) => ({
      vendor: target.vendor,
      accountId: target.accountId === ANY_ACCOUNT ? null : target.accountId,
      upstreamModel: target.upstreamModel.trim(),
      priority: Number(target.priority),
      enabled: target.enabled
    }))
  }
  return editing.mode === 'create' ? api.models.create(input) : api.models.update(editing.model.id, input)
}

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
  editing,
  accounts,
  onDone
}: {
  editing: ModelEditing
  accounts: Account[]
  onDone: (saved: boolean) => void
}) {
  const id = useId()
  const formRef = useRef<HTMLFormElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)
  const inputPriceRef = useRef<HTMLInputElement>(null)
  const outputPriceRef = useRef<HTMLInputElement>(null)
  const addTargetRef = useRef<HTMLButtonElement>(null)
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
    const saved = await mutate(() => saveModel(editing, draft), creating ? 'Model added' : 'Model saved')
    setSaving(false)
    if (saved) onDone(true)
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
  return (
    <EditorDialog title={dialogTitle(editing, 'model')} wide onClose={() => onDone(false)}>
      {editing === undefined ? null : <ModelForm editing={editing} accounts={accounts} onDone={onDone} />}
    </EditorDialog>
  )
}
