/**
 * Model groups and automatic failover for the API gateway.
 *
 * A group exposes one model name backed by multiple real provider models. Requests are routed
 * according to priority / weighted random / round-robin, with per-attempt timeouts, configurable
 * retries / failover triggers, per-member circuit breakers, optional active health checks and
 * persisted monitoring counters/events.
 */
import type {
  GatewayModel,
  ModelConfig,
  ModelGroup,
  ModelGroupAttempt,
  ModelGroupCircuitBreaker,
  ModelGroupCircuitState,
  ModelGroupEvent,
  ModelGroupFailureReason,
  ModelGroupFailoverReason,
  ModelGroupGroupStats,
  ModelGroupHealthCheck,
  ModelGroupHealthState,
  ModelGroupLogInfo,
  ModelGroupMember,
  ModelGroupMemberRuntimeView,
  ModelGroupMemberStats,
  ModelGroupMonitorState,
  ModelGroupRetryReason,
  ModelGroupRoundRobin,
  ModelGroupRuntimeView,
  ModelGroupsState,
  ModelGroupStrategy,
  ModelGroupView,
  ProviderConfig
} from '../../shared/types'
import { PUBLIC_MODEL_NAME_PATTERN, PUBLIC_MODEL_NAME_RULE } from '../../shared/types'
import { newId } from '../security'
import { modelMetaPayload, withDefaultMaxTokens, type ModelMetaSource } from '../modelMeta'
import { getState, persist } from '../store'
import { createChatCompletion, GatewayError, type AdapterResult } from './llm'
import { findAliasForRequest, resolveGatewayModel } from './gateway'
import { listRealModelOptions, resolveRealModel } from './realModels'
import { getProviderQuotaBlock } from './providerQuota'
import type { RoutedChatResult } from './routing'

export const MODEL_GROUP_PROVIDER_ID = 'model-group'
const MAX_GROUPS = 50
const MAX_MEMBERS_PER_GROUP = 20
const MAX_EVENTS_PER_GROUP = 50
const RETRY_REASONS: ModelGroupRetryReason[] = ['timeout', 'rate_limit', 'server_error', 'network']
const FAILOVER_REASONS: ModelGroupFailoverReason[] = ['timeout', 'rate_limit', 'server_error', 'network', 'auth', 'not_found']
const STRATEGIES: ModelGroupStrategy[] = ['priority', 'weighted', 'round_robin']

interface MemberRuntime {
  circuit: ModelGroupCircuitState
  circuitOpenedAt: number | null
  circuitOpenUntil: number | null
  consecutiveFailures: number
  failureTimestamps: number[]
  halfOpenInFlight: number
  health: ModelGroupHealthState
  consecutiveHealthFailures: number
  lastHealthCheckAt: string | null
  lastError: string | null
  lastFailureReason: ModelGroupFailureReason | null
  lastSuccessAt: string | null
  lastFailureAt: string | null
  lastLatencyMs: number | null
}

interface ResolvedMember {
  member: ModelGroupMember
  provider: ProviderConfig
  model: ModelConfig
  ref: string
  index: number
}

interface Candidate extends ResolvedMember {
  available: boolean
  skipReason?: 'member_unavailable' | 'health_unhealthy' | 'circuit_open' | 'half_open_limit' | 'provider_quota_exhausted'
}

interface RoundRobinState {
  counter: number
  currentWeights: Record<string, number>
}

const memberRuntime = new Map<string, MemberRuntime>()
const roundRobinState = new Map<string, RoundRobinState>()
const healthTimers = new Map<string, NodeJS.Timeout>()
const healthNextRun = new Map<string, number>()
const healthRunning = new Set<string>()
const quotaSkipNotified = new Set<string>()

function runtimeKey(groupId: string, memberId: string): string {
  return `${groupId}:${memberId}`
}

function emptyGroupStats(): ModelGroupGroupStats {
  return { requests: 0, successes: 0, failures: 0, failoverRequests: 0, failoverSuccesses: 0, totalAttempts: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 }
}

function emptyMemberStats(): ModelGroupMemberStats {
  return { attempts: 0, successes: 0, failures: 0, timeouts: 0, rateLimits: 0, totalLatencyMs: 0 }
}

function emptyMemberRuntime(): MemberRuntime {
  return {
    circuit: 'closed',
    circuitOpenedAt: null,
    circuitOpenUntil: null,
    consecutiveFailures: 0,
    failureTimestamps: [],
    halfOpenInFlight: 0,
    health: 'unknown',
    consecutiveHealthFailures: 0,
    lastHealthCheckAt: null,
    lastError: null,
    lastFailureReason: null,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastLatencyMs: null
  }
}

function getMemberRuntime(groupId: string, memberId: string): MemberRuntime {
  const key = runtimeKey(groupId, memberId)
  let runtime = memberRuntime.get(key)
  if (!runtime) {
    runtime = emptyMemberRuntime()
    memberRuntime.set(key, runtime)
  }
  return runtime
}

function groupStats(groupId: string): ModelGroupGroupStats {
  const monitor = getState().modelGroupMonitor
  const existing = monitor.groups[groupId]
  if (!existing) return (monitor.groups[groupId] = emptyGroupStats())
  if (typeof existing.cachedTokens !== 'number') existing.cachedTokens = 0
  return existing
}

function memberStats(groupId: string, memberId: string): ModelGroupMemberStats {
  const monitor = getState().modelGroupMonitor
  const key = runtimeKey(groupId, memberId)
  return monitor.members[key] || (monitor.members[key] = emptyMemberStats())
}

function addGroupEvent(groupId: string, type: string, message: string, member?: { id: string; model: string }): void {
  const events = getState().modelGroupMonitor.events
  const list = events[groupId] || (events[groupId] = [])
  list.unshift({
    id: newId('mge'),
    ts: new Date().toISOString(),
    type,
    ...(member ? { memberId: member.id, model: member.model } : {}),
    message: message.slice(0, 400)
  })
  if (list.length > MAX_EVENTS_PER_GROUP) list.length = MAX_EVENTS_PER_GROUP
}

export function getModelGroupMinHealthIntervalMs(): number {
  const configured = Number(process.env.MODEL_GROUP_MIN_HEALTH_INTERVAL_MS)
  if (Number.isFinite(configured) && configured >= 100) return Math.floor(configured)
  return 5000
}

// ---------------------------------------------------------------------------
// Config validation / normalization
// ---------------------------------------------------------------------------

function cleanName(value: unknown): string {
  const name = String(value ?? '').trim()
  if (!name) throw new GatewayError('请填写模型路由组名称', 400, 'invalid_input')
  if (!PUBLIC_MODEL_NAME_PATTERN.test(name)) {
    throw new GatewayError(`模型路由组名称${PUBLIC_MODEL_NAME_RULE}`, 400, 'invalid_input')
  }
  return name
}

