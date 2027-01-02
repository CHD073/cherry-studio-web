/**
 * Backup & restore: full configuration snapshot export / import (secrets included in plaintext —
 * store it safely) plus manual WebDAV upload / download.
 */
import type {
  BackupState,
  ChannelRecord,
  GatewayLog,
  KnowledgeBase,
  KnowledgeChunk,
  KnowledgeDocument,
  McpGatewayLog,
  McpServerConfig,
  MemoryRecord,
  MiniAppRecord,
  ModelAlias,
  ModelConfig,
  ModelGroup,
  PromptTemplate,
  ProviderConfig,
  RoutingSettings,
  ScheduledTask,
  SkillRecord,
  WebToolsConfig
} from '../../shared/types'
import { normalizeProviderQuotaConfig, quotaMultiplierOrDefault, sanitizeProviderQuotaUsage } from '../../shared/quota'
import { storedModelMeta } from '../modelMeta'
import { sanitizeModelProviderOverride } from '../providerOverride'
import { getState, persist, type GatewayKeyRecord, type RuntimeState } from '../store'
import { GatewayError } from '../errors'
import { sanitizeModelGroups } from './modelGroups'
import { sanitizeExposedModels } from './exposedModels'

export interface BackupSnapshot {
  format: 'cherry-studio-web-backup'
  version: 1
  exportedAt: string
  data: {
    providers: ProviderConfig[]
    providerQuotas: RuntimeState['providerQuotas']
    providerQuotaUsage: RuntimeState['providerQuotaUsage']
    gateway: { enabled: boolean; keys: GatewayKeyRecord[]; logs: GatewayLog[] }
    mcpServers: McpServerConfig[]
    mcpGateway: { enabled: boolean }
    webTools: WebToolsConfig
    knowledge: RuntimeState['knowledge']
    memory: RuntimeState['memory']
    tasks: ScheduledTask[]
    promptLibrary: { enabled: boolean; prompts: PromptTemplate[] }
    skills: { enabled: boolean; skills: SkillRecord[] }
    governance: { aliases: ModelAlias[]; settings: RoutingSettings }
    modelGroups: ModelGroup[]
    exposedModels: RuntimeState['exposedModels']
    channels: ChannelRecord[]
    miniApps: { enabled: boolean; apps: MiniAppRecord[] }
  }
}

const WEBDAV_TIMEOUT_MS = 20000

function arr<T = any>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
}

/** Older backups stored model-group references as `group:<name>`; public IDs are plain names now. */
function stripLegacyGroupPrefix(value: unknown): string {
  const text = typeof value === 'string' ? value : ''
  return text.startsWith('group:') ? text.slice('group:'.length) : text
}

function obj(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : {}
}

function buildSnapshot(): BackupSnapshot {
  const state = getState()
  return {
    format: 'cherry-studio-web-backup',
    version: 1,
    exportedAt: new Date().toISOString(),
    data: {
      providers: state.providers,
      providerQuotas: state.providerQuotas,
      providerQuotaUsage: state.providerQuotaUsage,
      gateway: { enabled: state.gateway.enabled, keys: state.gateway.keys, logs: state.logs },
      mcpServers: state.mcpServers,
      mcpGateway: { enabled: state.mcpGateway.enabled },
      webTools: state.webTools,
      knowledge: state.knowledge,
      memory: state.memory,
      tasks: state.tasks.tasks,
      promptLibrary: state.promptLibrary,
      skills: state.skills,
      governance: { aliases: state.governance.aliases, settings: state.governance.settings },
      modelGroups: state.modelGroups,
      exposedModels: state.exposedModels,
      channels: state.channels,
      miniApps: state.miniApps
    }
  }
}

export function buildBackupSnapshot(): BackupSnapshot {
  return buildSnapshot()
}

export interface RestoreStats {
  providers: number
  gatewayKeys: number
  mcpServers: number
  knowledgeBases: number
  memoryRecords: number
  tasks: number
  prompts: number
  skills: number
  aliases: number
  modelGroups: number
  exposedModels: number
  channels: number
  miniApps: number
}

