/**
 * Vendor picker for the add-provider flow — step 1, kept visible through
 * the whole flow so switching vendor is one click rather than a restart.
 */

import { cn } from 'cn'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Pill } from '@/components/rialto/primitives'
import { ProviderMark } from './ProviderMark'
import type { CatalogEntry } from './types'
import { sortVendors, vendorHint, vendorLabel } from './vendor-labels'

function VendorCard({ entry, selected, onSelect }: { entry: CatalogEntry; selected: boolean; onSelect: () => void }) {
  const { t } = useTranslation()
  const hint = vendorHint(entry)
  return (
    <button
      type='button'
      onClick={onSelect}
      className={cn(
        'block w-full min-w-0 border-l-2 px-4 py-3 text-left transition-colors',
        selected ? 'border-l-foreground bg-muted' : 'border-l-transparent hover:border-l-border hover:bg-muted/50'
      )}
    >
      <div className='flex min-w-0 items-center gap-2'>
        <ProviderMark provider={entry.name} label={entry.displayName} />
        <span className='min-w-0 truncate text-xs font-medium'>{vendorLabel(entry.name, entry.displayName)}</span>
        {entry.authMode === 'subscription' ? (
          <Pill tone='info' className='shrink-0'>
            {t('providers.rail.oauth')}
          </Pill>
        ) : (
          <Pill tone='mute' className='shrink-0'>
            {t('providers.rail.apiKey')}
          </Pill>
        )}
        {entry.enabled ? (
          <Pill tone='ok' className='ml-auto shrink-0'>
            {t('providers.connect.added')}
          </Pill>
        ) : null}
      </div>
      <div className='mt-0.5 pl-6 text-[12px] text-muted-foreground'>{t(hint.key, hint.values)}</div>
    </button>
  )
}

export function ConnectVendorRail({
  entries,
  selectedName,
  onSelect
}: {
  entries: CatalogEntry[]
  selectedName: string | null
  onSelect: (entry: CatalogEntry) => void
}) {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const visible = sortVendors(entries).filter((entry) => {
    if (needle === '') return true
    const label = vendorLabel(entry.name, entry.displayName).toLowerCase()
    const hint = vendorHint(entry)
    const hintText = t(hint.key, hint.values).toLowerCase()
    return label.includes(needle) || entry.name.toLowerCase().includes(needle) || hintText.includes(needle)
  })
  return (
    <aside className='min-w-0 overflow-y-auto border-border md:border-r'>
      <div className='space-y-2 px-4 pt-5 pb-2'>
        <h2 className='text-[12px] font-semibold uppercase tracking-wider text-muted-foreground'>
          {t('providers.connect.vendor')}
        </h2>
        <div className='flex h-8 items-center gap-2 rounded-md border border-border px-2.5'>
          <i aria-hidden className='ri-search-line text-sm text-muted-foreground' />
          <input
            type='search'
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('providers.connect.filterVendors')}
            aria-label={t('providers.connect.filterVendors')}
            className='min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground'
          />
        </div>
      </div>
      {visible.length === 0 ? (
        <div className='px-4 py-4 text-xs text-muted-foreground'>{t('shell.searchEmpty')}</div>
      ) : (
        visible.map((entry) => (
          <VendorCard
            key={entry.name}
            entry={entry}
            selected={entry.name === selectedName}
            onSelect={() => onSelect(entry)}
          />
        ))
      )}
    </aside>
  )
}
