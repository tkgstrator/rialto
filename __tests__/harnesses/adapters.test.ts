import { describe, expect, test } from 'bun:test'
import type { CanonicalStreamEvent, GatewayErrorCode } from '@/core/ir'
import { agyAdapter } from '@/gateway/harnesses/agy'
import { claudeAdapter } from '@/gateway/harnesses/claude'
import { codexAdapter } from '@/gateway/harnesses/codex'
import { harnessError, parseRetryAfterSeconds } from '@/gateway/harnesses/events'
import { judgeFailure } from '@/gateway/sdk/errors'
import dayjs from '@/lib/dayjs'
import { googleToken, sk } from '../synthetic-secrets'
import {
  AGY_SESSION_ID,
  AGY_SUCCESS,
  agyFailure,
  CLAUDE_SUCCESS,
  CODEX_RECONNECTING_401,
  CODEX_SUCCESS,
  claudeFailure,
  claudeRetry
} from './fixtures'
import { parseAll } from './helpers'

const INPUT = { upstreamModel: 'up-model', cwd: '/tmp/rialto-cwd/x', userPrompt: 'Hello' }

const errorOf = (events: CanonicalStreamEvent[]) => {
  const last = events.at(-1)
  if (last?.type !== 'error') throw new Error(`expected an error event, got ${last?.type}`)
  return last.error
}

const codeOf = (events: CanonicalStreamEvent[]): GatewayErrorCode => errorOf(events).code

const withoutTime = (events: CanonicalStreamEvent[]) =>
  events.map((event) => (event.type === 'response-metadata' ? { type: event.type, id: event.id } : event))

describe('claude', () => {
  test('builds the command', () => {
    const { args, stdin } = claudeAdapter.buildCommand(INPUT)
    expect(args).toEqual(
      '-p --output-format stream-json --verbose --include-partial-messages --safe-mode --tools|--strict-mcp-config --no-session-persistence --disable-slash-commands --permission-mode dontAsk --model up-model'
        .split('|')
        .flatMap((part, index) => (index === 0 ? [...part.split(' '), ''] : part.split(' ')))
    )
    expect(stdin).toBe('Hello')
    expect(args).not.toContain('--bare')
  })

  test('adds the system prompt as a file, and the effort', () => {
    const { args } = claudeAdapter.buildCommand({
      ...INPUT,
      systemPrompt: 'Be terse.',
      systemPromptFile: '/tmp/p.md',
      reasoning: 'minimal'
    })
    expect(args.slice(-4)).toEqual(['--system-prompt-file', '/tmp/p.md', '--effort', 'low'])
    expect(args).not.toContain('Be terse.')
    expect(claudeAdapter.buildCommand({ ...INPUT, reasoning: 'provider-default' }).args).not.toContain('--effort')
  })

  test('streams reasoning, text and usage', () => {
    expect(withoutTime(parseAll(claudeAdapter.createParser(), CLAUDE_SUCCESS))).toEqual([
      { type: 'response-metadata', id: 'msg_1' },
      { type: 'reasoning-start', id: 'reasoning-0' },
      { type: 'reasoning-delta', id: 'reasoning-0', delta: '17*20 ' },
      { type: 'reasoning-delta', id: 'reasoning-0', delta: '+ 51' },
      { type: 'reasoning-end', id: 'reasoning-0' },
      { type: 'text-start', id: 'text-1' },
      { type: 'text-delta', id: 'text-1', delta: 'It is ' },
      { type: 'text-delta', id: 'text-1', delta: '391' },
      { type: 'text-end', id: 'text-1' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: 'end_turn' },
        usage: { inputTokens: 2, outputTokens: 30, cacheReadTokens: 40, cacheWriteTokens: 533, reasoningTokens: 25 }
      }
    ])
  })

  test.each([
    ['Not logged in · Please run /login', null, 'upstream_auth_failed'],
    ['Failed to authenticate. API Error: 401 OAuth access token is invalid.', 401, 'upstream_auth_failed'],
    ["You've hit your weekly limit · resets Jan 3", 429, 'upstream_rate_limited'],
    ['Credit balance is too low', 400, 'upstream_rate_limited'],
    ['API Error: 403 Permission denied for model claude-opus', 403, 'service_unavailable'],
    ['API Error: 403 Forbidden: token expired', 403, 'upstream_auth_failed'],
    ['API Error: 400 No eligible provider for this model.', 400, 'invalid_request'],
    ['API Error: 404 model: no-such-model', 404, 'model_not_found'],
    ['API Error: 529 Overloaded', 529, 'upstream_error']
  ] as const)('classifies %p', (message, status, code) => {
    expect(codeOf(parseAll(claudeAdapter.createParser(), [claudeFailure(message, status)]))).toBe(code)
  })

  test('gives up on the first retry of a refused account, not of a busy server', () => {
    expect(codeOf(parseAll(claudeAdapter.createParser(), [claudeRetry(429, 'rate_limit')]))).toBe(
      'upstream_rate_limited'
    )
    expect(codeOf(parseAll(claudeAdapter.createParser(), [claudeRetry(401, 'authentication_failed')]))).toBe(
      'upstream_auth_failed'
    )
    expect(parseAll(claudeAdapter.createParser(), [claudeRetry(529, 'overloaded')])).toEqual([])
  })

  test('reports when the limit resets', () => {
    const resetsAt = dayjs().unix() + 3_600
    const error = errorOf(
      parseAll(claudeAdapter.createParser(), [
        { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: 'five_hour' } },
        claudeFailure("You've hit your limit", 429)
      ])
    )
    expect(error.retryAfterSeconds).toBeGreaterThan(3_590)
    expect(error.retryAfterSeconds).toBeLessThanOrEqual(3_600)
  })
})