/** Replace all configuration sections with a validated snapshot. Usage counters, audit and logs are kept. */
export function applyBackupSnapshot(input: unknown): RestoreStats {
  const snapshot = obj(input)
  if (snapshot.format !== 'cherry-studio-web-backup' || snapshot.version !== 1) {
    throw new GatewayError('备份格式无效：需要 cherry-studio-web-backup v1 快照', 400, 'invalid_backup')
  }
  const data = obj(snapshot.data)
  const state = getState()
  const now = new Date().toISOString()

  state.providers = arr(data.providers)
    .filter((item) => item && typeof item.id === 'string')
    .map((item): ProviderConfig => ({
      id: String(item.id),
      ...(item.presetId ? { presetId: String(item.presetId) } : {}),
      name: String(item.name || item.id),
      protocol: item.protocol === 'anthropic' || item.protocol === 'gemini' ? item.protocol : 'openai',
      baseUrl: String(item.baseUrl || ''),
      apiKey: String(item.apiKey || ''),
      enabled: item.enabled !== false,
      ...(item.website ? { website: String(item.website) } : {}),
      ...(item.docsUrl ? { docsUrl: String(item.docsUrl) } : {}),
      ...(item.apiKeyUrl ? { apiKeyUrl: String(item.apiKeyUrl) } : {}),
      ...(item.color ? { color: String(item.color) } : {}),
      local: Boolean(item.local),
      models: arr<ModelConfig>(item.models)
        .filter((model) => model && typeof model.id === 'string')
        .map((model) => {
          const providerOverride = sanitizeModelProviderOverride(model.providerOverride)
          const quotaMultiplier = quotaMultiplierOrDefault(model.quotaMultiplier)
          return {
            id: String(model.id),
            name: String(model.name || model.id),
            enabled: model.enabled !== false,
            ...storedModelMeta(model),
            ...(providerOverride ? { providerOverride } : {}),
            ...(quotaMultiplier !== 1 ? { quotaMultiplier } : {}),
            ...(model.source ? { source: model.source } : {})
          }
        }),
      createdAt: item.createdAt || now,
      updatedAt: item.updatedAt || now
    }))
  state.providerQuotas = {}
  const storedQuotas = obj(data.providerQuotas)
  for (const [providerId, rawQuota] of Object.entries(storedQuotas)) {
    if (!providerId) continue
    state.providerQuotas[providerId] = normalizeProviderQuotaConfig(rawQuota)
  }
  state.providerQuotaUsage = {}
  const storedQuotaUsage = obj(data.providerQuotaUsage)
  for (const [providerId, rawUsage] of Object.entries(storedQuotaUsage)) {
    if (!providerId) continue
    state.providerQuotaUsage[providerId] = sanitizeProviderQuotaUsage(rawUsage)
  }

  const gateway = obj(data.gateway)
  state.gateway = {
    enabled: gateway.enabled !== false,
    keys: arr<GatewayKeyRecord>(gateway.keys)
      .filter((key) => key && typeof key.keyHash === 'string' && typeof key.prefix === 'string')
      .map((key) => ({
        id: String(key.id || `key_${String(key.prefix).slice(-6)}`),
        name: String(key.name || 'key'),
        prefix: String(key.prefix),
        keyHash: String(key.keyHash),
        ...(typeof key.keyEnc === 'string' && key.keyEnc ? { keyEnc: key.keyEnc } : {}),
        enabled: key.enabled !== false,
        createdAt: key.createdAt || now,
        rotatedAt: key.rotatedAt || null,
        lastUsedAt: key.lastUsedAt || null,
        requestCount: Number(key.requestCount) || 0,
        mcpAccess: key.mcpAccess === 'none' ? 'none' : Array.isArray(key.mcpAccess) ? key.mcpAccess.map(String) : 'all',
        ...(Array.isArray(key.mcpTools) ? { mcpTools: key.mcpTools.map(String) } : {}),
        ...(key.limits && typeof key.limits === 'object' ? { limits: key.limits } : {}),
        mcpRequestCount: Number(key.mcpRequestCount) || 0,
        mcpLastUsedAt: key.mcpLastUsedAt || null
      }))
  }

  state.logs = arr<GatewayLog>(gateway.logs)
    .filter((log) => log && typeof log.id === 'string' && typeof log.ts === 'string' && typeof log.keyName === 'string')
    .slice(0, 500)
  state.mcpServers = arr<McpServerConfig>(data.mcpServers)
    .filter((item) => item && typeof item.id === 'string' && typeof item.name === 'string')
    .map((item) => ({
      id: String(item.id),
      name: String(item.name),
      transport: item.transport === 'sse' || item.transport === 'http' ? item.transport : 'stdio',
      ...(item.command ? { command: String(item.command) } : {}),
      args: arr(item.args).map(String),
      ...(item.cwd ? { cwd: String(item.cwd) } : {}),
      env: Object.fromEntries(Object.entries(obj(item.env)).map(([k, v]) => [k, String(v)])),
      ...(item.url ? { url: String(item.url) } : {}),
      headers: Object.fromEntries(Object.entries(obj(item.headers)).map(([k, v]) => [k, String(v)])),
      enabled: item.enabled !== false,
      createdAt: item.createdAt || now,
      updatedAt: item.updatedAt || now
    }))
  state.mcpGateway = { enabled: obj(data.mcpGateway).enabled !== false, logs: [] as McpGatewayLog[] }

  const webTools = obj(data.webTools)
  const search = obj(webTools.search)
  state.webTools = {
    enabled: webTools.enabled !== false,
    search: {
      provider: ['tavily', 'exa', 'bocha', 'brave', 'searxng'].includes(search.provider) ? search.provider : 'tavily',
      apiKey: String(search.apiKey || ''),
      baseUrl: String(search.baseUrl || '')
    }
  }

  const knowledge = obj(data.knowledge)
  state.knowledge = {
    enabled: knowledge.enabled !== false,
    embeddingModel: typeof knowledge.embeddingModel === 'string' ? knowledge.embeddingModel : '',
    bases: arr<KnowledgeBase>(knowledge.bases)
      .filter((base) => base && typeof base.id === 'string' && typeof base.name === 'string')
      .map((base) => ({ id: base.id, name: base.name, ...(base.description ? { description: String(base.description) } : {}), createdAt: base.createdAt || now, updatedAt: base.updatedAt || now })),
    documents: arr<KnowledgeDocument>(knowledge.documents)
      .filter((doc) => doc && typeof doc.id === 'string' && typeof doc.baseId === 'string')
      .map((doc) => ({ id: doc.id, baseId: doc.baseId, title: String(doc.title || '未命名文档'), ...(doc.sourceName ? { sourceName: String(doc.sourceName) } : {}), chars: Number(doc.chars) || 0, chunkCount: Number(doc.chunkCount) || 0, createdAt: doc.createdAt || now })),
    chunks: arr<KnowledgeChunk>(knowledge.chunks)
      .filter((chunk) => chunk && typeof chunk.id === 'string' && typeof chunk.docId === 'string' && typeof chunk.baseId === 'string' && typeof chunk.text === 'string')
      .map((chunk) => ({ id: chunk.id, baseId: chunk.baseId, docId: chunk.docId, index: Number(chunk.index) || 0, text: chunk.text, embedding: arr<number>(chunk.embedding).map(Number) }))
  }

  const memory = obj(data.memory)
  state.memory = {
    enabled: memory.enabled !== false,
    records: arr<MemoryRecord>(memory.records)
      .filter((record) => record && typeof record.id === 'string' && typeof record.content === 'string')
      .map((record) => ({ id: record.id, namespace: String(record.namespace || 'default'), content: record.content, tags: arr(record.tags).map(String).slice(0, 10), embedding: arr<number>(record.embedding).map(Number), createdAt: record.createdAt || now, updatedAt: record.updatedAt || now }))
  }

  state.tasks = {
    tasks: arr<ScheduledTask>(data.tasks)
      .filter((task) => task && typeof task.id === 'string' && typeof task.name === 'string' && typeof task.schedule === 'string')
      .map((task) => ({
        id: task.id,
        name: task.name,
        schedule: task.schedule,
        enabled: task.enabled === true,
        model: stripLegacyGroupPrefix(task.model),
        ...(task.systemPrompt ? { systemPrompt: String(task.systemPrompt) } : {}),
        userPrompt: String(task.userPrompt || ''),
        maxTokens: Number(task.maxTokens) || 1024,
        ...(task.webhookUrl ? { webhookUrl: String(task.webhookUrl) } : {}),
        ...(task.webhookFormat ? { webhookFormat: task.webhookFormat } : {}),
        webhookEnabled: task.webhookEnabled === true,
        hookToken: String(task.hookToken || ''),
        createdAt: task.createdAt || now,
        updatedAt: task.updatedAt || now,
        lastRunAt: task.lastRunAt || null,
        lastStatus: task.lastStatus === 'success' || task.lastStatus === 'error' ? task.lastStatus : null,
        ...(task.lastError ? { lastError: String(task.lastError) } : {}),
        ...(task.lastOutput ? { lastOutput: String(task.lastOutput) } : {}),
        ...(typeof task.lastDurationMs === 'number' ? { lastDurationMs: task.lastDurationMs } : {}),
        runCount: Number(task.runCount) || 0,
        nextRunAt: null
      })),
    logs: []
  }

  const promptLibrary = obj(data.promptLibrary)
  state.promptLibrary = {
    enabled: promptLibrary.enabled !== false,
    prompts: arr<PromptTemplate>(promptLibrary.prompts)
      .filter((prompt) => prompt && typeof prompt.id === 'string' && typeof prompt.name === 'string' && typeof prompt.content === 'string')
      .map((prompt) => ({ id: prompt.id, name: prompt.name, ...(prompt.description ? { description: String(prompt.description) } : {}), content: prompt.content, tags: arr(prompt.tags).map(String).slice(0, 8), variables: arr(prompt.variables).map(String).slice(0, 30), createdAt: prompt.createdAt || now, updatedAt: prompt.updatedAt || now }))
  }

  const skills = obj(data.skills)
  state.skills = {
    enabled: skills.enabled !== false,
    skills: arr<SkillRecord>(skills.skills)
      .filter((skill) => skill && typeof skill.id === 'string' && typeof skill.name === 'string' && typeof skill.content === 'string')
      .map((skill) => ({ id: skill.id, name: skill.name, slug: String(skill.slug || skill.id), ...(skill.description ? { description: String(skill.description) } : {}), tags: arr(skill.tags).map(String).slice(0, 10), content: skill.content, createdAt: skill.createdAt || now, updatedAt: skill.updatedAt || now }))
  }

  const governance = obj(data.governance)
  const settings = obj(governance.settings)
  state.governance.aliases = arr<ModelAlias>(governance.aliases)
    .filter((alias) => alias && typeof alias.id === 'string' && typeof alias.alias === 'string' && typeof alias.target === 'string')
    .map((alias) => ({ id: alias.id, alias: alias.alias, target: stripLegacyGroupPrefix(alias.target), createdAt: alias.createdAt || now, updatedAt: alias.updatedAt || now }))
    .filter((alias) => alias.target)
  state.governance.settings = {
    retries: Math.max(0, Math.min(5, Math.floor(Number(settings.retries) || 0))),
    fallbackEnabled: settings.fallbackEnabled === true,
    fallbackModels: arr(settings.fallbackModels).map(String).slice(0, 10),
    pricingCurrency: typeof settings.pricingCurrency === 'string' && settings.pricingCurrency ? settings.pricingCurrency.slice(0, 12) : 'USD',
    pricing: arr(settings.pricing)
      .filter((item) => item && typeof item.model === 'string')
      .map((item) => ({ id: String(item.id || `price_${String(item.model).slice(-6)}`), model: String(item.model), inputPer1M: Number(item.inputPer1M) || 0, outputPer1M: Number(item.outputPer1M) || 0 }))
  }

  state.modelGroups = sanitizeModelGroups(data.modelGroups)
  state.modelGroupMonitor = { groups: {}, members: {}, events: {} }
  state.exposedModels = sanitizeExposedModels(data.exposedModels)
  state.channels = arr<ChannelRecord>(data.channels)
    .filter((channel) => channel && typeof channel.id === 'string' && typeof channel.name === 'string')
    .map((channel) => ({
      id: channel.id,
      name: channel.name,
      type: channel.type === 'telegram' ? 'telegram' : 'webhook',
      enabled: channel.enabled !== false,
      model: stripLegacyGroupPrefix(channel.model),
      ...(channel.systemPrompt ? { systemPrompt: String(channel.systemPrompt) } : {}),
      ...(channel.telegram?.botToken ? { telegram: { botToken: String(channel.telegram.botToken), apiBaseUrl: String(channel.telegram.apiBaseUrl || 'https://api.telegram.org') } } : {}),
      webhookToken: String(channel.webhookToken || ''),
      createdAt: channel.createdAt || now,
      updatedAt: channel.updatedAt || now,
      messageCount: Number(channel.messageCount) || 0,
      lastMessageAt: channel.lastMessageAt || null
    }))

  const miniApps = obj(data.miniApps)
  state.miniApps = {
    enabled: miniApps.enabled !== false,
    apps: arr<MiniAppRecord>(miniApps.apps)
      .filter((app) => app && typeof app.id === 'string' && typeof app.name === 'string' && typeof app.html === 'string')
      .map((app) => ({ id: app.id, name: app.name, slug: String(app.slug || app.id), ...(app.description ? { description: String(app.description) } : {}), html: app.html, enabled: app.enabled !== false, createdAt: app.createdAt || now, updatedAt: app.updatedAt || now }))
  }

  persist()
  return {
    providers: state.providers.length,
    gatewayKeys: state.gateway.keys.length,
    mcpServers: state.mcpServers.length,
    knowledgeBases: state.knowledge.bases.length,
    memoryRecords: state.memory.records.length,
    tasks: state.tasks.tasks.length,
    prompts: state.promptLibrary.prompts.length,
    skills: state.skills.skills.length,
    aliases: state.governance.aliases.length,
    modelGroups: state.modelGroups.length,
    exposedModels: state.exposedModels.length,
    channels: state.channels.length,
    miniApps: state.miniApps.apps.length
  }
}

