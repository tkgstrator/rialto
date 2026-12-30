import { existsSync, lstatSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { readStringEnv } from './db-guard'

export const E2E_OWNED_HOME_ENV = 'RIALTO_E2E_OWNED_HOME'
export const E2E_HOME_SENTINEL = '.rialto-e2e-owned'
export const E2E_HOME_PREFIX = join(resolve(tmpdir()), 'rialto-e2e-home-')

const OWNED_HOME_SYMBOL = Symbol.for('rialto.e2eOwnedHome')

export const isOwnedE2eHome = (dir: string): boolean => {
  const normalized = resolve(dir)
  if (!normalized.startsWith(E2E_HOME_PREFIX)) return false
  const suffix = normalized.slice(E2E_HOME_PREFIX.length)
  if (suffix.length === 0 || suffix.includes('/') || suffix.includes('\\')) return false
  if (!existsSync(normalized) || !lstatSync(normalized).isDirectory()) return false
  const sentinelPath = join(normalized, E2E_HOME_SENTINEL)
  return existsSync(sentinelPath) && lstatSync(sentinelPath).isFile()
}

export const ensureOwnedE2eHome = (): string => {
  const isWorker = readStringEnv('TEST_WORKER_INDEX') !== undefined
  const envDir = readStringEnv(E2E_OWNED_HOME_ENV)
  if (isWorker) {
    if (envDir !== undefined && isOwnedE2eHome(envDir)) return resolve(envDir)
    throw new Error(`${E2E_OWNED_HOME_ENV} is missing or does not point to a sentinel-owned E2E home directory.`)
  }

  const cached = Reflect.get(globalThis, OWNED_HOME_SYMBOL)
  if (typeof cached === 'string' && isOwnedE2eHome(cached)) {
    process.env[E2E_OWNED_HOME_ENV] = cached
    return cached
  }

  const freshDir = resolve(mkdtempSync(E2E_HOME_PREFIX))
  writeFileSync(join(freshDir, E2E_HOME_SENTINEL), `pid=${process.pid}\n`)
  process.env[E2E_OWNED_HOME_ENV] = freshDir
  Reflect.set(globalThis, OWNED_HOME_SYMBOL, freshDir)
  return freshDir
}

export const cleanupOwnedE2eHome = (): void => {
  const ownedDir = readStringEnv(E2E_OWNED_HOME_ENV)
  if (ownedDir !== undefined && isOwnedE2eHome(ownedDir)) {
    rmSync(resolve(ownedDir), { recursive: true, force: true })
  }
  delete process.env[E2E_OWNED_HOME_ENV]
  Reflect.deleteProperty(globalThis, OWNED_HOME_SYMBOL)
}
