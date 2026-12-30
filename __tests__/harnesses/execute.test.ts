import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { classifyAccountError } from '@/core/account-pool'
import { encryptSecret } from '@/core/crypto'
import type { CanonicalChatResponse, CanonicalStreamEvent } from '@/core/ir'
import { GatewayError } from '@/core/ir'
import { type CliHarnessInput, executeCliHarness, getHarnessVersions } from '@/gateway/harnesses'
import { accountDirFor, buildHarnessEnv } from '@/gateway/harnesses/runner'
import { resetHarnessVersionCache } from '@/gateway/harnesses/versions'
import { judgeFailure } from '@/gateway/sdk/errors'
import { sk } from '../synthetic-secrets'
import { AGY_SESSION_ID, AGY_SUCCESS, CLAUDE_SUCCESS, CODEX_SUCCESS, claudeRetry } from './fixtures'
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

const collect = async (input: CliHarnessInput): Promise<CanonicalChatResponse> => {
  const result = await executeCliHarness(input)
  if (Symbol.asyncIterator in result) throw new Error('expected a response, got a stream')
  return result
}

const stream = async (input: CliHarnessInput): Promise<AsyncIterable<CanonicalStreamEvent>> => {
  const result = await executeCliHarness({ ...input, request: { ...input.request, stream: true } })
  if (!(Symbol.asyncIterator in result)) throw new Error('expected a stream, got a response')
  return result
}

const claudeInput = (overrides: Partial<CliHarnessInput> = {}): CliHarnessInput => ({
  account: harnessAccount('claude_cli'),
  upstreamModel: 'claude-sonnet-5-6',
  request: chatRequest(),
  ...overrides
})

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const until = async (condition: () => boolean, attempts = 250): Promise<void> => {
  if (condition()) return
  if (attempts === 0) throw new Error('condition not reached')
  await Bun.sleep(20)
  await until(condition, attempts - 1)
}

const accountFile = (name: string, vendor: 'claude_cli' | 'codex_cli' | 'agy_cli' = 'claude_cli'): string =>
  path.join(accountDirFor(vendor, 'acct-1'), name)

const readAccountFile = (name: string): string => readFileSync(accountFile(name), 'utf8').trim()

describe('environment', () => {
  test('the child sees the allowlist and none of the secrets', async () => {
    const secrets = { DATABASE_URL: 'postgres://x', RIALTO_MASTER_KEY: 'k', RIALTO_ADMIN_TOKEN: 't', AWS_SECRET: 's' }
    const before = Object.keys(secrets).map((name) => [name, process.env[name]] as const)
    clis().install('claude', `env > "$CLAUDE_CONFIG_DIR/env.txt"\n${printing(CLAUDE_SUCCESS)}`)
    Object.assign(process.env, secrets)
    try {
      await collect(claudeInput())
    } finally {
      for (const [name, value] of before) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
    const names = readAccountFile('env.txt')
      .split('\n')
      .map((line) => line.split('=')[0])
    // PWD, SHLVL and _ are the shell's own.
    expect(
      names.filter((name) => !['PWD', 'OLDPWD', 'SHLVL', '_', '__CF_USER_TEXT_ENCODING'].includes(name)).sort()
    ).toEqual([
      'AGY_CLI_DISABLE_AUTO_UPDATE',
      'CLAUDE_CONFIG_DIR',
      'DISABLE_AUTOUPDATER',
      'LANG',
      'PATH',
      'TERM',
      'TMPDIR'
    ])
  })

  test('each vendor gets its own variable, and only claude a token', () => {
    expect(buildHarnessEnv('codex_cli', '/d', 'tok')).toMatchObject({ CODEX_HOME: '/d', TERM: 'dumb' })
    expect(buildHarnessEnv('codex_cli', '/d', 'tok')).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN')
    expect(buildHarnessEnv('codex_cli', '/d')).not.toHaveProperty('HOME')
    expect(buildHarnessEnv('agy_cli', '/d')).toMatchObject({ HOME: '/d' })
    expect(buildHarnessEnv('claude_cli', '/d', 'tok')).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: 'tok' })
  })

  test('decrypts the stored Claude token for the child', async () => {
    clis().install(
      'claude',
      `printf %s "$CLAUDE_CODE_OAUTH_TOKEN" > "$CLAUDE_CONFIG_DIR/token"\n${printing(CLAUDE_SUCCESS)}`
    )
    const before = process.env.RIALTO_MASTER_KEY
    process.env.RIALTO_MASTER_KEY = Buffer.alloc(32, 7).toString('base64')
    try {
      const account = { ...harnessAccount('claude_cli'), secretEnc: encryptSecret(sk('ant', 'oat01', 'abc')) }
      await collect(claudeInput({ account }))
    } finally {
      if (before === undefined) delete process.env.RIALTO_MASTER_KEY
      else process.env.RIALTO_MASTER_KEY = before
    }
    expect(readAccountFile('token')).toBe(sk('ant', 'oat01', 'abc'))
  })

  test('runs in an empty directory that is gone afterwards, with a private account directory', async () => {
    const dir = accountDirFor('claude_cli', 'acct-1')
    mkdirSync(dir, { recursive: true })
    chmodSync(dir, 0o755)
    clis().install(
      'claude',
      `pwd > "$CLAUDE_CONFIG_DIR/cwd"; ls -A | wc -l > "$CLAUDE_CONFIG_DIR/count"; cat "$(pwd).system.md" > "$CLAUDE_CONFIG_DIR/system"\n${printing(CLAUDE_SUCCESS)}`
    )
    const request = chatRequest({
      messages: [
        { role: 'system', content: 'Be terse.' },
        { role: 'user', content: [{ type: 'text', text: 'Hi' }] }
      ]
    })
    await collect(claudeInput({ request }))
    const cwd = readAccountFile('cwd')
    expect(cwd).toContain('/tmp/rialto-cwd/')
    expect(readAccountFile('count')).toBe('0')
    expect(readAccountFile('system')).toBe('Be terse.')
    await until(() => !existsSync(cwd) && !existsSync(`${cwd}.system.md`))
    expect(statSync(dir).mode & 0o777).toBe(0o700)
  })

  test('refuses an account id that would leave the accounts directory', () => {
    expect(() => accountDirFor('claude_cli', '../../etc')).toThrow()
  })
})

