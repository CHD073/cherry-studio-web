import { serve } from '@hono/node-server'
import { getConnInfo } from '@hono/node-server/conninfo'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono, type Context } from 'hono'
import { compress } from 'hono/compress'
import { cors } from 'hono/cors'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { GatewayState, McpServerInput, ModelConfig, ModelManualField, ModelReasoning, OverviewState, ProviderConfig, ProviderPreset, Protocol } from '../shared/types'
import { fillModelAutoMetadata, findCatalogModelMeta, getCatalogStats, getPreset, listPresets } from './catalog'
import {
  applyInferredModelMetadata,
  INPUT_MODALITIES,
  MANUAL_MODEL_FIELDS,
  MAX_MODEL_TOKENS,
  OUTPUT_MODALITIES,
  positiveInt,
  sanitizeCapabilities,
  sanitizeInputModalities,
  sanitizeManualFields,
  sanitizeOutputModalities,
  sanitizeReasoning
} from './modelMeta'
import { resolveRequestOrigin } from './requestOrigin'
import { QUOTA_MULTIPLIER_MAX, QUOTA_MULTIPLIER_MIN, quotaMultiplierOrDefault } from '../shared/quota'
import { sanitizeModelProviderOverride, validateModelProviderOverride } from './providerOverride'
import { clearProviderQuota, getProviderQuotaConfigOrDefault, getProviderQuotaView, saveProviderQuota } from './services/providerQuota'
import { adminAuthEnabled, DATA_DIR, decryptSecret, encryptSecret, generateGatewayKey, newId, sha256, verifyAdminToken } from './security'
import {
  autoConnectEnabledMcpServers,
  callMcpTool,
  connectMcpServer,
  createMcpServer,
  deleteMcpServer,
  disconnectMcpServer,
  getMcpPrompt,
  getMcpServer,
  importMcpJson,
  listMcpServers,
  listMcpTemplates,
  readMcpResource,
  shutdownMcp,
  toView,
  updateMcpServer
} from './services/mcp'
import {
  authenticateGatewayKey,
  buildModelsResponse,
  handleChatRequest,
  handleEmbeddingsRequest,
  handleImageGenerationRequest,
  handleRerankRequest,
  handleSpeechRequest,
  handleTranscriptionRequest,
  listGatewayModels,
  openaiError,
  toPublicKeyInfo,
  type ChatHandlerResult
} from './services/gateway'
import {
  buildMcpGatewayState,
  clearMcpGatewayLogs,
  handleMcpGatewayRequest,
  normalizeMcpAccess
} from './services/mcpGateway'
import {
  anthropicError,
  buildAnthropicModelsResponse,
  handleAnthropicCountTokens,
  handleAnthropicMessagesRequest
} from './services/anthropic'
import {
  fetchProviderModels,
  GatewayError,
  testModelConnection,
  testProviderConnection
} from './services/llm'
import { listRealGatewayModels } from './services/realModels'
import {
  addKnowledgeDocument,
  buildKnowledgeState,
  createKnowledgeBase,
  deleteKnowledgeBase,
  deleteKnowledgeDocument,
  searchKnowledge,
  updateKnowledgeBase,
  updateKnowledgeSettings
} from './services/knowledge'
import {
  addMemory,
  buildMemoryState,
  clearMemoryNamespace,
  deleteMemory,
  searchMemory,
  updateMemorySettings
} from './services/memory'
import {
  buildPromptLibraryState,
  createPrompt,
  deletePrompt,
  updatePrompt,
  updatePromptLibrarySettings
} from './services/promptLibrary'
import {
  buildTasksState,
  clearTaskLogs,
  createTask,
  deleteTask,
  runTaskManually,
  startTaskScheduler,
  stopTaskScheduler,
  triggerTaskByHook,
  updateTask
} from './services/tasks'
import { handleResponsesRequest } from './services/responses'
import {
  buildModelGroupsState,
  createModelGroup,
  deleteModelGroup,
  reloadModelGroupsAfterRestore,
  resetModelGroupRuntime,
  shutdownModelGroupHealthChecks,
  startModelGroupHealthChecks,
  triggerModelGroupHealthCheck,
  updateModelGroup
} from './services/modelGroups'
import {
  buildExposedModelsState,
  createExposedModel,
  createExposedModels,
  deleteExposedModel,
  updateExposedModel
} from './services/exposedModels'
import {
  buildRoutingState,
  buildUsageDashboard,
  createAlias,
  deleteAlias,
  updateAlias,
  updateRoutingSettings
} from './services/routing'
import { buildSkillsState, createSkill, deleteSkill, findSkill, skillsAvailable, updateSkill, updateSkillsSettings } from './services/skills'
import { extractDocument } from './services/docExtract'
import {
  buildChannelsState,
  createChannel,
  deleteChannel,
  shutdownChannels,
  startAllChannels,
  triggerChannelByToken,
  updateChannel
} from './services/channels'
import { buildMiniAppsState, createMiniApp, deleteMiniApp, findPublicMiniApp, updateMiniApp, updateMiniAppsSettings } from './services/miniApps'
import { applyBackupSnapshot, buildBackupSnapshot, buildBackupState, restoreBackupFromWebDav, updateBackupConfig, uploadBackupToWebDav } from './services/backup'
import {
  cancelCherryCloudLogin,
  CHERRY_CLOUD_PROVIDER_ID,
  completeCherryCloudLogin,
  getCherryCloudProvider,
  getCherryCloudStatus,
  initCherryCloudOnStartup,
  logoutCherryCloud,
  refreshCherryCloud,
  setCherryCloudEnabled,
  shutdownCherryCloud,
  startCherryCloudLogin,
  syncCherryCloudModels
} from './services/cherryCloud'
import { normalizeWebSearchProvider, testWebSearch } from './services/webTools'
import { addAuditLog, getState, persist, type GatewayKeyRecord } from './store'

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const APP_VERSION = '0.1.0'
const PORT = Number(process.env.PORT || 8787)
const HOSTNAME = process.env.HOST || '127.0.0.1'
const DIST_DIR = resolve(PROJECT_ROOT, 'dist')
const IS_PRODUCTION = process.env.NODE_ENV === 'production'

const app = new Hono()

// Compress JSON / HTML / JS / CSS responses (SSE and binary content types are skipped by hono/compress).
app.use('*', compress())

// Static asset caching: Vite-hashed files under /assets can be cached forever; index.html must revalidate.
app.use('*', async (c, next) => {
  await next()
  const path = c.req.path
  const cacheControl =
    path.startsWith('/assets/') && c.res.status === 200
      ? 'public, max-age=31536000, immutable'
      : path === '/' || path === '/index.html'
        ? 'no-cache'
        : ''
  if (!cacheControl) return
  const headers = new Headers(c.res.headers)
  headers.set('Cache-Control', cacheControl)
  c.res = new Response(c.res.body, { status: c.res.status, statusText: c.res.statusText, headers })
})

app.onError((error, c) => {
  if (error instanceof GatewayError) {
    return c.json({ error: error.code, message: error.message }, error.status as any)
  }
  console.error('[api] Unhandled error:', error)
  return c.json({ error: 'internal_error', message: error?.message || '服务器内部错误' }, 500)
})

app.notFound((c) => {
  if (c.req.path.startsWith('/api/')) return c.json({ error: 'not_found', message: '接口不存在' }, 404)
  if (c.req.path.startsWith('/v1/')) {
    const failure = openaiError(`未知接口：${c.req.method} ${c.req.path}`, 404, 'not_found')
    return c.json(failure.json, failure.status as any)
  }
  return c.text('Not Found', 404)
})

async function readJson(c: Context): Promise<any> {
  try {
    const body = await c.req.json()
    return body && typeof body === 'object' ? body : {}
  } catch {
    throw new GatewayError('请求体不是有效的 JSON', 400, 'invalid_json')
  }
}

function requireProvider(id: string): ProviderConfig {
  const provider = getState().providers.find((item) => item.id === id)
  if (!provider) throw new GatewayError('提供商不存在', 404, 'not_found')
  return provider
}

function validateBaseUrl(value: unknown, field = 'API 地址'): string {
  const url = String(value ?? '').trim()
  if (!url) throw new GatewayError(`${field}不能为空`, 400, 'invalid_input')
  try {
    const parsed = new URL(url)
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('protocol')
  } catch {
    throw new GatewayError(`${field}格式无效，需以 http:// 或 https:// 开头`, 400, 'invalid_input')
  }
  return url.replace(/\/+$/, '')
}

function normalizeProtocol(value: unknown, fallback: Protocol = 'openai'): Protocol {
  return value === 'openai' || value === 'anthropic' || value === 'gemini' ? value : fallback
}

function normalizeModels(input: unknown, source: ModelConfig['source'] = 'manual'): ModelConfig[] {
  if (!Array.isArray(input)) return []
  const seen = new Set<string>()
  const models: ModelConfig[] = []
  for (const raw of input) {
    if (!raw) continue
    const item = typeof raw === 'string' ? { id: raw } : raw
    const id = String(item.id ?? '').trim()
    if (!id || seen.has(id) || id.length > 300) continue
    seen.add(id)
    const rawName = String(item.name ?? '').trim().slice(0, 200)
    const model: ModelConfig = {
      id,
      name: rawName || id,
      enabled: item.enabled !== false,
      source
    }
    const capabilities = sanitizeCapabilities(item.capabilities)
    if (capabilities) model.capabilities = capabilities
    const contextWindow = positiveInt(item.contextWindow)
    if (contextWindow) model.contextWindow = contextWindow
    const maxOutputTokens = positiveInt(item.maxOutputTokens)
    if (maxOutputTokens) model.maxOutputTokens = maxOutputTokens
    const inputModalities = sanitizeInputModalities(item.inputModalities)
    if (inputModalities) model.inputModalities = inputModalities
    const outputModalities = sanitizeOutputModalities(item.outputModalities)
    if (outputModalities) model.outputModalities = outputModalities
    const reasoning = sanitizeReasoning(item.reasoning)
    if (reasoning) model.reasoning = reasoning
    const providerOverride = sanitizeModelProviderOverride(item.providerOverride)
    if (providerOverride) model.providerOverride = providerOverride
    const quotaMultiplier = quotaMultiplierOrDefault(item.quotaMultiplier)
    if (quotaMultiplier !== 1) model.quotaMultiplier = quotaMultiplier
    fillModelAutoMetadata(model, { fillName: !rawName })
    applyInferredModelMetadata(model)
    models.push(model)
  }
  return models
}

