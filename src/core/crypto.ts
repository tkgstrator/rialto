/**
 * Encryption of stored credentials, and the access tokens issued to clients.
 *
 * Credentials are sealed with AES-256-GCM under RIALTO_MASTER_KEY. Access
 * tokens are never stored: only their SHA-256 is, which is enough because a
 * token carries 256 bits of randomness and cannot be guessed from its hash.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { isDevelopmentOrTest, readEnv } from './env'

const ALGORITHM = 'aes-256-gcm'
const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16
// Leads every ciphertext, so the format can change without guessing which
// one a stored value is in.
const FORMAT = 'v1'

const TOKEN_PREFIX = 'rialto_'
const TOKEN_BYTES = 32
const VISIBLE_TOKEN_CHARS = TOKEN_PREFIX.length + 6

const KEY_HELP = 'Set it to 32 random bytes in base64 or hex, for example from `openssl rand -base64 32`.'

const parseMasterKey = (raw: string): Buffer => {
  if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, 'hex')
  // Buffer.from skips characters that are not base64, so the alphabet is
  // checked first; otherwise a mangled key could still decode to 32 bytes.
  const key = /^[A-Za-z0-9+/_-]+={0,2}$/.test(raw) ? Buffer.from(raw, 'base64') : Buffer.alloc(0)
  if (key.length !== KEY_BYTES) throw new Error(`RIALTO_MASTER_KEY is not a 32-byte key. ${KEY_HELP}`)
  return key
}

/**
 * The key from RIALTO_MASTER_KEY.
 *
 * Without one, development and test runs get a fixed, publicly known key;
 * everywhere else this throws, so credentials are never stored under a key
 * anyone can read in this file.
 */
export const readMasterKey = (): Buffer => {
  const raw = readEnv('RIALTO_MASTER_KEY')
  if (raw !== undefined) return parseMasterKey(raw)
  if (isDevelopmentOrTest()) return createHash('sha256').update('rialto-insecure-development-key').digest()
  throw new Error(`RIALTO_MASTER_KEY is not set. ${KEY_HELP}`)
}

/** Seal a secret as `v1.<iv>.<tag>.<ciphertext>`, each part base64url. */
export const encryptSecret = (plaintext: string, key: Buffer = readMasterKey()): string => {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES })
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return [FORMAT, ...[iv, cipher.getAuthTag(), body].map((part) => part.toString('base64url'))].join('.')
}

/**
 * Open a sealed secret. Throws when it was tampered with, truncated, or
 * sealed under another key; the caller must not carry on without it.
 */
export const decryptSecret = (sealed: string, key: Buffer = readMasterKey()): string => {
  const [format, ...encoded] = sealed.split('.')
  if (format !== FORMAT || encoded.length !== 3) throw new Error('Stored secret is not in a known format')
  const [iv, tag, body] = encoded.map((part) => Buffer.from(part, 'base64url'))
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error('Stored secret is not in a known format')
  const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES })
  decipher.setAuthTag(tag)
  try {
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
  } catch (cause) {
    throw new Error('Stored secret cannot be decrypted. Was RIALTO_MASTER_KEY changed?', { cause })
  }
}

export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex')

export interface MintedToken {
  /** Shown to the operator once, then gone. */
  plaintext: string
  tokenHash: string
  /** Enough to tell two tokens apart in a list, not enough to use. */
  prefix: string
}

export const generateAccessToken = (): MintedToken => {
  const plaintext = `${TOKEN_PREFIX}${randomBytes(TOKEN_BYTES).toString('base64url')}`
  return { plaintext, tokenHash: hashToken(plaintext), prefix: plaintext.slice(0, VISIBLE_TOKEN_CHARS) }
}

/** Lets a credential that cannot be ours be refused without a database read. */
export const looksLikeAccessToken = (value: string): boolean => /^rialto_[A-Za-z0-9_-]{16,128}$/.test(value)

/**
 * Constant-time comparison of two secrets. Hashing first gives both sides
 * the same length, which timingSafeEqual requires, without revealing the
 * expected one.
 */
export const secretsMatch = (presented: string, expected: string): boolean =>
  timingSafeEqual(createHash('sha256').update(presented).digest(), createHash('sha256').update(expected).digest())
