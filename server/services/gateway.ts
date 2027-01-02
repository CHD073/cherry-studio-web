import type { GatewayKeyInfo, GatewayLog, GatewayModel, ModelAlias, ModelConfig, ProviderConfig } from '../../shared/types'
import { modelMetaPayload } from '../modelMeta'
import { newId, sha256 } from '../security'
import { getKeyUsage, getState, persist, type GatewayKeyRecord } from '../store'
import { resolveModelGroupAdvertisedMeta } from './modelGroups'
import { getProviderQuotaBlock, recordGatewayLog } from './providerQuota'
import { listRealGatewayModels, resolveRealModel } from './realModels'
import {
  callOpenAIJson,
  callOpenAISpeech,
  callOpenAITranscription,
  createChatCompletion,
  createEmbeddings,
  GatewayError
} from './llm'
import { runRoutedChat } from './routing'

/** Public (secret-free) view of a gateway key, shared by the API gateway and MCP gateway admin APIs. */
export function toPublicKeyInfo(key: GatewayKeyRecord): GatewayKeyInfo {
  return {
    id: key.id,
    name: key.name,
    prefix: key.prefix,
    enabled: key.enabled,
    createdAt: key.createdAt,
    lastUsedAt: key.lastUsedAt || null,
    requestCount: key.requestCount || 0,
    mcpAccess: key.mcpAccess || 'all',
    mcpTools: Array.isArray(key.mcpTools) ? key.mcpTools : null,
    ...(key.limits && (key.limits.dailyRequests || key.limits.monthlyTokens) ? { limits: key.limits } : {}),
    rotatedAt: key.rotatedAt || null,
    copyable: Boolean(key.keyEnc),
    quotaUsage: (() => {
      const usage = getKeyUsage(key.id)
      return { day: usage.day, month: usage.month, dayRequests: usage.dayRequests, monthTokens: usage.monthTokens }
    })(),
    mcpRequestCount: key.mcpRequestCount || 0,
    mcpLastUsedAt: key.mcpLastUsedAt || null
  }
}

export interface GatewayErrorResponse {
  status: number
  json: { error: { message: string; type: string; param: null; code: string } }
}

export function openaiError(message: string, status = 400, code = 'invalid_request_error'): GatewayErrorResponse {
  const type =
    status === 401
      ? 'authentication_error'
      : status === 404
        ? 'not_found_error'
        : status === 429
          ? 'rate_limit_error'
          : status >= 500
            ? 'server_error'
            : 'invalid_request_error'
  return { status, json: { error: { message, type, param: null, code } } }
}

export function errorBody(error: unknown): { status: number; json: any } {
  if (error instanceof GatewayError) return { status: error.status, json: openaiError(error.message, error.status, error.code).json }
  return { status: 500, json: openaiError(error instanceof Error ? error.message : 'Internal error', 500, 'internal_error').json }
}

/**
 * Models exposed to clients: publicly displayed models (`provider.enabled && model.enabled`)
 * plus enabled model groups. An enabled model group shadows a single model with the same plain name.
 */
export function listGatewayModels(): GatewayModel[] {
  const state = getState()
  const enabledGroups = state.modelGroups.filter((group) => group.enabled)
  const groupNames = new Set(enabledGroups.map((group) => group.name))
  const models: GatewayModel[] = []
  for (const model of listRealGatewayModels({ onlyPublic: true })) {
    if (groupNames.has(model.id)) continue
    models.push(model)
  }
  for (const group of enabledGroups) {
    if (!group.members.some((member) => member.enabled)) continue
    models.push({
      id: group.name,
      qualified: group.name,
      providerId: 'model-group',
      providerName: '模型路由组',
      name: group.name,
      shared: false,
      kind: 'group',
      // No metadata of its own: advertise the first currently available member's settings.
      ...modelMetaPayload(resolveModelGroupAdvertisedMeta(group))
    })
  }
  return models
}

/** Find an alias record by the exact requested model name. */
export function findAliasForRequest(requested: unknown): ModelAlias | null {
  const wanted = typeof requested === 'string' ? requested.trim() : ''
  if (!wanted) return null
  return getState().governance.aliases.find((item) => item.alias === wanted) || null
}