function presetToConfig(preset: ProviderPreset, overrides: { apiKey?: string; baseUrl?: string; name?: string } = {}): ProviderConfig {
  const now = new Date().toISOString()
  return {
    id: getState().providers.some((p) => p.id === preset.id) ? newId('p') : preset.id,
    presetId: preset.id,
    name: overrides.name?.trim() || preset.name,
    protocol: preset.protocol,
    baseUrl: overrides.baseUrl?.trim() || preset.baseUrl,
    apiKey: overrides.apiKey ?? '',
    enabled: true,
    website: preset.website,
    docsUrl: preset.docsUrl,
    apiKeyUrl: preset.apiKeyUrl,
    color: preset.color,
    local: preset.local,
    models: preset.suggestedModels.map((model) => ({
      id: model.id,
      name: model.name,
      enabled: true,
      ...(model.capabilities ? { capabilities: model.capabilities } : {}),
      ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
      ...(model.maxOutputTokens ? { maxOutputTokens: model.maxOutputTokens } : {}),
      ...(model.inputModalities ? { inputModalities: model.inputModalities } : {}),
      ...(model.outputModalities ? { outputModalities: model.outputModalities } : {}),
      ...(model.reasoning ? { reasoning: model.reasoning } : {}),
      source: 'preset' as const
    })),
    createdAt: now,
    updatedAt: now
  }
}

// ---------------------------------------------------------------------------
// Admin audit log (records mutating /api/* operations; never stores request bodies)
// ---------------------------------------------------------------------------

const AUDIT_IGNORED_PATHS = new Set([
  '/api/auth/login',
  '/api/auth/status',
  '/api/gateway/chat',
  '/api/memory/search',
  '/api/knowledge/search',
  '/api/web-tools/test',
  '/api/documents/extract'
])

app.use('/api/*', async (c, next) => {
  const method = c.req.method.toUpperCase()
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS' || AUDIT_IGNORED_PATHS.has(c.req.path)) return next()
  await next()
  try {
    const status = c.res.status
    const presented = Boolean(extractAdminToken(c))
    const actor = !adminAuthEnabled() ? 'open' : status === 401 ? (presented ? 'admin-token-invalid' : 'anonymous') : presented ? 'admin-token' : 'public'
    addAuditLog({
      id: newId('audit'),
      ts: new Date().toISOString(),
      method,
      path: c.req.path.slice(0, 200),
      status,
      ok: status < 400,
      actor,
      summary: `${method} ${c.req.path}`.slice(0, 200)
    })
    persist()
  } catch (error) {
    console.error('[audit] failed to record admin operation:', error)
  }
})

// ---------------------------------------------------------------------------
// Admin API auth (enabled when CHERRY_WEB_ADMIN_TOKEN is set)
// ---------------------------------------------------------------------------

const ADMIN_PUBLIC_PATHS = new Set(['/api/health', '/api/auth/status', '/api/auth/login'])

function extractAdminToken(c: Context): string | undefined {
  const authorization = c.req.header('authorization')
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
    if (match) return match[1].trim()
  }
  const header = c.req.header('x-admin-token')
  return header ? header.trim() : undefined
}

app.use('/api/*', async (c, next) => {
  if (!adminAuthEnabled() || ADMIN_PUBLIC_PATHS.has(c.req.path) || c.req.method === 'OPTIONS') return next()
  const token = extractAdminToken(c)
  if (verifyAdminToken(token)) return next()
  const presented = Boolean(token)
  return c.json(
    {
      error: presented ? 'admin_token_invalid' : 'admin_auth_required',
      message: presented ? '管理员令牌无效' : '管理接口已启用访问令牌，请先登录管理界面'
    },
    401
  )
})

app.get('/api/auth/status', (c) => {
  const required = adminAuthEnabled()
  return c.json({ required, authenticated: verifyAdminToken(extractAdminToken(c)) })
})

app.post('/api/auth/login', async (c) => {
  const body = await readJson(c).catch(() => ({}) as any)
  if (!adminAuthEnabled()) return c.json({ ok: true, required: false })
  const token = typeof body?.token === 'string' ? body.token.trim() : ''
  if (!token || !verifyAdminToken(token)) {
    return c.json({ error: 'admin_token_invalid', message: '管理员令牌无效，请检查 CHERRY_WEB_ADMIN_TOKEN 配置' }, 401)
  }
  return c.json({ ok: true, required: true })
})

// ---------------------------------------------------------------------------
// App info & catalog
// ---------------------------------------------------------------------------

app.get('/api/health', (c) => c.json({ ok: true, version: APP_VERSION }))

app.get('/api/info', (c) => {
  const state = getState()
  return c.json({
    version: APP_VERSION,
    providerCount: listPresets().length,
    catalogProviderCount: getCatalogStats().providers,
    catalogModelCount: getCatalogStats().models,
    dataDir: DATA_DIR,
    gatewayEndpoint: `${new URL(c.req.url).origin}/v1`,
    mcpGatewayEndpoint: `${new URL(c.req.url).origin}/mcp`
  })
})

app.get('/api/catalog', (c) => c.json({ presets: listPresets(), catalog: getCatalogStats() }))

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

app.get('/api/providers', (c) => c.json({ providers: getState().providers }))

app.post('/api/providers', async (c) => {
  const body = await readJson(c)
  const state = getState()
  const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''

  if (body.presetId) {
    const preset = getPreset(String(body.presetId))
    if (!preset) throw new GatewayError('未知的提供商预设', 400, 'unknown_preset')
    if (state.providers.some((p) => p.presetId === preset.id)) {
      throw new GatewayError(`「${preset.name}」已经添加过了`, 409, 'already_exists')
    }
    const config = presetToConfig(preset, {
      apiKey,
      baseUrl: body.baseUrl ? validateBaseUrl(body.baseUrl) : undefined,
      name: typeof body.name === 'string' ? body.name : undefined
    })
    if (Array.isArray(body.models)) config.models = normalizeModels(body.models, 'preset')
    state.providers.push(config)
    persist()
    return c.json({ provider: config }, 201)
  }

  const name = String(body.name ?? '').trim()
  if (!name) throw new GatewayError('请填写提供商名称', 400, 'invalid_input')
  const baseUrl = validateBaseUrl(body.baseUrl)
  const now = new Date().toISOString()
  const config: ProviderConfig = {
    id: newId('p'),
    name: name.slice(0, 80),
    protocol: normalizeProtocol(body.protocol),
    baseUrl,
    apiKey,
    enabled: true,
    website: typeof body.website === 'string' && body.website.trim() ? body.website.trim() : undefined,
    color: typeof body.color === 'string' && /^#[0-9a-f]{6}$/i.test(body.color) ? body.color : '#64748b',
    models: normalizeModels(body.models, 'manual'),
    createdAt: now,
    updatedAt: now
  }
  state.providers.push(config)
  persist()
  return c.json({ provider: config }, 201)
})

app.get('/api/providers/:id', (c) => {
  const provider = requireProvider(c.req.param('id'))
  return c.json({ provider })
})

function requireQuotaProvider(id: string): void {
  if (id === CHERRY_CLOUD_PROVIDER_ID) return
  requireProvider(id)
}

app.get('/api/providers/:id/quota', (c) => {
  const id = c.req.param('id')
  requireQuotaProvider(id)
  return c.json({ quota: getProviderQuotaConfigOrDefault(id), status: getProviderQuotaView(id) })
})

app.put('/api/providers/:id/quota', async (c) => {
  const id = c.req.param('id')
  requireQuotaProvider(id)
  const body = await readJson(c)
  return c.json(saveProviderQuota(id, body))
})

app.patch('/api/providers/:id', async (c) => {
  const provider = requireProvider(c.req.param('id'))
  const body = await readJson(c)
  if (body.name !== undefined) {
    const name = String(body.name).trim()
    if (!name) throw new GatewayError('提供商名称不能为空', 400, 'invalid_input')
    provider.name = name.slice(0, 80)
  }
  if (body.baseUrl !== undefined) provider.baseUrl = validateBaseUrl(body.baseUrl)
  if (body.protocol !== undefined) provider.protocol = normalizeProtocol(body.protocol, provider.protocol)
  if (body.apiKey !== undefined) provider.apiKey = String(body.apiKey ?? '').trim()
  if (body.enabled !== undefined) provider.enabled = Boolean(body.enabled)
  if (body.website !== undefined) provider.website = String(body.website || '').trim() || undefined
  if (body.docsUrl !== undefined) provider.docsUrl = String(body.docsUrl || '').trim() || undefined
  if (body.apiKeyUrl !== undefined) provider.apiKeyUrl = String(body.apiKeyUrl || '').trim() || undefined
  provider.updatedAt = new Date().toISOString()
  persist()
  return c.json({ provider })
})

