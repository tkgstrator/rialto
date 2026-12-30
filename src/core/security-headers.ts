/**
 * What a browser may do with a response of ours. The admin UI holds the
 * operator's token, so nothing but its own files may run in or around it.
 */
import type { MiddlewareHandler } from 'hono'

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  // Recharts, Radix and sonner set style attributes and add style elements.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'"
].join('; ')

const HEADERS = [
  ['content-security-policy', CONTENT_SECURITY_POLICY],
  ['referrer-policy', 'no-referrer'],
  ['x-content-type-options', 'nosniff'],
  // For browsers that do not know frame-ancestors.
  ['x-frame-options', 'DENY']
] as const

export const securityHeaders: MiddlewareHandler = async (c, next) => {
  await next()
  // Afterwards: a handler that returns a Response of its own, as streams and
  // static files do, would drop what was set before it.
  for (const [name, value] of HEADERS) c.res.headers.set(name, value)
}
