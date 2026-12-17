import { type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useConfig } from '@/components/ConfigProvider'
import { ProviderMark } from '@/components/rialto/providers/ProviderMark'
import { modelPickerProviderLabel, vendorLabel } from '@/components/rialto/providers/vendor-labels'
import { SelectPicker } from '@/components/rialto/SelectPicker'
import { MultiPicker } from '@/components/rialto/settings/access/pickers'
import { Field, FieldLabel, FieldLegend, FieldSet } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import {
  chooseDefault,
  groupTargets,
  modelOf,
  type PlanDraft,
  providerOf,
  readSpend,
  replaceGroupedModels
} from '@/lib/rialto/settings/plans'
import { tokenProviderGroup } from '@/shared/access-token-policy'

const INPUT =
  'h-8 w-full min-w-0 rounded-md border border-border bg-transparent px-3 text-xs outline-none focus:border-foreground/40'

function Label({ children }: { children: ReactNode }) {
  return <div className='mb-1 text-[12px] text-muted-foreground'>{children}</div>
}

export function ModelPicker({
  draft,
  available,
  disabledTargets,
  disabledHint,
  onChange
}: {
  draft: PlanDraft
  available: readonly string[]
  /** Targets that cannot be picked here — greyed out with `disabledHint` as tooltip. */
  disabledTargets?: ReadonlySet<string>
  disabledHint?: string
  onChange: (next: PlanDraft) => void
}) {
  const { t } = useTranslation()
  const { config } = useConfig()
  const [provider, setProvider] = useState('')
  const providerConfig = new Map(config?.Providers.map((item) => [item.name, item]))
  const groups = groupTargets(available, draft.models, (target) => {
    const name = providerOf(target)
    const entry = providerConfig.get(name)
    return tokenProviderGroup(name, entry === undefined ? 'api_key' : entry.auth_mode)
  })
  const group = groups.find((entry) => entry.provider === provider)
  const availableTargets = new Set(available)
  const selectedTargets = new Set(draft.models)
  const providerName = (name: string): string => modelPickerProviderLabel(name, providerConfig.get(name))
  const canSelect = (target: string): boolean => availableTargets.has(target) && disabledTargets?.has(target) !== true
  const choices = groupTargets(group === undefined ? [] : group.targets, [], modelOf).map(({ provider, targets }) => ({
    model: provider,
    targets,
    selectable: targets.filter(canSelect)
  }))
  const selected = choices
    .filter((choice) => choice.targets.some((target) => selectedTargets.has(target)))
    .map((choice) => choice.model)
  const options = choices.map((choice) => ({
    label:
      selected.includes(choice.model) && choice.selectable.some((target) => !selectedTargets.has(target))
        ? t('access.plans.modelPartiallyAllowed', { model: choice.model })
        : choice.model,
    value: choice.model,
    disabled: !selected.includes(choice.model) && choice.selectable.length === 0,
    disabledHint
  }))
  const defaultOptions = draft.models.map((target) => ({
    label: `${providerName(providerOf(target))} / ${modelOf(target)}`,
    value: target,
    icon: <ProviderMark provider={providerOf(target)} label={providerName(providerOf(target))} />
  }))
  const providerOptions = groups.map((entry) => ({
    value: entry.provider,
    icon: <ProviderMark provider={entry.provider} label={providerName(entry.provider)} />,
    label: t('access.plans.providerModelCount', {
      provider: entry.targets.some((target) => providerOf(target) !== entry.provider)
        ? vendorLabel(entry.provider, entry.provider)
        : providerName(entry.provider),
      count: new Set(entry.targets.filter(canSelect).map(modelOf)).size
    })
  }))
  const removeTarget = (target: string) => {
    const nextModels = draft.models.filter((item) => item !== target)
    const nextDefault = nextModels.includes(draft.defaultModel)
      ? draft.defaultModel
      : nextModels[0] === undefined
        ? ''
        : nextModels[0]
    onChange({ ...draft, models: nextModels, defaultModel: nextDefault })
  }
  return (
    <div>
      <div className='mb-1 flex items-center justify-between gap-2'>
        <span className='text-[12px] text-muted-foreground'>{t('access.plans.models')}</span>
        {draft.models.length > 0 ? (
          <span className='font-mono text-[11px] tabular-nums text-muted-foreground'>
            {t('access.plans.selectedModelsCount', { count: draft.models.length })}
          </span>
        ) : null}
      </div>
      <SelectPicker
        className='w-full'
        label={t('access.plans.modelProvider')}
        value={group === undefined ? '' : provider}
        placeholder={t('access.plans.modelProviderPlaceholder')}
        options={providerOptions}
        disabled={providerOptions.length === 0}
        onChange={setProvider}
      />
      {group === undefined ? null : (
        <div className='mt-2'>
          <MultiPicker
            key={provider}
            options={options}
            selected={selected}
            onChange={(next) => onChange(replaceGroupedModels(draft, choices, next))}
            placeholder={t('access.plans.modelsPlaceholder')}
            searchPlaceholder={t('access.plans.modelsSearchPlaceholder')}
            emptyPlaceholder={t('access.plans.noModels')}
          />
        </div>
      )}
      {draft.models.length > 0 ? (
        <div className='mt-2 flex max-h-24 flex-wrap gap-1.5 overflow-y-auto rounded-md border border-border/60 bg-muted/20 p-2'>
          {draft.models.map((target) => {
            const pName = providerName(providerOf(target))
            const mName = modelOf(target)
            return (
              <span
                key={target}
                className='inline-flex max-w-full items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 text-[11px]'
                title={`${pName} / ${mName}`}
              >
                <ProviderMark provider={providerOf(target)} label={pName} />
                <span className='truncate font-mono'>{mName}</span>
                <button
                  type='button'
                  aria-label={t('common.remove')}
                  onClick={() => removeTarget(target)}
                  className='ml-0.5 rounded text-muted-foreground transition-colors hover:text-foreground'
                >
                  <i aria-hidden className='ri-close-line text-xs leading-none' />
                </button>
              </span>
            )
          })}
        </div>
      ) : null}
      <div className='mt-2'>
        <Label>{t('access.plans.defaultModel')}</Label>
        <SelectPicker
          label={t('access.plans.defaultModel')}
          value={draft.defaultModel}
          className='w-full'
          disabled={draft.models.length === 0}
          onChange={(v) => onChange(chooseDefault({ ...draft, defaultModel: v }, v))}
          placeholder={t('access.plans.defaultModelPlaceholder')}
          options={defaultOptions}
        />
      </div>
    </div>
  )
}

