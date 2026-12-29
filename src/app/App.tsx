import { KeyRound } from 'lucide-react'
import { type FormEvent, useCallback, useEffect, useId, useMemo, useState } from 'react'
import { createBrowserRouter, Navigate, RouterProvider } from 'react-router-dom'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Toaster } from '@/components/ui/sonner'
import { AccountsPage } from '@/pages/AccountsPage'
import { TokensPage } from '@/pages/TokensPage'
import { UsagePage } from '@/pages/UsagePage'
import { clearAdminToken, getAdminToken, messageOf, subscribeAuthState, verifyAdminToken } from './api-client'
import { AppLayout, AuthContext, FormField } from './layout'

const router = createBrowserRouter([
  {
    element: <AppLayout />,
    children: [
      { path: '/', element: <UsagePage /> },
      { path: '/tokens', element: <TokensPage /> },
      { path: '/accounts', element: <AccountsPage /> },
      { path: '*', element: <Navigate to='/' replace /> }
    ]
  }
])

function AdminSignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const inputId = useId()
  const [token, setToken] = useState('')
  const [submitting, setSubmitting] = useState(false)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setSubmitting(true)
    try {
      await verifyAdminToken(token)
      setToken('')
      toast.success('Signed in')
      onSignedIn()
    } catch (error) {
      toast.error(messageOf(error))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className='safe-area-inset flex min-h-dvh items-center justify-center bg-background p-4 text-foreground'>
      <Card className='w-full max-w-sm'>
        <CardHeader>
          <CardTitle className='flex items-center gap-2 text-lg'>
            <KeyRound className='size-4' aria-hidden />
            Sign in to Rialto
          </CardTitle>
        </CardHeader>
        <form onSubmit={submit} noValidate>
          <CardContent className='flex flex-col gap-4'>
            <FormField label='Enter RIALTO_ADMIN_TOKEN' htmlFor={inputId}>
              <Input
                id={inputId}
                type='password'
                autoComplete='current-password'
                placeholder='RIALTO_ADMIN_TOKEN'
                value={token}
                onChange={(event) => setToken(event.target.value)}
              />
            </FormField>
          </CardContent>
          <CardFooter className='mt-4 justify-end'>
            <Button type='submit' disabled={submitting || token.trim().length === 0}>
              {submitting ? 'Signing in…' : 'Sign in'}
            </Button>
          </CardFooter>
        </form>
      </Card>
    </div>
  )
}

export function App() {
  const [authRequired, setAuthRequired] = useState(false)
  const [hasToken, setHasToken] = useState(() => getAdminToken() !== null)
  const [authGeneration, setAuthGeneration] = useState(0)

  useEffect(
    () =>
      subscribeAuthState((event) => {
        setHasToken(getAdminToken() !== null)
        if (event.unauthorized) setAuthRequired(true)
      }),
    []
  )

  const signOut = useCallback(() => {
    clearAdminToken()
    setHasToken(false)
    setAuthGeneration((value) => value + 1)
    toast.success('Signed out')
  }, [])

  const signedIn = useCallback(() => {
    setHasToken(getAdminToken() !== null)
    setAuthRequired(false)
    setAuthGeneration((value) => value + 1)
  }, [])

  const session = useMemo(() => ({ hasToken, authGeneration, signOut }), [hasToken, authGeneration, signOut])

  return (
    <AuthContext.Provider value={session}>
      {authRequired ? <AdminSignIn onSignedIn={signedIn} /> : <RouterProvider router={router} />}
      {/* Top centre: at the bottom they cover the buttons of an open dialog. */}
      <Toaster richColors position='top-center' />
    </AuthContext.Provider>
  )
}
