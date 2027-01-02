import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { storedModelMeta } from './modelMeta'
import { sanitizeModelProviderOverride } from './providerOverride'
import type {
  AuditLogEntry,
  BackupState,
  ChannelRecord,
  CherryCloudCredentials,
  CherryCloudPlan,
  CherryCloudQuotaPool,
  CherryCloudRuntimeState,
  ExposedModel,
  GatewayLog,
  KnowledgeBase,
  KnowledgeChunk,
  KnowledgeDocument,
  McpGatewayLog,
  McpKeyAccess,
  McpServerConfig,
  McpTransport,
  MemoryRecord,
  MiniAppRecord,
  ModelAlias,
  ModelConfig,
  ModelGroup,
  ModelProviderOverride,
  ModelGroupMonitorState,
  PromptTemplate,
  Protocol,
  ProviderConfig,
  ProviderQuotaConfig,
  ProviderQuotaTierKey,
  RoutingSettings,
  ScheduledTask,
  SkillRecord,
  SkillsState,
  TaskRun,
  UsageBucket,
  UsagePerfSample,
  WebSearchProvider,
  WebToolsConfig
} from '../shared/types'
import { normalizeProviderQuotaConfig, quotaMultiplierOrDefault, sanitizeProviderQuotaUsage } from '../shared/quota'
import { DATA_DIR, decryptSecret, encryptSecret } from './security'

export interface GatewayKeyRecord {
  id: string
  name: string
  prefix: string
  keyHash: string
  /** AES-256-GCM encrypted plaintext key (absent for legacy hashes-only records). */
  keyEnc?: string
  enabled: boolean
  createdAt: string
  rotatedAt?: string | null
  lastUsedAt?: string | null
  requestCount: number
  /** MCP gateway scope; legacy records without it are treated as `all`. */
  mcpAccess?: McpKeyAccess
  mcpRequestCount?: number
  mcpLastUsedAt?: string | null
  /** Optional MCP tool allowlist (exposed tool names); undefined = unrestricted. */
  mcpTools?: string[]
  /** Optional `/v1` request quotas; absent or 0 = unlimited. */
  limits?: { dailyRequests?: number; monthlyTokens?: number }
}

export interface GovernanceState {
  aliases: ModelAlias[]
  settings: RoutingSettings
  usage: {
    totals: UsageBucket
    byModel: Record<string, UsageBucket & { providerId?: string; modelId?: string }>
    byDay: Record<string, UsageBucket>
    /** Per model key and local day buckets, retained for 90 days (used by the filtered usage dashboard). */
    byModelDay: Record<string, Record<string, UsageBucket>>
    /** Recent successful request timing samples (capped) for performance statistics. */
    perfSamples: UsagePerfSample[]
  }
  keyUsage: Record<string, { day: string; dayRequests: number; month: string; monthTokens: number }>
  audit: AuditLogEntry[]
}

export interface RuntimeState {
  providers: ProviderConfig[]
  /** Provider-level custom token quota configs keyed by provider id. */
  providerQuotas: Record<string, ProviderQuotaConfig>
  /** Current token usage per provider and quota tier (weighted by model multiplier). */
  providerQuotaUsage: Record<string, Record<ProviderQuotaTierKey, number>>
  gateway: {
    enabled: boolean
    keys: GatewayKeyRecord[]
  }
  logs: GatewayLog[]
  mcpServers: McpServerConfig[]
  mcpGateway: {
    enabled: boolean
    logs: McpGatewayLog[]
  }
  webTools: WebToolsConfig
  knowledge: {
    enabled: boolean
    embeddingModel: string
    bases: KnowledgeBase[]
    documents: KnowledgeDocument[]
    chunks: KnowledgeChunk[]
  }
  memory: {
    enabled: boolean
    records: MemoryRecord[]
  }
  tasks: {
    tasks: ScheduledTask[]
    logs: TaskRun[]
  }
  promptLibrary: {
    enabled: boolean
    prompts: PromptTemplate[]
  }
  governance: GovernanceState
  /** Configured model groups (persisted configs; runtime circuit/health state lives in modelGroups service). */
  modelGroups: ModelGroup[]
  modelGroupMonitor: ModelGroupMonitorState
  /** Published single models ("对外模型"): only these and enabled model groups are exposed to clients. */
  exposedModels: ExposedModel[]
  skills: SkillsState
  channels: ChannelRecord[]
  miniApps: { enabled: boolean; apps: MiniAppRecord[] }
  cherryCloud: CherryCloudRuntimeState
  backup: {
    webdav: { url: string; username: string; password: string; filename: string }
    lastBackupAt: string | null
    lastRestoreAt: string | null
    lastBackupResult: { ok: boolean; message: string; status?: number; at: string } | null
  }
}

interface StoredCherryCloud {
  credentialsEnc?: string
  enabled?: boolean
  models?: ModelConfig[]
  lastSyncAt?: string | null
  lastError?: string | null
  plan?: CherryCloudPlan | null
  quotaPools?: CherryCloudQuotaPool[]
  quotaUpdatedAt?: string | null
}

interface StoredBackup {
  webdav?: { url?: string; username?: string; passwordEnc?: string; filename?: string }
  lastBackupAt?: string | null
  lastRestoreAt?: string | null
  lastBackupResult?: { ok: boolean; message: string; status?: number; at: string } | null
}

interface StoredTasks {
  tasks: ScheduledTask[]
  logs: TaskRun[]
}

interface StoredMemory {
  enabled: boolean
  records: MemoryRecord[]
}

interface StoredKnowledge {
  enabled: boolean
  embeddingModel: string
  bases: KnowledgeBase[]
  documents: KnowledgeDocument[]
  chunks: KnowledgeChunk[]
}

interface StoredWebTools {
  enabled: boolean
  search: { provider: WebSearchProvider; apiKeyEnc: string; baseUrl: string }
}

interface StoredProvider extends Omit<ProviderConfig, 'apiKey'> {
  apiKeyEnc: string
}

interface StoredMcpServer extends Omit<McpServerConfig, 'env' | 'headers'> {
  envEnc: string
  headersEnc: string
}

interface StoredState {
  version: 1
  providers: StoredProvider[]
  providerQuotas?: Record<string, ProviderQuotaConfig>
  providerQuotaUsage?: Record<string, Record<ProviderQuotaTierKey, number>>
  gateway: { enabled: boolean; keys: GatewayKeyRecord[] }
  logs: GatewayLog[]
  mcpServers: StoredMcpServer[]
  mcpGateway?: { enabled: boolean; logs: McpGatewayLog[] }
  webTools?: StoredWebTools
  knowledge?: StoredKnowledge
  memory?: StoredMemory
  tasks?: StoredTasks
  promptLibrary?: { enabled: boolean; prompts: PromptTemplate[] }
  governance?: Partial<GovernanceState>
  modelGroups?: ModelGroup[]
  modelGroupMonitor?: Partial<ModelGroupMonitorState>
  exposedModels?: ExposedModel[]
  skills?: SkillsState
  channels?: ChannelRecord[]
  miniApps?: { enabled: boolean; apps: MiniAppRecord[] }
  cherryCloud?: StoredCherryCloud
  backup?: StoredBackup
}

