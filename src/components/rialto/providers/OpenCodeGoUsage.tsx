import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Meter, RButton } from '@/components/rialto/primitives'
import { api } from '@/lib/api'
import dayjs from '@/lib/dayjs'
import type { OpenCodeGoUsageResponse } from '@/schemas/api/opencode-go-usage'

const windows = [
  { id: 'rolling', label: 'providers.openCodeGo.fiveHour' },
  { id: 'weekly', label: 'providers.openCodeGo.weekly' },
  { id: 'monthly', label: 'providers.openCodeGo.monthly' }
] as const

const errors = {
  missing_key: 'providers.openCodeGo.missingKey',
  invalid_key: 'providers.openCodeGo.invalidKey',
  subscription_required: 'providers.openCodeGo.subscriptionRequired',
  unavailable: 'providers.openCodeGo.unavailable'
} as const

export function OpenCodeGoUsage({ providerName }: { providerName: string }) {
  const { t, i18n } = useTranslation()
  const [result, setResult] = useState<OpenCodeGoUsageResponse | null>(null)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    let active = true
    let pending = false
    const read = async (showLoading = false) => {
      if (pending) return
      pending = true
      if (showLoading) setResult(null)
      const usage = await api
        .get<OpenCodeGoUsageResponse>(`/providers/${encodeURIComponent(providerName)}/opencode-go-usage`)
        .catch((): OpenCodeGoUsageResponse => ({ status: 'unavailable' }))
      pending = false
      if (active) setResult(usage)
    }
    void read(revision > 0)
    const timer = setInterval(() => {
      void read()
    }, 60_000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [providerName, revision])

  const percent = new Intl.NumberFormat(i18n.language, { style: 'percent' })
  const date = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' })

  return (
    <section className='border-b border-border px-4 py-4 md:px-6'>
      <div className='flex items-center justify-between gap-3'>
        <h3 className='text-sm font-semibold'>{t('providers.openCodeGo.title')}</h3>
        <RButton
          variant='outline'
          icon='ri-refresh-line'
          disabled={result === null}
          onClick={() => {
            setRevision((value) => value + 1)
          }}
        >
          {t('providers.screen.refresh')}
        </RButton>
      </div>
      {result === null ? (
        <p role='status' className='mt-2 text-xs text-muted-foreground'>
          {t('common.loading')}
        </p>
      ) : result.status !== 'ok' ? (
        <p role='status' className='mt-2 text-xs text-muted-foreground'>
          {t(errors[result.status])}
        </p>
      ) : (
        <dl className='mt-3 grid gap-3 md:grid-cols-3'>
          {windows.map(({ id, label }) => {
            const window = result.usage[id]
            const remaining = window.status === 'rate-limited' ? 0 : 100 - window.percent
            return (
              <div key={id} className='min-w-0 rounded-md border border-border px-3 py-2.5 text-xs'>
                <div className='flex items-center justify-between gap-2'>
                  <dt className='font-medium'>{t(label)}</dt>
                  <dd className='text-right tabular-nums'>
                    {t('providers.openCodeGo.remaining', { percent: percent.format(remaining / 100) })}
                  </dd>
                </div>
                <div className='mt-2' aria-hidden='true'>
                  <Meter pct={remaining} tone='ok' />
                </div>
                <dd className='mt-2 text-muted-foreground'>
                  {t('providers.openCodeGo.resetsAt', { time: date.format(dayjs(window.resetsAt).toDate()) })}
                </dd>
              </div>
            )
          })}
        </dl>
      )}
    </section>
  )
}
