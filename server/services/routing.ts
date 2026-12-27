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
  UsageDashboard
} from '../../shared/types'
import { newId } from '../security'
import { getState, persist } from '../store'
import { createChatCompletion, GatewayError, type AdapterResult } from './llm'
import { findAliasForRequest, resolveGatewayModel } from './gateway'
import { executeModelGroupChat, findModelGroupForRequest } from './modelGroups'
import { findExposedModelByName } from './exposedModels'
import type { ModelConfig, ProviderConfig } from '../../shared/types'

// ---------------------------------------------------------------------------
// Aliases
// ---------------------------------------------------------------------------

function validateAliasName(alias: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._\-/]{0,79}$/.test(alias)) {
    throw new GatewayError('别名需以字母或数字开头，仅可包含字母、数字、点、下划线、连字符与斜杠（≤ 80 字符，不能包含冒号或空格）', 400, 'invalid_input')
  }
}

/**
 * Validate an alias target: it must be an enabled model group or exposed single model.
 * Returns the normalized plain target name. An enabled model group wins over an exposed single
 * model with the same name (matching request resolution); the legacy `group:<name>` form is
 * accepted silently and normalized to the plain group name.
 */
function validateAliasTarget(aliases: ModelAlias[], target: string, selfId?: string): string {
  if (aliases.some((item) => item.id !== selfId && item.alias === target)) {
    throw new GatewayError('别名目标不能是另一个别名，请选择对外模型或模型组', 400, 'invalid_input')
  }
  const legacyGroup = target.startsWith('group:')
  const candidate = legacyGroup ? target.slice('group:'.length) : target
  const group = candidate ? getState().modelGroups.find((item) => item.name === candidate) : undefined
  if (group) {
    if (!group.enabled) throw new GatewayError(`模型组「${group.name}」已停用，请先启用后再设为别名目标`, 400, 'model_not_found')
    return group.name
  }
  if (!legacyGroup) {
    const exposed = findExposedModelByName(candidate)
    if (exposed) {
      if (!exposed.enabled) throw new GatewayError(`对外模型「${candidate}」已停用，请先启用后再设为别名目标`, 400, 'model_not_found')
      try {
        resolveGatewayModel(exposed.name, { skipAliases: true })
      } catch (error) {
        throw new GatewayError(`目标模型不可用：${error instanceof Error ? error.message : candidate}`, 400, 'model_not_found')
      }
      return exposed.name
    }
  }
  throw new GatewayError(`别名目标「${target}」不是已发布的对外模型或模型组，请先在「对外模型」中添加`, 400, 'model_not_found')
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
  if (aliases.some((item) => item.alias === alias)) throw new GatewayError(`别名「${alias}」已存在`, 409, 'already_exists')
  if (getState().modelGroups.some((group) => group.name === alias)) throw new GatewayError(`名称「${alias}」已被模型组使用，请换一个别名`, 409, 'already_exists')
  if (getState().exposedModels.some((item) => item.name === alias)) throw new GatewayError(`名称「${alias}」已被对外模型使用，请换一个别名`, 409, 'already_exists')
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
    if (aliases.some((item) => item.id !== id && item.alias === alias)) throw new GatewayError(`别名「${alias}」已存在`, 409, 'already_exists')
    if (getState().modelGroups.some((group) => group.name === alias)) throw new GatewayError(`名称「${alias}」已被模型组使用，请换一个别名`, 409, 'already_exists')
    if (getState().exposedModels.some((item) => item.name === alias)) throw new GatewayError(`名称「${alias}」已被对外模型使用，请换一个别名`, 409, 'already_exists')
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
      let normalizedRef: string
      const exposed = findExposedModelByName(ref)
      if (!exposed) throw new GatewayError(`回退模型「${ref}」未在「对外模型」中发布，请先添加`, 400, 'model_not_found')
      if (getState().modelGroups.some((group) => group.enabled && group.name === ref)) {
        throw new GatewayError(`回退模型「${ref}」与已启用的同名模型组冲突（模型组优先），请先停用或改名该模型组`, 400, 'model_not_found')
      }
      if (!exposed.enabled) throw new GatewayError(`回退模型「${ref}」已停用，请先启用`, 400, 'model_not_found')
      try {
        resolveGatewayModel(ref, { skipAliases: true })
        normalizedRef = exposed.name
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

export function buildUsageDashboard(): UsageDashboard {
  const gov = getState().governance
  const pricing = gov.settings.pricing
  const byModel: UsageByModel[] = Object.entries(gov.usage.byModel)
    .map(([model, bucket]) => {
      const qualified = bucket.modelId ? `${bucket.providerId || ''}:${bucket.modelId}` : ''
      const price = pricing.find(
        (item) => item.model === model || (bucket.modelId !== undefined && (item.model === bucket.modelId || item.model === qualified))
      )
      const cost = (((bucket.promptTokens || 0) / 1_000_000) * (price?.inputPer1M || 0) + ((bucket.completionTokens || 0) / 1_000_000) * (price?.outputPer1M || 0))
      return {
        model,
        providerId: bucket.providerId,
        modelId: bucket.modelId,
        requests: bucket.requests,
        successRequests: bucket.successRequests,
        promptTokens: bucket.promptTokens,
        completionTokens: bucket.completionTokens,
        cachedTokens: bucket.cachedTokens || 0,
        cost: Math.round(cost * 1_000_000) / 1_000_000
      }
    })
    .sort((a, b) => b.requests - a.requests || a.model.localeCompare(b.model))
  const byDay = Object.entries(gov.usage.byDay)
    .map(([day, bucket]: [string, UsageBucket]) => ({
      day,
      requests: bucket.requests,
      successRequests: bucket.successRequests,
      promptTokens: bucket.promptTokens,
      completionTokens: bucket.completionTokens,
      cachedTokens: bucket.cachedTokens || 0
    }))
    .sort((a, b) => (a.day < b.day ? -1 : 1))
    .slice(-30)
  const totals: UsageBucket = {
    requests: gov.usage.totals.requests || 0,
    successRequests: gov.usage.totals.successRequests || 0,
    promptTokens: gov.usage.totals.promptTokens || 0,
    completionTokens: gov.usage.totals.completionTokens || 0,
    cachedTokens: gov.usage.totals.cachedTokens || 0
  }
  return {
    totals,
    cost: Math.round(byModel.reduce((sum, item) => sum + item.cost, 0) * 1_000_000) / 1_000_000,
    currency: gov.settings.pricingCurrency || 'USD',
    byModel,
    byDay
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

/**
 * Resolve `requested` (alias-aware) and execute a chat completion with retries on retryable
 * failures (429 / 5xx) and, when enabled, ordered fallback models.
 */
export async function runRoutedChat(requestedModel: unknown, body: Record<string, any>, signal?: AbortSignal): Promise<RoutedChatResult> {
  const requested = typeof requestedModel === 'string' ? requestedModel.trim() : ''
  const aliasRecord = requested ? findAliasForRequest(requested) : null
  const alias = aliasRecord?.alias
  // Aliases may point at a model group: resolve the alias first so group requests work through it.
  const effectiveRequested = aliasRecord ? aliasRecord.target : requested
  const group = effectiveRequested ? findModelGroupForRequest(effectiveRequested) : null
  if (group) {
    const groupResult = await executeModelGroupChat(group, body, signal)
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
      const result = await createChatCompletion(candidate.provider, candidate.model.id, { ...body, model: candidate.model.id }, { signal })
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