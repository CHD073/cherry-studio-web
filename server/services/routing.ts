/**
 * Model routing & governance: aliases, retry / fallback execution, pricing and usage dashboard.
 */
import type {
  ModelAlias,
  ModelGroupLogInfo,
  ModelPricing,
  RoutingState,
  UsageBucket,
  UsageByModel,
  UsageByProvider,
  UsageDashboard,
  UsageDayBucket,
  UsageFacets,
  UsagePerfByModel,
  UsagePerfMetric,
  UsagePerfSample,
  UsagePerfStat,
  UsagePerfSummary,
  UsagePerformance,
  UsageRange
} from '../../shared/types'
import { newId } from '../security'
import { withDefaultMaxTokens } from '../modelMeta'
import { getState, localDayKey, persist } from '../store'
import { createChatCompletion, GatewayError, type AdapterResult } from './llm'
import { getProviderQuotaBlock } from './providerQuota'
import { findAliasForRequest, resolveGatewayModel } from './gateway'
import { executeModelGroupChat, findModelGroupForRequest } from './modelGroups'
import { listRealGatewayModels } from './realModels'
import { PUBLIC_MODEL_NAME_PATTERN, PUBLIC_MODEL_NAME_RULE } from '../../shared/types'
import type { ModelConfig, ProviderConfig } from '../../shared/types'

// ---------------------------------------------------------------------------
// Aliases
// ---------------------------------------------------------------------------

function validateAliasName(alias: string): void {
  if (!PUBLIC_MODEL_NAME_PATTERN.test(alias)) {
    throw new GatewayError(`别名${PUBLIC_MODEL_NAME_RULE}`, 400, 'invalid_input')
  }
}

function assertAliasNameAvailable(alias: string, aliases: ModelAlias[], selfId?: string): void {
  if (aliases.some((item) => item.id !== selfId && item.alias === alias)) {
    throw new GatewayError(`别名「${alias}」已存在`, 409, 'already_exists')
  }
  if (getState().modelGroups.some((group) => group.name === alias)) {
    throw new GatewayError(`名称「${alias}」已被模型路由组使用，请换一个别名`, 409, 'already_exists')
  }
  if (listRealGatewayModels({ onlyPublic: true }).some((model) => model.id === alias)) {
    throw new GatewayError(`名称「${alias}」已被对外显示的模型使用，请先关闭该模型的对外显示或换一个别名`, 409, 'already_exists')
  }
}

/**
 * Validate an alias target: it must be an enabled model group or a publicly displayed model
 * (`provider.enabled && model.enabled`). Returns the normalized target name (`groupName` for
 * groups, or `providerId:modelId` / `modelId` for single models). An enabled model group wins
 * over a same-name single model (matching request resolution); the legacy `group:<name>` form
 * is accepted silently and normalized to the plain group name.
 */
function validateAliasTarget(aliases: ModelAlias[], target: string, selfId?: string): string {
  if (aliases.some((item) => item.id !== selfId && item.alias === target)) {
    throw new GatewayError('别名目标不能是另一个别名，请选择对外显示的模型或模型路由组', 400, 'invalid_input')
  }
  const legacyGroup = target.startsWith('group:')
  const candidate = legacyGroup ? target.slice('group:'.length) : target
  const group = candidate ? getState().modelGroups.find((item) => item.name === candidate) : undefined
  if (group) {
    if (!group.enabled) throw new GatewayError(`模型路由组「${group.name}」已停用，请先启用后再设为别名目标`, 400, 'model_not_found')
    return group.name
  }
  if (!legacyGroup) {
    try {
      resolveGatewayModel(candidate, { skipAliases: true })
      return candidate
    } catch (error) {
      throw new GatewayError(`目标模型不可用：${error instanceof Error ? error.message : candidate}`, 400, 'model_not_found')
    }
  }
  throw new GatewayError(`别名目标「${target}」不可用，请先在「模型服务」中开启对外显示，或创建对应「模型路由组」`, 400, 'model_not_found')
}

