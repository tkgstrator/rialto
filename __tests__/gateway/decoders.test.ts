/** Each surface's request into the canonical form. */
import { describe, expect, test } from 'bun:test'
import { type CanonicalChatRequest, GatewayError } from '@/core/ir'
import { prepareRequest } from '@/gateway/sdk/prepare'
import {
  decodeAnthropicRequest,
  decodeGeminiRequest,
  decodeImageGenerationRequest,
  decodeOpenAIChatRequest,
  decodeOpenAIResponsesRequest,
  estimateTokens
} from '@/gateway/transformers'
import type { Wire } from './helpers'

const SCHEMA = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }

/** The same conversation, whichever surface it came through. */
const CONVERSATION = [
  { role: 'system', content: 'Be brief.' },
  {
    role: 'user',
    content: [
      { type: 'text', text: 'Where is this?' },
      { type: 'file', data: { type: 'data', data: 'QUJD' } }
    ]
  },
  {
    role: 'assistant',
    content: [
      { type: 'text', text: 'Checking.' },
      { type: 'tool-call', toolCallId: 'call_1', toolName: 'get_weather', input: { city: 'Tokyo' } }
    ]
  },
  { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_1', toolName: 'get_weather' }] }
]

describe('requests', () => {
  const requests: [string, CanonicalChatRequest][] = [
    [
      'anthropic-messages',
      decodeAnthropicRequest({
        model: 'm',
        max_tokens: 100,
        system: 'Be brief.',
        output_config: { effort: 'high' },
        tool_choice: { type: 'any' },
        tools: [{ name: 'get_weather', input_schema: SCHEMA }],
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Where is this?' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } }
            ]
          },
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Checking.' },
              { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Tokyo' } }
            ]
          },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: '21 C' }] }
        ]
      })
    ],
    [
      'openai-chat',
      decodeOpenAIChatRequest({
        model: 'm',
        max_completion_tokens: 100,
        reasoning_effort: 'high',
        tool_choice: 'required',
        tools: [{ type: 'function', function: { name: 'get_weather', parameters: SCHEMA } }],
        messages: [
          { role: 'system', content: 'Be brief.' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Where is this?' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }
            ]
          },
          {
            role: 'assistant',
            content: 'Checking.',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Tokyo"}' } }
            ]
          },
          { role: 'tool', tool_call_id: 'call_1', content: '21 C' }
        ]
      })
    ],
    [
      'openai-responses',
      decodeOpenAIResponsesRequest({
        model: 'm',
        max_output_tokens: 100,
        instructions: 'Be brief.',
        reasoning: { effort: 'high' },
        tool_choice: 'required',
        tools: [{ type: 'function', name: 'get_weather', parameters: SCHEMA }],
        input: [
          {
            role: 'user',
            content: [
              { type: 'input_text', text: 'Where is this?' },
              { type: 'input_image', image_url: 'data:image/png;base64,QUJD' }
            ]
          },
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Checking.' }] },
          { type: 'function_call', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"Tokyo"}' },
          { type: 'function_call_output', call_id: 'call_1', output: '21 C' }
        ]
      })
    ],
    [
      'gemini-generate',
      decodeGeminiRequest(
        {
          system_instruction: { parts: [{ text: 'Be brief.' }] },
          generationConfig: { maxOutputTokens: 100, thinkingConfig: { thinkingLevel: 'HIGH' } },
          toolConfig: { functionCallingConfig: { mode: 'ANY' } },
          tools: [
            {
              functionDeclarations: [
                {
                  name: 'get_weather',
                  parameters: { type: 'OBJECT', properties: { city: { type: 'STRING' } }, required: ['city'] }
                }
              ]
            }
          ],
          contents: [
            {
              role: 'user',
              parts: [{ text: 'Where is this?' }, { inline_data: { mime_type: 'image/png', data: 'QUJD' } }]
            },
            {
              role: 'model',
              parts: [{ text: 'Checking.' }, { functionCall: { name: 'get_weather', args: { city: 'Tokyo' } } }]
            },
            { role: 'user', parts: [{ functionResponse: { name: 'get_weather', response: { result: '21 C' } } }] }
          ]
        },
        { model: 'm', stream: false }
      )
    ]
  ]

  test.each(requests)('%s decodes to the same conversation', (surface, request) => {
    expect(request).toMatchObject({
      surface,
      model: 'm',
      stream: false,
      maxOutputTokens: 100,
      reasoning: 'high',
      toolChoice: { type: 'required' }
    })
    expect(request.messages).toMatchObject(CONVERSATION)
    expect(request.messages).toHaveLength(CONVERSATION.length)
    expect(request.tools).toMatchObject([{ type: 'function', name: 'get_weather', inputSchema: SCHEMA }])
  })

  test('tool call ids Anthropic would refuse are replaced, the same way on both ends', () => {
    const id = `call.${'x'.repeat(80)}`
    const { messages } = decodeOpenAIChatRequest({
      model: 'm',
      messages: [
        { role: 'assistant', content: null, tool_calls: [{ id, function: { name: 'f', arguments: '' } }] },
        { role: 'tool', tool_call_id: id, content: 'ok' }
      ]
    })
    const [call, result] = messages.flatMap(({ content }): Wire[] => (typeof content === 'string' ? [] : content))
    const callId = call.toolCallId
    expect(callId).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
    expect(result).toMatchObject({ toolCallId: callId, toolName: 'f' })
  })

  test('Anthropic: thinking, caching and betas reach Anthropic as sent', () => {
    const { providerOptions, messages } = decodeAnthropicRequest(
      {
        model: 'm',
        max_tokens: 9000,
        thinking: { type: 'enabled', budget_tokens: 5000 },
        system: [{ type: 'text', text: 'Long', cache_control: { type: 'ephemeral', ttl: '1h' } }],
        messages: [{ role: 'user', content: 'Hi' }]
      },
      { beta: 'a-1, b-2' }
    )
    expect(providerOptions?.anthropic).toEqual({
      thinking: { type: 'enabled', budgetTokens: 5000 },
      anthropicBeta: ['a-1', 'b-2']
    })
    expect(messages[0].providerOptions).toEqual({ anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } })
  })

  test('Anthropic: tool_reference blocks inside tool_result content parse cleanly', () => {
    const request = decodeAnthropicRequest({
      model: 'm',
      max_tokens: 100,
      messages: [
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_1', name: 'tool_search', input: { query: 'weather' } }]
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_1',
              content: [
                { type: 'tool_reference', tool_name: 'get_weather', cache_control: { type: 'ephemeral' } },
                { type: 'text', text: 'Found 1 tool.' }
              ]
            }
          ]
        }
      ]
    })
    const toolMsg = request.messages[1]
    expect(toolMsg.role).toBe('tool')
    expect(toolMsg.content[0]).toMatchObject({
      type: 'tool-result',
      toolCallId: 'toolu_1',
      toolName: 'tool_search',
      output: {
        type: 'content',
        value: [
          {
            type: 'custom',
            providerOptions: {
              anthropic: { type: 'tool-reference', toolName: 'get_weather', cacheControl: { type: 'ephemeral' } }
            }
          },
          { type: 'text', text: 'Found 1 tool.' }
        ]
      }
    })
    const forOpenAI = prepareRequest(request, 'openai')
    const adaptedTool = forOpenAI.messages[1]
    expect(adaptedTool.role).toBe('tool')
    expect(adaptedTool.content[0]).toMatchObject({
      output: {
        type: 'content',
        value: [
          { type: 'text', text: '[tool_reference: get_weather]' },
          { type: 'text', text: 'Found 1 tool.' }
        ]
      }
    })
  })

  test('prepareRequest rejects unsupported provider-defined tools sent to another vendor', () => {
    const request = decodeAnthropicRequest({
      model: 'm',
      max_tokens: 100,
      tools: [{ type: 'bash_20250124', name: 'bash' }],
      messages: [{ role: 'user', content: 'ls' }]
    })
    expect(prepareRequest(request, 'anthropic').tools).toMatchObject([
      { type: 'provider', id: 'anthropic.bash_20250124' }
    ])
    expect(() => prepareRequest(request, 'openai')).toThrow(GatewayError)
    expect(() => prepareRequest(request, 'openai')).toThrow(/not supported by openai/)
  })

  test('Gemini: calls without ids are paired with their results by name and order', () => {
    const { messages } = decodeGeminiRequest(
      {
        contents: [
          { role: 'model', parts: ['a', 'b', 'a'].map((name) => ({ functionCall: { name, args: {} } })) },
          { role: 'user', parts: ['b', 'a', 'a'].map((name) => ({ functionResponse: { name, response: {} } })) }
        ]
      },
      { model: 'm', stream: false }
    )
    const ids = messages.map(({ content }) =>
      typeof content === 'string' ? [] : content.map((part) => ('toolCallId' in part ? part.toolCallId : ''))
    )
    expect(ids).toEqual([
      ['call_1', 'call_2', 'call_3'],
      ['call_2', 'call_1', 'call_3']
    ])
  })

  test.each([
    ['a missing field', () => decodeAnthropicRequest({ model: 'm', messages: [] }), /max_tokens|messages/],
    [
      'stored state',
      () => decodeOpenAIResponsesRequest({ model: 'm', input: 'x', previous_response_id: 'r' }),
      /previous/
    ],
    [
      'several choices',
      () => decodeOpenAIChatRequest({ model: 'm', n: 2, messages: [{ role: 'user', content: 'x' }] }),
      /^n:/
    ],
    [
      'a local file URL',
      () =>
        decodeOpenAIChatRequest({
          model: 'm',
          messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'file:///etc/passwd' } }] }]
        }),
      /http/
    ],
    ['an image without a prompt', () => decodeImageGenerationRequest({ model: 'm' }), /prompt/]
  ])('%s is a 400 that says what is wrong', (_, decode, message) => {
    expect(decode).toThrow(message)
    expect(decode).toThrow(GatewayError)
  })
})

test('the token estimate is the count of a real tokenizer, plus a little for each message', () => {
  const estimate = (content: string) =>
    estimateTokens(decodeOpenAIChatRequest({ model: 'm', messages: [{ role: 'user', content }] }))
  const empty = estimate('')
  expect(estimate('hello world') - empty).toBe(2)
  expect(estimate(' hello'.repeat(1000)) - empty).toBe(1000)
  expect(estimate('あ'.repeat(1000)) - empty).toBe(1000)
})

test('a text that quotes a special token is counted like any other', () => {
  const estimate = (content: string) =>
    estimateTokens(decodeOpenAIChatRequest({ model: 'm', messages: [{ role: 'user', content }] }))
  expect(estimate('What does <|endoftext|> do?')).toBeGreaterThan(estimate('What does it do?'))
})
