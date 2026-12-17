/**
 * Vendor-specific real-inference probes for api_key providers: a minimal
 * completion request shaped for each API style, dispatched by
 * `probeInference`. Subscription providers do not come through here; they
 * are probed with the proxy's own transformer chain (subscription-probe.ts).
 */

import { ApiStyle } from '../../generated/prisma/client'
import { openCodeGoHeaders } from '../../llms/pipeline/opencode-go'
import { type OpenAIEndpoint, retargetOpenAIUrl } from '../../llms/utils/openai-endpoint'
import { isImageOnlyModel } from '../../shared/data/openai-images'
import { fetchWithTimeout, formatHttpError, IMAGE_PROBE_TIMEOUT_MS, type ProbeResult, reachable } from './http'

const isOpenAIImageProbeModel = (model: string): boolean =>
  isImageOnlyModel(model) || /^(?:gpt-image-|chatgpt-image-|dall-e-)/i.test(model)

const isOpenAIEmbeddingModel = (model: string): boolean => /^text-embedding-/i.test(model)

const isOpenAISpeechModel = (model: string): boolean => /^(?:tts-|gpt-4o-mini-tts)/i.test(model)

const isGeminiEmbeddingModel = (model: string): boolean => /(?:^|-)embedding(?:-|$)/i.test(model)

const isGeminiImagenModel = (model: string): boolean => /^imagen-/i.test(model)

const resolveOpenAIUrl = (baseUrl: string, endpoint: OpenAIEndpoint, suffix: string): string => {
  const retargeted = retargetOpenAIUrl(baseUrl, endpoint)
  return retargeted === null ? `${baseUrl.replace(/\/$/, '')}${suffix}` : retargeted
}

const probeAnthropic = async (baseUrl: string, apiKey: string, model: string): Promise<ProbeResult> => {
  const res = await fetchWithTimeout(baseUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model,
      max_tokens: 1,
      messages: [{ role: 'user', content: 'ping' }]
    })
  })
  if (res.ok) return { ok: true }
  const ab = (await res.text()).slice(0, 300)
  if (reachable(res.status, ab)) return { ok: true }
  return { ok: false, error: formatHttpError(res.status, ab) }
}

const probeGemini = async (baseUrl: string, apiKey: string, model: string): Promise<ProbeResult> => {
  // baseUrl ends with /v1beta/models/ — resolve relative to it.
  const url = new URL(`./${model}:generateContent`, baseUrl)
  url.searchParams.set('key', apiKey)
  const res = await fetchWithTimeout(url.href, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: 'ping' }] }],
      generationConfig: { maxOutputTokens: 1 }
    })
  })
  if (res.ok) return { ok: true }
  const gbody = (await res.text()).slice(0, 300)
  if (reachable(res.status, gbody)) return { ok: true }
  return { ok: false, error: formatHttpError(res.status, gbody) }
}

const probeGeminiEmbedding = async (baseUrl: string, apiKey: string, model: string): Promise<ProbeResult> => {
  const url = new URL(`./${model}:embedContent`, baseUrl)
  url.searchParams.set('key', apiKey)
  const res = await fetchWithTimeout(url.href, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      content: { parts: [{ text: 'ping' }] }
    })
  })
  if (res.ok) return { ok: true }
  const gbody = (await res.text()).slice(0, 300)
  if (reachable(res.status, gbody)) return { ok: true }
  return { ok: false, error: formatHttpError(res.status, gbody) }
}

const probeGeminiImagen = async (baseUrl: string, apiKey: string, model: string): Promise<ProbeResult> => {
  const url = new URL(`./${model}:predict`, baseUrl)
  url.searchParams.set('key', apiKey)
  const res = await fetchWithTimeout(
    url.href,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        instances: [{ prompt: 'a red dot' }],
        parameters: { sampleCount: 1 }
      })
    },
    IMAGE_PROBE_TIMEOUT_MS
  )
  if (res.ok) return { ok: true }
  const gbody = (await res.text()).slice(0, 300)
  if (reachable(res.status, gbody)) return { ok: true }
  return { ok: false, error: formatHttpError(res.status, gbody) }
}