app.delete('/api/providers/:id', (c) => {
  const provider = requireProvider(c.req.param('id'))
  const state = getState()
  state.providers = state.providers.filter((p) => p.id !== provider.id)
  clearProviderQuota(provider.id)
  persist()
  return c.json({ ok: true })
})

/** Allow testing / discovery with unsaved credentials from the settings form. */
function withDraftCredentials(provider: ProviderConfig, body: any): ProviderConfig {
  return {
    ...provider,
    baseUrl: typeof body?.baseUrl === 'string' && body.baseUrl.trim() ? body.baseUrl.trim().replace(/\/+$/, '') : provider.baseUrl,
    apiKey: typeof body?.apiKey === 'string' ? body.apiKey.trim() : provider.apiKey
  }
}

app.post('/api/providers/:id/test', async (c) => {
  const provider = requireProvider(c.req.param('id'))
  const body = await readJson(c).catch(() => ({}))
  const result = await testProviderConnection(withDraftCredentials(provider, body))
  return c.json(result)
})

app.post('/api/providers/:id/models/test', async (c) => {
  const providerId = c.req.param('id')
  const body = await readJson(c).catch(() => ({}))
  const modelId = typeof body?.modelId === 'string' ? body.modelId.trim() : ''
  if (!modelId) throw new GatewayError('缺少 modelId 参数', 400, 'invalid_input')
  if (providerId === CHERRY_CLOUD_PROVIDER_ID) {
    const cloud = getState().cherryCloud
    const session = cloud.credentials?.session
    if (!session || !cloud.credentials?.device || session.sessionExpiresAt <= Date.now()) {
      throw new GatewayError('尚未登录 Cherry Cloud，请先登录后再测试模型', 401, 'cherry_cloud_not_signed_in')
    }
    const virtualProvider: ProviderConfig = {
      id: CHERRY_CLOUD_PROVIDER_ID,
      presetId: 'cherry-cloud',
      name: 'Cherry Plus',
      protocol: 'cherry-cloud',
      baseUrl: session.apiOrigin,
      apiKey: '',
      enabled: true,
      models: cloud.models,
      createdAt: cloud.lastSyncAt || new Date(0).toISOString(),
      updatedAt: cloud.lastSyncAt || new Date(0).toISOString()
    }
    const result = await testModelConnection(virtualProvider, modelId, { model: cloud.models.find((m) => m.id === modelId) })
    return c.json(result)
  }
  const provider = requireProvider(providerId)
  const result = await testModelConnection(withDraftCredentials(provider, body), modelId, {
    model: provider.models.find((m) => m.id === modelId)
  })
  return c.json(result)
})

app.post('/api/providers/:id/fetch-models', async (c) => {
  const provider = requireProvider(c.req.param('id'))
  const body = await readJson(c).catch(() => ({}))
  const result = await fetchProviderModels(withDraftCredentials(provider, body))
  // Enrich upstream model lists with bundled catalog metadata when the upstream only returns IDs.
  result.models = result.models.map((model) =>
    fillModelAutoMetadata(model, { fillName: !model.name || model.name === model.id })
  )
  return c.json(result)
})

app.post('/api/providers/:id/models', async (c) => {
  const provider = requireProvider(c.req.param('id'))
  const body = await readJson(c)
  const incoming = normalizeModels(body.models ?? (body.id ? [body] : []), body.source === 'manual' ? 'manual' : 'fetched')
  const existing = new Set(provider.models.map((m) => m.id))
  let added = 0
  for (const model of incoming) {
    if (existing.has(model.id)) continue
    existing.add(model.id)
    provider.models.push(model)
    added++
  }
  provider.updatedAt = new Date().toISOString()
  persist()
  return c.json({ provider, added })
})

function parseTokenField(value: unknown, field: string): number | null {
  if (value === null || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) throw new GatewayError(`${field} 需为正数`, 400, 'invalid_input')
  return Math.min(MAX_MODEL_TOKENS, Math.floor(n))
}

function parseCapabilitiesField(value: unknown): string[] | null {
  if (value === null) return null
  if (!Array.isArray(value)) throw new GatewayError('capabilities 必须是字符串数组', 400, 'invalid_input')
  const out: string[] = []
  for (const item of value) {
    const text = typeof item === 'string' ? item.trim().slice(0, 40) : ''
    if (!text) continue
    if (!out.includes(text)) out.push(text)
    if (out.length >= 20) break
  }
  return out.length > 0 ? out : null
}

function parseModalitiesField(value: unknown, allowed: readonly string[], field: string): string[] | null {
  if (value === null) return null
  if (!Array.isArray(value)) throw new GatewayError(`${field} 必须是字符串数组`, 400, 'invalid_input')
  const out: string[] = []
  for (const item of value) {
    const text = typeof item === 'string' ? item.trim().toLowerCase() : ''
    if (!text || !allowed.includes(text)) throw new GatewayError(`${field} 包含不支持的取值：${String(item)}`, 400, 'invalid_input')
    if (!out.includes(text)) out.push(text)
  }
  return out.length > 0 ? out : null
}

function parseReasoningField(value: unknown): ModelReasoning | null {
  if (value === null) return null
  if (typeof value !== 'object' || Array.isArray(value)) throw new GatewayError('reasoning 必须是对象或 null', 400, 'invalid_input')
  const raw = value as Record<string, any>
  if (raw.supportedEfforts !== undefined && !Array.isArray(raw.supportedEfforts)) {
    throw new GatewayError('supportedEfforts 必须是字符串数组', 400, 'invalid_input')
  }
  const efforts: string[] = []
  for (const item of (raw.supportedEfforts as unknown[]) || []) {
    const text = typeof item === 'string' ? item.trim().toLowerCase() : ''
    if (!/^[a-z0-9][a-z0-9._-]{0,19}$/.test(text)) throw new GatewayError(`不支持的思考档位：${String(item)}`, 400, 'invalid_input')
    if (!efforts.includes(text)) efforts.push(text)
  }
  if (efforts.length > 12) throw new GatewayError('思考档位最多 12 个', 400, 'invalid_input')
  let defaultEffort: string | undefined
  if (raw.defaultEffort !== undefined && raw.defaultEffort !== null && String(raw.defaultEffort).trim() !== '') {
    defaultEffort = String(raw.defaultEffort).trim().toLowerCase()
    if (!/^[a-z0-9][a-z0-9._-]{0,19}$/.test(defaultEffort)) {
      throw new GatewayError(`不支持的默认思考档位：${String(raw.defaultEffort)}`, 400, 'invalid_input')
    }
    if (efforts.length > 0 && !efforts.includes(defaultEffort)) throw new GatewayError('默认思考档位必须在可选档位中', 400, 'invalid_input')
  }
  const result: ModelReasoning = {}
  if (efforts.length > 0) result.supportedEfforts = efforts
  if (defaultEffort) result.defaultEffort = defaultEffort
  if (raw.thinkingTokenLimits !== undefined && raw.thinkingTokenLimits !== null) {
    if (typeof raw.thinkingTokenLimits !== 'object' || Array.isArray(raw.thinkingTokenLimits)) {
      throw new GatewayError('thinkingTokenLimits 必须是对象', 400, 'invalid_input')
    }
    const limits = raw.thinkingTokenLimits as Record<string, any>
    const minRaw = limits.min
    const maxRaw = limits.max
    const min = minRaw === undefined || minRaw === null || minRaw === '' ? undefined : Number(minRaw)
    const max = maxRaw === undefined || maxRaw === null || maxRaw === '' ? undefined : Number(maxRaw)
    if (min !== undefined && (!Number.isFinite(min) || min < 0)) throw new GatewayError('思考预算下限需为非负数字', 400, 'invalid_input')
    if (max !== undefined && (!Number.isFinite(max) || max <= 0)) throw new GatewayError('思考预算上限需为正数', 400, 'invalid_input')
    if (min !== undefined && max !== undefined && min > max) throw new GatewayError('思考预算下限不能大于上限', 400, 'invalid_input')
    if (min !== undefined || max !== undefined) {
      result.thinkingTokenLimits = {
        ...(min !== undefined ? { min: Math.min(MAX_MODEL_TOKENS, Math.floor(min)) } : {}),
        ...(max !== undefined ? { max: Math.min(MAX_MODEL_TOKENS, Math.floor(max)) } : {})
      }
    }
  }
  return result
}

/** Apply manually edited metadata fields and track them in `manualFields`. */
function applyModelMetadataPatch(model: ModelConfig, body: Record<string, any>): void {
  const updates: Array<[ModelManualField, unknown]> = []
  if (body.contextWindow !== undefined) updates.push(['contextWindow', parseTokenField(body.contextWindow, '上下文窗口')])
  if (body.maxOutputTokens !== undefined) updates.push(['maxOutputTokens', parseTokenField(body.maxOutputTokens, '最大输出')])
  if (body.capabilities !== undefined) updates.push(['capabilities', parseCapabilitiesField(body.capabilities)])
  if (body.inputModalities !== undefined) updates.push(['inputModalities', parseModalitiesField(body.inputModalities, INPUT_MODALITIES, '输入能力')])
  if (body.outputModalities !== undefined) updates.push(['outputModalities', parseModalitiesField(body.outputModalities, OUTPUT_MODALITIES, '输出能力')])
  if (body.reasoning !== undefined) updates.push(['reasoning', parseReasoningField(body.reasoning)])
  const manual = new Set(sanitizeManualFields(model.manualFields))
  for (const [field, value] of updates) {
    if (value === null || value === undefined) {
      delete (model as Record<string, any>)[field]
      manual.delete(field)
    } else {
      ;(model as Record<string, any>)[field] = value
      manual.add(field)
    }
  }
  if (body.name !== undefined) {
    model.name = String(body.name).trim().slice(0, 200) || model.id
    manual.add('name')
  }
  if (manual.size > 0) model.manualFields = MANUAL_MODEL_FIELDS.filter((field) => manual.has(field))
  else delete model.manualFields
  if (body.providerOverride !== undefined) {
    const override = validateModelProviderOverride(body.providerOverride)
    if (override) model.providerOverride = override
    else delete model.providerOverride
  }
  if (body.quotaMultiplier !== undefined) {
    if (body.quotaMultiplier === null || body.quotaMultiplier === '') {
      delete model.quotaMultiplier
    } else {
      const multiplier = Number(body.quotaMultiplier)
      if (!Number.isFinite(multiplier) || multiplier < QUOTA_MULTIPLIER_MIN || multiplier > QUOTA_MULTIPLIER_MAX) {
        throw new GatewayError(`模型倍率需为 ${QUOTA_MULTIPLIER_MIN}–${QUOTA_MULTIPLIER_MAX} 之间的数字`, 400, 'invalid_input')
      }
      const rounded = Math.round(multiplier * 100) / 100
      if (rounded === 1) delete model.quotaMultiplier
      else model.quotaMultiplier = rounded
    }
  }
}

