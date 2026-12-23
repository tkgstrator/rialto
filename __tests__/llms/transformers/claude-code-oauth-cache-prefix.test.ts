/**
 * Prompt caching is prefix-based. On the native /v1/messages OAuth path,
 * moving a mid-conversation system message into the top-level `system`
 * rewrites that prefix and re-bills the whole conversation, so models that
 * accept a `system` role inside `messages` must keep it where it was sent.
 */

import { describe, expect, test } from 'bun:test'
import { ClaudeCodeOauthTransformer } from '../../../src/llms/transformers/anthropic/claude-code-oauth'
import type { RuntimeProvider, TransformerContext } from '../../../src/schemas/domain'

const IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude."
const SUPPORTED = ['claude-opus-5-5', 'claude-opus-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5-6']

const system = [
  { type: 'text', text: IDENTITY },
  { type: 'text', text: 'Main prompt.', cache_control: { type: 'ephemeral', ttl: '1h' } }
]
const leading = [
  { role: 'system', content: 'Lead one.' },
  { role: 'system', content: [{ type: 'text', text: 'Lead two.' }] }
]
const conversation = [
  { role: 'user', content: [{ type: 'text', text: 'First.' }] },
  {
    role: 'system',
    content: [{ type: 'text', text: 'Mid reminder.', cache_control: { type: 'ephemeral', ttl: '5m' } }],
    clear_at: 'never'
  },
  { role: 'assistant', content: [{ type: 'text', text: 'Reply.' }] },
  { role: 'user', content: [{ type: 'text', text: 'Second.' }] },
  { role: 'system', content: 'Final reminder.', clear_at: 'next_user_message' }
]
const appended = [
  { role: 'assistant', content: [{ type: 'text', text: 'Another reply.' }] },
  { role: 'user', content: [{ type: 'text', text: 'Third.' }] },
  { role: 'system', content: 'Appended reminder.', clear_at: 'next_user_message' }
]

type Shaped = { system: Array<{ text?: string }>; messages: unknown[] }

// auth() edits the body in place, so every call gets its own copy.
async function shape(model: string, messages: unknown[]): Promise<Shaped> {
  // biome-ignore plugin: minimal RuntimeProvider stub carrying an active account overlay, so no DB or refresh is reached.
  const provider = {
    name: 'claude-code',
    api_base_url: 'https://api.anthropic.com/v1/messages',
    api_key: 'oauth',
    transformer: {
      subscriptionAuth: {
        subAccountId: 'sub_1',
        accessToken: 'fixture-token',
        expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
        refreshToken: null
      }
    }
  } as unknown as RuntimeProvider
  // biome-ignore plugin: the auth hook only reads the request headers and model.
  const context = { req: { headers: {}, model } } as unknown as TransformerContext
  const body = structuredClone({ model, max_tokens: 1024, system, messages })
  const result = await new ClaudeCodeOauthTransformer().auth(body, provider, context)
  // biome-ignore plugin: the returned body is unknown by design on the bypass path.
  return result.body as Shaped
}

describe.each(SUPPORTED)('native OAuth cache prefix — %s', (model) => {
  test('hoists only the initial system run and leaves later system messages untouched', async () => {
    const body = await shape(model, [...leading, ...conversation])
    expect(body.system.map((block) => block.text)).toEqual([IDENTITY, 'Main prompt.', 'Lead one.', 'Lead two.'])
    expect(body.system[1]).toEqual(system[1])
    expect(body.messages).toEqual(conversation)
  })

  test('keeps the previous request as a prefix when a system message is appended', async () => {
    const previous = await shape(model, conversation)
    const next = await shape(model, [...conversation, ...appended])
    expect(next.system).toEqual(previous.system)
    expect(next.system).toEqual(system)
    expect(next.messages.slice(0, previous.messages.length)).toEqual(previous.messages)
    expect(next.messages).toEqual([...conversation, ...appended])
  })
})

const ask = { role: 'user', content: [{ type: 'text', text: 'Ask.' }] }
const answer = { role: 'assistant', content: [{ type: 'text', text: 'Answer.' }] }
const toolUse = { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }] }
const toolResult = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] }
const searched = {
  role: 'assistant',
  content: [
    { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'q' } },
    { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [] }
  ]
}
const moved = { role: 'system', content: 'Moved.' }
const movedToo = { role: 'system', content: [{ type: 'text', text: 'Moved too.' }] }

// A later system group is only accepted after a user turn (or a server tool
// result), and only when an assistant turn or nothing follows it.
describe('native OAuth system group placement — claude-opus-5-5', () => {
  test.each([
    { name: 'between assistant text and user', before: [ask, answer], group: [moved, movedToo], after: [ask] },
    { name: 'between two user turns', before: [ask], group: [moved], after: [ask] },
    { name: 'between tool_use and tool_result', before: [ask, toolUse], group: [moved], after: [toolResult] }
  ])('hoists a group $name', async ({ before, group, after }) => {
    const body = await shape('claude-opus-5-5', [...before, ...group, ...after])
    const baseline = await shape('claude-opus-5-5', [...before, ...after])
    const hoisted = group.length === 2 ? ['Moved.', 'Moved too.'] : ['Moved.']
    expect(body.system.map((block) => block.text)).toEqual([IDENTITY, 'Main prompt.', ...hoisted])
    expect(body.messages).toEqual(baseline.messages)
  })

  test.each([
    {
      name: 'with a misplaced tool removal for upstream validation',
      messages: [ask, answer, { role: 'system', content: [{ type: 'tool_removal', name: 'search' }] }, ask]
    },
    { name: 'between user and assistant', messages: [ask, moved, movedToo, answer] },
    { name: 'ending the request after user', messages: [ask, moved] },
    { name: 'ending the request after a web search result', messages: [ask, searched, movedToo] }
  ])('keeps a group $name', async ({ messages }) => {
    const body = await shape('claude-opus-5-5', messages)
    expect(body.system).toEqual(system)
    expect(body.messages).toEqual(messages)
  })
})

describe('native OAuth cache prefix — unsupported model', () => {
  test('claude-opus-4-6 still hoists every system message', async () => {
    const body = await shape('claude-opus-4-6', [...leading, ...conversation])
    expect(body.system.map((block) => block.text)).toEqual([
      IDENTITY,
      'Main prompt.',
      'Lead one.',
      'Lead two.',
      'Mid reminder.',
      'Final reminder.'
    ])
    expect(body.messages).toEqual(conversation.filter((message) => message.role !== 'system'))
  })
})
