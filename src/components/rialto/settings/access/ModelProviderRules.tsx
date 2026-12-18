import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { RButton } from '@/components/rialto/primitives'
import { ProviderMark } from '@/components/rialto/providers/ProviderMark'
import { providerLabel, vendorLabel } from '@/components/rialto/providers/vendor-labels'
import { SelectPicker } from '@/components/rialto/SelectPicker'
import { Button } from '@/components/ui/button'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import type { PlanWire } from '@/lib/api'
import { groupTargets, modelOf, providerOf } from '@/lib/rialto/settings/plans'
import type { ModelProviderRule } from '@/schemas/domain/access-token'
import {
  allowsTokenModel,
  type ProviderAuthMode,
  providerBillingMode,
  TOKEN_PROVIDER_MODES,
  type TokenPolicy,
  type TokenProviderMode
} from '@/shared/access-token-policy'

// Subscription before API key wherever the two are listed together.
const METHOD_ORDER: readonly ProviderAuthMode[] = ['subscription', 'api_key']

function permittedTargets(
  available: readonly string[],
  providers: readonly { name: string; auth_mode: ProviderAuthMode }[],
  plan: PlanWire | undefined,
  policy: TokenPolicy
) {
  return available.flatMap((target) => {
    if (plan !== undefined && !plan.models.includes(target)) return []
    const provider = providers.find((entry) => entry.name === providerOf(target))
    const model = modelOf(target)
    if (
      provider === undefined ||
      !allowsTokenModel(policy, model, { provider: provider.name, authMode: provider.auth_mode })
    )
      return []
    return [{ target, model, method: providerBillingMode(provider.name, provider.auth_mode) }]
  })
}

function methodsByModel(targets: ReturnType<typeof permittedTargets>): Map<string, ProviderAuthMode[]> {
  const found = new Map<string, Set<ProviderAuthMode>>()
  for (const { model, method } of targets) {
    const methods = found.get(model)
    if (methods === undefined) found.set(model, new Set([method]))
    else methods.add(method)
  }
  return new Map(
    [...found]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([model, methods]) => [model, METHOD_ORDER.filter((method) => methods.has(method))])
  )
}

/**
 * Which billing methods can serve each model for this token: the enabled
 * targets, narrowed to the plan's models and the token's own model limit,
 * grouped by bare model name. A rule is keyed by that name, so this is the
 * set it chooses between.
 */
export function servingMethods(
  available: readonly string[],
  providers: readonly { name: string; auth_mode: ProviderAuthMode }[],
  plan: PlanWire | undefined,
  policy: TokenPolicy
): Map<string, ProviderAuthMode[]> {
  return methodsByModel(permittedTargets(available, providers, plan, policy))
}

/** The billing method a mode insists on, when it insists on one. */
function onlyMethod(mode: TokenProviderMode): ProviderAuthMode | undefined {
  if (mode === 'subscription_only') return 'subscription'
  if (mode === 'api_key_only') return 'api_key'
  return undefined
}

/**
 * Models that pick their own billing method instead of following the token's
 * Provider setting. Token-only: the folder dialog draws ProviderModeFields
 * without this, because folders carry no rules.
 */
