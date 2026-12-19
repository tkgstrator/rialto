/**
 * Activity › Usage — where the subscription windows have been, and whose
 * traffic put them there.
 *
 * The fourth Activity tab because that is where the pre-Rialto `/usage`
 * screen was folded (`NotFound`'s MERGED_INTO has said so since the
 * refactor) and the answer it gives is a time series, which the other
 * three tabs are not shaped to hold.
 *
 * The split against Overview is load-bearing, not cosmetic. Overview
 * answers "where does this stand right now" with the account-wide 5h/7d
 * meters. This screen answers the two questions that need history or a
 * breakdown: how the windows got here, and which credential spent the
 * money. Both were served by endpoints the UI had never called
 * (`/api/usage`, `/api/usage/history`), and the per-model weekly windows
 * — the limit that actually stops a Fable request — were visible nowhere.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { toast } from 'sonner'
import { ApiKeyUsage } from '@/components/rialto/activity/ApiKeyUsage'
import {
  fetchSubscriptions,
  fetchUsage,
  fetchUsageCost,
  fetchUsageHistory,
  type UsageCostResponse
} from '@/components/rialto/activity/data'
import { FilterSelect, ScreenMessage } from '@/components/rialto/activity/shared'
import { UtilizationChart } from '@/components/rialto/activity/UsagePaceChart'
import { ProviderGroupPhone, TokenRowsPhone } from '@/components/rialto/activity/UsagePhone'
import { TokenRow } from '@/components/rialto/activity/UsageTokens'
import { ProviderGroup } from '@/components/rialto/activity/UsageWindows'
import {
  type AccountUsageIndex,
  bucketSamples,
  filterSamplesByHours,
  indexAccountUsage,
  providerWindows,
  seriesOf,
  tokenUsageRows,
  type UsageHistorySample,
  type UsageWire
} from '@/components/rialto/activity/usage-derive'
import { useActivityCounts } from '@/components/rialto/activity/use-activity-counts'
import { RButton } from '@/components/rialto/primitives'
import type { SubscriptionsResponse, SubscriptionWire } from '@/components/rialto/providers/types'
import { Screen } from '@/components/rialto/Screen'
import { Button } from '@/components/ui/button'
import { usePhone } from '@/hooks/use-phone'
import { type AccessTokenWire, api, type InboundSurfaceWire, type RevokedTokensWire } from '@/lib/api'

// Ranges the history endpoint accepts (it caps `days` at 30). Offered as a
// real control rather than an ornament: a week answers "did I spike", a
// month answers "is this the normal shape".
const RANGE_DAYS = [7, 14, 30] as const
// A month, not a week: API keys are drained one after another in priority
// order, so a key that served last week's traffic can be idle for days. On a
// 7-day default its row vanished and the others showed partial spend, which
// read as "this key is barely used" when it had been spent to its limit.
const DEFAULT_RANGE_DAYS = 30
const PACE_WINDOWS = [
  { id: '5h', hours: 5, buckets: 30, label: '5h' },
  { id: '24h', hours: 24, buckets: 96, label: '24h' },
  { id: '7d', hours: 24 * 7, buckets: 120, label: '7d' },
  { id: '30d', hours: 24 * 30, buckets: 120, label: '30d' }
] as const
type PaceWindowId = (typeof PACE_WINDOWS)[number]['id']

function PaceWindowPicker({ value, onChange }: { value: PaceWindowId; onChange: (next: PaceWindowId) => void }) {
  return (
    <div className='ml-auto inline-flex items-center gap-1'>
      {PACE_WINDOWS.map((option) => (
        <Button
          key={option.id}
          type='button'
          size='xs'
          variant={value === option.id ? 'secondary' : 'outline'}
          aria-pressed={value === option.id}
          onClick={() => onChange(option.id)}
          className='h-6 px-2 font-mono text-[11px]'
        >
          {option.label}
        </Button>
      ))}
    </div>
  )
}

const EMPTY_SUBSCRIPTIONS: SubscriptionsResponse = { subscriptions: [] }

// The meta beside a title is the range the section covers, and only that.
// Where the numbers came from is not something the reader acts on.
function SectionHead({ title, meta, action }: { title: string; meta?: string; action?: React.ReactNode }) {
  return (
    <div className='flex items-center gap-3 border-t border-border px-4 pt-6 pb-3 md:px-6'>
      <h2 className='text-sm font-semibold'>{title}</h2>
      {meta === undefined ? null : <span className='text-xs text-muted-foreground/70'>{meta}</span>}
      {/* Icon only on a phone, as in the header: title, range and a
          worded button did not fit one line at 390px, and the button
          wrapped its label onto two. */}
      {action === undefined ? null : <div className='ml-auto max-md:[&_[data-rbutton-label]]:sr-only'>{action}</div>}
    </div>
  )
}

