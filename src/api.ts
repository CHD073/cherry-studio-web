import type {
  AuditLogEntry,
  BackupState,
  ChannelsState,
  CherryCloudStatus,
  ExposedModelsState,
  FetchModelsResult,
  GatewayLog,
  GatewayState,
  KnowledgeAdminState,
  KnowledgeDocument,
  KnowledgeSearchResult,
  McpGatewayState,
  McpKeyAccess,
  MemoryAdminState,
  MemoryRecordView,
  MemorySearchResult,
  MiniAppsState,
  ModelGroupsState,
  ModelMetadataInput,
  OverviewState,
  PromptLibraryState,
  RoutingState,
  ScheduledTask,
  SkillsState,
  UsageDashboard,
  McpServerInput,
  McpServerView,
  McpTemplate,
  McpToolCallResult,
  ModelConfig,
  ModelProviderOverride,
  ProviderConfig,
  ProviderPreset,
  ProviderQuotaConfig,
  ProviderQuotaResponse,
  TestResult,
  TasksState,
  TaskRun,
  WebToolsConfig,
  WebToolTestResult
} from '../shared/types'

const ADMIN_TOKEN_KEY = 'csw-admin-token'

/** Admin token is kept in this browser's localStorage only when admin auth is enabled server-side. */
export function getAdminToken(): string {
  try {
    return localStorage.getItem(ADMIN_TOKEN_KEY) || ''
  } catch {
    return ''
  }
}

export function setAdminToken(token: string): void {
  try {
    if (token) localStorage.setItem(ADMIN_TOKEN_KEY, token)
    else localStorage.removeItem(ADMIN_TOKEN_KEY)
  } catch {
    // storage may be unavailable in private mode
  }
}