export function buildRoutingState(): RoutingState {
  const gov = getState().governance
  return { aliases: gov.aliases, settings: gov.settings }
}

export function createAlias(input: { alias?: unknown; target?: unknown }): RoutingState {
  const aliases = getState().governance.aliases
  if (aliases.length >= 200) throw new GatewayError('别名数量已达上限（200 个）', 400, 'alias_limit_reached')
  const alias = String(input.alias ?? '').trim()
  const target = String(input.target ?? '').trim()
  validateAliasName(alias)
  if (!target) throw new GatewayError('请填写别名指向的目标模型', 400, 'invalid_input')
  assertAliasNameAvailable(alias, aliases)
  const normalizedTarget = validateAliasTarget(aliases, target)
  const now = new Date().toISOString()
  aliases.push({ id: newId('alias'), alias, target: normalizedTarget, createdAt: now, updatedAt: now })
  persist()
  return buildRoutingState()
}

export function updateAlias(id: string, input: { alias?: unknown; target?: unknown }): RoutingState {
  const aliases = getState().governance.aliases
  const record = aliases.find((item) => item.id === id)
  if (!record) throw new GatewayError('模型别名不存在', 404, 'not_found')
  if (input.alias !== undefined) {
    const alias = String(input.alias ?? '').trim()
    validateAliasName(alias)
    assertAliasNameAvailable(alias, aliases, id)
    record.alias = alias
  }
  if (input.target !== undefined) {
    const target = String(input.target ?? '').trim()
    if (!target) throw new GatewayError('别名目标不能为空', 400, 'invalid_input')
    record.target = validateAliasTarget(aliases, target, id)
  }
  record.updatedAt = new Date().toISOString()
  persist()
  return buildRoutingState()
}

export function deleteAlias(id: string): RoutingState {
  const aliases = getState().governance.aliases
  const before = aliases.length
  getState().governance.aliases = aliases.filter((item) => item.id !== id)
  if (getState().governance.aliases.length === before) throw new GatewayError('模型别名不存在', 404, 'not_found')
  persist()
  return buildRoutingState()
}

// ---------------------------------------------------------------------------
// Routing settings (retries / fallback / pricing)
// ---------------------------------------------------------------------------

export function updateRoutingSettings(input: Record<string, unknown>): RoutingState {
  const settings = getState().governance.settings
  if (input.retries !== undefined) {
    const retries = Number(input.retries)
    if (!Number.isInteger(retries) || retries < 0 || retries > 5) throw new GatewayError('retries 需为 0-5 之间的整数', 400, 'invalid_input')
    settings.retries = retries
  }
  if (input.fallbackEnabled !== undefined) settings.fallbackEnabled = Boolean(input.fallbackEnabled)
  if (input.fallbackModels !== undefined) {
    if (!Array.isArray(input.fallbackModels)) throw new GatewayError('fallbackModels 必须是字符串数组', 400, 'invalid_input')
    const models: string[] = []
    for (const raw of input.fallbackModels) {
      if (typeof raw !== 'string') continue
      const ref = raw.trim()
      if (!ref) continue
      if (ref.startsWith('group:') || getState().modelGroups.some((group) => group.enabled && group.name === ref)) {
        throw new GatewayError(`回退模型「${ref}」不能选择模型路由组（模型路由组自带故障转移）`, 400, 'invalid_input')
      }
      let normalizedRef: string
      try {
        const resolved = resolveGatewayModel(ref, { skipAliases: true })
        normalizedRef = ref.includes(':') ? `${resolved.provider.id}:${resolved.model.id}` : resolved.model.id
      } catch (error) {
        throw new GatewayError(`回退模型「${ref}」不可用：${error instanceof Error ? error.message : ref}`, 400, 'model_not_found')
      }
      if (models.includes(normalizedRef)) continue
      models.push(normalizedRef)
      if (models.length >= 10) break
    }
    settings.fallbackModels = models
  }
  if (input.pricingCurrency !== undefined) {
    const currency = String(input.pricingCurrency ?? '').trim()
    if (!currency) throw new GatewayError('pricingCurrency 不能为空', 400, 'invalid_input')
    settings.pricingCurrency = currency.slice(0, 12)
  }
  if (input.pricing !== undefined) {
    if (!Array.isArray(input.pricing)) throw new GatewayError('pricing 必须是数组', 400, 'invalid_input')
    if (input.pricing.length > 200) throw new GatewayError('单价条目数量过多（上限 200）', 400, 'invalid_input')
    const existingIds = new Set(getState().governance.settings.pricing.map((item) => item.id))
    const pricing: ModelPricing[] = []
    for (const raw of input.pricing) {
      if (!raw || typeof raw !== 'object') continue
      const item = raw as Record<string, unknown>
      const model = String(item.model ?? '').trim().slice(0, 200)
      if (!model) throw new GatewayError('单价条目必须填写模型（模型 ID 或 providerId:modelId）', 400, 'invalid_input')
      const inputPer1M = Number(item.inputPer1M)
      const outputPer1M = Number(item.outputPer1M)
      if (!Number.isFinite(inputPer1M) || !Number.isFinite(outputPer1M) || inputPer1M < 0 || outputPer1M < 0 || inputPer1M > 1e7 || outputPer1M > 1e7) {
        throw new GatewayError('单价需为 0-10000000 之间的数字（每 100 万 Token）', 400, 'invalid_input')
      }
      const id = typeof item.id === 'string' && existingIds.has(item.id) ? item.id : newId('price')
      pricing.push({ id, model, inputPer1M, outputPer1M })
    }
    settings.pricing = pricing
  }
  persist()
  return buildRoutingState()
}