/**
 * Resolve a client-requested model name for non-chat endpoints and single-model chat:
 * alias → model group check → publicly displayed single model (`provider.enabled && model.enabled`).
 * Model groups are chat-only: an enabled group (or the legacy `group:<name>` form) returns a
 * clear error here; when a group is disabled a same-name publicly displayed single model takes over.
 */
export function resolveGatewayModel(requested: unknown, options: { skipAliases?: boolean } = {}): { provider: ProviderConfig; model: ModelConfig } {
  const state = getState()
  if (typeof requested !== 'string' || !requested.trim()) {
    throw new GatewayError('缺少 model 参数', 400, 'invalid_request')
  }
  const wanted = requested.trim()
  if (!options.skipAliases) {
    const alias = state.governance.aliases.find((item) => item.alias === wanted)
    if (alias) {
      try {
        return resolveGatewayModel(alias.target, { skipAliases: true })
      } catch (error) {
        throw new GatewayError(
          `模型别名「${wanted}」指向的模型不可用：${error instanceof Error ? error.message : String(error)}`,
          404,
          'model_not_found'
        )
      }
    }
  }

  const explicitGroup = wanted.startsWith('group:')
  const groupName = explicitGroup ? wanted.slice('group:'.length) : wanted
  const group = groupName ? state.modelGroups.find((item) => item.name === groupName) : undefined
  if (group && (group.enabled || explicitGroup)) {
    if (!group.enabled) throw new GatewayError(`模型路由组「${group.name}」已停用`, 404, 'model_not_found')
    throw new GatewayError(
      `模型路由组「${group.name}」仅支持对话接口（/v1/chat/completions、/v1/messages、/v1/responses），不能用于 Embeddings / 图像 / 语音 / Rerank 等接口`,
      400,
      'invalid_request'
    )
  }

  try {
    return resolveRealModel(wanted, { requirePublic: true })
  } catch (error) {
    if (group) throw new GatewayError(`模型路由组「${group.name}」已停用`, 404, 'model_not_found')
    throw error
  }
}

export type AuthResult = { ok: true; key: GatewayKeyRecord } | { ok: false; status: number; message: string }

export function authenticateGatewayKey(token: string | undefined | null): AuthResult {
  const state = getState()
  if (!state.gateway.enabled) return { ok: false, status: 503, message: 'API 网关当前已停用' }
  if (!token) return { ok: false, status: 401, message: '缺少 API 密钥。请在请求头中添加 Authorization: Bearer <你的网关密钥>' }
  const hash = sha256(token.trim())
  const key = state.gateway.keys.find((k) => k.keyHash === hash)
  if (!key) return { ok: false, status: 401, message: 'API 密钥无效' }
  if (!key.enabled) return { ok: false, status: 403, message: '该 API 密钥已被停用' }
  // Per-key quotas are checked before handling the request; counters live in the usage aggregator.
  const usage = getKeyUsage(key.id)
  if (key.limits?.dailyRequests && usage.dayRequests >= key.limits.dailyRequests) {
    return { ok: false, status: 429, message: `该 API 密钥今日请求次数已达配额上限（${key.limits.dailyRequests} 次/天），请等待次日重置或调整密钥配额` }
  }
  if (key.limits?.monthlyTokens && usage.monthTokens >= key.limits.monthlyTokens) {
    return { ok: false, status: 429, message: `该 API 密钥本月 Token 用量已达配额上限（${key.limits.monthlyTokens} tokens/月），请等待次月重置或调整密钥配额` }
  }
  return { ok: true, key }
}

export function makeLog(partial: Partial<GatewayLog>): GatewayLog {
  return {
    id: newId('log'),
    ts: new Date().toISOString(),
    keyName: 'Playground',
    modelRequested: '',
    status: 'success',
    httpStatus: 200,
    durationMs: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    stream: false,
    ...partial
  }
}

export interface ChatHandlerOptions {
  body: any
  signal?: AbortSignal
  keyName?: string
  key?: GatewayKeyRecord
  responseFormat?: boolean
}

export interface ChatHandlerResult {
  status: number
  json?: any
  stream?: ReadableStream<Uint8Array>
  headers?: Record<string, string>
}

