/**
 * Access tokens → Plans: what a token on each plan may spend.
 *
 * A plan is referenced, never copied onto its tokens. Raising Free's
 * limits is one edit that every token on Free sees at its next
 * request — the alternative, a limit stamped on each token at issue
 * time, is a migration every time pricing moves.
 *
 * A token is put on a plan when it is issued, or later from its own page.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { useConfig } from '@/components/ConfigProvider'
import { useConfirm } from '@/components/rialto/ConfirmDialog'
import { Pill, RButton } from '@/components/rialto/primitives'
import { modelPickerProviderLabel } from '@/components/rialto/providers/vendor-labels'
import { Screen } from '@/components/rialto/Screen'
import { PlanDialog } from '@/components/rialto/settings/access/PlanDialog'
import { SectionHead } from '@/components/rialto/settings/fields'
import { SortTh, type SortValue, useTableSort } from '@/components/rialto/table-sort'
import { usePhone } from '@/hooks/use-phone'
import { api, type PlanWire } from '@/lib/api'
import { enabledTargets } from '@/lib/models/enabled-targets'
import { splitConfirmMessage } from '@/lib/rialto/confirm-message'
import { fmtCount } from '@/lib/rialto/format'
import {
  emptyPlanDraft,
  modelOf,
  type PlanDraft,
  planDraftOf,
  planInputOf,
  providerOf
} from '@/lib/rialto/settings/plans'
import { fmtUsd } from '@/lib/rialto/settings/usage-windows'

type PlanSortKey = 'name' | 'models' | 'fiveHour' | 'sevenDay' | 'tokens'

const planSortValue = (plan: PlanWire, key: PlanSortKey): SortValue => {
  if (key === 'name') return plan.name
  if (key === 'models') return plan.models.length
  if (key === 'fiveHour') return plan.fiveHourSpendLimitUsd
  if (key === 'sevenDay') return plan.sevenDaySpendLimitUsd
  return plan.tokenCount
}

function WindowCell({ spendUsd }: { spendUsd: number | null }) {
  const { t } = useTranslation()
  return (
    <span className={spendUsd === null ? 'text-muted-foreground' : 'tabular-nums'}>
      {spendUsd === null ? t('access.plans.noLimit') : fmtUsd(spendUsd)}
    </span>
  )
}

/**
 * The default and a count, not the whole list: a plan can carry several
 * models and the column would wrap. The rest is a hover away, and the
 * dialog lists them all.
 */
function formatTargetLabel(target: string): string {
  const provider = providerOf(target)
  const model = modelOf(target)
  if (!provider) return target
  return `${modelPickerProviderLabel(provider)} / ${model}`
}

function ModelsCell({ plan }: { plan: PlanWire }) {
  const { t } = useTranslation()
  const rest = plan.models.length - 1
  return (
    <span
      className='inline-flex max-w-full min-w-0 items-center gap-1.5'
      title={plan.models.map(formatTargetLabel).join(' · ')}
    >
      <span className='min-w-0 truncate text-muted-foreground'>{formatTargetLabel(plan.defaultModel)}</span>
      <Pill tone='mute' className='shrink-0 text-xs'>
        {t('access.plans.default')}
      </Pill>
      {rest > 0 ? <span className='shrink-0 tabular-nums text-muted-foreground'>+{rest}</span> : null}
    </span>
  )
}