export class ApiError extends Error {
  status: number
  code?: string

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  // Only management API calls carry the admin token; /v1 and /mcp use gateway keys instead.
  if (path.startsWith('/api/')) {
    const adminToken = getAdminToken()
    if (adminToken) headers.Authorization = `Bearer ${adminToken}`
  }
  let res: Response
  try {
    res = await fetch(path, {
      method,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal
    })
  } catch (error: any) {
    if (error?.name === 'AbortError') throw error
    throw new ApiError('无法连接到后端服务，请确认服务正在运行', 0, 'network_error')
  }
  const text = await res.text()
  let data: any = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = null
    }
  }
  if (!res.ok) {
    const code = data?.error?.code || (typeof data?.error === 'string' ? data.error : undefined)
    const message =
      (typeof data?.message === 'string' && data.message) ||
      (typeof data?.error?.message === 'string' && data.error.message) ||
      (typeof data?.error === 'string' && data.error) ||
      `请求失败（HTTP ${res.status}）`
    if (
      res.status === 401 &&
      path.startsWith('/api/') &&
      !path.startsWith('/api/auth/') &&
      (code === 'admin_auth_required' || code === 'admin_token_invalid')
    ) {
      // The admin token is missing, wrong, or was rotated after a server restart: ask App to show the login screen.
      window.dispatchEvent(new CustomEvent('csw-auth-required'))
    }
    throw new ApiError(message, res.status, code)
  }
  return data as T
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export const api = {
  // Admin auth
  authStatus: () => request<{ required: boolean; authenticated: boolean }>('GET', '/api/auth/status'),
  login: (token: string) => request<{ ok: boolean; required?: boolean }>('POST', '/api/auth/login', { token }),

  catalog: (() => {
    // The bundled provider catalog is static for the lifetime of the server process/build.
    let cache: { presets: ProviderPreset[]; catalog: { providers: number; models: number } } | null = null
    return () => {
      if (cache) return Promise.resolve(cache)
      return request<{ presets: ProviderPreset[]; catalog: { providers: number; models: number } }>('GET', '/api/catalog').then((res) => {
        cache = res
        return res
      })
    }
  })(),

  // Providers
  listProviders: () => request<{ providers: ProviderConfig[] }>('GET', '/api/providers'),
  createProvider: (payload: Record<string, unknown>) => request<{ provider: ProviderConfig }>('POST', '/api/providers', payload),
  updateProvider: (id: string, payload: Record<string, unknown>) =>
    request<{ provider: ProviderConfig }>('PATCH', `/api/providers/${encodeURIComponent(id)}`, payload),
  getProviderQuota: (id: string) =>
    request<ProviderQuotaResponse>('GET', `/api/providers/${encodeURIComponent(id)}/quota`),
  updateProviderQuota: (id: string, payload: ProviderQuotaConfig) =>
    request<ProviderQuotaResponse>('PUT', `/api/providers/${encodeURIComponent(id)}/quota`, payload),
  deleteProvider: (id: string) => request<{ ok: true }>('DELETE', `/api/providers/${encodeURIComponent(id)}`),
  testProvider: (id: string, draft: { baseUrl?: string; apiKey?: string }) =>
    request<TestResult>('POST', `/api/providers/${encodeURIComponent(id)}/test`, draft),
  testProviderModel: (id: string, payload: { modelId: string; baseUrl?: string; apiKey?: string }) =>
    request<TestResult>('POST', `/api/providers/${encodeURIComponent(id)}/models/test`, payload),
  fetchProviderModels: (id: string, draft: { baseUrl?: string; apiKey?: string }) =>
    request<FetchModelsResult>('POST', `/api/providers/${encodeURIComponent(id)}/fetch-models`, draft),
  addModels: (id: string, models: Array<{ id: string; name?: string } & ModelMetadataInput>, source: 'fetched' | 'manual' = 'fetched') =>
    request<{ provider: ProviderConfig; added: number }>('POST', `/api/providers/${encodeURIComponent(id)}/models`, { models, source }),
  updateModel: (
    id: string,
    payload: { modelId: string; enabled?: boolean; name?: string; restoreAuto?: boolean; providerOverride?: ModelProviderOverride | null; quotaMultiplier?: number | null } & ModelMetadataInput
  ) =>
    request<{ provider: ProviderConfig | null; model?: ModelConfig | null }>('PATCH', `/api/providers/${encodeURIComponent(id)}/models`, payload),
  deleteModel: (id: string, modelId: string) =>
    request<{ provider: ProviderConfig }>(
      'DELETE',
      `/api/providers/${encodeURIComponent(id)}/models?modelId=${encodeURIComponent(modelId)}`
    ),
  bulkModels: (id: string, action: 'enable-all' | 'disable-all' | 'remove-disabled') =>
    request<{ provider: ProviderConfig }>('POST', `/api/providers/${encodeURIComponent(id)}/models/bulk`, { action }),
  syncProviderModelsAuto: (id: string) =>
    request<{ provider: ProviderConfig; updated: number }>('POST', `/api/providers/${encodeURIComponent(id)}/models/sync-auto`, {}),

  // Cherry Plus (Cherry Cloud OAuth login)
  getCherryCloud: () => request<CherryCloudStatus>('GET', '/api/cherry-cloud'),
  startCherryCloudLogin: () => request<CherryCloudStatus>('POST', '/api/cherry-cloud/login/start', {}),
  cancelCherryCloudLogin: () => request<CherryCloudStatus>('POST', '/api/cherry-cloud/login/cancel', {}),
  completeCherryCloudLogin: (callbackUrl: string) =>
    request<CherryCloudStatus>('POST', '/api/cherry-cloud/login/complete', { callbackUrl }),
  refreshCherryCloud: () => request<CherryCloudStatus>('POST', '/api/cherry-cloud/refresh', {}),
  setCherryCloudEnabled: (enabled: boolean) => request<CherryCloudStatus>('PATCH', '/api/cherry-cloud', { enabled }),
  logoutCherryCloud: () => request<CherryCloudStatus>('DELETE', '/api/cherry-cloud'),

  // Gateway
  getGateway: (includeLogs = false) => request<GatewayState>('GET', includeLogs ? '/api/gateway?includeLogs=1' : '/api/gateway'),
  getGatewayLogs: () => request<{ logs: GatewayLog[] }>('GET', '/api/gateway/logs'),
  setGatewayEnabled: (enabled: boolean) => request<GatewayState>('PATCH', '/api/gateway', { enabled }),
  createGatewayKey: (name: string, mcpAccess?: McpKeyAccess) =>
    request<{ key: string; keyInfo: GatewayState['keys'][number] }>('POST', '/api/gateway/keys', {
      name,
      ...(mcpAccess !== undefined ? { mcpAccess } : {})
    }),
  getGatewayKeySecret: (id: string) =>
    request<{ key: string }>('GET', `/api/gateway/keys/${encodeURIComponent(id)}/secret`),
  rotateGatewayKey: (id: string) =>
    request<{ key: string; keyInfo: GatewayState['keys'][number] }>('POST', `/api/gateway/keys/${encodeURIComponent(id)}/rotate`, {}),
  updateGatewayKey: (
    id: string,
    payload: {
      name?: string
      enabled?: boolean
      mcpAccess?: McpKeyAccess
      mcpTools?: string[] | null
      limits?: { dailyRequests?: number; monthlyTokens?: number } | null
    }
  ) => request<{ keyInfo: GatewayState['keys'][number] }>('PATCH', `/api/gateway/keys/${encodeURIComponent(id)}`, payload),
  deleteGatewayKey: (id: string) => request<{ ok: true }>('DELETE', `/api/gateway/keys/${encodeURIComponent(id)}`),
  clearGatewayLogs: () => request<{ ok: true }>('DELETE', '/api/gateway/logs'),

  // MCP aggregated gateway
  getMcpGateway: (includeLogs = false) => request<McpGatewayState>('GET', includeLogs ? '/api/mcp/gateway?includeLogs=1' : '/api/mcp/gateway'),
  setMcpGatewayEnabled: (enabled: boolean) => request<McpGatewayState>('PATCH', '/api/mcp/gateway', { enabled }),
  clearMcpGatewayLogs: () => request<{ ok: true }>('DELETE', '/api/mcp/gateway/logs'),

  // Built-in web tools
  getWebTools: () => request<WebToolsConfig>('GET', '/api/web-tools'),
  updateWebTools: (payload: { enabled?: boolean; search?: Partial<WebToolsConfig['search']> }) =>
    request<WebToolsConfig>('PATCH', '/api/web-tools', payload),
  testWebTools: (payload: { search?: Partial<WebToolsConfig['search']>; query?: string }) =>
    request<WebToolTestResult>('POST', '/api/web-tools/test', payload),

  // Knowledge base
  getKnowledge: () => request<KnowledgeAdminState>('GET', '/api/knowledge'),
  updateKnowledge: (payload: { enabled?: boolean; embeddingModel?: string }) =>
    request<KnowledgeAdminState>('PATCH', '/api/knowledge', payload),
  createKnowledgeBase: (payload: { name: string; description?: string }) =>
    request<KnowledgeAdminState>('POST', '/api/knowledge/bases', payload),
  updateKnowledgeBase: (id: string, payload: { name?: string; description?: string }) =>
    request<KnowledgeAdminState>('PATCH', `/api/knowledge/bases/${encodeURIComponent(id)}`, payload),
  deleteKnowledgeBase: (id: string) => request<KnowledgeAdminState>('DELETE', `/api/knowledge/bases/${encodeURIComponent(id)}`),
  addKnowledgeDocument: (baseId: string, payload: { title?: string; content: string; sourceName?: string }) =>
    request<{ document: KnowledgeDocument; state: KnowledgeAdminState }>(
      'POST',
      `/api/knowledge/bases/${encodeURIComponent(baseId)}/documents`,
      payload
    ),
  deleteKnowledgeDocument: (id: string) => request<KnowledgeAdminState>('DELETE', `/api/knowledge/documents/${encodeURIComponent(id)}`),
  searchKnowledge: (payload: { query: string; baseId?: string; topK?: number }) =>
    request<KnowledgeSearchResult>('POST', '/api/knowledge/search', payload),

  // Long-term memory
  getMemory: () => request<MemoryAdminState>('GET', '/api/memory'),
  updateMemory: (payload: { enabled?: boolean }) => request<MemoryAdminState>('PATCH', '/api/memory', payload),
  addMemoryRecord: (payload: { content: string; namespace?: string; tags?: string[] }) =>
    request<{ record: MemoryRecordView; state: MemoryAdminState }>('POST', '/api/memory/records', payload),
  deleteMemoryRecord: (id: string) => request<MemoryAdminState>('DELETE', `/api/memory/records/${encodeURIComponent(id)}`),
  clearMemoryNamespace: (namespace: string) =>
    request<MemoryAdminState>('DELETE', `/api/memory/namespaces/${encodeURIComponent(namespace)}`),
  searchMemory: (payload: { query: string; namespace?: string; topK?: number }) =>
    request<MemorySearchResult>('POST', '/api/memory/search', payload),

  // Prompt library
  getPrompts: () => request<PromptLibraryState>('GET', '/api/prompts'),
  updatePromptLibrary: (payload: { enabled?: boolean }) => request<PromptLibraryState>('PATCH', '/api/prompts', payload),
  createPrompt: (payload: { name: string; description?: string; content: string; tags?: string[] }) =>
    request<PromptLibraryState>('POST', '/api/prompts', payload),
  updatePrompt: (id: string, payload: { name?: string; description?: string; content?: string; tags?: string[] }) =>
    request<PromptLibraryState>('PATCH', `/api/prompts/${encodeURIComponent(id)}`, payload),
  deletePrompt: (id: string) => request<PromptLibraryState>('DELETE', `/api/prompts/${encodeURIComponent(id)}`),

  // Skills registry
  getSkills: () => request<SkillsState>('GET', '/api/skills'),
  updateSkills: (payload: { enabled?: boolean }) => request<SkillsState>('PATCH', '/api/skills', payload),
  createSkill: (payload: { name: string; description?: string; tags?: string[]; content: string }) =>
    request<SkillsState>('POST', '/api/skills', payload),
  updateSkill: (id: string, payload: { name?: string; description?: string; tags?: string[]; content?: string }) =>
    request<SkillsState>('PATCH', `/api/skills/${encodeURIComponent(id)}`, payload),
  deleteSkill: (id: string) => request<SkillsState>('DELETE', `/api/skills/${encodeURIComponent(id)}`),

  // Routing, usage, overview & audit
  getRouting: () => request<RoutingState>('GET', '/api/routing'),
  updateRouting: (payload: {
    retries?: number
    fallbackEnabled?: boolean
    fallbackModels?: string[]
    pricingCurrency?: string
    pricing?: Array<{ id?: string; model: string; inputPer1M: number; outputPer1M: number }>
  }) => request<RoutingState>('PATCH', '/api/routing', payload),
  createAlias: (payload: { alias: string; target: string }) => request<RoutingState>('POST', '/api/aliases', payload),
  updateAlias: (id: string, payload: { alias?: string; target?: string }) =>
    request<RoutingState>('PATCH', `/api/aliases/${encodeURIComponent(id)}`, payload),
  deleteAlias: (id: string) => request<RoutingState>('DELETE', `/api/aliases/${encodeURIComponent(id)}`),
  getUsage: (params?: { days?: number | 'all'; offset?: number; providerId?: string; modelKey?: string; stat?: 'median' | 'mean' | 'p95' }) => {
    const query = new URLSearchParams()
    if (params?.days !== undefined && params.days !== 'all') query.set('days', String(params.days))
    if (params?.days !== undefined && params.days !== 'all' && params.offset) query.set('offset', String(params.offset))
    if (params?.providerId) query.set('providerId', params.providerId)
    if (params?.modelKey) query.set('modelKey', params.modelKey)
    if (params?.stat) query.set('stat', params.stat)
    const qs = query.toString()
    return request<UsageDashboard>('GET', qs ? `/api/usage?${qs}` : '/api/usage')
  },
  getOverview: () => request<OverviewState>('GET', '/api/overview'),

  // Model groups & automatic failover
  getModelGroups: () => request<ModelGroupsState>('GET', '/api/model-groups'),
  createModelGroup: (payload: Record<string, unknown>) => request<ModelGroupsState>('POST', '/api/model-groups', payload),
  updateModelGroup: (id: string, payload: Record<string, unknown>) =>
    request<ModelGroupsState>('PATCH', `/api/model-groups/${encodeURIComponent(id)}`, payload),
  deleteModelGroup: (id: string) => request<ModelGroupsState>('DELETE', `/api/model-groups/${encodeURIComponent(id)}`),
  healthCheckModelGroup: (id: string) =>
    request<ModelGroupsState>('POST', `/api/model-groups/${encodeURIComponent(id)}/health-check`, {}),
  resetModelGroup: (id: string) =>
    request<ModelGroupsState>('POST', `/api/model-groups/${encodeURIComponent(id)}/reset`, {}),
  // Exposed single models ("对外模型")
  getExposedModels: () => request<ExposedModelsState>('GET', '/api/exposed-models'),
  createExposedModels: (items: Array<Record<string, unknown>>) =>
    request<ExposedModelsState>('POST', '/api/exposed-models', { items }),
  createExposedModel: (payload: Record<string, unknown>) =>
    request<ExposedModelsState>('POST', '/api/exposed-models', payload),
  updateExposedModel: (id: string, payload: Record<string, unknown>) =>
    request<ExposedModelsState>('PATCH', `/api/exposed-models/${encodeURIComponent(id)}`, payload),
  deleteExposedModel: (id: string) =>
    request<ExposedModelsState>('DELETE', `/api/exposed-models/${encodeURIComponent(id)}`),
  getAudit: () => request<{ logs: AuditLogEntry[] }>('GET', '/api/audit'),
  clearAuditLogs: () => request<{ ok: true }>('DELETE', '/api/audit/logs'),

  // Document text extraction (docx / xlsx / pptx / html / plain text)
  extractDocument: (payload: { filename?: string; content?: string; content_base64?: string }) =>
    request<{ filename?: string; format: string; title?: string; chars: number; text: string; truncated?: boolean; ocr?: boolean; pageCount?: number }>(
      'POST',
      '/api/documents/extract',
      payload
    ),

  // Scheduled tasks & webhooks
  getTasks: () => request<TasksState>('GET', '/api/tasks'),
  createTask: (payload: Record<string, unknown>) => request<TasksState>('POST', '/api/tasks', payload),
  updateTask: (id: string, payload: Record<string, unknown>) =>
    request<TasksState>('PATCH', `/api/tasks/${encodeURIComponent(id)}`, payload),
  deleteTask: (id: string) => request<TasksState>('DELETE', `/api/tasks/${encodeURIComponent(id)}`),
  runTask: (id: string) => request<{ run: TaskRun; state: TasksState }>('POST', `/api/tasks/${encodeURIComponent(id)}/run`, {}),
  clearTaskLogs: () => request<TasksState>('DELETE', '/api/tasks/logs'),

  // MCP
  listMcpServers: () => request<{ servers: McpServerView[] }>('GET', '/api/mcp/servers'),
  listMcpTemplates: () => request<{ templates: McpTemplate[] }>('GET', '/api/mcp/templates'),
  createMcpServer: (input: McpServerInput) => request<{ server: McpServerView }>('POST', '/api/mcp/servers', input),
  updateMcpServer: (id: string, input: Partial<McpServerInput>) =>
    request<{ server: McpServerView }>('PATCH', `/api/mcp/servers/${encodeURIComponent(id)}`, input),
  deleteMcpServer: (id: string) => request<{ ok: true }>('DELETE', `/api/mcp/servers/${encodeURIComponent(id)}`),
  connectMcpServer: (id: string) => request<{ server: McpServerView }>('POST', `/api/mcp/servers/${encodeURIComponent(id)}/connect`, {}),
  disconnectMcpServer: (id: string) => request<{ server: McpServerView }>('POST', `/api/mcp/servers/${encodeURIComponent(id)}/disconnect`, {}),
  callMcpTool: (id: string, name: string, args: Record<string, unknown>) =>
    request<{ result: McpToolCallResult }>('POST', `/api/mcp/servers/${encodeURIComponent(id)}/tools/call`, { name, arguments: args }),
  readMcpResource: (id: string, uri: string) =>
    request<{ result: any }>('POST', `/api/mcp/servers/${encodeURIComponent(id)}/resources/read`, { uri }),
  getMcpPrompt: (id: string, name: string, args: Record<string, string>) =>
    request<{ result: any }>('POST', `/api/mcp/servers/${encodeURIComponent(id)}/prompts/get`, { name, arguments: args }),
  importMcpJson: (json: string) =>
    request<{ created: McpServerView[]; errors: string[] }>('POST', '/api/mcp/import', { json }),

  // IM channels (Telegram polling / inbound+outbound webhook)
  getChannels: () => request<ChannelsState>('GET', '/api/channels'),
  createChannel: (payload: Record<string, unknown>) => request<ChannelsState>('POST', '/api/channels', payload),
  updateChannel: (id: string, payload: Record<string, unknown>) =>
    request<ChannelsState>('PATCH', `/api/channels/${encodeURIComponent(id)}`, payload),
  deleteChannel: (id: string) => request<ChannelsState>('DELETE', `/api/channels/${encodeURIComponent(id)}`),
  sendChannelMessage: (token: string, payload: { text: string; sessionId?: string }) =>
    request<{ ok: true; reply: string; sessionId: string; channelId: string }>(
      'POST',
      `/channels/${encodeURIComponent(token)}/message`,
      payload
    ),

  // Mini Apps (sandboxed HTML widgets hosted under /apps/<slug>)
  getMiniApps: () => request<MiniAppsState>('GET', '/api/apps'),
  updateMiniApps: (payload: { enabled?: boolean }) => request<MiniAppsState>('PATCH', '/api/apps', payload),
  createMiniApp: (payload: Record<string, unknown>) => request<MiniAppsState>('POST', '/api/apps', payload),
  updateMiniApp: (id: string, payload: Record<string, unknown>) =>
    request<MiniAppsState>('PATCH', `/api/apps/${encodeURIComponent(id)}`, payload),
  deleteMiniApp: (id: string) => request<MiniAppsState>('DELETE', `/api/apps/${encodeURIComponent(id)}`),

  // Backup & restore (snapshot export/import + WebDAV)
  getBackup: () => request<BackupState>('GET', '/api/backup'),
  updateBackup: (payload: { webdav?: { url?: string; username?: string; password?: string; filename?: string } }) =>
    request<BackupState>('PATCH', '/api/backup', payload),
  exportBackup: () => request<Record<string, unknown>>('GET', '/api/backup/export'),
  importBackup: (snapshot: Record<string, unknown>) =>
    request<{ ok: true; restored: Record<string, number>; backup: BackupState }>('POST', '/api/backup/import', { snapshot }),
  uploadBackup: () =>
    request<{ ok: boolean; status?: number; message: string; at?: string }>('POST', '/api/backup/webdav/upload', {}),
  downloadBackup: () =>
    request<{ ok: boolean; status?: number; message: string; restored?: Record<string, number> }>(
      'POST',
      '/api/backup/webdav/download',
      {}
    )
}

/** A log entry may have optional fields; export the type for convenience. */
export type { GatewayLog }
