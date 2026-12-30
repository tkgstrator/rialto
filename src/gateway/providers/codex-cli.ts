/**
 * Codex in non-interactive mode (`codex exec --json`), checked against
 * 0.180.0. It prints whole messages, so a stream has few, large deltas.
 */
import { z } from 'zod'
import type { CanonicalStreamEvent, CanonicalUsage } from '@/core/ir'
import dayjs from '@/lib/dayjs'
import { createBlockWriter, FINISHED, harnessError, isAccountFailure, parseJsonLine } from '../harnesses/events'
import type { HarnessCommand, HarnessInput, HarnessParser } from '../harnesses/types'
import type { AccountProbe } from './base'
import { CliProvider, classifyProbeFailure, type ProbeCommandRunner } from './cli-base'

/**
 * The read-only sandbox still lets commands read every file this process
 * can, other accounts' sign-ins and /proc/1/environ included, and `apps`
 * reaches the account's connected services. A chat needs none of it.
 */
const DISABLED_FEATURES = [
  'apps',
  'browser_use',
  'browser_use_external',
  'code_mode_host',
  'computer_use',
  'goals',
  'hooks',
  'image_generation',
  'in_app_browser',
  'multi_agent',
  'plugins',
  'shell_tool',
  'skill_mcp_dependency_install',
  'sleep_tool',
  'tool_suggest',
  'unified_exec',
  'view_image'
] as const

const effortOf = (reasoning: HarnessInput['reasoning']): string | undefined => {
  if (reasoning === undefined || reasoning === 'provider-default') return undefined
  // Not every Codex model accepts the two below low.
  return reasoning === 'none' || reasoning === 'minimal' ? 'low' : reasoning
}

const buildCodexArgs = ({ upstreamModel, cwd, systemPromptFile, reasoning }: HarnessInput): string[] => {
  const effort = effortOf(reasoning)
  return [
    'exec',
    '--json',
    '--ephemeral',
    '--skip-git-repo-check',
    '--ignore-user-config',
    '--ignore-rules',
    '--no-read-memories',
    '--no-subagents',
    '--web-search',
    'disabled',
    '-s',
    'read-only',
    '-c',
    'approval_policy="never"',
    ...DISABLED_FEATURES.flatMap((feature) => ['--disable', feature]),
    // Replaces Codex's own coding-agent instructions. A JSON string is a
    // valid TOML string.
    ...(systemPromptFile === undefined ? [] : ['-c', `model_instructions_file=${JSON.stringify(systemPromptFile)}`]),
    ...(effort === undefined ? [] : ['--effort', effort]),
    '-m',
    upstreamModel,
    '-C',
    cwd,
    '-'
  ]
}

const TokensSchema = z.number().nonnegative().catch(0)

const CodexLineSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('thread.started'), thread_id: z.string().nonempty() }),
  z.object({
    type: z.literal('item.completed'),
    item: z.discriminatedUnion('type', [
      z.object({
        type: z.literal('agent_message'),
        id: z.string().nonempty(),
        text: z.string().catch(''),
        phase: z.string().nullish()
      }),
      z.object({ type: z.literal('reasoning'), id: z.string().nonempty(), text: z.string().catch('') })
    ])
  }),
  z.object({
    type: z.literal('turn.completed'),
    usage: z.object({
      input_tokens: TokensSchema,
      cached_input_tokens: TokensSchema,
      cache_write_input_tokens: TokensSchema,
      output_tokens: TokensSchema,
      reasoning_output_tokens: TokensSchema
    })
  }),
  z.object({ type: z.literal('error'), message: z.string().catch('') }),
  z.object({ type: z.literal('turn.failed'), error: z.object({ message: z.string().catch('') }) })
])

type CodexLine = z.infer<typeof CodexLineSchema>
type CodexItem = Extract<CodexLine, { type: 'item.completed' }>['item']
type CodexUsage = Extract<CodexLine, { type: 'turn.completed' }>['usage']

/** OpenAI counts cached tokens inside input_tokens; the IR keeps them apart. */
const usageOf = (usage: CodexUsage): CanonicalUsage => ({
  inputTokens: Math.max(0, usage.input_tokens - usage.cached_input_tokens - usage.cache_write_input_tokens),
  outputTokens: usage.output_tokens,
  cacheReadTokens: usage.cached_input_tokens,
  cacheWriteTokens: usage.cache_write_input_tokens,
  reasoningTokens: usage.reasoning_output_tokens
})

const createCodexParser = (): HarnessParser => {
  const blocks = createBlockWriter()

  const onItem = (item: CodexItem): CanonicalStreamEvent[] => {
    // Commentary is the agent thinking aloud before its answer.
    const isAnswer = item.type === 'agent_message' && item.phase !== 'commentary'
    return [...blocks.write(isAnswer ? 'text' : 'reasoning', item.id, item.text), ...blocks.close()]
  }

  const onLine = (line: CodexLine): CanonicalStreamEvent[] => {
    switch (line.type) {
      case 'thread.started':
        return [{ type: 'response-metadata', id: line.thread_id, timestamp: dayjs().toDate() }]
      case 'item.completed':
        return onItem(line.item)
      case 'turn.completed':
        return [...blocks.close(), { type: 'finish', finishReason: FINISHED, usage: usageOf(line.usage) }]
      case 'turn.failed':
        return [{ type: 'error', error: harnessError({ message: line.error.message }) }]
      case 'error': {
        // Also printed for each reconnect. Only turn.failed is final, but a
        // refused account stays refused however often Codex reconnects.
        const error = harnessError({ message: line.message })
        return isAccountFailure(error) ? [{ type: 'error', error }] : []
      }
    }
  }

  return {
    push: (raw) => {
      const parsed = CodexLineSchema.safeParse(parseJsonLine(raw))
      return parsed.success ? onLine(parsed.data) : []
    },
    sessionId: () => undefined
  }
}

export class CodexCliProvider extends CliProvider {
  readonly vendor = 'codex_cli' as const
  readonly binary = 'codex'
  readonly configEnv = 'CODEX_HOME'
  readonly systemPromptVia = 'file' as const

  buildCommand(input: HarnessInput): HarnessCommand {
    return { args: buildCodexArgs(input), stdin: input.userPrompt }
  }

  createParser(): HarnessParser {
    return createCodexParser()
  }

  protected async probeWith(run: ProbeCommandRunner): Promise<AccountProbe> {
    const result = await run(['login', 'status'])
    return { auth: result.exitCode === 0 ? { state: 'present' } : classifyProbeFailure(result), quota: null }
  }
}

export const codexCliProvider = new CodexCliProvider()
