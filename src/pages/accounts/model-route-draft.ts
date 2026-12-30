/** The model route editor's draft: what it holds, what is wrong with it, and how it is written. */
import { api, type ModelRoute, type Vendor } from '@/app/api-client'
import { isWholeNumber } from './shared'

type Modality = ModelRoute['modality']

// Radix Select has no empty value, so "any account" needs one of its own.
export const ANY_ACCOUNT = 'any'

export type ModelEditing = { mode: 'create' } | { mode: 'edit'; model: ModelRoute }

export interface TargetDraft {
  key: string
  vendor: Vendor
  accountId: string
  upstreamModel: string
  priority: string
  enabled: boolean
}

export type InvalidField =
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

export const newTarget = (priority: number): TargetDraft => ({
  key: nextKey(),
  vendor: 'anthropic',
  accountId: ANY_ACCOUNT,
  upstreamModel: '',
  priority: String(priority),
  enabled: true
})

const priceText = (price: number | null): string => (price === null ? '' : String(price))

export const toModelDraft = (editing: ModelEditing) => {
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

export type ModelDraft = ReturnType<typeof toModelDraft>

export const modelProblem = (draft: ModelDraft): ModelValidation | undefined => {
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

export const saveModel = (editing: ModelEditing, draft: ModelDraft) => {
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
  if (editing.mode === 'create') return api.models.create(input)
  const { id, version } = editing.model
  return api.models.update(id, { ...input, ...(version === undefined ? {} : { expectedVersion: version }) })
}
