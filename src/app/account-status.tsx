import { Ban, CircleCheck, CircleDashed, Clock, FileCheck, Info, KeyRound, TriangleAlert } from 'lucide-react'
import { type ReactNode, useSyncExternalStore } from 'react'
import { Badge } from '@/components/ui/badge'
import { Popover, PopoverContent, PopoverHeader, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import dayjs from '@/lib/dayjs'
import type { Account, ProbeAuthState } from './api-client'
import { readAccountProbeState, resolveAccountStatus, subscribeProbeCache } from './ui-helpers'

const formatShortTime = (iso: string | null): string => (iso === null ? '—' : dayjs(iso).format('MMM D, HH:mm'))

export function StatusDetailPopover({
  triggerLabel,
  heading,
  detail,
  children
}: {
  triggerLabel: string
  heading: string
  detail: string
  children: ReactNode
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type='button'
          aria-label={triggerLabel}
          className='inline-flex items-center rounded-4xl outline-none focus-visible:ring-3 focus-visible:ring-ring/50'
        >
          {children}
        </button>
      </PopoverTrigger>
      <PopoverContent align='start' className='w-72 gap-1.5 p-3 text-xs'>
        <PopoverHeader>
          <PopoverTitle className='text-xs font-medium'>{heading}</PopoverTitle>
        </PopoverHeader>
        <p className='break-words text-muted-foreground'>{detail}</p>
      </PopoverContent>
    </Popover>
  )
}

function DetailBadge({
  variant,
  icon,
  label,
  triggerLabel,
  heading,
  detail
}: {
  variant: 'destructive' | 'secondary'
  icon: ReactNode
  label: string
  triggerLabel: string
  heading: string
  detail: string | null
}) {
  const badge = (
    <Badge variant={variant} className={detail === null ? undefined : 'cursor-pointer'}>
      {icon}
      {label}
      {detail === null ? null : <Info aria-hidden />}
    </Badge>
  )
  if (detail === null) return badge
  return (
    <StatusDetailPopover triggerLabel={triggerLabel} heading={heading} detail={detail}>
      {badge}
    </StatusDetailPopover>
  )
}

export function AccountStatus({ account, probeState }: { account: Account; probeState?: ProbeAuthState }) {
  const cachedState = useSyncExternalStore(
    subscribeProbeCache,
    () => readAccountProbeState(account),
    () => readAccountProbeState(account)
  )
  const resolved = resolveAccountStatus(account, probeState === undefined ? cachedState : probeState)

  if (resolved.kind === 'disabled') {
    return (
      <Badge variant='outline'>
        <Ban />
        {resolved.label}
      </Badge>
    )
  }
  if (resolved.kind === 'invalid') {
    return (
      <DetailBadge
        variant='destructive'
        icon={<TriangleAlert />}
        label={resolved.label}
        triggerLabel={`${resolved.label} — View error details for ${account.name}`}
        heading={account.kind === 'api_key' ? 'API key error' : 'Sign-in error'}
        detail={resolved.detail}
      />
    )
  }
  if (resolved.kind === 'credentials_found') {
    return (
      <Badge variant='secondary'>
        <FileCheck />
        {resolved.label}
      </Badge>
    )
  }
  if (resolved.kind === 'needs_sign_in') {
    return (
      <Badge variant='secondary'>
        <KeyRound />
        {resolved.label}
      </Badge>
    )
  }
  if (resolved.kind === 'not_tested') {
    return (
      <Badge variant='secondary'>
        <CircleDashed />
        {resolved.label}
      </Badge>
    )
  }
  if (resolved.kind === 'cooldown') {
    return (
      <span className='flex flex-col items-start gap-0.5'>
        <DetailBadge
          variant='secondary'
          icon={<Clock />}
          label={resolved.label}
          triggerLabel={`${resolved.label} — View error details for ${account.name}`}
          heading='Cooldown reason'
          detail={resolved.detail}
        />
        <span className='text-xs text-muted-foreground'>Until {formatShortTime(account.cooldownUntil)}</span>
      </span>
    )
  }
  return (
    <Badge variant='outline'>
      <CircleCheck />
      {resolved.label}
    </Badge>
  )
}
