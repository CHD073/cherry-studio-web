/**
 * OpenAI Responses API compatibility (`POST /v1/responses`).
 *
 * Inbound Responses requests (`instructions`, `input` string/message/function_call items,
 * `tools`, `max_output_tokens`) are converted to the internal Chat Completions shape and routed
 * through the same retry / fallback pipeline as chat requests. Results are converted back to
 * Responses objects / Responses SSE events (text + function_call output items).
 */
import { randomUUID } from 'node:crypto'
import type { GatewayLog } from '../../shared/types'
import { persist } from '../store'
import { recordGatewayLog } from './providerQuota'
import { makeLog, openaiError, resolveGatewayModel, type ChatHandlerOptions, type ChatHandlerResult } from './gateway'
import { GatewayError, type Tracker } from './llm'
import { runRoutedChat } from './routing'
import { resolveRequestedChatModelId } from './modelGroups'

function randomHex(length: number): string {
  return randomUUID().replace(/-/g, '').slice(0, length)
}

function errorText(content: any): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object') {
          if (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') return String(part.text ?? '')
          if (typeof part.text === 'string') return part.text
          if (part.type === 'refusal') return String(part.refusal ?? '')
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text
  return ''
}

/** Convert a Responses API request body into an OpenAI Chat Completions body. */
export function responsesToOpenAIRequest(body: any, modelId: string): any {
  const messages: any[] = []
  const instructions = typeof body.instructions === 'string' ? body.instructions.trim() : ''
  if (instructions) messages.push({ role: 'system', content: instructions })
  const items: any[] = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : Array.isArray(body.input) ? body.input : []

  for (const item of items) {
    if (typeof item === 'string') {
      messages.push({ role: 'user', content: item })
      continue
    }
    if (!item || typeof item !== 'object') continue
    if (item.type === 'function_call') {
      const call = {
        id: item.call_id || item.id || `call_${randomHex(12)}`,
        type: 'function',
        function: {
          name: item.name || 'tool',
          arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {})
        }
      }
      const last = messages[messages.length - 1]
      if (last && last.role === 'assistant' && Array.isArray(last.tool_calls)) last.tool_calls.push(call)
      else messages.push({ role: 'assistant', content: null, tool_calls: [call] })
      continue
    }
    if (item.type === 'function_call_output') {
      messages.push({
        role: 'tool',
        tool_call_id: item.call_id || '',
        content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '')
      })
      continue
    }
    if (item.type === 'message' || typeof item.role === 'string') {
      const role = item.role === 'assistant' ? 'assistant' : item.role === 'system' || item.role === 'developer' ? 'system' : 'user'
      const text = errorText(item.content)
      if (role === 'system') {
        if (text) messages.push({ role: 'system', content: text })
      } else if (role === 'assistant') {
        messages.push({ role: 'assistant', content: text })
      } else {
        messages.push({ role: 'user', content: text })
      }
    }
    // reasoning / item_reference and other non-message items are intentionally skipped.
  }
  if (!messages.some((message) => message.role !== 'system')) messages.push({ role: 'user', content: '' })

  const maxOut = Number(body.max_output_tokens ?? body.max_tokens)
  const payload: any = {
    model: modelId,
    messages,
    // Omit when the client sent no limit: routing fills the resolved model's max output (or 4096).
    ...(Number.isFinite(maxOut) && maxOut > 0 ? { max_tokens: Math.floor(maxOut) } : {}),
    stream: Boolean(body.stream)
  }
  if (typeof body.temperature === 'number') payload.temperature = body.temperature
  if (typeof body.top_p === 'number') payload.top_p = body.top_p
  if (Array.isArray(body.tools)) {
    const tools = body.tools
      .map((tool: any) => {
        if (tool?.type === 'function' && typeof tool.name === 'string' && tool.name) {
          return {
            type: 'function',
            function: {
              name: tool.name,
              description: typeof tool.description === 'string' ? tool.description : undefined,
              parameters: tool.parameters && typeof tool.parameters === 'object' ? tool.parameters : { type: 'object', properties: {} }
            }
          }
        }
        if (tool?.type === 'function' && typeof tool?.function?.name === 'string') {
          return {
            type: 'function',
            function: {
              name: tool.function.name,
              description: tool.function.description,
              parameters: tool.function.parameters || { type: 'object', properties: {} }
            }
          }
        }
        return null
      })
      .filter(Boolean)
    if (tools.length > 0) {
      payload.tools = tools
      const choice = body.tool_choice
      if (typeof choice === 'string' && ['auto', 'none', 'required'].includes(choice)) payload.tool_choice = choice
      else if (choice && typeof choice === 'object') {
        if (choice.type === 'function' && typeof choice.name === 'string') payload.tool_choice = { type: 'function', function: { name: choice.name } }
        else if (choice.type === 'function' && typeof choice.function?.name === 'string') payload.tool_choice = { type: 'function', function: { name: choice.function.name } }
      }
    }
  }
  return payload
}