export function LimitFields({ draft, onChange }: { draft: PlanDraft; onChange: (next: PlanDraft) => void }) {
  const { t } = useTranslation()
  const id = useId()
  const rows = [
    { label: t('access.plans.window5h'), field: 'fiveHourSpendLimitUsd' },
    { label: t('access.plans.window7d'), field: 'sevenDaySpendLimitUsd' }
  ] as const
  const allOk = rows.every(({ field }) => readSpend(draft.limits[field]).ok)
  return (
    <FieldSet className='gap-2'>
      <FieldLegend variant='label' className='mb-0 text-xs font-medium text-muted-foreground'>
        {t('access.plans.limits')}
      </FieldLegend>
      <div className='grid grid-cols-2 gap-3'>
        {rows.map(({ label, field }) => (
          <Field key={field} className='gap-1'>
            <FieldLabel htmlFor={`${id}-${field}`} className='text-xs text-muted-foreground'>
              {label}
            </FieldLabel>
            <Input
              id={`${id}-${field}`}
              type='text'
              inputMode='decimal'
              aria-invalid={!readSpend(draft.limits[field]).ok}
              value={draft.limits[field]}
              placeholder={t('access.plans.noLimit')}
              onChange={(e) => onChange({ ...draft, limits: { ...draft.limits, [field]: e.target.value } })}
              className='h-8 text-xs tabular-nums md:text-xs'
            />
          </Field>
        ))}
      </div>
      {!allOk ? <p className='text-xs text-destructive'>{t('access.plans.limitsInvalid')}</p> : null}
    </FieldSet>
  )
}

export function PlanEditorBody({
  draft,
  available,
  autoFocusName,
  disabledTargets,
  disabledHint,
  onChange
}: {
  draft: PlanDraft
  available: readonly string[]
  autoFocusName?: boolean
  disabledTargets?: ReadonlySet<string>
  disabledHint?: string
  onChange: (next: PlanDraft) => void
}) {
  const { t } = useTranslation()
  const nameRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (autoFocusName === true) nameRef.current?.focus()
  }, [autoFocusName])
  return (
    <>
      <div>
        <Label>{t('access.plans.name')}</Label>
        <input
          ref={nameRef}
          type='text'
          aria-label={t('access.plans.nameAria')}
          value={draft.name}
          placeholder={t('access.plans.namePlaceholder')}
          onChange={(e) => onChange({ ...draft, name: e.target.value })}
          className={INPUT}
        />
      </div>

      <ModelPicker
        draft={draft}
        available={available}
        disabledTargets={disabledTargets}
        disabledHint={disabledHint}
        onChange={onChange}
      />

      <LimitFields draft={draft} onChange={onChange} />
    </>
  )
}