// OpenAI Image API call (/images/generations). GPT Image models support
// streaming, so asking for `stream: true` lets the probe return as soon as
// the upstream accepts auth and the model (HTTP 200) and cancel the stream.
// Legacy dall-e models reject `stream` and `quality: "low"`, and some
// compatible proxies reject `stream` — fall back to a non-streaming probe
// once if the upstream rejects the `stream` field.
const probeOpenAIImage = async (baseUrl: string, apiKey: string, model: string): Promise<ProbeResult> => {
  const url = resolveOpenAIUrl(baseUrl, 'images', '/images/generations')
  const legacy = /^dall-e-/i.test(model)
  const callImage = (stream: boolean) =>
    fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify(
          legacy
            ? { model, prompt: 'a red dot', n: 1 }
            : {
                model,
                prompt: 'a red dot',
                size: '1024x1024',
                quality: 'low',
                n: 1,
                ...(stream ? { stream: true } : {})
              }
        )
      },
      IMAGE_PROBE_TIMEOUT_MS
    )

  const res = await callImage(!legacy)
  if (res.ok) {
    await res.body?.cancel().catch(() => {})
    return { ok: true }
  }
  const body = (await res.text()).slice(0, 300)
  if (reachable(res.status, body)) return { ok: true }
  if (!legacy && res.status === 400 && /stream/i.test(body)) {
    const retry = await callImage(false)
    if (retry.ok) {
      await retry.body?.cancel().catch(() => {})
      return { ok: true }
    }
    const retryBody = (await retry.text()).slice(0, 300)
    if (reachable(retry.status, retryBody)) return { ok: true }
    return { ok: false, error: formatHttpError(retry.status, retryBody) }
  }
  return { ok: false, error: formatHttpError(res.status, body) }
}

const probeOpenAIEmbedding = async (baseUrl: string, apiKey: string, model: string): Promise<ProbeResult> => {
  const url = resolveOpenAIUrl(baseUrl, 'embeddings', '/embeddings')
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({ model, input: 'ping' })
  })
  if (res.ok) return { ok: true }
  const body = (await res.text()).slice(0, 300)
  if (reachable(res.status, body)) return { ok: true }
  return { ok: false, error: formatHttpError(res.status, body) }
}

const probeOpenAISpeech = async (baseUrl: string, apiKey: string, model: string): Promise<ProbeResult> => {
  const url = resolveOpenAIUrl(baseUrl, 'speech', '/audio/speech')
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({ model, input: 'hi', voice: 'alloy' })
  })
  if (res.ok) {
    await res.body?.cancel().catch(() => {})
    return { ok: true }
  }
  const body = (await res.text()).slice(0, 300)
  if (reachable(res.status, body)) return { ok: true }
  return { ok: false, error: formatHttpError(res.status, body) }
}

// OpenAI Responses API call. The provider's Base URL may name either
// endpoint — /chat/completions or /responses — because one provider hosts
// models on both wire formats, so it is pointed at /responses here. A URL
// naming neither gets /responses appended.
const probeResponses = async (chatOrResponsesUrl: string, apiKey: string, model: string): Promise<ProbeResult> => {
  const responsesUrl = resolveOpenAIUrl(chatOrResponsesUrl, 'responses', '/responses')
  const res = await fetchWithTimeout(responsesUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...openCodeGoHeaders(responsesUrl)
    },
    // The cap is 16 because that is the Responses API's documented
    // minimum: api.openai.com answers 400 "integer_below_min_value"
    // ("Expected a value >= 16") for anything smaller. This probe used
    // to send 1, which never reached the model at all — it failed
    // parameter validation, and `budgetExhausted` counted that 400 as a
    // pass because its pattern matched the field name in the error text.
    // 16 keeps the probe cheap while actually exercising the model.
    //
    // Only the public Responses API gets this body. The Codex subscription
    // backend refuses `max_output_tokens` outright, which is why it is
    // probed through codex-oauth instead of here.
    body: JSON.stringify({
      model,
      instructions: 'ping',
      input: [{ role: 'user', content: 'ping' }],
      max_output_tokens: 16,
      store: false,
      stream: true
    })
  })
  if (res.ok) {
    // Streaming response — a 200 means auth + reachability are
    // proven; don't consume the stream, just release it.
    await res.body?.cancel().catch(() => {})
    return { ok: true }
  }
  const rbody = (await res.text()).slice(0, 300)
  if (reachable(res.status, rbody)) return { ok: true }
  return { ok: false, error: formatHttpError(res.status, rbody) }
}

