/**
 * Whether a request was made on the machine Rialto runs on.
 *
 * The peer address alone does not say so: a tunnel or reverse proxy on the
 * same host (cloudflared, `tailscale serve`) connects from loopback too, so
 * trusting it would open the admin API to whoever the proxy lets through.
 * All of these must hold, and anything that cannot be determined counts as
 * not local:
 *
 *   - the connection comes from a loopback address
 *   - `Host` is a loopback name, which a proxied request does not have and
 *     a DNS-rebinding page cannot fake
 *   - no header a proxy adds is present
 *   - a browser's `Origin`, when sent, is loopback as well, so that a page
 *     on another site cannot use the operator's browser to reach the API
 */
import type { Context } from 'hono'

const LOOPBACK_NAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]'])

const FORWARDING_HEADERS = [
  'cf-connecting-ip',
  'cf-ray',
  'cf-access-jwt-assertion',
  'forwarded',
  'tailscale-user-login',
  'via',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip'
]

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/** Bun passes its server as the second argument of `fetch`, which Hono exposes as `c.env`. */
const isBunServer = (env: unknown): env is { requestIP: (request: Request) => { address: string } | null } =>
  isRecord(env) && typeof env.requestIP === 'function'

export const peerAddress = (c: Context): string | null => {
  const env: unknown = c.env
  if (isBunServer(env)) {
    const peer = env.requestIP(c.req.raw)
    return peer === null ? null : peer.address
  }
  // Vite's dev server runs on Node and passes the incoming message instead.
  if (!isRecord(env) || !isRecord(env.incoming) || !isRecord(env.incoming.socket)) return null
  const address = env.incoming.socket.remoteAddress
  return typeof address === 'string' ? address : null
}

const isLoopbackAddress = (address: string): boolean =>
  address === '::1' || /^(::ffff:)?127(\.\d{1,3}){3}$/i.test(address)

const hasLoopbackHost = (url: string): boolean => URL.canParse(url) && LOOPBACK_NAMES.has(new URL(url).hostname)

export const isLocalRequest = (c: Context): boolean => {
  const peer = peerAddress(c)
  if (peer === null || !isLoopbackAddress(peer)) return false
  if (FORWARDING_HEADERS.some((name) => c.req.header(name) !== undefined)) return false
  const host = c.req.header('host')
  if (host === undefined || !hasLoopbackHost(`http://${host}`)) return false
  const origin = c.req.header('origin')
  return origin === undefined || hasLoopbackHost(origin)
}
