/**
 * Cloudflare Access JWT verification for /api/*.
 *
 * Access authenticates the operator at the edge and forwards the result
 * as a signed assertion in `Cf-Access-Jwt-Assertion`. Verifying that
 * signature is what makes the header trustworthy: the header alone is
 * forgeable by anything that can reach the origin directly, which is
 * precisely the case a tunnel does not rule out.
 *
 * Three checks, all required:
 *   - signature against the team's published JWKS
 *   - `iss` equals the team domain, so another team's token is not
 *     accepted
 *   - `aud` contains this application's AUD tag, so a token minted for
 *     a different app on the same team is not accepted either
 *
 * The last one is the easy one to skip and the one that matters most:
 * without it, anyone your team lets into any Access application can
 * reach this one.
 *
 * jose does the checking, and keeps the team's keys.
 */

import { createRemoteJWKSet, customFetch, type FetchImplementation, jwtVerify } from 'jose'
import { z } from 'zod'
import dayjs from '@/lib/dayjs'

const COOLDOWN_MS = 30_000

const JWKS_OPTIONS = {
  timeoutDuration: 5000,
  // A key id that is not in the cache usually means the keys were rotated, so
  // they are fetched again. The key id comes from an unverified header,
  // though: without a limit, anyone could make every request fetch.
  cooldownDuration: COOLDOWN_MS,
  cacheMaxAge: 60 * 60 * 1000
}

const IdentitySchema = z.object({
  email: z.string().nonempty().optional(),
  sub: z.string().nonempty().optional()
})

interface AccessIdentity {
  email: string | null
  subject: string | null
}

interface AccessConfig {
  teamDomain: string
  aud: string
}

/**
 * Reduce a team domain to the bare host this module builds URLs from.
 *
 * Pasting the domain with its scheme is the most likely way to type
 * this field, and the consequences used to be invisible until it was
 * too late: `https://https://team…/cdn-cgi/access/certs` fetches
 * nothing, and the `iss` comparison below never matches, so every admin
 * request is rejected with no way back through the browser.
 */
function normalizeTeamDomain(value: string): string {
  return value
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '')
}

/**
 * Access is configured only when BOTH values are present. A half
 * configuration must not authenticate anything — verifying a signature
 * without checking the audience would accept every app on the team.
 */
export function readAccessConfig(): AccessConfig | null {
  const teamDomain = process.env.ACCESS_TEAM_DOMAIN
  const aud = process.env.ACCESS_AUD
  if (typeof teamDomain !== 'string' || teamDomain.trim().length === 0) return null
  if (typeof aud !== 'string' || aud.trim().length === 0) return null
  const host = normalizeTeamDomain(teamDomain)
  return host.length === 0 ? null : { teamDomain: host, aud: aud.trim() }
}

/**
 * jose's cooldown starts when keys arrive, so while the team's endpoint is
 * down every request would try it again. Counting from the start of each
 * attempt covers all the ways one can fail, and never outlasts jose's own
 * cooldown after one that succeeds.
 */
const createLimitedFetch = (): FetchImplementation => {
  const state: { attemptedAtMs: number | null } = { attemptedAtMs: null }
  return async (url, options) => {
    const nowMs = dayjs().valueOf()
    // The distance, so that a clock set back does not prolong the wait.
    if (state.attemptedAtMs !== null && Math.abs(nowMs - state.attemptedAtMs) < COOLDOWN_MS) {
      throw new Error('The signing keys could not be fetched a moment ago.')
    }
    state.attemptedAtMs = nowMs
    return fetch(url, options)
  }
}

type KeySet = ReturnType<typeof createRemoteJWKSet>

// One per team, as each holds its own cache. The team comes from the
// environment, so there is no more than a handful.
const keySets = new Map<string, KeySet>()

function keySetOf(teamDomain: string): KeySet {
  const existing = keySets.get(teamDomain)
  if (existing !== undefined) return existing
  const created = createRemoteJWKSet(new URL(`https://${teamDomain}/cdn-cgi/access/certs`), {
    ...JWKS_OPTIONS,
    [customFetch]: createLimitedFetch()
  })
  keySets.set(teamDomain, created)
  return created
}

/**
 * Verify an assertion and return who it says is calling.
 *
 * Returns null on every failure — malformed, wrong issuer, wrong
 * audience, expired, unknown key, unreachable JWKS. The caller turns
 * that into a 401; there is deliberately no way to distinguish the
 * reasons from outside, and no path that returns an identity without a
 * verified signature.
 */
export async function verifyAccessJwt(assertion: string, config: AccessConfig): Promise<AccessIdentity | null> {
  try {
    const { payload } = await jwtVerify(assertion, keySetOf(config.teamDomain), {
      algorithms: ['RS256'],
      issuer: `https://${config.teamDomain}`,
      audience: config.aud,
      // jose checks an expiry that is there, but does not ask for one.
      requiredClaims: ['exp']
    })
    const identity = IdentitySchema.safeParse(payload)
    if (!identity.success) return null
    const { email, sub } = identity.data
    return { email: email === undefined ? null : email, subject: sub === undefined ? null : sub }
  } catch {
    return null
  }
}
