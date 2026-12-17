import { cn } from 'cn'
import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { useConfig } from '@/components/ConfigProvider'
import { ProviderMark } from '@/components/rialto/providers/ProviderMark'
import { modelPickerProviderLabel } from '@/components/rialto/providers/vendor-labels'
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList
} from '@/components/ui/command'
import { NAV } from './shell-navigation'

export function NavSearch({ open, onOpenChange }: { open: boolean; onOpenChange: (next: boolean) => void }) {
  const { t } = useTranslation()
  const { config } = useConfig()
  const navigate = useNavigate()
  const go = useCallback(
    (href: string) => {
      onOpenChange(false)
      navigate(href)
    },
    [navigate, onOpenChange]
  )
  const providers = config === null ? [] : config.Providers
  return (
    <CommandDialog open={open} onOpenChange={onOpenChange} title={t('shell.search')}>
      <Command>
        <CommandInput placeholder={t('shell.searchPlaceholder')} />
        <CommandList className='max-h-[420px]'>
          <CommandEmpty>{t('shell.searchEmpty')}</CommandEmpty>
          {NAV.map((section) => (
            <CommandGroup key={section.id} heading={section.children.length === 0 ? undefined : t(section.labelKey)}>
              {section.children.length === 0 ? (
                <CommandItem value={t(section.labelKey)} onSelect={() => go(section.href)}>
                  <i aria-hidden className={cn(section.icon, 'text-base leading-none opacity-80')} />
                  {t(section.labelKey)}
                </CommandItem>
              ) : (
                section.children.map((child) => (
                  <CommandItem
                    key={child.id}
                    value={`${t(section.labelKey)} ${t(child.labelKey)}`}
                    onSelect={() => go(child.href)}
                  >
                    <i aria-hidden className={cn(child.icon, 'text-base leading-none opacity-80')} />
                    {t(child.labelKey)}
                  </CommandItem>
                ))
              )}
            </CommandGroup>
          ))}
          {providers.length > 0 ? (
            <CommandGroup heading={t('shell.searchProviders')}>
              {providers.map((provider) => {
                const label = modelPickerProviderLabel(provider.name, provider)
                return (
                  <CommandItem
                    key={provider.name}
                    value={`${t('shell.navProviders')} ${label} ${provider.name}`}
                    onSelect={() => go(`/providers/${encodeURIComponent(provider.name)}`)}
                  >
                    <ProviderMark provider={provider.name} label={label} />
                    <span>{label}</span>
                    {label !== provider.name ? (
                      <span className='ml-auto truncate font-mono text-[11px] text-muted-foreground'>
                        {provider.name}
                      </span>
                    ) : null}
                  </CommandItem>
                )
              })}
            </CommandGroup>
          ) : null}
        </CommandList>
        <div className='flex items-center gap-4 border-t border-border px-3 py-2 text-[11px] text-muted-foreground'>
          <span className='inline-flex items-center gap-1'>
            <kbd className='rounded border border-border bg-muted/50 px-1 font-mono text-[10px]'>↑↓</kbd>
            {t('shell.searchHintNavigate')}
          </span>
          <span className='inline-flex items-center gap-1'>
            <kbd className='rounded border border-border bg-muted/50 px-1 font-mono text-[10px]'>↵</kbd>
            {t('shell.searchHintOpen')}
          </span>
          <span className='ml-auto inline-flex items-center gap-1'>
            <kbd className='rounded border border-border bg-muted/50 px-1 font-mono text-[10px]'>Esc</kbd>
            {t('shell.searchHintClose')}
          </span>
        </div>
      </Command>
    </CommandDialog>
  )
}
