import { randomUUID } from 'node:crypto'
import { GatewayError } from '../errors'
import {
  positiveInt,
  sanitizeCapabilities,
  sanitizeInputModalities,
  sanitizeOutputModalities,
  sanitizeReasoning
} from '../modelMeta'
import { cherryCloudChatFetch } from './cherryCloud'
import type { FetchModelsResult, Protocol, ProviderConfig, TestResult } from '../../shared/types'

export { GatewayError }

export interface Usage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  /** Prompt tokens served from the provider's prompt cache (subset of promptTokens). */
  cachedTokens: number
  /** Prompt tokens written to the provider's prompt cache (subset of promptTokens). */
  cacheWriteTokens: number
  /** Reasoning / thinking tokens (subset of completionTokens). */
  reasoningTokens: number
}

export interface Tracker {
  usage: Usage
  preview: string
  error?: string
  /** Epoch ms when the upstream request started (used for first-token latency). */
  startedAt?: number
  /** Streaming only: time from request start to the first output delta (ms). */
  ttftMs?: number
  /** Streaming only: thinking phase duration before the first answer delta (ms). */
  thinkMs?: number
}

export interface AdapterResult {
  ok: boolean
  status: number
  json?: any
  stream?: ReadableStream<Uint8Array>
  error?: string
  /** GatewayError code or `network_error` / `timeout` when known (used by model group failover). */
  code?: string
  failureKind?: 'network' | 'timeout' | 'protocol'
  tracker?: Tracker
}

export interface AdapterOptions {
  signal?: AbortSignal
}

function emptyUsage(): Usage {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }
}

export function makeTracker(startedAt = Date.now()): Tracker {
  return { usage: emptyUsage(), preview: '', startedAt }
}

/** Record the first output delta time (TTFT) once per streaming request. */
function noteFirstOutput(tracker: Tracker): void {
  if (tracker.ttftMs === undefined && typeof tracker.startedAt === 'number') {
    tracker.ttftMs = Math.max(0, Date.now() - tracker.startedAt)
  }
}

/** Close the thinking phase once the first answer delta arrives. */
function noteAnswerDelta(tracker: Tracker, thinkingStartedAt: number | null): void {
  noteFirstOutput(tracker)
  if (thinkingStartedAt !== null && tracker.thinkMs === undefined) {
    tracker.thinkMs = Math.max(0, Date.now() - thinkingStartedAt)
  }
}

function setTrackerUsage(tracker: Tracker, usage: Usage): void {
  tracker.usage = usage
}

/** Cached prompt tokens reported by OpenAI, DeepSeek, Gemini-compatible and Anthropic usage shapes. */
function readCachedTokens(usage: any, promptTokens: number): number {
  const raw =
    usage?.prompt_tokens_details?.cached_tokens ??
    usage?.input_tokens_details?.cached_tokens ??
    usage?.prompt_cache_hit_tokens ??
    usage?.cached_tokens ??
    usage?.cache_read_input_tokens ??
    usage?.cachedContentTokenCount ??
    0
  return Math.min(promptTokens, Math.max(0, Math.floor(Number(raw) || 0)))
}

/** Prompt cache write tokens (Anthropic cache_creation_input_tokens and compatible shapes). */
function readCacheWriteTokens(usage: any, promptTokens: number): number {
  const raw = usage?.cache_creation_input_tokens ?? usage?.prompt_tokens_details?.cache_creation_tokens ?? usage?.cache_creation_tokens ?? 0
  return Math.min(promptTokens, Math.max(0, Math.floor(Number(raw) || 0)))
}

/** Reasoning / thinking tokens (OpenAI completion_tokens_details, Gemini thoughtsTokenCount). */
function readReasoningTokens(usage: any, completionTokens: number): number {
  const raw = usage?.completion_tokens_details?.reasoning_tokens ?? usage?.output_tokens_details?.reasoning_tokens ?? usage?.thoughtsTokenCount ?? 0
  const value = Math.max(0, Math.floor(Number(raw) || 0))
  return completionTokens > 0 ? Math.min(completionTokens, value) : value
}

function readOpenAIUsage(usage: any): Usage {
  const promptTokens = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? 0) || 0
  const completionTokens = Number(usage?.completion_tokens ?? usage?.output_tokens ?? 0) || 0
  const totalTokens = Number(usage?.total_tokens ?? promptTokens + completionTokens) || promptTokens + completionTokens
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    cachedTokens: readCachedTokens(usage, promptTokens),
    cacheWriteTokens: readCacheWriteTokens(usage, promptTokens),
    reasoningTokens: readReasoningTokens(usage, completionTokens)
  }
}

function trimBase(url: string): string {
  return String(url || '').trim().replace(/\/+$/, '')
}

export function openaiEndpoint(baseUrl: string, suffix: '/chat/completions' | '/models'): string {
  let base = trimBase(baseUrl)
  if (base.endsWith('/chat/completions')) base = base.slice(0, -'/chat/completions'.length)
  return base + suffix
}

export function anthropicEndpoint(baseUrl: string, kind: 'messages' | 'models'): string {
  let base = trimBase(baseUrl)
  if (kind === 'messages') {
    if (base.endsWith('/v1/messages')) return base
    if (base.endsWith('/v1')) return `${base}/messages`
    return `${base}/v1/messages`
  }
  if (base.endsWith('/v1/messages')) base = base.slice(0, -'/messages'.length)
  else if (!base.endsWith('/v1')) base = `${base}/v1`
  return `${base}/models`
}

function geminiRoot(baseUrl: string): string {
  let base = trimBase(baseUrl)
  if (base.endsWith('/v1beta')) base = base.slice(0, -'/v1beta'.length)
  return base
}

export function geminiEndpoint(baseUrl: string, modelId: string, action: 'generateContent' | 'streamGenerateContent'): string {
  const model = modelId.startsWith('models/') ? modelId : `models/${modelId}`
  const query = action === 'streamGenerateContent' ? '?alt=sse' : ''
  return `${geminiRoot(baseUrl)}/v1beta/${model}:${action}${query}`
}

function errorMessageFromBody(text: string): string {
  try {
    const parsed = JSON.parse(text)
    const candidates = [
      parsed?.error?.message,
      parsed?.error?.error?.message,
      typeof parsed?.error === 'string' ? parsed.error : '',
      parsed?.message,
      parsed?.detail,
      parsed?.msg
    ]
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim().slice(0, 600)
    }
  } catch {
    // not JSON
  }
  return text
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400)
}

async function responseError(res: Response): Promise<string> {
  let text = ''
  try {
    text = (await res.text()).slice(0, 8000)
  } catch {
    // ignore
  }
  const msg = errorMessageFromBody(text)
  if (res.status === 401 || res.status === 403) {
    return `鉴权失败 (${res.status})：${msg || 'API 密钥无效或没有权限'}`
  }
  if (res.status === 404) return `接口不存在 (404)：${msg || '请检查 API 地址与模型 ID'}`
  if (res.status === 429) return `请求过于频繁或额度不足 (429)：${msg || 'rate limit reached'}`
  return `上游返回 ${res.status}${msg ? `：${msg}` : ''}`
}

function describeFetchError(error: any): string {
  const cause = error?.cause
  const code = cause?.code || error?.code || ''
  const detail = cause?.message || error?.message || String(error)
  if (code === 'ENOTFOUND') return '无法解析域名，请检查 API 地址或网络连接'
  if (code === 'ECONNREFUSED') return '连接被拒绝，请确认服务已启动且地址与端口正确'
  if (code === 'ETIMEDOUT' || error?.name === 'TimeoutError') return '请求超时，请检查网络或稍后重试'
  if (error?.name === 'AbortError') return '请求已取消'
  return `请求失败：${detail}`
}

function requireKey(provider: ProviderConfig): void {
  if (!provider.apiKey && !provider.local) {
    throw new GatewayError(`提供商「${provider.name}」尚未配置 API 密钥`, 500, 'provider_not_configured')
  }
}

// ---------------------------------------------------------------------------
// Content helpers
// ---------------------------------------------------------------------------

function contentToText(content: any): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object') {
          if (typeof part.text === 'string') return part.text
          if (typeof part.content === 'string') return part.content
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  if (content == null) return ''
  return typeof content === 'object' ? JSON.stringify(content) : String(content)
}

