/**
 * Pure logic behind the Plans tab and its edit dialog.
 *
 * The dialog picks a provider first and then that provider's models,
 * because an install can carry dozens of models across a handful of
 * providers and one flat list of them is a scroll hunt. Everything here
 * works on the `provider,model` ids the server stores, so what the dialog
 * saves is exactly what the gate compares requests against.
 */

import type { PlanInputWire } from '@/lib/api-types'

/** The part of `provider,model` before the first comma. */
export const providerOf = (target: string): string => {
  const comma = target.indexOf(',')
  return comma === -1 ? target : target.slice(0, comma)
}

/** The part of `provider,model` after the first comma. */
export const modelOf = (target: string): string => {
  const comma = target.indexOf(',')
  return comma === -1 ? target : target.slice(comma + 1)
}

export interface ProviderGroup {
  provider: string
  /** Full `provider,model` ids, in the order the dialog lists them. */
  targets: string[]
}

/**
 * The provider chips and the models under each.
 *
 * `available` is what the operator has left routable; `selected` is what
 * the plan already allows. A selected model that is no longer available
 * — its provider was switched off, or the model was — is still listed, so
 * it can be seen and unticked rather than lingering on the plan invisibly.
 */
export function groupTargets(
  available: readonly string[],
  selected: readonly string[],
  groupOf: (target: string) => string = providerOf
): ProviderGroup[] {
  const groups = new Map<string, string[]>()
  for (const target of [...available, ...selected]) {
    const provider = groupOf(target)
    const targets = groups.get(provider)
    if (targets === undefined) groups.set(provider, [target])
    else if (!targets.includes(target)) targets.push(target)
  }
  return [...groups.entries()].map(([provider, targets]) => ({ provider, targets }))
}

/** The plan's two spend limits, by their wire names. */
export const LIMIT_FIELDS = ['fiveHourSpendLimitUsd', 'sevenDaySpendLimitUsd'] as const

export type LimitField = (typeof LIMIT_FIELDS)[number]

export interface PlanDraft {
  name: string
  models: string[]
  /** Empty until an allowed model is explicitly chosen as the default. */
  defaultModel: string
  /** Each limit field's text. Empty means no limit. */
  limits: Record<LimitField, string>
  backfillUsage?: boolean
}

const emptyLimits = (): Record<LimitField, string> => ({
  fiveHourSpendLimitUsd: '',
  sevenDaySpendLimitUsd: ''
})

export const emptyPlanDraft = (): PlanDraft => ({ name: '', models: [], defaultModel: '', limits: emptyLimits() })

const limitText = (value: number | null): string => (value === null ? '' : String(value))

export const planDraftOf = (plan: PlanInputWire): PlanDraft => ({
  name: plan.name,
  models: [...plan.models],
  defaultModel: plan.defaultModel,
  limits: {
    fiveHourSpendLimitUsd: limitText(plan.fiveHourSpendLimitUsd),
    sevenDaySpendLimitUsd: limitText(plan.sevenDaySpendLimitUsd)
  }
})

/**
 * The default survives only while it is allowed.
 *
 * Every bulk and single change runs through this: a change that removes
 * the default clears it rather than handing it to another model, because
 * the default is where every unlisted request goes and silently moving it
 * could move a plan onto a costlier model. Save stays disabled until the
 * operator picks one again.
 */
const keepDefault = (draft: PlanDraft, models: string[]): PlanDraft => ({
  ...draft,
  models,
  defaultModel: models.includes(draft.defaultModel) ? draft.defaultModel : ''
})

export interface PlanModelChoice {
  model: string
  targets: readonly string[]
  selectable: readonly string[]
}

/** A newly selected model enables every eligible connection in its group. */
export function replaceGroupedModels(
  draft: PlanDraft,
  choices: readonly PlanModelChoice[],
  selected: readonly string[]
): PlanDraft {
  const selectedModels = new Set(selected)
  const previous = new Set(draft.models)
  const removed = new Set(
    choices.filter((choice) => !selectedModels.has(choice.model)).flatMap((choice) => choice.targets)
  )
  const added = choices
    .filter((choice) => selectedModels.has(choice.model) && !choice.targets.some((target) => previous.has(target)))
    .flatMap((choice) => choice.selectable)
  return keepDefault(draft, [...draft.models.filter((target) => !removed.has(target)), ...added])
}

/** Tick or untick one model. Never picks a default. */
export function toggleModel(draft: PlanDraft, target: string): PlanDraft {
  if (draft.models.includes(target)) {
    return keepDefault(
      draft,
      draft.models.filter((m) => m !== target)
    )
  }
  return keepDefault(draft, [...draft.models, target])
}

/** Make an allowed model the default. A model not on the list cannot be one. */
export const chooseDefault = (draft: PlanDraft, target: string): PlanDraft =>
  draft.models.includes(target) ? { ...draft, defaultModel: target } : draft

/**
 * Allow every model of every provider. Keeps the current default but never
 * chooses one: with none set, the operator still picks it explicitly.
 */
export function selectAllModels(draft: PlanDraft, groups: readonly ProviderGroup[]): PlanDraft {
  const all = groups.flatMap((group) => group.targets)
  return keepDefault(draft, [...draft.models, ...all.filter((target) => !draft.models.includes(target))])
}

/** Allow nothing, across every provider. The default goes with the list. */
export const clearModels = (draft: PlanDraft): PlanDraft => keepDefault(draft, [])

/** How much of one provider is allowed, for its tri-state header checkbox. */
export type ProviderSelection = 'all' | 'some' | 'none'

export function providerSelection(draft: PlanDraft, group: ProviderGroup): ProviderSelection {
  const picked = group.targets.filter((target) => draft.models.includes(target)).length
  if (picked === 0) return 'none'
  return picked === group.targets.length ? 'all' : 'some'
}

/**
 * The provider header checkbox: all of it allowed becomes none of it, and
 * anything less becomes all of it. Other providers are left as they are.
 */
export function toggleProvider(draft: PlanDraft, group: ProviderGroup): PlanDraft {
  if (providerSelection(draft, group) === 'all') {
    return keepDefault(
      draft,
      draft.models.filter((target) => !group.targets.includes(target))
    )
  }
  return keepDefault(draft, [...draft.models, ...group.targets.filter((target) => !draft.models.includes(target))])
}

export type LimitReading = { ok: true; value: number | null } | { ok: false }

/** A spend limit's text as USD: empty is no limit, anything else an amount above zero ("$" allowed). */
export function readSpend(text: string): LimitReading {
  const trimmed = text.trim().replaceAll(',', '').replace(/^\$/, '')
  if (trimmed.length === 0) return { ok: true, value: null }
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return { ok: false }
  const value = Number(trimmed)
  return Number.isFinite(value) && value > 0 ? { ok: true, value } : { ok: false }
}

/**
 * The draft as the body to send, or null while it could not be saved.
 * Mirrors the server's own check so Save is disabled rather than
 * answered with a 400.
 */
export function planInputOf(draft: PlanDraft): PlanInputWire | null {
  const read = LIMIT_FIELDS.map((field) => readSpend(draft.limits[field]))
  const values = read.flatMap((reading) => (reading.ok ? [reading.value] : []))
  if (values.length !== LIMIT_FIELDS.length) return null
  if (draft.name.trim().length === 0) return null
  if (draft.models.length === 0 || !draft.models.includes(draft.defaultModel)) return null
  return {
    name: draft.name.trim(),
    models: draft.models,
    defaultModel: draft.defaultModel,
    fiveHourSpendLimitUsd: values[0],
    sevenDaySpendLimitUsd: values[1]
  }
}