describe('answers', () => {
  test('collects a response', async () => {
    clis().install('claude', printing(CLAUDE_SUCCESS))
    const response = await collect(claudeInput({ request: chatRequest({ temperature: 0.2 }) }))
    expect(response).toMatchObject({
      id: 'msg_1',
      model: 'claude-sonnet-5-6',
      content: [
        { type: 'reasoning', text: '17*20 + 51' },
        { type: 'text', text: 'It is 391' }
      ],
      finishReason: { unified: 'stop' },
      usage: { inputTokens: 2, outputTokens: 30 },
      warnings: [{ type: 'unsupported', feature: 'temperature' }]
    })
  })

  test('streams codex and agy through the same entry', async () => {
    clis().install('codex', printing(CODEX_SUCCESS))
    clis().install('agy', printing(AGY_SUCCESS))
    const textOf = async (vendor: 'codex_cli' | 'agy_cli') => {
      const events = await Array.fromAsync(await stream(claudeInput({ account: harnessAccount(vendor) })))
      expect(events.at(-1)?.type).toBe('finish')
      return events.flatMap((event) => (event.type === 'text-delta' ? [event.delta] : [])).join('')
    }
    expect(await textOf('codex_cli')).toBe('391')
    expect(await textOf('agy_cli')).toBe('It is 391')
  })

  test('delivers events while the CLI is still running', async () => {
    const [head, tail] = [CLAUDE_SUCCESS.slice(0, 11), CLAUDE_SUCCESS.slice(11)]
    clis().install(
      'claude',
      `${printing(head, 'until [ -e "$CLAUDE_CONFIG_DIR/go" ]; do sleep 0.05; done')}\n${printing(tail)}`
    )
    const seen: string[] = []
    for await (const event of await stream(claudeInput())) {
      seen.push(event.type)
      if (event.type === 'text-delta' && event.delta === 'It is ') writeFileSync(accountFile('go'), '')
    }
    expect(seen.at(-1)).toBe('finish')
  })

  test('keeps characters split across writes, and U+2028, intact', async () => {
    const line = JSON.stringify({
      type: 'item.completed',
      item: { id: 'a', type: 'agent_message', text: '日本\u2028語' }
    })
    const bytes = [...new TextEncoder().encode(line)]
    const cut = bytes.findIndex((byte) => byte > 0x7f) + 1
    const octal = (part: number[]) => part.map((byte) => `\\${byte.toString(8).padStart(3, '0')}`).join('')
    clis().install(
      'codex',
      `cat >/dev/null; printf '${octal(bytes.slice(0, cut))}'; sleep 0.1; printf '${octal(bytes.slice(cut))}\\n'\n${printing(CODEX_SUCCESS.slice(-1))}`
    )
    const response = await collect(claudeInput({ account: harnessAccount('codex_cli') }))
    expect(response.content).toEqual([{ type: 'text', text: '日本\u2028語' }])
  })

  test('deletes the conversation agy saves, and nothing else', async () => {
    const saved = `.gemini/antigravity-cli/conversations/${AGY_SESSION_ID}.db`
    clis().install(
      'agy',
      `mkdir -p "$HOME/.gemini/antigravity-cli/conversations"; touch "$HOME/${saved}" "$HOME/.gemini/antigravity-cli/token"\n${printing(AGY_SUCCESS)}`
    )
    await collect(claudeInput({ account: harnessAccount('agy_cli') }))
    await until(() => !existsSync(accountFile(saved, 'agy_cli')))
    expect(existsSync(accountFile('.gemini/antigravity-cli/token', 'agy_cli'))).toBe(true)
  })
})

