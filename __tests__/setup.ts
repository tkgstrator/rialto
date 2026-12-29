/**
 * Preload for `bun test` (bunfig.toml), run before any source module loads.
 *
 * Keeps a test run away from the developer's own data: logs go to a
 * temporary home, and database tests only ever see TEST_DATABASE_URL. When
 * that is unset DATABASE_URL is dropped, so nothing can reach the dev
 * database by accident.
 */
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TMP_HOME = join(tmpdir(), `rialto-test-home-${process.pid}`, '.rialto')
mkdirSync(TMP_HOME, { recursive: true })
process.env.RIALTO_HOME_DIR = TMP_HOME
// Refusals under test are logged as warnings and errors; LOG_LEVEL=debug shows them.
if (process.env.LOG_LEVEL === undefined) process.env.LOG_LEVEL = 'fatal'

const devUrl = process.env.DATABASE_URL
const testUrl = process.env.TEST_DATABASE_URL

if (testUrl !== undefined && testUrl.length > 0) {
  if (testUrl === devUrl) {
    throw new Error('TEST_DATABASE_URL must differ from DATABASE_URL — refusing to run tests against the dev DB.')
  }
  // Require "test" in the name, so a typo cannot point the suite at a real
  // database.
  const dbName = new URL(testUrl).pathname.slice(1)
  if (!/test/i.test(dbName)) {
    throw new Error(
      `TEST_DATABASE_URL database name "${dbName}" must contain "test" — refusing to run tests against a non-test DB.`
    )
  }
  process.env.DATABASE_URL = testUrl
} else {
  delete process.env.DATABASE_URL
}

// Credentials and admin settings from the developer's shell must not decide
// what the auth tests see.
for (const name of [
  'ACCESS_AUD',
  'ACCESS_TEAM_DOMAIN',
  'RIALTO_ADMIN_TOKEN',
  'RIALTO_MASTER_KEY',
  'RIALTO_TRUST_LOCAL'
]) {
  delete process.env[name]
}
