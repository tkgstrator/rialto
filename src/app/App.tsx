import { QueryClientProvider } from '@tanstack/react-query'
import { Loader2, RefreshCw } from 'lucide-react'
import { lazy, Suspense, useEffect, useState } from 'react'
import { createBrowserRouter, isRouteErrorResponse, Navigate, RouterProvider, useRouteError } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { Toaster } from '@/components/ui/sonner'
import { AuthGate } from './auth'
import { AppLayout } from './layout'
import { clearOnAuthChange, createQueryClient } from './query-client'

const UsagePage = lazy(() => import('@/pages/UsagePage').then((module) => ({ default: module.UsagePage })))
const TokensPage = lazy(() => import('@/pages/TokensPage').then((module) => ({ default: module.TokensPage })))
const AccountsPage = lazy(() => import('@/pages/AccountsPage').then((module) => ({ default: module.AccountsPage })))

function PageFallback() {
  return (
    <div
      role='status'
      aria-label='Loading page'
      className='flex items-center gap-2 py-12 text-sm text-muted-foreground'
    >
      <Loader2 className='size-4 animate-spin' aria-hidden />
      Loading…
    </div>
  )
}

const describeRouteError = (error: unknown): string => {
  if (isRouteErrorResponse(error)) {
    return error.statusText.length > 0 ? `${error.status} ${error.statusText}` : `Request failed (${error.status}).`
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message
  }
  return 'A newer version of Rialto may be available, or the connection was interrupted.'
}

export function RouteErrorFallback({ error, onReload }: { error?: unknown; onReload?: () => void }) {
  const handleReload = () => {
    if (onReload !== undefined) {
      onReload()
      return
    }
    window.location.reload()
  }

  return (
    <div
      role='alert'
      className='mx-auto flex max-w-md flex-col items-center gap-4 rounded-lg border bg-card px-6 py-10 text-center'
    >
      <div className='flex flex-col gap-1.5'>
        <h1 className='text-lg font-semibold'>This page could not be loaded</h1>
        <p className='text-sm text-muted-foreground'>{describeRouteError(error)}</p>
      </div>
      <Button type='button' onClick={handleReload}>
        <RefreshCw aria-hidden />
        Reload page
      </Button>
    </div>
  )
}

function RouterErrorElement() {
  const error = useRouteError()
  return <RouteErrorFallback error={error} />
}

const createAppRouter = () =>
  createBrowserRouter([
    {
      element: <AppLayout />,
      errorElement: (
        <main className='flex min-h-dvh items-center justify-center bg-background p-6 text-foreground'>
          <RouterErrorElement />
        </main>
      ),
      children: [
        {
          errorElement: <RouterErrorElement />,
          children: [
            {
              path: '/',
              element: (
                <Suspense fallback={<PageFallback />}>
                  <UsagePage />
                </Suspense>
              )
            },
            {
              path: '/tokens',
              element: (
                <Suspense fallback={<PageFallback />}>
                  <TokensPage />
                </Suspense>
              )
            },
            {
              path: '/accounts',
              element: (
                <Suspense fallback={<PageFallback />}>
                  <AccountsPage />
                </Suspense>
              )
            },
            { path: '*', element: <Navigate to='/' replace /> }
          ]
        }
      ]
    }
  ])

export function App() {
  const [router] = useState(createAppRouter)
  const [queryClient] = useState(createQueryClient)

  useEffect(() => clearOnAuthChange(queryClient), [queryClient])

  return (
    <QueryClientProvider client={queryClient}>
      <AuthGate>
        <RouterProvider router={router} />
      </AuthGate>
      <Toaster richColors position='bottom-right' />
    </QueryClientProvider>
  )
}
