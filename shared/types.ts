import type { ModelKind } from './modelKind'

export type Protocol = 'openai' | 'anthropic' | 'gemini' | 'cherry-cloud'

/** Virtual provider id of the signed-in Cherry Plus account. */
export const CHERRY_CLOUD_PROVIDER_ID = 'cherryai-subscription'

/** Modality identifiers used for model input / output capabilities. */
export type InputModality = 'text' | 'image' | 'audio' | 'video'
export type OutputModality = 'text' | 'image' | 'audio' | 'video' | 'vector'

/** A reasoning control advertised by the model catalog (toggle / effort levels / token budget). */
export interface ModelReasoningControl {
  kind: 'toggle' | 'effort' | 'budget'
  /** Effort values when kind = 'effort'. */
  values?: string[]
  /** Default effort value or toggle default when advertised by the catalog. */
  default?: string | boolean
  /** Token budget bounds when kind = 'budget'. */
  min?: number
  max?: number
}

/**
 * Reasoning / thinking metadata. Purely descriptive: it is shown in the UI and can be edited
 * manually, but the gateway never validates or translates client reasoning parameters with it.
 */
export interface ModelReasoning {
  /** Effort levels the model accepts, e.g. none / low / medium / high / xhigh / max / auto. */
  supportedEfforts?: string[]
  defaultEffort?: string
  controls?: ModelReasoningControl[]
  thinkingTokenLimits?: { min?: number; max?: number }
  /** Catalog hint about the provider wire format (e.g. budget / effort / adaptive-always). */
  wireDialect?: string
}

/** Model metadata fields that can be overridden manually; Cherry Cloud sync keeps these values. */
export type ModelManualField =
  | 'name'
  | 'contextWindow'
  | 'maxOutputTokens'
  | 'capabilities'
  | 'inputModalities'
  | 'outputModalities'
  | 'reasoning'

/** Client payload for editing model metadata; `null` clears the field (and its manual override). */
export interface ModelMetadataInput {
  contextWindow?: number | null
  maxOutputTokens?: number | null
  capabilities?: string[] | null
  inputModalities?: string[] | null
  outputModalities?: string[] | null
  reasoning?: ModelReasoning | null
}

export interface SuggestedModel {
  id: string
  name: string
  capabilities?: string[]
  contextWindow?: number
  maxOutputTokens?: number
  inputModalities?: string[]
  outputModalities?: string[]
  reasoning?: ModelReasoning
}

export interface ProviderPreset {
  id: string
  name: string
  protocol: Protocol
  baseUrl: string
  website?: string
  docsUrl?: string
  apiKeyUrl?: string
  color: string
  description?: string
  local?: boolean
  suggestedModels: SuggestedModel[]
}

export type ProviderQuotaTierKey = 'hourly' | 'weekly' | 'monthly'

/** One nested token quota tier (hourly ⊂ weekly ⊂ monthly). */
export interface ProviderQuotaTierConfig {
  enabled: boolean
  /** Token limit (0 when disabled). */
  limitTokens: number
  /** ISO timestamp of the next reset for this tier. */
  nextResetAt: string
}

/** Provider-level custom token quota configuration. */
export interface ProviderQuotaConfig {
  enabled: boolean
  hourly: ProviderQuotaTierConfig
  weekly: ProviderQuotaTierConfig
  monthly: ProviderQuotaTierConfig
}

export interface ProviderQuotaTierView extends ProviderQuotaTierConfig {
  key: ProviderQuotaTierKey
  usedTokens: number
  remainingTokens: number
  percent: number
  exhausted: boolean
}

export interface ProviderQuotaView {
  providerId: string
  enabled: boolean
  exhausted: boolean
  exhaustedTiers: ProviderQuotaTierKey[]
  tiers: {
    hourly: ProviderQuotaTierView
    weekly: ProviderQuotaTierView
    monthly: ProviderQuotaTierView
  }
}

export interface ProviderQuotaResponse {
  quota: ProviderQuotaConfig
  status: ProviderQuotaView
}

/** Per-model provider override: inherit blank fields from the parent provider. */
export interface ModelProviderOverride {
  enabled: boolean
  /** Override wire protocol; omit to inherit the parent provider's protocol. */
  protocol?: Exclude<Protocol, 'cherry-cloud'>
  /** Optional display name used in error hints; does not change the provider grouping. */
  name?: string
  apiKey?: string
  baseUrl?: string
  /** Override endpoint path (e.g. /chat/completions, /embeddings); blank uses the protocol default. */
  apiPath?: string
  headers?: Record<string, string>
  body?: Record<string, unknown>
}

