/**
 * Query-associated resource state machine used by `useResource`.
 *
 * Isolates async request tracking and stale-reload invalidation so unit tests
 * can verify A -> B failures and stale Retry closures deterministically.
 */

export interface ResourceState<T> {
  data: T | undefined
  dataQueryId: number | undefined
  dataQueryToken: unknown
  error: string | undefined
  errorQueryId: number | undefined
  errorQueryToken: unknown
  errorSeq: number
  loading: boolean
  queryId: number
}

export interface ResourceView<T> {
  data: T | undefined
  error: string | undefined
  errorSeq: number
  loading: boolean
  queryId: number
}

export interface ResourceController<T> {
  getState: () => ResourceState<T>
  getActiveQueryId: () => number
  activate: (queryToken: unknown, load: (signal: AbortSignal) => Promise<T>) => number
  reloadFor: (expectedQueryId: number) => () => Promise<void>
  run: (expectedQueryId: number) => Promise<void>
  abort: () => void
}

export const createInitialResourceState = <T>(): ResourceState<T> => ({
  data: undefined,
  dataQueryId: undefined,
  dataQueryToken: undefined,
  error: undefined,
  errorQueryId: undefined,
  errorQueryToken: undefined,
  errorSeq: 0,
  loading: true,
  queryId: 1
})

export const selectResourceView = <T>(state: ResourceState<T>, currentQueryToken: unknown): ResourceView<T> => {
  const matchesData = state.dataQueryToken === currentQueryToken
  const matchesError = state.errorQueryToken === currentQueryToken
  return {
    data: matchesData ? state.data : undefined,
    error: matchesError ? state.error : undefined,
    errorSeq: matchesError ? state.errorSeq : 0,
    loading: state.loading || (!matchesData && !matchesError),
    queryId: state.queryId
  }
}

const retainedData = <T>(
  state: ResourceState<T>,
  expectedQueryId: number
): Pick<ResourceState<T>, 'data' | 'dataQueryId' | 'dataQueryToken'> =>
  state.dataQueryId === expectedQueryId
    ? { data: state.data, dataQueryId: state.dataQueryId, dataQueryToken: state.dataQueryToken }
    : { data: undefined, dataQueryId: undefined, dataQueryToken: undefined }

const buildLoadingState = <T>(previous: ResourceState<T>, queryId: number): ResourceState<T> => ({
  ...retainedData(previous, queryId),
  error: undefined,
  errorQueryId: undefined,
  errorQueryToken: undefined,
  errorSeq: previous.errorSeq,
  loading: true,
  queryId
})

const buildSuccessState = <T>(
  previous: ResourceState<T>,
  data: T,
  queryId: number,
  queryToken: unknown
): ResourceState<T> => ({
  data,
  dataQueryId: queryId,
  dataQueryToken: queryToken,
  error: undefined,
  errorQueryId: undefined,
  errorQueryToken: undefined,
  errorSeq: previous.errorSeq,
  loading: false,
  queryId
})

const buildErrorState = <T>(
  previous: ResourceState<T>,
  error: string,
  queryId: number,
  queryToken: unknown
): ResourceState<T> => ({
  ...retainedData(previous, queryId),
  error,
  errorQueryId: queryId,
  errorQueryToken: queryToken,
  errorSeq: previous.errorSeq + 1,
  loading: false,
  queryId
})

export const createResourceController = <T>(
  initialQueryToken: unknown,
  initialLoad: (signal: AbortSignal) => Promise<T>,
  onStateChange: (next: ResourceState<T>) => void,
  formatError: (error: unknown) => string
): ResourceController<T> => {
  const internal: {
    activeQueryId: number
    activeQueryToken: unknown
    latestLoad: (signal: AbortSignal) => Promise<T>
    inFlight: AbortController | null
    state: ResourceState<T>
  } = {
    activeQueryId: 1,
    activeQueryToken: initialQueryToken,
    latestLoad: initialLoad,
    inFlight: null,
    state: createInitialResourceState<T>()
  }

  const commit = (next: ResourceState<T>): void => {
    internal.state = next
    onStateChange(next)
  }

  const abort = (): void => {
    internal.inFlight?.abort()
    internal.inFlight = null
  }

  const activate = (queryToken: unknown, load: (signal: AbortSignal) => Promise<T>): number => {
    internal.latestLoad = load
    if (internal.activeQueryToken !== queryToken) {
      abort()
      internal.activeQueryToken = queryToken
      internal.activeQueryId += 1
    }
    return internal.activeQueryId
  }

  const isCurrent = (signal: AbortSignal, expectedQueryId: number): boolean =>
    !signal.aborted && expectedQueryId === internal.activeQueryId

  const run = async (expectedQueryId: number): Promise<void> => {
    if (expectedQueryId !== internal.activeQueryId) return
    abort()
    const controller = new AbortController()
    internal.inFlight = controller
    const queryToken = internal.activeQueryToken
    const load = internal.latestLoad
    commit(buildLoadingState(internal.state, expectedQueryId))
    try {
      const data = await load(controller.signal)
      if (isCurrent(controller.signal, expectedQueryId)) {
        commit(buildSuccessState(internal.state, data, expectedQueryId, queryToken))
      }
    } catch (error) {
      if (isCurrent(controller.signal, expectedQueryId)) {
        commit(buildErrorState(internal.state, formatError(error), expectedQueryId, queryToken))
      }
    }
  }

  const reloadFor =
    (expectedQueryId: number): (() => Promise<void>) =>
    () =>
      run(expectedQueryId)

  return {
    getState: () => internal.state,
    getActiveQueryId: () => internal.activeQueryId,
    activate,
    reloadFor,
    run,
    abort
  }
}
