/**
 * Anthropic Messages API compatibility layer for the gateway (`POST /v1/messages`).
 *
 * Inbound Anthropic requests are converted into the internal OpenAI Chat Completions shape so
 * every configured upstream protocol (OpenAI-compatible, Anthropic, Gemini) can serve them.
 * Upstream results (JSON or OpenAI SSE) are then converted back into Anthropic Messages
 * responses / Anthropic SSE event streams.
 */
import { randomUUID } from 'node:crypto'
import type { GatewayLog } from '../../shared/types'
import { modelMetaPayload } from '../modelMeta'
import { persist, type GatewayKeyRecord } from '../store'
import { recordGatewayLog } from './providerQuota'
import { makeLog, listGatewayModels, resolveGatewayModel, type ChatHandlerOptions, type ChatHandlerResult } from './gateway'
import { createChatCompletion, GatewayError, type Tracker } from './llm'
import { runRoutedChat } from './routing'
import { resolveRequestedChatModelId } from './modelGroups'

interface Failure {
  status: number
  json: any
}

function anthropicErrorType(status: number): string {
  if (status === 401) return 'authentication_error'
  if (status === 403) return 'permission_error'
  if (status === 404) return 'not_found_error'
  if (status === 413) return 'request_too_large'
  if (status === 429) return 'rate_limit_error'
  if (status === 503 || status === 529) return 'overloaded_error'
  if (status >= 500) return 'api_error'
  return 'invalid_request_error'
}

export function anthropicError(message: string, status = 400): Failure {
  return { status, json: { type: 'error', error: { type: anthropicErrorType(status), message } } }
}

// ---------------------------------------------------------------------------
// Anthropic request -> internal OpenAI payload
// ---------------------------------------------------------------------------

function blocksToText(content: any): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block
        if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') return block.text
        return ''
      })
      .filter(Boolean)
      .join('\n\n')
  }
  if (content == null) return ''
  return typeof content === 'object' ? JSON.stringify(content) : String(content)
}

function toolResultText(content: any): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block
        if (!block || typeof block !== 'object') return ''
        if (block.type === 'text' && typeof block.text === 'string') return block.text
        if (block.type === 'image') return '[image]'
        if (block.type === 'document') return `[document${block.title ? `: ${block.title}` : ''}]`
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  if (content == null) return ''
  return typeof content === 'object' ? JSON.stringify(content) : String(content)
}

function documentToText(block: any): string {
  const source = block?.source || {}
  const title = typeof block?.title === 'string' && block.title ? block.title : ''
  if (source.type === 'text' && typeof source.data === 'string') {
    return `<document${title ? ` title="${title}"` : ''}>\n${source.data}\n</document>`
  }
  if (source.type === 'content' && Array.isArray(source.content)) return toolResultText(source.content)
  return `[document${title ? `: ${title}` : ''} skipped: unsupported source type ${source.type || 'unknown'}]`
}

function imagePart(block: any): any | null {
  const source = block?.source || {}
  if (source.type === 'base64' && typeof source.data === 'string' && source.data) {
    return {
      type: 'image_url',
      image_url: { url: `data:${source.media_type || 'image/png'};base64,${source.data}` }
    }
  }
  if (source.type === 'url' && typeof source.url === 'string' && source.url) {
    return { type: 'image_url', image_url: { url: source.url } }
  }
  return null
}