export async function handleChatRequest(options: ChatHandlerOptions): Promise<ChatHandlerResult> {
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
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return openaiError('messages 必须是非空数组', 400, 'invalid_request')
  }

  const routed = await runRoutedChat(body.model, { ...body }, signal)
  if (routed.resolutionError || !routed.result) {
    const failure = errorBody(routed.resolutionError || new GatewayError('上游服务请求失败', 502, 'upstream_error'))
    finalizeLog({
      status: 'error',
      httpStatus: failure.status,
      error: failure.json?.error?.message,
      ...(routed.alias ? { alias: routed.alias } : {}),
      ...(routed.modelGroup ? { modelGroup: routed.modelGroup } : {}),
      ...(routed.attempts > 0 ? { attempts: routed.attempts } : {}),
      ...(routed.fallbackUsed ? { fallbackUsed: true } : {})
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
    const errorText = routed.errors.length > 1 ? routed.errors.slice(-6).join('；').slice(0, 800) : result.error
    const failureCode = result.code === 'provider_quota_exceeded' ? 'provider_quota_exceeded' : upstreamStatus === 429 ? 'rate_limit_exceeded' : 'upstream_error'
    const failure = openaiError(errorText || '上游服务请求失败', status, failureCode)
    finalizeLog({ ...baseLog, status: 'error', httpStatus: status, error: errorText })
    return failure
  }

  if (streamRequested && result.stream) {
    const tracker = result.tracker!
    const reader = result.stream.getReader()
    let logged = false
    const finish = () => {
      if (logged) return
      logged = true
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
    }
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read()
          if (done) {
            finish()
            controller.close()
            return
          }
          controller.enqueue(value)
        } catch (error) {
          finish()
          controller.error(error)
        }
      },
      cancel(reason) {
        finish()
        return reader.cancel(reason).catch(() => undefined)
      }
    })
    return {
      status: 200,
      stream,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      }
    }
  }

  if (result.json) {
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
    return { status: 200, json: result.json }
  }

  finalizeLog({ ...baseLog, status: 'error', httpStatus: 502, error: '上游未返回内容' })
  return openaiError('上游未返回内容', 502, 'upstream_error')
}

export function buildModelsResponse() {
  const models = listGatewayModels()
  const now = Math.floor(Date.now() / 1000)
  const seen = new Set<string>()
  const data: any[] = []
  for (const model of models) {
    // One entry per public name: plain names only, no `group:` aliases.
    if (seen.has(model.id)) continue
    seen.add(model.id)
    data.push({
      id: model.id,
      object: 'model',
      created: now,
      owned_by: model.providerId,
      ...(model.providerId === 'model-group' ? { provider_name: model.providerName } : {}),
      // Model parameters configured in "模型服务" (empty fields are omitted).
      ...modelMetaPayload(model)
    })
  }
  return { object: 'list', data }
}

export interface EmbeddingsHandlerOptions {
  body: any
  signal?: AbortSignal
  key?: GatewayKeyRecord
  keyName?: string
}

export interface EmbeddingsHandlerResult {
  status: number
  json: any
}