export interface ModelConfig {
  id: string
  name: string
  enabled: boolean
  capabilities?: string[]
  contextWindow?: number
  maxOutputTokens?: number
  inputModalities?: string[]
  outputModalities?: string[]
  reasoning?: ModelReasoning
  /** Metadata fields manually edited by the admin (used to keep overrides across Cherry Cloud sync). */
  manualFields?: ModelManualField[]
  /** Optional per-model provider rewrite (protocol / credentials / base URL / path / headers / body). */
  providerOverride?: ModelProviderOverride
  /** Multiplier applied to actual token usage when charging the provider's custom quota (default 1). */
  quotaMultiplier?: number
  source?: 'preset' | 'manual' | 'fetched'
}

export interface ProviderConfig {
  id: string
  presetId?: string
  name: string
  protocol: Protocol
  baseUrl: string
  apiKey: string
  enabled: boolean
  website?: string
  docsUrl?: string
  apiKeyUrl?: string
  color?: string
  local?: boolean
  models: ModelConfig[]
  createdAt: string
  updatedAt: string
}

export interface ProviderStats {
  modelCount: number
  enabledModelCount: number
}

/** MCP gateway access scope granted to a gateway key. An empty array is treated as `none`. */
export type McpKeyAccess = 'all' | 'none' | string[]

/** Per-key token / request quotas; absent or 0 means unlimited. */
export interface KeyLimits {
  dailyRequests?: number
  monthlyTokens?: number
}

export interface KeyQuotaUsage {
  day: string
  month: string
  dayRequests: number
  monthTokens: number
}

export interface GatewayKeyInfo {
  id: string
  name: string
  prefix: string
  enabled: boolean
  createdAt: string
  /** Last secret rotation time, when the key has been rotated. */
  rotatedAt?: string | null
  /** True when the server holds an encrypted copy of the secret and can copy it on demand. */
  copyable?: boolean
  lastUsedAt?: string | null
  requestCount: number
  /** MCP gateway scope: which servers this key may access through `/mcp`. */
  mcpAccess: McpKeyAccess
  /** Optional MCP tool allowlist: null/undefined = all tools of allowed servers; array = only these exposed tool names ([] = none). */
  mcpTools?: string[] | null
  /** Optional quotas for `/v1` requests. */
  limits?: KeyLimits
  /** Current quota counters (local day / month). */
  quotaUsage?: KeyQuotaUsage
  mcpRequestCount?: number
  mcpLastUsedAt?: string | null
}

export interface GatewayLog {
  id: string
  ts: string
  /** Wire API used by the caller; absent means OpenAI-compatible (/v1/chat/completions or Playground). */
  api?: 'openai' | 'anthropic' | 'responses'
  /** Number of upstream attempts (retries / fallbacks included); absent means 1. */
  attempts?: number
  /** True when the final successful attempt used a fallback model instead of the requested / primary model. */
  fallbackUsed?: boolean
  /** Model alias that rewrote the requested model, when one was used. */
  alias?: string
  /** Model group routing details when the request targeted a model group. */
  modelGroup?: ModelGroupLogInfo
  keyId?: string
  keyName: string
  modelRequested: string
  modelResolved?: string
  providerId?: string
  providerName?: string
  protocol?: Protocol
  status: 'success' | 'error'
  httpStatus: number
  durationMs: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  /** Prompt tokens served from the provider's prompt cache (subset of promptTokens). */
  cachedTokens?: number
  /** Prompt tokens written to the provider's prompt cache (Anthropic cache_creation_input_tokens). */
  cacheWriteTokens?: number
  /** Reasoning / thinking tokens (subset of completionTokens). */
  reasoningTokens?: number
  /** Streaming only: time from upstream request start to the first output delta (ms). */
  ttftMs?: number
  /** Streaming only: thinking phase duration before the first answer delta (ms). */
  thinkMs?: number
  stream: boolean
  error?: string
  preview?: string
}

/**
 * Unified public-name rule shared by exposed single models, model groups and aliases.
 * Names start with a letter or number (any script, including Chinese), may contain letters,
 * numbers, combining marks, `. _ - / ( ) [ ] @ +` and single spaces (never two in a row, never
 * a trailing space), and stay within 80 characters. Colons stay forbidden because of the legacy
 * `group:` prefix and `providerId:modelId` references; other whitespace and control characters
 * are rejected. Callers trim input before validating.
 */