/** Reset a normal provider model's metadata to catalog defaults (clears manual overrides). */
function restoreAutoModelMetadata(model: ModelConfig, presetId: string | undefined): void {
  const preset = getPreset(presetId)
  const auto = preset?.suggestedModels.find((item) => item.id === model.id) ?? findCatalogModelMeta(model.id)
  model.name = auto?.name?.trim() || model.id
  for (const field of MANUAL_MODEL_FIELDS) {
    if (field !== 'name') delete (model as Record<string, any>)[field]
  }
  delete model.manualFields
  if (auto) {
    const capabilities = sanitizeCapabilities(auto.capabilities)
    if (capabilities) model.capabilities = capabilities
    const contextWindow = positiveInt(auto.contextWindow)
    if (contextWindow) model.contextWindow = contextWindow
    const maxOutputTokens = positiveInt(auto.maxOutputTokens)
    if (maxOutputTokens) model.maxOutputTokens = maxOutputTokens
    const inputModalities = sanitizeInputModalities(auto.inputModalities)
    if (inputModalities) model.inputModalities = inputModalities
    const outputModalities = sanitizeOutputModalities(auto.outputModalities)
    if (outputModalities) model.outputModalities = outputModalities
    const reasoning = sanitizeReasoning(auto.reasoning)
    if (reasoning) model.reasoning = reasoning
  }
  applyInferredModelMetadata(model)
}

app.patch('/api/providers/:id/models', async (c) => {
  const providerId = c.req.param('id')
  const body = await readJson(c)
  const modelId = String(body.modelId ?? '')
  const cloud = providerId === CHERRY_CLOUD_PROVIDER_ID
  const provider = cloud ? null : requireProvider(providerId)
  const models = cloud ? getState().cherryCloud.models : provider!.models
  const model = models.find((m) => m.id === modelId)
  if (!model) throw new GatewayError('模型不存在', 404, 'not_found')
  if (body.restoreAuto === true) {
    if (cloud) {
      const previousManual = model.manualFields
      delete model.manualFields
      try {
        await syncCherryCloudModels()
      } catch (error) {
        model.manualFields = previousManual
        throw error
      }
      return c.json({ provider: getCherryCloudProvider(), model: getState().cherryCloud.models.find((m) => m.id === modelId) || null })
    }
    restoreAutoModelMetadata(model, provider!.presetId)
  } else {
    if (body.enabled !== undefined) model.enabled = Boolean(body.enabled)
    applyModelMetadataPatch(model, body)
  }
  if (cloud) {
    persist()
    return c.json({ provider: getCherryCloudProvider(), model })
  }
  provider!.updatedAt = new Date().toISOString()
  persist()
  return c.json({ provider: provider!, model })
})

app.delete('/api/providers/:id/models', (c) => {
  const provider = requireProvider(c.req.param('id'))
  const modelId = c.req.query('modelId') || ''
  const before = provider.models.length
  provider.models = provider.models.filter((m) => m.id !== modelId)
  if (provider.models.length === before) throw new GatewayError('模型不存在', 404, 'not_found')
  provider.updatedAt = new Date().toISOString()
  persist()
  return c.json({ provider })
})

app.post('/api/providers/:id/models/sync-auto', (c) => {
  const provider = requireProvider(c.req.param('id'))
  for (const model of provider.models) restoreAutoModelMetadata(model, provider.presetId)
  provider.updatedAt = new Date().toISOString()
  persist()
  return c.json({ provider, updated: provider.models.length })
})

app.post('/api/providers/:id/models/bulk', async (c) => {
  const provider = requireProvider(c.req.param('id'))
  const body = await readJson(c)
  const action = String(body.action || '')
  if (action === 'enable-all') provider.models.forEach((m) => (m.enabled = true))
  else if (action === 'disable-all') provider.models.forEach((m) => (m.enabled = false))
  else if (action === 'remove-disabled') provider.models = provider.models.filter((m) => m.enabled)
  else throw new GatewayError('不支持的批量操作', 400, 'invalid_input')
  provider.updatedAt = new Date().toISOString()
  persist()
  return c.json({ provider })
})

// ---------------------------------------------------------------------------
// Gateway (admin API)
// ---------------------------------------------------------------------------

const publicKey = toPublicKeyInfo

function existingMcpServerIds(): Set<string> {
  return new Set(getState().mcpServers.map((server) => server.id))
}

function includeLogsQuery(c: Context): boolean {
  const raw = String(c.req.query('includeLogs') ?? '').trim().toLowerCase()
  return raw === '1' || raw === 'true'
}

function buildGatewayState(origin: string, includeLogs = false): GatewayState {
  const state = getState()
  const logs = state.logs
  const successLogs = logs.filter((log) => log.status === 'success')
  return {
    enabled: state.gateway.enabled,
    endpoint: `${origin}/v1`,
    keys: state.gateway.keys.map(publicKey),
    // Logs can be ~150 KB; only include them when explicitly requested (/api/gateway/logs is preferred).
    logs: includeLogs ? logs : [],
    models: listGatewayModels(),
    stats: {
      totalRequests: logs.length,
      successRequests: successLogs.length,
      totalTokens: logs.reduce((sum, log) => sum + (log.totalTokens || 0), 0),
      totalCachedTokens: logs.reduce((sum, log) => sum + (log.cachedTokens || 0), 0),
      totalPromptTokens: logs.reduce((sum, log) => sum + (log.promptTokens || 0), 0)
    }
  }
}

/**
 * Public origin for UI-displayed endpoints. Forwarded headers are only honored when the request
 * comes directly from a trusted reverse proxy (loopback / private by default, or
 * CHERRY_WEB_TRUSTED_PROXIES), so HTTPS reverse proxies show `https://<domain>/v1`.
 */
function originOf(c: Context): string {
  let peerAddress: string | undefined
  try {
    peerAddress = getConnInfo(c).remote.address
  } catch {
    peerAddress = undefined
  }
  return resolveRequestOrigin({
    requestUrl: c.req.url,
    peerAddress,
    forwardedProto: c.req.header('x-forwarded-proto'),
    forwardedHost: c.req.header('x-forwarded-host'),
    forwardedPort: c.req.header('x-forwarded-port'),
    trustedProxies: process.env.CHERRY_WEB_TRUSTED_PROXIES
  })
}

function restartExtensionRuntimes(): void {
  // Channels / tasks keep in-memory runtimes: restart Telegram pollers after a backup restore.
  shutdownChannels()
  startAllChannels()
  reloadModelGroupsAfterRestore()
}

function buildOverviewState(): OverviewState {
  const state = getState()
  const servers = listMcpServers()
  const knowledge = buildKnowledgeState()
  const memory = buildMemoryState()
  const tasks = buildTasksState()
  const prompts = buildPromptLibraryState()
  const skills = buildSkillsState()
  return {
    counts: {
      providers: state.providers.length,
      enabledModels: listGatewayModels().length,
      gatewayEnabled: state.gateway.enabled,
      mcpGatewayEnabled: state.mcpGateway.enabled,
      mcpServers: servers.length,
      mcpConnected: servers.filter((server) => server.status === 'connected').length,
      knowledgeBases: knowledge.bases.length,
      knowledgeDocuments: knowledge.documents.length,
      knowledgeChunks: knowledge.totalChunks,
      memoryRecords: memory.total,
      tasks: tasks.tasks.length,
      tasksEnabled: tasks.tasks.filter((task) => task.enabled).length,
      promptTemplates: prompts.prompts.length,
      skills: skills.skills.length,
      aliases: state.governance.aliases.length,
      modelGroups: state.modelGroups.length,
      exposedModels: listRealGatewayModels({ onlyPublic: true }).length,
      channels: state.channels.length,
      channelsEnabled: state.channels.filter((channel) => channel.enabled).length,
      miniApps: state.miniApps.apps.length,
      miniAppsEnabled: state.miniApps.apps.filter((app) => app.enabled).length
    },
    usage: buildUsageDashboard(),
    audit: state.governance.audit.slice(0, 12)
  }
}

app.get('/api/gateway', (c) => c.json(buildGatewayState(originOf(c), includeLogsQuery(c))))

app.patch('/api/gateway', async (c) => {
  const body = await readJson(c)
  if (body.enabled !== undefined) getState().gateway.enabled = Boolean(body.enabled)
  persist()
  return c.json(buildGatewayState(originOf(c), includeLogsQuery(c)))
})

app.get('/api/gateway/keys', (c) => c.json({ keys: getState().gateway.keys.map(publicKey) }))

