import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { type APIRequestContext, expect, type Page, test } from 'playwright/test'
import { z } from 'zod'
import { closeDbPool, E2E_ADMIN_TOKEN, resetDatabase, signInAsAdmin, trackUnexpectedErrors } from './helpers'

// The admin API refuses loopback base URLs for the `openai` vendor, so a local
// mock is only reachable through OpenAI-compatible accounts (Chat Completions).
const PRIMARY_ACCOUNT = 'production-primary-openai-east-us-cluster-01'
const SECONDARY_ACCOUNT = 'production-secondary-openai-west-eu-cluster-02'
const MODEL = 'e2e-gpt-4o'
// A route refuses two targets with the same vendor and upstream model, even on different accounts.
const UPSTREAM_MODELS = { primary: 'gpt-4o-east-us', secondary: 'gpt-4o-west-eu' } as const
const TOKEN_NAME = 'full-stack-client'
const REPLY = 'reply from the secondary cluster'
const USAGE = { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 }

type Cluster = 'primary' | 'secondary'

interface UpstreamHit {
  cluster: Cluster
  authorization: string | undefined
  body: unknown
}

const StreamingSchema = z.object({ stream: z.literal(true) })

const sendJson = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  response.writeHead(status, { 'content-type': 'application/json', ...headers })
  response.end(JSON.stringify(body))
}

const chunkOf = (choices: unknown[], usage?: typeof USAGE) => ({
  id: 'chatcmpl-mock',
  object: 'chat.completion.chunk',
  created: 1_700_000_000,
  model: UPSTREAM_MODELS.secondary,
  choices,
  usage
})

