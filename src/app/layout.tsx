/** The shell around the three screens, and the pieces those screens share. */
import { cn } from 'cn'
import { Ban, ChartColumn, CircleCheck, Clock, KeyRound, LogOut, Moon, Server, Sun, TriangleAlert } from 'lucide-react'
import { useTheme } from 'next-themes'
import { createContext, type ReactNode, useContext } from 'react'
import { NavLink, Outlet } from 'react-router-dom'
import { toast } from 'sonner'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import dayjs from '@/lib/dayjs'
import { type Account, messageOf } from './api-client'

export interface AuthSession {
  hasToken: boolean
  authGeneration: number
  signOut: () => void
}

export const AuthContext = createContext<AuthSession>({
  hasToken: false,
  authGeneration: 0,
  signOut: () => undefined
})

const NAV = [
  { to: '/', label: 'Usage', icon: ChartColumn },
  { to: '/tokens', label: 'Tokens', icon: KeyRound },
  { to: '/accounts', label: 'Accounts', icon: Server }
] as const

function ThemeToggle() {
  // resolvedTheme, not theme: "system" must flip to the opposite of what shows.
  const { resolvedTheme, setTheme } = useTheme()
  const next = resolvedTheme === 'dark' ? 'light' : 'dark'
  return (
    <Button variant='outline' size='icon' aria-label={`Switch to ${next} theme`} onClick={() => setTheme(next)}>
      {resolvedTheme === 'dark' ? <Sun /> : <Moon />}
    </Button>
  )
}

export function AppLayout() {
  const { hasToken, authGeneration, signOut } = useContext(AuthContext)
  return (
    <div className='safe-area-inset flex min-h-dvh flex-col bg-background text-foreground md:flex-row'>
      <header className='flex shrink-0 items-center gap-1 border-b px-3 py-2 md:sticky md:top-0 md:h-dvh md:w-52 md:flex-col md:items-stretch md:gap-4 md:border-r md:border-b-0 md:p-3'>
        <span className='px-2 text-base font-semibold max-sm:hidden'>Rialto</span>
        <nav aria-label='Main' className='flex flex-1 gap-1 md:flex-col'>
          {NAV.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              end={to === '/'}
              className={({ isActive }) =>
                cn(
                  'flex items-center gap-2 rounded-md px-2.5 py-2 text-sm font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50',
                  isActive ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-muted/50'
                )
              }
            >
              <Icon className='size-4 max-sm:hidden' aria-hidden />
              {label}
            </NavLink>
          ))}
        </nav>
        <div className='flex items-center gap-2 md:flex-wrap md:self-start'>
          <ThemeToggle />
          {hasToken ? (
            <Button variant='outline' size='sm' aria-label='Sign out' onClick={signOut}>
              <LogOut />
              Sign out
            </Button>
          ) : null}
        </div>
      </header>
      <main className='min-w-0 flex-1 p-4 md:p-8'>
        <div className='mx-auto flex max-w-6xl flex-col gap-8'>
          <Outlet key={authGeneration} />
        </div>
      </main>
    </div>
  )
}

export function PageHeader({ title, purpose, children }: { title: string; purpose: string; children?: ReactNode }) {
  return (
    <div className='flex flex-wrap items-end justify-between gap-3'>
      <div className='min-w-0'>
        <h1 className='text-2xl font-semibold'>{title}</h1>
        <p className='text-sm text-muted-foreground'>{purpose}</p>
      </div>
      {children === undefined ? null : <div className='flex flex-wrap items-center gap-2'>{children}</div>}
    </div>
  )
}

export interface Column {
  label: string
  numeric?: boolean
}

export const cellClass = 'px-3 py-2 align-middle'
export const numericClass = 'px-3 py-2 text-right align-middle tabular-nums'