app.get('/api/gateway/keys/:id/secret', (c) => {
  const record = getState().gateway.keys.find((k) => k.id === c.req.param('id'))
  if (!record) throw new GatewayError('密钥不存在', 404, 'not_found')
  const key = record.keyEnc ? decryptSecret(record.keyEnc) : ''
  if (!key) {
    throw new GatewayError('该密钥创建于旧版本，服务端只保存了哈希，无法复制明文；请先轮转密钥生成新密钥后再复制', 409, 'key_secret_unavailable')
  }
  return c.json({ key })
})

app.post('/api/gateway/keys/:id/rotate', (c) => {
  const record = getState().gateway.keys.find((k) => k.id === c.req.param('id'))
  if (!record) throw new GatewayError('密钥不存在', 404, 'not_found')
  const key = generateGatewayKey()
  record.prefix = key.slice(0, 10)
  record.keyHash = sha256(key)
  record.keyEnc = encryptSecret(key)
  record.rotatedAt = new Date().toISOString()
  persist()
  return c.json({ key, keyInfo: publicKey(record) })
})

app.post('/api/gateway/keys', async (c) => {
  const body = await readJson(c)
  const state = getState()
  const name = String(body.name ?? '').trim().slice(0, 60) || `密钥 ${state.gateway.keys.length + 1}`
  const key = generateGatewayKey()
  const record: GatewayKeyRecord = {
    id: newId('key'),
    name,
    prefix: key.slice(0, 10),
    keyHash: sha256(key),
    keyEnc: encryptSecret(key),
    enabled: true,
    createdAt: new Date().toISOString(),
    rotatedAt: null,
    lastUsedAt: null,
    requestCount: 0,
    mcpAccess: normalizeMcpAccess(body.mcpAccess, existingMcpServerIds()),
    mcpRequestCount: 0,
    mcpLastUsedAt: null
  }
  state.gateway.keys.push(record)
  persist()
  return c.json({ key, keyInfo: publicKey(record) }, 201)
})

app.patch('/api/gateway/keys/:id', async (c) => {
  const body = await readJson(c)
  const record = getState().gateway.keys.find((k) => k.id === c.req.param('id'))
  if (!record) throw new GatewayError('密钥不存在', 404, 'not_found')
  if (body.name !== undefined) {
    const name = String(body.name).trim()
    if (!name) throw new GatewayError('密钥名称不能为空', 400, 'invalid_input')
    record.name = name.slice(0, 60)
  }
  if (body.enabled !== undefined) record.enabled = Boolean(body.enabled)
  if (body.mcpAccess !== undefined) record.mcpAccess = normalizeMcpAccess(body.mcpAccess, existingMcpServerIds())
  if (body.mcpTools !== undefined) {
    if (body.mcpTools === null) {
      delete record.mcpTools
    } else if (Array.isArray(body.mcpTools)) {
      const names: string[] = []
      for (const raw of body.mcpTools) {
        if (typeof raw !== 'string') continue
        const name = raw.trim()
        if (name && !names.includes(name)) names.push(name)
        if (names.length >= 1000) break
      }
      record.mcpTools = names
    } else {
      throw new GatewayError('mcpTools 必须是字符串数组或 null', 400, 'invalid_input')
    }
  }
  if (body.limits !== undefined) {
    if (body.limits === null) {
      delete record.limits
    } else if (body.limits && typeof body.limits === 'object' && !Array.isArray(body.limits)) {
      const limits: { dailyRequests?: number; monthlyTokens?: number } = {}
      const dailyRaw = (body.limits as Record<string, any>).dailyRequests
      if (dailyRaw !== undefined && dailyRaw !== null && dailyRaw !== '' && Number(dailyRaw) !== 0) {
        const daily = Number(dailyRaw)
        if (!Number.isInteger(daily) || daily < 1 || daily > 10_000_000) {
          throw new GatewayError('limits.dailyRequests 需为 1-10000000 的整数（留空或 0 表示不限）', 400, 'invalid_input')
        }
        limits.dailyRequests = daily
      }
      const monthlyRaw = (body.limits as Record<string, any>).monthlyTokens
      if (monthlyRaw !== undefined && monthlyRaw !== null && monthlyRaw !== '' && Number(monthlyRaw) !== 0) {
        const monthly = Number(monthlyRaw)
        if (!Number.isInteger(monthly) || monthly < 1 || monthly > 1_000_000_000) {
          throw new GatewayError('limits.monthlyTokens 需为 1-1000000000 的整数（留空或 0 表示不限）', 400, 'invalid_input')
        }
        limits.monthlyTokens = monthly
      }
      if (limits.dailyRequests || limits.monthlyTokens) record.limits = limits
      else delete record.limits
    } else {
      throw new GatewayError('limits 必须是对象或 null', 400, 'invalid_input')
    }
  }
  persist()
  return c.json({ keyInfo: publicKey(record) })
})

app.delete('/api/gateway/keys/:id', (c) => {
  const state = getState()
  const before = state.gateway.keys.length
  state.gateway.keys = state.gateway.keys.filter((k) => k.id !== c.req.param('id'))
  if (state.gateway.keys.length === before) throw new GatewayError('密钥不存在', 404, 'not_found')
  persist()
  return c.json({ ok: true })
})

app.get('/api/gateway/logs', (c) => c.json({ logs: getState().logs }))

app.delete('/api/gateway/logs', (c) => {
  const state = getState()
  state.logs = []
  state.gateway.keys.forEach((key) => {
    key.requestCount = 0
    key.lastUsedAt = null
  })
  persist()
  return c.json({ ok: true })
})

function chatResponse(c: Context, result: ChatHandlerResult): Response {
  if (result.stream) {
    return new Response(result.stream, { status: result.status, headers: result.headers })
  }
  return c.json(result.json ?? {}, result.status as any)
}

app.post('/api/gateway/chat', async (c) => {
  let body: any
  try {
    body = await c.req.json()
  } catch {
    const failure = openaiError('请求体不是有效的 JSON', 400, 'invalid_json')
    return c.json(failure.json, failure.status as any)
  }
  const result = await handleChatRequest({ body, signal: c.req.raw.signal, keyName: 'Playground' })
  return chatResponse(c, result)
})

// ---------------------------------------------------------------------------
// Gateway (public, OpenAI-compatible API)
// ---------------------------------------------------------------------------

const gatewayCors = cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'x-api-key', 'anthropic-version', 'anthropic-beta', 'OpenAI-Organization', 'OpenAI-Project'],
  exposeHeaders: ['x-request-id'],
  maxAge: 86400
})
app.use('/v1/*', gatewayCors)

function extractGatewayToken(c: Context): string | undefined {
  const authorization = c.req.header('authorization') || c.req.header('Authorization')
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
    if (match) return match[1].trim()
    return undefined
  }
  const apiKey = c.req.header('x-api-key')
  return apiKey ? apiKey.trim() : undefined
}

function authFailure(c: Context, status: number, message: string): Response {
  const failure = openaiError(
    message,
    status,
    status === 401 ? 'invalid_api_key' : status === 403 ? 'key_disabled' : status === 429 ? 'quota_exceeded' : 'gateway_disabled'
  )
  return c.json(failure.json, failure.status as any)
}

app.get('/v1/models', (c) => {
  const auth = authenticateGatewayKey(extractGatewayToken(c))
  if (!auth.ok) return authFailure(c, auth.status, auth.message)
  // Anthropic SDK / clients always send `anthropic-version`; answer with their paginated shape.
  if (c.req.header('anthropic-version')) return c.json(buildAnthropicModelsResponse())
  return c.json(buildModelsResponse())
})

app.post('/v1/chat/completions', async (c) => {
  const auth = authenticateGatewayKey(extractGatewayToken(c))
  if (!auth.ok) return authFailure(c, auth.status, auth.message)
  let body: any
  try {
    body = await c.req.json()
  } catch {
    const failure = openaiError('请求体不是有效的 JSON', 400, 'invalid_json')
    return c.json(failure.json, failure.status as any)
  }
  const result = await handleChatRequest({ body, signal: c.req.raw.signal, key: auth.key })
  return chatResponse(c, result)
})

app.post('/v1/embeddings', async (c) => {
  const auth = authenticateGatewayKey(extractGatewayToken(c))
  if (!auth.ok) return authFailure(c, auth.status, auth.message)
  let body: any
  try {
    body = await c.req.json()
  } catch {
    const failure = openaiError('请求体不是有效的 JSON', 400, 'invalid_json')
    return c.json(failure.json, failure.status as any)
  }
  const result = await handleEmbeddingsRequest({ body, signal: c.req.raw.signal, key: auth.key })
  return c.json(result.json, result.status as any)
})

app.post('/v1/images/generations', async (c) => {
  const auth = authenticateGatewayKey(extractGatewayToken(c))
  if (!auth.ok) return authFailure(c, auth.status, auth.message)
  let body: any
  try {
    body = await c.req.json()
  } catch {
    const failure = openaiError('请求体不是有效的 JSON', 400, 'invalid_json')
    return c.json(failure.json, failure.status as any)
  }
  const result = await handleImageGenerationRequest({ body, signal: c.req.raw.signal, key: auth.key })
  return chatResponse(c, result)
})

app.post('/v1/audio/speech', async (c) => {
  const auth = authenticateGatewayKey(extractGatewayToken(c))
  if (!auth.ok) return authFailure(c, auth.status, auth.message)
  let body: any
  try {
    body = await c.req.json()
  } catch {
    const failure = openaiError('请求体不是有效的 JSON', 400, 'invalid_json')
    return c.json(failure.json, failure.status as any)
  }
  const result = await handleSpeechRequest({ body, signal: c.req.raw.signal, key: auth.key })
  if (result.audio) {
    return new Response(result.audio as unknown as BodyInit, {
      status: result.status,
      headers: { 'Content-Type': result.contentType || 'audio/mpeg', 'Cache-Control': 'no-store' }
    })
  }
  return c.json(result.json ?? {}, result.status as any)
})

