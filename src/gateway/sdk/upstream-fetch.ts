/**
 * The `fetch` the vendor SDKs are given.
 *
 * An account's own base URL is input like any other: its name can resolve to
 * this machine or to a cloud metadata service, today or only after it was
 * checked. So the address is looked up here, judged, and then connected to
 * directly, and redirects go through the same steps.
 */
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { readEnv } from '@/core/env'
import { kindOfAddress } from '@/core/ip-policy'
import { GatewayError } from '@/core/ir'
import type { Account } from '@/generated/prisma/client'
import { logger } from '@/logger'

export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/** Bun gives up on an idle socket after 5 minutes; the callers' limits decide. */
const patientFetch: Fetch = (input, init) => fetch(input, { ...init, timeout: false })

const DNS_TIMEOUT_MS = 10_000
const MAX_REDIRECTS = 3

interface Address {
  address: string
  family: number
}

interface PinnedInit extends RequestInit {
  tls?: { serverName: string }
}

/** Exactly "true", like every setting that opens something. */
export const allowsPrivateUpstreams = (): boolean => readEnv('RIALTO_ALLOW_PRIVATE_UPSTREAMS') === 'true'

export interface GuardedFetchDeps {
  resolve: (hostname: string) => Promise<Address[]>
  send: (url: string, init: PinnedInit) => Promise<Response>
  allowPrivate: () => boolean
}

const DEFAULTS: GuardedFetchDeps = {
  // IPv4 first: containers often have IPv6 addresses to go to but no route.
  resolve: (hostname) => lookup(hostname, { all: true, order: 'ipv4first' }),
  send: patientFetch,
  allowPrivate: allowsPrivateUpstreams
}

/** `service_unavailable` moves on to the next account without resting this one. */
const refuse = (host: string, why: string): GatewayError => {
  logger.warn({ host, why }, 'refused to connect to an upstream base URL')
  return new GatewayError('service_unavailable', 'The upstream account is not set up correctly.', {
    cause: new Error(`${host}: ${why}`)
  })
}

const withoutBrackets = (hostname: string): string => hostname.replace(/^\[|\]$/g, '')

const abortable = <T>(work: Promise<T>, signal: AbortSignal): Promise<T> =>
  new Promise((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason)
    if (signal.aborted) onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })

const judge = (host: string, addresses: Address[], allowPrivate: boolean): Address[] => {
  if (addresses.length === 0) throw refuse(host, 'the name has no address')
  // One bad address is enough: which one gets used is not ours to choose.
  const kinds = new Set(addresses.map(({ address }) => kindOfAddress(address)))
  if (kinds.has('forbidden')) throw refuse(host, 'it resolves to a link-local, metadata or reserved address')
  if (kinds.has('private') && !allowPrivate) {
    throw refuse(host, 'it resolves to a private address; RIALTO_ALLOW_PRIVATE_UPSTREAMS=true allows that')
  }
  return addresses
}

const NOT_CONNECTED: ReadonlySet<unknown> = new Set([
  'ConnectionRefused',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'FailedToOpenSocket'
])

const neverConnected = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && NOT_CONNECTED.has(error.code)

/** Connects to `address`, while name and certificate stay those of `url`. */
const pin = (url: URL, { address, family }: Address, init: RequestInit): [string, PinnedInit] => {
  const pinned = new URL(url)
  pinned.hostname = family === 6 ? `[${address}]` : address
  const headers = new Headers(init.headers)
  headers.set('host', url.host)
  const serverName = url.hostname.replace(/\.$/, '')
  // A pooled connection is found again by address alone, and several names
  // can share one address; each request gets a connection of its own.
  return [
    pinned.href,
    { ...init, headers, keepalive: false, ...(url.protocol === 'https:' && { tls: { serverName } }) }
  ]
}

const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])

/** The next stop, or an error when going there would leak or lose something. */
const redirectTarget = (from: URL, response: Response, method: string, location: string): URL => {
  const to = URL.canParse(location, from.href) ? new URL(location, from) : null
  if (to === null) throw refuse(from.host, 'it redirects to something that is not a URL')
  const isSameHost = to.hostname === from.hostname && to.port === from.port
  // The request carries the account's key and the client's prompt.
  if (!isSameHost || (to.protocol !== from.protocol && to.protocol !== 'https:')) {
    throw refuse(from.host, `it redirects to another origin (${to.host})`)
  }
  const keepsMethod = response.status === 307 || response.status === 308 || method === 'GET' || method === 'HEAD'
  if (!keepsMethod) throw refuse(from.host, `it answers ${method} with a ${response.status} redirect`)
  return to
}

// Vite's dev server runs on Node, whose fetch cannot be told a server name.
// There the check stands without the pin.
const canPin = typeof Bun !== 'undefined'

export const createGuardedFetch = (overrides: Partial<GuardedFetchDeps> = {}): Fetch => {
  const { resolve, send, allowPrivate }: GuardedFetchDeps = { ...DEFAULTS, ...overrides }

  const addressesOf = async (url: URL, signal: AbortSignal | null | undefined): Promise<Address[]> => {
    const host = withoutBrackets(url.hostname)
    const family = isIP(host)
    if (family !== 0) return judge(host, [{ address: host, family }], allowPrivate())
    const timeout = AbortSignal.timeout(DNS_TIMEOUT_MS)
    const limit = signal === null || signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    return judge(host, await abortable(resolve(host), limit), allowPrivate())
  }

  const sendToFirst = async (url: URL, [first, ...others]: Address[], init: RequestInit): Promise<Response> => {
    const [href, pinned] = canPin ? pin(url, first, init) : [url.href, init]
    try {
      return await send(href, pinned)
    } catch (error) {
      // Nothing was sent yet, so another address may still be tried.
      if (others.length === 0 || !neverConnected(error)) throw error
      return sendToFirst(url, others, init)
    }
  }

  const go = async (url: URL, init: RequestInit, redirectsLeft: number): Promise<Response> => {
    // Bun's fetch also reads file:, data: and blob: URLs.
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw refuse(url.host, `it is a ${url.protocol} URL`)
    const response = await sendToFirst(url, await addressesOf(url, init.signal), { ...init, redirect: 'manual' })
    const location = response.headers.get('location')
    if (!REDIRECTS.has(response.status) || location === null) return response
    await response.body?.cancel()
    if (redirectsLeft === 0) throw refuse(url.host, 'it redirects too often')
    const method = init.method === undefined ? 'GET' : init.method.toUpperCase()
    return go(redirectTarget(url, response, method, location), init, redirectsLeft - 1)
  }

  return (input, init = {}) => {
    if (!(input instanceof Request)) return go(new URL(input), init, MAX_REDIRECTS)
    const { method, headers, body, signal } = input
    return go(new URL(input.url), { method, headers, body, signal, ...init }, MAX_REDIRECTS)
  }
}

const guardedFetch = createGuardedFetch()

/** The vendors' own addresses are constants here and need no checking. */
export const fetchFor = ({ baseUrl }: Pick<Account, 'baseUrl'>): Fetch =>
  baseUrl === null || baseUrl.trim().length === 0 ? patientFetch : guardedFetch

// Bun's `fetch` type also has a `preconnect` property nobody calls.
export const asFetch = (send: Fetch): typeof fetch =>
  Object.assign((...args: Parameters<Fetch>) => send(...args), { preconnect: fetch.preconnect })