function assertGroupNameAvailable(name: string, selfId?: string): void {
  const state = getState()
  if (state.modelGroups.some((group) => group.id !== selfId && group.name === name)) {
    throw new GatewayError(`模型路由组「${name}」已存在`, 409, 'already_exists')
  }
  // Group names may equal an exposed single model's public name: the enabled group wins for the
  // plain name and shadows the single model (see findModelGroupForRequest).
  if (state.governance.aliases.some((alias) => alias.alias === name)) {
    throw new GatewayError(`名称「${name}」已被模型别名使用，请换一个模型路由组名称`, 409, 'already_exists')
  }
}

function validateInt(value: unknown, field: string, min: number, max: number, fallback?: number): number {
  if (value === undefined || value === null || value === '') {
    if (fallback !== undefined) return fallback
    throw new GatewayError(`${field} 不能为空`, 400, 'invalid_input')
  }
  const num = Number(value)
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < min || num > max) {
    throw new GatewayError(`${field} 需为 ${min}-${max} 之间的整数`, 400, 'invalid_input')
  }
  return num
}

function cleanReasonList<T extends string>(value: unknown, allowed: readonly T[], fallback: T[], field: string): T[] {
  if (value === undefined) return [...fallback]
  if (!Array.isArray(value)) throw new GatewayError(`${field} 必须是字符串数组`, 400, 'invalid_input')
  const result: T[] = []
  for (const item of value) {
    const reason = String(item)
    if (!(allowed as readonly string[]).includes(reason)) throw new GatewayError(`${field} 包含不支持的取值：${reason}`, 400, 'invalid_input')
    if (!result.includes(reason as T)) result.push(reason as T)
  }
  return result
}

function normalizeCircuitBreaker(input: unknown, existing?: ModelGroupCircuitBreaker): ModelGroupCircuitBreaker {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {}
  const base = existing || { enabled: true, failureThreshold: 3, failureWindowMs: 60000, cooldownMs: 30000, halfOpenMaxAttempts: 1 }
  return {
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : base.enabled,
    failureThreshold: validateInt(raw.failureThreshold, 'circuitBreaker.failureThreshold', 1, 20, base.failureThreshold),
    failureWindowMs: validateInt(raw.failureWindowMs, 'circuitBreaker.failureWindowMs', 1000, 600000, base.failureWindowMs),
    cooldownMs: validateInt(raw.cooldownMs, 'circuitBreaker.cooldownMs', 500, 600000, base.cooldownMs),
    halfOpenMaxAttempts: validateInt(raw.halfOpenMaxAttempts, 'circuitBreaker.halfOpenMaxAttempts', 1, 10, base.halfOpenMaxAttempts)
  }
}

function normalizeHealthCheck(input: unknown, existing?: ModelGroupHealthCheck): ModelGroupHealthCheck {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {}
  const base = existing || { enabled: false, intervalMs: 60000, timeoutMs: 10000, failureThreshold: 2, prompt: 'ping' }
  const minInterval = getModelGroupMinHealthIntervalMs()
  const promptRaw = raw.prompt !== undefined ? String(raw.prompt ?? '').trim() : base.prompt
  return {
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : base.enabled,
    intervalMs: validateInt(raw.intervalMs, 'healthCheck.intervalMs', Math.min(minInterval, base.intervalMs), 3600000, base.intervalMs),
    timeoutMs: validateInt(raw.timeoutMs, 'healthCheck.timeoutMs', 500, 60000, base.timeoutMs),
    failureThreshold: validateInt(raw.failureThreshold, 'healthCheck.failureThreshold', 1, 10, base.failureThreshold),
    prompt: (promptRaw || 'ping').slice(0, 200)
  }
}

function normalizeRoundRobin(input: unknown, existing?: ModelGroupRoundRobin): ModelGroupRoundRobin {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {}
  const base = existing || { enabled: true, weighted: false }
  return {
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : base.enabled,
    weighted: raw.weighted !== undefined ? Boolean(raw.weighted) : base.weighted
  }
}

function cleanMembers(value: unknown, existingMembers: ModelGroupMember[] = []): ModelGroupMember[] {
  if (!Array.isArray(value)) throw new GatewayError('members 必须是数组', 400, 'invalid_input')
  if (value.length === 0) throw new GatewayError('模型路由组至少需要一个成员', 400, 'invalid_input')
  if (value.length > MAX_MEMBERS_PER_GROUP) throw new GatewayError(`模型路由组成员数量过多（上限 ${MAX_MEMBERS_PER_GROUP} 个）`, 400, 'invalid_input')
  const state = getState()
  const existingById = new Map(existingMembers.map((member) => [member.id, member]))
  const seen = new Set<string>()
  const members: ModelGroupMember[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new GatewayError('成员配置格式无效', 400, 'invalid_input')
    const raw = entry as Record<string, unknown>
    const requested = String(raw.model ?? '').trim()
    if (!requested) throw new GatewayError('成员必须填写模型（providerId:modelId 或模型 ID）', 400, 'invalid_input')
    const plain = requested.startsWith('group:') ? requested.slice(6) : requested
    if (requested.startsWith('group:') || state.modelGroups.some((group) => group.name === requested || group.name === plain)) {
      throw new GatewayError(`成员「${requested}」不能使用模型路由组，请选择真实模型`, 400, 'invalid_input')
    }
    if (state.governance.aliases.some((alias) => alias.alias === requested)) {
      throw new GatewayError(`成员「${requested}」是模型别名，请选择真实模型（providerId:modelId）`, 400, 'invalid_input')
    }
    let resolved: { provider: ProviderConfig; model: ModelConfig }
    try {
      resolved = resolveRealModel(requested)
    } catch (error) {
      throw new GatewayError(`成员模型「${requested}」不可用：${error instanceof Error ? error.message : String(error)}`, 400, 'model_not_found')
    }
    const ref = `${resolved.provider.id}:${resolved.model.id}`
    if (seen.has(ref)) throw new GatewayError(`成员模型「${ref}」重复，请勿重复添加`, 400, 'invalid_input')
    seen.add(ref)
    const reuseId = typeof raw.id === 'string' && existingById.has(raw.id) ? raw.id : newId('mgm')
    members.push({
      id: reuseId,
      model: ref,
      priority: validateInt(raw.priority, '成员 priority', 1, 100, 1),
      weight: validateInt(raw.weight, '成员 weight', 1, 100, 1),
      enabled: raw.enabled !== false
    })
  }
  return members
}