describe('codex', () => {
  test('builds the command', () => {
    const { args, stdin } = codexAdapter.buildCommand(INPUT)
    expect(args.slice(0, 14)).toEqual(
      'exec --json --ephemeral --skip-git-repo-check --ignore-user-config --ignore-rules --no-read-memories --no-subagents --web-search disabled -s read-only -c approval_policy="never"'.split(
        ' '
      )
    )
    expect(args.slice(-5)).toEqual(['-m', 'up-model', '-C', '/tmp/rialto-cwd/x', '-'])
    expect(stdin).toBe('Hello')
  })

  test('takes the tools away', () => {
    const { args } = codexAdapter.buildCommand(INPUT)
    const disabled = args.filter((_arg, index) => args[index - 1] === '--disable')
    expect(disabled).toEqual(
      expect.arrayContaining(['shell_tool', 'unified_exec', 'code_mode_host', 'apps', 'plugins'])
    )
  })

  test('adds the system prompt as a file, and the effort', () => {
    const { args } = codexAdapter.buildCommand({ ...INPUT, systemPromptFile: '/tmp/p.md', reasoning: 'xhigh' })
    expect(args).toContain('model_instructions_file="/tmp/p.md"')
    expect(args[args.indexOf('--effort') + 1]).toBe('xhigh')
  })

  test('streams reasoning, text and usage, with cached input apart', () => {
    expect(withoutTime(parseAll(codexAdapter.createParser(), CODEX_SUCCESS))).toEqual([
      { type: 'response-metadata', id: 'thread-1' },
      { type: 'reasoning-start', id: 'reasoning-0' },
      { type: 'reasoning-delta', id: 'reasoning-0', delta: '17*20 + 51' },
      { type: 'reasoning-end', id: 'reasoning-0' },
      { type: 'reasoning-start', id: 'reasoning-1' },
      { type: 'reasoning-delta', id: 'reasoning-1', delta: 'Let me see.' },
      { type: 'reasoning-end', id: 'reasoning-1' },
      { type: 'text-start', id: 'text-2' },
      { type: 'text-delta', id: 'text-2', delta: '391' },
      { type: 'text-end', id: 'text-2' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: undefined },
        usage: { inputTokens: 2396, outputTokens: 45, cacheReadTokens: 8000, cacheWriteTokens: 0, reasoningTokens: 40 }
      }
    ])
  })

  test('gives up on the first reconnect of a refused account, not of a dropped line', () => {
    const error = errorOf(parseAll(codexAdapter.createParser(), [CODEX_RECONNECTING_401]))
    expect(error.code).toBe('upstream_auth_failed')
    expect(String(error.cause)).not.toContain(sk('abcdef'))
    expect(
      parseAll(codexAdapter.createParser(), [{ type: 'error', message: 'Reconnecting... 1/5 (stream closed)' }])
    ).toEqual([])
  })

  test.each([
    ["You've hit your usage limit. Try again in 3 days 4 hours.", 'upstream_rate_limited', 273_600],
    ["The 'x' model is not supported when using Codex with a ChatGPT account.", 'model_not_found', undefined],
    ['Your input exceeds the context window of this model.', 'invalid_request', undefined],
    ['stream disconnected before completion', 'upstream_error', undefined]
  ] as const)('classifies %p', (message, code, retryAfterSeconds) => {
    const error = errorOf(parseAll(codexAdapter.createParser(), [{ type: 'turn.failed', error: { message } }]))
    expect(error.code).toBe(code)
    expect(error.retryAfterSeconds).toBe(retryAfterSeconds)
  })
})

