/**
 * The two front doors.
 *
 *   - clientAuth guards /v1 and /v1beta: issued access tokens only.
 *   - createAdminAuth guards /api: Cloudflare Access, RIALTO_ADMIN_TOKEN, or, when
 *     RIALTO_TRUST_LOCAL=true, a browser on this machine.
 *
 * Neither has a permissive default. Whatever is unset, unreachable or
 * unreadable ends in a refusal.
 */
import { isIP } from 'node:net'
import type { Context, MiddlewareHandler } from 'hono'
import { z } from 'zod'
import { getPrismaClient } from '@/db/client'
import type { AccessToken } from '@/generated/prisma/client'
import dayjs from '@/lib/dayjs'
import { logger } from '@/logger'
import { readAccessConfig, verifyAccessJwt } from './cloudflare-access'
import { hashToken, looksLikeAccessToken, secretsMatch } from './crypto'
import { readEnv } from './env'
import { kindOfAddress } from './ip-policy'
import { GatewayError } from './ir'
import { isLocalRequest, peerAddress } from './local-request'
import { bareModelName } from './model-name'
import { pendingWrites } from './pending-writes'
import { createRateLimiter, type RateLimitDecision, type RateLimiter, rateLimiter } from './rate-limit'

export type ClientToken = Pick<
  AccessToken,
  'id' | 'name' | 'restrictModels' | 'allowedModels' | 'rpmLimit' | 'tpmLimit' | 'expiresAt'
>

export interface ClientAuthEnv {
  Variables: { accessToken: ClientToken }
}

interface Admin {
  via: 'cloudflare_access' | 'admin_token' | 'local'
  email: string | null
}

export interface AdminAuthEnv {
  Variables: { admin: Admin }
}

export interface AccessTokenStore {
  findByHash: (tokenHash: string) => Promise<ClientToken | null>
  recordUse: (tokenId: string, at: Date) => Promise<void>
}

const prismaTokenStore: AccessTokenStore = {
  findByHash: async (tokenHash) => getPrismaClient().accessToken.findUnique({ where: { tokenHash } }),
  // updateMany: a token revoked in the meantime is not an error.
  recordUse: async (id, at) => {
    await getPrismaClient().accessToken.updateMany({
      where: { id },
      data: { lastUsedAt: at, requestCount: { increment: 1 } }
    })
  }
}

const bearerOf = (c: Context): string | undefined => {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(headerOf(c, 'authorization'))
  return match === null ? undefined : match[1]
}

const headerOf = (c: Context, name: string): string => {
  const value = c.req.header(name)
  return value === undefined ? '' : value.trim()
}

/** Anthropic's, Google's, everyone's, then Google's REST form in the URL. */
const presentedToken = (c: Context): string | undefined =>
  [headerOf(c, 'x-api-key'), headerOf(c, 'x-goog-api-key'), bearerOf(c), c.req.query('key')].find(
    (value) => value !== undefined && value.length > 0
  )

const resolveToken = async (c: Context, store: AccessTokenStore, nowMs: number): Promise<ClientToken> => {
  const presented = presentedToken(c)
  if (presented === undefined) {
    throw new GatewayError(
      'authentication_failed',
      'No access token was sent. Send one as Authorization: Bearer <token>.'
    )
  }
  // Unknown, malformed and expired read the same from outside.
  const refusal = new GatewayError('authentication_failed', 'The access token is invalid, revoked or expired.')
  if (!looksLikeAccessToken(presented)) throw refusal
  const token = await store.findByHash(hashToken(presented)).catch((cause: unknown) => {
    // Not a 401: a client told its key is bad may discard a good one.
    throw new GatewayError('service_unavailable', 'Access tokens cannot be checked right now.', { cause })
  })
  if (token === null) throw refusal
  if (token.expiresAt !== null && token.expiresAt.getTime() <= nowMs) throw refusal
  return token
}