function parseDataUrl(url: string): { mimeType: string; data: string } | null {
  const match = /^data:([^;,]+)?(?:;base64)?,(.*)$/s.exec(url || '')
  if (!match) return null
  const isBase64 = /;base64,/i.test(url)
  return { mimeType: match[1] || 'image/png', data: isBase64 ? match[2] : Buffer.from(decodeURIComponent(match[2])).toString('base64') }
}

function parseToolArguments(args: any): any {
  if (args && typeof args === 'object') return args
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args || '{}')
      return parsed && typeof parsed === 'object' ? parsed : { value: parsed }
    } catch {
      return { raw: args }
    }
  }
  return {}
}

function truncatePreview(text: string, max = 500): string {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim()
  return normalized.length > max ? `${normalized.slice(0, max)}…` : normalized
}

// ---------------------------------------------------------------------------
// OpenAI-compatible adapter
// ---------------------------------------------------------------------------

function openaiHeaders(provider: ProviderConfig): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`
  return headers
}

function tapOpenAISSE(upstream: ReadableStream<Uint8Array>, tracker: Tracker): ReadableStream<Uint8Array> {
  const reader = upstream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let thinkingStartedAt: number | null = null

  const inspectLine = (line: string) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) return
    const data = trimmed.slice(5).trim()
    if (!data || data === '[DONE]') return
    try {
      const parsed = JSON.parse(data)
      if (parsed?.error) {
        tracker.error = parsed.error?.message || '上游流式响应返回错误'
      }
      if (parsed?.usage) setTrackerUsage(tracker, readOpenAIUsage(parsed.usage))
      const delta = parsed?.choices?.[0]?.delta
      if (delta) {
        const reasoningText =
          (typeof delta.reasoning_content === 'string' && delta.reasoning_content) || (typeof delta.reasoning === 'string' && delta.reasoning) || ''
        const answerText = typeof delta.content === 'string' ? delta.content : ''
        const hasToolCall = Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0
        if (reasoningText && !answerText && !hasToolCall) {
          if (thinkingStartedAt === null) thinkingStartedAt = Date.now()
          noteFirstOutput(tracker)
        }
        if (answerText || hasToolCall) {
          noteAnswerDelta(tracker, thinkingStartedAt)
        }
        if (answerText) tracker.preview += answerText
      }
    } catch {
      // partial or non-JSON line
    }
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          buffer += decoder.decode()
          if (buffer) inspectLine(buffer)
          controller.close()
          return
        }
        buffer += decoder.decode(value, { stream: true })
        let index
        while ((index = buffer.indexOf('\n')) !== -1) {
          inspectLine(buffer.slice(0, index))
          buffer = buffer.slice(index + 1)
        }
        controller.enqueue(value)
      } catch (error) {
        controller.error(error)
      }
    },
    cancel(reason) {
      return reader.cancel(reason).catch(() => undefined)
    }
  })
}

async function callOpenAI(provider: ProviderConfig, modelId: string, body: any, signal?: AbortSignal): Promise<AdapterResult> {
  const stream = Boolean(body.stream)
  const startedAt = Date.now()
  const payload: any = { ...body, model: modelId }
  if (stream) {
    payload.stream_options = { ...(body.stream_options || {}), include_usage: true }
  }
  const res = await fetch(openaiEndpoint(provider.baseUrl, '/chat/completions'), {
    method: 'POST',
    headers: openaiHeaders(provider),
    body: JSON.stringify(payload),
    signal
  })
  if (!res.ok) return { ok: false, status: res.status, error: await responseError(res) }
  if (!stream) {
    const json = await res.json()
    const tracker = makeTracker(startedAt)
    const text = json?.choices?.[0]?.message?.content
    if (typeof text === 'string') tracker.preview = truncatePreview(text)
    setTrackerUsage(tracker, readOpenAIUsage(json?.usage))
    return { ok: true, status: 200, json, tracker }
  }
  if (!res.body) return { ok: false, status: 502, error: '上游未返回流式响应体' }
  const tracker = makeTracker(startedAt)
  return { ok: true, status: 200, stream: tapOpenAISSE(res.body, tracker), tracker }
}

async function callCherryCloud(provider: ProviderConfig, modelId: string, body: any, signal?: AbortSignal): Promise<AdapterResult> {
  const stream = Boolean(body.stream)
  const startedAt = Date.now()
  const payload: any = { ...body, model: modelId }
  if (stream) payload.stream_options = { ...(body.stream_options || {}), include_usage: true }
  const res = await cherryCloudChatFetch('/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: stream ? 'text/event-stream' : 'application/json' },
    body: JSON.stringify(payload),
    signal
  })
  if (!res.ok) {
    const code = res.headers.get('cherry-error-code') || ''
    const error = await responseError(res)
    return { ok: false, status: res.status, error: code && !error.includes(code) ? `${error} · ${code}` : error }
  }
  if (!stream) {
    const json = await res.json()
    const tracker = makeTracker(startedAt)
    const text = json?.choices?.[0]?.message?.content
    if (typeof text === 'string') tracker.preview = truncatePreview(text)
    setTrackerUsage(tracker, readOpenAIUsage(json?.usage))
    return { ok: true, status: 200, json, tracker }
  }
  if (!res.body) return { ok: false, status: 502, error: 'Cherry Cloud 未返回流式响应体' }
  const tracker = makeTracker(startedAt)
  return { ok: true, status: 200, stream: tapOpenAISSE(res.body, tracker), tracker }
}

// ---------------------------------------------------------------------------
// Anthropic adapter
// ---------------------------------------------------------------------------

function anthropicHeaders(provider: ProviderConfig): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'x-api-key': provider.apiKey,
    'anthropic-version': '2023-06-01'
  }
}

function mapAnthropicStop(reason: string | undefined | null, hasToolCalls = false): string {
  switch (reason) {
    case 'max_tokens':
      return 'length'
    case 'tool_use':
      return 'tool_calls'
    case 'refusal':
      return 'content_filter'
    case 'end_turn':
    case 'stop_sequence':
    case 'pause_turn':
      return hasToolCalls ? 'tool_calls' : 'stop'
    default:
      return hasToolCalls ? 'tool_calls' : 'stop'
  }
}

function mapAnthropicUsage(usage: any): Usage {
  if (!usage) return emptyUsage()
  // Anthropic reports non-cached input in input_tokens and cached reads / writes separately.
  const cachedTokens = Math.max(0, Number(usage.cache_read_input_tokens) || 0)
  const cacheWriteTokens = Math.max(0, Number(usage.cache_creation_input_tokens) || 0)
  const promptTokens = (Number(usage.input_tokens) || 0) + cachedTokens + cacheWriteTokens
  const completionTokens = Number(usage.output_tokens) || 0
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    cachedTokens: Math.min(promptTokens, cachedTokens),
    cacheWriteTokens: Math.min(promptTokens, cacheWriteTokens),
    reasoningTokens: 0
  }
}

function toAnthropicBlocks(content: any, role: 'user' | 'assistant'): any[] {
  const blocks: any[] = []
  if (typeof content === 'string') {
    if (content) blocks.push({ type: 'text', text: content })
    return blocks
  }
  if (!Array.isArray(content)) {
    if (content && typeof content === 'object' && typeof content.text === 'string') blocks.push({ type: 'text', text: content.text })
    return blocks
  }
  for (const part of content) {
    if (typeof part === 'string') {
      if (part) blocks.push({ type: 'text', text: part })
      continue
    }
    if (!part || typeof part !== 'object') continue
    if (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text') {
      if (part.text) blocks.push({ type: 'text', text: String(part.text) })
    } else if (part.type === 'image_url' && role === 'user') {
      const url: string = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url || ''
      const dataUrl = parseDataUrl(url)
      if (dataUrl) blocks.push({ type: 'image', source: { type: 'base64', media_type: dataUrl.mimeType, data: dataUrl.data } })
      else if (url) blocks.push({ type: 'image', source: { type: 'url', url } })
    } else if (part.type === 'image' && part.source) {
      blocks.push(part)
    } else if (typeof part.text === 'string' && part.text) {
      blocks.push({ type: 'text', text: part.text })
    }
  }
  return blocks
}

function toAnthropicRequest(body: any, modelId: string): any {
  const systemParts: string[] = []
  const messages: Array<{ role: 'user' | 'assistant'; content: any[] }> = []
  const pushMessage = (role: 'user' | 'assistant', blocks: any[]) => {
    if (!blocks.length) return
    const last = messages[messages.length - 1]
    if (last && last.role === role) last.content.push(...blocks)
    else messages.push({ role, content: [...blocks] })
  }

  for (const msg of body.messages || []) {
    const role = msg?.role
    if (role === 'system' || role === 'developer') {
      const text = contentToText(msg.content)
      if (text) systemParts.push(text)
      continue
    }
    if (role === 'assistant') {
      const blocks = toAnthropicBlocks(msg.content, 'assistant')
      for (const call of msg.tool_calls || []) {
        const fn = call?.function || {}
        let input = parseToolArguments(fn.arguments)
        if (!input || typeof input !== 'object' || Array.isArray(input)) input = { value: input }
        blocks.push({ type: 'tool_use', id: call.id || `toolu_${randomUUID().slice(0, 12)}`, name: fn.name || 'tool', input })
      }
      pushMessage('assistant', blocks)
      continue
    }
    if (role === 'tool' || role === 'function') {
      pushMessage('user', [
        {
          type: 'tool_result',
          tool_use_id: msg.tool_call_id || msg.name || 'unknown_tool',
          content: contentToText(msg.content) || '(empty)'
        }
      ])
      continue
    }
    pushMessage('user', toAnthropicBlocks(msg.content, 'user'))
  }

  if (messages.length === 0) {
    messages.push({ role: 'user', content: [{ type: 'text', text: '' }] })
  }

  const payload: any = {
    model: modelId,
    max_tokens: Number(body.max_tokens ?? body.max_completion_tokens) > 0 ? Number(body.max_tokens ?? body.max_completion_tokens) : 4096,
    messages,
    stream: Boolean(body.stream)
  }
  if (systemParts.length) payload.system = systemParts.join('\n\n')
  if (typeof body.temperature === 'number') payload.temperature = Math.max(0, Math.min(1, body.temperature))
  if (typeof body.top_p === 'number') payload.top_p = body.top_p
  const stop = Array.isArray(body.stop) ? body.stop : body.stop ? [body.stop] : []
  if (stop.length) payload.stop_sequences = stop.slice(0, 4)
  if (Array.isArray(body.tools) && body.tools.length) {
    payload.tools = body.tools
      .filter((tool: any) => tool?.type === 'function' && tool.function?.name)
      .map((tool: any) => ({
        name: tool.function.name,
        description: tool.function.description || undefined,
        input_schema: tool.function.parameters || { type: 'object', properties: {} }
      }))
    if (payload.tools.length === 0) delete payload.tools
  }
  if (payload.tools?.length && body.tool_choice) {
    if (body.tool_choice === 'auto') payload.tool_choice = { type: 'auto' }
    else if (body.tool_choice === 'required') payload.tool_choice = { type: 'any' }
    else if (body.tool_choice === 'none') delete payload.tools
    else if (body.tool_choice?.type === 'function' && body.tool_choice.function?.name) {
      payload.tool_choice = { type: 'tool', name: body.tool_choice.function.name }
    }
  }
  return payload
}

function fromAnthropicMessage(json: any, requestedModel: string): any {
  const content = Array.isArray(json?.content) ? json.content : []
  const textParts: string[] = []
  const thinkingParts: string[] = []
  const toolCalls: any[] = []
  for (const block of content) {
    if (block?.type === 'text' && block.text) textParts.push(block.text)
    else if (block?.type === 'thinking' && block.thinking) thinkingParts.push(block.thinking)
    else if (block?.type === 'tool_use') {
      toolCalls.push({
        id: block.id || `call_${randomUUID().slice(0, 12)}`,
        type: 'function',
        function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) }
      })
    }
  }
  const message: any = {
    role: 'assistant',
    content: textParts.length ? textParts.join('') : toolCalls.length ? null : ''
  }
  if (thinkingParts.length) message.reasoning_content = thinkingParts.join('\n')
  if (toolCalls.length) message.tool_calls = toolCalls
  const usage = mapAnthropicUsage(json?.usage)
  return {
    id: json?.id || `chatcmpl-${randomUUID().slice(0, 16)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: requestedModel,
    choices: [{ index: 0, message, finish_reason: mapAnthropicStop(json?.stop_reason, toolCalls.length > 0) }],
    usage: {
      prompt_tokens: usage.promptTokens,
      completion_tokens: usage.completionTokens,
      total_tokens: usage.totalTokens,
      prompt_tokens_details: { cached_tokens: usage.cachedTokens, cache_creation_tokens: usage.cacheWriteTokens },
      completion_tokens_details: { reasoning_tokens: usage.reasoningTokens }
    }
  }
}

