import { Plus, Trash2 } from 'lucide-react'
import { type FormEvent, useId, useState } from 'react'
import { toast } from 'sonner'
import { type Account, api, type ModelRoute, VENDORS, type Vendor, VendorSchema } from '@/app/api-client'
import { FormField, mutate, VENDOR_LABELS } from '@/app/layout'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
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

const modelProblem = (draft: ModelDraft): string | undefined => {
  if (draft.modelName.trim().length === 0) return 'Give the model a name.'
  const prices = [draft.inputPer1M, draft.outputPer1M].filter((price) => price !== '')
  if (prices.some((price) => !(Number(price) >= 0))) return 'Prices cannot be negative.'
  if (draft.targets.length === 0) return 'Add at least one target.'
  if (draft.targets.some((target) => target.upstreamModel.trim().length === 0)) {
    return 'Every target needs an upstream model.'
  }
  if (draft.targets.some((target) => !isWholeNumber(target.priority))) {
    return 'Priority is a whole number from 0 to 10000.'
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
  onChange: (change: Partial<TargetDraft>) => void
  onRemove: () => void
}

function TargetFields({ target, position, accounts, onChange, onRemove }: TargetFieldsProps) {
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
            className='font-mono'
            autoComplete='off'
            value={target.upstreamModel}
            onChange={(event) => onChange({ upstreamModel: event.target.value })}
          />
        </FormField>
        <FormField label='Priority' htmlFor={`${id}-priority`}>
          <Input
            id={`${id}-priority`}
            type='number'
            min={0}
            max={10000}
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
  const [draft, setDraft] = useState(() => toModelDraft(editing))
  const [saving, setSaving] = useState(false)
  const creating = editing.mode === 'create'
  const set = (change: Partial<ModelDraft>) => setDraft((previous) => ({ ...previous, ...change }))
  const setTarget = (key: string, change: Partial<TargetDraft>) =>
    set({ targets: draft.targets.map((target) => (target.key === key ? { ...target, ...change } : target)) })

  const addTarget = () => {
    const last = draft.targets.reduce((highest, target) => Math.max(highest, Number(target.priority)), 90)
    set({ targets: [...draft.targets, newTarget(Math.min(10_000, last + 10))] })
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const problem = modelProblem(draft)
    if (problem !== undefined) {
      toast.error(problem)
      return
    }
    setSaving(true)
    const saved = await mutate(() => saveModel(editing, draft), creating ? 'Model added' : 'Model saved')
    setSaving(false)
    if (saved) onDone(true)
  }

  return (
    <form onSubmit={submit} noValidate className='flex min-w-0 flex-col gap-4'>
      <div className='grid gap-3 sm:grid-cols-2'>
        <FormField label='Model name clients send' htmlFor={`${id}-name`}>
          <Input
            id={`${id}-name`}
            className='font-mono'
            autoComplete='off'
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
            id={`${id}-in`}
            type='number'
            min={0}
            step='any'
            placeholder='Unknown'
            value={draft.inputPer1M}
            onChange={(event) => set({ inputPer1M: event.target.value })}
          />
        </FormField>
        <FormField label='Output price, USD per 1M tokens' htmlFor={`${id}-out`}>
          <Input
            id={`${id}-out`}
            type='number'
            min={0}
            step='any'
            placeholder='Unknown'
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
          onChange={(change) => setTarget(target.key, change)}
          onRemove={() => set({ targets: draft.targets.filter((other) => other.key !== target.key) })}
        />
      ))}
      <Button type='button' variant='outline' className='self-start' onClick={addTarget}>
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
