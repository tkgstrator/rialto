/** The cache behind `useResource`, and the rule that it never outlives a session. */
import { QueryClient } from '@tanstack/react-query'
import { subscribeAuthState } from './api-client'

export const createQueryClient = (): QueryClient =>
  new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        gcTime: 0,
        // The default pauses requests while offline, which would leave a screen loading instead of saying why.
        networkMode: 'always'
      }
    }
  })

/** Drops everything cached, and aborts what is in flight, on sign-in, sign-out and session expiry. */
export const clearOnAuthChange = (queryClient: QueryClient): (() => void) =>
  subscribeAuthState(() => queryClient.clear())