function anthropicStreamToOpenAI(upstream: ReadableStream<Uint8Array>, requestedModel: string, tracker: Tracker): ReadableStream<Uint8Array> {
  const reader = upstream.getReader()
  const decoder = new TextDecoder()
  const enc = new TextEncoder()
  const created = Math.floor(Date.now() / 1000)
  let id = `chatcmpl-${randomUUID().slice(0, 16)}`
  let buffer = ''
  let started = false
  let finalized = false
  let finishReason = 'stop'
  let hasToolCalls = false
  let promptTokens = 0
  let completionTokens = 0
  let cachedTokens = 0
  let cacheWriteTokens = 0
  let thinkingStartedAt: number | null = null
  const blockTypes = new Map<number, string>()
  const toolIndexByBlock = new Map<number, number>()
  let toolCount = 0
  let framesSent = 0

  const send = (controller: ReadableStreamDefaultController<Uint8Array>, payload: any) => {
    controller.enqueue(enc.encode(`data: ${JSON.stringify(payload)}\n\n`))
    framesSent += 1
  }
  const chunk = (delta: any, finish: string | null = null) => ({
    id,
    object: 'chat.completion.chunk',
    created,
    model: requestedModel,
    choices: [{ index: 0, delta, finish_reason: finish }]
  })
  const ensureStarted = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (started) return
    started = true
    send(controller, chunk({ role: 'assistant', content: '' }))
  }

  const finalize = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (finalized) return
    finalized = true
    if (!started) {
      started = true
      send(controller, chunk({ role: 'assistant', content: '' }))
    }
    send(controller, chunk({}, mapAnthropicStop(finishReason, hasToolCalls)))
    const usage = { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, cachedTokens, cacheWriteTokens, reasoningTokens: 0 }
    setTrackerUsage(tracker, usage)
    send(controller, {
      id,
      object: 'chat.completion.chunk',
      created,
      model: requestedModel,
      choices: [],
      usage: {
        prompt_tokens: usage.promptTokens,
        completion_tokens: usage.completionTokens,
        total_tokens: usage.totalTokens,
        prompt_tokens_details: { cached_tokens: cachedTokens, cache_creation_tokens: cacheWriteTokens },
        completion_tokens_details: { reasoning_tokens: 0 }
      }
    })
    controller.enqueue(enc.encode('data: [DONE]\n\n'))
  }

  const handleEvent = (controller: ReadableStreamDefaultController<Uint8Array>, raw: string) => {
    let eventName = ''
    const dataLines: string[] = []
    for (const line of raw.replace(/\r/g, '').split('\n')) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
    }
    if (!dataLines.length) return
    const dataStr = dataLines.join('\n')
    let data: any
    try {
      data = JSON.parse(dataStr)
    } catch {
      return
    }
    const type = data?.type || eventName
    if (type === 'message_start') {
      id = data.message?.id || id
      const startUsage = mapAnthropicUsage(data.message?.usage)
      promptTokens = startUsage.promptTokens
      cachedTokens = startUsage.cachedTokens
      cacheWriteTokens = startUsage.cacheWriteTokens
      completionTokens = Number(data.message?.usage?.output_tokens) || 0
      ensureStarted(controller)
    } else if (type === 'content_block_start') {
      ensureStarted(controller)
      const index = Number(data.index) || 0
      const block = data.content_block || {}
      blockTypes.set(index, block.type)
      if (block.type === 'tool_use') {
        noteAnswerDelta(tracker, thinkingStartedAt)
        hasToolCalls = true
        const toolIndex = toolCount++
        toolIndexByBlock.set(index, toolIndex)
        send(controller, chunk({ tool_calls: [{ index: toolIndex, id: block.id || `call_${randomUUID().slice(0, 12)}`, type: 'function', function: { name: block.name || 'tool', arguments: '' } }] }))
      } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        if (thinkingStartedAt === null) thinkingStartedAt = Date.now()
        noteFirstOutput(tracker)
        if (block.type === 'thinking' && block.thinking) send(controller, chunk({ reasoning_content: block.thinking }))
      } else if (block.type === 'text' && block.text) {
        noteAnswerDelta(tracker, thinkingStartedAt)
        tracker.preview += block.text
        send(controller, chunk({ content: block.text }))
      }
    } else if (type === 'content_block_delta') {
      ensureStarted(controller)
      const index = Number(data.index) || 0
      const delta = data.delta || {}
      if (delta.type === 'text_delta' && delta.text) {
        noteAnswerDelta(tracker, thinkingStartedAt)
        tracker.preview += delta.text
        send(controller, chunk({ content: delta.text }))
      } else if (delta.type === 'thinking_delta' && delta.thinking) {
        if (thinkingStartedAt === null) thinkingStartedAt = Date.now()
        noteFirstOutput(tracker)
        send(controller, chunk({ reasoning_content: delta.thinking }))
      } else if (delta.type === 'input_json_delta') {
        const toolIndex = toolIndexByBlock.get(index)
        if (toolIndex !== undefined && delta.partial_json) {
          noteAnswerDelta(tracker, thinkingStartedAt)
          send(controller, chunk({ tool_calls: [{ index: toolIndex, function: { arguments: delta.partial_json } }] }))
        }
      }
    } else if (type === 'message_delta') {
      if (data.delta?.stop_reason) finishReason = data.delta.stop_reason
      if (data.usage) {
        if (typeof data.usage.output_tokens === 'number') completionTokens = data.usage.output_tokens
        if (typeof data.usage.input_tokens === 'number' || typeof data.usage.cache_read_input_tokens === 'number' || typeof data.usage.cache_creation_input_tokens === 'number') {
          const deltaUsage = mapAnthropicUsage(data.usage)
          promptTokens = Math.max(promptTokens, deltaUsage.promptTokens)
          cachedTokens = Math.max(cachedTokens, deltaUsage.cachedTokens)
          cacheWriteTokens = Math.max(cacheWriteTokens, deltaUsage.cacheWriteTokens)
        }
      }
    } else if (type === 'error') {
      const message = data?.error?.message || data?.message || '上游流式响应返回错误'
      tracker.error = message
      send(controller, { error: { message, type: 'upstream_error' } })
    }
  }

  const processBuffer = (controller: ReadableStreamDefaultController<Uint8Array>, flush: boolean) => {
    let index
    while ((index = buffer.indexOf('\n\n')) !== -1) {
      const raw = buffer.slice(0, index)
      buffer = buffer.slice(index + 2)
      if (raw.trim()) handleEvent(controller, raw)
    }
    if (flush && buffer.trim()) {
      handleEvent(controller, buffer)
      buffer = ''
    }
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        // Never resolve pull without emitting a chunk: an empty pull can stall the stream
        // when upstream frames only carry metadata (message_delta, message_stop, keep-alives).
        const target = framesSent
        while (framesSent === target) {
          const { done, value } = await reader.read()
          if (done) {
            buffer += decoder.decode()
            processBuffer(controller, true)
            finalize(controller)
            controller.close()
            return
          }
          buffer += decoder.decode(value, { stream: true })
          processBuffer(controller, false)
        }
      } catch (error: any) {
        tracker.error = error?.message || '流式响应中断'
        try {
          finalize(controller)
        } catch {
          // ignore
        }
        controller.close()
      }
    },
    cancel(reason) {
      return reader.cancel(reason).catch(() => undefined)
    }
  })
}

