/** /api/accounts for CLI harness accounts: probing, signing in, credentials. */
import { describe, expect, test } from 'bun:test'
import {
  AccountResultSchema,
  HarnessVersionsSchema,
  LoginCancelSchema,
  LoginCodeResultSchema,
  LoginStartSchema,
  LoginStatusSchema,
  ProbeResultSchema
} from '@/app/api-client'
import { withEnv } from '../core/env-vars'
import { sk } from '../synthetic-secrets'
import { claudeKey, read, setup } from './admin-helpers'

describe('accounts', () => {
  test('CLI harness versions, probe, login lifecycle, credentials, and delete cleanup', async () => {
    const { call, accounts, cleared, evicted, removedDirs, savedTokens, savedFiles, cancelledLogins } = setup()

    // Harness versions.
    const versions = await read(HarnessVersionsSchema, await call('GET', '/accounts/harnesses'))
    expect(versions.harnesses).toEqual({ claude_cli: '2.1.0', codex_cli: '0.180.0', agy_cli: null })

    // Create Claude, Codex, agy, and API key accounts.
    const { account: claudeCli } = await read(
      AccountResultSchema,
      await call('POST', '/accounts', { kind: 'cli_harness', name: 'claude-sub', vendor: 'claude_cli' })
    )
    const { account: codexCli } = await read(
      AccountResultSchema,
      await call('POST', '/accounts', { kind: 'cli_harness', name: 'codex-sub', vendor: 'codex_cli' })
    )
    const agyCreated: { response?: Response } = {}
    await withEnv({ RIALTO_ENABLE_AGY_CLI: 'true' }, async () => {
      agyCreated.response = await call('POST', '/accounts', {
        kind: 'cli_harness',
        name: 'agy-sub',
        vendor: 'agy_cli'
      })
    })
    if (agyCreated.response === undefined) throw new Error('no agy account')
    const { account: agyCli } = await read(AccountResultSchema, agyCreated.response)
    const { account: apiAcc } = await read(AccountResultSchema, await call('POST', '/accounts', claudeKey))

    // API key accounts are probed too: account-probe.test.ts.
    const probed = await read(ProbeResultSchema, await call('POST', `/accounts/${agyCli.id}/probe`))
    expect(probed.probe.auth).toEqual({ state: 'live' })
    expect(probed.account.authStatus).toBe('live')

    // Headless login: rejected for Claude CLI & API key; works for Codex & agy.
    expect((await call('POST', `/accounts/${claudeCli.id}/login/start`)).status).toBe(400)
    expect((await call('POST', `/accounts/${apiAcc.id}/login/start`)).status).toBe(400)

    const codexStart = await read(LoginStartSchema, await call('POST', `/accounts/${codexCli.id}/login/start`))
    expect(codexStart.instructions).toEqual({
      url: 'https://auth.openai.com/device',
      userCode: 'ABCD-1234',
      needsCode: false
    })
    const codexStatus = await read(LoginStatusSchema, await call('GET', `/accounts/${codexCli.id}/login/status`))
    expect(codexStatus.active).toBe(true)
    const codexCancel = await read(LoginCancelSchema, await call('POST', `/accounts/${codexCli.id}/login/cancel`))
    expect(codexCancel.cancelled).toBe(true)
    expect(cancelledLogins).toContain(codexCli.id)

    // agy login with code submission.
    const agyStart = await read(LoginStartSchema, await call('POST', `/accounts/${agyCli.id}/login/start`))
    expect(agyStart.instructions.needsCode).toBe(true)
    const agySubmitted = await read(
      LoginCodeResultSchema,
      await call('POST', `/accounts/${agyCli.id}/login/code`, { code: 'auth-code-xyz' })
    )
    expect(agySubmitted.outcome).toEqual({ status: 'signed-in' })
    expect(cleared).toContain(agyCli.id)
    const agyAfter = await read(LoginStatusSchema, await call('GET', `/accounts/${agyCli.id}/login/status`))
    expect(agyAfter.active).toBe(false)
    expect(agyAfter.outcome).toEqual({ status: 'signed-in' })

    // Credentials: Claude setup token & Codex auth.json; validation errors.
    accounts.put({ ...accounts.get(claudeCli.id), authStatus: 'invalid', authError: 'expired' })
    const savedTokenRes = await read(
      AccountResultSchema,
      await call('POST', `/accounts/${claudeCli.id}/credentials`, { token: sk('ant', 'oat01', 'secret') })
    )
    expect(savedTokenRes.account.authStatus).toBe('unknown')
    expect(savedTokens).toEqual([{ accountId: claudeCli.id, token: sk('ant', 'oat01', 'secret') }])

    const savedFileRes = await read(
      AccountResultSchema,
      await call('POST', `/accounts/${codexCli.id}/credentials`, {
        filename: 'auth.json',
        content: JSON.stringify({ OPENAI_API_KEY: sk('test') })
      })
    )
    expect(savedFileRes.account.authStatus).toBe('unknown')
    expect(savedFiles).toEqual([
      {
        vendor: 'codex_cli',
        accountId: codexCli.id,
        filename: 'auth.json',
        content: JSON.stringify({ OPENAI_API_KEY: sk('test') })
      }
    ])

    // Bad credential payloads are 400.
    expect(
      (await call('POST', `/accounts/${codexCli.id}/credentials`, { token: sk('ant', 'oat01', 'x') })).status
    ).toBe(400)
    expect((await call('POST', `/accounts/${codexCli.id}/credentials`, { content: '{not json' })).status).toBe(400)
    expect(
      (await call('POST', `/accounts/${codexCli.id}/credentials`, { filename: '../evil.json', content: '{}' })).status
    ).toBe(400)
    expect((await call('POST', `/accounts/${codexCli.id}/credentials`, {})).status).toBe(400)

    // Delete cleans up pool eviction for all accounts and directory removal for CLI accounts only.
    expect((await call('DELETE', `/accounts/${apiAcc.id}`)).status).toBe(200)
    expect((await call('DELETE', `/accounts/${claudeCli.id}`)).status).toBe(200)
    expect(evicted).toEqual([apiAcc.id, claudeCli.id])
    expect(removedDirs).toEqual([{ vendor: 'claude_cli', accountId: claudeCli.id }])
  })
})