app.post('/v1/audio/transcriptions', async (c) => {
  const auth = authenticateGatewayKey(extractGatewayToken(c))
  if (!auth.ok) return authFailure(c, auth.status, auth.message)
  const contentType = (c.req.header('content-type') || '').toLowerCase()
  if (!contentType.includes('multipart/form-data')) {
    const failure = openaiError('请使用 multipart/form-data 上传音频文件', 400, 'invalid_request')
    return c.json(failure.json, failure.status as any)
  }
  let form: Record<string, any>
  try {
    form = (await c.req.parseBody()) as Record<string, any>
  } catch {
    const failure = openaiError('无法解析 multipart 表单', 400, 'invalid_request')
    return c.json(failure.json, failure.status as any)
  }
  const result = await handleTranscriptionRequest({ form, signal: c.req.raw.signal, key: auth.key })
  if (result.bodyText !== undefined) {
    return new Response(result.bodyText, { status: result.status, headers: { 'Content-Type': result.contentType || 'application/json' } })
  }
  return c.json(result.json ?? {}, result.status as any)
})

app.post('/v1/rerank', async (c) => {
  const auth = authenticateGatewayKey(extractGatewayToken(c))
  if (!auth.ok) return authFailure(c, auth.status, auth.message)
  let body: any
  try {
    body = await c.req.json()
  } catch {
    const failure = openaiError('请求体不是有效的 JSON', 400, 'invalid_json')
    return c.json(failure.json, failure.status as any)
  }
  const result = await handleRerankRequest({ body, signal: c.req.raw.signal, key: auth.key })
  return chatResponse(c, result)
})

app.post('/v1/documents/extract', async (c) => {
  const auth = authenticateGatewayKey(extractGatewayToken(c))
  if (!auth.ok) return authFailure(c, auth.status, auth.message)
  let body: any
  try {
    body = await c.req.json()
  } catch {
    const failure = openaiError('请求体不是有效的 JSON', 400, 'invalid_json')
    return c.json(failure.json, failure.status as any)
  }
  try {
    return c.json(
      await extractDocument({
        filename: body?.filename,
        content: body?.content,
        content_base64: body?.content_base64 ?? body?.contentBase64,
        ocr: body?.ocr,
        ocrLang: body?.ocr_lang ?? body?.ocrLang
      })
    )
  } catch (error) {
    if (error instanceof GatewayError) {
      const status = error.status === 413 ? 413 : error.status === 404 ? 404 : error.status >= 500 ? 500 : 400
      const failure = openaiError(error.message, status, error.code)
      return c.json(failure.json, failure.status as any)
    }
    throw error
  }
})

// ---------------------------------------------------------------------------
// Extensions: IM channels, Mini Apps, backup & restore (admin API)
// ---------------------------------------------------------------------------

app.get('/api/channels', (c) => c.json(buildChannelsState()))

app.post('/api/channels', async (c) => {
  const body = await readJson(c)
  return c.json(createChannel(body), 201)
})

app.patch('/api/channels/:id', async (c) => {
  const body = await readJson(c)
  return c.json(updateChannel(c.req.param('id'), body))
})

app.delete('/api/channels/:id', (c) => c.json(deleteChannel(c.req.param('id'))))

app.get('/api/apps', (c) => c.json(buildMiniAppsState()))

app.patch('/api/apps', async (c) => {
  const body = await readJson(c)
  return c.json(updateMiniAppsSettings({ enabled: body.enabled }))
})

app.post('/api/apps', async (c) => {
  const body = await readJson(c)
  return c.json(createMiniApp(body), 201)
})

app.patch('/api/apps/:id', async (c) => {
  const body = await readJson(c)
  return c.json(updateMiniApp(c.req.param('id'), body))
})

app.delete('/api/apps/:id', (c) => c.json(deleteMiniApp(c.req.param('id'))))

app.get('/api/backup', (c) => c.json(buildBackupState()))

app.patch('/api/backup', async (c) => {
  const body = await readJson(c)
  return c.json(updateBackupConfig({ webdav: body.webdav }))
})

app.get('/api/backup/export', (c) => {
  c.header('Content-Disposition', 'attachment; filename="cherry-studio-web-backup.json"')
  return c.json(buildBackupSnapshot())
})

app.post('/api/backup/import', async (c) => {
  const body = await readJson(c)
  const restored = applyBackupSnapshot(body?.snapshot ?? body)
  restartExtensionRuntimes()
  return c.json({ ok: true, restored, backup: buildBackupState() })
})

app.post('/api/backup/webdav/upload', async (c) => c.json(await uploadBackupToWebDav()))

app.post('/api/backup/webdav/download', async (c) => {
  const result = await restoreBackupFromWebDav()
  if (result.ok) restartExtensionRuntimes()
  return c.json(result)
})

app.get('/v1/skills', (c) => {
  const auth = authenticateGatewayKey(extractGatewayToken(c))
  if (!auth.ok) return authFailure(c, auth.status, auth.message)
  const data = skillsAvailable()
    ? getState().skills.skills.map((skill) => ({
        id: skill.id,
        name: skill.name,
        slug: skill.slug,
        description: skill.description || '',
        tags: skill.tags,
        updatedAt: skill.updatedAt
      }))
    : []
  return c.json({ object: 'list', data })
})

app.get('/v1/skills/:ref', (c) => {
  const auth = authenticateGatewayKey(extractGatewayToken(c))
  if (!auth.ok) return authFailure(c, auth.status, auth.message)
  const skill = skillsAvailable() ? findSkill(c.req.param('ref')) : undefined
  if (!skill) {
    const failure = openaiError('未找到该 Skill，或 Skills 仓库未启用', 404, 'not_found')
    return c.json(failure.json, failure.status as any)
  }
  return c.json({
    id: skill.id,
    name: skill.name,
    slug: skill.slug,
    description: skill.description || '',
    tags: skill.tags,
    content: skill.content,
    updatedAt: skill.updatedAt
  })
})

// ---------------------------------------------------------------------------
// Gateway (public, Anthropic Messages compatible API)
// ---------------------------------------------------------------------------

function anthropicFailure(c: Context, status: number, message: string): Response {
  const failure = anthropicError(message, status)
  return c.json(failure.json, failure.status as any)
}

app.post('/v1/messages', async (c) => {
  const auth = authenticateGatewayKey(extractGatewayToken(c))
  if (!auth.ok) return anthropicFailure(c, auth.status, auth.message)
  let body: any
  try {
    body = await c.req.json()
  } catch {
    return anthropicFailure(c, 400, '请求体不是有效的 JSON')
  }
  const result = await handleAnthropicMessagesRequest({ body, signal: c.req.raw.signal, key: auth.key })
  return chatResponse(c, result)
})

app.post('/v1/messages/count_tokens', async (c) => {
  const auth = authenticateGatewayKey(extractGatewayToken(c))
  if (!auth.ok) return anthropicFailure(c, auth.status, auth.message)
  let body: any
  try {
    body = await c.req.json()
  } catch {
    return anthropicFailure(c, 400, '请求体不是有效的 JSON')
  }
  const result = handleAnthropicCountTokens(body)
  return c.json(result.json, result.status as any)
})

app.post('/v1/responses', async (c) => {
  const auth = authenticateGatewayKey(extractGatewayToken(c))
  if (!auth.ok) return authFailure(c, auth.status, auth.message)
  let body: any
  try {
    body = await c.req.json()
  } catch {
    const failure = openaiError('请求体不是有效的 JSON', 400, 'invalid_json')
    return c.json(failure.json, failure.status as any)
  }
  const result = await handleResponsesRequest({ body, signal: c.req.raw.signal, key: auth.key })
  return chatResponse(c, result)
})

// ---------------------------------------------------------------------------
// MCP aggregated gateway (public, Streamable HTTP, stateless)
// ---------------------------------------------------------------------------

const mcpGatewayCors = cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'x-api-key', 'Accept', 'Mcp-Session-Id', 'MCP-Protocol-Version', 'Last-Event-ID'],
  exposeHeaders: ['Mcp-Session-Id', 'MCP-Protocol-Version'],
  maxAge: 86400
})
app.use('/mcp', mcpGatewayCors)
app.use('/mcp/*', mcpGatewayCors)

const handleMcpGateway = (c: Context) => handleMcpGatewayRequest(c.req.raw, originOf(c))
app.all('/mcp', handleMcpGateway)
app.all('/mcp/', handleMcpGateway)

// MCP aggregated gateway (admin API)

app.get('/api/mcp/gateway', (c) => c.json(buildMcpGatewayState(originOf(c), includeLogsQuery(c))))

app.patch('/api/mcp/gateway', async (c) => {
  const body = await readJson(c)
  if (body.enabled !== undefined) getState().mcpGateway.enabled = Boolean(body.enabled)
  persist()
  return c.json(buildMcpGatewayState(originOf(c), includeLogsQuery(c)))
})

app.get('/api/mcp/gateway/logs', (c) => c.json({ logs: getState().mcpGateway.logs }))

app.delete('/api/mcp/gateway/logs', (c) => {
  clearMcpGatewayLogs()
  return c.json({ ok: true })
})

// Built-in web tools (web_search / web_fetch configuration)

app.get('/api/web-tools', (c) => c.json(getState().webTools))