function buildGroupConfig(input: Record<string, unknown>, existing?: ModelGroup): Omit<ModelGroup, 'id' | 'createdAt' | 'updatedAt'> {
  const name = cleanName(input.name !== undefined ? input.name : existing?.name)
  const descriptionRaw = input.description !== undefined ? String(input.description ?? '').trim() : existing?.description || ''
  const strategyRaw = input.strategy !== undefined ? String(input.strategy) : existing?.strategy || 'priority'
  if (!STRATEGIES.includes(strategyRaw as ModelGroupStrategy)) throw new GatewayError(`不支持的策略：${strategyRaw}（可选 priority / weighted / round_robin）`, 400, 'invalid_input')
  const members = input.members !== undefined ? cleanMembers(input.members, existing?.members || []) : cleanMembers(existing?.members || [], existing?.members || [])
  return {
    name,
    ...(descriptionRaw ? { description: descriptionRaw.slice(0, 500) } : {}),
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : existing?.enabled !== false,
    strategy: strategyRaw as ModelGroupStrategy,
    timeoutMs: validateInt(input.timeoutMs, 'timeoutMs', 1000, 180000, existing?.timeoutMs ?? 30000),
    retries: validateInt(input.retries, 'retries', 0, 5, existing?.retries ?? 0),
    retryBackoffMs: validateInt(input.retryBackoffMs, 'retryBackoffMs', 0, 5000, existing?.retryBackoffMs ?? 200),
    retryOn: cleanReasonList(input.retryOn, RETRY_REASONS, existing?.retryOn || RETRY_REASONS, 'retryOn'),
    failoverOn: cleanReasonList(input.failoverOn, FAILOVER_REASONS, existing?.failoverOn || FAILOVER_REASONS, 'failoverOn'),
    roundRobin: normalizeRoundRobin(input.roundRobin, existing?.roundRobin),
    circuitBreaker: normalizeCircuitBreaker(input.circuitBreaker, existing?.circuitBreaker),
    healthCheck: normalizeHealthCheck(input.healthCheck, existing?.healthCheck),
    members
  }
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

export function buildModelGroupsState(): ModelGroupsState {
  const state = getState()
  return {
    groups: state.modelGroups.map((group) => ({ ...group, runtime: buildRuntimeView(group) })),
    activeHealthChecks: healthTimers.size,
    minHealthIntervalMs: getModelGroupMinHealthIntervalMs(),
    realModels: listRealModelOptions()
  }
}

export function createModelGroup(input: Record<string, unknown>): ModelGroupsState {
  const state = getState()
  if (state.modelGroups.length >= MAX_GROUPS) throw new GatewayError(`模型路由组数量已达上限（${MAX_GROUPS} 个）`, 400, 'group_limit_reached')
  const config = buildGroupConfig(input)
  assertGroupNameAvailable(config.name)
  const now = new Date().toISOString()
  const group: ModelGroup = { id: newId('mg'), ...config, createdAt: now, updatedAt: now }
  state.modelGroups.push(group)
  state.modelGroupMonitor.groups[group.id] = emptyGroupStats()
  addGroupEvent(group.id, 'created', `创建模型路由组「${group.name}」（${group.members.length} 个成员）`)
  persist()
  rescheduleHealthCheck(group)
  return buildModelGroupsState()
}

export function updateModelGroup(id: string, input: Record<string, unknown>): ModelGroupsState {
  const group = getState().modelGroups.find((item) => item.id === id)
  if (!group) throw new GatewayError('模型路由组不存在', 404, 'not_found')
  const config = buildGroupConfig(input, group)
  if (config.name !== group.name) assertGroupNameAvailable(config.name, id)
  Object.assign(group, config, { updatedAt: new Date().toISOString() })
  resetRuntimeForGroup(group.id)
  addGroupEvent(group.id, 'updated', `更新模型路由组「${group.name}」配置`)
  persist()
  rescheduleHealthCheck(group)
  return buildModelGroupsState()
}

export function deleteModelGroup(id: string): ModelGroupsState {
  const state = getState()
  const group = state.modelGroups.find((item) => item.id === id)
  if (!group) throw new GatewayError('模型路由组不存在', 404, 'not_found')
  clearHealthTimer(id)
  state.modelGroups = state.modelGroups.filter((item) => item.id !== id)
  for (const member of group.members) {
    memberRuntime.delete(runtimeKey(id, member.id))
    delete state.modelGroupMonitor.members[runtimeKey(id, member.id)]
  }
  delete state.modelGroupMonitor.groups[id]
  delete state.modelGroupMonitor.events[id]
  roundRobinState.delete(id)
  persist()
  return buildModelGroupsState()
}

// ---------------------------------------------------------------------------
// Runtime helpers
// ---------------------------------------------------------------------------

function resetRuntimeForGroup(groupId: string): void {
  const group = getState().modelGroups.find((item) => item.id === groupId)
  roundRobinState.delete(groupId)
  healthRunning.delete(groupId)
  if (!group) return
  for (const member of group.members) {
    memberRuntime.delete(runtimeKey(groupId, member.id))
  }
}

function clearHealthTimer(groupId: string): void {
  const timer = healthTimers.get(groupId)
  if (timer) {
    clearInterval(timer)
    healthTimers.delete(groupId)
  }
  healthNextRun.delete(groupId)
}

function rescheduleHealthCheck(group: ModelGroup): void {
  clearHealthTimer(group.id)
  if (!group.enabled || !group.healthCheck.enabled) return
  const interval = group.healthCheck.intervalMs
  healthNextRun.set(group.id, Date.now() + interval * 2)
  const timer = setInterval(() => {
    healthNextRun.set(group.id, Date.now() + interval)
    void runGroupHealthCheck(group.id).catch((error) => {
      console.error(`[model-groups] health check failed for ${group.name}:`, error)
    })
  }, interval)
  timer.unref?.()
  healthTimers.set(group.id, timer)
}

export function startModelGroupHealthChecks(): void {
  for (const group of getState().modelGroups) rescheduleHealthCheck(group)
}

export function shutdownModelGroupHealthChecks(): void {
  for (const id of [...healthTimers.keys()]) clearHealthTimer(id)
}

function refreshCircuitState(group: ModelGroup, member: ModelGroupMember, runtime: MemberRuntime, now = Date.now()): void {
  const cb = group.circuitBreaker
  if (!cb.enabled) {
    runtime.circuit = 'closed'
    runtime.circuitOpenUntil = null
    return
  }
  if (runtime.circuit === 'open' && runtime.circuitOpenUntil !== null && now >= runtime.circuitOpenUntil) {
    runtime.circuit = 'half_open'
    runtime.halfOpenInFlight = 0
    addGroupEvent(group.id, 'half_open', `成员 ${member.model} 熔断冷却结束，进入半开探测`, member)
  }
}

function resolveMemberModel(member: ModelGroupMember): { provider: ProviderConfig; model: ModelConfig; ref: string } | null {
  try {
    const resolved = resolveRealModel(member.model)
    return { provider: resolved.provider, model: resolved.model, ref: `${resolved.provider.id}:${resolved.model.id}` }
  } catch {
    return null
  }
}

function availabilityOf(group: ModelGroup, candidate: ResolvedMember, runtime: MemberRuntime, now = Date.now()): { available: boolean; skipReason?: Candidate['skipReason'] } {
  refreshCircuitState(group, candidate.member, runtime, now)
  if (!resolveMemberModel(candidate.member)) return { available: false, skipReason: 'member_unavailable' }
  if (getProviderQuotaBlock(candidate.provider.id, now)) return { available: false, skipReason: 'provider_quota_exhausted' }
  if (runtime.health === 'unhealthy') return { available: false, skipReason: 'health_unhealthy' }
  const cb = group.circuitBreaker
  if (cb.enabled) {
    if (runtime.circuit === 'open') return { available: false, skipReason: 'circuit_open' }
    if (runtime.circuit === 'half_open' && runtime.halfOpenInFlight >= cb.halfOpenMaxAttempts) return { available: false, skipReason: 'half_open_limit' }
  }
  return { available: true }
}

function weightedShuffle<T>(items: T[], weightOf: (item: T) => number): T[] {
  const pool = [...items]
  const result: T[] = []
  while (pool.length > 0) {
    const total = pool.reduce((sum, item) => sum + weightOf(item), 0)
    let target = Math.random() * total
    let chosen = 0
    for (let i = 0; i < pool.length; i++) {
      target -= weightOf(pool[i])
      if (target < 0) {
        chosen = i
        break
      }
      chosen = i
    }
    result.push(pool.splice(chosen, 1)[0])
  }
  return result
}

function prioritySort<T extends { member: ModelGroupMember; index: number }>(items: T[]): T[] {
  return [...items].sort((a, b) => a.member.priority - b.member.priority || b.member.weight - a.member.weight || a.index - b.index)
}

function buildCandidates(group: ModelGroup): Candidate[] {
  const now = Date.now()
  const enabled = group.members.filter((member) => member.enabled)
  const evaluated: Candidate[] = enabled.map((member, index) => {
    const resolved = resolveMemberModel(member)
    if (!resolved) {
      return { member, provider: null as any, model: null as any, ref: member.model, index, available: false, skipReason: 'member_unavailable' }
    }
    const runtime = getMemberRuntime(group.id, member.id)
    const availability = availabilityOf(group, { member, ...resolved, index }, runtime, now)
    return { member, ...resolved, index, available: availability.available, ...(availability.skipReason ? { skipReason: availability.skipReason } : {}) }
  })
  const effectiveStrategy = group.strategy === 'round_robin' && !group.roundRobin.enabled ? 'priority' : group.strategy
  if (effectiveStrategy === 'priority') {
    // Priority mode preserves the full priority order so skipped (circuit-open / unhealthy) members
    // are still recorded before lower-priority members are attempted.
    return prioritySort(evaluated)
  }
  const available = evaluated.filter((item) => item.available)
  const unavailable = evaluated.filter((item) => !item.available)
  let orderedAvailable: Candidate[]
  if (effectiveStrategy === 'weighted') {
    orderedAvailable = weightedShuffle(available, (item) => item.member.weight)
  } else if (effectiveStrategy === 'round_robin') {
    const ring = [...available].sort((a, b) => a.index - b.index)
    if (group.roundRobin.weighted && ring.length > 0) {
      const state = roundRobinState.get(group.id) || { counter: 0, currentWeights: {} }
      let bestIndex = 0
      let bestWeight = -Infinity
      const total = ring.reduce((sum, item) => sum + item.member.weight, 0)
      for (let i = 0; i < ring.length; i++) {
        const item = ring[i]
        const next = (state.currentWeights[item.member.id] || 0) + item.member.weight
        state.currentWeights[item.member.id] = next
        if (next > bestWeight) {
          bestWeight = next
          bestIndex = i
        }
      }
      const chosen = ring[bestIndex]
      state.currentWeights[chosen.member.id] -= total
      roundRobinState.set(group.id, state)
      orderedAvailable = [chosen, ...prioritySort(ring.filter((_, index) => index !== bestIndex))]
    } else {
      const state = roundRobinState.get(group.id) || { counter: 0, currentWeights: {} }
      const start = ring.length > 0 ? state.counter % ring.length : 0
      state.counter = ring.length > 0 ? (state.counter + 1) % ring.length : 0
      roundRobinState.set(group.id, state)
      orderedAvailable = ring.length > 0 ? [...ring.slice(start), ...ring.slice(0, start)] : []
    }
  } else {
    orderedAvailable = prioritySort(available)
  }
  return [...orderedAvailable, ...prioritySort(unavailable)]
}

function classifyFailure(result: AdapterResult, timedOut: boolean): ModelGroupFailureReason {
  if (timedOut) return 'timeout'
  const status = result.status
  if (result.failureKind === 'timeout' || status === 408) return 'timeout'
  if (status === 429) return 'rate_limit'
  if (result.failureKind === 'network' || result.code === 'network_error') return 'network'
  if (status === 401 || status === 403) return 'auth'
  if (status === 404) return 'not_found'
  if (status === 400 || status === 413 || status === 422) return 'invalid_request'
  if (status >= 500) return 'server_error'
  return 'unknown'
}

function recordMemberSuccess(group: ModelGroup, member: ModelGroupMember, runtime: MemberRuntime, stats: ModelGroupMemberStats, latencyMs: number): void {
  stats.successes += 1
  const nowIso = new Date().toISOString()
  runtime.circuit = 'closed'
  runtime.circuitOpenedAt = null
  runtime.circuitOpenUntil = null
  runtime.halfOpenInFlight = 0
  runtime.consecutiveFailures = 0
  runtime.failureTimestamps = []
  runtime.health = 'healthy'
  runtime.consecutiveHealthFailures = 0
  runtime.lastLatencyMs = latencyMs
  runtime.lastSuccessAt = nowIso
  runtime.lastError = null
  runtime.lastFailureReason = null
  void group
  void member
}

function recordCircuitFailure(group: ModelGroup, member: ModelGroupMember, runtime: MemberRuntime, reason: ModelGroupFailureReason): void {
  const now = Date.now()
  const cb = group.circuitBreaker
  const windowStart = now - cb.failureWindowMs
  runtime.failureTimestamps = runtime.failureTimestamps.filter((ts) => ts >= windowStart)
  runtime.failureTimestamps.push(now)
  runtime.consecutiveFailures += 1
  runtime.lastFailureAt = new Date(now).toISOString()
  runtime.lastFailureReason = reason
  if (!cb.enabled) return
  const shouldOpen = runtime.circuit === 'half_open' || runtime.failureTimestamps.length >= cb.failureThreshold
  if (shouldOpen && runtime.circuit !== 'open') {
    runtime.circuit = 'open'
    runtime.circuitOpenedAt = now
    runtime.circuitOpenUntil = now + cb.cooldownMs
    runtime.halfOpenInFlight = 0
    addGroupEvent(group.id, 'circuit_open', `成员 ${member.model} 连续失败 ${runtime.failureTimestamps.length} 次，熔断 ${Math.round(cb.cooldownMs / 1000)} 秒`)
  }
}

function buildMemberRuntimeView(group: ModelGroup, member: ModelGroupMember): ModelGroupMemberRuntimeView {
  const runtime = getMemberRuntime(group.id, member.id)
  const stats = getState().modelGroupMonitor.members[runtimeKey(group.id, member.id)] || emptyMemberStats()
  const resolved = resolveMemberModel(member)
  refreshCircuitState(group, member, runtime, Date.now())
  const availability = member.enabled && resolved ? availabilityOf(group, { member, ...resolved, index: 0 }, runtime, Date.now()) : { available: false }
  const quotaBlock = resolved ? getProviderQuotaBlock(resolved.provider.id) : null
  return {
    memberId: member.id,
    model: member.model,
    ...(resolved ? { providerName: resolved.provider.name } : {}),
    enabled: member.enabled,
    available: availability.available,
    health: runtime.health,
    circuit: runtime.circuit,
    circuitOpenUntil: runtime.circuitOpenUntil,
    ...(quotaBlock ? { quotaExhausted: true, quotaTier: quotaBlock.tier, quotaResetAt: quotaBlock.nextResetAt, quotaMessage: quotaBlock.message } : {}),
    consecutiveFailures: runtime.consecutiveFailures,
    lastError: runtime.lastError,
    lastFailureReason: runtime.lastFailureReason,
    lastSuccessAt: runtime.lastSuccessAt,
    lastFailureAt: runtime.lastFailureAt,
    lastHealthCheckAt: runtime.lastHealthCheckAt,
    lastLatencyMs: runtime.lastLatencyMs,
    stats: { ...stats }
  }
}

function buildRuntimeView(group: ModelGroup): ModelGroupRuntimeView {
  const nextRun = healthNextRun.get(group.id)
  return {
    groupId: group.id,
    stats: { ...(getState().modelGroupMonitor.groups[group.id] || emptyGroupStats()) },
    members: group.members.map((member) => buildMemberRuntimeView(group, member)),
    events: [...(getState().modelGroupMonitor.events[group.id] || [])],
    nextHealthCheckAt: nextRun ? new Date(nextRun).toISOString() : null,
    healthCheckRunning: healthRunning.has(group.id)
  }
}

// ---------------------------------------------------------------------------
// Model lookup helpers
// ---------------------------------------------------------------------------

/**
 * Resolve a requested model name to an enabled model group.
 * An enabled model group always wins over an exposed single model with the same name. The legacy
 * `group:<name>` form is still accepted silently for old clients; lists never advertise it.
 */
export function findModelGroupForRequest(requested: unknown): ModelGroup | null {
  const raw = typeof requested === 'string' ? requested.trim() : ''
  if (!raw) return null
  const name = raw.startsWith('group:') ? raw.slice('group:'.length) : raw
  if (!name) return null
  return getState().modelGroups.find((group) => group.enabled && group.name === name) || null
}

export function findAnyModelGroupByName(name: string): ModelGroup | null {
  return getState().modelGroups.find((group) => group.name === name) || null
}

/**
 * Read-only: metadata advertised for a model group in model lists and admin cards. Groups have
 * no metadata of their own — it is taken live from the first currently available member in
 * priority order (same order as priority routing): members that are disabled, whose real model
 * cannot be resolved, whose health check failed or whose circuit is open are skipped. Returns
 * null when no member is currently available (the group then only lists basic fields).
 * Does not mutate circuit / round-robin state.
 */
export function resolveModelGroupAdvertisedMeta(group: ModelGroup): ModelMetaSource | null {
  const now = Date.now()
  const ordered = prioritySort(group.members.map((member, index) => ({ member, index })))
  for (const { member } of ordered) {
    if (!member.enabled) continue
    const resolved = resolveMemberModel(member)
    if (!resolved) continue
    if (getProviderQuotaBlock(resolved.provider.id, now)) continue
    const runtime = memberRuntime.get(runtimeKey(group.id, member.id))
    if (runtime) {
      if (runtime.health === 'unhealthy') continue
      if (group.circuitBreaker.enabled) {
        const circuitOpen = runtime.circuit === 'open' && !(runtime.circuitOpenUntil !== null && now >= runtime.circuitOpenUntil)
        if (circuitOpen) continue
        if (runtime.circuit === 'half_open' && runtime.halfOpenInFlight >= group.circuitBreaker.halfOpenMaxAttempts) continue
      }
    }
    const { model } = resolved
    return {
      ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
      ...(model.maxOutputTokens ? { maxOutputTokens: model.maxOutputTokens } : {}),
      ...(model.inputModalities ? { inputModalities: model.inputModalities } : {}),
      ...(model.outputModalities ? { outputModalities: model.outputModalities } : {}),
      ...(model.reasoning ? { reasoning: model.reasoning } : {}),
      ...(model.capabilities ? { capabilities: model.capabilities } : {})
    }
  }
  return null
}

export function listModelGroupGatewayModels(): GatewayModel[] {
  const models: GatewayModel[] = []
  for (const group of getState().modelGroups) {
    if (!group.enabled) continue
    if (!group.members.some((member) => member.enabled)) continue
    models.push({
      id: group.name,
      qualified: group.name,
      providerId: MODEL_GROUP_PROVIDER_ID,
      providerName: '模型路由组',
      name: group.name,
      shared: false,
      kind: 'group',
      ...modelMetaPayload(resolveModelGroupAdvertisedMeta(group))
    })
  }
  return models
}

/** Resolve a requested model id for chat-family validation/initial assertions (alias & group aware). */
export function resolveRequestedChatModelId(requested: unknown): string {
  const alias = findAliasForRequest(requested)
  const effective = alias ? alias.target : requested
  const group = findModelGroupForRequest(effective)
  if (group) return group.name
  return resolveGatewayModel(requested).model.id
}

/** Validate that a chat target (exposed model, alias or model group) exists and is enabled. */
export function resolveChatTarget(requested: unknown): { kind: 'group'; group: ModelGroup } | { kind: 'model'; provider: ProviderConfig; model: ModelConfig } {
  const alias = findAliasForRequest(requested)
  const effective = alias ? alias.target : requested
  const group = findModelGroupForRequest(effective)
  if (group) return { kind: 'group', group }
  const resolved = resolveGatewayModel(requested)
  return { kind: 'model', provider: resolved.provider, model: resolved.model }
}

// ---------------------------------------------------------------------------
// Group chat execution
// ---------------------------------------------------------------------------

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve()
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true }
    )
  })
}