async function callAnthropic(provider: ProviderConfig, modelId: string, body: any, signal?: AbortSignal): Promise<AdapterResult> {
  const payload = toAnthropicRequest(body, modelId)
  const startedAt = Date.now()
  const res = await fetch(anthropicEndpoint(provider.baseUrl, 'messages'), {
    method: 'POST',
    headers: anthropicHeaders(provider),
    body: JSON.stringify(payload),
    signal
  })
  if (!res.ok) return { ok: false, status: res.status, error: await responseError(res) }
  if (!payload.stream) {
    const json = await res.json()
    const openai = fromAnthropicMessage(json, modelId)
    const tracker = makeTracker(startedAt)
    tracker.preview = truncatePreview(openai.choices[0].message.content || '')
    setTrackerUsage(tracker, readOpenAIUsage(openai.usage))
    return { ok: true, status: 200, json: openai, tracker }
  }
  if (!res.body) return { ok: false, status: 502, error: '上游未返回流式响应体' }
  const tracker = makeTracker(startedAt)
  return { ok: true, status: 200, stream: anthropicStreamToOpenAI(res.body, modelId, tracker), tracker }
}

// ---------------------------------------------------------------------------
// Gemini adapter
// ---------------------------------------------------------------------------

function geminiHeaders(provider: ProviderConfig): Record<string, string> {
  return { 'Content-Type': 'application/json', 'x-goog-api-key': provider.apiKey }
}

function sanitizeGeminiSchema(schema: any): any {
  if (!schema || typeof schema !== 'object') return schema
  if (Array.isArray(schema)) return schema.map(sanitizeGeminiSchema)
  const cleaned: Record<string, any> = {}
  const drop = new Set(['$schema', 'additionalProperties', '$defs', 'definitions', '$ref', 'default', 'examples', 'title', 'const', 'exclusiveMinimum', 'exclusiveMaximum'])
  for (const [key, value] of Object.entries(schema)) {
    if (drop.has(key)) continue
    if (key === 'properties' && value && typeof value === 'object') {
      const props: Record<string, any> = {}
      for (const [propKey, propValue] of Object.entries(value as Record<string, any>)) {
        props[propKey] = sanitizeGeminiSchema(propValue)
      }
      cleaned.properties = props
    } else if (key === 'items' || key === 'anyOf' || key === 'oneOf' || key === 'allOf') {
      cleaned[key] = sanitizeGeminiSchema(value)
    } else if (key === 'required' && Array.isArray(value) && value.length) {
      cleaned.required = value
    } else if (key !== 'required') {
      cleaned[key] = value
    }
  }
  return cleaned
}