/** All three panels' fetches. Kept out of the screen so it stays a layout. */
function useUsageData(days: number, historyDays: number) {
  const [apiKeyUsage, setApiKeyUsage] = useState<UsageCostResponse | null>(null)
  const [usage, setUsage] = useState<UsageWire | null>(null)
  const [accountUsage, setAccountUsage] = useState<AccountUsageIndex>(new Map())
  const [subscriptions, setSubscriptions] = useState<SubscriptionWire[]>([])
  const [samples, setSamples] = useState<UsageHistorySample[]>([])
  const [tokens, setTokens] = useState<AccessTokenWire[]>([])
  const [revokedTokens, setRevokedTokens] = useState<RevokedTokensWire | null>(null)
  const [surfaces, setSurfaces] = useState<InboundSurfaceWire[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const generation = useRef(0)
  const load = useCallback(() => {
    const request = ++generation.current
    setLoading(true)

    Promise.all([
      fetchUsageCost(days, 'api_key'),
      fetchUsage(),
      fetchUsageHistory(historyDays),
      api.getAccessTokens(),
      api.getInboundSurfaces(),
      // Grouping and plan names only. A failed read leaves each account
      // under its vendor rather than taking the whole screen down with it.
      fetchSubscriptions().catch(() => EMPTY_SUBSCRIPTIONS),
      // The API-equivalent figures, which only Overview's quota rows carry
      // — the same read a subscription provider's page makes. Optional
      // like the subscriptions: without it the accounts lose those lines,
      // not their windows.
      api.getOverview({ windowHours: 24 }).catch(() => null)
    ])
      .then(([keyUsage, usageRes, historyRes, tokenRes, surfaceRes, subscriptionRes, overviewRes]) => {
        if (request !== generation.current) return
        setApiKeyUsage(keyUsage)
        setUsage(usageRes)
        setAccountUsage(indexAccountUsage(overviewRes === null ? [] : overviewRes.quota))
        setSubscriptions(subscriptionRes.subscriptions)
        setSamples(historyRes.samples)
        setTokens(tokenRes.tokens)
        setRevokedTokens(tokenRes.revoked)
        setSurfaces(surfaceRes.surfaces)
        setError(null)
      })
      .catch((e: Error) => {
        if (request === generation.current) setError(e.message)
      })
      .finally(() => {
        if (request === generation.current) setLoading(false)
      })
  }, [days, historyDays])

  useEffect(load, [load])

  return {
    apiKeyUsage,
    usage,
    accountUsage,
    subscriptions,
    samples,
    tokens,
    revokedTokens,
    surfaces,
    error,
    loading,
    reload: load
  }
}

export function ActivityUsage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const _counts = useActivityCounts()
  const [days, setDays] = useState<number>(DEFAULT_RANGE_DAYS)
  const [paceWindow, setPaceWindow] = useState<PaceWindowId>('7d')
  const selectedPaceWindow = PACE_WINDOWS.find((w) => w.id === paceWindow)
  const paceHours = selectedPaceWindow === undefined ? 24 * 7 : selectedPaceWindow.hours
  const paceBuckets = selectedPaceWindow === undefined ? 120 : selectedPaceWindow.buckets
  const historyDays = Math.min(30, Math.max(days, Math.ceil(paceHours / 24)))
  const phone = usePhone()
  const {
    apiKeyUsage,
    usage,
    accountUsage,
    subscriptions,
    samples,
    tokens,
    revokedTokens,
    surfaces,
    error,
    loading,
    reload
  } = useUsageData(days, historyDays)
  // One clock for the whole render, so two rows cannot disagree about how
  // long until the same reset.
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])

  const groups = useMemo(
    () => (usage === null ? [] : providerWindows(usage, subscriptions, t)),
    [usage, subscriptions, t]
  )
  const chartSamples = useMemo(() => {
    if (samples.length === 0) return []
    const times = samples.map((s) => Date.parse(s.t)).filter((n) => !Number.isNaN(n))
    const latestMs = times.length === 0 ? now : Math.max(...times)
    const anchorMs = groups.length === 0 ? latestMs : now
    return filterSamplesByHours(samples, paceHours, anchorMs)
  }, [samples, paceHours, groups.length, now])
  const series = useMemo(() => seriesOf(chartSamples, t), [chartSamples, t])
  const points = useMemo(() => bucketSamples(chartSamples, paceBuckets), [chartSamples, paceBuckets])
  const rows = useMemo(() => tokenUsageRows(tokens, revokedTokens), [tokens, revokedTokens])

  const refresh = useCallback(() => {
    reload()
    toast.success(t('activity.usage.refreshed'))
  }, [reload, t])

  return (
    <Screen
      actions={
        <RButton variant='outline' icon='ri-refresh-line' onClick={refresh} disabled={loading}>
          {t('activity.usage.refresh')}
        </RButton>
      }
    >
      {/* The range and nothing beside it: the section heads already say
          what each part of the screen answers. */}
      <div className='flex flex-wrap items-center gap-2 border-b border-border px-4 py-3 md:px-6'>
        <FilterSelect
          label={t('activity.usage.range')}
          value={String(days)}
          options={RANGE_DAYS.map((n) => ({ id: String(n), label: t('activity.usage.rangeDays', { n }) }))}
          onChange={(id) => setDays(Number.parseInt(id, 10))}
        />
      </div>

      {error !== null ? <ScreenMessage tone='bad'>{error}</ScreenMessage> : null}

      <SectionHead title={t('activity.usage.apiKeyTitle')} meta={t('activity.usage.chartMeta', { days })} />
      <ApiKeyUsage result={apiKeyUsage?.days === days ? apiKeyUsage : null} loading={loading} />

      <SectionHead title={t('activity.usage.windowsTitle')} />
      {groups.length === 0 ? (
        <ScreenMessage>{loading ? t('common.loading') : t('activity.usage.noAccounts')}</ScreenMessage>
      ) : (
        <div className='pb-2'>
          {groups.map((group) =>
            phone ? (
              <ProviderGroupPhone key={group.key} group={group} now={now} />
            ) : (
              <ProviderGroup key={group.key} group={group} accountUsage={accountUsage} now={now} />
            )
          )}
        </div>
      )}

      <div className='flex flex-wrap items-center gap-3 px-4 pt-4 pb-2 md:px-6'>
        <h3 className='text-xs font-medium'>{t('activity.usage.chartTitle')}</h3>
        <span className='text-xs text-muted-foreground/70'>
          {groups.length === 0 && points.length > 0
            ? t('activity.usage.chartMetaHistoricalWindow', { window: paceWindow })
            : paceWindow}
        </span>
        <PaceWindowPicker value={paceWindow} onChange={setPaceWindow} />
      </div>
      {points.length === 0 ? (
        <ScreenMessage>{loading ? t('common.loading') : t('activity.usage.noHistory')}</ScreenMessage>
      ) : (
        <UtilizationChart points={points} series={series} windowHours={paceHours} />
      )}

      <SectionHead
        title={t('activity.usage.tokensTitle')}
        meta={t('activity.usage.tokensMeta')}
        action={
          <RButton variant='ghost' icon='ri-key-2-line' onClick={() => navigate('/access-tokens')}>
            {t('activity.usage.manageTokens')}
          </RButton>
        }
      />
      {rows.length === 0 ? (
        <ScreenMessage>{loading ? t('common.loading') : t('activity.usage.noTokens')}</ScreenMessage>
      ) : phone ? (
        <TokenRowsPhone rows={rows} now={now} />
      ) : (
        <table className='w-full table-fixed'>
          <colgroup>
            <col />
            <col className='w-40' />
            <col className='w-24' />
            <col className='w-24' />
            <col className='w-40' />
            <col className='w-28' />
          </colgroup>
          <thead>
            <tr className='text-[12px] uppercase tracking-wider text-muted-foreground/70 [&>th]:h-9 [&>th]:whitespace-nowrap [&>th]:align-bottom [&>th]:pb-2'>
              <th className='pl-6 pr-3 text-left font-medium'>{t('settings.access.colToken')}</th>
              <th className='px-3 text-left font-medium'>{t('settings.access.colEndpoint')}</th>
              <th className='px-3 text-right font-medium'>{t('settings.access.colRequests')}</th>
              <th className='px-3 text-right font-medium'>{t('settings.access.colCost')}</th>
              <th className='px-3 text-left font-medium'>{t('activity.usage.colShare')}</th>
              <th className='whitespace-nowrap pl-3 pr-6 text-right font-medium'>{t('settings.access.colLastUsed')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <TokenRow key={row.id} row={row} surfaces={surfaces} now={now} />
            ))}
          </tbody>
        </table>
      )}
      <div className='h-10' />
    </Screen>
  )
}

// Re-exported so the screen module owns one public name, matching the
// other three Activity screens.
export type { UsageCostResponse }
