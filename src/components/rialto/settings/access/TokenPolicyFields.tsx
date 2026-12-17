import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useConfig } from '@/components/ConfigProvider'
import { ProviderMark } from '@/components/rialto/providers/ProviderMark'
import { modelPickerProviderLabel } from '@/components/rialto/providers/vendor-labels'
import { SelectPicker, type SelectPickerOption } from '@/components/rialto/SelectPicker'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldLabel } from '@/components/ui/field'
import { Label } from '@/components/ui/label'
import type { PlanWire } from '@/lib/api'
import { groupTargets, modelOf, providerOf } from '@/lib/rialto/settings/plans'
import {
  type ProviderAuthMode,
  TOKEN_PROVIDER_MODES,
  type TokenFolder,
  type TokenPolicy,
  type TokenProviderMode,
  tokenProviderGroup
} from '@/shared/access-token-policy'
import { ModelProviderRules } from './ModelProviderRules'

function tokenFolderPath(folder: TokenFolder, folders: ReadonlyMap<string, TokenFolder>): string {
  const path = [folder.name]
  const next = { id: folder.parentId }
  // The server rejects cycles. The bound also handles an incomplete or stale listing.
  for (const _entry of folders) {
    if (next.id === null) break
    const parent = folders.get(next.id)
    if (parent === undefined) break
    path.unshift(parent.name)
    next.id = parent.parentId
  }
  return path.join(' / ')
}

export function FolderPicker({
  id,
  className,
  folders,
  value,
  onChange,
  label,
  disabled
}: {
  id?: string
  className?: string
  folders: readonly TokenFolder[]
  value: string | null
  onChange: (value: string | null) => void
  label?: string
  disabled?: boolean
}) {
  const { t } = useTranslation()
  const byId = new Map(folders.map((folder) => [folder.id, folder]))
  return (
    <SelectPicker
      id={id}
      className={`${className === undefined ? 'min-w-0 max-w-full' : className} text-xs`}
      label={label === undefined ? t('settings.access.folder') : label}
      value={value === null ? '' : value}
      disabled={disabled}
      onChange={(next) => onChange(next === '' ? null : next)}
      options={[
        { value: '', label: t('settings.access.folderRoot') },
        ...folders.map((folder) => ({ value: folder.id, label: tokenFolderPath(folder, byId) }))
      ]}
    />
  )
}

export function ProviderModeFields({
  value,
  onChange,
  disabled
}: {
  value: TokenProviderMode
  onChange: (value: TokenProviderMode) => void
  disabled?: boolean
}) {
  const { t } = useTranslation()
  const providerId = useId()
  return (
    <Field className='gap-2'>
      <FieldLabel htmlFor={providerId} className='text-xs'>
        {t('settings.access.providerMode')}
      </FieldLabel>
      <SelectPicker
        id={providerId}
        className='w-full text-xs'
        label={t('settings.access.providerMode')}
        value={value}
        disabled={disabled}
        onChange={(next) => {
          const mode = TOKEN_PROVIDER_MODES.find((item) => item === next)
          if (mode !== undefined) onChange(mode)
        }}
        options={TOKEN_PROVIDER_MODES.map((mode) => ({
          value: mode,
          label: t(`settings.access.providerModes.${mode}`)
        }))}
      />
    </Field>
  )
}

export function TokenPolicyFields({
  policy,
  onChange,
  available,
  plan,
  disabled
}: {
  policy: TokenPolicy
  onChange: (policy: TokenPolicy) => void
  available: readonly string[]
  plan: PlanWire | undefined
  disabled?: boolean
}) {
  const { t } = useTranslation()
  const id = useId()
  const { config } = useConfig()
  const providers = config === null ? [] : config.Providers

  return (
    <fieldset disabled={disabled} className='grid min-w-0 gap-3 text-xs'>
      <Label htmlFor={id} className='text-xs'>
        <Checkbox
          id={id}
          aria-describedby={plan === undefined ? undefined : `${id}-plan-scope`}
          disabled={disabled}
          checked={policy.restrictModels}
          onCheckedChange={(checked) => onChange({ ...policy, restrictModels: checked === true })}
        />
        {t('settings.access.restrictModels')}
      </Label>
      {plan === undefined ? null : (
        <p id={`${id}-plan-scope`} className='text-xs text-muted-foreground'>
          {t('settings.access.restrictModelsPlanHint', { name: plan.name })}
        </p>
      )}
      {policy.restrictModels ? (
        <TokenModelPicker
          allowedModels={policy.allowedModels}
          available={available}
          providers={providers}
          plan={plan}
          disabled={disabled}
          onChange={(allowedModels) => onChange({ ...policy, allowedModels })}
        />
      ) : null}
      <ProviderModeFields
        value={policy.providerMode}
        disabled={disabled}
        onChange={(providerMode) => onChange({ ...policy, providerMode })}
      />
      <ModelProviderRules
        policy={policy}
        available={available}
        providers={providers}
        plan={plan}
        disabled={disabled}
        onChange={(modelProviderRules) => onChange({ ...policy, modelProviderRules })}
      />
    </fieldset>
  )
}

