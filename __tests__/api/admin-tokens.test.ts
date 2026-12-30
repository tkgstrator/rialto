/** /api/tokens, and what every admin endpoint does with a failure. */
import { describe, expect, test } from 'bun:test'
import { createAdminRoutes } from '@/api/admin/index'
import { IssuedTokenSchema, TokenListSchema, TokenResultSchema } from '@/app/api-client'
import { hashToken } from '@/core/crypto'
import dayjs from '@/lib/dayjs'
import { NOW, read, setup } from './admin-helpers'

describe('tokens', () => {
  test('the plaintext is returned once and only its hash is kept', async () => {
    const { call, tokens } = setup()
    const response = await call('POST', '/tokens', { name: 'laptop' })
    expect(response.status).toBe(201)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const issued = await read(IssuedTokenSchema, response)
    expect(issued.token).toStartWith('rialto_')
    expect(issued.accessToken).toMatchObject({ restrictModels: false, allowedModels: [], rpmLimit: null })
    expect(tokens.get(issued.accessToken.id).tokenHash).toBe(hashToken(issued.token))

    const listed = await call('GET', '/tokens')
    const text = await listed.clone().text()
    expect(text).not.toContain('tokenHash')
    expect(text).not.toContain(issued.token)
    expect(text).not.toContain(hashToken(issued.token))
    expect((await read(TokenListSchema, listed)).tokens).toHaveLength(1)
  })

  test.each([
    ['no name', {}],
    ['a blank name', { name: '  ' }],
    ['a zero limit', { name: 't', rpmLimit: 0 }],
    ['a fractional limit', { name: 't', tpmLimit: 1.5 }],
    ['a past expiry', { name: 't', expiresAt: '2026-01-01T00:00:00Z' }],
    ['a chosen hash', { name: 't', tokenHash: 'abc' }]
  ])('refuses %s', async (_name, body) => {
    const { call, tokens } = setup()
    expect((await call('POST', '/tokens', body)).status).toBe(400)
    expect(tokens.rows.size).toBe(0)
  })

  test('a patch changes only what it names', async () => {
    const { call } = setup()
    const { accessToken } = await read(
      IssuedTokenSchema,
      await call('POST', '/tokens', { name: 't', restrictModels: true, allowedModels: ['a', 'a'], rpmLimit: 5 })
    )
    expect(accessToken.allowedModels).toEqual(['a'])
    const patched = await read(
      TokenResultSchema,
      await call('PATCH', `/tokens/${accessToken.id}`, { tpmLimit: 100, expectedVersion: 0 })
    )
    expect(patched.accessToken).toMatchObject({
      restrictModels: true,
      allowedModels: ['a'],
      rpmLimit: 5,
      tpmLimit: 100
    })
    const lifted = await read(
      TokenResultSchema,
      await call('PATCH', `/tokens/${accessToken.id}`, { rpmLimit: null, expectedVersion: 1 })
    )
    expect(lifted.accessToken.rpmLimit).toBeNull()
    expect((await call('PATCH', `/tokens/${accessToken.id}`, { requestCount: 0, expectedVersion: 2 })).status).toBe(400)
  })

  test('rotating replaces the secret', async () => {
    const { call, tokens } = setup()
    const first = await read(IssuedTokenSchema, await call('POST', '/tokens', { name: 't' }))
    const second = await read(
      IssuedTokenSchema,
      await call('POST', `/tokens/${first.accessToken.id}/rotate`, { expectedVersion: 0 })
    )
    expect(second.token).not.toBe(first.token)
    expect(tokens.get(first.accessToken.id).tokenHash).toBe(hashToken(second.token))
    expect(tokens.get(first.accessToken.id).rotatedAt).toEqual(dayjs(NOW).toDate())
  })

  test('an edit or a rotation based on an outdated version is a 409 and changes nothing', async () => {
    const { call, tokens } = setup()
    const { accessToken } = await read(IssuedTokenSchema, await call('POST', '/tokens', { name: 't' }))
    const path = `/tokens/${accessToken.id}`
    expect(tokens.get(accessToken.id).version).toBe(0)

    const patched = await call('PATCH', path, { name: 'renamed', expectedVersion: 0 })
    expect((await patched.json()).accessToken).toMatchObject({ name: 'renamed', version: 1 })
    expect((await call('PATCH', path, { name: 'lost', expectedVersion: 0 })).status).toBe(409)

    const before = tokens.get(accessToken.id).tokenHash
    expect((await call('POST', `${path}/rotate`, { expectedVersion: 0 })).status).toBe(409)
    expect(tokens.get(accessToken.id)).toMatchObject({ name: 'renamed', tokenHash: before })

    const rotated = await call('POST', `${path}/rotate`, { expectedVersion: 1 })
    expect((await rotated.json()).accessToken.version).toBe(2)
  })

  test.each([{ expectedVersion: -1 }, { expectedVersion: '0' }, { expectedVersion: 0, version: 0 }])(
    'refuses to rotate with %j',
    async (body) => {
      const { call, tokens } = setup()
      const { accessToken } = await read(IssuedTokenSchema, await call('POST', '/tokens', { name: 't' }))
      expect((await call('POST', `/tokens/${accessToken.id}/rotate`, body)).status).toBe(400)
      expect(tokens.get(accessToken.id).version).toBe(0)
    }
  )

  test('unknown ids are 404', async () => {
    const { call } = setup()
    expect((await call('PATCH', '/tokens/nope', { name: 'x', expectedVersion: 0 })).status).toBe(404)
    expect((await call('POST', '/tokens/nope/rotate', { expectedVersion: 0 })).status).toBe(404)
    expect((await call('DELETE', '/tokens/nope')).status).toBe(404)
  })

  test('a write that a cross-site form could send is refused', async () => {
    const { app, tokens } = setup()
    const response = await app.request('/api/tokens', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ name: 'forged' })
    })
    expect(response.status).toBe(400)
    expect(tokens.rows.size).toBe(0)
  })
})

test('an unexpected failure does not leak its message', async () => {
  const app = createAdminRoutes({
    tokens: {
      list: () => Promise.reject(new Error('postgres.internal refused')),
      find: async () => null,
      create: () => Promise.reject(new Error('unused')),
      update: () => Promise.reject(new Error('unused')),
      remove: async () => false
    }
  })
  const response = await app.request('/tokens')
  expect(response.status).toBe(500)
  expect(await response.text()).not.toContain('postgres.internal')
})
