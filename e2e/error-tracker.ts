import { expect, type Page, type Request, type Response } from 'playwright/test'

export interface ExpectedHttpFailure {
  pathname: string
  status: number
  method?: string
  minHits?: number
  maxHits?: number
}

export interface ExpectedRequestFailure {
  pathname: string
  method?: string
  minHits?: number
  maxHits?: number
}

export interface TrackErrorOptions {
  expectedFailures?: readonly ExpectedHttpFailure[]
  expectedRequestFailures?: readonly ExpectedRequestFailure[]
  allowInitialAuthProbe?: boolean
}

export interface ErrorTracker {
  assertClean: () => void
}

interface RecordedConsoleError {
  text: string
  locationPathname: string | undefined
}

const HTTP_STATUS_CONSOLE_RE = /the server responded with a status of (\d{3})\b/
const NETWORK_FAILURE_CONSOLE_RE =
  /Failed to load resource: net::ERR_(?:INTERNET_DISCONNECTED|FAILED|NETWORK_CHANGED|CONNECTION_REFUSED)|Failed to fetch/i

const INITIAL_AUTH_PROBE_RULE: ExpectedHttpFailure = {
  method: 'GET',
  pathname: '/api/accounts',
  status: 401,
  minHits: 1,
  maxHits: 1
}

const parsePathname = (url: string): string | undefined => {
  if (url.length === 0) return undefined
  try {
    return new URL(url).pathname
  } catch {
    return undefined
  }
}

const matchesMethod = (ruleMethod: string | undefined, actualMethod: string | undefined): boolean => {
  if (ruleMethod === undefined || actualMethod === undefined) return true
  return ruleMethod.toUpperCase() === actualMethod.toUpperCase()
}

const matchesFailureRule = (rule: ExpectedHttpFailure, pathname: string, status: number, method?: string): boolean =>
  rule.pathname === pathname && rule.status === status && matchesMethod(rule.method, method)

const matchesRequestFailureRule = (rule: ExpectedRequestFailure, pathname: string, method?: string): boolean =>
  rule.pathname === pathname && matchesMethod(rule.method, method)

const matchesObservedHttpConsoleError = (
  entry: RecordedConsoleError,
  status: number,
  observedResponses: ReadonlySet<string>
): boolean => {
  if (entry.locationPathname !== undefined) {
    return observedResponses.has(`${entry.locationPathname}#${status}`)
  }
  const suffix = `#${status}`
  for (const key of observedResponses) {
    if (key.endsWith(suffix) && entry.text.includes(key.slice(0, -suffix.length))) return true
  }
  return false
}

const matchesObservedNetworkConsoleError = (
  entry: RecordedConsoleError,
  observedFailedRequestPaths: ReadonlySet<string>
): boolean => {
  if (entry.locationPathname !== undefined) {
    return observedFailedRequestPaths.has(entry.locationPathname)
  }
  for (const pathname of observedFailedRequestPaths) {
    if (entry.text.includes(pathname)) return true
  }
  return false
}

const isExpectedConsoleError = (
  entry: RecordedConsoleError,
  observedResponses: ReadonlySet<string>,
  observedFailedRequestPaths: ReadonlySet<string>
): boolean => {
  const statusMatch = HTTP_STATUS_CONSOLE_RE.exec(entry.text)
  if (statusMatch !== null) {
    return matchesObservedHttpConsoleError(entry, Number(statusMatch[1]), observedResponses)
  }
  if (NETWORK_FAILURE_CONSOLE_RE.test(entry.text)) {
    return matchesObservedNetworkConsoleError(entry, observedFailedRequestPaths)
  }
  return false
}

const assertHitBounds = (
  hits: number,
  minHits: number | undefined,
  maxHits: number | undefined,
  label: string
): void => {
  const requiredMin = minHits === undefined ? 1 : minHits
  expect(hits, `Expected ${label} at least ${requiredMin} time(s)`).toBeGreaterThanOrEqual(requiredMin)
  if (maxHits !== undefined) {
    expect(hits, `Expected ${label} at most ${maxHits} time(s)`).toBeLessThanOrEqual(maxHits)
  }
}

const failureReasonOf = (request: Request): string => {
  const reason = request.failure()?.errorText
  return reason === undefined ? 'unknown' : reason
}