// ---------------------------------------------------------------------------
// Usage dashboard
// ---------------------------------------------------------------------------

export interface UsageDashboardOptions {
  /** Day window size (7 / 30 / 90). Omit for the all-time ("累计") view. */
  days?: number
  /** 0 = current window, 1 = previous window, ... (only with `days`). */
  offset?: number
  providerId?: string
  modelKey?: string
  stat?: UsagePerfStat
}

function addDays(date: Date, delta: number): Date {
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  next.setDate(next.getDate() + delta)
  return next
}

function emptyBucket(): UsageBucket {
  return { requests: 0, successRequests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }
}

function addBucket(target: UsageBucket, source: UsageBucket): void {
  target.requests += source.requests || 0
  target.successRequests += source.successRequests || 0
  target.promptTokens += source.promptTokens || 0
  target.completionTokens += source.completionTokens || 0
  target.cachedTokens += source.cachedTokens || 0
  target.cacheWriteTokens += source.cacheWriteTokens || 0
  target.reasoningTokens += source.reasoningTokens || 0
}

function emptyPerfSummary(): UsagePerfSummary {
  const metric = (): UsagePerfMetric => ({ value: null, samples: 0 })
  return { ttftMs: metric(), speed: metric(), durationMs: metric(), thinkMs: metric() }
}

function pickStat(values: number[], stat: UsagePerfStat): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  if (stat === 'mean') return sorted.reduce((sum, value) => sum + value, 0) / sorted.length
  const p = stat === 'p95' ? 0.95 : 0.5
  const idx = (sorted.length - 1) * p
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo)
}

function perfMetric(values: number[], stat: UsagePerfStat, digits = 0): UsagePerfMetric {
  const value = pickStat(values, stat)
  if (value === null) return { value: null, samples: 0 }
  const factor = 10 ** digits
  return { value: Math.round(value * factor) / factor, samples: values.length }
}