function responsesUsage(usage: any): any {
  const input = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? 0) || 0
  const output = Number(usage?.completion_tokens ?? usage?.output_tokens ?? 0) || 0
  const cachedRaw =
    usage?.prompt_tokens_details?.cached_tokens ??
    usage?.input_tokens_details?.cached_tokens ??
    usage?.prompt_cache_hit_tokens ??
    0
  const cached = Math.min(input, Math.max(0, Math.floor(Number(cachedRaw) || 0)))
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: Number(usage?.total_tokens ?? input + output) || input + output,
    input_tokens_details: { cached_tokens: cached },
    output_tokens_details: { reasoning_tokens: 0 }
  }
}

function responseBase(id: string, model: string, createdAt: number, status: string, output: any[], usage: any): any {
  return {
    id,
    object: 'response',
    created_at: createdAt,
    status,
    error: null,
    incomplete_details: null,
    instructions: null,
    model,
    output,
    parallel_tool_calls: true,
    tool_choice: 'auto',
    tools: [],
    usage,
    temperature: 1.0,
    top_p: 1.0,
    max_output_tokens: null,
    previous_response_id: null,
    store: false,
    metadata: {}
  }
}

/** Convert an OpenAI chat.completion JSON into a Responses API response object. */
export function openAIToResponsesObject(openai: any, requestedModel: string): any {
  const choice = openai?.choices?.[0] || {}
  const message = choice.message || {}
  const output: any[] = []
  const text = typeof message.content === 'string' ? message.content : ''
  const toolCalls: any[] = Array.isArray(message.tool_calls) ? message.tool_calls : []
  if (text || toolCalls.length === 0) {
    output.push({
      type: 'message',
      id: `msg_${randomHex(24)}`,
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }]
    })
  }
  for (const call of toolCalls) {
    output.push({
      type: 'function_call',
      id: `fc_${randomHex(24)}`,
      call_id: call?.id || `call_${randomHex(12)}`,
      name: call?.function?.name || 'tool',
      arguments: typeof call?.function?.arguments === 'string' ? call.function.arguments : JSON.stringify(call?.function?.arguments ?? {}),
      status: 'completed'
    })
  }
  return responseBase(`resp_${randomHex(24)}`, requestedModel, Math.floor(Date.now() / 1000), 'completed', output, responsesUsage(openai?.usage))
}

interface BufferedToolCall {
  callId: string
  name: string
  args: string
  order: number
}

/**
 * Convert the internal OpenAI-style SSE stream into Responses API streaming events
 * (`response.created`, `response.output_item.added`, deltas / done events, `response.completed`).
 */
