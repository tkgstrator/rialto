/**
 * The Hono app, built without side effects so tests can drive it.
 * src/index.ts is the process entry.
 */
import { randomUUID } from 'node:crypto'
import { Hono, type MiddlewareHandler } from 'hono'
import { compress } from 'hono/compress'
import { HTTPException } from 'hono/http-exception'
import { type AdminDeps, createAdminRoutes, noStore } from './api/admin'
import { type AdminAuthEnv, type ClientAuthEnv, createAdminAuth, createClientAuth } from './core/auth'
import { logServerError, setRequestId } from './core/error-log'
import { errorResponse, toGatewayError } from './core/error-response'
import { GatewayError } from './core/ir'
import { createReadiness, type ReadinessProbe } from './core/readiness'
import { securityHeaders } from './core/security-headers'
import { executeCliHarness } from './gateway/harnesses'
import { createV1BetaRoutes, createV1Routes, type GatewayRouteDeps } from './gateway/routes'
import { logger } from './logger'
import { APP_VERSION } from './version'

const REQUEST_ID_HEADER = 'x-request-id'

// Logs the path without its query: Google clients put their key in `?key=`.
const accessLog: MiddlewareHandler = async (c, next) => {
  const startedAt = performance.now()
  const inbound = c.req.header(REQUEST_ID_HEADER)
  const reqId = inbound !== undefined && /^[\w.-]{1,128}$/.test(inbound) ? inbound : randomUUID()
  c.header(REQUEST_ID_HEADER, reqId)
  setRequestId(c, reqId)
  await next()
  const { status } = c.res
  const { method, path } = c.req
  const durationMs = Math.round(performance.now() - startedAt)
  const line = { reqId, method, path, status, durationMs }
  if (status >= 500) logger.error(line, 'request')
  else if (status >= 400) logger.warn(line, 'request')
  // The UI polls /api, which would drown everything else at info.
  else if (method === 'GET' && path.startsWith('/api/')) logger.debug(line, 'request')
  else logger.info(line, 'request')
}

const CLIENT_PREFIXES = ['/v1/*', '/v1beta/*'] as const
const ADMIN_PREFIX = '/api/*'

export interface ServerOptions {
  clientAuth?: MiddlewareHandler<ClientAuthEnv>
  adminAuth?: MiddlewareHandler<AdminAuthEnv>
  gateway?: GatewayRouteDeps
  admin?: Partial<AdminDeps>
  /** What /ready asks. The database, when left out. */
  readiness?: ReadinessProbe
}

export const createServer = ({
  clientAuth = createClientAuth(),
  adminAuth = createAdminAuth(),
  gateway,
  admin,
  readiness
}: ServerOptions = {}): Hono => {
  const app = new Hono()
  const isReady = createReadiness(readiness)

  // First, so that it covers what is registered later as well: the SPA.
  app.use('*', securityHeaders)

  app.onError((error, c) => {
    // Hono's own refusals (a bad static path, …) are already responses.
    if (error instanceof HTTPException) return error.getResponse()
    const gatewayError = toGatewayError(error)
    if (gatewayError.status >= 500) logServerError(c, error, gatewayError, 'request failed')
    return errorResponse(c, gatewayError)
  })

  // For uptime probes: before every gate, and out of the access log.
  app.get('/health', (c) => c.json({ status: 'ok', version: APP_VERSION }))

  app.get('/ready', async (c) => {
    const ready = await isReady()
    c.header('cache-control', 'no-store')
    return c.json({ status: ready ? 'ready' : 'not_ready' }, ready ? 200 : 503)
  })

  for (const prefix of CLIENT_PREFIXES) app.use(prefix, accessLog, clientAuth)
  app.use(ADMIN_PREFIX, noStore, accessLog, adminAuth)

  const gatewayDeps: GatewayRouteDeps = { cliExecutor: executeCliHarness, ...gateway }
  app.route('/v1', createV1Routes(gatewayDeps))
  app.route('/v1beta', createV1BetaRoutes(gatewayDeps))
  app.route('/api', createAdminRoutes(admin))

  // Last word on the API prefixes, so an unknown endpoint is a JSON 404
  // rather than the SPA's index.html with a 200.
  for (const prefix of [...CLIENT_PREFIXES, ADMIN_PREFIX]) {
    app.all(prefix, (c) => {
      throw new GatewayError('not_found', `No such endpoint: ${c.req.method} ${c.req.path}`)
    })
  }
  return app
}

/**
 * Fallback after static-file serving: missing `/assets/*` files return 404
 * instead of `index.html` with 200 (which would break JS/CSS module loading
 * and poison caches). All other GET routes fall back to the SPA shell.
 */
export const mountSpaFallback = (app: Hono, indexHtml: string): void => {
  app.all('/assets/*', (c) => c.text('Asset not found', 404))
  app.get('/*', (c) => {
    if (c.req.path === '/assets' || c.req.path.startsWith('/assets/')) {
      return c.text('Asset not found', 404)
    }
    return c.html(indexHtml)
  })
}

/**
 * The built SPA, compressed. Mounted after the API, whose handlers answer
 * without calling `next`: compression never sees, and so never holds back,
 * a streamed answer.
 */
export const mountSpa = (app: Hono, staticFiles: MiddlewareHandler, indexHtml: string): void => {
  app.use('/*', compress(), staticFiles)
  mountSpaFallback(app, indexHtml)
}
