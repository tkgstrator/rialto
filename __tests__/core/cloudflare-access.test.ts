/**
 * Access assertion verification.
 *
 * Every test here describes a way someone could get in who should not.
 * The audience check is the one most easily left out and the most
 * costly to omit: without it, any Access application on the same team
 * mints tokens this origin would accept.
 */
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { createSign, generateKeyPairSync } from 'node:crypto'
import { readAccessConfig, verifyAccessJwt } from '@/core/cloudflare-access'
import { createServer } from '@/server'
import { withEnv } from './env-vars'

const TEAM = 'example.cloudflareaccess.com'
const AUD = 'aud-tag-for-this-app'
const CONFIG = { teamDomain: TEAM, aud: AUD }

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const other = generateKeyPairSync('rsa', { modulusLength: 2048 })

const jwk = publicKey.export({ format: 'jwk' })
const KID = 'test-kid'

const b64url = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')

function sign(claims: Record<string, unknown>, key = privateKey, header: Record<string, unknown> = {}): string {
  const head = b64url({ alg: 'RS256', kid: KID, ...header })
  const body = b64url(claims)
  const signer = createSign('RSA-SHA256')
  signer.update(`${head}.${body}`)
  signer.end()
  return `${head}.${body}.${signer.sign(key).toString('base64url')}`
}

const validClaims = () => ({
  iss: `https://${TEAM}`,
  aud: [AUD],
  exp: Math.floor(Date.now() / 1000) + 600,
  email: 'operator@example.com',
  sub: 'user-1'
})

const keysResponse = () => Response.json({ keys: [{ kid: KID, kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256' }] })
const fetchSpy = spyOn(globalThis, 'fetch')

beforeEach(() => {
  fetchSpy.mockImplementation(Object.assign(async () => keysResponse(), { preconnect: () => undefined }))
})

afterEach(() => {
  fetchSpy.mockReset()
})

afterAll(() => {
  fetchSpy.mockRestore()
})

describe('verifyAccessJwt', () => {
  test('accepts an assertion signed by the team key for this audience', async () => {
    const identity = await verifyAccessJwt(sign(validClaims()), CONFIG)
    expect(identity?.email).toBe('operator@example.com')
    expect(identity?.subject).toBe('user-1')
  })

  test('rejects a token minted for a different application on the same team', async () => {
    // The whole point of checking aud: this signature is genuine and the
    // issuer is right, but the token was not issued for this app.
    const claims = { ...validClaims(), aud: ['some-other-app'] }
    expect(await verifyAccessJwt(sign(claims), CONFIG)).toBeNull()
  })

  test('rejects a token from a different team', async () => {
    const claims = { ...validClaims(), iss: 'https://attacker.cloudflareaccess.com' }
    expect(await verifyAccessJwt(sign(claims), CONFIG)).toBeNull()
  })

  test('rejects a signature made with a key the team never published', async () => {
    expect(await verifyAccessJwt(sign(validClaims(), other.privateKey), CONFIG)).toBeNull()
  })

  test('rejects an expired assertion', async () => {
    const claims = { ...validClaims(), exp: Math.floor(Date.now() / 1000) - 1 }
    expect(await verifyAccessJwt(sign(claims), CONFIG)).toBeNull()
  })

  test('rejects an assertion that never expires', async () => {
    expect(await verifyAccessJwt(sign({ ...validClaims(), exp: undefined }), CONFIG)).toBeNull()
  })

  test('rejects a payload whose signature does not cover it', async () => {
    // Swap the payload after signing — the classic tampering attempt.
    const token = sign(validClaims())
    const [head, , sig] = token.split('.')
    const forged = `${head}.${b64url({ ...validClaims(), email: 'attacker@example.com' })}.${sig}`
    expect(await verifyAccessJwt(forged, CONFIG)).toBeNull()
  })

  test('rejects an unsigned "alg: none" token', async () => {
    const head = b64url({ alg: 'none', kid: KID })
    const body = b64url(validClaims())
    expect(await verifyAccessJwt(`${head}.${body}.`, CONFIG)).toBeNull()
  })

  test('rejects a token signed with an unknown key id', async () => {
    expect(await verifyAccessJwt(sign(validClaims(), privateKey, { kid: 'not-published' }), CONFIG)).toBeNull()
  })

  test('rejects malformed input rather than throwing', async () => {
    expect(await verifyAccessJwt('', CONFIG)).toBeNull()
    expect(await verifyAccessJwt('not.a.jwt', CONFIG)).toBeNull()
    expect(await verifyAccessJwt('onlyonepart', CONFIG)).toBeNull()
  })

  test('rejects everything when the JWKS cannot be fetched', async () => {
    fetchSpy.mockImplementation(
      Object.assign(async () => new Response('down', { status: 503 }), { preconnect: () => undefined })
    )
    // Fail closed: an unreachable identity provider is not a reason to let a
    // request through. Another team, so that no key is cached for it.
    const teamDomain = 'unreachable.cloudflareaccess.com'
    const claims = { ...validClaims(), iss: `https://${teamDomain}` }
    expect(await verifyAccessJwt(sign(claims), { teamDomain, aud: AUD })).toBeNull()
  })

  test('accepts a bare-string aud as well as an array', async () => {
    expect(await verifyAccessJwt(sign({ ...validClaims(), aud: AUD }), CONFIG)).not.toBeNull()
  })
})

test('adminAuth admits a verified assertion and refuses a forged one', async () => {
  await withEnv({ ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD }, async () => {
    const status = async (assertion: string) =>
      (await createServer().request('/api/x', { headers: { 'cf-access-jwt-assertion': assertion } })).status
    // 404: past the gate, where nothing is mounted yet.
    expect(await status(sign(validClaims()))).toBe(404)
    expect(await status(sign(validClaims(), other.privateKey))).toBe(401)
  })
})

describe('readAccessConfig', () => {
  const read = async (domain: string | undefined, aud: string | undefined) => {
    const result: { config: ReturnType<typeof readAccessConfig> } = { config: null }
    await withEnv({ ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: aud }, () => {
      result.config = readAccessConfig()
    })
    return result.config
  }

  test('a half configuration authenticates nothing', async () => {
    // Verifying a signature without checking the audience would accept every
    // app on the team, so one value alone must not enable Access.
    expect(await read(TEAM, undefined)).toBeNull()
    expect(await read(undefined, AUD)).toBeNull()
    expect(await read('   ', AUD)).toBeNull()
  })

  test.each([TEAM, `${TEAM}/`, `https://${TEAM}`, `https://${TEAM}/`, `  HTTPS://${TEAM}  `])(
    'reads the team domain typed as %p',
    async (domain) => expect(await read(domain, AUD)).toEqual({ teamDomain: TEAM, aud: AUD })
  )
})