describe('failures', () => {
  test('rejects tools before starting anything', async () => {
    const request = chatRequest({ tools: [{ type: 'function', name: 'f', inputSchema: { type: 'object' } }] })
    const error = await rejection(executeCliHarness(claudeInput({ request })))
    expect(error).toMatchObject({ code: 'invalid_request', message: 'Tools are not supported on CLI harness backends' })
    expect(existsSync(clis().dataDir)).toBe(false)
  })

  test('a refused account rejects at once and stops the CLI, streaming or not', async () => {
    clis().install(
      'claude',
      `echo $$ > "$CLAUDE_CONFIG_DIR/pid"\n${printing([claudeRetry(429, 'rate_limit')], 'exec sleep 60')}`
    )
    const startedAt = performance.now()
    expect(await rejection(stream(claudeInput()))).toMatchObject({ code: 'upstream_rate_limited', status: 429 })
    expect(await rejection(collect(claudeInput()))).toMatchObject({ code: 'upstream_rate_limited' })
    expect(performance.now() - startedAt).toBeLessThan(5_000)
    await until(() => !isAlive(Number(readAccountFile('pid'))))
  })

  test('explains an exit without a result from stderr', async () => {
    clis().install('codex', 'cat > /dev/null; echo "Error: Not logged in. Run codex login" >&2; exit 1')
    expect(await rejection(collect(claudeInput({ account: harnessAccount('codex_cli') })))).toMatchObject({
      code: 'upstream_auth_failed'
    })
  })

  test('a CLI that is not installed is an upstream error', async () => {
    const error = await rejection(collect(claudeInput()))
    expect(error).toMatchObject({ code: 'upstream_error' })
    expect(classifyAccountError(error).kind).toBe('upstream')
  })

  test('a failure after the first output ends the stream with an error event', async () => {
    clis().install('claude', printing(CLAUDE_SUCCESS.slice(0, 11), 'exit 3'))
    const events = await Array.fromAsync(await stream(claudeInput()))
    expect(events.at(-1)).toMatchObject({ type: 'error', error: { code: 'upstream_error' } })
    expect(events.filter(({ type }) => type === 'error' || type === 'finish')).toHaveLength(1)
  })
})

describe('stopping', () => {
  test('a timeout is a GatewayError, and SIGKILL follows an ignored SIGTERM', async () => {
    clis().install(
      'claude',
      `trap '' TERM; echo $$ > "$CLAUDE_CONFIG_DIR/pid"; for i in $(seq 100); do sleep 0.2; done`
    )
    const startedAt = performance.now()
    const error = await rejection(collect(claudeInput({ timeoutMs: 500 })))
    expect(error).toMatchObject({ code: 'upstream_timeout' })
    expect(performance.now() - startedAt).toBeGreaterThan(3_000)
    await until(() => !isAlive(Number(readAccountFile('pid'))))
  }, 10_000)

  test('a client that leaves is an AbortError, so the account is not blamed', async () => {
    clis().install('claude', 'echo $$ > "$CLAUDE_CONFIG_DIR/pid"; exec sleep 60')
    const client = new AbortController()
    const pending = rejection(collect(claudeInput({ signal: client.signal })))
    await until(() => existsSync(accountFile('pid')) && readAccountFile('pid').length > 0)
    client.abort()
    const error = await pending
    expect(error).not.toBeInstanceOf(GatewayError)
    expect(classifyAccountError(error).kind).toBe('aborted')
    await until(() => !isAlive(Number(readAccountFile('pid'))))
  })

  test('a reader that stops early stops the CLI and what it started', async () => {
    clis().install(
      'claude',
      `sleep 60 & echo $! > "$CLAUDE_CONFIG_DIR/pid"\n${printing(CLAUDE_SUCCESS.slice(0, 11), 'wait')}`
    )
    for await (const event of await stream(claudeInput())) if (event.type === 'reasoning-delta') break
    await until(() => !isAlive(Number(readAccountFile('pid'))))
  })
})

