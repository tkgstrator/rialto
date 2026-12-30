/** The shell around the three screens, and the pieces those screens share. */
import { cn } from 'cn'
import { ChartColumn, KeyRound, Loader2, LogOut, Moon, Server, Sun } from 'lucide-react'
import { useTheme } from 'next-themes'
import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from 'react'
import { NavLink, Outlet, useLocation } from 'react-router-dom'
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
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import dayjs from '@/lib/dayjs'
import { messageOf, type Vendor } from './api-client'
import { executeConfirmation, routeTitle } from './ui-helpers'

export { AccountStatus, StatusDetailPopover } from './account-status'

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
    <Button
      type='button'
      variant='outline'
      size='icon'
      aria-label={`Switch to ${next} theme`}
      onClick={() => setTheme(next)}
    >
      {resolvedTheme === 'dark' ? <Sun /> : <Moon />}
    </Button>
  )
}

export function AppLayout() {
  const { hasToken, authGeneration, signOut } = useContext(AuthContext)
  const { pathname } = useLocation()

  useEffect(() => {
    document.title = routeTitle(pathname)
  }, [pathname])

  return (
    <div className='safe-area-inset flex min-h-dvh flex-col bg-background text-foreground md:flex-row'>
      <header className='sticky top-0 z-30 flex shrink-0 items-center gap-1.5 border-b bg-background/95 px-3 py-2 backdrop-blur supports-[backdrop-filter]:bg-background/85 md:h-dvh md:w-52 md:flex-col md:items-stretch md:gap-4 md:border-r md:border-b-0 md:bg-background md:p-3'>
        <span className='shrink-0 px-1.5 text-sm font-semibold sm:px-2 sm:text-base'>Rialto</span>
        <nav aria-label='Main' className='flex min-w-0 flex-1 items-center gap-1 md:flex-col md:items-stretch'>
          {NAV.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              end={to === '/'}
              className={({ isActive }) =>
                cn(
                  'flex shrink-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50 md:px-2.5 md:py-2',
                  isActive ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-muted/50'
                )
              }
            >
              <Icon className='size-4 max-md:hidden' aria-hidden />
              {label}
            </NavLink>
          ))}
        </nav>
        <div className='flex shrink-0 items-center gap-1.5 md:flex-wrap md:self-start md:gap-2'>
          <ThemeToggle />
          {hasToken ? (
            <Button type='button' variant='outline' size='sm' aria-label='Sign out' onClick={signOut}>
              <LogOut />
              <span className='max-sm:sr-only'>Sign out</span>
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

// Takes only the width the other columns leave, so its text truncates before the table overflows.
export const fluidCellClass = 'w-full min-w-[120px] max-w-0'

interface DataTableProps {
  label: string
  columns: Column[]
  compact?: boolean
  children: ReactNode
}

export function DataTable({ label, columns, compact = false, children }: DataTableProps) {
  return (
    <section aria-label={label} className='overflow-x-auto rounded-lg border bg-card'>
      <table className={cn('w-full text-sm whitespace-nowrap', compact && '[&_td]:px-2 [&_th]:px-2')}>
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
    <div className='flex flex-col items-center gap-3 rounded-lg border border-dashed bg-card px-4 py-10 text-center'>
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
    <div role='alert' className='flex flex-col items-center gap-3 rounded-lg border bg-card px-4 py-10 text-center'>
      <p className='text-sm text-destructive'>{error}</p>
      <Button type='button' variant='outline' onClick={onRetry}>
        Try again
      </Button>
    </div>
  )
}

/** Non-shifting toast with Retry action when a background reload fails on stale data. */
export const useReloadErrorToast = (
  hasData: boolean,
  error: string | undefined,
  errorSeq: number,
  onRetry: () => Promise<void>,
  prefix = 'Refresh failed'
): void => {
  const lastShown = useRef(0)
  const activeToastId = useRef<string | number | undefined>(undefined)
  const latestRetry = useRef(onRetry)
  latestRetry.current = onRetry

  useEffect(() => {
    if (!hasData || error === undefined || errorSeq === 0) {
      if (activeToastId.current !== undefined) {
        toast.dismiss(activeToastId.current)
        activeToastId.current = undefined
      }
      // errorSeq counts per query, so another query's first failure may repeat the last number shown.
      lastShown.current = 0
      return
    }
    if (errorSeq === lastShown.current) return
    lastShown.current = errorSeq
    const retryForError = onRetry
    if (activeToastId.current !== undefined) {
      toast.dismiss(activeToastId.current)
    }
    activeToastId.current = toast.error(`${prefix}: ${error}`, {
      action: {
        label: 'Retry',
        onClick: () => {
          if (latestRetry.current === retryForError) {
            void retryForError()
          }
        }
      }
    })
  }, [hasData, error, errorSeq, onRetry, prefix])

  useEffect(
    () => () => {
      if (activeToastId.current !== undefined) {
        toast.dismiss(activeToastId.current)
        activeToastId.current = undefined
      }
    },
    []
  )
}

export interface Confirmation {
  title: string
  body: string
  action: string
  /** Resolves to true when the action succeeded and the dialog should close. */
  run: () => Promise<boolean> | boolean
}

/** Gate for anything that cannot be undone. Stays open and busy until `run` settles. */
export function ConfirmDialog({ pending, onClose }: { pending: Confirmation | undefined; onClose: () => void }) {
  const [running, setRunning] = useState(false)

  const confirm = async () => {
    if (pending === undefined || running) return
    setRunning(true)
    const outcome = await executeConfirmation(pending.run)
    setRunning(false)
    if (outcome.error !== undefined) {
      toast.error(messageOf(outcome.error))
      return
    }
    if (outcome.close) onClose()
  }

  return (
    <AlertDialog open={pending !== undefined} onOpenChange={(open) => (open || running ? undefined : onClose())}>
      {pending === undefined ? null : (
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className='break-all'>{pending.title}</AlertDialogTitle>
            <AlertDialogDescription>{pending.body}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={running}>Cancel</AlertDialogCancel>
            <Button type='button' variant='destructive' disabled={running} onClick={() => void confirm()}>
              {running ? <Loader2 className='animate-spin' aria-hidden /> : null}
              {running ? 'Working…' : pending.action}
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
} as const satisfies Record<Vendor, string>

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
const full = new Intl.NumberFormat('en')

export const formatCompact = (value: number): string => compact.format(value)
export const formatNumber = (value: number): string => full.format(value)

export const formatCost = (usd: number | null): string => {
  if (usd === null) return '—'
  return `$${usd.toFixed(usd > 0 && usd < 1 ? 4 : 2)}`
}

export const formatTime = (iso: string | null): string => (iso === null ? '—' : dayjs(iso).format('MMM D, HH:mm'))
