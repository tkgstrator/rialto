/**
 * The admin API, mounted at /api by src/server.ts, which also puts adminAuth
 * in front of it.
 */
import { type ErrorHandler, Hono, type MiddlewareHandler } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { logServerError } from '@/core/error-log'
import { errorResponse, toGatewayError } from '@/core/error-response'
import { GatewayError } from '@/core/ir'
import dayjs from '@/lib/dayjs'
import { type AccountRouteDeps, createAccountRoutes, prismaAdminAccountStore } from './accounts'
import { type AdminHarnessService, defaultAdminAccountPool, defaultAdminHarnessService } from './harness-bridge'
import { createModelRoutes, type ModelRouteStore, prismaModelRouteStore } from './models'
import { createTokenRoutes, prismaTokenStore, type TokenStore } from './tokens'
import { createUsageRoutes, prismaUsageStore, type UsageStore } from './usage'

export interface AdminDeps {
  tokens: TokenStore
  accounts: AccountRouteDeps['store']
  models: ModelRouteStore
  usage: UsageStore
  pool: AccountRouteDeps['pool']
  harnesses: AdminHarnessService
  now: () => number
}

/**
 * Answers here hold account details and, once each, a token in plain text.
 * Set afterwards, so that it covers refusals too. src/server.ts puts it in
 * front of adminAuth as well, whose 401 and 429 never get as far as this app.
 */
export const noStore: MiddlewareHandler = async (c, next) => {
  await next()
  c.res.headers.set('cache-control', 'no-store')
}

const WRITE_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH'])

/**
 * Behind Cloudflare Access the browser authenticates by cookie, so another
 * site could try to submit a form here. A form cannot send JSON, and a script
 * that does is stopped by the preflight this API never answers.
 */
const requireJson: MiddlewareHandler = async (c, next) => {
  const type = c.req.header('content-type')
  if (WRITE_METHODS.has(c.req.method) && (type === undefined || !/^application\/json\b/i.test(type))) {
    throw new GatewayError('invalid_request', 'Send this request with Content-Type: application/json.')
  }
  await next()
}

const codeOf = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined

// The two Prisma refusals an operator can cause.
const fromStore = (error: unknown): unknown => {
  if (codeOf(error) === 'P2002') return new GatewayError('invalid_request', 'That name is already in use.')
  if (codeOf(error) === 'P2025') return new GatewayError('not_found', 'It no longer exists.')
  return error
}

const onError: ErrorHandler = (error, c) => {
  if (error instanceof HTTPException) return error.getResponse()
  const gatewayError = toGatewayError(fromStore(error))
  if (gatewayError.status >= 500) logServerError(c, error, gatewayError, 'admin request failed')
  return errorResponse(c, gatewayError)
}

export const createAdminRoutes = (deps: Partial<AdminDeps> = {}): Hono => {
  const { tokens, accounts, models, usage, pool, harnesses, now }: AdminDeps = {
    tokens: prismaTokenStore,
    accounts: prismaAdminAccountStore,
    models: prismaModelRouteStore,
    usage: prismaUsageStore,
    pool: defaultAdminAccountPool,
    harnesses: defaultAdminHarnessService,
    now: () => dayjs().valueOf(),
    ...deps
  }
  const app = new Hono()
  app.onError(onError)
  app.use('*', noStore, requireJson)
  app.route('/tokens', createTokenRoutes(tokens, now))
  app.route('/accounts', createAccountRoutes({ store: accounts, pool, harnesses, now }))
  app.route('/models', createModelRoutes(models, accounts))
  app.route('/usage', createUsageRoutes(usage, accounts, now))
  return app
}