const DB_FILE = join(DATA_DIR, 'db.json')
const MAX_LOGS = 500
const MAX_MCP_LOGS = 200
const MAX_TASK_LOGS = 100
const MAX_AUDIT_LOGS = 500

function emptyUsage(): UsageBucket {
  return { requests: 0, successRequests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }
}

const MAX_PERF_SAMPLES = 2000
const USAGE_RETENTION_DAYS = 90

/** Normalize a stored/legacy usage bucket, filling token breakdown fields added later. */
function normalizeUsageBucket(raw: any): UsageBucket {
  const bucket = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const promptTokens = Math.max(0, Number(bucket.promptTokens) || 0)
  const completionTokens = Math.max(0, Number(bucket.completionTokens) || 0)
  return {
    requests: Math.max(0, Number(bucket.requests) || 0),
    successRequests: Math.max(0, Number(bucket.successRequests) || 0),
    promptTokens,
    completionTokens,
    cachedTokens: Math.min(promptTokens, Math.max(0, Number(bucket.cachedTokens) || 0)),
    cacheWriteTokens: Math.min(promptTokens, Math.max(0, Number(bucket.cacheWriteTokens) || 0)),
    reasoningTokens: completionTokens > 0 ? Math.min(completionTokens, Math.max(0, Number(bucket.reasoningTokens) || 0)) : Math.max(0, Number(bucket.reasoningTokens) || 0)
  }
}

function usageModelKey(log: GatewayLog): string {
  return `${log.providerId || 'unknown'}:${log.modelResolved || log.modelRequested || 'unknown'}`
}

function addLogToBucket(bucket: UsageBucket, log: GatewayLog): void {
  const promptTokens = Math.max(0, log.promptTokens || 0)
  const completionTokens = Math.max(0, log.completionTokens || 0)
  bucket.requests += 1
  bucket.successRequests += log.status === 'success' ? 1 : 0
  bucket.promptTokens += promptTokens
  bucket.completionTokens += completionTokens
  bucket.cachedTokens += Math.min(promptTokens, Math.max(0, Math.floor(log.cachedTokens || 0)))
  bucket.cacheWriteTokens += Math.min(promptTokens, Math.max(0, Math.floor(log.cacheWriteTokens || 0)))
  bucket.reasoningTokens += completionTokens > 0 ? Math.min(completionTokens, Math.max(0, Math.floor(log.reasoningTokens || 0))) : Math.max(0, Math.floor(log.reasoningTokens || 0))
}

/** Build per-model per-day buckets from stored gateway logs (migration for older databases). */
function backfillByModelDay(logs: GatewayLog[]): Record<string, Record<string, UsageBucket>> {
  const byModelDay: Record<string, Record<string, UsageBucket>> = {}
  const cutoff = new Date()
  cutoff.setDate(cutoff.getDate() - (USAGE_RETENTION_DAYS - 1))
  const cutoffKey = localDayKey(cutoff)
  for (const log of logs) {
    if (!log || typeof log.ts !== 'string') continue
    const date = new Date(log.ts)
    if (Number.isNaN(date.getTime())) continue
    const day = localDayKey(date)
    if (day < cutoffKey) continue
    const key = usageModelKey(log)
    const days = byModelDay[key] || (byModelDay[key] = {})
    const bucket = days[day] || (days[day] = emptyUsage())
    addLogToBucket(bucket, log)
  }
  return byModelDay
}

function perfSampleFromLog(log: GatewayLog, day: string): UsagePerfSample | null {
  if (!log || log.status !== 'success' || !(Number(log.durationMs) > 0)) return null
  return {
    day,
    ts: typeof log.ts === 'string' ? log.ts : new Date().toISOString(),
    ...(log.providerId ? { providerId: log.providerId } : {}),
    ...(log.modelResolved || log.modelRequested ? { modelId: log.modelResolved || log.modelRequested } : {}),
    modelKey: usageModelKey(log),
    stream: Boolean(log.stream),
    durationMs: Math.max(0, Math.round(Number(log.durationMs) || 0)),
    ...(typeof log.ttftMs === 'number' && Number.isFinite(log.ttftMs) ? { ttftMs: Math.max(0, Math.round(log.ttftMs)) } : {}),
    ...(typeof log.thinkMs === 'number' && Number.isFinite(log.thinkMs) ? { thinkMs: Math.max(0, Math.round(log.thinkMs)) } : {}),
    completionTokens: Math.max(0, Math.floor(Number(log.completionTokens) || 0))
  }
}

/** Build performance samples from stored logs (migration for older databases; TTFT / thinking stay unknown). */
function backfillPerfSamples(logs: GatewayLog[]): UsagePerfSample[] {
  const samples: UsagePerfSample[] = []
  for (const log of [...logs].reverse()) {
    if (!log || typeof log.ts !== 'string') continue
    const date = new Date(log.ts)
    if (Number.isNaN(date.getTime())) continue
    const sample = perfSampleFromLog(log, localDayKey(date))
    if (sample) samples.push(sample)
  }
  return samples.slice(-MAX_PERF_SAMPLES)
}

function parsePerfSamples(raw: any): UsagePerfSample[] {
  if (!Array.isArray(raw)) return []
  const samples: UsagePerfSample[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const entry = item as Record<string, unknown>
    const durationMs = Number(entry.durationMs)
    if (typeof entry.day !== 'string' || !Number.isFinite(durationMs) || durationMs <= 0) continue
    const sample: UsagePerfSample = {
      day: entry.day,
      ts: typeof entry.ts === 'string' ? entry.ts : new Date().toISOString(),
      ...(typeof entry.providerId === 'string' && entry.providerId ? { providerId: entry.providerId } : {}),
      ...(typeof entry.modelId === 'string' && entry.modelId ? { modelId: entry.modelId } : {}),
      modelKey: typeof entry.modelKey === 'string' && entry.modelKey ? entry.modelKey : 'unknown:unknown',
      stream: entry.stream === true,
      durationMs: Math.max(0, Math.round(durationMs)),
      ...(Number.isFinite(Number(entry.ttftMs)) && entry.ttftMs !== null && entry.ttftMs !== undefined ? { ttftMs: Math.max(0, Math.round(Number(entry.ttftMs))) } : {}),
      ...(Number.isFinite(Number(entry.thinkMs)) && entry.thinkMs !== null && entry.thinkMs !== undefined ? { thinkMs: Math.max(0, Math.round(Number(entry.thinkMs))) } : {}),
      completionTokens: Math.max(0, Math.floor(Number(entry.completionTokens) || 0))
    }
    samples.push(sample)
  }
  return samples.slice(-MAX_PERF_SAMPLES)
}