/** Convert an Anthropic Messages request body into an OpenAI Chat Completions body. */
export function anthropicToOpenAIRequest(body: any, modelId: string): any {
  const messages: any[] = []

  const systemText = blocksToText(body.system)
  if (systemText) messages.push({ role: 'system', content: systemText })

  for (const msg of Array.isArray(body.messages) ? body.messages : []) {
    const role = msg?.role === 'assistant' ? 'assistant' : msg?.role === 'system' ? 'system' : 'user'

    if (role === 'system') {
      const text = blocksToText(msg?.content)
      if (text) messages.push({ role: 'system', content: text })
      continue
    }

    if (role === 'assistant') {
      if (typeof msg.content === 'string') {
        messages.push({ role: 'assistant', content: msg.content })
        continue
      }
      const blocks = Array.isArray(msg.content) ? msg.content : []
      const textParts: string[] = []
      const toolCalls: any[] = []
      for (const block of blocks) {
        if (typeof block === 'string') {
          if (block) textParts.push(block)
          continue
        }
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text)
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: block.id || `toolu_${randomUUID().slice(0, 20)}`,
            type: 'function',
            function: {
              name: block.name || 'tool',
              arguments: JSON.stringify(block.input ?? {})
            }
          })
        }
        // `thinking` / `redacted_thinking` blocks are intentionally dropped.
      }
      const message: any = {
        role: 'assistant',
        content: textParts.length > 0 ? textParts.join('\n') : toolCalls.length > 0 ? null : ''
      }
      if (toolCalls.length > 0) message.tool_calls = toolCalls
      messages.push(message)
      continue
    }

    // user
    if (typeof msg.content === 'string') {
      messages.push({ role: 'user', content: msg.content })
      continue
    }
    const blocks = Array.isArray(msg.content) ? msg.content : []
    const parts: any[] = []
    const toolMessages: any[] = []
    for (const block of blocks) {
      if (typeof block === 'string') {
        if (block) parts.push({ type: 'text', text: block })
        continue
      }
      if (!block || typeof block !== 'object') continue
      if (block.type === 'tool_result') {
        toolMessages.push({
          role: 'tool',
          tool_call_id: block.tool_use_id || '',
          content: toolResultText(block.content) || '(empty)'
        })
      } else if (block.type === 'text') {
        if (typeof block.text === 'string' && block.text) parts.push({ type: 'text', text: block.text })
      } else if (block.type === 'image') {
        const part = imagePart(block)
        if (part) parts.push(part)
      } else if (block.type === 'document') {
        parts.push({ type: 'text', text: documentToText(block) })
      }
      // Unknown block types (e.g. server tool results) are skipped.
    }
    // tool_result blocks must precede any accompanying user text for OpenAI-style upstreams.
    messages.push(...toolMessages)
    if (parts.length > 0) {
      const textOnly = parts.every((part) => part.type === 'text')
      messages.push({ role: 'user', content: textOnly ? parts.map((part) => part.text).join('\n') : parts })
    }
  }

  if (!messages.some((message) => message.role !== 'system')) {
    messages.push({ role: 'user', content: '' })
  }

  const maxTokens = Number(body.max_tokens ?? body.max_completion_tokens)
  const payload: any = {
    model: modelId,
    messages,
    // Omit when the client sent no limit: routing fills the resolved model's max output (or 4096).
    ...(Number.isFinite(maxTokens) && maxTokens > 0 ? { max_tokens: Math.floor(maxTokens) } : {}),
    stream: Boolean(body.stream)
  }
  if (typeof body.temperature === 'number') payload.temperature = body.temperature
  if (typeof body.top_p === 'number') payload.top_p = body.top_p
  const stop = Array.isArray(body.stop_sequences) ? body.stop_sequences : body.stop_sequences ? [body.stop_sequences] : []
  if (stop.length > 0) payload.stop = stop.slice(0, 4)

  if (Array.isArray(body.tools)) {
    const tools = body.tools
      .filter((tool: any) => tool && typeof tool === 'object' && typeof tool.name === 'string' && tool.name)
      .map((tool: any) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: typeof tool.description === 'string' ? tool.description : undefined,
          parameters:
            tool.input_schema && typeof tool.input_schema === 'object'
              ? tool.input_schema
              : { type: 'object', properties: {} }
        }
      }))
    if (tools.length > 0) {
      payload.tools = tools
      const choice = body.tool_choice
      if (choice && typeof choice === 'object') {
        if (choice.type === 'any') payload.tool_choice = 'required'
        else if (choice.type === 'auto') payload.tool_choice = 'auto'
        else if (choice.type === 'none') payload.tool_choice = 'none'
        else if (choice.type === 'tool' && typeof choice.name === 'string' && choice.name) {
          payload.tool_choice = { type: 'function', function: { name: choice.name } }
        }
      } else if (choice === 'any') {
        payload.tool_choice = 'required'
      } else if (choice === 'auto' || choice === 'none') {
        payload.tool_choice = choice
      }
    }
  }

  return payload
}

// ---------------------------------------------------------------------------
// Internal OpenAI result -> Anthropic message
// ---------------------------------------------------------------------------