export const PUBLIC_MODEL_NAME_PATTERN = /^(?!.* {2})[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}._\-/()\[\]@+ ]{0,78}[\p{L}\p{N}\p{M}._\-/()\[\]@+])?$/u

/** User-facing summary of the public name rule (without the entity-specific subject). */
export const PUBLIC_MODEL_NAME_RULE = '需以中文、字母或数字开头，可含中文、字母、数字、空格与 . _ - / ( ) [ ] @ +（≤ 80 字符，不能包含冒号、连续空格，也不能以空格结尾）'

export interface ExposedModel {
  id: string
  /** Public model ID clients pass in `model` (unique across exposed models, model groups and aliases). */
  name: string
  /** Real model reference: `providerId:modelId`. */
  target: string
  displayName?: string
  description?: string
  enabled: boolean
  createdAt: string
  updatedAt: string
}

/** Exposed single model enriched with its target's live availability and metadata. */
export interface ExposedModelView extends ExposedModel {
  providerId: string
  providerName: string
  providerColor?: string
  modelId: string
  modelName: string
  capabilities?: string[]
  contextWindow?: number
  maxOutputTokens?: number
  inputModalities?: string[]
  outputModalities?: string[]
  reasoning?: ModelReasoning
  available: boolean
  unavailableReason?: string
}

/** Enabled real model that can be published as an exposed single model (or used as a group member). */
export interface RealModelOption {
  /** Qualified real model reference: `providerId:modelId`. */
  target: string
  providerId: string
  providerName: string
  providerColor?: string
  modelId: string
  modelName: string
  /** Whether this model is toggled ON for standalone public gateway display (`/v1/models`). */
  publicDisplay?: boolean
  capabilities?: string[]
  contextWindow?: number
  maxOutputTokens?: number
  inputModalities?: string[]
  outputModalities?: string[]
  reasoning?: ModelReasoning
  /** Existing exposed single-model entry pointing at this target, if any. */
  exposedId?: string
  exposedName?: string
}

export interface ExposedModelsState {
  models: ExposedModelView[]
  realModels: RealModelOption[]
}

export interface GatewayModel {
  /** Model id as exposed by the gateway (plain model id). */
  id: string
  /** Fully-qualified id that avoids collisions: `providerId:modelId`. */
  qualified: string
  providerId: string
  providerName: string
  providerColor?: string
  name: string
  capabilities?: string[]
  contextWindow?: number
  maxOutputTokens?: number
  inputModalities?: string[]
  outputModalities?: string[]
  reasoning?: ModelReasoning
  shared?: boolean
  /** Exposed single model or virtual model group. */
  kind?: 'model' | 'group'
}

export interface GatewayState {
  enabled: boolean
  endpoint: string
  keys: GatewayKeyInfo[]
  logs: GatewayLog[]
  models: GatewayModel[]
  stats: {
    totalRequests: number
    successRequests: number
    totalTokens: number
    totalCachedTokens: number
    /** Sum of prompt tokens across retained gateway logs (used for cache hit rate). */
    totalPromptTokens?: number
  }
}

export type McpTransport = 'stdio' | 'sse' | 'http'
export type McpStatus = 'disconnected' | 'connecting' | 'connected' | 'error'

export interface McpToolInfo {
  name: string
  description?: string
  inputSchema?: Record<string, any>
  title?: string
  outputSchema?: Record<string, any>
  annotations?: Record<string, any>
}

export interface McpResourceInfo {
  uri: string
  name?: string
  description?: string
  mimeType?: string
}

export interface McpPromptArgument {
  name: string
  description?: string
  required?: boolean
}

export interface McpPromptInfo {
  name: string
  description?: string
  arguments?: McpPromptArgument[]
}

export interface McpServerConfig {
  id: string
  name: string
  transport: McpTransport
  command?: string
  args: string[]
  cwd?: string
  env: Record<string, string>
  url?: string
  headers: Record<string, string>
  enabled: boolean
  createdAt: string
  updatedAt: string
}

export interface McpServerView extends McpServerConfig {
  status: McpStatus
  error?: string
  stderrTail?: string
  serverInfo?: { name?: string; version?: string; title?: string }
  tools: McpToolInfo[]
  resources: McpResourceInfo[]
  prompts: McpPromptInfo[]
}