/** `POST /v1/embeddings` — OpenAI-compatible embeddings endpoint with logging. */
export async function handleEmbeddingsRequest(options: EmbeddingsHandlerOptions): Promise<EmbeddingsHandlerResult> {
  const { body, signal, key } = options
  const started = Date.now()
  const keyName = key?.name || options.keyName || 'Playground'
  let logWritten = false
  const finalizeLog = (partial: Partial<GatewayLog>) => {
    if (logWritten) return
    logWritten = true
    if (!body?.model) return
    const entry = makeLog({
      api: 'openai',
      keyId: key?.id,
      keyName,
      modelRequested: String(body.model),
      stream: false,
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

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return openaiError('请求体必须是 JSON 对象', 400, 'invalid_request')
  }
  const inputs: string[] =
    typeof body.input === 'string'
      ? [body.input]
      : Array.isArray(body.input) && body.input.every((item: unknown) => typeof item === 'string')
        ? body.input
        : []
  if (inputs.length === 0) {
    finalizeLog({ status: 'error', httpStatus: 400, error: 'input 必须是非空字符串或字符串数组' })
    return openaiError('input 必须是非空字符串或字符串数组', 400, 'invalid_request')
  }
  if (inputs.some((item) => !item.trim())) {
    finalizeLog({ status: 'error', httpStatus: 400, error: 'input 中包含空字符串' })
    return openaiError('input 中包含空字符串', 400, 'invalid_request')
  }
  if (inputs.length > 2048) {
    const failure = openaiError('input 数量超过上限 2048', 400, 'invalid_request')
    finalizeLog({ status: 'error', httpStatus: 400, error: failure.json.error.message })
    return failure
  }

  let provider: ProviderConfig
  let model: ModelConfig
  try {
    const resolved = resolveGatewayModel(body.model)
    provider = resolved.provider
    model = resolved.model
  } catch (error) {
    const failure = errorBody(error)
    finalizeLog({ status: 'error', httpStatus: failure.status, error: failure.json?.error?.message })
    return { status: failure.status, json: failure.json }
  }

  const quotaBlocked = getProviderQuotaBlock(provider.id)
  if (quotaBlocked) {
    const failure = openaiError(quotaBlocked.message, 429, 'provider_quota_exceeded')
    finalizeLog({
      providerId: provider.id,
      providerName: provider.name,
      protocol: provider.protocol,
      modelResolved: model.id,
      status: 'error',
      httpStatus: 429,
      error: quotaBlocked.message
    })
    return { status: 429, json: failure.json }
  }

  const result = await createEmbeddings(provider, model.id, inputs, { signal })
  const baseLog = { providerId: provider.id, providerName: provider.name, protocol: provider.protocol, modelResolved: model.id }
  if (!result.ok) {
    const upstreamStatus = result.status
    const status =
      upstreamStatus === 429
        ? 429
        : upstreamStatus === 400 || upstreamStatus === 404 || upstreamStatus === 413 || upstreamStatus === 422
          ? 400
          : 502
    const failure = openaiError(
      result.error || '上游 Embeddings 请求失败',
      status,
      upstreamStatus === 429 ? 'rate_limit_exceeded' : status === 400 ? 'invalid_request_error' : 'upstream_error'
    )
    finalizeLog({ ...baseLog, status: 'error', httpStatus: status, error: result.error })
    return { status, json: failure.json }
  }
  const usage = result.usage || { promptTokens: 0, totalTokens: 0 }
  finalizeLog({
    ...baseLog,
    status: 'success',
    httpStatus: 200,
    promptTokens: usage.promptTokens,
    completionTokens: 0,
    totalTokens: usage.totalTokens,
    preview: `Embeddings × ${inputs.length}`
  })
  return {
    status: 200,
    json: {
      object: 'list',
      data: (result.data || []).map((item) => ({ object: 'embedding', index: item.index, embedding: item.embedding })),
      model: String(body.model),
      usage: { prompt_tokens: usage.promptTokens, total_tokens: usage.totalTokens }
    }
  }
}

// ---------------------------------------------------------------------------
// Images / Speech / Transcription / Rerank (OpenAI-compatible passthrough)
// ---------------------------------------------------------------------------

export interface SimpleHandlerOptions {
  body?: any
  form?: Record<string, any>
  signal?: AbortSignal
  key?: GatewayKeyRecord
  keyName?: string
}

export interface RawHandlerResult {
  status: number
  json?: any
  bodyText?: string
  audio?: Uint8Array
  contentType?: string
}

function makeSimpleLogFinalizer(modelRef: string, key: GatewayKeyRecord | undefined, keyName: string) {
  const started = Date.now()
  let written = false
  return (partial: Partial<GatewayLog>) => {
    if (written) return
    written = true
    if (!modelRef) return
    const entry = makeLog({
      api: 'openai',
      keyId: key?.id,
      keyName: key?.name || keyName,
      modelRequested: modelRef,
      stream: false,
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

function passthroughErrorStatus(upstreamStatus: number): number {
  return upstreamStatus === 429
    ? 429
    : upstreamStatus === 400 || upstreamStatus === 404 || upstreamStatus === 413 || upstreamStatus === 422
      ? 400
      : 502
}

/** `POST /v1/images/generations` — forwards to an OpenAI-compatible `/images/generations` upstream. */
export async function handleImageGenerationRequest(options: SimpleHandlerOptions): Promise<ChatHandlerResult> {
  const { body, signal, key } = options
  const modelRef = typeof body?.model === 'string' ? body.model.trim() : ''
  const finalizeLog = makeSimpleLogFinalizer(modelRef, key, options.keyName || 'Playground')
  if (!body || typeof body !== 'object' || Array.isArray(body)) return openaiError('请求体必须是 JSON 对象', 400, 'invalid_request')
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
  if (!prompt) {
    finalizeLog({ status: 'error', httpStatus: 400, error: '缺少 prompt 参数' })
    return openaiError('缺少 prompt 参数', 400, 'invalid_request')
  }
  const n = body.n === undefined ? 1 : Number(body.n)
  if (!Number.isInteger(n) || n < 1 || n > 10) {
    finalizeLog({ status: 'error', httpStatus: 400, error: 'n 必须是 1-10 之间的整数' })
    return openaiError('n 必须是 1-10 之间的整数', 400, 'invalid_request')
  }
  let provider: ProviderConfig
  let model: ModelConfig
  try {
    const resolved = resolveGatewayModel(body.model)
    provider = resolved.provider
    model = resolved.model
  } catch (error) {
    const failure = errorBody(error)
    finalizeLog({ status: 'error', httpStatus: failure.status, error: failure.json?.error?.message })
    return failure
  }
  const quotaBlocked = getProviderQuotaBlock(provider.id)
  if (quotaBlocked) {
    const failure = openaiError(quotaBlocked.message, 429, 'provider_quota_exceeded')
    finalizeLog({ providerId: provider.id, providerName: provider.name, protocol: provider.protocol, modelResolved: model.id, status: 'error', httpStatus: 429, error: quotaBlocked.message })
    return failure
  }
  const result = await callOpenAIJson(provider, model.id, '/images/generations', { ...body }, { signal })
  const baseLog = { providerId: provider.id, providerName: provider.name, protocol: provider.protocol, modelResolved: model.id }
  if (!result.ok) {
    const status = passthroughErrorStatus(result.status)
    const failure = openaiError(result.error || '上游图像生成请求失败', status, result.status === 429 ? 'rate_limit_exceeded' : status === 400 ? 'invalid_request_error' : 'upstream_error')
    finalizeLog({ ...baseLog, status: 'error', httpStatus: status, error: result.error })
    return failure
  }
  finalizeLog({ ...baseLog, status: 'success', httpStatus: 200, preview: `Images × ${n}` })
  return { status: 200, json: result.json ?? {} }
}

/** `POST /v1/audio/speech` — forwards JSON to `/audio/speech` and returns the audio bytes. */
export async function handleSpeechRequest(options: SimpleHandlerOptions): Promise<RawHandlerResult> {
  const { body, signal, key } = options
  const modelRef = typeof body?.model === 'string' ? body.model.trim() : ''
  const finalizeLog = makeSimpleLogFinalizer(modelRef, key, options.keyName || 'Playground')
  if (!body || typeof body !== 'object' || Array.isArray(body)) return openaiError('请求体必须是 JSON 对象', 400, 'invalid_request')
  const input = typeof body.input === 'string' ? body.input : ''
  if (!input.trim()) {
    finalizeLog({ status: 'error', httpStatus: 400, error: '缺少 input 参数' })
    return openaiError('缺少 input 参数（要合成的文本）', 400, 'invalid_request')
  }
  if (input.length > 4096) {
    finalizeLog({ status: 'error', httpStatus: 400, error: 'input 过长（上限 4096 字符）' })
    return openaiError('input 过长（上限 4096 字符）', 400, 'invalid_request')
  }
  const voice = typeof body.voice === 'string' ? body.voice.trim() : ''
  if (!voice) {
    finalizeLog({ status: 'error', httpStatus: 400, error: '缺少 voice 参数' })
    return openaiError('缺少 voice 参数', 400, 'invalid_request')
  }
  let provider: ProviderConfig
  let model: ModelConfig
  try {
    const resolved = resolveGatewayModel(body.model)
    provider = resolved.provider
    model = resolved.model
  } catch (error) {
    const failure = errorBody(error)
    finalizeLog({ status: 'error', httpStatus: failure.status, error: failure.json?.error?.message })
    return failure
  }
  const quotaBlocked = getProviderQuotaBlock(provider.id)
  if (quotaBlocked) {
    const failure = openaiError(quotaBlocked.message, 429, 'provider_quota_exceeded')
    finalizeLog({ providerId: provider.id, providerName: provider.name, protocol: provider.protocol, modelResolved: model.id, status: 'error', httpStatus: 429, error: quotaBlocked.message })
    return failure
  }
  const result = await callOpenAISpeech(provider, model.id, { ...body }, { signal })
  const baseLog = { providerId: provider.id, providerName: provider.name, protocol: provider.protocol, modelResolved: model.id }
  if (!result.ok) {
    const status = passthroughErrorStatus(result.status)
    const failure = openaiError(result.error || '上游语音合成请求失败', status, result.status === 429 ? 'rate_limit_exceeded' : status === 400 ? 'invalid_request_error' : 'upstream_error')
    finalizeLog({ ...baseLog, status: 'error', httpStatus: status, error: result.error })
    return failure
  }
  finalizeLog({ ...baseLog, status: 'success', httpStatus: 200, preview: `Speech × ${input.length} 字符` })
  return { status: 200, audio: result.audio, contentType: result.contentType || 'audio/mpeg' }
}

/** `POST /v1/audio/transcriptions` — rebuilds the multipart form for an OpenAI-compatible upstream. */
export async function handleTranscriptionRequest(options: SimpleHandlerOptions): Promise<RawHandlerResult> {
  const { form = {}, signal, key } = options
  const modelRef = typeof form.model === 'string' ? form.model.trim() : ''
  const finalizeLog = makeSimpleLogFinalizer(modelRef, key, options.keyName || 'Playground')
  const file = form.file
  const isFile = Boolean(file && typeof file === 'object' && typeof (file as any).arrayBuffer === 'function' && typeof (file as any).name === 'string')
  if (!isFile) {
    finalizeLog({ status: 'error', httpStatus: 400, error: '缺少音频文件字段 file' })
    return openaiError('缺少音频文件字段 file（请使用 multipart/form-data 上传）', 400, 'invalid_request')
  }
  let provider: ProviderConfig
  let model: ModelConfig
  try {
    const resolved = resolveGatewayModel(form.model)
    provider = resolved.provider
    model = resolved.model
  } catch (error) {
    const failure = errorBody(error)
    finalizeLog({ status: 'error', httpStatus: failure.status, error: failure.json?.error?.message })
    return failure
  }
  const fields: Record<string, string> = {}
  for (const name of ['language', 'prompt', 'response_format', 'temperature']) {
    if (typeof form[name] === 'string') fields[name] = form[name]
  }
  const quotaBlocked = getProviderQuotaBlock(provider.id)
  if (quotaBlocked) {
    const failure = openaiError(quotaBlocked.message, 429, 'provider_quota_exceeded')
    finalizeLog({ providerId: provider.id, providerName: provider.name, protocol: provider.protocol, modelResolved: model.id, status: 'error', httpStatus: 429, error: quotaBlocked.message })
    return failure
  }
  const result = await callOpenAITranscription(provider, model.id, file as File, fields, { signal })
  const baseLog = { providerId: provider.id, providerName: provider.name, protocol: provider.protocol, modelResolved: model.id }
  if (!result.ok) {
    const status = passthroughErrorStatus(result.status)
    const failure = openaiError(result.error || '上游语音转写请求失败', status, result.status === 429 ? 'rate_limit_exceeded' : status === 400 ? 'invalid_request_error' : 'upstream_error')
    finalizeLog({ ...baseLog, status: 'error', httpStatus: status, error: result.error })
    return failure
  }
  finalizeLog({ ...baseLog, status: 'success', httpStatus: 200, preview: `Transcription × 1 个文件（${(file as File).name}）` })
  return { status: 200, bodyText: result.bodyText || '', contentType: result.contentType || 'application/json' }
}

/** `POST /v1/rerank` — forwards to an OpenAI-compatible `/rerank` endpoint (Jina / Cohere-style payload). */
export async function handleRerankRequest(options: SimpleHandlerOptions): Promise<ChatHandlerResult> {
  const { body, signal, key } = options
  const modelRef = typeof body?.model === 'string' ? body.model.trim() : ''
  const finalizeLog = makeSimpleLogFinalizer(modelRef, key, options.keyName || 'Playground')
  if (!body || typeof body !== 'object' || Array.isArray(body)) return openaiError('请求体必须是 JSON 对象', 400, 'invalid_request')
  const query = typeof body.query === 'string' ? body.query.trim() : ''
  if (!query) {
    finalizeLog({ status: 'error', httpStatus: 400, error: '缺少 query 参数' })
    return openaiError('缺少 query 参数', 400, 'invalid_request')
  }
  const rawDocs = body.documents
  if (!Array.isArray(rawDocs) || rawDocs.length === 0) {
    finalizeLog({ status: 'error', httpStatus: 400, error: 'documents 必须是非空数组' })
    return openaiError('documents 必须是非空数组（字符串或包含 text 的对象）', 400, 'invalid_request')
  }
  if (rawDocs.length > 256) {
    finalizeLog({ status: 'error', httpStatus: 400, error: 'documents 数量过多（上限 256）' })
    return openaiError('documents 数量过多（上限 256）', 400, 'invalid_request')
  }
  const documents: string[] = []
  for (const item of rawDocs) {
    if (typeof item === 'string' && item.trim()) documents.push(item)
    else if (item && typeof item === 'object' && typeof item.text === 'string' && item.text.trim()) documents.push(item.text)
    else {
      finalizeLog({ status: 'error', httpStatus: 400, error: 'documents 项格式无效' })
      return openaiError('documents 项仅支持非空字符串或包含 text 字段的对象', 400, 'invalid_request')
    }
  }
  const rawTopN = body.top_n ?? body.top_k
  let topN: number | undefined
  if (rawTopN !== undefined && rawTopN !== null) {
    const parsed = Number(rawTopN)
    if (!Number.isInteger(parsed) || parsed < 1) {
      finalizeLog({ status: 'error', httpStatus: 400, error: 'top_n 必须是不小于 1 的整数' })
      return openaiError('top_n 必须是不小于 1 的整数', 400, 'invalid_request')
    }
    topN = Math.min(parsed, documents.length)
  }
  let provider: ProviderConfig
  let model: ModelConfig
  try {
    const resolved = resolveGatewayModel(body.model)
    provider = resolved.provider
    model = resolved.model
  } catch (error) {
    const failure = errorBody(error)
    finalizeLog({ status: 'error', httpStatus: failure.status, error: failure.json?.error?.message })
    return failure
  }
  const quotaBlocked = getProviderQuotaBlock(provider.id)
  if (quotaBlocked) {
    const failure = openaiError(quotaBlocked.message, 429, 'provider_quota_exceeded')
    finalizeLog({ providerId: provider.id, providerName: provider.name, protocol: provider.protocol, modelResolved: model.id, status: 'error', httpStatus: 429, error: quotaBlocked.message })
    return failure
  }
  const result = await callOpenAIJson(
    provider,
    model.id,
    '/rerank',
    { query, documents, ...(topN !== undefined ? { top_n: topN } : {}) },
    { signal }
  )
  const baseLog = { providerId: provider.id, providerName: provider.name, protocol: provider.protocol, modelResolved: model.id }
  if (!result.ok) {
    const status = passthroughErrorStatus(result.status)
    const failure = openaiError(result.error || '上游 Rerank 请求失败', status, result.status === 429 ? 'rate_limit_exceeded' : status === 400 ? 'invalid_request_error' : 'upstream_error')
    finalizeLog({ ...baseLog, status: 'error', httpStatus: status, error: result.error })
    return failure
  }
  const rawResults: any[] = Array.isArray(result.json?.results) ? result.json.results : Array.isArray(result.json?.data) ? result.json.data : []
  let normalized = rawResults
    .map((item: any, position: number) => {
      const index = Number.isInteger(item?.index) && item.index >= 0 && item.index < documents.length ? Number(item.index) : position
      const rawScore = item?.relevance_score ?? item?.score ?? 0
      const score = Number.isFinite(Number(rawScore)) ? Number(rawScore) : 0
      const document =
        typeof item?.document === 'string'
          ? item.document
          : item?.document && typeof item.document.text === 'string'
            ? item.document.text
            : documents[index] ?? ''
      return { index, relevance_score: score, document }
    })
    .sort((a, b) => b.relevance_score - a.relevance_score)
  if (topN !== undefined) normalized = normalized.slice(0, topN)
  const promptTokens = Number(result.json?.usage?.prompt_tokens ?? result.json?.usage?.total_tokens ?? 0) || 0
  const totalTokens = Number(result.json?.usage?.total_tokens ?? promptTokens) || promptTokens
  finalizeLog({ ...baseLog, status: 'success', httpStatus: 200, promptTokens, totalTokens, preview: `Rerank × ${documents.length} 篇` })
  return {
    status: 200,
    json: {
      id: typeof result.json?.id === 'string' && result.json.id ? result.json.id : `rerank-${newId('')}`,
      object: 'list',
      model: String(body.model),
      results: normalized,
      ...(result.json?.usage ? { usage: { prompt_tokens: promptTokens, total_tokens: totalTokens } } : {})
    }
  }
}