function mapFinishToAnthropic(reason: unknown, hasToolUse: boolean): string {
  if (hasToolUse) return 'tool_use'
  if (reason === 'length') return 'max_tokens'
  if (reason === 'content_filter') return 'refusal'
  if (reason === 'tool_calls' || reason === 'function_call') return 'tool_use'
  return 'end_turn'
}

function parseToolInput(raw: any): Record<string, any> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      // fall through
    }
  }
  return {}
}

function makeMessageId(upstreamId: unknown): string {
  if (typeof upstreamId === 'string' && upstreamId) {
    if (upstreamId.startsWith('msg_')) return upstreamId
    const compact = upstreamId.replace(/[^a-zA-Z0-9]/g, '')
    if (compact) return `msg_${compact.slice(-24)}`
  }
  return `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`
}

function readUsage(usage: any): { inputTokens: number; outputTokens: number; cachedTokens: number } {
  const inputTokens = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? 0) || 0
  const outputTokens = Number(usage?.completion_tokens ?? usage?.output_tokens ?? 0) || 0
  const cachedRaw =
    usage?.prompt_tokens_details?.cached_tokens ??
    usage?.input_tokens_details?.cached_tokens ??
    usage?.prompt_cache_hit_tokens ??
    usage?.cached_tokens ??
    0
  const cachedTokens = Math.min(inputTokens, Math.max(0, Math.floor(Number(cachedRaw) || 0)))
  return { inputTokens, outputTokens, cachedTokens }
}