app.patch('/api/web-tools', async (c) => {
  const body = await readJson(c)
  const webTools = getState().webTools
  if (body.enabled !== undefined) webTools.enabled = Boolean(body.enabled)
  if (body.search !== undefined) {
    if (!body.search || typeof body.search !== 'object' || Array.isArray(body.search)) {
      throw new GatewayError('search 必须是对象', 400, 'invalid_input')
    }
    if (body.search.provider !== undefined) webTools.search.provider = normalizeWebSearchProvider(body.search.provider)
    if (body.search.apiKey !== undefined) webTools.search.apiKey = String(body.search.apiKey ?? '').trim()
    if (body.search.baseUrl !== undefined) {
      const raw = String(body.search.baseUrl ?? '').trim()
      webTools.search.baseUrl = raw ? validateBaseUrl(raw, '搜索服务地址') : ''
    }
  }
  persist()
  return c.json(webTools)
})

app.post('/api/web-tools/test', async (c) => {
  const body = await readJson(c).catch(() => ({}) as any)
  const current = getState().webTools.search
  const search = { provider: current.provider, apiKey: current.apiKey, baseUrl: current.baseUrl }
  if (body?.search && typeof body.search === 'object' && !Array.isArray(body.search)) {
    if (body.search.provider !== undefined) search.provider = normalizeWebSearchProvider(body.search.provider)
    if (body.search.apiKey !== undefined) search.apiKey = String(body.search.apiKey ?? '').trim()
    if (body.search.baseUrl !== undefined) {
      const raw = String(body.search.baseUrl ?? '').trim()
      search.baseUrl = raw ? validateBaseUrl(raw, '搜索服务地址') : ''
    }
  }
  const query = typeof body?.query === 'string' && body.query.trim() ? body.query.trim().slice(0, 200) : 'Cherry Studio'
  const result = await testWebSearch(search, query)
  return c.json(result)
})

// ---------------------------------------------------------------------------
// Routing, usage dashboard, overview & audit (admin API)
// ---------------------------------------------------------------------------

app.get('/api/routing', (c) => c.json(buildRoutingState()))

app.patch('/api/routing', async (c) => {
  const body = await readJson(c)
  return c.json(updateRoutingSettings(body))
})

app.post('/api/aliases', async (c) => {
  const body = await readJson(c)
  return c.json(createAlias({ alias: body.alias, target: body.target }), 201)
})

app.patch('/api/aliases/:id', async (c) => {
  const body = await readJson(c)
  return c.json(updateAlias(c.req.param('id'), { alias: body.alias, target: body.target }))
})

app.delete('/api/aliases/:id', (c) => c.json(deleteAlias(c.req.param('id'))))

// ---------------------------------------------------------------------------
// Model groups (admin API)
// ---------------------------------------------------------------------------

app.get('/api/model-groups', (c) => c.json(buildModelGroupsState()))

app.post('/api/model-groups', async (c) => {
  const body = await readJson(c)
  return c.json(createModelGroup(body), 201)
})

app.patch('/api/model-groups/:id', async (c) => {
  const body = await readJson(c)
  return c.json(updateModelGroup(c.req.param('id'), body))
})

app.delete('/api/model-groups/:id', (c) => c.json(deleteModelGroup(c.req.param('id'))))

app.post('/api/model-groups/:id/health-check', async (c) => c.json(await triggerModelGroupHealthCheck(c.req.param('id'))))

app.post('/api/model-groups/:id/reset', (c) => c.json(resetModelGroupRuntime(c.req.param('id'))))

// Published single models ("对外模型"): only exposed models and enabled model groups reach /v1.
app.get('/api/exposed-models', (c) => c.json(buildExposedModelsState()))

app.post('/api/exposed-models', async (c) => {
  const body = await readJson(c)
  if (body && typeof body === 'object' && Array.isArray((body as any).items)) {
    return c.json(createExposedModels((body as any).items), 201)
  }
  return c.json(createExposedModel((body || {}) as any), 201)
})

app.patch('/api/exposed-models/:id', async (c) => {
  const body = await readJson(c)
  return c.json(updateExposedModel(c.req.param('id'), (body || {}) as any))
})

app.delete('/api/exposed-models/:id', (c) => c.json(deleteExposedModel(c.req.param('id'))))

app.get('/api/usage', (c) => {
  const daysRaw = c.req.query('days')
  const days = daysRaw && daysRaw !== 'all' ? Number(daysRaw) : undefined
  return c.json(
    buildUsageDashboard({
      ...(days !== undefined && Number.isFinite(days) && days > 0 ? { days } : {}),
      offset: Number(c.req.query('offset')) || 0,
      providerId: c.req.query('providerId') || undefined,
      modelKey: c.req.query('modelKey') || undefined,
      stat: (c.req.query('stat') as 'median' | 'mean' | 'p95' | undefined) || undefined
    })
  )
})

app.get('/api/overview', (c) => c.json(buildOverviewState()))

app.get('/api/audit', (c) => c.json({ logs: getState().governance.audit }))

app.delete('/api/audit/logs', (c) => {
  getState().governance.audit = []
  persist()
  return c.json({ ok: true })
})

// ---------------------------------------------------------------------------
// Skills registry (admin API; distributed via MCP tools skill_list / skill_get and /v1/skills)
// ---------------------------------------------------------------------------

app.get('/api/skills', (c) => c.json(buildSkillsState()))

app.patch('/api/skills', async (c) => {
  const body = await readJson(c)
  return c.json(updateSkillsSettings({ enabled: body.enabled }))
})

app.post('/api/skills', async (c) => {
  const body = await readJson(c)
  return c.json(createSkill(body), 201)
})

app.patch('/api/skills/:id', async (c) => {
  const body = await readJson(c)
  return c.json(updateSkill(c.req.param('id'), body))
})

app.delete('/api/skills/:id', (c) => c.json(deleteSkill(c.req.param('id'))))

// ---------------------------------------------------------------------------
// Document text extraction (admin API; also available to agents via /v1/documents/extract)
// ---------------------------------------------------------------------------

app.post('/api/documents/extract', async (c) => {
  const body = await readJson(c)
  return c.json(
    await extractDocument({
      filename: body.filename,
      content: body.content,
      content_base64: body.content_base64 ?? body.contentBase64,
      ocr: body.ocr,
      ocrLang: body.ocr_lang ?? body.ocrLang
    })
  )
})

// ---------------------------------------------------------------------------
// Cherry Plus / Cherry Cloud OAuth login (admin API)
// ---------------------------------------------------------------------------

app.get('/api/cherry-cloud', (c) => c.json(getCherryCloudStatus()))

app.post('/api/cherry-cloud/login/start', async (c) => {
  return c.json(await startCherryCloudLogin(c.req.header('origin')))
})

app.post('/api/cherry-cloud/login/cancel', (c) => c.json(cancelCherryCloudLogin()))

app.post('/api/cherry-cloud/login/complete', async (c) => {
  const body = await readJson(c)
  return c.json(await completeCherryCloudLogin(body.callbackUrl ?? body.callback_url))
})

app.post('/api/cherry-cloud/refresh', async (c) => c.json(await refreshCherryCloud()))

app.patch('/api/cherry-cloud', async (c) => {
  const body = await readJson(c)
  if (typeof body.enabled !== 'boolean') throw new GatewayError('请提供布尔值 enabled', 400, 'invalid_input')
  return c.json(setCherryCloudEnabled(body.enabled))
})

app.delete('/api/cherry-cloud', async (c) => c.json(await logoutCherryCloud()))

// ---------------------------------------------------------------------------
// Knowledge base (admin API)
// ---------------------------------------------------------------------------

app.get('/api/knowledge', (c) => c.json(buildKnowledgeState()))

app.patch('/api/knowledge', async (c) => {
  const body = await readJson(c)
  return c.json(
    updateKnowledgeSettings({
      ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      ...(body.embeddingModel !== undefined ? { embeddingModel: body.embeddingModel } : {})
    })
  )
})

app.post('/api/knowledge/bases', async (c) => {
  const body = await readJson(c)
  const state = createKnowledgeBase({ name: body.name, description: body.description })
  return c.json(state, 201)
})

app.patch('/api/knowledge/bases/:id', async (c) => {
  const body = await readJson(c)
  return c.json(updateKnowledgeBase(c.req.param('id'), { name: body.name, description: body.description }))
})

app.delete('/api/knowledge/bases/:id', (c) => c.json(deleteKnowledgeBase(c.req.param('id'))))

app.post('/api/knowledge/bases/:id/documents', async (c) => {
  const body = await readJson(c)
  const result = await addKnowledgeDocument(
    c.req.param('id'),
    { title: body.title, content: body.content, sourceName: body.sourceName },
    c.req.raw.signal
  )
  return c.json(result, 201)
})

app.delete('/api/knowledge/documents/:id', (c) => c.json(deleteKnowledgeDocument(c.req.param('id'))))

app.post('/api/knowledge/search', async (c) => {
  const body = await readJson(c)
  const result = await searchKnowledge(body.query, { baseId: body.baseId, topK: body.topK }, c.req.raw.signal)
  return c.json(result)
})

// ---------------------------------------------------------------------------
// Memory service (admin API)
// ---------------------------------------------------------------------------

app.get('/api/memory', (c) => c.json(buildMemoryState()))

app.patch('/api/memory', async (c) => {
  const body = await readJson(c)
  return c.json(updateMemorySettings({ enabled: body.enabled }))
})

app.post('/api/memory/records', async (c) => {
  const body = await readJson(c)
  const result = await addMemory(
    { content: body.content, namespace: body.namespace, tags: body.tags, id: body.id },
    c.req.raw.signal
  )
  return c.json(result, 201)
})

app.delete('/api/memory/records/:id', (c) => {
  deleteMemory(c.req.param('id'))
  return c.json(buildMemoryState())
})

app.delete('/api/memory/namespaces/:namespace', (c) => c.json(clearMemoryNamespace(c.req.param('namespace'))))