export function ModelProviderRules({
  policy,
  onChange,
  available,
  providers,
  plan,
  disabled
}: {
  policy: TokenPolicy
  onChange: (rules: ModelProviderRule[]) => void
  available: readonly string[]
  providers: readonly { name: string; auth_mode: ProviderAuthMode; display_name?: string | null }[]
  plan: PlanWire | undefined
  disabled?: boolean
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [provider, setProvider] = useState('')
  const labelId = useId()
  const targets = permittedTargets(available, providers, plan, policy)
  const served = methodsByModel(targets)
  const rules = policy.modelProviderRules
  const methodLabel = (method: ProviderAuthMode) =>
    t(method === 'subscription' ? 'settings.access.billingSubscription' : 'settings.access.billingApiKey')
  const methodsOf = (model: string) => {
    const methods = served.get(model)
    return methods === undefined ? [] : methods
  }
  const tokenOnly = onlyMethod(policy.providerMode)
  const unruled = [...served.keys()].filter((model) => !rules.some((rule) => rule.model === model))
  const blockedByTokenMode =
    tokenOnly === undefined
      ? []
      : unruled.filter((model) => {
          const methods = methodsOf(model)
          return methods.length > 0 && !methods.includes(tokenOnly)
        })
  const choices = new Set(
    unruled.filter((model) => {
      const methods = methodsOf(model)
      return methods.length > 1 || (tokenOnly !== undefined && methods.length === 1 && !methods.includes(tokenOnly))
    })
  )
  const groups = groupTargets(
    targets.filter(({ model }) => choices.has(model)).map(({ target }) => target),
    []
  )
  const group = groups.find((entry) => entry.provider === provider)
  const models = group === undefined ? [] : group.targets.map(modelOf).sort((a, b) => a.localeCompare(b))
  const providerOptions = groups.map((entry) => {
    const match = providers.find((item) => item.name === entry.provider)
    const label = match === undefined ? vendorLabel(entry.provider, entry.provider) : providerLabel(match)
    return { value: entry.provider, label, icon: <ProviderMark provider={entry.provider} label={label} /> }
  })

  const update = (model: string, mode: TokenProviderMode) =>
    onChange(rules.map((rule) => (rule.model === model ? { ...rule, mode } : rule)))
  // A new rule starts on the model's only available billing method when the
  // token's `_only` mode blocks it, or on the opposite preference when both
  // methods serve it.
  const add = (model: string) => {
    const methods = methodsOf(model)
    const mode: TokenProviderMode =
      methods.length === 1
        ? methods[0] === 'api_key'
          ? 'api_key_only'
          : 'subscription_only'
        : policy.providerMode.startsWith('subscription')
          ? 'api_key_first'
          : 'subscription_first'
    onChange([...rules, { model, mode }])
    setOpen(false)
  }

  // Said under a rule only when it does not do what it reads as.
  const noteOf = (rule: ModelProviderRule) => {
    const methods = methodsOf(rule.model)
    if (methods.length === 0)
      return (
        <p className='text-[12px] leading-snug text-muted-foreground'>
          {t('settings.access.modelProviderRuleUnreachable')}
        </p>
      )
    const only = onlyMethod(rule.mode)
    if (only !== undefined && !methods.includes(only))
      return (
        <p className='text-[12px] leading-snug text-destructive'>
          {t('settings.access.modelProviderRuleRefused', { method: methodLabel(only) })}
        </p>
      )
    return null
  }

  return (
    <div className='grid gap-2'>
      {/* A field of its own, headed like Provider above it. No count: the rules are listed right under it. */}
      <div id={labelId} className='text-xs leading-snug font-medium'>
        {t('settings.access.modelProviderRules')}
      </div>
      {rules.length > 0 ? (
        // Flat rows with a left rule, the house pattern (primitives.tsx), not a boxed card.
        <ul aria-labelledby={labelId} className='mb-1 grid gap-3'>
          {rules.map((rule) => (
            <li key={rule.model} className='grid gap-2 border-l-2 border-border pl-3'>
              <div className='flex min-w-0 items-center gap-2'>
                <span className='min-w-0 truncate font-mono text-xs'>{rule.model}</span>
                <Button
                  type='button'
                  variant='ghost'
                  size='icon-xs'
                  className='ml-auto shrink-0 text-muted-foreground'
                  disabled={disabled}
                  aria-label={t('settings.access.modelProviderRuleRemove', { model: rule.model })}
                  onClick={() => onChange(rules.filter((entry) => entry.model !== rule.model))}
                >
                  <i aria-hidden className='ri-close-line text-sm leading-none' />
                </Button>
              </div>
              <SelectPicker
                className='w-56 max-w-full'
                label={t('settings.access.modelProviderRuleMode', { model: rule.model })}
                value={rule.mode}
                disabled={disabled}
                onChange={(next) => {
                  const mode = TOKEN_PROVIDER_MODES.find((item) => item === next)
                  if (mode !== undefined) update(rule.model, mode)
                }}
                options={TOKEN_PROVIDER_MODES.map((mode) => ({
                  value: mode,
                  label: t(`settings.access.providerModes.${mode}`)
                }))}
              />
              {noteOf(rule)}
            </li>
          ))}
        </ul>
      ) : null}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverAnchor asChild>
          <div className='w-fit'>
            <RButton
              variant='outline'
              icon='ri-add-line'
              aria-haspopup='listbox'
              aria-expanded={open}
              disabled={disabled || choices.size === 0}
              onClick={() => {
                setProvider('')
                setOpen(true)
              }}
            >
              {t('settings.access.modelProviderRuleAdd')}
            </RButton>
          </div>
        </PopoverAnchor>
        <PopoverContent align='start' sideOffset={4} className='w-80 max-w-[calc(100vw-2rem)] p-0'>
          <div className='p-2'>
            <SelectPicker
              className='w-full text-xs'
              label={t('access.plans.modelProvider')}
              value={group === undefined ? '' : provider}
              onChange={setProvider}
              options={[{ value: '', label: t('access.plans.modelProviderPlaceholder') }, ...providerOptions]}
            />
          </div>
          {group === undefined ? null : (
            <div
              role='listbox'
              aria-label={t('settings.access.modelProviderRuleAdd')}
              className='max-h-72 overflow-y-auto p-1'
            >
              {models.map((model) => {
                const methods = methodsOf(model)
                return (
                  <div
                    key={model}
                    role='option'
                    aria-selected={false}
                    tabIndex={0}
                    onClick={() => add(model)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        add(model)
                      }
                    }}
                    className='flex w-full cursor-default items-center gap-2 rounded-sm py-1.5 pr-3 pl-2 text-sm select-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:outline-none'
                  >
                    <span className='min-w-0 truncate font-mono text-xs'>{model}</span>
                    {methods.length === 1 ? (
                      <span className='ml-auto shrink-0 text-[11px] text-muted-foreground'>
                        {t('settings.access.modelProviderRuleOnly', { method: methodLabel(methods[0]) })}
                      </span>
                    ) : null}
                  </div>
                )
              })}
            </div>
          )}
        </PopoverContent>
      </Popover>
      {tokenOnly !== undefined && blockedByTokenMode.length > 0 ? (
        <p className='text-[12px] leading-snug text-destructive'>
          {t('settings.access.modelProviderRuleBlockedByTokenMode', {
            count: blockedByTokenMode.length,
            method: methodLabel(tokenOnly)
          })}
        </p>
      ) : null}
      <p className='text-[12px] leading-snug text-muted-foreground'>{t('settings.access.modelProviderRulesHint')}</p>
    </div>
  )
}