function PlanTable({ plans, onOpen }: { plans: PlanWire[]; onOpen: (plan: PlanWire) => void }) {
  const { t } = useTranslation()
  const sort = useTableSort<PlanWire, PlanSortKey>(plans, planSortValue)
  if (plans.length === 0) {
    return <div className='px-6 pb-6 text-[12px] text-muted-foreground'>{t('access.plans.empty')}</div>
  }
  return (
    <table className='w-full table-fixed font-sans text-xs leading-5'>
      <colgroup>
        <col className='w-24' />
        <col />
        <col className='w-40' />
        <col className='w-40' />
        <col className='w-20' />
        <col className='w-24' />
      </colgroup>
      <thead>
        <tr className='text-muted-foreground [&>th]:h-9 [&>th]:whitespace-nowrap [&>th]:align-bottom [&>th]:pb-2'>
          <SortTh sortKey='name' sort={sort} className='pl-6 pr-3 text-left'>
            {t('access.plans.colPlan')}
          </SortTh>
          <SortTh sortKey='models' sort={sort} className='px-3 text-left'>
            {t('access.plans.colModels')}
          </SortTh>
          <SortTh sortKey='fiveHour' sort={sort} className='px-3 text-right' align='right'>
            {t('access.plans.col5h')}
          </SortTh>
          <SortTh sortKey='sevenDay' sort={sort} className='px-3 text-right' align='right'>
            {t('access.plans.col7d')}
          </SortTh>
          <SortTh sortKey='tokens' sort={sort} className='px-3 text-right' align='right'>
            {t('access.plans.colTokens')}
          </SortTh>
          <th className='pl-3 pr-6' />
        </tr>
      </thead>
      <tbody>
        {sort.sorted.map((plan) => (
          <tr
            key={plan.id}
            className='cursor-pointer border-t border-border/60 transition-colors hover:bg-muted/50'
            onClick={() => onOpen(plan)}
          >
            <td className='py-2.5 pl-6 pr-3 font-medium'>{plan.name}</td>
            <td className='px-3'>
              <ModelsCell plan={plan} />
            </td>
            <td className='px-3 text-right'>
              <WindowCell spendUsd={plan.fiveHourSpendLimitUsd} />
            </td>
            <td className='px-3 text-right'>
              <WindowCell spendUsd={plan.sevenDaySpendLimitUsd} />
            </td>
            <td className='px-3 text-right tabular-nums'>{fmtCount(plan.tokenCount)}</td>
            <td className='py-2.5 pl-3 pr-6'>
              <div className='flex justify-end'>
                <RButton
                  variant='outline'
                  icon='ri-pencil-line'
                  onClick={(event) => {
                    event.stopPropagation()
                    onOpen(plan)
                  }}
                >
                  {t('common.edit')}
                </RButton>
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/**
 * The plan table at phone width: a plan per row, its default model on
 * the second line and its two windows side by side under that. Six
 * columns at 390px overlapped each other. Stacking keeps each spend
 * cap beside its window label.
 */
function PlanListPhone({ plans, onOpen }: { plans: PlanWire[]; onOpen: (plan: PlanWire) => void }) {
  const { t } = useTranslation()
  if (plans.length === 0) {
    return <div className='px-4 pb-6 text-[12px] text-muted-foreground'>{t('access.plans.empty')}</div>
  }
  return (
    <>
      {plans.map((plan) => (
        <button
          key={plan.id}
          type='button'
          onClick={() => onOpen(plan)}
          className='block w-full border-t border-border/60 px-4 py-3 text-left font-sans text-xs leading-5 transition-colors active:bg-muted/50'
        >
          <div className='flex items-baseline gap-3'>
            <span className='min-w-0 flex-1 truncate font-medium'>{plan.name}</span>
            {/* The token count, marked by the icon the section itself uses
                rather than a word: "3 tokens" beside "Tokens" in the tab
                strip above read twice. */}
            <span className='flex shrink-0 items-center gap-1 tabular-nums'>
              <i aria-hidden className='ri-key-2-line text-muted-foreground' />
              {fmtCount(plan.tokenCount)}
            </span>
          </div>
          <div className='mt-1 flex min-w-0'>
            <ModelsCell plan={plan} />
          </div>
          <div className='mt-2 grid grid-cols-2 gap-3'>
            <div className='min-w-0'>
              <div className='text-muted-foreground'>{t('access.plans.col5h')}</div>
              <WindowCell spendUsd={plan.fiveHourSpendLimitUsd} />
            </div>
            <div className='min-w-0'>
              <div className='text-muted-foreground'>{t('access.plans.col7d')}</div>
              <WindowCell spendUsd={plan.sevenDaySpendLimitUsd} />
            </div>
          </div>
        </button>
      ))}
    </>
  )
}

interface Editing {
  plan: PlanWire | null
  draft: PlanDraft
}

export function AccessPlans() {
  const { t } = useTranslation()
  const { config } = useConfig()
  const { confirm, dialog: confirmDialog } = useConfirm()
  const [plans, setPlans] = useState<PlanWire[]>([])
  const [editing, setEditing] = useState<Editing | null>(null)
  const [saving, setSaving] = useState(false)
  // Tokens with no plan, for the summary's "N without". Null until the
  // token list answers; the summary then leaves the count out.
  const [withoutPlan, setWithoutPlan] = useState<number | null>(null)
  const phone = usePhone()

  const load = useCallback(() => {
    api
      .getPlans()
      .then((res) => setPlans(res.plans))
      .catch((e: Error) => toast.error(t('access.plans.listFailed', { message: e.message })))
    // Counted over every row, revoked ones included, the same rows a
    // plan's own token count covers, so the two halves add up.
    api
      .getAccessTokens()
      .then((res) => setWithoutPlan(res.tokens.filter((token) => token.plan === null).length))
      .catch(() => setWithoutPlan(null))
  }, [t])

  useEffect(load, [load])

  // What the operator has left switched on: the models a plan may name.
  const available = useMemo(
    () => (config === null ? [] : enabledTargets(config.Providers).map((target) => target.target)),
    [config]
  )

  const save = () => {
    if (editing === null) return
    const input = planInputOf(editing.draft)
    if (input === null) return
    setSaving(true)
    const request =
      editing.plan === null
        ? api.createPlan(input)
        : api.updatePlan(editing.plan.id, { ...input, backfillUsage: editing.draft.backfillUsage === true })
    request
      .then((plan) => {
        toast.success(t('access.plans.saved', { name: plan.name }))
        setEditing(null)
        load()
      })
      .catch((e: Error) => toast.error(t('settings.common.saveFailed', { message: e.message })))
      .finally(() => setSaving(false))
  }

  const remove = async () => {
    if (editing === null || editing.plan === null) return
    const plan = editing.plan
    const { title, description } = splitConfirmMessage(t('access.plans.deleteConfirm', { name: plan.name }))
    const confirmed = await confirm({
      title,
      description,
      confirmLabel: t('settings.access.delete'),
      icon: 'ri-delete-bin-line'
    })
    if (!confirmed) return
    setSaving(true)
    api
      .deletePlan(plan.id)
      .then(() => {
        toast.success(t('access.plans.deleted', { name: plan.name }))
        setEditing(null)
        load()
      })
      .catch((e: Error) => toast.error(t('settings.access.deleteFailed', { message: e.message })))
      .finally(() => setSaving(false))
  }

  const onPlan = plans.reduce((sum, plan) => sum + plan.tokenCount, 0)
  // With no plan defined yet, "0 plans · 0 tokens on a plan · 0 without"
  // reads as three empty counters stacked next to each other and says
  // nothing the empty table doesn't already. Hide the meta until there
  // is a plan to count.
  const summary =
    plans.length === 0
      ? ''
      : t(onPlan === 1 ? 'access.plans.summaryOneToken' : 'access.plans.summary', {
          n: plans.length,
          onPlan: fmtCount(onPlan),
          without: withoutPlan === null ? '–' : fmtCount(withoutPlan)
        })
  const newPlan = (
    <RButton variant='primary' icon='ri-add-line' onClick={() => setEditing({ plan: null, draft: emptyPlanDraft() })}>
      {t('access.plans.new')}
    </RButton>
  )
  const open = (plan: PlanWire) => setEditing({ plan, draft: planDraftOf(plan) })

  return (
    <Screen>
      {phone ? (
        <>
          <div className='flex items-center gap-3 px-4 pt-4 pb-3'>
            {summary === '' ? null : <span className='min-w-0 text-[12px] text-muted-foreground'>{summary}</span>}
            <span className='ml-auto shrink-0'>{newPlan}</span>
          </div>
          <PlanListPhone plans={plans} onOpen={open} />
        </>
      ) : (
        <>
          <SectionHead meta={summary === '' ? undefined : summary} actions={newPlan} />
          <PlanTable plans={plans} onOpen={open} />
        </>
      )}
      {editing === null ? null : (
        <PlanDialog
          plan={editing.plan}
          draft={editing.draft}
          available={available}
          saving={saving}
          onChange={(draft) => setEditing({ ...editing, draft })}
          onSubmit={save}
          onDelete={remove}
          onCancel={() => setEditing(null)}
        />
      )}
      {confirmDialog}
      <div className='h-8' />
    </Screen>
  )
}