describe('concurrency', () => {
  test('never runs more than the limit, per vendor, and a leaver frees its place in the queue', async () => {
    process.env.RIALTO_HARNESS_CONCURRENCY = '2'
    clis().install(
      'claude',
      `mkdir -p "$CLAUDE_CONFIG_DIR/run"; touch "$CLAUDE_CONFIG_DIR/run/$$"; ls "$CLAUDE_CONFIG_DIR/run" | wc -l >> "$CLAUDE_CONFIG_DIR/peaks"; sleep 0.3; rm "$CLAUDE_CONFIG_DIR/run/$$"\n${printing(CLAUDE_SUCCESS)}`
    )
    clis().install('codex', printing(CODEX_SUCCESS))
    const runs = Array.from({ length: 5 }, () => collect(claudeInput()))
    // Joins once both slots are taken, so it has to queue.
    await until(() => existsSync(accountFile('peaks')) && readAccountFile('peaks').split('\n').length === 2)
    const leaver = rejection(collect(claudeInput({ signal: AbortSignal.timeout(100) })))
    // Another vendor does not wait for claude's queue.
    const other = collect(claudeInput({ account: harnessAccount('codex_cli') }))
    expect((await other).content.at(-1)).toEqual({ type: 'text', text: '391' })
    expect(await leaver).toBeInstanceOf(Error)
    expect(await Promise.all(runs)).toHaveLength(5)
    const peaks = readAccountFile('peaks').split('\n').map(Number)
    expect(peaks).toHaveLength(5)
    expect(Math.max(...peaks)).toBeLessThanOrEqual(2)
    expect(readdirSync(accountFile('run'))).toEqual([])
  })

  test('a stream nobody reads still gives its slot back', async () => {
    process.env.RIALTO_HARNESS_CONCURRENCY = '1'
    clis().install('claude', printing(CLAUDE_SUCCESS))
    await stream(claudeInput())
    expect((await collect(claudeInput({ timeoutMs: 5_000 }))).id).toBe('msg_1')
  })

  test('queue timeout rejects quickly with service_unavailable without cooling down the account', async () => {
    process.env.RIALTO_HARNESS_CONCURRENCY = '1'
    process.env.RIALTO_HARNESS_QUEUE_TIMEOUT_MS = '150'
    clis().install(
      'claude',
      `echo $$ > "$CLAUDE_CONFIG_DIR/pid"; until [ -e "$CLAUDE_CONFIG_DIR/release" ]; do sleep 0.05; done\n${printing(CLAUDE_SUCCESS)}`
    )
    const holder = collect(claudeInput())
    await until(() => existsSync(accountFile('pid')) && readAccountFile('pid').length > 0)
    const startedAt = performance.now()
    const error = await rejection(collect(claudeInput()))
    const elapsedMs = performance.now() - startedAt
    expect(error).toBeInstanceOf(GatewayError)
    expect(error).toMatchObject({
      code: 'service_unavailable',
      status: 503,
      message: 'CLI harness concurrency queue saturated'
    })
    expect(judgeFailure(error)).toEqual({ action: 'skip_target' })
    expect(elapsedMs).toBeLessThan(2_000)
    writeFileSync(accountFile('release'), '')
    expect((await holder).id).toBe('msg_1')
  })

  test('starts execution timeout only after acquiring a semaphore slot', async () => {
    process.env.RIALTO_HARNESS_CONCURRENCY = '1'
    process.env.RIALTO_HARNESS_QUEUE_TIMEOUT_MS = '3000'
    clis().install(
      'claude',
      `if [ ! -e "$CLAUDE_CONFIG_DIR/first_started" ]; then touch "$CLAUDE_CONFIG_DIR/first_started"; until [ -e "$CLAUDE_CONFIG_DIR/release" ]; do sleep 0.05; done; fi\n${printing(CLAUDE_SUCCESS)}`
    )
    const first = collect(claudeInput({ timeoutMs: 5_000 }))
    await until(() => existsSync(accountFile('first_started')))
    // Waits 1000ms in the queue before running, longer than its 800ms execution timeout.
    const second = collect(claudeInput({ timeoutMs: 800 }))
    await Bun.sleep(1_000)
    writeFileSync(accountFile('release'), '')
    const [firstResult, secondResult] = await Promise.all([first, second])
    expect(firstResult.id).toBe('msg_1')
    expect(secondResult.id).toBe('msg_1')
  })
})

test('getHarnessVersions reads what is installed and reports the rest as null', async () => {
  clis().install('claude', 'echo "2.1.358 (Claude Code)"')
  clis().install('codex', 'echo "codex-cli 0.180.0"')
  resetHarnessVersionCache()
  expect(await getHarnessVersions()).toEqual({ claude_cli: '2.1.358', codex_cli: '0.180.0', agy_cli: null })
})