export interface McpServerInput {
  name?: string
  transport: McpTransport
  command?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  enabled?: boolean
}

export interface McpTemplate {
  key: string
  name: string
  description: string
  transport: McpTransport
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  badge?: string
}

export interface McpToolCallResult {
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string; [key: string]: any }>
  isError?: boolean
  structuredContent?: any
  raw?: any
}

/** One call (tool / resource / prompt) routed through the aggregated MCP gateway. */
export interface McpGatewayLog {
  id: string
  ts: string
  keyId?: string
  keyName: string
  action: 'tool' | 'resource' | 'prompt'
  serverId: string
  serverName: string
  /** Namespaced tool or prompt name, or the exposed gateway resource URI. */
  target: string
  status: 'success' | 'error'
  durationMs: number
  error?: string
  preview?: string
}

export interface McpGatewayServerInfo {
  id: string
  name: string
  /** Namespace prefix used in exposed tool / prompt names and resource URIs. */
  slug: string
  enabled: boolean
  status: McpStatus
  tools: number
  resources: number
  prompts: number
  error?: string
}

export interface McpGatewayState {
  enabled: boolean
  /** Full URL of the aggregated Streamable HTTP MCP endpoint, e.g. http://127.0.0.1:8787/mcp */
  endpoint: string
  keys: GatewayKeyInfo[]
  servers: McpGatewayServerInfo[]
  /** Tool names of the built-in web tools currently exposed (web_search / web_fetch). */
  builtinTools: string[]
  logs: McpGatewayLog[]
  stats: {
    totalRequests: number
    successRequests: number
    /** Tools / resources / prompts currently exposed (enabled + connected servers, plus built-in tools). */
    totalTools: number
    totalResources: number
    totalPrompts: number
  }
}

export interface KnowledgeBase {
  id: string
  name: string
  description?: string
  createdAt: string
  updatedAt: string
}

export interface KnowledgeDocument {
  id: string
  baseId: string
  title: string
  sourceName?: string
  chars: number
  chunkCount: number
  createdAt: string
}

/** Stored chunk with its embedding vector. */
export interface KnowledgeChunk {
  id: string
  baseId: string
  docId: string
  index: number
  text: string
  embedding: number[]
}

export interface KnowledgeBaseView extends KnowledgeBase {
  documentCount: number
  chunkCount: number
}

export interface KnowledgeSearchHit {
  baseId: string
  baseName: string
  documentId: string
  title: string
  chunkIndex: number
  score: number
  text: string
}

export interface KnowledgeSearchResult {
  query: string
  baseId?: string
  topK: number
  hits: KnowledgeSearchHit[]
}

export interface EmbeddingModelOption {
  id: string
  qualified: string
  name: string
  providerId: string
  providerName: string
  protocol: Protocol
}

export interface KnowledgeAdminState {
  enabled: boolean
  /** Effective embedding model (explicit setting, or auto-detected from enabled gateway models). */
  embeddingModel: string
  embeddingModelAvailable: boolean
  bases: KnowledgeBaseView[]
  documents: KnowledgeDocument[]
  embeddingModels: EmbeddingModelOption[]
  totalChunks: number
}

export interface MemoryRecord {
  id: string
  namespace: string
  content: string
  tags: string[]
  embedding: number[]
  createdAt: string
  updatedAt: string
}

export interface MemoryRecordView {
  id: string
  namespace: string
  content: string
  tags: string[]
  createdAt: string
  updatedAt: string
}

export interface MemorySearchHit {
  id: string
  namespace: string
  content: string
  tags: string[]
  score: number
  createdAt: string
  updatedAt: string
}

export interface MemorySearchResult {
  query: string
  namespace?: string
  topK: number
  hits: MemorySearchHit[]
}

export interface MemoryAdminState {
  enabled: boolean
  total: number
  namespaces: Array<{ namespace: string; count: number; lastUpdatedAt: string }>
  records: MemoryRecordView[]
  /** Shares the knowledge base embedding model. */
  embeddingModel: string
  embeddingModelAvailable: boolean
  /** Filtered list of models that can actually serve embedding requests. */
  embeddingModels?: EmbeddingModelOption[]
  toolsExposed: boolean
}

