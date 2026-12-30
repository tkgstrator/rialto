/**
 * Session gate and sign-in screen. Prevents flashing dashboard screens or
 * firing unauthenticated /api/* requests before auth resolves.
 */
import { KeyRound, Loader2, RefreshCw } from 'lucide-react'
import {
  type FormEvent,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState
} from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardFooter, CardHeader } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import {
  checkAdminAuth,
  clearAdminToken,
  getAdminToken,
  messageOf,
  subscribeAuthState,
  verifyAdminToken
} from './api-client'
import { AuthContext, FormField } from './layout'

interface AdminTokenFieldProps {
  token: string
  error: string | null
  inputRef?: Ref<HTMLInputElement>
  onChange: (token: string) => void
}

export function AdminTokenField({ token, error, inputRef, onChange }: AdminTokenFieldProps) {
  const inputId = useId()
  const errorId = useId()
  return (
    <FormField label='Enter RIALTO_ADMIN_TOKEN' htmlFor={inputId}>
      <Input
        ref={inputRef}
        id={inputId}
        type='password'
        autoComplete='current-password'
        placeholder='RIALTO_ADMIN_TOKEN'
        aria-invalid={error !== null}
        aria-describedby={error === null ? undefined : errorId}
        value={token}
        onChange={(event) => onChange(event.target.value)}
      />
      {/* The slot keeps its height while empty, so that an error does not move the button. */}
      <div className='min-h-5 text-sm text-destructive'>
        {error === null ? null : (
          <p id={errorId} role='alert'>
            {error}
          </p>
        )}
      </div>
    </FormField>
  )
}

export function AdminSignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [token, setToken] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    document.title = 'Sign in · Rialto'
  }, [])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (token.trim().length === 0) {
      setError('Enter the admin token.')
      inputRef.current?.focus()
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      await verifyAdminToken(token)
      setToken('')
      toast.success('Signed in')
      onSignedIn()
    } catch (failure) {
      setError(messageOf(failure))
      inputRef.current?.focus()
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <main className='safe-area-inset flex min-h-dvh items-center justify-center bg-background p-4 text-foreground'>
      <Card className='w-full max-w-sm'>
        <CardHeader>
          <h1 className='flex items-center gap-2 text-lg leading-none font-semibold'>
            <KeyRound className='size-4' aria-hidden />
            Sign in to Rialto
          </h1>
        </CardHeader>
        <form onSubmit={submit} noValidate>
          <CardContent className='flex flex-col gap-4'>
            <AdminTokenField
              token={token}
              error={error}
              inputRef={inputRef}
              onChange={(next) => {
                setToken(next)
                setError(null)
              }}
            />
          </CardContent>
          <CardFooter className='mt-1 justify-end'>
            <Button type='submit' disabled={submitting || token.trim().length === 0}>
              {submitting ? 'Signing in…' : 'Sign in'}
            </Button>
          </CardFooter>
        </form>
      </Card>
    </main>
  )
}

type GateState =
  | { status: 'checking' }
  | { status: 'authenticated' }
  | { status: 'unauthorized' }
  | { status: 'error'; message: string }

export function AuthGate({ children }: { children: ReactNode }) {
  const [gate, setGate] = useState<GateState>({ status: 'checking' })
  const [hasToken, setHasToken] = useState(() => getAdminToken() !== null)
  const [authGeneration, setAuthGeneration] = useState(0)
  const checkController = useRef<AbortController | null>(null)

  const probeSession = useCallback(async () => {
    checkController.current?.abort()
    const controller = new AbortController()
    checkController.current = controller
    setGate({ status: 'checking' })
    try {
      const outcome = await checkAdminAuth(controller.signal)
      if (!controller.signal.aborted) setGate(outcome)
    } catch {
      // Aborted by unmount or a newer check.
    }
  }, [])

  useEffect(() => {
    void probeSession()
    return () => checkController.current?.abort()
  }, [probeSession])

  useEffect(
    () =>
      subscribeAuthState((event) => {
        setHasToken(getAdminToken() !== null)
        if (event.unauthorized) setGate({ status: 'unauthorized' })
      }),
    []
  )

  const signOut = useCallback(() => {
    clearAdminToken()
    setHasToken(false)
    setGate({ status: 'unauthorized' })
    setAuthGeneration((value) => value + 1)
    toast.success('Signed out')
  }, [])

  const signedIn = useCallback(() => {
    setHasToken(getAdminToken() !== null)
    setGate({ status: 'authenticated' })
    setAuthGeneration((value) => value + 1)
  }, [])

  const session = useMemo(() => ({ hasToken, authGeneration, signOut }), [hasToken, authGeneration, signOut])

  return (
    <AuthContext.Provider value={session}>
      {gate.status === 'checking' ? (
        <main className='safe-area-inset flex min-h-dvh items-center justify-center bg-background p-4 text-foreground'>
          <div
            role='status'
            aria-label='Checking session'
            className='flex items-center gap-2 text-sm text-muted-foreground'
          >
            <Loader2 className='size-4 animate-spin' aria-hidden />
            Loading…
          </div>
        </main>
      ) : null}
      {gate.status === 'error' ? (
        <main className='safe-area-inset flex min-h-dvh items-center justify-center bg-background p-4 text-foreground'>
          <Card className='w-full max-w-sm'>
            <CardHeader>
              <h1 className='text-lg leading-none font-semibold'>Unable to connect</h1>
            </CardHeader>
            <CardContent>
              <p role='alert' className='text-sm text-destructive'>
                {gate.message}
              </p>
            </CardContent>
            <CardFooter className='justify-end'>
              <Button type='button' variant='outline' onClick={() => void probeSession()}>
                <RefreshCw />
                Try again
              </Button>
            </CardFooter>
          </Card>
        </main>
      ) : null}
      {gate.status === 'unauthorized' ? <AdminSignIn onSignedIn={signedIn} /> : null}
      {gate.status === 'authenticated' ? children : null}
    </AuthContext.Provider>
  )
}