const sendStream = (response: ServerResponse) => {
  const deltas = [{ role: 'assistant', content: REPLY.slice(0, 11) }, { content: REPLY.slice(11) }]
  const chunks = [
    ...deltas.map((delta) => chunkOf([{ index: 0, delta, finish_reason: null }])),
    chunkOf([{ index: 0, delta: {}, finish_reason: 'stop' }]),
    chunkOf([], USAGE)
  ]
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`)
  response.end('data: [DONE]\n\n')
}

const sendCompletion = (response: ServerResponse) => {
  sendJson(response, 200, {
    id: 'chatcmpl-mock',
    object: 'chat.completion',
    created: 1_700_000_000,
    model: UPSTREAM_MODELS.secondary,
    choices: [{ index: 0, message: { role: 'assistant', content: REPLY }, finish_reason: 'stop' }],
    usage: USAGE
  })
}

const readBody = async (request: IncomingMessage): Promise<string> => {
  request.setEncoding('utf8')
  const state = { text: '' }
  for await (const chunk of request) state.text += chunk
  return state.text
}

const startMockUpstream = async () => {
  const hits: UpstreamHit[] = []
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const match = /^\/(primary|secondary)\/v1\/chat\/completions$/.exec(request.url === undefined ? '' : request.url)
    if (request.method !== 'POST' || match === null) {
      sendJson(response, 404, { error: { message: `Unexpected mock path ${request.url}` } })
      return
    }
    const cluster: Cluster = match[1] === 'primary' ? 'primary' : 'secondary'
    const body: unknown = JSON.parse(await readBody(request))
    const isFirstPrimaryHit = cluster === 'primary' && !hits.some((hit) => hit.cluster === 'primary')
    hits.push({ cluster, authorization: request.headers.authorization, body })
    if (isFirstPrimaryHit) {
      // A long retry-after keeps the primary rested for the whole test, however slow the machine is.
      const error = { message: 'Rate limit reached', type: 'requests', code: 'rate_limit_exceeded' }
      sendJson(response, 429, { error }, { 'retry-after': '600' })
      return
    }
    if (StreamingSchema.safeParse(body).success) sendStream(response)
    else sendCompletion(response)
  }
  const server = createServer((request, response) => {
    handle(request, response).catch(() => response.destroy())
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('The mock upstream has no TCP port')
  return {
    hits,
    baseUrl: (cluster: Cluster) => `http://127.0.0.1:${address.port}/${cluster}/v1`,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

const addAccount = async (page: Page, name: string, baseUrl: string, priority: string) => {
  await page.getByRole('button', { name: 'Add account' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Add account' })
  await dialog.getByLabel('Name').fill(name)
  await dialog.getByLabel('Vendor').click()
  await page.getByRole('option', { name: 'OpenAI-compatible' }).click()
  await dialog.getByLabel('API key').fill(['sk', 'e2e', 'full', 'stack'].join('-'))
  await dialog.getByLabel('Base URL').fill(baseUrl)
  await dialog.getByLabel('Priority (lower is tried first)').fill(priority)
  await dialog.getByRole('button', { name: 'Add account' }).click()
  await expect(dialog).toBeHidden()
}

const addPricedRoute = async (page: Page) => {
  await page.getByRole('tab', { name: 'Models' }).click()
  await page.getByRole('button', { name: 'Add model route' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Add model' })
  await dialog.getByLabel('Model name clients send').fill(MODEL)
  await dialog.getByLabel('Input price, USD per 1M tokens').fill('2.5')
  await dialog.getByLabel('Output price, USD per 1M tokens').fill('10')
  await dialog.getByRole('button', { name: 'Add target' }).click()
  const targets = [
    { account: PRIMARY_ACCOUNT, upstreamModel: UPSTREAM_MODELS.primary },
    { account: SECONDARY_ACCOUNT, upstreamModel: UPSTREAM_MODELS.secondary }
  ]
  for (const [index, { account, upstreamModel }] of targets.entries()) {
    const target = dialog.locator('fieldset').nth(index)
    await target.getByLabel('Vendor').click()
    await page.getByRole('option', { name: 'OpenAI-compatible' }).click()
    await target.getByLabel('Account').click()
    await page.getByRole('option', { name: account }).click()
    await target.getByLabel('Upstream model').fill(upstreamModel)
  }
  await dialog.getByRole('button', { name: 'Add model' }).click()
  await expect(dialog).toBeHidden()
}

const issueToken = async (page: Page): Promise<string> => {
  await page.getByRole('link', { name: 'Tokens' }).click()
  await page.getByRole('button', { name: 'Create token' }).first().click()
  const form = page.getByRole('dialog', { name: 'Create token' })
  await form.getByLabel('Name').fill(TOKEN_NAME)
  await form.getByRole('button', { name: 'Create token' }).click()
  const reveal = page.getByRole('dialog', { name: `Token for ${TOKEN_NAME}` })
  const secret = await reveal.getByLabel('Access token').inputValue()
  expect(secret).toMatch(/^rialto_[A-Za-z0-9_-]{16,128}$/)
  await reveal.getByRole('button', { name: 'Done' }).click()
  await expect(reveal).toBeHidden()
  return secret
}

const ChunkSchema = z.object({
  choices: z.array(z.object({ delta: z.object({ content: z.string().min(0).default('') }) })),
  usage: z.object({ prompt_tokens: z.number(), completion_tokens: z.number() }).optional()
})

const exerciseSurfaces = async (request: APIRequestContext, secret: string) => {
  const bearer = { authorization: `Bearer ${secret}` }
  const messages = [{ role: 'user', content: 'Say hello' }]

  const blocking = await request.post('/v1/chat/completions', {
    headers: bearer,
    data: { model: MODEL, messages, stop: ['END'] }
  })
  expect(blocking.status()).toBe(200)
  expect(await blocking.json()).toMatchObject({
    object: 'chat.completion',
    choices: [{ message: { role: 'assistant', content: REPLY }, finish_reason: 'stop' }],
    usage: USAGE
  })

  const streamed = await request.post('/v1/chat/completions', {
    headers: bearer,
    data: { model: MODEL, messages, stream: true, stream_options: { include_usage: true } }
  })
  expect(streamed.status()).toBe(200)
  expect(streamed.headers()['content-type']).toContain('text/event-stream')
  const data = (await streamed.text())
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => line.slice('data: '.length))
  expect(data.at(-1)).toBe('[DONE]')
  const chunks = data.slice(0, -1).map((line) => ChunkSchema.safeParse(JSON.parse(line)))
  const parsed = chunks.flatMap((chunk) => (chunk.success ? [chunk.data] : []))
  expect(parsed).toHaveLength(chunks.length)
  expect(parsed.flatMap((chunk) => chunk.choices.map((choice) => choice.delta.content)).join('')).toBe(REPLY)
  expect(parsed.at(-1)?.usage).toEqual({ prompt_tokens: 1000, completion_tokens: 500 })

  const anthropic = await request.post('/v1/messages', {
    headers: { 'x-api-key': secret, 'anthropic-version': '2023-06-01' },
    data: { model: MODEL, max_tokens: 64, messages }
  })
  expect(anthropic.status()).toBe(200)
  expect(await anthropic.json()).toMatchObject({
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text: REPLY }],
    usage: { input_tokens: 1000, output_tokens: 500 }
  })

  const responses = await request.post('/v1/responses', { headers: bearer, data: { model: MODEL, input: 'Say hello' } })
  expect(responses.status()).toBe(200)
  expect(await responses.json()).toMatchObject({
    object: 'response',
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: REPLY }] }],
    usage: { input_tokens: 1000, output_tokens: 500 }
  })

  const gemini = await request.post(`/v1beta/models/${MODEL}:generateContent`, {
    headers: { 'x-goog-api-key': secret },
    data: { contents: [{ role: 'user', parts: [{ text: 'Say hello' }] }] }
  })
  expect(gemini.status()).toBe(200)
  expect(await gemini.json()).toMatchObject({
    candidates: [{ content: { role: 'model', parts: [{ text: REPLY }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 500 }
  })
}

const LogsSchema = z.object({
  logs: z.array(z.object({ surface: z.string().nonempty(), status: z.number(), failoverCount: z.number() }))
})

// Log rows are written after the answer has gone out, so wait for all of them before reading the dashboard.
const waitForLogs = async (request: APIRequestContext) => {
  await expect
    .poll(async () => {
      const response = await request.get('/api/usage/logs', {
        headers: { authorization: `Bearer ${E2E_ADMIN_TOKEN}` }
      })
      const parsed = LogsSchema.safeParse(await response.json())
      if (!parsed.success) return null
      const { logs } = parsed.data
      return {
        rows: logs.length,
        surfaces: new Set(logs.map((log) => log.surface)).size,
        ok: logs.filter((log) => log.status === 200).length,
        failovers: logs.reduce((sum, log) => sum + log.failoverCount, 0)
      }
    })
    .toEqual({ rows: 5, surfaces: 4, ok: 5, failovers: 1 })
}

const expectKpi = async (page: Page, label: string, value: string) => {
  const tile = page.locator('dl > div').filter({ has: page.getByText(label, { exact: true }) })
  await expect(tile.locator('dd')).toHaveText(value)
}

const expectFullAccountName = async (page: Page, name: string) => {
  const section = page.getByRole('heading', { level: 2, name: 'Accounts' }).locator('..')
  const card = section.getByRole('listitem').filter({ has: page.getByTitle(name, { exact: true }) })
  const label = card.getByTitle(name, { exact: true })
  await expect(label).toHaveText(name)
  await expect(label).toBeVisible()
  await expect(label).toHaveCSS('overflow-wrap', 'break-word')
  await expect(label).toHaveCSS('white-space', 'normal')
  const hidden = await label.evaluate((element) => element.scrollWidth - element.clientWidth)
  expect(hidden, `${name} is clipped`).toBeLessThanOrEqual(0)
  const lines = await label.evaluate(
    (element) => element.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(element).lineHeight)
  )
  expect(lines, `${name} does not wrap`).toBeGreaterThan(1.5)
  const cardBox = await card.boundingBox()
  const labelBox = await label.boundingBox()
  if (cardBox === null || labelBox === null) throw new Error(`The card of ${name} is not laid out`)
  expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(cardBox.x + cardBox.width)
}

const expectNoPageOverflow = async (page: Page) => {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(overflow, 'The page scrolls sideways').toBeLessThanOrEqual(0)
}

test.describe('gateway full stack', () => {
  test.beforeEach(async () => {
    await resetDatabase()
  })

  test.afterAll(async () => {
    await closeDbPool()
  })

  test('serves four surfaces with failover and reports them on the Usage page', async ({ page, request }) => {
    const upstream = await startMockUpstream()
    try {
      const tracker = trackUnexpectedErrors(page, { allowInitialAuthProbe: true })
      await page.setViewportSize({ width: 1280, height: 800 })
      await signInAsAdmin(page)

      await page.getByRole('link', { name: 'Accounts' }).click()
      await addAccount(page, PRIMARY_ACCOUNT, upstream.baseUrl('primary'), '10')
      await addAccount(page, SECONDARY_ACCOUNT, upstream.baseUrl('secondary'), '20')
      await addPricedRoute(page)
      const secret = await issueToken(page)

      await exerciseSurfaces(request, secret)

      // One refused attempt on the primary, then everything goes to the secondary.
      expect(upstream.hits.map((hit) => hit.cluster)).toEqual(['primary', ...Array(5).fill('secondary')])
      expect(upstream.hits[0].body).toMatchObject({ model: UPSTREAM_MODELS.primary, stop: ['END'] })
      expect(upstream.hits[1].body).toMatchObject({ model: UPSTREAM_MODELS.secondary, stop: ['END'] })
      expect(upstream.hits[2].body).toMatchObject({ stream: true, stream_options: { include_usage: true } })
      expect(upstream.hits.every((hit) => hit.authorization === 'Bearer sk-e2e-full-stack')).toBe(true)
      await waitForLogs(request)

      await page.getByRole('link', { name: 'Usage' }).click()
      await expectKpi(page, 'Requests', '5')
      await expectKpi(page, 'Errors', '0')
      await expectKpi(page, 'Failovers', '1')
      await expectKpi(page, 'Input tokens', '5K')
      await expectKpi(page, 'Output tokens', '2.5K')
      await expectKpi(page, 'Estimated cost', '$0.0375')

      const table = page.locator('section[aria-label="Recent requests"]').filter({ visible: true })
      const rows = table.locator('tbody tr')
      await expect(rows).toHaveCount(5)
      for (const text of [MODEL, UPSTREAM_MODELS.secondary, TOKEN_NAME, SECONDARY_ACCOUNT, '$0.0075']) {
        await expect(rows.filter({ hasText: text })).toHaveCount(5)
      }
      await expect(table.getByText('1 failover')).toHaveCount(1)
      await expect(page.getByText('Cooling down')).toBeVisible()

      for (const viewport of [
        { width: 1280, height: 800 },
        { width: 390, height: 844 }
      ]) {
        await page.setViewportSize(viewport)
        await expectFullAccountName(page, PRIMARY_ACCOUNT)
        await expectFullAccountName(page, SECONDARY_ACCOUNT)
        await expectNoPageOverflow(page)
      }
      tracker.assertClean()
    } finally {
      await upstream.close()
    }
  })
})
