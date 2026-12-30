/** What a CLI may see of the server, and agy, which has to be asked for. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { AccountResultSchema } from '@/app/api-client'
import { executeCliHarness, getHarnessVersions, startHeadlessLogin } from '@/gateway/harnesses'
import { probeAccountQuota, startQuotaCollector } from '@/gateway/harnesses/quota'
import { accountDirFor } from '@/gateway/harnesses/runner'
import type { HarnessVendor } from '@/gateway/harnesses/types'
import { resetHarnessVersionCache } from '@/gateway/harnesses/versions'
import { read, setup } from '../api/admin-helpers'
import { withEnv } from '../core/env-vars'
import { account, createGateway, route } from '../gateway/helpers'
import { CHAT, FINISH, scripted, text } from '../gateway/scripted'
import { AGY_SUCCESS, CLAUDE_SUCCESS, CODEX_SUCCESS } from './fixtures'
import { chatRequest, createFakeClis, type FakeClis, harnessAccount, printing, rejection } from './helpers'

const fakes: { current: FakeClis | null } = { current: null }
const clis = (): FakeClis => {
  if (fakes.current === null) throw new Error('no fake CLIs')
  return fakes.current
}
beforeEach(() => {
  fakes.current = createFakeClis()
})
afterEach(() => {
  clis().remove()
})

const FLAG = 'RIALTO_ENABLE_AGY_CLI'
const run = (vendor: HarnessVendor) =>
  executeCliHarness({ account: harnessAccount(vendor), upstreamModel: 'm', request: chatRequest() })

const SERVER_ONLY = [
  'ACCESS_AUD',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'CLOUDFLARE_API_TOKEN',
  'DATABASE_URL',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'POSTGRES_PASSWORD',
  'RIALTO_ADMIN_TOKEN',
  'RIALTO_APP_DB_PASSWORD',
  'RIALTO_MASTER_KEY',
  'A_SECRET_ADDED_LATER'
]
const ALLOWED = ['AGY_CLI_DISABLE_AUTO_UPDATE', 'DISABLE_AUTOUPDATER', 'LANG', 'PATH', 'TERM', 'TMPDIR']
// Set by the shell that stands in for the CLI, or by macOS.
const OF_THE_SHELL = ['PWD', 'OLDPWD', 'SHLVL', '_', '__CF_USER_TEXT_ENCODING']

test.each([
  ['claude_cli', 'claude', 'CLAUDE_CONFIG_DIR', CLAUDE_SUCCESS],
  ['codex_cli', 'codex', 'CODEX_HOME', CODEX_SUCCESS],
  ['agy_cli', 'agy', 'HOME', AGY_SUCCESS]
] as const)('%s sees the allowlist and nothing else of the server', async (vendor, binary, home, output) => {
  clis().install(binary, `env > "$${home}/env.txt"\n${printing(output)}`)
  const secrets = Object.fromEntries(SERVER_ONLY.map((name) => [name, `leaked-${name}`]))
  await withEnv({ ...secrets, [FLAG]: 'true' }, () => run(vendor))
  const seen = readFileSync(path.join(accountDirFor(vendor, 'acct-1'), 'env.txt'), 'utf8')
  expect(seen).not.toContain('leaked-')
  const names = seen
    .trim()
    .split('\n')
    .map((line) => line.split('=')[0])
    .filter((name) => !OF_THE_SHELL.includes(name))
  expect(names.sort()).toEqual([...ALLOWED, home].sort())
})

describe.each([undefined, 'false', '1', 'TRUE'])(`agy with ${FLAG}=%p`, (value) => {
  const disabled = (body: () => Promise<void>) => withEnv({ [FLAG]: value }, body)
  const refusal = { code: 'permission_denied', status: 403, message: expect.stringContaining(`${FLAG}=true`) }
  const ran = () => path.join(clis().dataDir, '..', 'ran')

  beforeEach(() => {
    clis().install('agy', `touch "${ran()}"\n${printing(AGY_SUCCESS)}`)
  })
  afterEach(() => {
    expect(existsSync(ran())).toBe(false)
  })

  test('no account can be created', async () => {
    await disabled(async () => {
      const { call, accounts } = setup()
      const response = await call('POST', '/accounts', { kind: 'cli_harness', name: 'a', vendor: 'agy_cli' })
      expect(response.status).toBe(403)
      expect((await response.json()).error.message).toContain(`${FLAG}=true`)
      expect(accounts.rows.size).toBe(0)
      const claude = { kind: 'cli_harness', name: 'c', vendor: 'claude_cli' }
      expect((await call('POST', '/accounts', claude)).status).toBe(201)
    })
  })

  test('an account from before cannot sign in, answer or be probed', async () => {
    await disabled(async () => {
      expect(await rejection(startHeadlessLogin('agy_cli', 'acct-1'))).toMatchObject(refusal)
      expect(await rejection(run('agy_cli'))).toMatchObject(refusal)
      expect(await rejection(probeAccountQuota(harnessAccount('agy_cli')))).toMatchObject(refusal)
      expect(existsSync(accountDirFor('agy_cli', 'acct-1'))).toBe(false)
    })
  })

  test('neither the version check nor the quota collector starts it', async () => {
    await disabled(async () => {
      resetHarnessVersionCache()
      expect((await getHarnessVersions()).agy_cli).toBe('disabled')
      const collector = startQuotaCollector(60_000, {
        listAccounts: async () => [harnessAccount('agy_cli')],
        save: async () => undefined
      })
      await Bun.sleep(20)
      await collector.stop()
      resetHarnessVersionCache()
    })
  })

  test('a route goes to its other target, and says why when it has none', async () => {
    await disabled(async () => {
      const seen: string[] = []
      const script = [text('Hi'), FINISH]
      const executor = scripted({ agy: script, key: script }, seen)
      const agy = { vendor: 'agy_cli' as const, upstreamModel: 'm' }
      const { post } = createGateway({
        accounts: [account('agy', 'agy_cli'), account('key', 'openai')],
        routes: [route('gpt', [agy, { vendor: 'openai', upstreamModel: 'm' }]), route('only', [agy])],
        deps: { chatExecutor: executor, cliExecutor: executor }
      })
      await (await post('/v1/chat/completions', { ...CHAT, stream: true })).text()
      expect(seen).toEqual(['key'])
      const response = await post('/v1/chat/completions', { ...CHAT, model: 'only', stream: true })
      expect(response.status).toBe(400)
      expect((await response.json()).error.message).toContain(`${FLAG}=true`)
    })
  })
})

test(`${FLAG}=true: agy accounts are created and answer`, async () => {
  clis().install('agy', printing(AGY_SUCCESS))
  await withEnv({ [FLAG]: 'true' }, async () => {
    const created = await setup().call('POST', '/accounts', { kind: 'cli_harness', name: 'a', vendor: 'agy_cli' })
    expect((await read(AccountResultSchema, created)).account.vendor).toBe('agy_cli')
    expect(await run('agy_cli')).toMatchObject({ content: [{ type: 'text', text: 'It is 391' }] })
  })
})
