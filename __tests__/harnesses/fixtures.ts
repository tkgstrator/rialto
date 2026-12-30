/** Output captured from the real CLIs, shortened to the fields that matter. */
import { sk } from '../synthetic-secrets'

const apiEvent = (event: Record<string, unknown>) => ({ type: 'stream_event', event, parent_tool_use_id: null })

const CLAUDE_USAGE = {
  input_tokens: 2,
  cache_creation_input_tokens: 533,
  cache_read_input_tokens: 40,
  output_tokens: 30,
  output_tokens_details: { thinking_tokens: 25 }
}

export const CLAUDE_SUCCESS = [
  { type: 'system', subtype: 'init', tools: [], model: 'claude-sonnet-5-6' },
  { type: 'system', subtype: 'status', status: 'requesting' },
  apiEvent({ type: 'message_start', message: { id: 'msg_1', model: 'claude-sonnet-5-6', usage: {} } }),
  apiEvent({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
  apiEvent({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '' } }),
  apiEvent({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '17*20 ' } }),
  apiEvent({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '+ 51' } }),
  apiEvent({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'CAQS' } }),
  apiEvent({ type: 'content_block_stop', index: 0 }),
  apiEvent({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
  apiEvent({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'It is ' } }),
  apiEvent({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '391' } }),
  { type: 'assistant', message: { content: [{ type: 'text', text: 'It is 391' }] } },
  apiEvent({ type: 'content_block_stop', index: 1 }),
  apiEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: CLAUDE_USAGE }),
  apiEvent({ type: 'message_stop' }),
  {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'It is 391',
    stop_reason: 'end_turn',
    usage: CLAUDE_USAGE
  }
]

export const claudeFailure = (result: string, status: number | null) => ({
  type: 'result',
  subtype: 'success',
  is_error: true,
  api_error_status: status,
  result,
  stop_reason: 'stop_sequence',
  usage: { input_tokens: 0, output_tokens: 0 }
})

export const claudeRetry = (status: number, error: string) => ({
  type: 'system',
  subtype: 'api_retry',
  attempt: 1,
  max_retries: 10,
  error_status: status,
  error
})

export const CODEX_SUCCESS = [
  { type: 'thread.started', thread_id: 'thread-1' },
  {
    type: 'item.completed',
    item: { id: 'item_0', type: 'error', message: 'Code Mode is unavailable', severity: 'warning' }
  },
  { type: 'turn.started' },
  { type: 'item.completed', item: { id: 'item_1', type: 'reasoning', text: '17*20 + 51' } },
  { type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: 'Let me see.', phase: 'commentary' } },
  { type: 'item.completed', item: { id: 'item_3', type: 'agent_message', text: '391', phase: 'final_answer' } },
  {
    type: 'turn.completed',
    usage: {
      input_tokens: 10_396,
      cached_input_tokens: 8_000,
      cache_write_input_tokens: 0,
      output_tokens: 45,
      reasoning_output_tokens: 40
    }
  }
]

export const CODEX_RECONNECTING_401 = {
  type: 'error',
  message: `Reconnecting... 2/5 (unexpected status 401 Unauthorized: Incorrect API key provided: ${sk('abcdef')}. url: wss://api.openai.com/v1/responses)`
}

const AGY_ID = '4b7c34b8-299a-4080-89ab-4c73440f4e1e'

const agyStep = (step: Record<string, unknown>) => ({
  event: 'step_update',
  step_update: { conversation_id: AGY_ID, ...step }
})

export const AGY_SESSION_ID = AGY_ID

export const AGY_SUCCESS = [
  { event: 'init', conversation_id: AGY_ID, init: { model: 'gemini-4-neon', tools: ['run_command'] } },
  agyStep({ step_index: 0, state: 'DONE', step_type: 'user_input' }),
  agyStep({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'It is ' }),
  agyStep({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '391' }),
  agyStep({ step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '\n' }),
  {
    event: 'result',
    result: {
      conversation_id: AGY_ID,
      status: 'SUCCESS',
      response: 'It is 391\n',
      usage: { input_tokens: 2_437, output_tokens: 29, thinking_tokens: 19, cache_read_tokens: 16_909 }
    }
  }
]

export const agyFailure = (error: string) => ({
  event: 'result',
  result: {
    conversation_id: '',
    status: 'ERROR',
    response: '',
    error,
    usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0 }
  }
})

export const AGY_USAGE = {
  conversation_id: '',
  status: 'SUCCESS',
  response: 'Gemini Models\tWeekly Limit Remaining\t62%\n',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              window: 'weekly',
              remaining_fraction: 0.6167516112327576,
              reset_time: '2027-01-03T15:54:36Z'
            },
            { id: 'gemini-5h', window: '5h', remaining_fraction: 0, reset_time: '2026-12-29T15:06:12Z' }
          ]
        },
        { name: 'Claude and GPT models', buckets: [{ id: '3p-5h', window: '5h', remaining_fraction: 1 }] }
      ]
    }
  }
}

export const CODEX_LOGIN_OUTPUT = [
  'Welcome to Codex [v\u001b[90m0.180.0\u001b[0m]',
  '1. Open this link in your browser and sign in to your account',
  '   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m',
  '2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m',
  '   \u001b[94mABCD-EF234\u001b[0m'
]