export function openAISSEToResponsesStream(upstream: ReadableStream<Uint8Array>, requestedModel: string, tracker: Tracker): ReadableStream<Uint8Array> {
  const reader = upstream.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const responseId = `resp_${randomHex(24)}`
  const createdAt = Math.floor(Date.now() / 1000)
  const msgItemId = `msg_${randomHex(24)}`
  let buffer = ''
  let started = false
  let finished = false
  let sequence = 0
  let text = ''
  let textOpen = false
  let textClosed = false
  let outputIndexNext = 0
  let finishReason = ''
  let promptTokens = 0
  let completionTokens = 0
  let cachedTokens = 0
  let toolOrder = 0
  let framesEnqueued = 0
  const toolCalls = new Map<number, BufferedToolCall>()
  const finalOutput: any[] = []

  const emit = (controller: ReadableStreamDefaultController<Uint8Array>, event: string, payload: Record<string, unknown>) => {
    controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify({ ...payload, sequence_number: sequence++ })}\n\n`))
    framesEnqueued += 1
  }

  const ensureStarted = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (started) return
    started = true
    emit(controller, 'response.created', {
      type: 'response.created',
      response: responseBase(responseId, requestedModel, createdAt, 'in_progress', [], responsesUsage(null))
    })
  }

  const openTextItem = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    ensureStarted(controller)
    if (textOpen) return
    textOpen = true
    emit(controller, 'response.output_item.added', {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'message', id: msgItemId, status: 'in_progress', role: 'assistant', content: [] }
    })
    emit(controller, 'response.content_part.added', {
      type: 'response.content_part.added',
      item_id: msgItemId,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] }
    })
  }

  const closeTextItem = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (!textOpen || textClosed) return
    textClosed = true
    finalOutput.push({
      type: 'message',
      id: msgItemId,
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }]
    })
    emit(controller, 'response.output_text.done', {
      type: 'response.output_text.done',
      item_id: msgItemId,
      output_index: 0,
      content_index: 0,
      text
    })
    emit(controller, 'response.content_part.done', {
      type: 'response.content_part.done',
      item_id: msgItemId,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text, annotations: [] }
    })
    emit(controller, 'response.output_item.done', {
      type: 'response.output_item.done',
      output_index: 0,
      item: finalOutput[finalOutput.length - 1]
    })
    outputIndexNext = 1
  }

  const finalize = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (finished) return
    finished = true
    ensureStarted(controller)
    if (textOpen) closeTextItem(controller)
    else if (outputIndexNext === 0 && toolCalls.size === 0) {
      // Guarantee at least one message item for empty responses.
      openTextItem(controller)
      closeTextItem(controller)
    }
    for (const tool of [...toolCalls.values()].sort((a, b) => a.order - b.order)) {
      const outputIndex = outputIndexNext++
      const itemId = `fc_${randomHex(24)}`
      emit(controller, 'response.output_item.added', {
        type: 'response.output_item.added',
        output_index: outputIndex,
        item: { type: 'function_call', id: itemId, call_id: tool.callId, name: tool.name, arguments: '', status: 'in_progress' }
      })
      if (tool.args) {
        emit(controller, 'response.function_call_arguments.delta', {
          type: 'response.function_call_arguments.delta',
          item_id: itemId,
          output_index: outputIndex,
          delta: tool.args
        })
      }
      emit(controller, 'response.function_call_arguments.done', {
        type: 'response.function_call_arguments.done',
        item_id: itemId,
        output_index: outputIndex,
        arguments: tool.args
      })
      const doneItem = { type: 'function_call', id: itemId, call_id: tool.callId, name: tool.name, arguments: tool.args, status: 'completed' }
      finalOutput.push(doneItem)
      emit(controller, 'response.output_item.done', { type: 'response.output_item.done', output_index: outputIndex, item: doneItem })
    }
    tracker.usage = { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, cachedTokens, cacheWriteTokens: 0, reasoningTokens: 0 }
    const usage = responsesUsage({ prompt_tokens: promptTokens, completion_tokens: completionTokens, prompt_tokens_details: { cached_tokens: cachedTokens } })
    emit(controller, 'response.completed', {
      type: 'response.completed',
      response: responseBase(responseId, requestedModel, createdAt, 'completed', finalOutput, usage)
    })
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
      emit(controller, 'error', { type: 'error', code: 'server_error', message: tracker.error, param: null })
      return
    }
    if (json?.usage) {
      const usage = responsesUsage(json.usage)
      promptTokens = usage.input_tokens
      completionTokens = usage.output_tokens
      cachedTokens = usage.input_tokens_details?.cached_tokens || 0
    }
    const choice = json?.choices?.[0]
    if (!choice) return
    const delta = choice.delta || {}
    if (typeof delta.content === 'string' && delta.content) {
      openTextItem(controller)
      text += delta.content
      tracker.preview += delta.content
      emit(controller, 'response.output_text.delta', {
        type: 'response.output_text.delta',
        item_id: msgItemId,
        output_index: 0,
        content_index: 0,
        delta: delta.content
      })
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const key = Number.isFinite(call?.index) ? Number(call.index) : 0
        let tool = toolCalls.get(key)
        if (!tool) {
          tool = { callId: call?.id || `call_${randomHex(12)}`, name: call?.function?.name || 'tool', args: '', order: toolOrder++ }
          toolCalls.set(key, tool)
        } else {
          if (call?.id && !tool.callId.startsWith('call_')) tool.callId = call.id
          if (call?.function?.name && (!tool.name || tool.name === 'tool')) tool.name = call.function.name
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

  void finishReason
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        // Keep reading until at least one event is emitted so backpressure can never stall the stream.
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
          void reader.cancel().catch(() => undefined)
          controller.close()
        }
      } catch (error: any) {
        tracker.error = error?.message || '流式响应中断'
        if (!finished) {
          finished = true
          try {
            emit(controller, 'error', { type: 'error', code: 'server_error', message: tracker.error, param: null })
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

export async function handleResponsesRequest(options: ChatHandlerOptions): Promise<ChatHandlerResult> {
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
        api: 'responses',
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
    return openaiError('请求体必须是 JSON 对象', 400, 'invalid_request')
  }
  const hasInput = typeof body.input === 'string' ? body.input.length > 0 : Array.isArray(body.input) && body.input.length > 0
  if (!hasInput) {
    finalizeLog({ status: 'error', httpStatus: 400, error: 'input 必须是非空字符串或数组' })
    return openaiError('input 必须是非空字符串或数组', 400, 'invalid_request')
  }

  let initialModelId: string
  try {
    initialModelId = resolveRequestedChatModelId(body.model)
  } catch (error) {
    const failure = error instanceof GatewayError
      ? openaiError(error.message, error.status, error.code)
      : openaiError(error instanceof Error ? error.message : '请求无效', 400, 'invalid_request')
    finalizeLog({ status: 'error', httpStatus: failure.status, error: failure.json.error.message })
    return failure
  }

  const internalBody = responsesToOpenAIRequest(body, initialModelId)
  const routed = await runRoutedChat(body.model, internalBody, signal, { defaultMaxTokens: 4096 })
  if (routed.resolutionError || !routed.result) {
    const failure = routed.resolutionError
      ? openaiError(routed.resolutionError.message, routed.resolutionError.status, routed.resolutionError.code)
      : openaiError('上游服务请求失败', 502, 'upstream_error')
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
    const status = upstreamStatus === 400 || upstreamStatus === 404 || upstreamStatus === 413 || upstreamStatus === 422 ? 400 : upstreamStatus === 429 ? 429 : 502
    const errorMessage = routed.errors.length > 1 ? routed.errors.slice(-6).join('；').slice(0, 800) : result.error
    const failure = openaiError(errorMessage || '上游服务请求失败', status, upstreamStatus === 429 ? 'rate_limit_exceeded' : 'upstream_error')
    finalizeLog({ ...baseLog, status: 'error', httpStatus: status, error: errorMessage })
    return failure
  }

  if (streamRequested && result.stream) {
    const tracker = result.tracker!
    const responsesStream = openAISSEToResponsesStream(result.stream, String(body.model), tracker)
    const logged = loggedStream(responsesStream, () => {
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
    const response = openAIToResponsesObject(result.json, String(body.model))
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
    return { status: 200, json: response }
  }

  finalizeLog({ ...baseLog, status: 'error', httpStatus: 502, error: '上游未返回内容' })
  return openaiError('上游未返回内容', 502, 'upstream_error')
}