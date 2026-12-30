/**
 * Antigravity CLI in print mode (`agy -p`), checked against 1.6.2.
 */
import { z } from 'zod'
import type { AccountQuota } from '@/core/account-pool'
import type { CanonicalStreamEvent } from '@/core/ir'
import dayjs from '@/lib/dayjs'
import { createBlockWriter, FINISHED, harnessError, parseJsonLine } from '../harnesses/events'
import type { HarnessCommand, HarnessInput, HarnessParser } from '../harnesses/types'
import { vendorRefusal } from '../harnesses/vendor-gate'
import type { AccountProbe } from './base'
import { CliProvider, classifyProbeFailure, type ProbeCommandRunner } from './cli-base'

/**
 * agy has no flag that removes its tools, and in print mode it runs shell
 * commands without asking. Deny rules outrank every other setting; without
 * them a prompt could read other accounts' sign-ins or /proc/1/environ.
 */
const SETTINGS = JSON.stringify({
  toolPermission: 'strict',
  allowNonWorkspaceAccess: false,
  permissions: {
    allow: [],
    ask: [],
    deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)']
  }
})

const effortOf = (reasoning: HarnessInput['reasoning']): string | undefined => {
  if (reasoning === undefined || reasoning === 'provider-default') return undefined
  return reasoning === 'minimal' ? 'low' : reasoning
}

const buildAgyArgs = ({ upstreamModel, reasoning }: HarnessInput): string[] => {
  const effort = effortOf(reasoning)
  return [
    '--no-server',
    '--output-format',
    'stream-json',
    '--input-format',
    'stream-json',
    '--disable-slash-commands',
    '--settings',
    SETTINGS,
    '--model',
    upstreamModel,
    ...(effort === undefined ? [] : ['--effort', effort]),
    // -p takes a value, so a bare -p swallows whatever flag follows it.
    // Empty means "read the prompt from stdin".
    '-p='
  ]
}

/** agy has no system prompt option, so it leads the first message. */
const buildAgyStdin = ({ systemPrompt, userPrompt }: HarnessInput): string => {
  const content =
    systemPrompt === undefined
      ? userPrompt
      : `<system_instructions>\n${systemPrompt}\n</system_instructions>\n\n${userPrompt}`
  return `${JSON.stringify({ event: 'user', message: { role: 'user', content } })}\n`
}

const TokensSchema = z.number().nonnegative().catch(0)

const AgyLineSchema = z.discriminatedUnion('event', [
  z.object({ event: z.literal('init'), conversation_id: z.uuid() }),
  z.object({
    event: z.literal('step_update'),
    step_update: z.object({
      step_index: z.number(),
      step_type: z.literal('agent_response'),
      state: z.string().nullish(),
      text_delta: z.string().catch('')
    })
  }),
  z.object({
    event: z.literal('result'),
    result: z.object({
      status: z.string().nonempty(),
      error: z.string().catch(''),
      usage: z.object({
        input_tokens: TokensSchema,
        output_tokens: TokensSchema,
        thinking_tokens: TokensSchema,
        cache_read_tokens: TokensSchema
      })
    })
  })
])

type AgyLine = z.infer<typeof AgyLineSchema>

const createAgyParser = (): HarnessParser => {
  const blocks = createBlockWriter()
  const state: { sessionId: string | undefined } = { sessionId: undefined }

  const onLine = (line: AgyLine): CanonicalStreamEvent[] => {
    if (line.event === 'init') {
      state.sessionId = line.conversation_id
      return [{ type: 'response-metadata', id: line.conversation_id, timestamp: dayjs().toDate() }]
    }
    if (line.event === 'step_update') {
      const { step_index, state: stepState, text_delta } = line.step_update
      // agy ends every message with a newline of its own.
      const isLast = stepState === 'DONE'
      const delta = isLast ? text_delta.replace(/\n$/, '') : text_delta
      const events = blocks.write('text', String(step_index), delta)
      return isLast ? [...events, ...blocks.close()] : events
    }
    const { status, error, usage } = line.result
    if (status !== 'SUCCESS') return [{ type: 'error', error: harnessError({ message: `${status}: ${error}` }) }]
    return [
      ...blocks.close(),
      {
        type: 'finish',
        finishReason: FINISHED,
        usage: {
          inputTokens: usage.input_tokens,
          outputTokens: usage.output_tokens,
          cacheReadTokens: usage.cache_read_tokens,
          cacheWriteTokens: 0,
          reasoningTokens: usage.thinking_tokens
        }
      }
    ]
  }

  return {
    push: (raw) => {
      const parsed = AgyLineSchema.safeParse(parseJsonLine(raw))
      return parsed.success ? onLine(parsed.data) : []
    },
    sessionId: () => state.sessionId
  }
}

const AgyUsageSchema = z.object({
  status: z.literal('SUCCESS'),
  command: z.object({
    data: z.object({
      groups: z.array(
        z.object({
          buckets: z.array(
            z.object({
              id: z.string().nonempty(),
              remaining_fraction: z.number(),
              reset_time: z.iso.datetime({ offset: true }).optional()
            })
          )
        })
      )
    })
  })
})

const toPercent = (fraction: number): number => Math.round(Math.min(1, Math.max(0, fraction)) * 10_000) / 100

/** `agy usage --json`. The bucket ids ("gemini-5h", …) become window keys. */
export const parseAgyUsage = (stdout: string): AccountQuota | null => {
  const parsed = AgyUsageSchema.safeParse(parseJsonLine(stdout))
  if (!parsed.success) return null
  return {
    windows: parsed.data.command.data.groups
      .flatMap((group) => group.buckets)
      .map(({ id, remaining_fraction, reset_time }) => ({
        key: id,
        utilizationPct: toPercent(1 - remaining_fraction),
        resetAt: reset_time === undefined ? null : reset_time
      }))
  }
}

export class AgyCliProvider extends CliProvider {
  readonly vendor = 'agy_cli' as const
  readonly binary = 'agy'
  // agy keeps everything under ~/.gemini and has no variable to move it.
  readonly configEnv = 'HOME'
  readonly systemPromptVia = 'prompt' as const

  refuseVendor(): string | null {
    return vendorRefusal(this.vendor)
  }

  buildCommand(input: HarnessInput): HarnessCommand {
    return { args: buildAgyArgs(input), stdin: buildAgyStdin(input) }
  }

  createParser(): HarnessParser {
    return createAgyParser()
  }

  // About half a megabyte per conversation, prompt included, and there is no
  // flag to turn saving off.
  leftovers(sessionId: string): string[] {
    return [
      ...['.db', '.db-wal', '.db-shm'].map((suffix) => `.gemini/antigravity-cli/conversations/${sessionId}${suffix}`),
      `.gemini/antigravity-cli/brain/${sessionId}`,
      `.gemini/antigravity-cli/presence/${sessionId}.lock`
    ]
  }

  protected async probeWith(run: ProbeCommandRunner): Promise<AccountProbe> {
    const status = await run(['--no-server', 'login', '--status'])
    if (status.exitCode !== 0) return { auth: classifyProbeFailure(status), quota: null }
    const usage = await run(['--no-server', 'usage', '--json'])
    const quota = parseAgyUsage(usage.stdout)
    // The quota comes from Google, so having it proves the sign-in works.
    return { auth: quota === null ? classifyProbeFailure(usage) : { state: 'live' }, quota }
  }
}

export const agyCliProvider = new AgyCliProvider()
