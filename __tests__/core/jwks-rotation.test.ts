/** Cloudflare replaces its signing keys without notice. */
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { createSign, generateKeyPairSync } from 'node:crypto'
import { verifyAccessJwt } from '@/core/cloudflare-access'

const AUD = 'aud'
const createKey = (kid: string) => ({ kid, ...generateKeyPairSync('rsa', { modulusLength: 2048 }) })
type Key = ReturnType<typeof createKey>
const before = createKey('before')
const after = createKey('after')

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
const sign = (teamDomain: string, key: Key, kid = key.kid): string => {
  const claims = { iss: `https://${teamDomain}`, aud: [AUD], exp: Math.floor(Date.now() / 1000) + 600, email: 'a@b.c' }
  const signed = `${encode({ alg: 'RS256', kid })}.${encode(claims)}`
  return `${signed}.${createSign('RSA-SHA256').update(signed).sign(key.privateKey).toString('base64url')}`
}

const published: { keys: Key[]; isDown: boolean; fetches: number } = { keys: [], isDown: false, fetches: 0 }
const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
  Object.assign(
    async () => {
      published.fetches += 1
      await Bun.sleep(5)
      if (published.isDown) return new Response('down', { status: 503 })
      const keys = published.keys.map(({ kid, publicKey }) => ({ ...publicKey.export({ format: 'jwk' }), kid }))
      return Response.json({ keys })
    },
    { preconnect: () => undefined }
  )
)
beforeEach(() => {
  Object.assign(published, { keys: [before], isDown: false, fetches: 0 })
})
afterAll(() => {
  fetchSpy.mockRestore()
})

/** Its own team each time: the cache is the module's. */
const setup = (name: string) => {
  const teamDomain = `${name}.cloudflareaccess.com`
  const verify = (key: Key, kid?: string) => verifyAccessJwt(sign(teamDomain, key, kid), { teamDomain, aud: AUD })
  return { verify }
}

describe('a key id that is not in the cache', () => {
  test('fetches the keys again, once for all who ask', async () => {
    const { verify } = setup('rotated')
    expect(await verify(before)).not.toBeNull()
    expect(published.fetches).toBe(1)
    published.keys = [before, after]
    const identities = await Promise.all(Array.from({ length: 10 }, () => verify(after)))
    expect(identities.every((identity) => identity?.email === 'a@b.c')).toBe(true)
    expect(published.fetches).toBe(2)
    expect(await verify(before)).not.toBeNull()
    expect(published.fetches).toBe(2)
  })

  test('cannot be used to make every request fetch', async () => {
    const { verify } = setup('flooded')
    await verify(before)
    for (const kid of ['x1', 'x2', 'x3', 'x4']) expect(await verify(after, kid)).toBeNull()
    expect(published.fetches).toBe(2)
  })

  test('keeps the known keys when the fetch fails', async () => {
    const { verify } = setup('unreachable-later')
    await verify(before)
    published.isDown = true
    expect(await verify(after)).toBeNull()
    expect(await verify(before)).not.toBeNull()
    expect(published.fetches).toBe(2)
  })

  test('does not make a forged signature good', async () => {
    const { verify } = setup('forged')
    await verify(before)
    published.keys = [before, after]
    expect(await verify(before, 'after')).toBeNull()
  })
})

test('the first requests share one fetch', async () => {
  const { verify } = setup('cold')
  await Promise.all(Array.from({ length: 5 }, () => verify(before)))
  expect(published.fetches).toBe(1)
})