function skippedAttempt(group: ModelGroup, candidate: Candidate, reason: Candidate['skipReason'], message: string): ModelGroupAttempt {
  return {
    memberId: candidate.member.id,
    model: candidate.ref,
    ...(candidate.provider ? { providerName: candidate.provider.name } : {}),
    status: 'skipped',
    durationMs: 0,
    reason: reason || 'member_unavailable',
    error: message
  }
  void group
}

function buildGroupLogInfo(group: ModelGroup, attempts: ModelGroupAttempt[], selected?: { memberId: string; ref: string }, failoverUsed = false): ModelGroupLogInfo {
  const failedBeforeSuccess = selected ? attempts.filter((item) => item.memberId !== selected.memberId || item.status !== 'success').length : attempts.filter((item) => item.status !== 'skipped').length
  return {
    id: group.id,
    name: group.name,
    strategy: group.strategy,
    ...(selected ? { selectedMemberId: selected.memberId, selectedMember: selected.ref } : {}),
    failoverUsed,
    failoverCount: selected ? Math.max(0, attempts.findIndex((item) => item.memberId === selected.memberId && item.status === 'success')) : Math.max(0, failedBeforeSuccess - 1),
    attempts
  }
}

export async function executeModelGroupChat(
  group: ModelGroup,
  body: Record<string, any>,
  signal?: AbortSignal,
  options: { defaultMaxTokens?: number } = {}
): Promise<RoutedChatResult> {
  const stats = groupStats(group.id)
  stats.requests += 1
  const attemptsLog: ModelGroupAttempt[] = []
  const errors: string[] = []
  let totalAttempts = 0
  let attemptedMembers = 0
  let lastFailure: { result: AdapterResult; provider: ProviderConfig; model: ModelConfig; ref: string; member: ModelGroupMember } | undefined
  let lastFailoverReason: ModelGroupFailureReason | null = null
  const candidates = buildCandidates(group)

  const finalizeFailure = (result: AdapterResult, provider?: ProviderConfig, model?: ModelConfig, ref?: string, failoverUsed = false): RoutedChatResult => {
    stats.failures += 1
    stats.totalAttempts += totalAttempts
    if (!failoverUsed) stats.failoverRequests += 0
    persist()
    return {
      ...(provider && model && ref ? { provider, model, modelRef: ref } : {}),
      result,
      attempts: totalAttempts,
      fallbackUsed: failoverUsed,
      errors,
      modelGroup: buildGroupLogInfo(group, attemptsLog, undefined, failoverUsed)
    }
  }

  for (let position = 0; position < candidates.length; position++) {
    const candidate = candidates[position]
    if (signal?.aborted) {
      return finalizeFailure({ ok: false, status: 499, error: '请求已取消' }, candidate.provider || undefined, candidate.model || undefined, candidate.ref)
    }
    const member = candidate.member
    const runtime = getMemberRuntime(group.id, member.id)
    const now = Date.now()
    refreshCircuitState(group, member, runtime, now)
    const cb = group.circuitBreaker
    let skipReason: Candidate['skipReason'] | null = null
    const quotaBlock = candidate.provider ? getProviderQuotaBlock(candidate.provider.id, now) : null
    if (!resolveMemberModel(member)) skipReason = 'member_unavailable'
    else if (quotaBlock) skipReason = 'provider_quota_exhausted'
    else if (runtime.health === 'unhealthy') skipReason = 'health_unhealthy'
    else if (cb.enabled && runtime.circuit === 'open') skipReason = 'circuit_open'
    else if (cb.enabled && runtime.circuit === 'half_open' && runtime.halfOpenInFlight >= cb.halfOpenMaxAttempts) skipReason = 'half_open_limit'
    if (skipReason || !candidate.provider) {
      const message =
        skipReason === 'provider_quota_exhausted'
          ? quotaBlock?.message || '提供商额度已用完，等待额度重置后恢复'
          : skipReason === 'circuit_open'
            ? `成员处于熔断状态，剩余冷却 ${Math.max(0, Math.ceil(((runtime.circuitOpenUntil || now) - now) / 1000))} 秒`
            : skipReason === 'health_unhealthy'
              ? '成员健康检查不通过'
              : skipReason === 'half_open_limit'
                ? '成员处于半开探测且并发探测已达上限'
                : '成员模型或供应商当前不可用'
      if (skipReason === 'provider_quota_exhausted' && quotaBlock && candidate.provider) {
        const noticeKey = `${group.id}:${member.id}:${quotaBlock.tier}:${quotaBlock.nextResetAt}`
        if (!quotaSkipNotified.has(noticeKey)) {
          quotaSkipNotified.add(noticeKey)
          addGroupEvent(group.id, 'quota_exhausted', `成员 ${candidate.ref} 因${quotaBlock.tierLabel}额度用尽自动熔断，将在额度重置后恢复`, member)
        }
      }
      attemptsLog.push(skippedAttempt(group, candidate, skipReason || 'member_unavailable', message))
      continue
    }

    const resolved = { provider: candidate.provider, model: candidate.model, ref: candidate.ref }
    const mStats = memberStats(group.id, member.id)
    const isHalfOpen = cb.enabled && runtime.circuit === 'half_open'
    if (isHalfOpen) runtime.halfOpenInFlight += 1
    let memberReason: ModelGroupFailureReason | null = null
    let memberResult: AdapterResult | null = null
    let memberCancelled = false

    try {
      for (let retry = 0; retry <= group.retries; retry++) {
        if (signal?.aborted) {
          memberCancelled = true
          break
        }
        const attemptStarted = Date.now()
        const controller = new AbortController()
        let timedOut = false
        const onAbort = () => controller.abort()
        signal?.addEventListener('abort', onAbort, { once: true })
        const timer = setTimeout(() => {
          timedOut = true
          controller.abort()
        }, group.timeoutMs)
        timer.unref?.()
        let result: AdapterResult
        try {
          result = await createChatCompletion(
            resolved.provider,
            resolved.model.id,
            withDefaultMaxTokens({ ...body, model: resolved.model.id }, resolved.model, options.defaultMaxTokens),
            { signal: controller.signal }
          )
        } catch (error) {
          result = { ok: false, status: 502, error: error instanceof Error ? error.message : String(error), code: 'network_error', failureKind: 'network' }
        } finally {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
        }
        const durationMs = Math.max(0, Date.now() - attemptStarted)
        totalAttempts += 1
        mStats.attempts += 1
        mStats.totalLatencyMs += durationMs
        runtime.lastLatencyMs = durationMs

        if (signal?.aborted && !timedOut) {
          attemptsLog.push({
            memberId: member.id,
            model: resolved.ref,
            providerName: resolved.provider.name,
            attempt: retry + 1,
            status: 'error',
            durationMs,
            reason: 'unknown',
            error: '请求已取消'
          })
          memberCancelled = true
          break
        }

        if (result.ok) {
          attemptsLog.push({
            memberId: member.id,
            model: resolved.ref,
            providerName: resolved.provider.name,
            attempt: retry + 1,
            status: 'success',
            httpStatus: result.status || 200,
            durationMs
          })
          recordMemberSuccess(group, member, runtime, mStats, durationMs)
          const failoverUsed = position > 0
          const failoverCount = position
          stats.successes += 1
          stats.totalAttempts += totalAttempts
          if (failoverUsed) {
            stats.failoverRequests += 1
            stats.failoverSuccesses += 1
            addGroupEvent(group.id, 'failover', `请求已从首选成员故障转移到 ${resolved.ref}`, member)
          }
          persist()
          return {
            result,
            provider: resolved.provider,
            model: resolved.model,
            modelRef: resolved.ref,
            attempts: totalAttempts,
            fallbackUsed: failoverUsed,
            errors,
            modelGroup: {
              id: group.id,
              name: group.name,
              strategy: group.strategy,
              selectedMemberId: member.id,
              selectedMember: resolved.ref,
              failoverUsed,
              failoverCount,
              attempts: attemptsLog
            }
          }
        }

        const reason = classifyFailure(result, timedOut)
        memberReason = reason
        memberResult = result
        lastFailoverReason = reason
        const isTimeout = timedOut || reason === 'timeout'
        attemptsLog.push({
          memberId: member.id,
          model: resolved.ref,
          providerName: resolved.provider.name,
          attempt: retry + 1,
          status: isTimeout ? 'timeout' : 'error',
          httpStatus: result.status,
          durationMs,
          ...(isTimeout ? { timedOut: true } : {}),
          reason,
          error: result.error || (isTimeout ? `请求超时（${group.timeoutMs}ms）` : '请求失败')
        })
        errors.push(`${resolved.provider.name}/${resolved.model.id}：${result.error || (isTimeout ? '请求超时' : '请求失败')}`)
        mStats.failures += 1
        if (reason === 'timeout') mStats.timeouts += 1
        if (reason === 'rate_limit') mStats.rateLimits += 1
        runtime.lastError = result.error || (isTimeout ? `请求超时（${group.timeoutMs}ms）` : '请求失败')
        runtime.lastFailureReason = reason
        lastFailure = { result, provider: resolved.provider, model: resolved.model, ref: resolved.ref, member }

        if (reason !== 'invalid_request') recordCircuitFailure(group, member, runtime, reason)
        if (reason === 'timeout') addGroupEvent(group.id, 'timeout', `成员 ${resolved.ref} 请求超时（${group.timeoutMs}ms）`, member)
        else if (reason === 'rate_limit') addGroupEvent(group.id, 'rate_limit', `成员 ${resolved.ref} 返回 429 限流`, member)
        else if (reason !== 'invalid_request') addGroupEvent(group.id, 'failure', `成员 ${resolved.ref} 调用失败：${(result.error || '请求失败').slice(0, 200)}`, member)

        if (reason === 'invalid_request') {
          // Bad request payload: do not retry, do not fail over, and do not count against the member.
          stats.failures += 1
          stats.totalAttempts += totalAttempts
          persist()
          return {
            result,
            provider: resolved.provider,
            model: resolved.model,
            modelRef: resolved.ref,
            attempts: totalAttempts,
            fallbackUsed: false,
            errors,
            modelGroup: {
              id: group.id,
              name: group.name,
              strategy: group.strategy,
              failoverUsed: false,
              failoverCount: 0,
              attempts: attemptsLog
            }
          }
        }

        const circuitOpen = cb.enabled && runtime.circuit === 'open'
        const canRetry = retry < group.retries && !circuitOpen && (group.retryOn as string[]).includes(reason)
        if (canRetry) {
          if (group.retryBackoffMs > 0) await delay(Math.min(5000, group.retryBackoffMs * (retry + 1)), signal)
          if (signal?.aborted) {
            memberCancelled = true
            break
          }
          continue
        }
        break
      }
    } finally {
      if (isHalfOpen) runtime.halfOpenInFlight = Math.max(0, runtime.halfOpenInFlight - 1)
    }

    if (memberCancelled) {
      return finalizeFailure({ ok: false, status: 499, error: '请求已取消' }, resolved.provider, resolved.model, resolved.ref, position > 0)
    }

    attemptedMembers += 1
    if (memberResult && memberReason) {
      lastFailure = { result: memberResult, provider: resolved.provider, model: resolved.model, ref: resolved.ref, member }
    }
    // Non-failover failure reasons stop the whole request (e.g. failoverOn excludes this reason).
    if (memberReason && !(group.failoverOn as string[]).includes(memberReason)) {
      return finalizeFailure(memberResult || { ok: false, status: 502, error: '请求失败' }, resolved.provider, resolved.model, resolved.ref, position > 0)
    }
  }

  // All candidates failed or were skipped.
  if (!lastFailure) {
    const detail = attemptsLog
      .slice(0, 4)
      .map((item) => `${item.model}: ${item.error || item.reason || '不可用'}`)
      .join('；')
    const message = `模型路由组「${group.name}」当前没有可用成员${detail ? `（${detail}）` : ''}`
    stats.failures += 1
    stats.totalAttempts += totalAttempts
    addGroupEvent(group.id, 'unavailable', message)
    persist()
    return {
      attempts: 0,
      fallbackUsed: false,
      errors,
      resolutionError: new GatewayError(message, 503, 'model_group_unavailable'),
      modelGroup: {
        id: group.id,
        name: group.name,
        strategy: group.strategy,
        failoverUsed: false,
        failoverCount: 0,
        attempts: attemptsLog
      }
    }
  }
  const failedCount = Math.max(0, attemptedMembers - 1)
  addGroupEvent(group.id, 'exhausted', `模型路由组「${group.name}」全部成员调用失败（共尝试 ${totalAttempts} 次）`)
  const exhausted = finalizeFailure(lastFailure.result, lastFailure.provider, lastFailure.model, lastFailure.ref, failedCount > 0 && Boolean(lastFailoverReason))
  return exhausted
}