// ---------------------------------------------------------------------------
// WebDAV backup
// ---------------------------------------------------------------------------

export function buildBackupState(): BackupState {
  const backup = getState().backup
  return {
    webdav: {
      configured: Boolean(backup.webdav.url),
      url: backup.webdav.url,
      username: backup.webdav.username,
      filename: backup.webdav.filename,
      hasPassword: Boolean(backup.webdav.password)
    },
    lastBackupAt: backup.lastBackupAt,
    lastRestoreAt: backup.lastRestoreAt,
    lastBackupResult: backup.lastBackupResult
  }
}

export function updateBackupConfig(input: { webdav?: Record<string, unknown> }): BackupState {
  const webdav = getState().backup.webdav
  const patch = obj(input?.webdav)
  if (patch.url !== undefined) {
    const url = String(patch.url ?? '').trim()
    if (url) {
      try {
        const parsed = new URL(url)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('protocol')
      } catch {
        throw new GatewayError('WebDAV 地址格式无效，需以 http:// 或 https:// 开头', 400, 'invalid_input')
      }
    }
    webdav.url = url.slice(0, 1000)
  }
  if (patch.username !== undefined) webdav.username = String(patch.username ?? '').trim().slice(0, 200)
  if (patch.password !== undefined) webdav.password = String(patch.password ?? '')
  if (patch.filename !== undefined) {
    const filename = String(patch.filename ?? '').trim()
    if (!filename) throw new GatewayError('备份文件名不能为空', 400, 'invalid_input')
    if (filename.length > 120 || /[\\/]/.test(filename) || filename.includes('..')) {
      throw new GatewayError('备份文件名不能包含路径分隔符或 ..，且不超过 120 字符', 400, 'invalid_input')
    }
    webdav.filename = filename
  }
  persist()
  return buildBackupState()
}