export const isModelAllowed = (token: Pick<ClientToken, 'restrictModels' | 'allowedModels'>, model: string): boolean =>
  !token.restrictModels || token.allowedModels.map(bareModelName).includes(bareModelName(model))

const NamedModelSchema = z.object({ model: z.string().nonempty() })

// Hono keeps the parsed body, so the route can read it again.
const readBody = async (c: Context): Promise<unknown> => {
  try {
    if (!/^multipart\/form-data/i.test(headerOf(c, 'content-type'))) return await c.req.json()
    // A form can repeat a field, and readers differ on which one counts. Only
    // an unambiguous model can be checked.
    const models = (await c.req.formData()).getAll('model')
    return models.length === 1 ? { model: models[0] } : {}
  } catch (cause) {
    throw new GatewayError('invalid_request', 'The request body could not be parsed.', { cause })
  }
}

const V1BETA_MODELS_PREFIX = '/v1beta/models/'

/** Gemini names the model in the path, every other surface in the body. */
const requestedModel = async (c: Context): Promise<string | null> => {
  if (c.req.path.startsWith('/v1beta/')) {
    if (!c.req.path.startsWith(V1BETA_MODELS_PREFIX)) return null
    const segment = c.req.path.slice(V1BETA_MODELS_PREFIX.length)
    if (segment.length === 0 || segment.includes('/')) return null
    try {
      const decoded = decodeURIComponent(segment)
      const at = decoded.lastIndexOf(':')
      if (at <= 0) return null
      const model = decoded.slice(0, at)
      return model.length === 0 ? null : model
    } catch {
      return null
    }
  }
  const parsed = NamedModelSchema.safeParse(await readBody(c))
  return parsed.success ? parsed.data.model : null
}

const enforceModel = async (c: Context, token: ClientToken): Promise<void> => {
  if (!token.restrictModels) return
  const model = await requestedModel(c)
  if (model === null)
    throw new GatewayError('invalid_request', 'This access token requires the request to name a model.')
  if (!isModelAllowed(token, model)) {
    throw new GatewayError('permission_denied', 'This access token may not use the requested model.')
  }
}

const enforceLimit = (decision: RateLimitDecision, what: string): void => {
  if (decision.allowed) return
  const { retryAfterSeconds } = decision
  throw new GatewayError(
    'rate_limited',
    `This access token is over its ${what} limit. Retry in ${retryAfterSeconds}s.`,
    {
      retryAfterSeconds
    }
  )
}

interface ClientAuthDeps {
  store: AccessTokenStore
  limiter: Pick<RateLimiter, 'checkAndConsumeRpm' | 'checkTpm'>
  now: () => number
}

/**
 * Throws a GatewayError on refusal; the app's error handler renders it in
 * the caller's envelope.
 *
 * Model and rate limits apply to calls, not to GETs. Listing models spends
 * nothing, and some SDKs do it before every call. The listing itself must be
 * filtered with isModelAllowed.
 */
export const createClientAuth = (deps: Partial<ClientAuthDeps> = {}): MiddlewareHandler<ClientAuthEnv> => {
  const { store, limiter, now }: ClientAuthDeps = {
    store: prismaTokenStore,
    limiter: rateLimiter,
    now: () => dayjs().valueOf(),
    ...deps
  }
  return async (c, next) => {
    const token = await resolveToken(c, store, now())
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      await enforceModel(c, token)
      // Tokens first: that check counts nothing, so a request it refuses
      // does not use up the request allowance as well.
      enforceLimit(limiter.checkTpm(token.id, token.tpmLimit), 'tokens-per-minute')
      enforceLimit(limiter.checkAndConsumeRpm(token.id, token.rpmLimit), 'requests-per-minute')
    }
    c.set('accessToken', token)
    // Not awaited: the client should not wait on bookkeeping.
    pendingWrites.track(
      store.recordUse(token.id, dayjs(now()).toDate()).catch((err: unknown) => {
        logger.error({ err, accessTokenId: token.id }, 'could not record access token use')
      })
    )
    await next()
  }
}