// ---------------------------------------------------------------------------
// Active health checks
// ---------------------------------------------------------------------------

async function probeMember(group: ModelGroup, resolved: ResolvedMember): Promise<{ ok: boolean; error?: string; latencyMs: number }> {
  const started = Date.now()
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, group.healthCheck.timeoutMs)
  timer.unref?.()
  try {
    const result = await createChatCompletion(
      resolved.provider,
      resolved.model.id,
      {
        model: resolved.model.id,
        messages: [{ role: 'user', content: group.healthCheck.prompt || 'ping' }],
        max_tokens: 1,
        stream: false
      },
      { signal: controller.signal }
    )
    if (result.ok) return { ok: true, latencyMs: Math.max(0, Date.now() - started) }
    return { ok: false, error: timedOut ? `健康检查超时（${group.healthCheck.timeoutMs}ms）` : result.error || '健康检查失败', latencyMs: Math.max(0, Date.now() - started) }
  } catch (error) {
    return { ok: false, error: timedOut ? `健康检查超时（${group.healthCheck.timeoutMs}ms）` : error instanceof Error ? error.message : String(error), latencyMs: Math.max(0, Date.now() - started) }
  } finally {
    clearTimeout(timer)
  }
}

export async function runGroupHealthCheck(groupId: string, options: { manual?: boolean } = {}): Promise<void> {
  const group = getState().modelGroups.find((item) => item.id === groupId)
  if (!group) return
  if (healthRunning.has(groupId)) return
  healthRunning.add(groupId)
  try {
    const members = group.members
      .filter((member) => member.enabled)
      .map((member, index) => {
        const resolved = resolveMemberModel(member)
        return resolved ? ({ member, ...resolved, index } as ResolvedMember) : null
      })
      .filter(Boolean) as ResolvedMember[]
    const concurrency = 3
    let cursor = 0
    const worker = async () => {
      while (cursor < members.length) {
        const resolved = members[cursor++]
        if (getProviderQuotaBlock(resolved.provider.id)) continue
        const runtime = getMemberRuntime(group.id, resolved.member.id)
        const previousHealth = runtime.health
        const previousCircuit = runtime.circuit
        const outcome = await probeMember(group, resolved)
        const nowIso = new Date().toISOString()
        runtime.lastHealthCheckAt = nowIso
        runtime.lastLatencyMs = outcome.latencyMs
        if (outcome.ok) {
          runtime.health = 'healthy'
          runtime.consecutiveHealthFailures = 0
          runtime.circuit = 'closed'
          runtime.circuitOpenedAt = null
          runtime.circuitOpenUntil = null
          runtime.halfOpenInFlight = 0
          runtime.consecutiveFailures = 0
          runtime.failureTimestamps = []
          runtime.lastError = null
          runtime.lastFailureReason = null
          if (previousHealth !== 'healthy' || previousCircuit !== 'closed' || options.manual) {
            addGroupEvent(group.id, 'health_ok', `成员 ${resolved.ref} 健康检查通过（${outcome.latencyMs}ms）`, resolved.member)
          }
        } else {
          runtime.consecutiveHealthFailures += 1
          runtime.lastError = outcome.error || '健康检查失败'
          if (runtime.consecutiveHealthFailures >= group.healthCheck.failureThreshold) {
            runtime.health = 'unhealthy'
            if (previousHealth !== 'unhealthy' || options.manual) {
              addGroupEvent(group.id, 'health_fail', `成员 ${resolved.ref} 健康检查连续失败 ${runtime.consecutiveHealthFailures} 次：${(outcome.error || '').slice(0, 160)}`, resolved.member)
            }
          }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, members.length)) }, () => worker()))
  } finally {
    healthRunning.delete(groupId)
    const latest = getState().modelGroups.find((item) => item.id === groupId)
    if (latest?.healthCheck.enabled) healthNextRun.set(groupId, Date.now() + latest.healthCheck.intervalMs)
    persist()
  }
}