function toGeminiRequest(body: any): any {
  const systemParts: string[] = []
  const contents: Array<{ role: 'user' | 'model'; parts: any[] }> = []
  const toolNamesById = new Map<string, string>()

  const pushContent = (role: 'user' | 'model', parts: any[]) => {
    if (!parts.length) return
    const last = contents[contents.length - 1]
    if (last && last.role === role) last.parts.push(...parts)
    else contents.push({ role, parts: [...parts] })
  }

  const toUserParts = (content: any): any[] => {
    if (typeof content === 'string') return content ? [{ text: content }] : []
    if (!Array.isArray(content)) return content && typeof content === 'object' && typeof content.text === 'string' ? [{ text: content.text }] : []
    const parts: any[] = []
    for (const part of content) {
      if (typeof part === 'string') {
        if (part) parts.push({ text: part })
        continue
      }
      if (!part || typeof part !== 'object') continue
      if (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text') {
        if (part.text) parts.push({ text: String(part.text) })
      } else if (part.type === 'image_url') {
        const url: string = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url || ''
        const dataUrl = parseDataUrl(url)
        if (dataUrl) parts.push({ inlineData: { mimeType: dataUrl.mimeType, data: dataUrl.data } })
        else if (url) parts.push({ fileData: { mimeType: 'image/jpeg', fileUri: url } })
      } else if (typeof part.text === 'string' && part.text) {
        parts.push({ text: part.text })
      }
    }
    return parts
  }

  for (const msg of body.messages || []) {
    const role = msg?.role
    if (role === 'system' || role === 'developer') {
      const text = contentToText(msg.content)
      if (text) systemParts.push(text)
    } else if (role === 'assistant') {
      const parts: any[] = []
      if (typeof msg.content === 'string' && msg.content) parts.push({ text: msg.content })
      else if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (typeof part === 'string' && part) parts.push({ text: part })
          else if (part?.text) parts.push({ text: String(part.text) })
          else if (part?.type === 'text' && typeof part.text === 'string') parts.push({ text: part.text })
        }
      } else if (msg.content && typeof msg.content === 'object' && typeof msg.content.text === 'string') {
        parts.push({ text: msg.content.text })
      }
      for (const call of msg.tool_calls || []) {
        const name = call?.function?.name || 'tool'
        if (call?.id) toolNamesById.set(call.id, name)
        parts.push({ functionCall: { name, args: parseToolArguments(call?.function?.arguments) } })
      }
      pushContent('model', parts)
    } else if (role === 'tool' || role === 'function') {
      const name = toolNamesById.get(msg.tool_call_id) || msg.name || 'tool'
      const text = contentToText(msg.content)
      let responseObj: any = { result: text }
      try {
        const parsed = JSON.parse(text)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) responseObj = parsed
      } catch {
        // keep { result: text }
      }
      pushContent('user', [{ functionResponse: { name, response: responseObj } }])
    } else {
      pushContent('user', toUserParts(msg.content))
    }
  }

  if (contents.length === 0) contents.push({ role: 'user', parts: [{ text: '' }] })

  const payload: any = { contents }
  if (systemParts.length) payload.systemInstruction = { parts: [{ text: systemParts.join('\n\n') }] }

  const functionTools = (Array.isArray(body.tools) ? body.tools : []).filter((tool: any) => tool?.type === 'function' && tool.function?.name)
  if (functionTools.length && body.tool_choice !== 'none') {
    payload.tools = [
      {
        functionDeclarations: functionTools.map((tool: any) => ({
          name: tool.function.name,
          description: tool.function.description || undefined,
          parameters: sanitizeGeminiSchema(tool.function.parameters || { type: 'object', properties: {} })
        }))
      }
    ]
    if (body.tool_choice === 'required') payload.toolConfig = { functionCallingConfig: { mode: 'ANY' } }
    else if (body.tool_choice === 'auto') payload.toolConfig = { functionCallingConfig: { mode: 'AUTO' } }
    else if (body.tool_choice?.type === 'function' && body.tool_choice.function?.name) {
      payload.toolConfig = { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [body.tool_choice.function.name] } }
    }
  }

  const generationConfig: any = {}
  if (typeof body.temperature === 'number') generationConfig.temperature = body.temperature
  if (typeof body.top_p === 'number') generationConfig.topP = body.top_p
  const maxTokens = Number(body.max_tokens ?? body.max_completion_tokens)
  if (Number.isFinite(maxTokens) && maxTokens > 0) generationConfig.maxOutputTokens = Math.floor(maxTokens)
  const stop = Array.isArray(body.stop) ? body.stop : body.stop ? [body.stop] : []
  if (stop.length) generationConfig.stopSequences = stop.slice(0, 5)
  if (body.response_format?.type === 'json_object') generationConfig.responseMimeType = 'application/json'
  if (Object.keys(generationConfig).length) payload.generationConfig = generationConfig

  return payload
}

function mapGeminiFinish(reason: string | undefined, hasToolCalls = false): string {
  if (hasToolCalls) return 'tool_calls'
  switch (reason) {
    case 'MAX_TOKENS':
      return 'length'
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
      return 'content_filter'
    default:
      return 'stop'
  }
}

function readGeminiUsage(meta: any): Usage {
  if (!meta) return emptyUsage()
  const promptTokens = Number(meta.promptTokenCount) || 0
  const candidates = Number(meta.candidatesTokenCount) || 0
  const thoughts = Math.max(0, Number(meta.thoughtsTokenCount) || 0)
  const completionTokens = candidates + thoughts
  const totalTokens = Number(meta.totalTokenCount) || promptTokens + completionTokens
  const cachedTokens = Math.min(promptTokens, Math.max(0, Number(meta.cachedContentTokenCount) || 0))
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    cachedTokens,
    cacheWriteTokens: 0,
    reasoningTokens: completionTokens > 0 ? Math.min(completionTokens, thoughts) : thoughts
  }
}

