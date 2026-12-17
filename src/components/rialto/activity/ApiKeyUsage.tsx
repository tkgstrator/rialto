import { useTranslation } from 'react-i18next'
import { ProviderMark } from '@/components/rialto/providers/ProviderMark'
import { providerConnectionHint, vendorLabel } from '@/components/rialto/providers/vendor-labels'
import { fmtCount } from '@/lib/rialto/format'
import { fmtCost, fmtTokens } from '@/lib/sessions/format'
import { apiKeyVendorName } from '@/shared/custom-provider'
import type { UsageCostResponse } from './data'
import { ScreenMessage } from './shared'

export function ApiKeyUsage({ result, loading }: { result: UsageCostResponse | null; loading: boolean }) {
  const { t } = useTranslation()
  if (result === null) return loading ? <ScreenMessage>{t('common.loading')}</ScreenMessage> : null
  if (!result.providers.length) return <ScreenMessage>{t('activity.usage.apiKeyEmpty')}</ScreenMessage>

  const rows = result.providers.map((entry) => {
    const vendor = apiKeyVendorName(entry.provider)
    const label =
      entry.displayName && entry.displayName !== vendor && entry.displayName !== entry.provider && !entry.accountId
        ? entry.displayName
        : vendorLabel(vendor, vendor)
    const hint = entry.accountId
      ? entry.accountId
      : entry.maskedKey
        ? entry.maskedKey
        : providerConnectionHint(entry.provider) || entry.provider
    const requests = entry.models.reduce((sum, row) => sum + row.requestCount, 0)
    const input = entry.models.reduce(
      (sum, row) => sum + row.inputTokens + row.cacheReadTokens + row.cacheWriteTokens,
      0
    )
    const output = entry.models.reduce((sum, row) => sum + row.outputTokens, 0)
    return { entry, label, hint, requests, input, output }
  })

  return (
    <div className='w-full overflow-x-auto pb-2'>
      <table className='w-full table-fixed'>
        <colgroup>
          <col />
          <col className='w-28' />
          <col className='w-36' />
          <col className='w-36' />
          <col className='w-40' />
        </colgroup>
        <thead>
          <tr className='text-[12px] uppercase tracking-wider text-muted-foreground/70 [&>th]:h-9 [&>th]:whitespace-nowrap [&>th]:align-bottom [&>th]:pb-2'>
            <th className='pl-6 pr-3 text-left font-medium'>{t('providers.list.colProvider')}</th>
            <th className='px-3 text-right font-medium'>{t('settings.access.colRequests')}</th>
            <th className='px-3 text-right font-medium'>{t('activity.session.inputTokens')}</th>
            <th className='px-3 text-right font-medium'>{t('activity.session.outputTokens')}</th>
            <th className='pl-3 pr-6 text-right font-medium'>{t('activity.usage.apiKeyCost')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ entry, label, hint, requests, input, output }) => (
            <tr key={entry.provider} className='border-t border-border/60 text-xs'>
              <td className='py-3 pl-6 pr-3'>
                <div className='flex items-center gap-2 font-medium'>
                  <ProviderMark provider={entry.provider} label={label} />
                  <span className='truncate'>{label}</span>
                </div>
                <div className='mt-0.5 truncate pl-6 font-mono text-[11px] text-muted-foreground'>{hint}</div>
              </td>
              <td className='px-3 text-right font-mono tabular-nums'>{fmtCount(requests)}</td>
              <td className='px-3 text-right font-mono tabular-nums'>{fmtTokens(input)}</td>
              <td className='px-3 text-right font-mono tabular-nums'>{fmtTokens(output)}</td>
              <td className='py-3 pl-3 pr-6 text-right font-mono tabular-nums'>{fmtCost(entry.totalCostUsd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