export interface ModelAlias {
  id: string
  /** Requested model name, e.g. `claude-sonnet-4-5-20250929`. */
  alias: string
  /** Target model reference (model id or `providerId:modelId`). Must resolve to a real model, not another alias. */
  target: string
  createdAt: string
  updatedAt: string
}

export interface ModelPricing {
  id: string
  /** Model reference (qualified `providerId:modelId` or plain model id). */
  model: string
  /** Price per 1M input tokens. */
  inputPer1M: number
  /** Price per 1M output tokens. */
  outputPer1M: number
}

export interface RoutingSettings {
  retries: number
  fallbackEnabled: boolean
  fallbackModels: string[]
  pricingCurrency: string
  pricing: ModelPricing[]
}

export interface RoutingState {
  aliases: ModelAlias[]
  settings: RoutingSettings
}

export type ModelGroupStrategy = 'priority' | 'weighted' | 'round_robin'
export type ModelGroupRetryReason = 'timeout' | 'rate_limit' | 'server_error' | 'network'
export type ModelGroupFailoverReason = ModelGroupRetryReason | 'auth' | 'not_found'
export type ModelGroupFailureReason = ModelGroupFailoverReason | 'invalid_request' | 'unknown'
export type ModelGroupAttemptStatus = 'success' | 'error' | 'timeout' | 'skipped'
export type ModelGroupCircuitState = 'closed' | 'open' | 'half_open'
export type ModelGroupHealthState = 'unknown' | 'healthy' | 'unhealthy'

export interface ModelGroupMember {
  id: string
  /** Normalized real model reference: `providerId:modelId`. */
  model: string
  /** Lower value = higher priority (1-100). */
  priority: number
  /** Selection weight (1-100). */
  weight: number
  enabled: boolean
}

export interface ModelGroupCircuitBreaker {
  enabled: boolean
  failureThreshold: number
  failureWindowMs: number
  cooldownMs: number
  halfOpenMaxAttempts: number
}

export interface ModelGroupHealthCheck {
  enabled: boolean
  intervalMs: number
  timeoutMs: number
  failureThreshold: number
  prompt: string
}

export interface ModelGroupRoundRobin {
  /** When false, round_robin groups fall back to priority ordering. */
  enabled: boolean
  /** Smooth weighted round-robin when true; equal rotation when false. */
  weighted: boolean
}

export interface ModelGroup {
  id: string
  /** Exposed model id (`model` parameter) and unique group name. */
  name: string
  description?: string
  enabled: boolean
  strategy: ModelGroupStrategy
  timeoutMs: number
  retries: number
  retryBackoffMs: number
  retryOn: ModelGroupRetryReason[]
  failoverOn: ModelGroupFailoverReason[]
  roundRobin: ModelGroupRoundRobin
  circuitBreaker: ModelGroupCircuitBreaker
  healthCheck: ModelGroupHealthCheck
  members: ModelGroupMember[]
  createdAt: string
  updatedAt: string
}

export interface ModelGroupAttempt {
  memberId?: string
  model: string
  providerName?: string
  /** 1-based attempt number for the same member; absent for skipped members. */
  attempt?: number
  status: ModelGroupAttemptStatus
  httpStatus?: number
  durationMs: number
  timedOut?: boolean
  reason?: ModelGroupFailureReason | 'circuit_open' | 'health_unhealthy' | 'member_disabled' | 'member_unavailable' | 'half_open_limit' | 'provider_quota_exhausted'
  error?: string
}

export interface ModelGroupLogInfo {
  id: string
  name: string
  strategy: ModelGroupStrategy
  selectedMemberId?: string
  selectedMember?: string
  failoverUsed: boolean
  failoverCount: number
  attempts: ModelGroupAttempt[]
}

export interface ModelGroupGroupStats {
  requests: number
  successes: number
  failures: number
  failoverRequests: number
  failoverSuccesses: number
  totalAttempts: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
}

export interface ModelGroupMemberStats {
  attempts: number
  successes: number
  failures: number
  timeouts: number
  rateLimits: number
  totalLatencyMs: number
}

export interface ModelGroupEvent {
  id: string
  ts: string
  type: string
  memberId?: string
  model?: string
  message: string
}

export interface ModelGroupMonitorState {
  groups: Record<string, ModelGroupGroupStats>
  members: Record<string, ModelGroupMemberStats>
  events: Record<string, ModelGroupEvent[]>
}

