import { describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import {
  decryptSecret,
  encryptSecret,
  generateAccessToken,
  hashToken,
  looksLikeAccessToken,
  readMasterKey,
  secretsMatch
} from '@/core/crypto'
import { sk } from '../synthetic-secrets'
import { withEnv } from './env-vars'

const key = randomBytes(32)

describe('encryptSecret / decryptSecret', () => {
  test.each([sk('ant', 'api03', 'abc'), '', '鍵🔑', 'x'.repeat(20_000)])('round-trips %#', (plaintext) => {
    expect(decryptSecret(encryptSecret(plaintext, key), key)).toBe(plaintext)
  })

  test('the same secret never encrypts to the same value twice', () => {
    expect(encryptSecret('secret', key)).not.toBe(encryptSecret('secret', key))
  })

  test('refuses another key', () => {
    expect(() => decryptSecret(encryptSecret('secret', key), randomBytes(32))).toThrow('cannot be decrypted')
  })

  test.each([1, 2, 3])('refuses a value whose part %i was altered', (index) => {
    const parts = encryptSecret('a longer secret', key).split('.')
    const bytes = Buffer.from(parts[index], 'base64url')
    bytes[0] ^= 1
    parts[index] = bytes.toString('base64url')
    expect(() => decryptSecret(parts.join('.'), key)).toThrow('cannot be decrypted')
  })

  test('refuses a shortened authentication tag', () => {
    const parts = encryptSecret('secret', key).split('.')
    parts[2] = Buffer.from(parts[2], 'base64url').subarray(0, 4).toString('base64url')
    expect(() => decryptSecret(parts.join('.'), key)).toThrow('not in a known format')
  })

  test.each(['', 'plaintext', 'v2.a.b.c', 'v1.a.b'])('refuses %p, which is not a sealed secret', (value) => {
    expect(() => decryptSecret(value, key)).toThrow('not in a known format')
  })
})

describe('readMasterKey', () => {
  test('reads base64, base64url and hex', async () => {
    for (const encoding of ['base64', 'base64url', 'hex'] as const) {
      await withEnv({ RIALTO_MASTER_KEY: key.toString(encoding) }, () => expect(readMasterKey()).toEqual(key))
    }
  })

  test.each(['too-short', `${key.toString('base64')}AAAA`, `!!${key.toString('base64')}`])(
    'refuses %p instead of deriving a weak key',
    async (value) => {
      await withEnv({ RIALTO_MASTER_KEY: value }, () => expect(() => readMasterKey()).toThrow('not a 32-byte key'))
    }
  )

  test.each(['production', undefined, 'staging'])('throws without a key when NODE_ENV is %p', async (mode) => {
    await withEnv({ RIALTO_MASTER_KEY: undefined, NODE_ENV: mode }, () =>
      expect(() => readMasterKey()).toThrow('RIALTO_MASTER_KEY is not set')
    )
  })

  test('falls back to a fixed key in development', async () => {
    await withEnv({ RIALTO_MASTER_KEY: ' ', NODE_ENV: 'development' }, () => expect(readMasterKey()).toHaveLength(32))
  })
})

describe('access tokens', () => {
  test('a minted token hashes to its stored hash and shows only its start', () => {
    const { plaintext, tokenHash, prefix } = generateAccessToken()
    expect(plaintext).toMatch(/^rialto_[A-Za-z0-9_-]{43}$/)
    expect(looksLikeAccessToken(plaintext)).toBe(true)
    expect(hashToken(plaintext)).toBe(tokenHash)
    expect(plaintext.startsWith(prefix)).toBe(true)
    expect(prefix).toHaveLength(13)
  })

  test('hashToken is SHA-256 in hex', () => {
    expect(hashToken('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })

  test('tokens are unique', () => {
    expect(new Set(Array.from({ length: 100 }, () => generateAccessToken().plaintext)).size).toBe(100)
  })

  test('secretsMatch compares values of any length', () => {
    expect(secretsMatch('same', 'same')).toBe(true)
    expect(secretsMatch('same', 'different length')).toBe(false)
  })
})