export async function triggerModelGroupHealthCheck(id: string): Promise<ModelGroupsState> {
  const group = getState().modelGroups.find((item) => item.id === id)
  if (!group) throw new GatewayError('模型路由组不存在', 404, 'not_found')
  await runGroupHealthCheck(id, { manual: true })
  return buildModelGroupsState()
}

export function resetModelGroupRuntime(id: string): ModelGroupsState {
  const group = getState().modelGroups.find((item) => item.id === id)
  if (!group) throw new GatewayError('模型路由组不存在', 404, 'not_found')
  resetRuntimeForGroup(id)
  for (const member of group.members) getMemberRuntime(id, member.id)
  roundRobinState.delete(id)
  addGroupEvent(id, 'reset', `手动重置模型路由组「${group.name}」的熔断与健康状态`)
  persist()
  return buildModelGroupsState()
}

/** Sanitize model group configs imported from a backup snapshot. */
export function sanitizeModelGroups(raw: unknown): ModelGroup[] {
  if (!Array.isArray(raw)) return []
  const retryReasons = [...RETRY_REASONS]
  const failoverReasons = [...FAILOVER_REASONS]
  const numberIn = (value: unknown, fallback: number, min: number, max: number) => {
    const n = Number(value)
    return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fallback
  }
  const result: ModelGroup[] = []
  for (const entry of raw.slice(0, MAX_GROUPS)) {
    if (!entry || typeof entry !== 'object') continue
    const group = entry as Record<string, any>
    if (typeof group.id !== 'string' || typeof group.name !== 'string' || !PUBLIC_MODEL_NAME_PATTERN.test(group.name)) continue
    if (result.some((item) => item.name === group.name || item.id === group.id)) continue
    const strategy: ModelGroupStrategy = STRATEGIES.includes(group.strategy) ? group.strategy : 'priority'
    const members: ModelGroupMember[] = Array.isArray(group.members)
      ? group.members
          .filter((member: any) => member && typeof member.id === 'string' && typeof member.model === 'string' && member.model.includes(':'))
          .slice(0, MAX_MEMBERS_PER_GROUP)
          .map((member: any) => ({
            id: member.id,
            model: String(member.model),
            priority: numberIn(member.priority, 1, 1, 100),
            weight: numberIn(member.weight, 1, 1, 100),
            enabled: member.enabled !== false
          }))
      : []
    if (members.length === 0) continue
    const cb = group.circuitBreaker || {}
    const hc = group.healthCheck || {}
    const rr = group.roundRobin || {}
    result.push({
      id: group.id,
      name: group.name,
      ...(typeof group.description === 'string' && group.description ? { description: group.description.slice(0, 500) } : {}),
      enabled: group.enabled !== false,
      strategy,
      timeoutMs: numberIn(group.timeoutMs, 30000, 1000, 180000),
      retries: numberIn(group.retries, 0, 0, 5),
      retryBackoffMs: numberIn(group.retryBackoffMs, 200, 0, 5000),
      retryOn: retryReasons.filter((reason) => (Array.isArray(group.retryOn) ? group.retryOn.includes(reason) : true)),
      failoverOn: failoverReasons.filter((reason) => (Array.isArray(group.failoverOn) ? group.failoverOn.includes(reason) : true)),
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
      members,
      createdAt: typeof group.createdAt === 'string' ? group.createdAt : new Date().toISOString(),
      updatedAt: typeof group.updatedAt === 'string' ? group.updatedAt : new Date().toISOString()
    })
  }
  return result
}

/** Clear in-memory group runtime and restart health timers after a backup restore. */
export function reloadModelGroupsAfterRestore(): void {
  for (const id of [...healthTimers.keys()]) clearHealthTimer(id)
  memberRuntime.clear()
  roundRobinState.clear()
  healthRunning.clear()
  healthNextRun.clear()
  startModelGroupHealthChecks()
}

/** When a provider/model is removed or disabled the group member simply resolves as unavailable at runtime. */
export type { ModelGroupMonitorState }