function fromGeminiResponse(json: any, requestedModel: string): any {
  if (json?.promptFeedback?.blockReason) {
    throw new GatewayError(`Gemini 拒绝了该请求：${json.promptFeedback.blockReason}`, 400, 'content_filter')
  }
  const candidate = json?.candidates?.[0]
  const parts: any[] = candidate?.content?.parts || []
  const textParts: string[] = []
  const thinkingParts: string[] = []
  const toolCalls: any[] = []
  for (const part of parts) {
    if (typeof part?.text === 'string') {
      if (part.thought) thinkingParts.push(part.text)
      else textParts.push(part.text)
    } else if (part?.functionCall) {
      toolCalls.push({
        id: `call_${randomUUID().slice(0, 12)}`,
        type: 'function',
        function: { name: part.functionCall.name || 'tool', arguments: JSON.stringify(part.functionCall.args ?? {}) }
      })
    }
  }
  const message: any = { role: 'assistant', content: textParts.length ? textParts.join('') : toolCalls.length ? null : '' }
  if (thinkingParts.length) message.reasoning_content = thinkingParts.join('')
  if (toolCalls.length) message.tool_calls = toolCalls
  const usage = readGeminiUsage(json?.usageMetadata)
  return {
    id: `chatcmpl-${randomUUID().slice(0, 16)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: requestedModel,
    choices: [{ index: 0, message, finish_reason: mapGeminiFinish(candidate?.finishReason, toolCalls.length > 0) }],
    usage: {
      prompt_tokens: usage.promptTokens,
      completion_tokens: usage.completionTokens,
      total_tokens: usage.totalTokens,
      prompt_tokens_details: { cached_tokens: usage.cachedTokens, cache_creation_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: usage.reasoningTokens }
    }
  }
}

function geminiStreamToOpenAI(upstream: ReadableStream<Uint8Array>, requestedModel: string, tracker: Tracker): ReadableStream<Uint8Array> {
  const reader = upstream.getReader()
  const decoder = new TextDecoder()
  const enc = new TextEncoder()
  const created = Math.floor(Date.now() / 1000)
  const id = `chatcmpl-${randomUUID().slice(0, 16)}`
  let buffer = ''
  let started = false
  let finalized = false
  let finishReason = 'stop'
  let hasToolCalls = false
  let toolCount = 0
  let usage: Usage = emptyUsage()
  let thinkingStartedAt: number | null = null
  let framesSent = 0

  const send = (controller: ReadableStreamDefaultController<Uint8Array>, payload: any) => {
    controller.enqueue(enc.encode(`data: ${JSON.stringify(payload)}\n\n`))
    framesSent += 1
  }
  const chunk = (delta: any, finish: string | null = null) => ({
    id,
    object: 'chat.completion.chunk',
    created,
    model: requestedModel,
    choices: [{ index: 0, delta, finish_reason: finish }]
  })
  const ensureStarted = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (started) return
    started = true
    send(controller, chunk({ role: 'assistant', content: '' }))
  }
  const finalize = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (finalized) return
    finalized = true
    ensureStarted(controller)
    send(controller, chunk({}, mapGeminiFinish(finishReason, hasToolCalls)))
    setTrackerUsage(tracker, usage)
    send(controller, {
      id,
      object: 'chat.completion.chunk',
      created,
      model: requestedModel,
      choices: [],
      usage: {
        prompt_tokens: usage.promptTokens,
        completion_tokens: usage.completionTokens,
        total_tokens: usage.totalTokens,
        prompt_tokens_details: { cached_tokens: usage.cachedTokens, cache_creation_tokens: 0 },
        completion_tokens_details: { reasoning_tokens: usage.reasoningTokens }
      }
    })
    controller.enqueue(enc.encode('data: [DONE]\n\n'))
  }

  const handleData = (controller: ReadableStreamDefaultController<Uint8Array>, dataStr: string) => {
    if (!dataStr || dataStr === '[DONE]') return
    let json: any
    try {
      json = JSON.parse(dataStr)
    } catch {
      return
    }
    if (json?.error) {
      const message = json.error?.message || '上游返回错误'
      tracker.error = message
      send(controller, { error: { message, type: 'upstream_error' } })
      return
    }
    if (json?.usageMetadata) usage = readGeminiUsage(json.usageMetadata)
    const candidate = json?.candidates?.[0]
    if (!candidate) return
    ensureStarted(controller)
    for (const part of candidate.content?.parts || []) {
      if (typeof part?.text === 'string' && part.text) {
        if (part.thought) {
          if (thinkingStartedAt === null) thinkingStartedAt = Date.now()
          noteFirstOutput(tracker)
          send(controller, chunk({ reasoning_content: part.text }))
        } else {
          noteAnswerDelta(tracker, thinkingStartedAt)
          tracker.preview += part.text
          send(controller, chunk({ content: part.text }))
        }
      } else if (part?.functionCall) {
        noteAnswerDelta(tracker, thinkingStartedAt)
        hasToolCalls = true
        const index = toolCount++
        send(
          controller,
          chunk({
            tool_calls: [
              {
                index,
                id: `call_${randomUUID().slice(0, 12)}`,
                type: 'function',
                function: { name: part.functionCall.name || 'tool', arguments: JSON.stringify(part.functionCall.args ?? {}) }
              }
            ]
          })
        )
      }
    }
    if (candidate.finishReason) finishReason = candidate.finishReason
  }

  const processBuffer = (controller: ReadableStreamDefaultController<Uint8Array>, flush: boolean) => {
    let index
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).replace(/\r$/, '')
      buffer = buffer.slice(index + 1)
      if (line.startsWith('data:')) handleData(controller, line.slice(5).trim())
    }
    if (flush && buffer.trim()) {
      const line = buffer.trim()
      if (line.startsWith('data:')) handleData(controller, line.slice(5).trim())
      buffer = ''
    }
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        // Never resolve pull without emitting a chunk (see the Anthropic adapter above).
        const target = framesSent
        while (framesSent === target) {
          const { done, value } = await reader.read()
          if (done) {
            buffer += decoder.decode()
            processBuffer(controller, true)
            finalize(controller)
            controller.close()
            return
          }
          buffer += decoder.decode(value, { stream: true })
          processBuffer(controller, false)
        }
      } catch (error: any) {
        tracker.error = error?.message || '流式响应中断'
        try {
          finalize(controller)
        } catch {
          // ignore
        }
        controller.close()
      }
    },
    cancel(reason) {
      return reader.cancel(reason).catch(() => undefined)
    }
  })
}

async function callGemini(provider: ProviderConfig, modelId: string, body: any, signal?: AbortSignal): Promise<AdapterResult> {
  const stream = Boolean(body.stream)
  const startedAt = Date.now()
  const payload = toGeminiRequest(body)
  const res = await fetch(geminiEndpoint(provider.baseUrl, modelId, stream ? 'streamGenerateContent' : 'generateContent'), {
    method: 'POST',
    headers: geminiHeaders(provider),
    body: JSON.stringify(payload),
    signal
  })
  if (!res.ok) return { ok: false, status: res.status, error: await responseError(res) }
  if (!stream) {
    const json = await res.json()
    const openai = fromGeminiResponse(json, modelId)
    const tracker = makeTracker(startedAt)
    tracker.preview = truncatePreview(openai.choices[0].message.content || '')
    setTrackerUsage(tracker, readOpenAIUsage(openai.usage))
    return { ok: true, status: 200, json: openai, tracker }
  }
  if (!res.body) return { ok: false, status: 502, error: '上游未返回流式响应体' }
  const tracker = makeTracker(startedAt)
  return { ok: true, status: 200, stream: geminiStreamToOpenAI(res.body, modelId, tracker), tracker }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function createChatCompletion(
  provider: ProviderConfig,
  modelId: string,
  body: any,
  options: AdapterOptions = {}
): Promise<AdapterResult> {
  try {
    if (provider.protocol === 'cherry-cloud') return await callCherryCloud(provider, modelId, body, options.signal)
    requireKey(provider)
    if (!provider.baseUrl) throw new GatewayError(`提供商「${provider.name}」尚未配置 API 地址`, 500, 'provider_not_configured')
    if (provider.protocol === 'anthropic') return await callAnthropic(provider, modelId, body, options.signal)
    if (provider.protocol === 'gemini') return await callGemini(provider, modelId, body, options.signal)
    return await callOpenAI(provider, modelId, body, options.signal)
  } catch (error: any) {
    if (error instanceof GatewayError) {
      return {
        ok: false,
        status: error.status,
        error: error.message,
        code: error.code,
        ...(error.code === 'timeout' || error.status === 408 ? { failureKind: 'timeout' as const } : {})
      }
    }
    const aborted = error?.name === 'AbortError' || error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR'
    return {
      ok: false,
      status: aborted ? 408 : 502,
      error: describeFetchError(error),
      code: aborted ? 'timeout' : 'network_error',
      failureKind: aborted ? 'timeout' : 'network'
    }
  }
}

export interface EmbeddingsResult {
  ok: boolean
  status: number
  data?: Array<{ index: number; embedding: number[] }>
  usage?: { promptTokens: number; totalTokens: number }
  error?: string
}

/**
 * Create embeddings for a batch of texts using an OpenAI-compatible `/embeddings` endpoint or
 * Gemini `batchEmbedContents`. Anthropic protocol providers do not offer embeddings.
 */
export async function createEmbeddings(
  provider: ProviderConfig,
  modelId: string,
  inputs: string[],
  options: AdapterOptions = {}
): Promise<EmbeddingsResult> {
  try {
    if (provider.protocol === 'cherry-cloud') {
      throw new GatewayError('Cherry Plus 不支持 Embeddings，请为 Embedding 模型使用 OpenAI 兼容或 Gemini 协议的供应商', 400, 'embeddings_unsupported')
    }
    requireKey(provider)
    if (!provider.baseUrl) throw new GatewayError(`提供商「${provider.name}」尚未配置 API 地址`, 500, 'provider_not_configured')
    if (provider.protocol === 'anthropic') {
      throw new GatewayError('Anthropic 协议不支持 Embeddings，请为该 Embedding 模型使用 OpenAI 兼容或 Gemini 协议的供应商', 400, 'embeddings_unsupported')
    }
    if (provider.protocol === 'gemini') {
      const root = geminiRoot(provider.baseUrl)
      const bareModel = modelId.replace(/^models\//, '')
      const url = `${root}/v1beta/models/${bareModel}:batchEmbedContents`
      const res = await fetch(url, {
        method: 'POST',
        headers: geminiHeaders(provider),
        body: JSON.stringify({
          requests: inputs.map((text) => ({ model: `models/${bareModel}`, content: { parts: [{ text }] } }))
        }),
        signal: options.signal
      })
      if (!res.ok) return { ok: false, status: res.status, error: await responseError(res) }
      const json: any = await res.json()
      const embeddings: any[] = Array.isArray(json?.embeddings) ? json.embeddings : []
      if (embeddings.length !== inputs.length) {
        return { ok: false, status: 502, error: `Gemini 返回的向量数量（${embeddings.length}）与输入数量（${inputs.length}）不一致` }
      }
      const data = embeddings.map((item: any, index: number) => ({
        index,
        embedding: (Array.isArray(item?.values) ? item.values : Array.isArray(item?.embedding?.values) ? item.embedding.values : []).map(Number)
      }))
      if (data.some((item) => item.embedding.length === 0 || item.embedding.some((value: number) => !Number.isFinite(value)))) {
        return { ok: false, status: 502, error: 'Gemini 返回了空的或无效的向量' }
      }
      return { ok: true, status: 200, data, usage: { promptTokens: 0, totalTokens: 0 } }
    }
    // OpenAI-compatible: {base}/embeddings
    let base = trimBase(provider.baseUrl)
    if (base.endsWith('/chat/completions')) base = base.slice(0, -'/chat/completions'.length)
    const res = await fetch(`${base}/embeddings`, {
      method: 'POST',
      headers: openaiHeaders(provider),
      body: JSON.stringify({ model: modelId, input: inputs }),
      signal: options.signal
    })
    if (!res.ok) return { ok: false, status: res.status, error: await responseError(res) }
    const json: any = await res.json()
    const rawData: any[] = Array.isArray(json?.data) ? json.data : []
    const data = rawData
      .map((item: any, idx: number) => ({
        index: Number.isInteger(item?.index) ? Number(item.index) : idx,
        embedding: Array.isArray(item?.embedding) ? item.embedding.map(Number) : []
      }))
      .sort((a, b) => a.index - b.index)
    if (data.length !== inputs.length) {
      return { ok: false, status: 502, error: `上游返回的 Embedding 数量（${data.length}）与输入数量（${inputs.length}）不一致` }
    }
    if (data.some((item) => item.embedding.length === 0 || item.embedding.some((value: number) => !Number.isFinite(value)))) {
      return { ok: false, status: 502, error: '上游返回了空的或无效的向量' }
    }
    const promptTokens = Number(json?.usage?.prompt_tokens ?? json?.usage?.total_tokens ?? 0) || 0
    const totalTokens = Number(json?.usage?.total_tokens ?? promptTokens) || promptTokens
    return { ok: true, status: 200, data, usage: { promptTokens, totalTokens } }
  } catch (error: any) {
    if (error instanceof GatewayError) return { ok: false, status: error.status, error: error.message }
    return { ok: false, status: 502, error: describeFetchError(error) }
  }
}

// ---------------------------------------------------------------------------
// OpenAI-compatible passthrough helpers (images, speech, transcription, rerank)
// ---------------------------------------------------------------------------

function openaiApiBase(baseUrl: string): string {
  let base = trimBase(baseUrl)
  if (base.endsWith('/chat/completions')) base = base.slice(0, -'/chat/completions'.length)
  return base
}

export interface OpenAIPassthroughResult {
  ok: boolean
  status: number
  json?: any
  error?: string
}

/** POST JSON to an OpenAI-compatible endpoint (`/images/generations`, `/rerank`, ...) with the resolved model id. */
export async function callOpenAIJson(
  provider: ProviderConfig,
  modelId: string,
  path: '/images/generations' | '/rerank',
  body: Record<string, unknown>,
  options: AdapterOptions = {}
): Promise<OpenAIPassthroughResult> {
  try {
    requireKey(provider)
    if (!provider.baseUrl) throw new GatewayError(`提供商「${provider.name}」尚未配置 API 地址`, 500, 'provider_not_configured')
    if (provider.protocol !== 'openai') {
      throw new GatewayError('该接口目前仅支持 OpenAI 兼容协议的供应商', 400, 'unsupported_protocol')
    }
    const res = await fetch(`${openaiApiBase(provider.baseUrl)}${path}`, {
      method: 'POST',
      headers: openaiHeaders(provider),
      body: JSON.stringify({ ...body, model: modelId }),
      signal: options.signal
    })
    if (!res.ok) return { ok: false, status: res.status, error: await responseError(res) }
    try {
      return { ok: true, status: 200, json: await res.json() }
    } catch {
      return { ok: false, status: 502, error: '上游返回的不是有效 JSON' }
    }
  } catch (error: any) {
    if (error instanceof GatewayError) return { ok: false, status: error.status, error: error.message }
    return { ok: false, status: 502, error: describeFetchError(error) }
  }
}

export interface AudioPassthroughResult {
  ok: boolean
  status: number
  audio?: Uint8Array
  contentType?: string
  error?: string
}

export async function callOpenAISpeech(
  provider: ProviderConfig,
  modelId: string,
  body: Record<string, unknown>,
  options: AdapterOptions = {}
): Promise<AudioPassthroughResult> {
  try {
    requireKey(provider)
    if (!provider.baseUrl) throw new GatewayError(`提供商「${provider.name}」尚未配置 API 地址`, 500, 'provider_not_configured')
    if (provider.protocol !== 'openai') {
      throw new GatewayError('语音接口目前仅支持 OpenAI 兼容协议的供应商', 400, 'unsupported_protocol')
    }
    const res = await fetch(`${openaiApiBase(provider.baseUrl)}/audio/speech`, {
      method: 'POST',
      headers: openaiHeaders(provider),
      body: JSON.stringify({ ...body, model: modelId }),
      signal: options.signal
    })
    if (!res.ok) return { ok: false, status: res.status, error: await responseError(res) }
    return {
      ok: true,
      status: 200,
      audio: new Uint8Array(await res.arrayBuffer()),
      contentType: res.headers.get('content-type') || 'audio/mpeg'
    }
  } catch (error: any) {
    if (error instanceof GatewayError) return { ok: false, status: error.status, error: error.message }
    return { ok: false, status: 502, error: describeFetchError(error) }
  }
}

export interface TranscriptionResult {
  ok: boolean
  status: number
  bodyText?: string
  contentType?: string
  error?: string
}

export async function callOpenAITranscription(
  provider: ProviderConfig,
  modelId: string,
  file: File,
  fields: Record<string, string>,
  options: AdapterOptions = {}
): Promise<TranscriptionResult> {
  try {
    requireKey(provider)
    if (!provider.baseUrl) throw new GatewayError(`提供商「${provider.name}」尚未配置 API 地址`, 500, 'provider_not_configured')
    if (provider.protocol !== 'openai') {
      throw new GatewayError('语音转写接口目前仅支持 OpenAI 兼容协议的供应商', 400, 'unsupported_protocol')
    }
    const form = new FormData()
    form.append('file', file, file.name || 'audio')
    form.append('model', modelId)
    for (const key of ['language', 'prompt', 'response_format', 'temperature']) {
      const value = fields[key]
      if (typeof value === 'string' && value.trim()) form.append(key, value.trim())
    }
    const res = await fetch(`${openaiApiBase(provider.baseUrl)}/audio/transcriptions`, {
      method: 'POST',
      headers: provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : undefined,
      body: form,
      signal: options.signal
    })
    if (!res.ok) return { ok: false, status: res.status, error: await responseError(res) }
    return {
      ok: true,
      status: 200,
      bodyText: await res.text(),
      contentType: res.headers.get('content-type') || 'application/json'
    }
  } catch (error: any) {
    if (error instanceof GatewayError) return { ok: false, status: error.status, error: error.message }
    return { ok: false, status: 502, error: describeFetchError(error) }
  }
}

// ---------------------------------------------------------------------------
// Model discovery
// ---------------------------------------------------------------------------

type FetchedModel = FetchModelsResult['models'][number]

function firstPositive(source: any, paths: string[]): number | undefined {
  for (const path of paths) {
    const value = path.split('.').reduce((acc: any, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), source)
    const n = positiveInt(value)
    if (n) return n
  }
  return undefined
}

/** Best-effort metadata extraction from OpenAI-compatible `/models` entries (OpenRouter & similar). */
function openAIFetchedMeta(item: any): Partial<FetchedModel> {
  if (!item || typeof item !== 'object') return {}
  const meta: Partial<FetchedModel> = {}
  const contextWindow = firstPositive(item, ['context_length', 'context_window', 'contextWindow', 'max_context_length', 'max_input_tokens'])
  if (contextWindow) meta.contextWindow = contextWindow
  const maxOutputTokens = firstPositive(item, [
    'max_output_tokens',
    'max_completion_tokens',
    'maxOutputTokens',
    'output_token_limit',
    'top_provider.max_completion_tokens',
    'top_provider.max_output_tokens'
  ])
  if (maxOutputTokens) meta.maxOutputTokens = maxOutputTokens
  const inputModalities = sanitizeInputModalities(
    item?.architecture?.input_modalities ?? item?.input_modalities ?? item?.inputModalities ?? item?.modalities?.input
  )
  if (inputModalities) meta.inputModalities = inputModalities
  const outputModalities = sanitizeOutputModalities(
    item?.architecture?.output_modalities ?? item?.output_modalities ?? item?.outputModalities ?? item?.modalities?.output
  )
  if (outputModalities) meta.outputModalities = outputModalities
  let capabilities = sanitizeCapabilities(item.capabilities)
  const params: string[] = Array.isArray(item.supported_parameters) ? item.supported_parameters.map(String) : []
  if (params.length > 0) {
    const derived = new Set(capabilities || [])
    if (params.includes('tools') || params.includes('tool_choice') || params.includes('function_calling')) derived.add('function-call')
    if (params.includes('reasoning') || params.includes('include_reasoning') || params.includes('reasoning_effort')) derived.add('reasoning')
    if (params.includes('structured_outputs') || params.includes('response_format')) derived.add('structured-output')
    if (derived.size > 0) capabilities = [...derived]
  }
  if (capabilities) meta.capabilities = capabilities
  const reasoning = sanitizeReasoning(item.reasoning)
  if (reasoning) meta.reasoning = reasoning
  return meta
}

/** Metadata available on Gemini `/v1beta/models` entries (context window, max output, thinking flag). */
function geminiFetchedMeta(item: any): Partial<FetchedModel> {
  const meta: Partial<FetchedModel> = {}
  const contextWindow = positiveInt(item?.inputTokenLimit)
  if (contextWindow) meta.contextWindow = contextWindow
  const maxOutputTokens = positiveInt(item?.outputTokenLimit)
  if (maxOutputTokens) meta.maxOutputTokens = maxOutputTokens
  const inputModalities = sanitizeInputModalities(item?.inputModalities)
  if (inputModalities) meta.inputModalities = inputModalities
  const outputModalities = sanitizeOutputModalities(item?.outputModalities)
  if (outputModalities) meta.outputModalities = outputModalities
  if (item?.thinking === true) {
    meta.capabilities = ['reasoning']
    meta.reasoning = {}
  }
  return meta
}

export async function fetchProviderModels(provider: ProviderConfig): Promise<FetchModelsResult> {
  requireKey(provider)
  if (!provider.baseUrl) throw new GatewayError('尚未配置 API 地址', 400)
  let res: Response
  try {
    if (provider.protocol === 'anthropic') {
      const models: FetchModelsResult['models'] = []
      let afterId: string | undefined
      for (let page = 0; page < 5; page++) {
        const url = new URL(anthropicEndpoint(provider.baseUrl, 'models'))
        url.searchParams.set('limit', '1000')
        if (afterId) url.searchParams.set('after_id', afterId)
        res = await fetch(url, { headers: anthropicHeaders(provider), signal: AbortSignal.timeout(20000) })
        if (!res.ok) throw new GatewayError(await responseError(res), res.status === 401 || res.status === 403 ? 401 : 502, 'upstream_error')
        const json: any = await res.json()
        for (const item of json?.data || []) {
          models.push({ id: item.id, name: item.display_name || item.id, created: item.created_at ? Date.parse(item.created_at) : undefined })
        }
        if (!json?.has_more || !json?.last_id) break
        afterId = json.last_id
      }
      return { models, total: models.length, triedEndpoint: anthropicEndpoint(provider.baseUrl, 'models') }
    }

    if (provider.protocol === 'gemini') {
      const models: FetchModelsResult['models'] = []
      let pageToken: string | undefined
      const endpoint = `${geminiRoot(provider.baseUrl)}/v1beta/models`
      for (let page = 0; page < 5; page++) {
        const url = new URL(endpoint)
        url.searchParams.set('pageSize', '1000')
        if (pageToken) url.searchParams.set('pageToken', pageToken)
        res = await fetch(url, { headers: { 'x-goog-api-key': provider.apiKey }, signal: AbortSignal.timeout(20000) })
        if (!res.ok) throw new GatewayError(await responseError(res), res.status === 401 || res.status === 403 ? 401 : 502, 'upstream_error')
        const json: any = await res.json()
        for (const item of json?.models || []) {
          const methods: string[] = item.supportedGenerationMethods || []
          if (methods.length && !methods.includes('generateContent')) continue
          const id = String(item.name || '').replace(/^models\//, '')
          if (!id) continue
          models.push({ id, name: item.displayName || id, ...geminiFetchedMeta(item) })
        }
        if (!json?.nextPageToken) break
        pageToken = json.nextPageToken
      }
      return { models, total: models.length, triedEndpoint: endpoint }
    }

    const endpoint = openaiEndpoint(provider.baseUrl, '/models')
    res = await fetch(endpoint, { headers: openaiHeaders(provider), signal: AbortSignal.timeout(20000) })
    if (!res.ok) throw new GatewayError(await responseError(res), res.status === 401 || res.status === 403 ? 401 : 502, 'upstream_error')
    const json: any = await res.json()
    const list: any[] = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : Array.isArray(json) ? json : []
    const seen = new Set<string>()
    const models: FetchModelsResult['models'] = []
    for (const item of list) {
      const id = typeof item === 'string' ? item : item?.id || item?.name || item?.model
      if (!id || seen.has(String(id))) continue
      seen.add(String(id))
      models.push({
        id: String(id),
        name: typeof item === 'object' ? item?.name || item?.display_name || undefined : undefined,
        ownedBy: item?.owned_by,
        created: item?.created,
        ...openAIFetchedMeta(item)
      })
    }
    return { models, total: models.length, triedEndpoint: endpoint }
  } catch (error: any) {
    if (error instanceof GatewayError) throw error
    if (error?.name === 'TimeoutError') throw new GatewayError('获取模型列表超时，请检查网络或 API 地址', 504, 'upstream_timeout')
    throw new GatewayError(describeFetchError(error), 502, 'upstream_error')
  }
}

export async function testProviderConnection(provider: ProviderConfig): Promise<TestResult> {
  const started = Date.now()
  if (!provider.apiKey && !provider.local) {
    return { ok: false, message: '请先填写 API 密钥', latencyMs: 0 }
  }
  if (!provider.baseUrl) {
    return { ok: false, message: '请先填写 API 地址', latencyMs: 0 }
  }
  let firstError = ''
  try {
    const result = await fetchProviderModels(provider)
    return {
      ok: true,
      message: `连接成功，共发现 ${result.total} 个模型`,
      latencyMs: Date.now() - started,
      modelCount: result.total,
      endpoint: result.triedEndpoint
    }
  } catch (error: any) {
    firstError = error?.message || String(error)
    const isAuthError = error instanceof GatewayError && error.status === 401
    if (provider.protocol !== 'openai' || isAuthError) {
      return { ok: false, message: firstError, latencyMs: Date.now() - started }
    }
  }

  // Some OpenAI-compatible services do not expose /models. Fall back to a tiny chat completion.
  const probeModel = provider.models.find((m) => m.enabled)?.id || provider.models[0]?.id
  if (!probeModel) {
    return { ok: false, message: firstError || '模型列表接口不可用，且没有可用于验证的模型', latencyMs: Date.now() - started }
  }
  const probe = await createChatCompletion(provider, probeModel, {
    model: probeModel,
    messages: [{ role: 'user', content: 'ping' }],
    max_tokens: 1,
    stream: false
  })
  const latencyMs = Date.now() - started
  if (probe.ok) {
    return { ok: true, message: `连接成功（已通过模型 ${probeModel} 验证，该服务不支持模型列表接口）`, latencyMs }
  }
  return { ok: false, message: probe.error || firstError, latencyMs }
}

/**
 * Lightweight connectivity test for a specific model: sends a minimal `max_tokens: 1`
 * chat completion request and measures round-trip latency. Works for all protocols
 * (OpenAI-compatible, Anthropic, Gemini, and Cherry Plus) regardless of the model's
 * public display toggle.
 */
export async function testModelConnection(
  provider: ProviderConfig,
  modelId: string,
  timeoutMs = 20_000
): Promise<TestResult> {
  const started = Date.now()
  const cleanId = modelId.trim()
  if (!cleanId) return { ok: false, message: '缺少模型 ID', latencyMs: 0 }
  if (provider.protocol !== 'cherry-cloud') {
    if (!provider.apiKey && !provider.local) {
      return { ok: false, message: '请先填写 API 密钥', latencyMs: 0, modelId: cleanId }
    }
    if (!provider.baseUrl) {
      return { ok: false, message: '请先填写 API 地址', latencyMs: 0, modelId: cleanId }
    }
  }
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  timer.unref?.()
  try {
    const probe = await createChatCompletion(
      provider,
      cleanId,
      {
        model: cleanId,
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 1,
        stream: false
      },
      { signal: controller.signal }
    )
    const latencyMs = Math.max(1, Date.now() - started)
    if (probe.ok) {
      return { ok: true, message: '连接成功', latencyMs, modelId: cleanId }
    }
    return {
      ok: false,
      message: timedOut ? `连接超时（${Math.round(timeoutMs / 1000)}s）` : probe.error || '连接失败',
      latencyMs,
      modelId: cleanId
    }
  } catch (error: any) {
    const latencyMs = Math.max(1, Date.now() - started)
    return {
      ok: false,
      message: timedOut ? `连接超时（${Math.round(timeoutMs / 1000)}s）` : error?.message || String(error),
      latencyMs,
      modelId: cleanId
    }
  } finally {
    clearTimeout(timer)
  }
}

export function protocolLabel(protocol: Protocol): string {
  if (protocol === 'anthropic') return 'Anthropic Messages'
  if (protocol === 'gemini') return 'Google Gemini'
  return 'OpenAI Compatible'
}