// ApiStyle.openai_chat — chat completions. The Base URL may name /responses
// instead (see probeResponses), so it is pointed at /chat/completions; a URL
// naming neither is used as stored.
//
// gpt-5 / o-series reject `max_tokens` and require `max_completion_tokens`;
// older gpt-4 / OpenAI-compatible vendors only know `max_tokens`. Send
// `max_tokens` first and retry once with `max_completion_tokens` when the
// vendor explicitly rejects the former, so both generations pass.
const probeOpenAIChat = async (baseUrl: string, apiKey: string, model: string): Promise<ProbeResult> => {
  const retargeted = retargetOpenAIUrl(baseUrl, 'chat')
  const chatUrl = retargeted === null ? baseUrl : retargeted
  const sessionHeaders = openCodeGoHeaders(chatUrl)
  const callChat = (tokenField: 'max_tokens' | 'max_completion_tokens') =>
    fetchWithTimeout(chatUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        ...sessionHeaders
      },
      body: JSON.stringify({
        model,
        [tokenField]: 1,
        messages: [{ role: 'user', content: 'ping' }]
      })
    })

  const res = await callChat('max_tokens')
  if (res.ok) return { ok: true }
  const body = (await res.text()).slice(0, 300)
  if (reachable(res.status, body)) return { ok: true }
  const wantsCompletionTokens = res.status === 400 && /max_tokens/.test(body) && /max_completion_tokens/.test(body)
  if (wantsCompletionTokens) {
    const retry = await callChat('max_completion_tokens')
    if (retry.ok) return { ok: true }
    const retryBody = (await retry.text()).slice(0, 300)
    if (reachable(retry.status, retryBody)) return { ok: true }
    return { ok: false, error: formatHttpError(retry.status, retryBody) }
  }
  return { ok: false, error: formatHttpError(res.status, body) }
}

const probeGeminiDispatch = async (baseUrl: string, apiKey: string, model: string): Promise<ProbeResult> => {
  if (isGeminiEmbeddingModel(model)) return await probeGeminiEmbedding(baseUrl, apiKey, model)
  if (isGeminiImagenModel(model)) return await probeGeminiImagen(baseUrl, apiKey, model)
  return await probeGemini(baseUrl, apiKey, model)
}

const probeOpenAIDispatch = async (
  style: ApiStyle,
  baseUrl: string,
  apiKey: string,
  model: string
): Promise<ProbeResult> => {
  if (isOpenAIImageProbeModel(model)) return await probeOpenAIImage(baseUrl, apiKey, model)
  if (isOpenAIEmbeddingModel(model)) return await probeOpenAIEmbedding(baseUrl, apiKey, model)
  if (isOpenAISpeechModel(model)) return await probeOpenAISpeech(baseUrl, apiKey, model)
  if (style === ApiStyle.openai_responses) return await probeResponses(baseUrl, apiKey, model)
  return await probeOpenAIChat(baseUrl, apiKey, model)
}

export const probeInference = async (
  style: ApiStyle,
  baseUrl: string,
  apiKey: string,
  model: string
): Promise<ProbeResult> => {
  try {
    if (style === ApiStyle.anthropic) return await probeAnthropic(baseUrl, apiKey, model)
    if (style === ApiStyle.gemini) return await probeGeminiDispatch(baseUrl, apiKey, model)
    return await probeOpenAIDispatch(style, baseUrl, apiKey, model)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'fetch failed' }
  }
}
