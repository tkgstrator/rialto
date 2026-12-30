/**
 * A gateway over in-memory rows, and a local HTTP server in place of the
 * vendors. The SDKs under test are the real ones, so what they send and how
 * they read an answer is tested as well.
 */
import { Hono } from 'hono'
import { type AccountStore, createAccountPool } from '@/core/account-pool'
import type { ClientAuthEnv, ClientToken } from '@/core/auth'
import { encryptSecret } from '@/core/crypto'
import { errorResponse, toGatewayError } from '@/core/error-response'
import type { GatewayDeps, RequestLogEntry, RouteWithTargets } from '@/gateway/router'
import { createV1BetaRoutes, createV1Routes } from '@/gateway/routes'
import type { Account, ModelRouteTarget, Vendor } from '@/generated/prisma/client'
import dayjs from '@/lib/dayjs'

const EPOCH = dayjs('2026-12-29T00:00:00Z').toDate()

export const account = (id: string, vendor: Vendor, overrides: Partial<Account> = {}): Account => ({
  id,
  name: id,
  kind: vendor.endsWith('_cli') ? 'cli_harness' : 'api_key',
  vendor,
  enabled: true,
  priority: 100,
  baseUrl: null,
  secretEnc: encryptSecret(`secret-of-${id}`),
  configDir: null,
  authStatus: 'live',
  authError: null,
  authCheckedAt: null,
  cooldownUntil: null,
  cooldownReason: null,
  consecutiveFailures: 0,
  quotaJson: null,
  quotaUpdatedAt: null,
  version: 0,
  createdAt: EPOCH,
  updatedAt: EPOCH,
  ...overrides
})

type TargetSpec = Pick<ModelRouteTarget, 'vendor' | 'upstreamModel'> & Partial<ModelRouteTarget>

export const route = (
  modelName: string,
  targets: TargetSpec[],
  overrides: Partial<RouteWithTargets> = {}
): RouteWithTargets => ({
  id: modelName,
  modelName,
  enabled: true,
  modality: 'chat',
  supportsTools: true,
  inputPer1M: null,
  outputPer1M: null,
  version: 0,
  createdAt: EPOCH,
  updatedAt: EPOCH,
  ...overrides,
  targets: targets.map((target, index) => ({
    id: `${modelName}-${index}`,
    routeId: modelName,
    accountId: null,
    priority: index,
    enabled: true,
    ...target
  }))
})

export const TOKEN: ClientToken = {
  id: 'token-1',
  name: 'test',
  restrictModels: false,
  allowedModels: [],
  rpmLimit: null,
  tpmLimit: null,
  expiresAt: null
}

interface GatewayOptions {
  accounts: Account[]
  routes: RouteWithTargets[]
  token?: Partial<ClientToken>
  deps?: Partial<GatewayDeps>
  keepAliveMs?: number
  graceMs?: number
}

export const createGateway = ({ accounts, routes, token, deps, keepAliveMs, graceMs }: GatewayOptions) => {
  const logs: RequestLogEntry[] = []
  const recorded: { tokenId: string; tokens: number }[] = []
  const rows = new Map(accounts.map((row) => [row.id, row]))
  const update = (id: string, change: Partial<Account>): void => {
    const row = rows.get(id)
    if (row !== undefined) rows.set(id, { ...row, ...change })
  }
  const accountStore: AccountStore = {
    listEnabled: async (vendor) => [...rows.values()].filter((row) => row.enabled && row.vendor === vendor),
    saveCooldown: async (id, record) => update(id, record),
    saveInvalid: async (id, record) => update(id, { ...record, authStatus: 'invalid' })
  }
  const all: Partial<GatewayDeps> = {
    store: {
      findRoute: async (name) => {
        const found = routes.find(({ modelName }) => modelName === name)
        return found === undefined ? null : found
      },
      listEnabledRoutes: async () => routes.filter(({ enabled }) => enabled),
      saveLog: async (entry) => {
        logs.push(entry)
      }
    },
    pool: createAccountPool(accountStore),
    limiter: { recordTokens: (tokenId, tokens) => recorded.push({ tokenId, tokens }) },
    ...deps
  }
  const app = new Hono<ClientAuthEnv>()
  app.onError((error, c) => errorResponse(c, toGatewayError(error)))
  app.use(async (c, next) => {
    c.set('accessToken', { ...TOKEN, ...token })
    await next()
  })
  app.route('/v1', createV1Routes({ ...all, keepAliveMs, graceMs }))
  app.route('/v1beta', createV1BetaRoutes({ ...all, keepAliveMs, graceMs }))
  const post = async (path: string, body: unknown, init: RequestInit = {}): Promise<Response> =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      ...init
    })
  return { app, post, logs, recorded, rows }
}