export function DataTable({ label, columns, children }: { label: string; columns: Column[]; children: ReactNode }) {
  return (
    <section aria-label={label} className='overflow-x-auto rounded-lg border'>
      <table className='w-full text-sm whitespace-nowrap'>
        <thead className='border-b bg-muted/50 text-xs text-muted-foreground'>
          <tr>
            {columns.map((column) => (
              <th
                key={column.label}
                scope='col'
                className={cn('px-3 py-2 font-medium', column.numeric === true ? 'text-right' : 'text-left')}
              >
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className='divide-y'>{children}</tbody>
      </table>
    </section>
  )
}

export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className='flex flex-col items-center gap-3 rounded-lg border border-dashed px-4 py-10 text-center'>
      <p className='text-sm text-muted-foreground'>{title}</p>
      {children}
    </div>
  )
}

/** What a list shows until it has data: placeholders, or why there is none. */
export function Pending({ error, onRetry }: { error: string | undefined; onRetry: () => void }) {
  if (error === undefined) {
    return (
      <div role='status' aria-label='Loading' className='flex flex-col gap-2'>
        <Skeleton className='h-9 w-full' />
        <Skeleton className='h-9 w-full' />
        <Skeleton className='h-9 w-full' />
      </div>
    )
  }
  return (
    <div role='alert' className='flex flex-col items-center gap-3 rounded-lg border px-4 py-10 text-center'>
      <p className='text-sm text-destructive'>{error}</p>
      <Button variant='outline' onClick={onRetry}>
        Try again
      </Button>
    </div>
  )
}

export interface Confirmation {
  title: string
  body: string
  action: string
  run: () => void
}

/** Gate for anything that cannot be undone. Open while `pending` is set. */
export function ConfirmDialog({ pending, onClose }: { pending: Confirmation | undefined; onClose: () => void }) {
  return (
    <AlertDialog open={pending !== undefined} onOpenChange={(open) => (open ? undefined : onClose())}>
      {pending === undefined ? null : (
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className='break-all'>{pending.title}</AlertDialogTitle>
            <AlertDialogDescription>{pending.body}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button
              variant='destructive'
              onClick={() => {
                pending.run()
                onClose()
              }}
            >
              {pending.action}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      )}
    </AlertDialog>
  )
}

export function FormField({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) {
  return (
    <div className='flex min-w-0 flex-col gap-1.5'>
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
    </div>
  )
}

export function AccountStatus({ account }: { account: Account }) {
  if (!account.enabled) {
    return (
      <Badge variant='outline'>
        <Ban />
        Disabled
      </Badge>
    )
  }
  if (account.authStatus === 'invalid') {
    return (
      <Badge variant='destructive' title={account.authError === null ? undefined : account.authError}>
        <TriangleAlert />
        Sign-in refused
      </Badge>
    )
  }
  if (account.kind === 'cli_harness' && account.authStatus === 'unknown') {
    return (
      <Badge variant='secondary'>
        <KeyRound />
        Needs sign-in
      </Badge>
    )
  }
  if (account.cooldownUntil !== null) {
    return (
      <span className='flex flex-col items-start gap-0.5'>
        <Badge variant='secondary' title={account.cooldownReason === null ? undefined : account.cooldownReason}>
          <Clock />
          Cooling down
        </Badge>
        <span className='text-xs text-muted-foreground'>Until {formatTime(account.cooldownUntil)}</span>
      </span>
    )
  }
  return (
    <Badge variant='outline'>
      <CircleCheck />
      Ready
    </Badge>
  )
}

/** Run a change and report it as a toast. False when it was refused. */
export const mutate = async (change: () => Promise<unknown>, done: string): Promise<boolean> => {
  try {
    await change()
  } catch (error) {
    toast.error(messageOf(error))
    return false
  }
  toast.success(done)
  return true
}

// ------------------------------------------------------------- formatting

export const VENDOR_LABELS = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  gemini: 'Gemini',
  openai_compat: 'OpenAI-compatible',
  claude_cli: 'Claude CLI',
  codex_cli: 'Codex CLI',
  agy_cli: 'agy CLI'
} as const

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
const full = new Intl.NumberFormat('en')

export const formatCompact = (value: number): string => compact.format(value)
export const formatNumber = (value: number): string => full.format(value)

export const formatCost = (usd: number | null): string => {
  if (usd === null) return '—'
  return `$${usd.toFixed(usd > 0 && usd < 1 ? 4 : 2)}`
}

export const formatTime = (iso: string | null): string => (iso === null ? '—' : dayjs(iso).format('MMM D, HH:mm'))