/** Convert an OpenAI chat.completion JSON into an Anthropic Messages response. */
export function openAIToAnthropicMessage(openai: any, requestedModel: string): any {
  const choice = openai?.choices?.[0] || {}
  const message = choice.message || {}
  const content: any[] = []
  const text = typeof message.content === 'string' ? message.content : blocksToText(message.content)
  if (text) content.push({ type: 'text', text })
  for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    content.push({
      type: 'tool_use',
      id: call?.id || `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
      name: call?.function?.name || 'tool',
      input: parseToolInput(call?.function?.arguments)
    })
  }
  const hasToolUse = content.some((block) => block.type === 'tool_use')
  if (content.length === 0) content.push({ type: 'text', text: '' })
  const { inputTokens, outputTokens } = readUsage(openai?.usage)
  return {
    id: makeMessageId(openai?.id),
    type: 'message',
    role: 'assistant',
    model: requestedModel,
    content,
    stop_reason: mapFinishToAnthropic(choice.finish_reason, hasToolUse),
    stop_sequence: null,
    usage: { input_tokens: inputTokens, output_tokens: outputTokens }
  }
}

/**
 * Anthropic-shaped `/v1/models` response for clients that send the `anthropic-version` header
 * (e.g. Anthropic SDK `client.models.list()`).
 */
export function buildAnthropicModelsResponse(): any {
  const now = new Date().toISOString()
  const data: any[] = []
  const seen = new Set<string>()
  for (const model of listGatewayModels()) {
    // One entry per public name: plain names only, no `group:` aliases.
    if (seen.has(model.id)) continue
    seen.add(model.id)
    data.push({
      type: 'model',
      id: model.id,
      display_name: model.providerId === 'model-group' ? `${model.providerName} / ${model.name}` : model.name,
      created_at: now,
      // Model parameters configured in "模型服务" (empty fields are omitted).
      ...modelMetaPayload(model)
    })
  }
  return {
    data,
    has_more: false,
    first_id: data[0]?.id ?? null,
    last_id: data[data.length - 1]?.id ?? null
  }
}

// ---------------------------------------------------------------------------
// Internal OpenAI SSE -> Anthropic SSE
// ---------------------------------------------------------------------------

function sseFrame(event: string, payload: any): Uint8Array {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)
}

interface BufferedToolCall {
  id?: string
  name: string
  args: string
  order: number
}

/**
 * Convert the OpenAI-style SSE stream produced by the LLM adapters into Anthropic Messages
 * streaming events. Text streams live; tool calls are buffered and flushed as complete
 * `tool_use` blocks before `message_delta` / `message_stop`.
 */
export function openAISSEToAnthropicStream(
  upstream: ReadableStream<Uint8Array>,
  requestedModel: string,
  tracker: Tracker
): ReadableStream<Uint8Array> {
  const reader = upstream.getReader()
  const decoder = new TextDecoder()
  const messageId = `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`
  let buffer = ''
  let started = false
  let finished = false
  let nextBlockIndex = 0
  let textBlockIndex: number | null = null
  let finishReason = ''
  let promptTokens = 0
  let completionTokens = 0
  let cachedTokens = 0
  let toolOrder = 0
  let framesEnqueued = 0
  const toolCalls = new Map<number, BufferedToolCall>()

  /**
   * Every event goes through `emit` so `pull` can keep reading upstream chunks until at least one
   * frame is produced. A ReadableStream pull that resolves without enqueueing can stall forever
   * when no new read request arrives in the meantime (e.g. while an upstream chunk only carries
   * `message_delta` / `usage` / `[DONE]`).
   */
  const emit = (controller: ReadableStreamDefaultController<Uint8Array>, event: string, payload: any) => {
    controller.enqueue(sseFrame(event, payload))
    framesEnqueued += 1
  }

  const ensureStarted = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (started) return
    started = true
    emit(controller, 'message_start', {
      type: 'message_start',
      message: {
        id: messageId,
        type: 'message',
        role: 'assistant',
        model: requestedModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 }
      }
    })
  }

  const openText = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    ensureStarted(controller)
    if (textBlockIndex !== null) return
    textBlockIndex = nextBlockIndex++
    emit(controller, 'content_block_start', {
      type: 'content_block_start',
      index: textBlockIndex,
      content_block: { type: 'text', text: '' }
    })
  }

  const closeText = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (textBlockIndex === null) return
    emit(controller, 'content_block_stop', { type: 'content_block_stop', index: textBlockIndex })
    textBlockIndex = null
  }

  const finalize = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (finished) return
    finished = true
    ensureStarted(controller)
    closeText(controller)
    for (const tool of [...toolCalls.values()].sort((a, b) => a.order - b.order)) {
      const index = nextBlockIndex++
      emit(controller, 'content_block_start', {
        type: 'content_block_start',
        index,
        content_block: {
          type: 'tool_use',
          id: tool.id || `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
          name: tool.name || 'tool',
          input: {}
        }
      })
      if (tool.args) {
        emit(controller, 'content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: tool.args }
        })
      }
      emit(controller, 'content_block_stop', { type: 'content_block_stop', index })
    }
    const stopReason = mapFinishToAnthropic(finishReason, toolCalls.size > 0)
    tracker.usage = { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, cachedTokens, cacheWriteTokens: 0, reasoningTokens: 0 }
    emit(controller, 'message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: {
        output_tokens: completionTokens,
        ...(promptTokens > 0 ? { input_tokens: promptTokens } : {})
      }
    })
    emit(controller, 'message_stop', { type: 'message_stop' })
  }

  const handleData = (controller: ReadableStreamDefaultController<Uint8Array>, dataStr: string) => {
    if (!dataStr || dataStr === '[DONE]' || finished) return
    let json: any
    try {
      json = JSON.parse(dataStr)
    } catch {
      return
    }
    if (json?.error) {
      const message = json.error?.message || json.error || '上游流式响应返回错误'
      tracker.error = String(message)
      finished = true
      emit(controller, 'error', { type: 'error', error: { type: 'api_error', message: tracker.error } })
      return
    }
    if (json?.usage) {
      const usage = readUsage(json.usage)
      promptTokens = usage.inputTokens
      completionTokens = usage.outputTokens
      cachedTokens = usage.cachedTokens
    }
    const choice = json?.choices?.[0]
    if (!choice) return
    const delta = choice.delta || {}

    if (typeof delta.content === 'string' && delta.content) {
      openText(controller)
      tracker.preview += delta.content
      emit(controller, 'content_block_delta', {
        type: 'content_block_delta',
        index: textBlockIndex,
        delta: { type: 'text_delta', text: delta.content }
      })
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const key = Number.isFinite(call?.index) ? Number(call.index) : 0
        let tool = toolCalls.get(key)
        if (!tool) {
          tool = { id: call?.id, name: call?.function?.name || '', args: '', order: toolOrder++ }
          toolCalls.set(key, tool)
        } else {
          if (call?.id && !tool.id) tool.id = call.id
          if (call?.function?.name && !tool.name) tool.name = call.function.name
        }
        if (typeof call?.function?.arguments === 'string') tool.args += call.function.arguments
      }
    }

    if (choice.finish_reason) finishReason = String(choice.finish_reason)
  }

  const processBuffer = (controller: ReadableStreamDefaultController<Uint8Array>, flush: boolean) => {
    let index: number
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
        // Keep reading until at least one event is emitted (or the upstream ends / errors);
        // returning from pull without enqueueing can deadlock ReadableStream backpressure.
        const target = framesEnqueued
        while (framesEnqueued === target && !finished) {
          const { done, value } = await reader.read()
          if (done) {
            buffer += decoder.decode()
            processBuffer(controller, true)
            if (!finished) finalize(controller)
            controller.close()
            return
          }
          buffer += decoder.decode(value, { stream: true })
          processBuffer(controller, false)
        }
        if (finished) {
          // An upstream error was already reported as an Anthropic `error` event.
          void reader.cancel().catch(() => undefined)
          controller.close()
        }
      } catch (error: any) {
        tracker.error = error?.message || '流式响应中断'
        if (!finished) {
          finished = true
          try {
            controller.enqueue(sseFrame('error', { type: 'error', error: { type: 'api_error', message: tracker.error } }))
          } catch {
            // stream already closed
          }
        }
        try {
          controller.close()
        } catch {
          // ignore
        }
      }
    },
    cancel(reason) {
      return reader.cancel(reason).catch(() => undefined)
    }
  })
}