function TokenModelPicker({
  allowedModels,
  available,
  providers,
  plan,
  onChange,
  disabled
}: {
  allowedModels: readonly string[]
  available: readonly string[]
  providers: readonly { name: string; auth_mode: ProviderAuthMode; display_name?: string | null }[]
  plan: PlanWire | undefined
  onChange: (allowedModels: string[]) => void
  disabled?: boolean
}) {
  const { t } = useTranslation()
  const [provider, setProvider] = useState('')
  const allowedByPlan = new Set(plan?.models)
  const targets = available.flatMap((target) => {
    if (plan !== undefined && !allowedByPlan.has(target)) return []
    const name = providerOf(target)
    const provider = providers.find((entry) => entry.name === name)
    const group = tokenProviderGroup(name, provider === undefined ? 'api_key' : provider.auth_mode)
    return [`${group},${modelOf(target)}`]
  })
  const groups = groupTargets(
    targets,
    allowedModels.filter((model) => model.includes(','))
  )
  const legacy = allowedModels.filter((model) => !model.includes(','))
  const selected = new Set(allowedModels)
  const selectable = new Set(targets)
  const group = groups.find((entry) => `provider:${entry.provider}` === provider)
  const providerOptions: SelectPickerOption[] = groups.map((entry) => {
    const match = providers.find((item) => item.name === entry.provider)
    const label = modelPickerProviderLabel(entry.provider, match)
    return {
      value: `provider:${entry.provider}`,
      icon: <ProviderMark provider={entry.provider} label={label} />,
      label: t('access.plans.providerModelCount', {
        provider: label,
        count: entry.targets.filter((target) => selectable.has(target)).length
      })
    }
  })
  if (legacy.length > 0) providerOptions.push({ value: 'legacy', label: t('settings.access.anyProvider') })
  const setModels = (models: readonly string[], checked: boolean) => {
    const next = new Set(allowedModels)
    for (const model of models) {
      if (checked) next.add(model)
      else next.delete(model)
    }
    onChange([...next])
  }
  const modelRow = (model: string) => (
    <Label key={model} className='flex items-start gap-2 py-1 text-xs'>
      <Checkbox
        disabled={disabled}
        checked={selected.has(model)}
        onCheckedChange={(checked) => setModels([model], checked === true)}
      />
      <span className='break-all'>{modelOf(model)}</span>
    </Label>
  )

  return (
    <div className='grid gap-2'>
      {groups.length === 0 && legacy.length === 0 ? t('settings.access.noEligibleModels') : null}
      {providerOptions.length > 0 ? (
        <SelectPicker
          className='w-full text-xs'
          label={t('access.plans.modelProvider')}
          value={providerOptions.some((option) => option.value === provider) ? provider : ''}
          disabled={disabled}
          placeholder={t('access.plans.modelProviderPlaceholder')}
          options={providerOptions}
          onChange={setProvider}
        />
      ) : null}
      {provider === 'legacy' && legacy.length > 0 ? (
        <div className='max-h-56 overflow-y-auto rounded-md border border-border p-3'>{legacy.map(modelRow)}</div>
      ) : null}
      {group === undefined ? null : (
        <div className='max-h-56 overflow-y-auto rounded-md border border-border p-3'>
          <Label className='gap-2 text-xs font-medium'>
            <Checkbox
              disabled={disabled}
              checked={
                group.targets.every((target) => selected.has(target))
                  ? true
                  : group.targets.some((target) => selected.has(target))
                    ? 'indeterminate'
                    : false
              }
              onCheckedChange={(checked) => setModels(group.targets, checked === true)}
            />
            {t('access.plans.selectProviderModels')}
          </Label>
          <div className='ml-6 mt-1'>{group.targets.map(modelRow)}</div>
        </div>
      )}
    </div>
  )
}