function webdavRequest(): { url: string; headers: Record<string, string> } {
  const webdav = getState().backup.webdav
  if (!webdav.url) throw new GatewayError('尚未配置 WebDAV 地址', 400, 'webdav_not_configured')
  const url = `${webdav.url.replace(/\/+$/, '')}/${encodeURIComponent(webdav.filename || 'cherry-studio-web-backup.json')}`
  const headers: Record<string, string> = {}
  if (webdav.username || webdav.password) {
    headers.Authorization = `Basic ${Buffer.from(`${webdav.username}:${webdav.password}`).toString('base64')}`
  }
  return { url, headers }
}

export async function uploadBackupToWebDav(): Promise<{ ok: boolean; status?: number; message: string; at?: string }> {
  const at = new Date().toISOString()
  try {
    const { url, headers } = webdavRequest()
    const res = await fetch(url, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(buildSnapshot()),
      signal: AbortSignal.timeout(WEBDAV_TIMEOUT_MS)
    })
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 200)
      const result = { ok: false, status: res.status, message: `WebDAV 返回 HTTP ${res.status}${text ? `：${text}` : ''}`, at }
      getState().backup.lastBackupResult = result
      persist()
      return result
    }
    await res.body?.cancel().catch(() => undefined)
    const result = { ok: true, status: res.status, message: '已上传完整备份到 WebDAV', at }
    getState().backup.lastBackupAt = at
    getState().backup.lastBackupResult = result
    persist()
    return result
  } catch (error) {
    if (error instanceof GatewayError) throw error
    const result = { ok: false, message: `WebDAV 上传失败：${error instanceof Error ? error.message : String(error)}`, at }
    getState().backup.lastBackupResult = result
    persist()
    return result
  }
}

export async function restoreBackupFromWebDav(): Promise<{ ok: boolean; status?: number; message: string; restored?: RestoreStats }> {
  const { url, headers } = webdavRequest()
  let res: Response
  try {
    res = await fetch(url, { headers: { ...headers, Accept: 'application/json' }, signal: AbortSignal.timeout(WEBDAV_TIMEOUT_MS) })
  } catch (error) {
    return { ok: false, message: `WebDAV 下载失败：${error instanceof Error ? error.message : String(error)}` }
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined)
    return { ok: false, status: res.status, message: `WebDAV 返回 HTTP ${res.status}` }
  }
  let snapshot: unknown
  try {
    snapshot = await res.json()
  } catch {
    return { ok: false, message: 'WebDAV 上的备份文件不是有效的 JSON' }
  }
  const restored = applyBackupSnapshot(snapshot)
  getState().backup.lastRestoreAt = new Date().toISOString()
  persist()
  return { ok: true, message: '已从 WebDAV 恢复备份', restored }
}