// ---------------------------------------------------------------------------
// Token counting (approximate, local only)
// ---------------------------------------------------------------------------

function estimateTokens(value: unknown): number {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  let ascii = 0
  let other = 0
  for (const char of text) {
    if (char.codePointAt(0)! < 128) ascii += 1
    else other += 1
  }
  return Math.max(1, Math.ceil(ascii / 4 + other * 0.6))
}

/** Approximate Anthropic's `/v1/messages/count_tokens` response without calling any upstream. */
export function handleAnthropicCountTokens(body: any): Failure {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return anthropicError('请求体必须是 JSON 对象', 400)
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return anthropicError('messages 必须是非空数组', 400)
  }
  const internal = anthropicToOpenAIRequest({ ...body, stream: false }, typeof body.model === 'string' && body.model ? body.model : 'unknown')
  // Add a small per-message framing overhead similar to other gateways' estimators.
  const inputTokens =
    estimateTokens({
      system: internal.messages.find((message: any) => message.role === 'system')?.content,
      messages: internal.messages,
      tools: internal.tools
    }) + body.messages.length * 3
  return { status: 200, json: { input_tokens: inputTokens } }
}

// ---------------------------------------------------------------------------
// Request handler (logging + gateway integration)
// ---------------------------------------------------------------------------

function loggedStream(upstream: ReadableStream<Uint8Array>, finish: () => void): ReadableStream<Uint8Array> {
  const reader = upstream.getReader()
  let completed = false
  const complete = () => {
    if (completed) return
    completed = true
    finish()
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          complete()
          controller.close()
          return
        }
        controller.enqueue(value)
      } catch (error) {
        complete()
        controller.error(error)
      }
    },
    cancel(reason) {
      complete()
      return reader.cancel(reason).catch(() => undefined)
    }
  })
}