export interface UpstreamCall {
  path: string
  headers: Headers
  /** Parsed JSON; null for a form. */
  body: Record<string, unknown>
  form: FormData | null
}

type Handler = (call: UpstreamCall, index: number) => Response | Promise<Response>

/** Listens on a free port; `calls` holds what was asked, in order. */
export const startUpstream = (handler: Handler) => {
  const calls: UpstreamCall[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (request) => {
      const isForm = request.headers.get('content-type')?.startsWith('multipart/') === true
      const call: UpstreamCall = {
        path: new URL(request.url).pathname,
        headers: request.headers,
        body: isForm ? {} : JSON.parse(await request.text()),
        form: isForm ? await request.formData() : null
      }
      calls.push(call)
      return handler(call, calls.length - 1)
    }
  })
  return { calls, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) }
}

/** An SSE body from its events; OpenAI's and Anthropic's name them by type. */
export const sseResponse = (events: Record<string, unknown>[]): Response =>
  new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' }
  })

/** A vendor's JSON, read the way a client without types would. */
// biome-ignore lint/suspicious/noExplicitAny: the assertions are what checks the shape
export type Wire = any

/** The data of every SSE frame, with `[DONE]` left as a string. */
export const readSse = async (response: Response): Promise<{ event: string | null; data: Wire }[]> =>
  (await response.text())
    .split('\n\n')
    .filter((frame) => frame.length > 0)
    .map((frame) => {
      const name = /^event: (.*)$/m.exec(frame)
      const data = /^data: (.*)$/m.exec(frame)
      const text = data === null ? 'null' : data[1]
      return { event: name === null ? null : name[1], data: text === '[DONE]' ? text : JSON.parse(text) }
    })

// ---------------------------------------------------- OpenAI Responses

const USAGE = {
  input_tokens: 100,
  input_tokens_details: { cached_tokens: 40 },
  output_tokens: 20,
  output_tokens_details: { reasoning_tokens: 5 },
  total_tokens: 120
}

const REASONING_ITEM = {
  id: 'rs_1',
  type: 'reasoning',
  summary: [{ type: 'summary_text', text: 'Need the weather.' }],
  encrypted_content: 'ENCRYPTED'
}

const CALL_ITEM = {
  id: 'fc_1',
  type: 'function_call',
  status: 'completed',
  call_id: 'call_abc',
  name: 'get_weather',
  arguments: '{"city":"Tokyo"}'
}

const responseObject = (output: unknown[]) => ({
  id: 'resp_1',
  object: 'response',
  created_at: 1_798_502_400,
  status: 'completed',
  error: null,
  incomplete_details: null,
  model: 'gpt-6.3-astra-2026-11-01',
  output,
  usage: USAGE
})

export const openaiToolCallJson = (): Response => Response.json(responseObject([REASONING_ITEM, CALL_ITEM]))

export const openaiToolCallStream = (): Response =>
  sseResponse([
    { type: 'response.created', response: { ...responseObject([]), status: 'in_progress', usage: null } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { id: 'rs_1', type: 'reasoning', summary: [], encrypted_content: 'PARTIAL' }
    },
    {
      type: 'response.reasoning_summary_part.added',
      item_id: 'rs_1',
      output_index: 0,
      summary_index: 0,
      part: { type: 'summary_text', text: '' }
    },
    {
      type: 'response.reasoning_summary_text.delta',
      item_id: 'rs_1',
      output_index: 0,
      summary_index: 0,
      delta: 'Need the weather.'
    },
    { type: 'response.output_item.done', output_index: 0, item: REASONING_ITEM },
    {
      type: 'response.output_item.added',
      output_index: 1,
      item: { ...CALL_ITEM, status: 'in_progress', arguments: '' }
    },
    { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: '{"city":' },
    { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: '"Tokyo"}' },
    { type: 'response.output_item.done', output_index: 1, item: CALL_ITEM },
    { type: 'response.completed', response: responseObject([REASONING_ITEM, CALL_ITEM]) }
  ])

export const openaiTextJson = (text: string): Response =>
  Response.json(
    responseObject([
      {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }]
      }
    ])
  )

export const openaiTextStream = (deltas: string[]): Response => {
  const item = { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] }
  const content = [{ type: 'output_text', text: deltas.join(''), annotations: [] }]
  const done = { ...item, status: 'completed', content }
  return sseResponse([
    { type: 'response.created', response: { ...responseObject([]), status: 'in_progress', usage: null } },
    { type: 'response.output_item.added', output_index: 0, item },
    ...deltas.map((delta) => ({
      type: 'response.output_text.delta',
      item_id: 'msg_1',
      output_index: 0,
      content_index: 0,
      delta
    })),
    { type: 'response.output_item.done', output_index: 0, item: done },
    { type: 'response.completed', response: responseObject([done]) }
  ])
}