app.post('/api/memory/search', async (c) => {
  const body = await readJson(c)
  const result = await searchMemory(body.query, { namespace: body.namespace, topK: body.topK }, c.req.raw.signal)
  return c.json(result)
})

// ---------------------------------------------------------------------------
// Prompt library (admin API; exposed to agents as MCP Prompts `promptlib__*`)
// ---------------------------------------------------------------------------

app.get('/api/prompts', (c) => c.json(buildPromptLibraryState()))

app.patch('/api/prompts', async (c) => {
  const body = await readJson(c)
  return c.json(updatePromptLibrarySettings({ enabled: body.enabled }))
})

app.post('/api/prompts', async (c) => {
  const body = await readJson(c)
  return c.json(createPrompt(body), 201)
})

app.patch('/api/prompts/:id', async (c) => {
  const body = await readJson(c)
  return c.json(updatePrompt(c.req.param('id'), body))
})

app.delete('/api/prompts/:id', (c) => c.json(deletePrompt(c.req.param('id'))))

// ---------------------------------------------------------------------------
// Scheduled tasks (admin API)
// ---------------------------------------------------------------------------

app.get('/api/tasks', (c) => c.json(buildTasksState()))

app.post('/api/tasks', async (c) => {
  const body = await readJson(c)
  return c.json(createTask(body), 201)
})

app.delete('/api/tasks/logs', (c) => c.json(clearTaskLogs()))

app.patch('/api/tasks/:id', async (c) => {
  const body = await readJson(c)
  return c.json(updateTask(c.req.param('id'), body))
})

app.delete('/api/tasks/:id', (c) => c.json(deleteTask(c.req.param('id'))))

app.post('/api/tasks/:id/run', async (c) => {
  const result = await runTaskManually(c.req.param('id'))
  return c.json(result)
})

// Inbound webhook trigger (public, authenticated by the per-task hook token in the path)

const hookCors = cors({
  origin: '*',
  allowMethods: ['POST', 'OPTIONS'],
  allowHeaders: ['Content-Type'],
  maxAge: 86400
})
app.use('/hooks/*', hookCors)

app.post('/hooks/:token', async (c) => {
  let body: any = {}
  try {
    body = await c.req.json()
  } catch {
    body = {}
  }
  try {
    const result = await triggerTaskByHook(c.req.param('token'), typeof body?.prompt === 'string' ? body.prompt : undefined)
    return c.json({ ok: true, run: result.run })
  } catch (error) {
    if (error instanceof GatewayError) return c.json({ error: error.code, message: error.message }, error.status as any)
    throw error
  }
})

// Public inbound webhook for IM channels: POST /channels/<webhookToken>/message { text, sessionId? }

const channelCors = cors({
  origin: '*',
  allowMethods: ['POST', 'OPTIONS'],
  allowHeaders: ['Content-Type'],
  maxAge: 86400
})
app.use('/channels/*', channelCors)

app.post('/channels/:token/message', async (c) => {
  let body: any = {}
  try {
    body = await c.req.json()
  } catch {
    body = {}
  }
  try {
    const result = await triggerChannelByToken(c.req.param('token'), body && typeof body === 'object' && !Array.isArray(body) ? body : {})
    return c.json({ ok: true, reply: result.reply, sessionId: result.sessionId, channelId: result.channelId })
  } catch (error) {
    if (error instanceof GatewayError) return c.json({ error: error.code, message: error.message }, error.status as any)
    throw error
  }
})

// Public Mini App hosting (CSP sandbox -> opaque origin, no access to admin cookies / localStorage)

app.get('/apps/:slug', (c) => {
  const app = findPublicMiniApp(c.req.param('slug'))
  if (!app) return c.text('Mini App 不存在或未启用', 404)
  return new Response(app.html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': 'sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads'
    }
  })
})

// ---------------------------------------------------------------------------
// MCP servers
// ---------------------------------------------------------------------------

app.get('/api/mcp/templates', (c) => c.json({ templates: listMcpTemplates() }))

app.get('/api/mcp/servers', (c) => c.json({ servers: listMcpServers() }))

app.post('/api/mcp/servers', async (c) => {
  const body = (await readJson(c)) as McpServerInput
  const server = createMcpServer(body)
  return c.json({ server: toView(server) }, 201)
})

app.post('/api/mcp/import', async (c) => {
  const body = await readJson(c)
  let text: string
  if (typeof body.json === 'string') text = body.json
  else if (typeof body.text === 'string') text = body.text
  else text = JSON.stringify(body)
  const result = await importMcpJson(text)
  return c.json({ created: result.created.map(toView), errors: result.errors })
})

app.get('/api/mcp/servers/:id', (c) => {
  const server = getMcpServer(c.req.param('id'))
  if (!server) throw new GatewayError('MCP 服务器不存在', 404, 'not_found')
  return c.json({ server })
})

app.patch('/api/mcp/servers/:id', async (c) => {
  const body = (await readJson(c)) as Partial<McpServerInput>
  const server = await updateMcpServer(c.req.param('id'), body)
  return c.json({ server: toView(server) })
})

app.delete('/api/mcp/servers/:id', async (c) => {
  await deleteMcpServer(c.req.param('id'))
  return c.json({ ok: true })
})

app.post('/api/mcp/servers/:id/connect', async (c) => {
  const server = await connectMcpServer(c.req.param('id'))
  return c.json({ server })
})

app.post('/api/mcp/servers/:id/disconnect', async (c) => {
  const server = await disconnectMcpServer(c.req.param('id'))
  return c.json({ server })
})

app.post('/api/mcp/servers/:id/tools/call', async (c) => {
  const body = await readJson(c)
  const result = await callMcpTool(c.req.param('id'), String(body.name ?? ''), body.arguments && typeof body.arguments === 'object' ? body.arguments : {})
  return c.json({ result })
})

app.post('/api/mcp/servers/:id/prompts/get', async (c) => {
  const body = await readJson(c)
  const args: Record<string, string> = {}
  if (body.arguments && typeof body.arguments === 'object') {
    for (const [key, value] of Object.entries(body.arguments)) args[key] = String(value ?? '')
  }
  const result = await getMcpPrompt(c.req.param('id'), String(body.name ?? ''), args)
  return c.json({ result })
})

app.post('/api/mcp/servers/:id/resources/read', async (c) => {
  const body = await readJson(c)
  const result = await readMcpResource(c.req.param('id'), String(body.uri ?? ''))
  return c.json({ result })
})

// ---------------------------------------------------------------------------
// Static frontend (production build)
// ---------------------------------------------------------------------------

if (existsSync(resolve(DIST_DIR, 'index.html'))) {
  app.use('*', serveStatic({ root: DIST_DIR }))
  app.get('/', (c) => c.html(readFileSync(resolve(DIST_DIR, 'index.html'), 'utf8')))
} else if (!IS_PRODUCTION) {
  app.get('/', (c) =>
    c.html(
      `<main style="font-family:system-ui;padding:40px;line-height:1.7"><h2>Cherry Studio Web 后端已启动</h2><p>前端开发服务器请访问 <a href="http://localhost:5173">http://localhost:5173</a>，或先执行 <code>pnpm build</code> 后访问本端口。</p></main>`
    )
  )
} else {
  app.get('/', (c) => c.text('前端尚未构建，请先执行 pnpm build', 503))
}

const server = serve({ fetch: app.fetch, port: PORT, hostname: HOSTNAME }, (info) => {
  console.log('')
  console.log('  🍒 Cherry Studio Web')
  console.log(`  ➜  API / 网关:   http://${HOSTNAME === '0.0.0.0' ? 'localhost' : HOSTNAME}:${info.port}`)
  console.log(`  ➜  OpenAI 兼容端点: http://${HOSTNAME === '0.0.0.0' ? 'localhost' : HOSTNAME}:${info.port}/v1`)
  if (IS_PRODUCTION) {
    console.log(`  ➜  Web 界面:      http://${HOSTNAME === '0.0.0.0' ? 'localhost' : HOSTNAME}:${info.port}`)
  } else {
    console.log('  ➜  Web 界面:      http://localhost:5173 (Vite 开发服务器)')
  }
  if (adminAuthEnabled()) {
    console.log('  ➜  管理鉴权:      已启用（CHERRY_WEB_ADMIN_TOKEN）')
  } else if (!['127.0.0.1', 'localhost', '::1'].includes(HOSTNAME.toLowerCase())) {
    console.warn(`  ⚠  管理界面与 /api 未启用鉴权，但当前监听 HOST=${HOSTNAME}。请设置 CHERRY_WEB_ADMIN_TOKEN，或改回 HOST=127.0.0.1。`)
  }
  console.log(`  ➜  数据目录:      ${DATA_DIR}`)
  console.log('')
  // Bring enabled MCP servers online in the background so the aggregated /mcp endpoint is warm.
  void autoConnectEnabledMcpServers().catch((error) => console.error('[mcp] 自动连接已启用的 MCP 服务器失败：', error))
  // Start the always-on cron scheduler for scheduled tasks.
  startTaskScheduler()
  // Start Telegram polling for enabled IM channels.
  startAllChannels()
  // Refresh a persisted Cherry Cloud session and sync its entitled models in the background.
  initCherryCloudOnStartup()
  // Start active health checks for enabled model groups.
  startModelGroupHealthChecks()
})

let shuttingDown = false
async function shutdown(signal: string) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`\n[server] ${signal} received, closing MCP connections…`)
  stopTaskScheduler()
  shutdownChannels()
  shutdownCherryCloud()
  shutdownModelGroupHealthChecks()
  try {
    await shutdownMcp()
  } catch {
    // ignore
  }
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 1500).unref()
}
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