/** Aggregate TTFT / generation speed / full duration / thinking duration for a sample set. */
function summarizePerf(samples: UsagePerfSample[], stat: UsagePerfStat): UsagePerfSummary {
  const ttft: number[] = []
  const speed: number[] = []
  const duration: number[] = []
  const think: number[] = []
  for (const sample of samples) {
    if (sample.durationMs > 0) duration.push(sample.durationMs)
    if (typeof sample.ttftMs === 'number' && sample.ttftMs >= 0) ttft.push(sample.ttftMs)
    if (typeof sample.thinkMs === 'number' && sample.thinkMs > 0) think.push(sample.thinkMs)
    if (sample.completionTokens > 0) {
      const genMs = sample.stream && typeof sample.ttftMs === 'number' ? sample.durationMs - sample.ttftMs : sample.durationMs
      if (genMs >= 50) speed.push(sample.completionTokens / (genMs / 1000))
    }
  }
  return {
    ttftMs: perfMetric(ttft, stat, 0),
    speed: perfMetric(speed, stat, 2),
    durationMs: perfMetric(duration, stat, 0),
    thinkMs: perfMetric(think, stat, 0)
  }
}

function providerNameOf(providerId: string): string {
  if (providerId === 'cherryai-subscription') return 'Cherry Plus'
  return getState().providers.find((provider) => provider.id === providerId)?.name || providerId || '未知供应商'
}

