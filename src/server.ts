/**
 * The Hono app, built without side effects so tests can drive it.
 * src/index.ts is the process entry.
 */
import { randomUUID } from 'node:crypto'
import { Hono, type MiddlewareHandler } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { type AdminDeps, createAdminRoutes } from './api/admin'
import { adminAuth, type ClientAuthEnv, createClientAuth } from './core/auth'
import { errorResponse, toGatewayError } from './core/error-response'
import { GatewayError } from './core/ir'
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
  gateway?: GatewayRouteDeps
  admin?: Partial<AdminDeps>
}

export const createServer = ({ clientAuth = createClientAuth(), gateway, admin }: ServerOptions = {}): Hono => {
  const app = new Hono()

  app.onError((error, c) => {
    // Hono's own refusals (a bad static path, …) are already responses.
    if (error instanceof HTTPException) return error.getResponse()
    const gatewayError = toGatewayError(error)
    if (gatewayError.status >= 500) {
      logger.error(
        { code: gatewayError.code, status: gatewayError.status, path: c.req.path, message: gatewayError.message },
        'request failed'
      )
    }
    return errorResponse(c, gatewayError)
  })

  // For uptime probes: before every gate, and out of the access log.
  app.get('/health', (c) => c.json({ status: 'ok', version: APP_VERSION }))

  for (const prefix of CLIENT_PREFIXES) app.use(prefix, accessLog, clientAuth)
  app.use(ADMIN_PREFIX, accessLog, adminAuth)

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