export interface ModelGroupMemberRuntimeView {
  memberId: string
  model: string
  providerName?: string
  enabled: boolean
  available: boolean
  health: ModelGroupHealthState
  circuit: ModelGroupCircuitState
  circuitOpenUntil: number | null
  /** True when the member's provider has exhausted a custom quota tier (auto quota break). */
  quotaExhausted?: boolean
  quotaTier?: ProviderQuotaTierKey | null
  quotaResetAt?: string | null
  quotaMessage?: string | null
  consecutiveFailures: number
  lastError: string | null
  lastFailureReason: ModelGroupFailureReason | null
  lastSuccessAt: string | null
  lastFailureAt: string | null
  lastHealthCheckAt: string | null
  lastLatencyMs: number | null
  stats: ModelGroupMemberStats
}

export interface ModelGroupRuntimeView {
  groupId: string
  stats: ModelGroupGroupStats
  members: ModelGroupMemberRuntimeView[]
  events: ModelGroupEvent[]
  nextHealthCheckAt: string | null
  healthCheckRunning: boolean
}

export interface ModelGroupView extends ModelGroup {
  runtime: ModelGroupRuntimeView
}

export interface ModelGroupsState {
  groups: ModelGroupView[]
  activeHealthChecks: number
  minHealthIntervalMs: number
  /** All models from enabled providers (including hidden-from-public models) selectable as group members. */
  realModels?: RealModelOption[]
}

export interface UsageBucket {
  requests: number
  successRequests: number
  promptTokens: number
  completionTokens: number
  /** Prompt tokens served from the provider's prompt cache (subset of promptTokens). */
  cachedTokens: number
  /** Prompt tokens written to the provider's prompt cache (subset of promptTokens). */
  cacheWriteTokens: number
  /** Reasoning / thinking tokens (subset of completionTokens). */
  reasoningTokens: number
}

export interface UsageByModel extends UsageBucket {
  model: string
  providerId?: string
  modelId?: string
  cost: number
}

export interface UsageByProvider extends UsageBucket {
  providerId: string
  providerName: string
  cost: number
}

export type UsagePerfStat = 'median' | 'mean' | 'p95'

/** One successful request's timing sample used for performance statistics. */
export interface UsagePerfSample {
  day: string
  ts: string
  providerId?: string
  modelId?: string
  modelKey: string
  stream: boolean
  durationMs: number
  ttftMs?: number
  thinkMs?: number
  completionTokens: number
}

export interface UsagePerfMetric {
  /** null when there are no valid samples. */
  value: number | null
  samples: number
}

export interface UsagePerfSummary {
  /** First-token latency in ms (streaming requests only). */
  ttftMs: UsagePerfMetric
  /** Output tokens per second. */
  speed: UsagePerfMetric
  /** Full response duration in ms. */
  durationMs: UsagePerfMetric
  /** Thinking phase duration in ms (streaming reasoning responses only). */
  thinkMs: UsagePerfMetric
}

export interface UsagePerfByModel extends UsagePerfSummary {
  model: string
  modelKey: string
  providerId?: string
  modelId?: string
}

export interface UsagePerformance {
  stat: UsagePerfStat
  overall: UsagePerfSummary
  byModel: UsagePerfByModel[]
}

export interface UsageRange {
  /** Number of days in the selected window (7 / 30 / 90). */
  days: number
  /** 0 = current window, 1 = previous window, ... */
  offset: number
  /** Inclusive local day keys (YYYY-MM-DD). */
  from: string
  to: string
}

export interface UsageFacets {
  providers: Array<{ providerId: string; providerName: string }>
  models: Array<{ modelKey: string; providerId?: string; modelId?: string; providerName?: string }>
}

export interface UsageDayBucket extends UsageBucket {
  day: string
  cost: number
}

export interface UsageDashboard {
  totals: UsageBucket
  cost: number
  currency: string
  byModel: UsageByModel[]
  byDay: UsageDayBucket[]
  byProvider: UsageByProvider[]
  performance: UsagePerformance
  /** Present when a day window was requested; absent for the all-time ("累计") view. */
  range?: UsageRange
  /** Unfiltered provider / model options for the filter dropdowns. */
  facets: UsageFacets
}

export interface ApiKeyLimits {
  /** Max metered /v1 requests per local day (0/undefined = unlimited). */
  dailyRequests?: number
  /** Max monthly tokens (0/undefined = unlimited). */
  monthlyTokens?: number
}

export interface ApiKeyQuotaUsage {
  day: string
  month: string
  dayRequests: number
  monthTokens: number
}