describe('agy', () => {
  test('builds the command with -p= last, so it cannot swallow a flag', () => {
    const { args } = agyAdapter.buildCommand({ ...INPUT, reasoning: 'high' })
    expect(args.at(-1)).toBe('-p=')
    expect(args.slice(0, 6)).toEqual(
      '--no-server --output-format stream-json --input-format stream-json --disable-slash-commands'.split(' ')
    )
    expect(args.slice(-5, -1)).toEqual(['--model', 'up-model', '--effort', 'high'])
  })

  test('denies every tool action', () => {
    const { args } = agyAdapter.buildCommand(INPUT)
    const settings = JSON.parse(args[args.indexOf('--settings') + 1])
    expect(settings.permissions.allow).toEqual([])
    expect(settings.permissions.deny).toEqual(
      expect.arrayContaining(['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'mcp(*)'])
    )
  })

  test('sends the prompt as one line of JSON, led by the system prompt', () => {
    const { stdin } = agyAdapter.buildCommand({ ...INPUT, userPrompt: 'a\nb', systemPrompt: 'Be terse.' })
    expect(stdin.trimEnd()).not.toContain('\n')
    const { event, message } = JSON.parse(stdin)
    expect(event).toBe('user')
    expect(message.content).toBe('<system_instructions>\nBe terse.\n</system_instructions>\n\na\nb')
  })

  test('streams text and usage', () => {
    const parser = agyAdapter.createParser()
    expect(withoutTime(parseAll(parser, AGY_SUCCESS))).toEqual([
      { type: 'response-metadata', id: AGY_SESSION_ID },
      { type: 'text-start', id: 'text-0' },
      { type: 'text-delta', id: 'text-0', delta: 'It is ' },
      { type: 'text-delta', id: 'text-0', delta: '391' },
      { type: 'text-end', id: 'text-0' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: undefined },
        usage: { inputTokens: 2437, outputTokens: 29, cacheReadTokens: 16909, cacheWriteTokens: 0, reasoningTokens: 19 }
      }
    ])
    expect(parser.sessionId()).toBe(AGY_SESSION_ID)
  })

  test('takes nothing but a UUID as the session id, since it names files to delete', () => {
    const parser = agyAdapter.createParser()
    parseAll(parser, [{ event: 'init', conversation_id: '../../..' }])
    expect(parser.sessionId()).toBeUndefined()
  })

  test.each([
    ['authentication failed or timed out', 'upstream_auth_failed'],
    ['RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h13m5s.', 'upstream_rate_limited'],
    ['invalid model selection (--model "x"): model x is not recognized as a known model', 'model_not_found'],
    ['connection reset by peer', 'upstream_error']
  ] as const)('classifies %p', (message, code) => {
    expect(codeOf(parseAll(agyAdapter.createParser(), [agyFailure(message)]))).toBe(code)
  })
})

describe('shared', () => {
  test('skips log lines and unknown events', () => {
    for (const adapter of [claudeAdapter, codexAdapter, agyAdapter]) {
      const noise = ['2026-12-29 ERROR something', '', '{"broken":', { type: 'new_thing' }, { event: 'new_thing' }]
      expect(parseAll(adapter.createParser(), noise)).toEqual([])
    }
  })

  test.each([
    ['try again in 500ms', 1],
    ['Resets in 2h13m5s', 7_985],
    ['retry after 30s', 30],
    ['resets 3pm', undefined]
  ] as const)('reads the wait in %p', (message, seconds) => {
    expect(parseRetryAfterSeconds(message)).toBe(seconds)
  })

  test('classifies 403 permission denied as skip rather than permanent auth invalidation', () => {
    const byStatus = harnessError({
      message: 'API Error: 403 Forbidden: model not permitted on this plan',
      status: 403
    })
    expect(byStatus.code).toBe('service_unavailable')
    expect(judgeFailure(byStatus)).toEqual({ action: 'skip' })

    const byMessage = harnessError({ message: 'Error: permission_denied: access denied for requested model' })
    expect(byMessage.code).toBe('service_unavailable')
    expect(judgeFailure(byMessage)).toEqual({ action: 'skip' })

    expect(codeOf(parseAll(claudeAdapter.createParser(), [claudeRetry(403, 'permission_error')]))).toBe(
      'service_unavailable'
    )
  })

  test.each([
    ['403 Forbidden: not logged in', 403],
    ['HTTP 403: login required', 403],
    ['API Error 403: token expired', 403],
    ['403 invalid_grant', 403],
    ['403 invalid api key', 403],
    ['API Error: 401 Unauthorized', 401],
    ['Not logged in. Please sign in again.', undefined]
  ] as const)('classifies explicit sign-in failure %p as permanent auth invalidation', (message, status) => {
    const error = harnessError({ message, status })
    expect(error.code).toBe('upstream_auth_failed')
    expect(judgeFailure(error).action).toBe('invalid')
  })

  test('keeps what the CLI said out of the client-facing message', () => {
    const error = harnessError({ message: `boom at https://internal.example Bearer abc123 ${googleToken('zzz')}` })
    expect(error.message).not.toContain('internal.example')
    expect(String(error.cause)).toContain('boom')
    expect(String(error.cause)).not.toMatch(/abc123|ya29/)
  })
})