const identifyByAccess = async (c: Context): Promise<Admin | null> => {
  const access = readAccessConfig()
  const assertion = headerOf(c, 'cf-access-jwt-assertion')
  if (access === null || assertion.length === 0) return null
  const identity = await verifyAccessJwt(assertion, access)
  return identity === null ? null : { via: 'cloudflare_access', email: identity.email }
}

const isAdminToken = (presented: string): boolean => {
  const expected = readEnv('RIALTO_ADMIN_TOKEN')
  return expected !== undefined && secretsMatch(presented, expected)
}

/**
 * Who a wrong token is held against. Every visitor through a tunnel has the
 * tunnel's address, so where Cloudflare is in front its own header tells them
 * apart. It counts only from a private peer: from any other, the client could
 * have made it up, and with it a fresh allowance for every guess.
 */
const guesserOf = (c: Context): string => {
  const peer = peerAddress(c)
  if (peer === null) return 'unknown'
  const forwarded = headerOf(c, 'cf-connecting-ip')
  const address = peer.replace(/^::ffff:(?=[\d.]+$)/i, '')
  const isBehindCloudflare = readAccessConfig() !== null && kindOfAddress(address) === 'private'
  return isBehindCloudflare && isIP(forwarded) !== 0 ? forwarded : address
}

export const ADMIN_FAILURES_PER_MINUTE = 10

interface AdminAuthDeps {
  /** Counts wrong tokens where clientAuth counts spent ones. */
  failures: Pick<RateLimiter, 'checkTpm' | 'recordTokens'>
  maxFailures: number
}

/**
 * RIALTO_ADMIN_TOKEN is the one credential here that can be guessed. Only
 * wrong tokens count, but an address that has sent ADMIN_FAILURES_PER_MINUTE
 * of them gets 429 for every token, the right one included, until the window
 * clears; otherwise guessing could simply go on. Cloudflare Access sign-ins
 * and other addresses keep working.
 */
export const createAdminAuth = (deps: Partial<AdminAuthDeps> = {}): MiddlewareHandler<AdminAuthEnv> => {
  const { failures, maxFailures }: AdminAuthDeps = {
    failures: createRateLimiter(),
    maxFailures: ADMIN_FAILURES_PER_MINUTE,
    ...deps
  }

  const identifyByToken = (c: Context): Admin | null => {
    const presented = bearerOf(c)
    if (presented === undefined) return null
    const guesser = guesserOf(c)
    const decision = failures.checkTpm(guesser, maxFailures)
    if (!decision.allowed) {
      const { retryAfterSeconds } = decision
      throw new GatewayError('rate_limited', `Too many failed sign-ins. Retry in ${retryAfterSeconds}s.`, {
        retryAfterSeconds
      })
    }
    if (isAdminToken(presented)) return { via: 'admin_token', email: null }
    failures.recordTokens(guesser, 1)
    return null
  }

  return async (c, next) => {
    const admin = await identifyByAccess(c)
    // Exactly "true": this one opens the door, so nothing else may.
    const isTrustedLocal = readEnv('RIALTO_TRUST_LOCAL') === 'true' && isLocalRequest(c)
    const identified = admin === null && !isTrustedLocal ? identifyByToken(c) : admin
    if (identified === null && !isTrustedLocal) {
      throw new GatewayError(
        'authentication_failed',
        'Sign in through Cloudflare Access, or send RIALTO_ADMIN_TOKEN as Authorization: Bearer <token>.'
      )
    }
    c.set('admin', identified === null ? { via: 'local', email: null } : identified)
    await next()
  }
}

/** Whether anyone at all could pass createAdminAuth's check with the current settings. */
export const isAdminAccessConfigured = (): boolean =>
  readAccessConfig() !== null || readEnv('RIALTO_ADMIN_TOKEN') !== undefined || readEnv('RIALTO_TRUST_LOCAL') === 'true'
