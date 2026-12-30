/** Guessing RIALTO_ADMIN_TOKEN. */
import { expect, test } from 'bun:test'
import { ADMIN_FAILURES_PER_MINUTE, createAdminAuth } from '@/core/auth'
import { createRateLimiter } from '@/core/rate-limit'
import { createServer } from '@/server'
import { withEnv } from './env-vars'

const ENV = { RIALTO_ADMIN_TOKEN: 'admin-secret' }
const WRONG = { authorization: 'Bearer wrong' }
const RIGHT = { authorization: 'Bearer admin-secret' }
/** Past the gate, where nothing is mounted. */
const LET_IN = 404

const setup = () => {
  const clock = { now: 1_000_000 }
  const app = createServer({ adminAuth: createAdminAuth({ failures: createRateLimiter(() => clock.now) }) })
  const ask = async (headers: Record<string, string>, address = '203.0.113.7'): Promise<Response> =>
    app.request('/api/anything', { headers }, { requestIP: () => ({ address }) })
  const guess = async (headers: Record<string, string> = WRONG, address?: string): Promise<number[]> => {
    const statuses: number[] = []
    for (const _ of Array.from({ length: ADMIN_FAILURES_PER_MINUTE })) {
      statuses.push((await ask(headers, address)).status)
    }
    return statuses
  }
  return { clock, ask, guess }
}

test('ten wrong tokens a minute, then not even the right one', async () => {
  await withEnv(ENV, async () => {
    const { clock, ask, guess } = setup()
    expect(new Set(await guess())).toEqual(new Set([401]))
    clock.now += 20_000
    for (const headers of [WRONG, RIGHT]) {
      const response = await ask(headers)
      expect(response.status).toBe(429)
      expect(response.headers.get('retry-after')).toBe('40')
    }
    // Being refused does not make the wait longer.
    clock.now += 40_000
    expect((await ask(RIGHT)).status).toBe(LET_IN)
  })
})

test('other addresses are not affected', async () => {
  await withEnv(ENV, async () => {
    const { ask, guess } = setup()
    await guess()
    expect((await ask(RIGHT, '203.0.113.8')).status).toBe(LET_IN)
    // One address in its two spellings is still one.
    expect((await ask(RIGHT, '::ffff:203.0.113.7')).status).toBe(429)
  })
})

test('neither requests without a token nor right ones count', async () => {
  await withEnv(ENV, async () => {
    const { ask, guess } = setup()
    expect(new Set(await guess({}))).toEqual(new Set([401]))
    expect(new Set(await guess(RIGHT))).toEqual(new Set([LET_IN]))
    expect((await ask(WRONG)).status).toBe(401)
  })
})

test('a trusted local browser is let in while guesses from this machine are held up', async () => {
  await withEnv({ ...ENV, RIALTO_TRUST_LOCAL: 'true' }, async () => {
    const { ask, guess } = setup()
    // Through a proxy on this machine, so not local.
    await guess({ ...WRONG, 'x-forwarded-for': '198.51.100.1' }, '127.0.0.1')
    expect((await ask({ ...RIGHT, 'x-forwarded-for': '198.51.100.1' }, '127.0.0.1')).status).toBe(429)
    expect((await ask({ host: 'localhost:3456' }, '127.0.0.1')).status).toBe(LET_IN)
  })
})

test('behind Cloudflare each visitor has an allowance, which a direct client cannot renew', async () => {
  const access = { ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com', ACCESS_AUD: 'aud' }
  const from = (ip: string) => ({ 'cf-connecting-ip': ip })
  await withEnv({ ...ENV, ...access }, async () => {
    const { ask, guess } = setup()
    await guess({ ...WRONG, ...from('198.51.100.1') }, '127.0.0.1')
    expect((await ask({ ...RIGHT, ...from('198.51.100.1') }, '127.0.0.1')).status).toBe(429)
    expect((await ask({ ...RIGHT, ...from('198.51.100.2') }, '127.0.0.1')).status).toBe(LET_IN)

    await guess({ ...WRONG, ...from('198.51.100.3') }, '203.0.113.7')
    expect((await ask({ ...RIGHT, ...from('198.51.100.4') }, '203.0.113.7')).status).toBe(429)
  })
  // Without Cloudflare nobody vouches for the header.
  await withEnv(ENV, async () => {
    const { ask, guess } = setup()
    await guess({ ...WRONG, ...from('198.51.100.1') }, '127.0.0.1')
    expect((await ask({ ...RIGHT, ...from('198.51.100.2') }, '127.0.0.1')).status).toBe(429)
  })
})
