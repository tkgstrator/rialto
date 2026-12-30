/** Which CLIs are installed. */
import { tmpdir } from 'node:os'
import path from 'node:path'
import { CLI_VENDORS } from '@/core/vendors'
import { buildHarnessEnv, runHarnessCommand } from './runner'
import type { HarnessVendor } from './types'
import { vendorRefusal } from './vendor-gate'

type HarnessVersions = Record<HarnessVendor, string | null>

/** In place of a version: installed or not, this server may not use it. */
const DISABLED = 'disabled'

const VERSION_TIMEOUT_MS = 10_000
// The CLIs come with the image and change only when it does.
const CACHE_TTL_MS = 5 * 60_000

const versionOf = async (vendor: HarnessVendor): Promise<string | null> => {
  if (vendorRefusal(vendor) !== null) return DISABLED
  const { exitCode, stdout } = await runHarnessCommand({
    vendor,
    args: ['--version'],
    env: buildHarnessEnv(vendor, path.join(tmpdir(), 'rialto-version-check')),
    signal: AbortSignal.timeout(VERSION_TIMEOUT_MS)
  })
  const version = /\d+\.\d+\.\d+[\w.-]*/.exec(stdout)
  return exitCode === 0 && version !== null ? version[0] : null
}

const probeVersions = async (): Promise<HarnessVersions> => {
  const [claude, codex, agy] = await Promise.all(CLI_VENDORS.map(versionOf))
  return { claude_cli: claude, codex_cli: codex, agy_cli: agy }
}

const cache: { entry: { versions: Promise<HarnessVersions>; expiresAtMs: number } | null } = { entry: null }

/** For tests, which install other CLIs within one process. */
export const resetHarnessVersionCache = (): void => {
  cache.entry = null
}

/**
 * The installed versions; null for a CLI that is missing or does not run, and
 * `disabled` for one the operator has not turned on.
 *
 * Remembered for a while, because asking starts all three CLIs. The promise is
 * what is kept, so that pages opened at the same time share one probe. The
 * clock is monotonic: setting the system time must not prolong an entry.
 */
export const getHarnessVersions = (nowMs: number = performance.now()): Promise<HarnessVersions> => {
  if (cache.entry !== null && nowMs < cache.entry.expiresAtMs) return cache.entry.versions
  const entry = { versions: probeVersions(), expiresAtMs: nowMs + CACHE_TTL_MS }
  cache.entry = entry
  // A probe that broke off says nothing about what is installed.
  entry.versions.catch(() => {
    if (cache.entry === entry) cache.entry = null
  })
  return entry.versions
}