function roundCost(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

/**
 * Build the usage dashboard. Without `options.days` the all-time ("累计") totals / byModel are
 * returned; with `days` every figure is filtered to the local-day window (and optional provider /
 * model filters). Performance statistics come from the retained timing samples.
 */
export function buildUsageDashboard(options: UsageDashboardOptions = {}): UsageDashboard {
  const state = getState()
  const gov = state.governance
  const pricing = gov.settings.pricing
  const currency = gov.settings.pricingCurrency || 'USD'
  const stat: UsagePerfStat = options.stat === 'mean' || options.stat === 'p95' ? options.stat : 'median'
  const providerFilter = String(options.providerId || '').trim()
  const modelFilter = String(options.modelKey || '').trim()
  const requestedDays = Number(options.days)
  const windowDays = Number.isFinite(requestedDays) && requestedDays > 0 ? Math.min(90, Math.max(1, Math.floor(requestedDays))) : undefined
  const offset = windowDays ? Math.max(0, Math.min(365, Math.floor(Number(options.offset) || 0))) : 0

  const allModelKeys = Object.keys(gov.usage.byModel)
  const providerOf = (key: string): string => gov.usage.byModel[key]?.providerId || key.split(':')[0] || 'unknown'
  const modelIdOf = (key: string): string => gov.usage.byModel[key]?.modelId || (key.includes(':') ? key.slice(key.indexOf(':') + 1) : key)
  const matchesModelFilter = (key: string): boolean => !modelFilter || key === modelFilter || modelIdOf(key) === modelFilter
  const matchesFilters = (key: string): boolean => (!providerFilter || providerOf(key) === providerFilter) && matchesModelFilter(key)
  const priceFor = (key: string): ModelPricing | undefined => {
    const modelId = modelIdOf(key)
    const providerId = providerOf(key)
    return pricing.find((item) => item.model === key || item.model === modelId || item.model === `${providerId}:${modelId}`)
  }
  const costOf = (key: string, bucket: UsageBucket): number => {
    const price = priceFor(key)
    return ((bucket.promptTokens || 0) / 1_000_000) * (price?.inputPer1M || 0) + ((bucket.completionTokens || 0) / 1_000_000) * (price?.outputPer1M || 0)
  }

  // Filter dropdown facets always come from the unfiltered model list.
  const facetProviders = new Map<string, string>()
  const facets: UsageFacets = { providers: [], models: [] }
  for (const key of allModelKeys) {
    const providerId = providerOf(key)
    if (!facetProviders.has(providerId)) facetProviders.set(providerId, providerNameOf(providerId))
    facets.models.push({ modelKey: key, providerId, modelId: modelIdOf(key), providerName: providerNameOf(providerId) })
  }
  facets.providers = [...facetProviders.entries()]
    .map(([providerId, providerName]) => ({ providerId, providerName }))
    .sort((a, b) => a.providerName.localeCompare(b.providerName))
  facets.models.sort((a, b) => (a.modelId || a.modelKey).localeCompare(b.modelId || b.modelKey))

  let range: UsageRange | undefined
  const rangeKeys: string[] = []
  if (windowDays) {
    const today = new Date()
    const end = addDays(today, -offset * windowDays)
    const start = addDays(end, -(windowDays - 1))
    const from = localDayKey(start)
    const to = localDayKey(end)
    range = { days: windowDays, offset, from, to }
    for (let i = 0; i < windowDays; i += 1) rangeKeys.push(localDayKey(addDays(start, i)))
  }
  const inRange = (day: string): boolean => !range || (day >= range.from && day <= range.to)

  const modelBuckets = new Map<string, UsageBucket>()
  const dayBuckets = new Map<string, { bucket: UsageBucket; cost: number }>()
  const accumulateDays = (key: string, days: Record<string, UsageBucket>, addToModel = true): void => {
    const price = priceFor(key)
    for (const [day, bucket] of Object.entries(days)) {
      if (!inRange(day)) continue
      if (addToModel) {
        let modelBucket = modelBuckets.get(key)
        if (!modelBucket) {
          modelBucket = emptyBucket()
          modelBuckets.set(key, modelBucket)
        }
        addBucket(modelBucket, bucket)
      }
      const dayEntry = dayBuckets.get(day) || { bucket: emptyBucket(), cost: 0 }
      addBucket(dayEntry.bucket, bucket)
      dayEntry.cost += ((bucket.promptTokens || 0) / 1_000_000) * (price?.inputPer1M || 0) + ((bucket.completionTokens || 0) / 1_000_000) * (price?.outputPer1M || 0)
      dayBuckets.set(day, dayEntry)
    }
  }

  if (range) {
    for (const [key, days] of Object.entries(gov.usage.byModelDay)) {
      if (matchesFilters(key)) accumulateDays(key, days)
    }
    for (const day of rangeKeys) {
      if (!dayBuckets.has(day)) dayBuckets.set(day, { bucket: emptyBucket(), cost: 0 })
    }
  } else {
    // All-time view: totals / byModel come from the full-history aggregates; the daily series
    // covers the retained 90-day per-model-day buckets.
    for (const key of allModelKeys) {
      if (!matchesFilters(key)) continue
      const stored = gov.usage.byModel[key]
      modelBuckets.set(key, {
        requests: stored.requests || 0,
        successRequests: stored.successRequests || 0,
        promptTokens: stored.promptTokens || 0,
        completionTokens: stored.completionTokens || 0,
        cachedTokens: stored.cachedTokens || 0,
        cacheWriteTokens: stored.cacheWriteTokens || 0,
        reasoningTokens: stored.reasoningTokens || 0
      })
    }
    const anyModelDay = Object.keys(gov.usage.byModelDay).length > 0
    if (anyModelDay) {
      for (const [key, days] of Object.entries(gov.usage.byModelDay)) {
        // Totals / byModel already come from the full-history byModel buckets; only fill the daily series.
        if (matchesFilters(key)) accumulateDays(key, days, false)
      }
    } else if (!providerFilter && !modelFilter) {
      for (const [day, bucket] of Object.entries(gov.usage.byDay)) {
        const dayEntry = dayBuckets.get(day) || { bucket: emptyBucket(), cost: 0 }
        addBucket(dayEntry.bucket, bucket)
        dayBuckets.set(day, dayEntry)
      }
    }
  }

  const byModel: UsageByModel[] = [...modelBuckets.entries()]
    .map(([key, bucket]) => ({
      model: key,
      providerId: providerOf(key),
      modelId: modelIdOf(key),
      ...bucket,
      cost: roundCost(costOf(key, bucket))
    }))
    .sort((a, b) => b.requests - a.requests || a.model.localeCompare(b.model))

  let totals: UsageBucket
  if (!range && !providerFilter && !modelFilter) {
    const stored = gov.usage.totals
    totals = {
      requests: stored.requests || 0,
      successRequests: stored.successRequests || 0,
      promptTokens: stored.promptTokens || 0,
      completionTokens: stored.completionTokens || 0,
      cachedTokens: stored.cachedTokens || 0,
      cacheWriteTokens: stored.cacheWriteTokens || 0,
      reasoningTokens: stored.reasoningTokens || 0
    }
  } else {
    totals = emptyBucket()
    for (const bucket of modelBuckets.values()) addBucket(totals, bucket)
  }

  const providerMap = new Map<string, UsageByProvider>()
  for (const item of byModel) {
    const providerId = item.providerId || 'unknown'
    const entry = providerMap.get(providerId) || { providerId, providerName: providerNameOf(providerId), ...emptyBucket(), cost: 0 }
    addBucket(entry, item)
    entry.cost += item.cost
    providerMap.set(providerId, entry)
  }
  const byProvider = [...providerMap.values()]
    .map((entry) => ({ ...entry, cost: roundCost(entry.cost) }))
    .sort((a, b) => b.promptTokens + b.completionTokens - (a.promptTokens + a.completionTokens) || b.requests - a.requests)

  const byDay: UsageDayBucket[] = [...dayBuckets.entries()]
    .map(([day, entry]) => ({ day, ...entry.bucket, cost: roundCost(entry.cost) }))
    .sort((a, b) => (a.day < b.day ? -1 : 1))

  // Performance statistics from retained successful request samples.
  const perfSamples = (gov.usage.perfSamples || []).filter((sample) => {
    if (!inRange(sample.day)) return false
    if (providerFilter && (sample.providerId || providerOf(sample.modelKey)) !== providerFilter) return false
    return matchesModelFilter(sample.modelKey)
  })
  const perfByModelMap = new Map<string, UsagePerfSample[]>()
  for (const sample of perfSamples) {
    const list = perfByModelMap.get(sample.modelKey) || []
    list.push(sample)
    perfByModelMap.set(sample.modelKey, list)
  }
  const perfByModel: UsagePerfByModel[] = [...perfByModelMap.entries()]
    .map(([key, list]) => ({
      model: key,
      modelKey: key,
      providerId: providerOf(key),
      modelId: modelIdOf(key),
      ...summarizePerf(list, stat)
    }))
    .sort((a, b) => b.durationMs.samples + b.ttftMs.samples - (a.durationMs.samples + a.ttftMs.samples) || a.model.localeCompare(b.model))
  const performance: UsagePerformance = {
    stat,
    overall: perfSamples.length > 0 ? summarizePerf(perfSamples, stat) : emptyPerfSummary(),
    byModel: perfByModel
  }

  return {
    totals,
    cost: roundCost(byModel.reduce((sum, item) => sum + item.cost, 0)),
    currency,
    byModel,
    byDay,
    byProvider,
    performance,
    ...(range ? { range } : {}),
    facets
  }
}

// ---------------------------------------------------------------------------
// Retry / fallback execution for chat-family requests
// ---------------------------------------------------------------------------

export interface RoutedChatResult {
  result?: AdapterResult
  provider?: ProviderConfig
  model?: ModelConfig
  /** Resolved `providerId:modelId` of the model that produced the final result. */
  modelRef?: string
  attempts: number
  fallbackUsed: boolean
  alias?: string
  /** Present when the request was routed through a model group. */
  modelGroup?: ModelGroupLogInfo
  errors: string[]
  resolutionError?: GatewayError
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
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

export interface RoutedChatOptions {
  /** Fallback output limit when the client sent none and the resolved model has no maxOutputTokens. */
  defaultMaxTokens?: number
}

/**
 * Resolve `requested` (alias-aware) and execute a chat completion with retries on retryable
 * failures (429 / 5xx) and, when enabled, ordered fallback models.
 */
export async function runRoutedChat(
  requestedModel: unknown,
  body: Record<string, any>,
  signal?: AbortSignal,
  options: RoutedChatOptions = {}
): Promise<RoutedChatResult> {
  const requested = typeof requestedModel === 'string' ? requestedModel.trim() : ''
  const aliasRecord = requested ? findAliasForRequest(requested) : null
  const alias = aliasRecord?.alias
  // Aliases may point at a model group: resolve the alias first so group requests work through it.
  const effectiveRequested = aliasRecord ? aliasRecord.target : requested
  const group = effectiveRequested ? findModelGroupForRequest(effectiveRequested) : null
  if (group) {
    const groupResult = await executeModelGroupChat(group, body, signal, options)
    return alias ? { ...groupResult, alias } : groupResult
  }
  const gov = getState().governance

  let primary: { provider: ProviderConfig; model: ModelConfig; ref: string }
  try {
    const resolved = resolveGatewayModel(effectiveRequested, { skipAliases: true })
    primary = { ...resolved, ref: `${resolved.provider.id}:${resolved.model.id}` }
  } catch (error) {
    const message = error instanceof Error ? error.message : '模型解析失败'
    const resolutionError = alias
      ? new GatewayError(`模型别名「${alias}」指向的模型不可用：${message}`, 404, 'model_not_found')
      : error instanceof GatewayError
        ? error
        : new GatewayError(message, 400, 'invalid_request')
    return { attempts: 0, fallbackUsed: false, errors: [], ...(alias ? { alias } : {}), resolutionError }
  }

  const candidates: Array<{ provider: ProviderConfig; model: ModelConfig; ref: string }> = [primary]
  const errors: string[] = []
  const settings = gov.settings
  if (settings.fallbackEnabled) {
    for (const ref of settings.fallbackModels) {
      if (candidates.length >= 11) break
      try {
        const resolved = resolveGatewayModel(ref, { skipAliases: true })
        const candidateRef = `${resolved.provider.id}:${resolved.model.id}`
        if (candidates.some((item) => item.ref === candidateRef)) continue
        candidates.push({ ...resolved, ref: candidateRef })
      } catch (error) {
        errors.push(`回退模型 ${ref} 不可用：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  const maxAttemptsPerModel = 1 + Math.max(0, Math.min(5, settings.retries || 0))
  let attempts = 0
  let last: { result: AdapterResult; candidate: (typeof candidates)[number] } | undefined
  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index]
    for (let attempt = 1; attempt <= maxAttemptsPerModel; attempt++) {
      if (signal?.aborted) {
        return {
          result: { ok: false, status: 499, error: '请求已取消' },
          provider: candidate.provider,
          model: candidate.model,
          modelRef: candidate.ref,
          attempts,
          fallbackUsed: candidate.ref !== primary.ref,
          errors,
          ...(alias ? { alias } : {})
        }
      }
      const quotaBlocked = getProviderQuotaBlock(candidate.provider.id)
      if (quotaBlocked) {
        const blockedResult: AdapterResult = {
          ok: false,
          status: 429,
          error: quotaBlocked.message,
          code: 'provider_quota_exceeded'
        }
        attempts += 1
        errors.push(`${candidate.provider.name}/${candidate.model.id}：${quotaBlocked.message}`)
        last = { result: blockedResult, candidate }
        break
      }
      const result = await createChatCompletion(
        candidate.provider,
        candidate.model.id,
        withDefaultMaxTokens({ ...body, model: candidate.model.id }, candidate.model, options.defaultMaxTokens),
        { signal }
      )
      attempts += 1
      if (result.ok) {
        return {
          result,
          provider: candidate.provider,
          model: candidate.model,
          modelRef: candidate.ref,
          attempts,
          fallbackUsed: candidate.ref !== primary.ref,
          errors,
          ...(alias ? { alias } : {})
        }
      }
      errors.push(`${candidate.provider.name}/${candidate.model.id}：${result.error || '请求失败'}`)
      last = { result, candidate }
      const retryable = result.status === 429 || result.status === 408 || result.status >= 500
      if (!retryable || attempt >= maxAttemptsPerModel) break
      await delay(Math.min(1000, 200 * attempt), signal)
    }
  }

  const finalCandidate = last?.candidate || primary
  return {
    result: last?.result,
    provider: finalCandidate.provider,
    model: finalCandidate.model,
    modelRef: finalCandidate.ref,
    attempts,
    fallbackUsed: finalCandidate.ref !== primary.ref,
    errors,
    ...(alias ? { alias } : {})
  }
}