export const trackUnexpectedErrors = (page: Page, options: TrackErrorOptions = {}): ErrorTracker => {
  const consoleErrorEvents: RecordedConsoleError[] = []
  const pageErrors: string[] = []
  const unexpectedResponses: string[] = []
  const unexpectedRequestFailures: string[] = []
  const observedExpectedResponses = new Set<string>()
  const observedExpectedFailedRequestPaths = new Set<string>()

  const tracked = [
    ...(options.allowInitialAuthProbe === true ? [{ rule: INITIAL_AUTH_PROBE_RULE, hits: 0 }] : []),
    ...(options.expectedFailures === undefined ? [] : options.expectedFailures.map((rule) => ({ rule, hits: 0 })))
  ]
  const trackedRequestFailures =
    options.expectedRequestFailures === undefined
      ? []
      : options.expectedRequestFailures.map((rule) => ({ rule, hits: 0 }))

  const onResponse = (response: Response): void => {
    const pathname = parsePathname(response.url())
    if (pathname === undefined) return
    const status = response.status()
    const method = response.request().method()
    const matched = tracked.find((entry) => matchesFailureRule(entry.rule, pathname, status, method))
    if (matched !== undefined) {
      matched.hits += 1
      observedExpectedResponses.add(`${pathname}#${status}`)
      if (matched.rule.maxHits !== undefined && matched.hits > matched.rule.maxHits) {
        unexpectedResponses.push(
          `${method} ${pathname} -> ${status} (hit ${matched.hits} > max ${matched.rule.maxHits})`
        )
      }
      return
    }
    if (status >= 500 || status === 401) {
      unexpectedResponses.push(`${method} ${pathname} -> ${status}`)
    }
  }

  const onRequestFailed = (request: Request): void => {
    const reason = failureReasonOf(request)
    if (reason === 'net::ERR_ABORTED') return
    const pathname = parsePathname(request.url())
    if (pathname === undefined) return
    const method = request.method()
    const matched = trackedRequestFailures.find((entry) => matchesRequestFailureRule(entry.rule, pathname, method))
    if (matched === undefined) {
      unexpectedRequestFailures.push(`${method} ${pathname} failed (${reason})`)
      return
    }
    matched.hits += 1
    observedExpectedFailedRequestPaths.add(pathname)
    if (matched.rule.maxHits !== undefined && matched.hits > matched.rule.maxHits) {
      unexpectedRequestFailures.push(
        `${method} ${pathname} failed (${reason}; hit ${matched.hits} > max ${matched.rule.maxHits})`
      )
    }
  }

  page.on('response', onResponse)
  page.on('requestfailed', onRequestFailed)
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    consoleErrorEvents.push({
      text: message.text(),
      locationPathname: parsePathname(message.location().url)
    })
  })
  page.on('pageerror', (error) => {
    pageErrors.push(error.message)
  })

  return {
    assertClean: () => {
      const unexpectedConsoleErrors = consoleErrorEvents
        .filter(
          (entry) => !isExpectedConsoleError(entry, observedExpectedResponses, observedExpectedFailedRequestPaths)
        )
        .map((entry) =>
          entry.locationPathname === undefined ? entry.text : `${entry.text} [${entry.locationPathname}]`
        )

      expect(pageErrors, `Unexpected page errors: ${pageErrors.join(' | ')}`).toEqual([])
      expect(unexpectedResponses, `Unexpected HTTP responses: ${unexpectedResponses.join(' | ')}`).toEqual([])
      expect(unexpectedRequestFailures, `Unexpected failed requests: ${unexpectedRequestFailures.join(' | ')}`).toEqual(
        []
      )
      expect(unexpectedConsoleErrors, `Unexpected console errors: ${unexpectedConsoleErrors.join(' | ')}`).toEqual([])

      for (const entry of tracked) {
        const method = entry.rule.method === undefined ? '*' : entry.rule.method
        assertHitBounds(
          entry.hits,
          entry.rule.minHits,
          entry.rule.maxHits,
          `HTTP failure ${method} ${entry.rule.pathname} -> ${entry.rule.status}`
        )
      }
      for (const entry of trackedRequestFailures) {
        const method = entry.rule.method === undefined ? '*' : entry.rule.method
        assertHitBounds(
          entry.hits,
          entry.rule.minHits,
          entry.rule.maxHits,
          `failed request ${method} ${entry.rule.pathname}`
        )
      }
    }
  }
}