export function localDayKey(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function localMonthKey(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}`
}

const state: RuntimeState = {
  providers: [],
  providerQuotas: {},
  providerQuotaUsage: {},
  gateway: { enabled: true, keys: [] },
  logs: [],
  mcpServers: [],
  mcpGateway: { enabled: true, logs: [] },
  webTools: { enabled: true, search: { provider: 'tavily', apiKey: '', baseUrl: '' } },
  knowledge: { enabled: true, embeddingModel: '', bases: [], documents: [], chunks: [] },
  memory: { enabled: true, records: [] },
  tasks: { tasks: [], logs: [] },
  promptLibrary: { enabled: true, prompts: [] },
  governance: {
    aliases: [],
    settings: { retries: 0, fallbackEnabled: false, fallbackModels: [], pricingCurrency: 'USD', pricing: [] },
    usage: { totals: emptyUsage(), byModel: {}, byDay: {}, byModelDay: {}, perfSamples: [] },
    keyUsage: {},
    audit: []
  },
  modelGroups: [],
  modelGroupMonitor: { groups: {}, members: {}, events: {} },
  exposedModels: [],
  skills: { enabled: true, skills: [] },
  channels: [],
  miniApps: { enabled: true, apps: [] },
  cherryCloud: { credentials: null, enabled: true, models: [], lastSyncAt: null, lastError: null, plan: null, quotaPools: [], quotaUpdatedAt: null },
  backup: {
    webdav: { url: '', username: '', password: '', filename: 'cherry-studio-web-backup.json' },
    lastBackupAt: null,
    lastRestoreAt: null,
    lastBackupResult: null
  }
}

function normalizeStoredMcpAccess(value: unknown): McpKeyAccess {
  if (value === 'none') return 'none'
  if (Array.isArray(value)) {
    const ids = [...new Set(value.filter((item): item is string => typeof item === 'string' && item.length > 0))]
    return ids.length > 0 ? ids : 'none'
  }
  return 'all'
}

function stripModelOverrideForStorage(models: ModelConfig[]): any[] {
  return (models || []).map(({ providerOverride, ...rest }) => ({
    ...rest,
    ...(providerOverride ? { providerOverrideEnc: encryptSecret(JSON.stringify(providerOverride)) } : {})
  }))
}

function readStoredModelOverride(raw: any): ModelProviderOverride | undefined {
  if (raw?.providerOverride && typeof raw.providerOverride === 'object') {
    return sanitizeModelProviderOverride(raw.providerOverride)
  }
  if (typeof raw?.providerOverrideEnc === 'string' && raw.providerOverrideEnc) {
    try {
      return sanitizeModelProviderOverride(JSON.parse(decryptSecret(raw.providerOverrideEnc)))
    } catch {
      return undefined
    }
  }
  return undefined
}

function toStored(): StoredState {
  return {
    version: 1,
    providers: state.providers.map(({ apiKey, ...rest }) => ({
      ...rest,
      models: stripModelOverrideForStorage(rest.models),
      apiKeyEnc: encryptSecret(apiKey || '')
    })),
    providerQuotas: state.providerQuotas,
    providerQuotaUsage: state.providerQuotaUsage,
    gateway: { enabled: state.gateway.enabled, keys: state.gateway.keys },
    logs: state.logs,
    mcpServers: state.mcpServers.map(({ env, headers, ...rest }) => ({
      ...rest,
      envEnc: encryptSecret(JSON.stringify(env || {})),
      headersEnc: encryptSecret(JSON.stringify(headers || {}))
    })),
    mcpGateway: { enabled: state.mcpGateway.enabled, logs: state.mcpGateway.logs },
    webTools: {
      enabled: state.webTools.enabled,
      search: {
        provider: state.webTools.search.provider,
        apiKeyEnc: encryptSecret(state.webTools.search.apiKey || ''),
        baseUrl: state.webTools.search.baseUrl || ''
      }
    },
    knowledge: {
      enabled: state.knowledge.enabled,
      embeddingModel: state.knowledge.embeddingModel,
      bases: state.knowledge.bases,
      documents: state.knowledge.documents,
      chunks: state.knowledge.chunks
    },
    memory: { enabled: state.memory.enabled, records: state.memory.records },
    tasks: { tasks: state.tasks.tasks, logs: state.tasks.logs },
    promptLibrary: { enabled: state.promptLibrary.enabled, prompts: state.promptLibrary.prompts },
    governance: state.governance,
    modelGroups: state.modelGroups,
    modelGroupMonitor: state.modelGroupMonitor,
    exposedModels: state.exposedModels,
    skills: state.skills,
    channels: state.channels,
    miniApps: state.miniApps,
    cherryCloud: (() => {
      const cloud = state.cherryCloud
      const creds = cloud.credentials
      const persistableCreds = creds
        ? {
            version: 1,
            device: creds.device,
            machineId: creds.machineId,
            machineCode: creds.machineCode,
            session: creds.session
              ? {
                  apiOrigin: creds.session.apiOrigin,
                  refreshToken: creds.session.refreshToken,
                  sessionId: creds.session.sessionId,
                  sessionExpiresAt: creds.session.sessionExpiresAt,
                  deviceId: creds.session.deviceId,
                  accountId: creds.session.accountId,
                  displayName: creds.session.displayName
                }
              : null
          }
        : null
      return {
        enabled: cloud.enabled,
        models: stripModelOverrideForStorage(cloud.models),
        lastSyncAt: cloud.lastSyncAt,
        lastError: cloud.lastError,
        plan: cloud.plan,
        quotaPools: cloud.quotaPools,
        quotaUpdatedAt: cloud.quotaUpdatedAt,
        ...(persistableCreds ? { credentialsEnc: encryptSecret(JSON.stringify(persistableCreds)) } : {})
      }
    })(),
    backup: {
      webdav: {
        url: state.backup.webdav.url,
        username: state.backup.webdav.username,
        passwordEnc: encryptSecret(state.backup.webdav.password || ''),
        filename: state.backup.webdav.filename
      },
      lastBackupAt: state.backup.lastBackupAt,
      lastRestoreAt: state.backup.lastRestoreAt,
      lastBackupResult: state.backup.lastBackupResult
    }
  }
}

/** Current local-day / local-month quota counters for a key, resetting on day / month rollover. */
export function getKeyUsage(keyId: string, now = new Date()): { day: string; dayRequests: number; month: string; monthTokens: number } {
  const day = localDayKey(now)
  const month = localMonthKey(now)
  let record = state.governance.keyUsage[keyId]
  if (!record) {
    record = { day, dayRequests: 0, month, monthTokens: 0 }
    state.governance.keyUsage[keyId] = record
  }
  if (record.day !== day) {
    record.day = day
    record.dayRequests = 0
  }
  if (record.month !== month) {
    record.month = month
    record.monthTokens = 0
  }
  return record
}

/** Append an audit entry (mutating admin operations); keeps the newest MAX_AUDIT_LOGS entries. */
export function addAuditLog(entry: AuditLogEntry): void {
  state.governance.audit.unshift(entry)
  if (state.governance.audit.length > MAX_AUDIT_LOGS) state.governance.audit.length = MAX_AUDIT_LOGS
}

function parseProvider(raw: any): ProviderConfig | null {
  if (!raw || typeof raw !== 'object' || !raw.id) return null
  const protocol: Protocol = ['openai', 'anthropic', 'gemini'].includes(raw.protocol) ? raw.protocol : 'openai'
  return {
    id: String(raw.id),
    presetId: raw.presetId || undefined,
    name: String(raw.name || raw.id),
    protocol,
    baseUrl: String(raw.baseUrl || ''),
    apiKey: decryptSecret(raw.apiKeyEnc ?? raw.apiKey ?? ''),
    enabled: Boolean(raw.enabled),
    website: raw.website,
    docsUrl: raw.docsUrl,
    apiKeyUrl: raw.apiKeyUrl,
    color: raw.color,
    local: Boolean(raw.local),
    models: Array.isArray(raw.models)
      ? raw.models
          .filter((m: any) => m && typeof m.id === 'string' && m.id.trim())
          .map((m: any): ModelConfig => {
            const providerOverride = readStoredModelOverride(m)
            const quotaMultiplier = quotaMultiplierOrDefault(m.quotaMultiplier)
            return {
              id: m.id,
              name: typeof m.name === 'string' && m.name.trim() ? m.name : m.id,
              enabled: m.enabled !== false,
              ...storedModelMeta(m),
              ...(providerOverride ? { providerOverride } : {}),
              ...(quotaMultiplier !== 1 ? { quotaMultiplier } : {}),
              source: m.source
            }
          })
      : [],
    createdAt: raw.createdAt || new Date().toISOString(),
    updatedAt: raw.updatedAt || new Date().toISOString()
  }
}

function parseMcpServer(raw: any): McpServerConfig | null {
  if (!raw || typeof raw !== 'object' || !raw.id) return null
  const transport: McpTransport = ['stdio', 'sse', 'http'].includes(raw.transport) ? raw.transport : 'stdio'
  let env: Record<string, string> = {}
  let headers: Record<string, string> = {}
  try {
    const parsedEnv = JSON.parse(decryptSecret(raw.envEnc ?? '') || '{}')
    if (parsedEnv && typeof parsedEnv === 'object') env = parsedEnv
  } catch {
    env = {}
  }
  try {
    const parsedHeaders = JSON.parse(decryptSecret(raw.headersEnc ?? '') || '{}')
    if (parsedHeaders && typeof parsedHeaders === 'object') headers = parsedHeaders
  } catch {
    headers = {}
  }
  return {
    id: String(raw.id),
    name: String(raw.name || 'MCP Server'),
    transport,
    command: raw.command || undefined,
    args: Array.isArray(raw.args) ? raw.args.map(String) : [],
    cwd: raw.cwd || undefined,
    env,
    url: raw.url || undefined,
    headers,
    enabled: raw.enabled !== false,
    createdAt: raw.createdAt || new Date().toISOString(),
    updatedAt: raw.updatedAt || new Date().toISOString()
  }
}

function parseCherryCloudCredentials(enc: unknown): CherryCloudCredentials | null {
  if (typeof enc !== 'string' || !enc) return null
  try {
    const parsed = JSON.parse(decryptSecret(enc)) as any
    if (!parsed || parsed.version !== 1) return null
    const device = parsed.device
    if (!device || typeof device.publicKey !== 'string' || typeof device.privateKey !== 'string') return null
    if (typeof parsed.machineId !== 'string' || typeof parsed.machineCode !== 'string') return null
    const s = parsed.session
    let session: CherryCloudCredentials['session'] = null
    if (s && typeof s === 'object') {
      if (
        typeof s.apiOrigin !== 'string' ||
        typeof s.refreshToken !== 'string' ||
        typeof s.sessionId !== 'string' ||
        typeof s.deviceId !== 'string' ||
        typeof s.accountId !== 'string' ||
        !Number.isFinite(Number(s.sessionExpiresAt))
      ) {
        return null
      }
      session = {
        apiOrigin: s.apiOrigin,
        accessToken: '',
        accessExpiresAt: 0,
        refreshToken: s.refreshToken,
        sessionId: s.sessionId,
        sessionExpiresAt: Number(s.sessionExpiresAt),
        deviceId: s.deviceId,
        accountId: s.accountId,
        displayName: typeof s.displayName === 'string' ? s.displayName : null
      }
    }
    return {
      version: 1,
      device: { publicKey: device.publicKey, privateKey: device.privateKey },
      machineId: parsed.machineId,
      machineCode: parsed.machineCode,
      session
    }
  } catch {
    return null
  }
}

function parseStoredModelGroup(raw: any): ModelGroup | null {
  if (!raw || typeof raw.id !== 'string' || typeof raw.name !== 'string' || !raw.name.trim()) return null
  const retryReasons = ['timeout', 'rate_limit', 'server_error', 'network'] as const
  const failoverReasons = ['timeout', 'rate_limit', 'server_error', 'network', 'auth', 'not_found'] as const
  const pickReasons = <T extends string>(value: unknown, allowed: readonly T[], fallback: T[]): T[] =>
    Array.isArray(value) ? allowed.filter((reason) => (value as unknown[]).includes(reason)) : fallback
  const numberIn = (value: unknown, fallback: number, min: number, max: number) => {
    const n = Number(value)
    return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fallback
  }
  const strategy: ModelGroup['strategy'] = ['priority', 'weighted', 'round_robin'].includes(raw.strategy) ? raw.strategy : 'priority'
  const cb = raw.circuitBreaker || {}
  const hc = raw.healthCheck || {}
  const rr = raw.roundRobin || {}
  return {
    id: raw.id,
    name: raw.name.trim().slice(0, 80),
    ...(typeof raw.description === 'string' && raw.description ? { description: raw.description.slice(0, 500) } : {}),
    enabled: raw.enabled !== false,
    strategy,
    timeoutMs: numberIn(raw.timeoutMs, 30000, 1000, 180000),
    retries: numberIn(raw.retries, 0, 0, 5),
    retryBackoffMs: numberIn(raw.retryBackoffMs, 200, 0, 5000),
    retryOn: pickReasons(raw.retryOn, retryReasons, [...retryReasons]),
    failoverOn: pickReasons(raw.failoverOn, failoverReasons, [...failoverReasons]),
    roundRobin: { enabled: rr.enabled !== false, weighted: rr.weighted === true },
    circuitBreaker: {
      enabled: cb.enabled !== false,
      failureThreshold: numberIn(cb.failureThreshold, 3, 1, 20),
      failureWindowMs: numberIn(cb.failureWindowMs, 60000, 1000, 600000),
      cooldownMs: numberIn(cb.cooldownMs, 30000, 500, 600000),
      halfOpenMaxAttempts: numberIn(cb.halfOpenMaxAttempts, 1, 1, 10)
    },
    healthCheck: {
      enabled: hc.enabled === true,
      intervalMs: numberIn(hc.intervalMs, 60000, 500, 3600000),
      timeoutMs: numberIn(hc.timeoutMs, 10000, 500, 60000),
      failureThreshold: numberIn(hc.failureThreshold, 2, 1, 10),
      prompt: typeof hc.prompt === 'string' && hc.prompt.trim() ? hc.prompt.trim().slice(0, 200) : 'ping'
    },
    members: Array.isArray(raw.members)
      ? raw.members
          .filter((m: any) => m && typeof m.id === 'string' && typeof m.model === 'string' && m.model.trim())
          .map((m: any) => ({
            id: m.id,
            model: m.model.trim(),
            priority: numberIn(m.priority, 1, 1, 100),
            weight: numberIn(m.weight, 1, 1, 100),
            enabled: m.enabled !== false
          }))
      : [],
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString()
  }
}

/** Older builds stored model-group references as `group:<name>`; public IDs are plain names now. */
function stripLegacyGroupPrefix(value: unknown): string {
  const text = typeof value === 'string' ? value : ''
  return text.startsWith('group:') ? text.slice('group:'.length) : text
}

function parseStoredExposedModel(raw: any): ExposedModel | null {
  if (!raw || typeof raw.id !== 'string' || typeof raw.name !== 'string' || typeof raw.target !== 'string') return null
  const name = raw.name.trim()
  const target = raw.target.trim()
  if (!name || !target || name.length > 80) return null
  const now = new Date().toISOString()
  return {
    id: raw.id,
    name,
    target,
    ...(typeof raw.displayName === 'string' && raw.displayName.trim() ? { displayName: raw.displayName.trim().slice(0, 80) } : {}),
    ...(typeof raw.description === 'string' && raw.description.trim() ? { description: raw.description.trim().slice(0, 300) } : {}),
    enabled: raw.enabled !== false,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : now
  }
}

function parseStoredQuotaPools(raw: any): CherryCloudQuotaPool[] {
  if (!Array.isArray(raw)) return []
  const pools: CherryCloudQuotaPool[] = []
  for (const pool of raw) {
    if (!pool || typeof pool !== 'object' || Array.isArray(pool)) continue
    const windows = Array.isArray(pool.windows)
      ? pool.windows
          .filter((win: any) => win && typeof win === 'object')
          .map((win: any) => {
            const limitUnits = Math.max(0, Number(win.limitUnits) || 0)
            const usedUnits = Math.max(0, Number(win.usedUnits) || 0)
            const windowType: CherryCloudQuotaPool['windows'][number]['windowType'] =
              win.windowType === 'subscription_month' || win.windowType === 'calendar_day' ? win.windowType : 'rolling'
            return {
              windowType,
              durationSeconds: Math.max(1, Math.floor(Number(win.durationSeconds) || 1)),
              limitUnits,
              usedUnits,
              remainingUnits: Math.max(0, Number.isFinite(Number(win.remainingUnits)) ? Number(win.remainingUnits) : limitUnits - usedUnits),
              ...(typeof win.nextRecoveryAt === 'string' && win.nextRecoveryAt ? { nextRecoveryAt: win.nextRecoveryAt } : {}),
              ...(typeof win.periodStart === 'string' && win.periodStart ? { periodStart: win.periodStart } : {}),
              ...(typeof win.periodEnd === 'string' && win.periodEnd ? { periodEnd: win.periodEnd } : {})
            }
          })
      : []
    const displayName = typeof pool.displayName === 'string' ? pool.displayName.trim() : ''
    if (!displayName || windows.length === 0) continue
    pools.push({
      allocationId: typeof pool.allocationId === 'string' ? pool.allocationId : '',
      displayName: displayName.slice(0, 120),
      measurementKind: pool.measurementKind === 'requests' ? 'requests' : 'money',
      ...(typeof pool.currency === 'string' && pool.currency ? { currency: pool.currency.slice(0, 12) } : {}),
      modelIds: Array.isArray(pool.modelIds) ? pool.modelIds.map(String) : [],
      windows
    })
  }
  return pools
}

export function loadState(): RuntimeState {
  state.providers = []
  state.providerQuotas = {}
  state.providerQuotaUsage = {}
  state.gateway = { enabled: true, keys: [] }
  state.logs = []
  state.mcpServers = []
  state.mcpGateway = { enabled: true, logs: [] }
  state.webTools = { enabled: true, search: { provider: 'tavily', apiKey: '', baseUrl: '' } }
  state.knowledge = { enabled: true, embeddingModel: '', bases: [], documents: [], chunks: [] }
  state.memory = { enabled: true, records: [] }
  state.tasks = { tasks: [], logs: [] }
  state.promptLibrary = { enabled: true, prompts: [] }
  state.governance = {
    aliases: [],
    settings: { retries: 0, fallbackEnabled: false, fallbackModels: [], pricingCurrency: 'USD', pricing: [] },
    usage: { totals: emptyUsage(), byModel: {}, byDay: {}, byModelDay: {}, perfSamples: [] },
    keyUsage: {},
    audit: []
  }
  state.modelGroups = []
  state.modelGroupMonitor = { groups: {}, members: {}, events: {} }
  state.exposedModels = []
  state.skills = { enabled: true, skills: [] }
  state.channels = []
  state.miniApps = { enabled: true, apps: [] }
  state.cherryCloud = { credentials: null, enabled: true, models: [], lastSyncAt: null, lastError: null, plan: null, quotaPools: [], quotaUpdatedAt: null }
  state.backup = {
    webdav: { url: '', username: '', password: '', filename: 'cherry-studio-web-backup.json' },
    lastBackupAt: null,
    lastRestoreAt: null,
    lastBackupResult: null
  }
  if (!existsSync(DB_FILE)) return state
  try {
    const parsed = JSON.parse(readFileSync(DB_FILE, 'utf8')) as Partial<StoredState>
    state.providers = (parsed.providers || []).map(parseProvider).filter(Boolean) as ProviderConfig[]
    if (parsed.providerQuotas && typeof parsed.providerQuotas === 'object' && !Array.isArray(parsed.providerQuotas)) {
      for (const [providerId, raw] of Object.entries(parsed.providerQuotas)) {
        state.providerQuotas[providerId] = normalizeProviderQuotaConfig(raw)
      }
    }
    if (parsed.providerQuotaUsage && typeof parsed.providerQuotaUsage === 'object' && !Array.isArray(parsed.providerQuotaUsage)) {
      for (const [providerId, raw] of Object.entries(parsed.providerQuotaUsage)) {
        state.providerQuotaUsage[providerId] = sanitizeProviderQuotaUsage(raw)
      }
    }
    state.gateway.enabled = parsed.gateway?.enabled !== false
    state.gateway.keys = Array.isArray(parsed.gateway?.keys)
      ? (parsed.gateway!.keys as GatewayKeyRecord[]).map((key) => ({
          ...key,
          mcpAccess: normalizeStoredMcpAccess(key.mcpAccess),
          mcpTools: Array.isArray(key.mcpTools) ? key.mcpTools.map(String) : undefined,
          limits:
            key.limits && typeof key.limits === 'object'
              ? {
                  ...(Number.isFinite(Number(key.limits.dailyRequests)) && Number(key.limits.dailyRequests) > 0 ? { dailyRequests: Math.floor(Number(key.limits.dailyRequests)) } : {}),
                  ...(Number.isFinite(Number(key.limits.monthlyTokens)) && Number(key.limits.monthlyTokens) > 0 ? { monthlyTokens: Math.floor(Number(key.limits.monthlyTokens)) } : {})
                }
              : undefined,
          mcpRequestCount: typeof key.mcpRequestCount === 'number' ? key.mcpRequestCount : 0,
          mcpLastUsedAt: key.mcpLastUsedAt || null,
          ...(typeof key.keyEnc === 'string' && key.keyEnc ? { keyEnc: key.keyEnc } : {}),
          rotatedAt: key.rotatedAt || null
        }))
      : []
    state.logs = Array.isArray(parsed.logs) ? parsed.logs.slice(0, MAX_LOGS) : []
    state.mcpServers = (parsed.mcpServers || []).map(parseMcpServer).filter(Boolean) as McpServerConfig[]
    state.mcpGateway.enabled = parsed.mcpGateway?.enabled !== false
    state.mcpGateway.logs = Array.isArray(parsed.mcpGateway?.logs) ? parsed.mcpGateway!.logs.slice(0, MAX_MCP_LOGS) : []
    state.webTools.enabled = parsed.webTools?.enabled !== false
    const storedSearch = parsed.webTools?.search
    const storedProvider = (['tavily', 'tavily-proxy', 'exa', 'bocha', 'brave', 'searxng'] as string[]).includes(String(storedSearch?.provider))
      ? (storedSearch!.provider as WebSearchProvider)
      : 'tavily'
    state.webTools.search = {
      provider: storedProvider,
      apiKey: decryptSecret(storedSearch?.apiKeyEnc ?? ''),
      baseUrl: typeof storedSearch?.baseUrl === 'string' ? storedSearch.baseUrl : ''
    }
    const storedKnowledge = parsed.knowledge
    state.knowledge = {
      enabled: storedKnowledge?.enabled !== false,
      embeddingModel: typeof storedKnowledge?.embeddingModel === 'string' ? storedKnowledge.embeddingModel : '',
      bases: Array.isArray(storedKnowledge?.bases)
        ? storedKnowledge!.bases.filter((base) => base && typeof base.id === 'string' && typeof base.name === 'string')
        : [],
      documents: Array.isArray(storedKnowledge?.documents)
        ? storedKnowledge!.documents.filter((doc) => doc && typeof doc.id === 'string' && typeof doc.baseId === 'string')
        : [],
      chunks: Array.isArray(storedKnowledge?.chunks)
        ? storedKnowledge!.chunks.filter(
            (chunk) =>
              chunk &&
              typeof chunk.id === 'string' &&
              typeof chunk.docId === 'string' &&
              typeof chunk.baseId === 'string' &&
              typeof chunk.text === 'string' &&
              Array.isArray(chunk.embedding)
          )
        : []
    }
    const storedMemory = parsed.memory
    state.memory = {
      enabled: storedMemory?.enabled !== false,
      records: Array.isArray(storedMemory?.records)
        ? storedMemory!.records
            .filter(
              (record) =>
                record &&
                typeof record.id === 'string' &&
                typeof record.content === 'string' &&
                typeof record.namespace === 'string' &&
                Array.isArray(record.embedding)
            )
            .map((record) => ({
              id: record.id,
              namespace: record.namespace,
              content: record.content,
              tags: Array.isArray(record.tags) ? record.tags.map(String).slice(0, 10) : [],
              embedding: record.embedding.map(Number),
              createdAt: record.createdAt || new Date().toISOString(),
              updatedAt: record.updatedAt || record.createdAt || new Date().toISOString()
            }))
        : []
    }
    const storedTasks = parsed.tasks
    state.tasks = {
      tasks: Array.isArray(storedTasks?.tasks)
        ? storedTasks!.tasks
            .filter((task) => task && typeof task.id === 'string' && typeof task.name === 'string' && typeof task.schedule === 'string')
            .map((task) => ({
              id: task.id,
              name: task.name,
              schedule: task.schedule,
              enabled: task.enabled !== false,
              model: typeof task.model === 'string' ? stripLegacyGroupPrefix(task.model) : '',
              systemPrompt: typeof task.systemPrompt === 'string' && task.systemPrompt ? task.systemPrompt : undefined,
              userPrompt: typeof task.userPrompt === 'string' ? task.userPrompt : '',
              maxTokens: Number.isFinite(Number(task.maxTokens)) && Number(task.maxTokens) > 0 ? Math.floor(Number(task.maxTokens)) : 1024,
              webhookUrl: typeof task.webhookUrl === 'string' && task.webhookUrl ? task.webhookUrl : undefined,
              webhookFormat: task.webhookFormat === 'dingtalk' || task.webhookFormat === 'wecom' || task.webhookFormat === 'feishu' ? task.webhookFormat : 'json',
              webhookEnabled: task.webhookEnabled === true,
              hookToken: typeof task.hookToken === 'string' && task.hookToken ? task.hookToken : `whk_${task.id}`,
              createdAt: task.createdAt || new Date().toISOString(),
              updatedAt: task.updatedAt || new Date().toISOString(),
              lastRunAt: task.lastRunAt || null,
              lastStatus: task.lastStatus === 'success' || task.lastStatus === 'error' ? task.lastStatus : null,
              lastError: typeof task.lastError === 'string' ? task.lastError : undefined,
              lastOutput: typeof task.lastOutput === 'string' ? task.lastOutput : undefined,
              lastDurationMs: typeof task.lastDurationMs === 'number' ? task.lastDurationMs : undefined,
              runCount: typeof task.runCount === 'number' ? task.runCount : 0,
              nextRunAt: typeof task.nextRunAt === 'string' ? task.nextRunAt : null
            }))
        : [],
      logs: Array.isArray(storedTasks?.logs)
        ? storedTasks!.logs.filter((log) => log && typeof log.id === 'string' && typeof log.taskId === 'string').slice(0, MAX_TASK_LOGS)
        : []
    }
    const storedPrompts = parsed.promptLibrary
    state.promptLibrary = {
      enabled: storedPrompts?.enabled !== false,
      prompts: Array.isArray(storedPrompts?.prompts)
        ? storedPrompts!.prompts
            .filter((prompt) => prompt && typeof prompt.id === 'string' && typeof prompt.name === 'string' && typeof prompt.content === 'string')
            .map((prompt) => ({
              id: prompt.id,
              name: prompt.name,
              description: typeof prompt.description === 'string' && prompt.description ? prompt.description : undefined,
              content: prompt.content,
              tags: Array.isArray(prompt.tags) ? prompt.tags.map(String).slice(0, 8) : [],
              variables: Array.isArray(prompt.variables) ? prompt.variables.map(String).slice(0, 30) : [],
              createdAt: prompt.createdAt || new Date().toISOString(),
              updatedAt: prompt.updatedAt || prompt.createdAt || new Date().toISOString()
            }))
        : []
    }
    const storedGov = parsed.governance
    const storedSettings = storedGov?.settings
    state.governance = {
      aliases: Array.isArray(storedGov?.aliases)
        ? storedGov!.aliases
            .filter((item) => item && typeof item.id === 'string' && typeof item.alias === 'string' && typeof item.target === 'string')
            .map((item) => ({ ...item, target: stripLegacyGroupPrefix(item.target) }))
            .filter((item) => item.target)
        : [],
      settings: {
        retries: Number.isFinite(Number(storedSettings?.retries)) ? Math.max(0, Math.min(5, Math.floor(Number(storedSettings?.retries)))) : 0,
        fallbackEnabled: storedSettings?.fallbackEnabled === true,
        fallbackModels: Array.isArray(storedSettings?.fallbackModels) ? storedSettings!.fallbackModels.map(String).slice(0, 10) : [],
        pricingCurrency: typeof storedSettings?.pricingCurrency === 'string' && storedSettings.pricingCurrency ? storedSettings.pricingCurrency.slice(0, 12) : 'USD',
        pricing: Array.isArray(storedSettings?.pricing)
          ? storedSettings!.pricing
              .filter((item) => item && typeof item.id === 'string' && typeof item.model === 'string')
              .map((item) => ({ id: item.id, model: item.model, inputPer1M: Number(item.inputPer1M) || 0, outputPer1M: Number(item.outputPer1M) || 0 }))
          : []
      },
      usage: (() => {
        const storedUsage = storedGov?.usage as any
        const storedByModel = storedUsage?.byModel && typeof storedUsage.byModel === 'object' ? storedUsage.byModel : {}
        const storedByDay = storedUsage?.byDay && typeof storedUsage.byDay === 'object' ? storedUsage.byDay : {}
        let byModelDay: Record<string, Record<string, UsageBucket>>
        if (storedUsage?.byModelDay && typeof storedUsage.byModelDay === 'object' && !Array.isArray(storedUsage.byModelDay)) {
          byModelDay = {}
          for (const [modelKey, days] of Object.entries(storedUsage.byModelDay)) {
            if (!days || typeof days !== 'object') continue
            byModelDay[modelKey] = Object.fromEntries(
              Object.entries(days as Record<string, any>).map(([day, bucket]) => [day, normalizeUsageBucket(bucket)])
            )
          }
        } else {
          // Older databases: rebuild per-model per-day buckets from the retained gateway logs.
          byModelDay = backfillByModelDay(state.logs)
        }
        return {
          totals: normalizeUsageBucket(storedUsage?.totals),
          byModel: Object.fromEntries(
            Object.entries(storedByModel).map(([key, bucket]: [string, any]) => [key, { ...(bucket || {}), ...normalizeUsageBucket(bucket) }])
          ),
          byDay: Object.fromEntries(Object.entries(storedByDay).map(([key, bucket]: [string, any]) => [key, normalizeUsageBucket(bucket)])),
          byModelDay,
          perfSamples: Array.isArray(storedUsage?.perfSamples) ? parsePerfSamples(storedUsage.perfSamples) : backfillPerfSamples(state.logs)
        }
      })(),
      keyUsage: storedGov?.keyUsage && typeof storedGov.keyUsage === 'object' ? storedGov.keyUsage : {},
      audit: Array.isArray(storedGov?.audit) ? storedGov!.audit.slice(0, MAX_AUDIT_LOGS) : []
    }
    state.modelGroups = Array.isArray(parsed.modelGroups)
      ? parsed.modelGroups.map((group) => parseStoredModelGroup(group)).filter(Boolean) as ModelGroup[]
      : []
    const storedMonitor = parsed.modelGroupMonitor
    state.modelGroupMonitor = {
      groups: storedMonitor?.groups && typeof storedMonitor.groups === 'object' ? (storedMonitor.groups as ModelGroupMonitorState['groups']) : {},
      members: storedMonitor?.members && typeof storedMonitor.members === 'object' ? (storedMonitor.members as ModelGroupMonitorState['members']) : {},
      events: storedMonitor?.events && typeof storedMonitor.events === 'object' ? (storedMonitor.events as ModelGroupMonitorState['events']) : {}
    }
    state.exposedModels = Array.isArray(parsed.exposedModels)
      ? parsed.exposedModels.map((item) => parseStoredExposedModel(item)).filter(Boolean) as ExposedModel[]
      : []
    const storedSkills = parsed.skills
    state.skills = {
      enabled: storedSkills?.enabled !== false,
      skills: Array.isArray(storedSkills?.skills)
        ? storedSkills!.skills
            .filter((skill) => skill && typeof skill.id === 'string' && typeof skill.name === 'string' && typeof skill.content === 'string')
            .map((skill) => ({
              id: skill.id,
              name: skill.name,
              slug: typeof skill.slug === 'string' && skill.slug ? skill.slug : skill.id,
              description: typeof skill.description === 'string' && skill.description ? skill.description : undefined,
              tags: Array.isArray(skill.tags) ? skill.tags.map(String).slice(0, 10) : [],
              content: skill.content,
              createdAt: skill.createdAt || new Date().toISOString(),
              updatedAt: skill.updatedAt || skill.createdAt || new Date().toISOString()
            }))
        : []
    }
    state.channels = Array.isArray(parsed.channels)
      ? parsed.channels
          .filter((channel) => channel && typeof channel.id === 'string' && typeof channel.name === 'string')
          .map((channel) => ({
            id: channel.id,
            name: channel.name,
            type: channel.type === 'telegram' ? ('telegram' as const) : ('webhook' as const),
            enabled: channel.enabled !== false,
            model: stripLegacyGroupPrefix(channel.model),
            ...(typeof channel.systemPrompt === 'string' && channel.systemPrompt ? { systemPrompt: channel.systemPrompt } : {}),
            ...(channel.telegram && typeof channel.telegram.botToken === 'string'
              ? { telegram: { botToken: channel.telegram.botToken, apiBaseUrl: typeof channel.telegram.apiBaseUrl === 'string' && channel.telegram.apiBaseUrl ? channel.telegram.apiBaseUrl : 'https://api.telegram.org' } }
              : {}),
            webhookToken: typeof channel.webhookToken === 'string' && channel.webhookToken ? channel.webhookToken : `cht_${channel.id}`,
            createdAt: channel.createdAt || new Date().toISOString(),
            updatedAt: channel.updatedAt || new Date().toISOString(),
            messageCount: typeof channel.messageCount === 'number' ? channel.messageCount : 0,
            lastMessageAt: channel.lastMessageAt || null,
            ...(typeof channel.lastError === 'string' && channel.lastError ? { lastError: channel.lastError } : {}),
            ...(typeof channel.lastReply === 'string' && channel.lastReply ? { lastReply: channel.lastReply } : {})
          }))
      : []
    state.miniApps = {
      enabled: parsed.miniApps?.enabled !== false,
      apps: Array.isArray(parsed.miniApps?.apps)
        ? parsed.miniApps!.apps
            .filter((app) => app && typeof app.id === 'string' && typeof app.name === 'string' && typeof app.html === 'string')
            .map((app) => ({
              id: app.id,
              name: app.name,
              slug: typeof app.slug === 'string' && app.slug ? app.slug : app.id,
              ...(typeof app.description === 'string' && app.description ? { description: app.description } : {}),
              html: app.html,
              enabled: app.enabled !== false,
              createdAt: app.createdAt || new Date().toISOString(),
              updatedAt: app.updatedAt || app.createdAt || new Date().toISOString()
            }))
        : []
    }
    const storedBackup = parsed.backup
    const storedCloud = parsed.cherryCloud
    const cloudModels = Array.isArray(storedCloud?.models)
      ? storedCloud!.models
          .filter((model) => model && typeof model.id === 'string')
          .map((model): ModelConfig => {
            const providerOverride = readStoredModelOverride(model)
            const quotaMultiplier = quotaMultiplierOrDefault(model.quotaMultiplier)
            return {
              id: String(model.id),
              name: String(model.name || model.id),
              enabled: model.enabled !== false,
              ...storedModelMeta(model),
              ...(providerOverride ? { providerOverride } : {}),
              ...(quotaMultiplier !== 1 ? { quotaMultiplier } : {}),
              source: 'fetched'
            }
          })
      : []
    const storedPlan = storedCloud?.plan
    state.cherryCloud = {
      credentials: parseCherryCloudCredentials(storedCloud?.credentialsEnc),
      enabled: storedCloud?.enabled !== false,
      models: cloudModels,
      lastSyncAt: storedCloud?.lastSyncAt || null,
      lastError: typeof storedCloud?.lastError === 'string' && storedCloud.lastError ? storedCloud.lastError : null,
      plan:
        storedPlan && typeof storedPlan.name === 'string'
          ? { name: storedPlan.name, isFree: storedPlan.isFree === true, status: storedPlan.status === 'expired' ? 'expired' : storedPlan.status === 'inactive' ? 'inactive' : 'active' }
          : null,
      quotaPools: parseStoredQuotaPools(storedCloud?.quotaPools),
      quotaUpdatedAt: typeof storedCloud?.quotaUpdatedAt === 'string' ? storedCloud.quotaUpdatedAt : null
    }
    state.backup = {
      webdav: {
        url: typeof storedBackup?.webdav?.url === 'string' ? storedBackup.webdav.url : '',
        username: typeof storedBackup?.webdav?.username === 'string' ? storedBackup.webdav.username : '',
        password: decryptSecret(storedBackup?.webdav?.passwordEnc ?? ''),
        filename: typeof storedBackup?.webdav?.filename === 'string' && storedBackup.webdav.filename ? storedBackup.webdav.filename : 'cherry-studio-web-backup.json'
      },
      lastBackupAt: storedBackup?.lastBackupAt || null,
      lastRestoreAt: storedBackup?.lastRestoreAt || null,
      lastBackupResult: storedBackup?.lastBackupResult || null
    }
  } catch (error) {
    console.error('[store] Failed to parse data/db.json, starting fresh:', error)
  }
  return state
}

export function getState(): RuntimeState {
  return state
}

export function persist(): void {
  try {
    const tmp = `${DB_FILE}.tmp`
    writeFileSync(tmp, JSON.stringify(toStored(), null, 2), 'utf8')
    renameSync(tmp, DB_FILE)
  } catch (error) {
    console.error('[store] Failed to persist state:', error)
  }
}

export function addLog(log: GatewayLog): void {
  state.logs.unshift(log)
  if (state.logs.length > MAX_LOGS) state.logs.length = MAX_LOGS
  // Update cumulative usage counters (all gateway endpoints funnel through here).
  const usage = state.governance.usage
  const promptTokens = Math.max(0, log.promptTokens || 0)
  const completionTokens = Math.max(0, log.completionTokens || 0)
  const cachedTokens = Math.min(promptTokens, Math.max(0, Math.floor(log.cachedTokens || 0)))
  addLogToBucket(usage.totals, log)
  const modelKey = usageModelKey(log)
  const modelBucket =
    usage.byModel[modelKey] ||
    (usage.byModel[modelKey] = {
      ...emptyUsage(),
      providerId: log.providerId,
      modelId: log.modelResolved || log.modelRequested
    })
  addLogToBucket(modelBucket, log)
  const now = new Date()
  const day = localDayKey(now)
  const dayBucket = usage.byDay[day] || (usage.byDay[day] = emptyUsage())
  addLogToBucket(dayBucket, log)
  const cutoff = new Date(now)
  cutoff.setDate(cutoff.getDate() - (USAGE_RETENTION_DAYS - 1))
  const cutoffKey = localDayKey(cutoff)
  const dayKeys = Object.keys(usage.byDay)
  if (dayKeys.length > USAGE_RETENTION_DAYS) {
    dayKeys.sort()
    for (const stale of dayKeys.slice(0, dayKeys.length - USAGE_RETENTION_DAYS)) delete usage.byDay[stale]
  }
  // Per-model per-day buckets (filtered dashboard); retained for the same 90-day window.
  const modelDays = usage.byModelDay[modelKey] || (usage.byModelDay[modelKey] = {})
  const modelDayBucket = modelDays[day] || (modelDays[day] = emptyUsage())
  addLogToBucket(modelDayBucket, log)
  for (const key of Object.keys(modelDays)) {
    if (key < cutoffKey) delete modelDays[key]
  }
  if (Object.keys(modelDays).length === 0) delete usage.byModelDay[modelKey]
  // Timing sample for the performance dashboard (successful requests only).
  const sample = perfSampleFromLog(log, day)
  if (sample) {
    usage.perfSamples.push(sample)
    if (usage.perfSamples.length > MAX_PERF_SAMPLES) usage.perfSamples.splice(0, usage.perfSamples.length - MAX_PERF_SAMPLES)
  }
  if (log.keyId) {
    const quota = getKeyUsage(log.keyId)
    quota.dayRequests += 1
    quota.monthTokens += promptTokens + completionTokens
  }
  if (log.modelGroup?.id) {
    const groupStats =
      state.modelGroupMonitor.groups[log.modelGroup.id] ||
      (state.modelGroupMonitor.groups[log.modelGroup.id] = {
        requests: 0,
        successes: 0,
        failures: 0,
        failoverRequests: 0,
        failoverSuccesses: 0,
        totalAttempts: 0,
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0
      })
    groupStats.promptTokens += promptTokens
    groupStats.completionTokens += completionTokens
    groupStats.cachedTokens = (Number(groupStats.cachedTokens) || 0) + cachedTokens
  }
}

export function addMcpGatewayLog(log: McpGatewayLog): void {
  state.mcpGateway.logs.unshift(log)
  if (state.mcpGateway.logs.length > MAX_MCP_LOGS) state.mcpGateway.logs.length = MAX_MCP_LOGS
}

loadState()
