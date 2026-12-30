import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, devices } from 'playwright/test'
import { readStringEnv, resolveTestDatabaseUrl } from './e2e/db-guard'
import { ensureOwnedE2eHome } from './e2e/home-guard'

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

const testDatabaseUrl = resolveTestDatabaseUrl()
const externalBaseUrl = readStringEnv('E2E_BASE_URL')
const port = readStringEnv('E2E_PORT')
const serverPort = port === undefined ? '16199' : port
const baseURL = externalBaseUrl === undefined ? `http://127.0.0.1:${serverPort}` : externalBaseUrl

if (externalBaseUrl === undefined) {
  const distIndexPath = resolve(__dirname, 'dist/index.html')
  if (!existsSync(distIndexPath)) {
    throw new Error(`Missing production bundle at ${distIndexPath}. Run \`bun run build\` before Playwright E2E tests.`)
  }
}

const tempHomeDir = ensureOwnedE2eHome()

const fakeBinDir = resolve(__dirname, 'e2e/fake-bin')
const webServerCommand = `sh -c ${shellQuote(`export PATH=${shellQuote(fakeBinDir)}:"$PATH"; exec bun src/index.ts`)}`

const envAdminToken = readStringEnv('RIALTO_ADMIN_TOKEN')
const adminToken = envAdminToken === undefined ? 'e2e-admin-secret-token' : envAdminToken

const envMasterKey = readStringEnv('RIALTO_MASTER_KEY')
const masterKey =
  envMasterKey === undefined ? '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' : envMasterKey

const isCi = process.env.CI === 'true'

export default defineConfig({
  testDir: './e2e',
  globalTeardown: resolve(__dirname, 'e2e/global-teardown.ts'),
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: isCi,
  timeout: 30_000,
  expect: {
    timeout: 10_000
  },
  reporter: isCi ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure'
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] }
    }
  ],
  ...(externalBaseUrl === undefined
    ? {
        webServer: {
          command: webServerCommand,
          url: `${baseURL}/health`,
          reuseExistingServer: false,
          timeout: 30_000,
          env: {
            PORT: serverPort,
            DATABASE_URL: testDatabaseUrl,
            RIALTO_HOME_DIR: tempHomeDir,
            RIALTO_DATA_DIR: tempHomeDir,
            LOG: 'false',
            RIALTO_ADMIN_TOKEN: adminToken,
            RIALTO_MASTER_KEY: masterKey,
            RIALTO_TRUST_LOCAL: 'false',
            // The specs' accounts point at a port on this machine.
            RIALTO_ALLOW_PRIVATE_UPSTREAMS: 'true',
            LOG_LEVEL: 'warn'
          }
        }
      }
    : {})
})