export async function handleAnthropicMessagesRequest(options: ChatHandlerOptions): Promise<ChatHandlerResult> {
  const { body, signal, key } = options
  const started = Date.now()
  const keyName = key?.name || options.keyName || 'Playground'
  const streamRequested = Boolean(body?.stream)
  let logWritten = false

  const finalizeLog = (partial: Partial<GatewayLog>) => {
    if (logWritten) return
    logWritten = true
    if (body?.model) {
      const entry = makeLog({
        api: 'anthropic',
        keyId: key?.id,
        keyName,
        modelRequested: typeof body.model === 'string' ? body.model : String(body.model),
        stream: streamRequested,
        durationMs: Date.now() - started,
        ...partial
      })
      recordGatewayLog(entry)
      if (key) {
        key.requestCount = (key.requestCount || 0) + 1
        key.lastUsedAt = entry.ts
      }
      persist()
    }
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return anthropicError('请求体必须是 JSON 对象', 400)
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return anthropicError('messages 必须是非空数组', 400)
  }

  let initialModelId: string
  try {
    initialModelId = resolveRequestedChatModelId(body.model)
  } catch (error) {
    const status = error instanceof GatewayError ? error.status : 400
    const failure = anthropicError(error instanceof Error ? error.message : '请求无效', status)
    finalizeLog({ status: 'error', httpStatus: failure.status, error: failure.json.error.message })
    return failure
  }

  const internalBody = anthropicToOpenAIRequest(body, initialModelId)
  const routed = await runRoutedChat(body.model, internalBody, signal, { defaultMaxTokens: 4096 })
  if (routed.resolutionError || !routed.result) {
    const status = routed.resolutionError instanceof GatewayError ? routed.resolutionError.status : 400
    const failure = anthropicError(routed.resolutionError?.message || '上游服务请求失败', status)
    finalizeLog({
      status: 'error',
      httpStatus: failure.status,
      error: failure.json.error.message,
      ...(routed.alias ? { alias: routed.alias } : {}),
      ...(routed.modelGroup ? { modelGroup: routed.modelGroup } : {})
    })
    return failure
  }
  const provider = routed.provider!
  const model = routed.model!
  const result = routed.result
  const baseLog = {
    providerId: provider.id,
    providerName: provider.name,
    protocol: provider.protocol,
    modelResolved: model.id,
    ...(routed.attempts > 1 ? { attempts: routed.attempts } : {}),
    ...(routed.fallbackUsed ? { fallbackUsed: true } : {}),
    ...(routed.alias ? { alias: routed.alias } : {}),
    ...(routed.modelGroup ? { modelGroup: routed.modelGroup } : {})
  }

  if (!result.ok) {
    const upstreamStatus = result.status
    const status =
      upstreamStatus === 429 ? 429 : upstreamStatus === 404 ? 404 : upstreamStatus === 400 || upstreamStatus === 413 || upstreamStatus === 422 ? 400 : 502
    const errorText = routed.errors.length > 1 ? routed.errors.slice(-6).join('；').slice(0, 800) : result.error
    const failure = anthropicError(errorText || '上游服务请求失败', status)
    finalizeLog({ ...baseLog, status: 'error', httpStatus: status, error: errorText })
    return failure
  }

  if (streamRequested && result.stream) {
    const tracker = result.tracker!
    const anthropicStream = openAISSEToAnthropicStream(result.stream, String(body.model), tracker)
    const logged = loggedStream(anthropicStream, () => {
      const failed = Boolean(tracker.error) && !tracker.preview
      finalizeLog({
        ...baseLog,
        status: failed ? 'error' : 'success',
        httpStatus: 200,
        stream: true,
        promptTokens: tracker.usage.promptTokens,
        completionTokens: tracker.usage.completionTokens,
        totalTokens: tracker.usage.totalTokens,
        cachedTokens: tracker.usage.cachedTokens || 0,
        cacheWriteTokens: tracker.usage.cacheWriteTokens || 0,
        reasoningTokens: tracker.usage.reasoningTokens || 0,
        ...(tracker.ttftMs !== undefined ? { ttftMs: tracker.ttftMs } : {}),
        ...(tracker.thinkMs !== undefined ? { thinkMs: tracker.thinkMs } : {}),
        preview: tracker.preview ? tracker.preview.slice(0, 500) : undefined,
        error: tracker.error || undefined
      })
    })
    return {
      status: 200,
      stream: logged,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      }
    }
  }

  if (result.json) {
    const message = openAIToAnthropicMessage(result.json, String(body.model))
    const usage = result.tracker?.usage
    finalizeLog({
      ...baseLog,
      status: 'success',
      httpStatus: 200,
      stream: false,
      promptTokens: usage?.promptTokens || 0,
      completionTokens: usage?.completionTokens || 0,
      totalTokens: usage?.totalTokens || 0,
      cachedTokens: usage?.cachedTokens || 0,
      cacheWriteTokens: usage?.cacheWriteTokens || 0,
      reasoningTokens: usage?.reasoningTokens || 0,
      preview: result.tracker?.preview || undefined
    })
    return { status: 200, json: message }
  }

  finalizeLog({ ...baseLog, status: 'error', httpStatus: 502, error: '上游未返回内容' })
  return anthropicError('上游未返回内容', 502)
}