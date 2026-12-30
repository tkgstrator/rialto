/**
 * Claude Code in print mode (`claude -p`), checked against 2.1.358.
 */
import { z } from 'zod'
import type { CanonicalFinishReason, CanonicalStreamEvent, CanonicalUsage } from '@/core/ir'
import dayjs from '@/lib/dayjs'
import { createBlockWriter, harnessError, isAccountFailure, parseJsonLine } from '../harnesses/events'
import type { HarnessCommandResult } from '../harnesses/runner'
import type { HarnessCommand, HarnessInput, HarnessParser } from '../harnesses/types'
import type { AccountProbe, AuthCheck } from './base'
import { CliProvider, classifyProbeFailure, type ProbeCommandRunner } from './cli-base'

const effortOf = (reasoning: HarnessInput['reasoning']): string | undefined => {
  if (reasoning === undefined || reasoning === 'provider-default') return undefined
  // Claude Code has nothing below low.
  return reasoning === 'none' || reasoning === 'minimal' ? 'low' : reasoning
}

const buildClaudeArgs = ({ upstreamModel, systemPromptFile, reasoning }: HarnessInput): string[] => {
  const effort = effortOf(reasoning)
  return [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    // Not --bare: it ignores subscription sign-ins and wants an API key.
    '--safe-mode',
    '--tools',
    '',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--disable-slash-commands',
    '--permission-mode',
    'dontAsk',
    '--model',
    upstreamModel,
    ...(systemPromptFile === undefined ? [] : ['--system-prompt-file', systemPromptFile]),
    ...(effort === undefined ? [] : ['--effort', effort])
  ]
}

const TokensSchema = z.number().nonnegative().catch(0)

const ResultUsageSchema = z.object({
  input_tokens: TokensSchema,
  output_tokens: TokensSchema,
  cache_read_input_tokens: TokensSchema,
  cache_creation_input_tokens: TokensSchema,
  output_tokens_details: z.object({ thinking_tokens: TokensSchema }).catch({ thinking_tokens: 0 })
})

const ApiEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('message_start'),
    message: z.object({ id: z.string().nonempty(), model: z.string().nonempty() })
  }),
  z.object({
    type: z.literal('content_block_delta'),
    index: z.number(),
    delta: z.discriminatedUnion('type', [
      z.object({ type: z.literal('text_delta'), text: z.string().catch('') }),
      z.object({ type: z.literal('thinking_delta'), thinking: z.string().catch('') })
    ])
  }),
  z.object({ type: z.literal('content_block_stop') })
])

const ClaudeLineSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('stream_event'), event: ApiEventSchema }),
  z.object({
    type: z.literal('system'),
    subtype: z.literal('api_retry'),
    error_status: z.number().nullish(),
    error: z.string().nullish()
  }),
  z.object({
    type: z.literal('rate_limit_event'),
    rate_limit_info: z.object({ status: z.string().nonempty(), resetsAt: z.number().nullish() })
  }),
  z.object({
    type: z.literal('result'),
    subtype: z.string().nonempty(),
    is_error: z.boolean().default(false),
    result: z.string().nullish(),
    errors: z.array(z.string().catch('')).catch([]),
    api_error_status: z.number().nullish(),
    stop_reason: z.string().nullish(),
    usage: ResultUsageSchema
  })
])

type ClaudeLine = z.infer<typeof ClaudeLineSchema>
type ResultLine = Extract<ClaudeLine, { type: 'result' }>

const present = <T>(value: T | null | undefined): T | undefined => (value === null ? undefined : value)

const finishReasonOf = (raw: string | undefined): CanonicalFinishReason => {
  if (raw === undefined || raw === 'end_turn' || raw === 'stop_sequence') return { unified: 'stop', raw }
  if (raw === 'max_tokens' || raw === 'model_context_window_exceeded') return { unified: 'length', raw }
  if (raw === 'refusal') return { unified: 'content-filter', raw }
  return { unified: 'other', raw }
}