export interface AuditLogEntry {
  id: string
  ts: string
  method: string
  path: string
  status: number
  ok: boolean
  /** `admin-token`, `admin-token-invalid`, `open` (auth disabled) or `public`. */
  actor: string
  summary?: string
}

export interface SkillRecord {
  id: string
  name: string
  slug: string
  description?: string
  tags: string[]
  /** Full SKILL.md-style instruction text. */
  content: string
  createdAt: string
  updatedAt: string
}

export interface SkillsState {
  enabled: boolean
  skills: SkillRecord[]
}

export interface OverviewCounts {
  providers: number
  enabledModels: number
  gatewayEnabled: boolean
  mcpGatewayEnabled: boolean
  mcpServers: number
  mcpConnected: number
  knowledgeBases: number
  knowledgeDocuments: number
  knowledgeChunks: number
  memoryRecords: number
  tasks: number
  tasksEnabled: number
  promptTemplates: number
  skills: number
  aliases: number
  modelGroups: number
  exposedModels: number
  channels: number
  channelsEnabled: number
  miniApps: number
  miniAppsEnabled: number
}

export interface OverviewState {
  counts: OverviewCounts
  usage: UsageDashboard
  audit: AuditLogEntry[]
}

export type ChannelType = 'telegram' | 'webhook'

export interface ChannelRecord {
  id: string
  name: string
  type: ChannelType
  enabled: boolean
  /** Gateway model reference (alias-aware). */
  model: string
  systemPrompt?: string
  /** Telegram bot token + optional API base override (default https://api.telegram.org). */
  telegram?: { botToken: string; apiBaseUrl: string }
  /** Inbound generic webhook token: POST /channels/<webhookToken>/message */
  webhookToken: string
  createdAt: string
  updatedAt: string
  messageCount: number
  lastMessageAt?: string | null
  lastError?: string
  lastReply?: string
  /** Runtime polling status (not persisted). */
  status?: 'idle' | 'polling' | 'error'
}

export interface ChannelsState {
  channels: ChannelRecord[]
}

export interface MiniAppRecord {
  id: string
  name: string
  slug: string
  description?: string
  /** Complete HTML document served at GET /apps/<slug> with a CSP sandbox (opaque origin). */
  html: string
  enabled: boolean
  createdAt: string
  updatedAt: string
}

export interface MiniAppsState {
  enabled: boolean
  apps: MiniAppRecord[]
}

export type CherryCloudPhase = 'signed-out' | 'pending' | 'signed-in'
export type CherryCloudEdition = 'cn' | 'global'

export interface CherryCloudDevice {
  publicKey: string
  /** PKCS#8 DER, base64 (same format as Cherry Studio's cherry-account.json). */
  privateKey: string
}

export interface CherryCloudSession {
  apiOrigin: string
  accessToken: string
  accessExpiresAt: number
  refreshToken: string
  sessionId: string
  sessionExpiresAt: number
  deviceId: string
  accountId: string
  displayName: string | null
}

export interface CherryCloudCredentials {
  version: 1
  device: CherryCloudDevice
  /** Stable machine identity used to derive the Cherry Cloud machine code. */
  machineId: string
  machineCode: string
  session: CherryCloudSession | null
}

export interface CherryCloudPlan {
  name: string
  isFree: boolean
  status: 'active' | 'inactive' | 'expired'
}

export type CherryCloudQuotaWindowType = 'rolling' | 'calendar_day' | 'subscription_month'

export interface CherryCloudQuotaWindow {
  windowType: CherryCloudQuotaWindowType
  durationSeconds: number
  limitUnits: number
  usedUnits: number
  remainingUnits: number
  nextRecoveryAt?: string
  periodStart?: string
  periodEnd?: string
}

export interface CherryCloudQuotaPool {
  allocationId: string
  displayName: string
  measurementKind: 'money' | 'requests'
  currency?: string
  modelIds: string[]
  windows: CherryCloudQuotaWindow[]
}

export interface CherryCloudRuntimeState {
  credentials: CherryCloudCredentials | null
  enabled: boolean
  models: ModelConfig[]
  lastSyncAt: string | null
  lastError: string | null
  plan: CherryCloudPlan | null
  /** Last quota snapshot parsed from GET /api/v1/account (runtime state, not part of backups). */
  quotaPools: CherryCloudQuotaPool[]
  quotaUpdatedAt: string | null
}

