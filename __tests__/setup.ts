/**
 * Preload for `bun test` (bunfig.toml), run before any source module loads.
 *
 * Keeps a test run away from the developer's own data: logs go to a
 * temporary home, and database tests only ever see TEST_DATABASE_URL. When
 * that is unset DATABASE_URL is dropped, so nothing can reach the dev
 * database by accident.
 */
import { afterAll } from 'bun:test'
import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertSafeTestDatabaseUrl, readStringEnv } from '../e2e/db-guard'

const TMP_ROOT = join(tmpdir(), `rialto-test-home-${process.pid}`)
const TMP_HOME = join(TMP_ROOT, '.rialto')
mkdirSync(TMP_HOME, { recursive: true })
process.env.RIALTO_HOME_DIR = TMP_HOME
afterAll(() => {
  rmSync(TMP_ROOT, { recursive: true, force: true })
})
// Refusals under test are logged as warnings and errors; LOG_LEVEL=debug shows them.
if (process.env.LOG_LEVEL === undefined) process.env.LOG_LEVEL = 'fatal'

const devUrl = readStringEnv('DATABASE_URL')
const testUrl = readStringEnv('TEST_DATABASE_URL')

if (testUrl !== undefined) {
  assertSafeTestDatabaseUrl(testUrl, devUrl)
  process.env.DATABASE_URL = testUrl
  Reflect.set(globalThis, Symbol.for('rialto.testDbRouted'), true)
} else {
  delete process.env.DATABASE_URL
}

// The stand-in upstreams listen on 127.0.0.1, which is refused by default.
process.env.RIALTO_ALLOW_PRIVATE_UPSTREAMS = 'true'

// Credentials and admin settings from the developer's shell must not decide
// what the auth tests see.
for (const name of [
  'ACCESS_AUD',
  'ACCESS_TEAM_DOMAIN',
  'RIALTO_ADMIN_TOKEN',
  'RIALTO_ALLOW_PASSTHROUGH',
  'RIALTO_ENABLE_AGY_CLI',
  'RIALTO_MASTER_KEY',
  'RIALTO_TRUST_LOCAL'
]) {
  delete process.env[name]
}