const usageOf = ({ usage }: ResultLine): CanonicalUsage => ({
  inputTokens: usage.input_tokens,
  outputTokens: usage.output_tokens,
  cacheReadTokens: usage.cache_read_input_tokens,
  cacheWriteTokens: usage.cache_creation_input_tokens,
  reasoningTokens: usage.output_tokens_details.thinking_tokens
})

const createClaudeParser = (): HarnessParser => {
  const blocks = createBlockWriter()
  const state: { messageId: string | undefined; resetsAtSeconds: number | undefined } = {
    messageId: undefined,
    resetsAtSeconds: undefined
  }

  const retryAfterSeconds = (): number | undefined =>
    state.resetsAtSeconds === undefined ? undefined : Math.max(1, Math.ceil(state.resetsAtSeconds - dayjs().unix()))

  const onApiEvent = (event: z.infer<typeof ApiEventSchema>): CanonicalStreamEvent[] => {
    if (event.type === 'content_block_stop') return blocks.close()
    if (event.type === 'message_start') {
      const isFirst = state.messageId === undefined
      state.messageId = event.message.id
      return isFirst
        ? [
            {
              type: 'response-metadata',
              id: event.message.id,
              modelId: event.message.model,
              timestamp: dayjs().toDate()
            }
          ]
        : []
    }
    const key = `${state.messageId}:${event.index}`
    return event.delta.type === 'text_delta'
      ? blocks.write('text', key, event.delta.text)
      : blocks.write('reasoning', key, event.delta.thinking)
  }

  const onResult = (line: ResultLine): CanonicalStreamEvent[] => {
    if (line.is_error || line.subtype !== 'success') {
      // A failed API call still has the subtype "success"; only is_error tells.
      const message = [present(line.result), ...line.errors].filter((text) => text !== undefined)
      return [
        {
          type: 'error',
          error: harnessError({
            message: message.length === 0 ? line.subtype : message.join('; '),
            status: present(line.api_error_status),
            retryAfterSeconds: retryAfterSeconds()
          })
        }
      ]
    }
    return [
      ...blocks.close(),
      { type: 'finish', finishReason: finishReasonOf(present(line.stop_reason)), usage: usageOf(line) }
    ]
  }

  return {
    push: (raw) => {
      const parsed = ClaudeLineSchema.safeParse(parseJsonLine(raw))
      // Claude Code prints many more kinds of line than the ones used here.
      if (!parsed.success) return []
      const line = parsed.data
      if (line.type === 'stream_event') return onApiEvent(line.event)
      if (line.type === 'result') return onResult(line)
      if (line.type === 'rate_limit_event') {
        const { status, resetsAt } = line.rate_limit_info
        if (status === 'rejected') state.resetsAtSeconds = present(resetsAt)
        return []
      }
      const error = harnessError({
        message: `Claude Code is retrying: ${line.error}`,
        status: present(line.error_status),
        retryAfterSeconds: retryAfterSeconds()
      })
      return isAccountFailure(error) ? [{ type: 'error', error }] : []
    },
    sessionId: () => undefined
  }
}

const ClaudeStatusSchema = z.object({ loggedIn: z.boolean() })

export const parseClaudeStatus = (result: HarnessCommandResult): AuthCheck => {
  const parsed = ClaudeStatusSchema.safeParse(parseJsonLine(result.stdout))
  if (!parsed.success) return classifyProbeFailure(result)
  return parsed.data.loggedIn ? { state: 'present' } : { state: 'invalid', reason: 'Claude Code is not signed in' }
}

export class ClaudeCliProvider extends CliProvider {
  readonly vendor = 'claude_cli' as const
  readonly binary = 'claude'
  readonly configEnv = 'CLAUDE_CONFIG_DIR'
  readonly systemPromptVia = 'file' as const

  buildCommand(input: HarnessInput): HarnessCommand {
    return { args: buildClaudeArgs(input), stdin: input.userPrompt }
  }

  createParser(): HarnessParser {
    return createClaudeParser()
  }

  protected async probeWith(run: ProbeCommandRunner): Promise<AccountProbe> {
    return { auth: parseClaudeStatus(await run(['auth', 'status', '--json'])), quota: null }
  }
}

export const claudeCliProvider = new ClaudeCliProvider()