export interface CherryCloudStatus {
  phase: CherryCloudPhase
  connected: boolean
  enabled: boolean
  edition: CherryCloudEdition
  apiOrigin: string
  account?: {
    displayName: string | null
    accountId: string
    deviceId: string
    sessionExpiresAt: number
  }
  plan?: CherryCloudPlan | null
  login?: {
    authorizationUrl: string
    expiresAt: string
    region: CherryCloudEdition
  }
  models: ModelConfig[]
  lastSyncAt: string | null
  lastError: string | null
  /** Cherry Plus subscription quota pools from the last account sync (empty when unavailable). */
  quotaPools: CherryCloudQuotaPool[]
  quotaUpdatedAt: string | null
}

export interface BackupState {
  webdav: {
    configured: boolean
    url: string
    username: string
    filename: string
    hasPassword: boolean
  }
  lastBackupAt?: string | null
  lastRestoreAt?: string | null
  lastBackupResult?: { ok: boolean; message: string; status?: number; at: string } | null
}

export type TaskTrigger = 'schedule' | 'manual' | 'webhook'

export interface TaskDeliveryResult {
  ok: boolean
  status?: number
  error?: string
}

export interface TaskRun {
  id: string
  taskId: string
  taskName: string
  trigger: TaskTrigger
  startedAt: string
  durationMs: number
  status: 'success' | 'error'
  model?: string
  output?: string
  error?: string
  promptTokens?: number
  completionTokens?: number
  cachedTokens?: number
  delivery?: TaskDeliveryResult
}

export type TaskWebhookFormat = 'json' | 'dingtalk' | 'wecom' | 'feishu'

export interface ScheduledTask {
  id: string
  name: string
  /** 5-field (minute hour day month weekday) or 6-field (second minute hour day month weekday) cron expression. */
  schedule: string
  enabled: boolean
  /** Gateway model reference (model id or providerId:modelId). */
  model: string
  systemPrompt?: string
  userPrompt: string
  maxTokens: number
  /** Optional outbound webhook that receives the run result. */
  webhookUrl?: string
  /** Payload format for the outbound webhook: generic JSON event, or IM group-robot text message formats. */
  webhookFormat?: TaskWebhookFormat
  /** When true, the task can be triggered by POST /hooks/:hookToken. */
  webhookEnabled: boolean
  hookToken: string
  createdAt: string
  updatedAt: string
  lastRunAt?: string | null
  lastStatus?: 'success' | 'error' | null
  lastError?: string
  lastOutput?: string
  lastDurationMs?: number
  runCount: number
  nextRunAt?: string | null
}

export interface TasksState {
  tasks: ScheduledTask[]
  logs: TaskRun[]
  tickMs: number
  now: string
}

export interface PromptTemplate {
  id: string
  name: string
  description?: string
  content: string
  tags: string[]
  /** Placeholder names found in content, e.g. {{audience}} → "audience". */
  variables: string[]
  createdAt: string
  updatedAt: string
}

export interface PromptLibraryState {
  enabled: boolean
  prompts: PromptTemplate[]
}

export type WebSearchProvider = 'tavily' | 'tavily-proxy' | 'exa' | 'bocha' | 'brave' | 'searxng'

export interface WebToolsConfig {
  enabled: boolean
  search: {
    provider: WebSearchProvider
    apiKey: string
    /** Optional endpoint base override (required for searxng, optional for proxies/compatible services). Empty = official default. */
    baseUrl: string
  }
}

export interface WebToolTestResult {
  ok: boolean
  message: string
  latencyMs: number
  resultCount?: number
  sample?: Array<{ title: string; url: string; snippet: string }>
}

export interface FetchModelsResult {
  models: Array<{
    id: string
    name?: string
    ownedBy?: string
    created?: number
    capabilities?: string[]
    contextWindow?: number
    maxOutputTokens?: number
    inputModalities?: string[]
    outputModalities?: string[]
    reasoning?: ModelReasoning
  }>
  total: number
  triedEndpoint?: string
}

export interface TestResult {
  ok: boolean
  message: string
  latencyMs: number
  modelId?: string
  modelCount?: number
  endpoint?: string
  /** Inferred model kind used to pick the connectivity probe. */
  kind?: ModelKind
}

export interface ApiErrorBody {
  error: string
  message: string
}

export interface AppInfo {
  version: string
  catalogVersion?: string
  providerCount: number
  dataDir: string
}
