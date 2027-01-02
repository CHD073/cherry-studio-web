import type {
  GatewayLog,
  ModelConfig,
  ProviderConfig,
  ProviderQuotaConfig,
  ProviderQuotaResponse,
  ProviderQuotaTierConfig,
  ProviderQuotaTierKey,
  ProviderQuotaTierView,
  ProviderQuotaView
} from '../../shared/types'
import { CHERRY_CLOUD_PROVIDER_ID } from '../../shared/types'
import {
  PROVIDER_QUOTA_TIERS,
  QUOTA_TIER_LABELS,
  advanceNextResetAt,
  defaultProviderQuotaConfig,
  nextBoundaryForTier,
  normalizeProviderQuotaConfig,
  quotaMultiplierOrDefault,
  sanitizeProviderQuotaUsage
} from '../../shared/quota'
import { GatewayError } from '../errors'
import { addLog, getState, persist } from '../store'

export interface ProviderQuotaBlock {
  providerId: string
  providerName: string
  tier: ProviderQuotaTierKey
  tierLabel: string
  nextResetAt: string
  message: string
}

function providerDisplayName(providerId: string): string {
  if (providerId === CHERRY_CLOUD_PROVIDER_ID) return 'Cherry Plus'
  return getState().providers.find((provider) => provider.id === providerId)?.name || providerId
}

function findProviderModel(providerId: string, modelId: string): ModelConfig | undefined {
  if (providerId === CHERRY_CLOUD_PROVIDER_ID) {
    return getState().cherryCloud.models.find((model) => model.id === modelId)
  }
  return getState().providers.find((provider) => provider.id === providerId)?.models.find((model) => model.id === modelId)
}

export function getProviderQuotaMultiplier(providerId: string, modelId: string): number {
  return quotaMultiplierOrDefault(findProviderModel(providerId, modelId)?.quotaMultiplier)
}

export function formatQuotaResetTime(iso: string): string {
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatTokenCount(value: number): string {
  return Math.round(value).toLocaleString('zh-CN')
}

/** Reset expired quota windows (clearing usage and advancing the tier's next reset time). */
export function refreshProviderQuota(providerId: string, now = Date.now()): void {
  const state = getState()
  const config = state.providerQuotas[providerId]
  if (!config) return
  let changed = false
  let usage = state.providerQuotaUsage[providerId]
  if (!usage) {
    usage = sanitizeProviderQuotaUsage(null)
    state.providerQuotaUsage[providerId] = usage
  }
  for (const tier of PROVIDER_QUOTA_TIERS) {
    const tierConfig = config[tier]
    const resetMs = Date.parse(tierConfig.nextResetAt)
    if (!Number.isFinite(resetMs)) {
      tierConfig.nextResetAt = nextBoundaryForTier(tier, new Date(now)).toISOString()
      changed = true
      continue
    }
    if (now >= resetMs) {
      usage[tier] = 0
      tierConfig.nextResetAt = advanceNextResetAt(tier, tierConfig.nextResetAt, now)
      changed = true
    }
  }
  if (changed) persist()
}

export function getProviderQuotaView(providerId: string, now = Date.now()): ProviderQuotaView {
  refreshProviderQuota(providerId, now)
  const state = getState()
  const config = state.providerQuotas[providerId] || defaultProviderQuotaConfig(new Date(now))
  const usage = state.providerQuotaUsage[providerId] || sanitizeProviderQuotaUsage(null)
  const tiers = {} as Record<ProviderQuotaTierKey, ProviderQuotaTierView>
  const exhaustedTiers: ProviderQuotaTierKey[] = []
  for (const key of PROVIDER_QUOTA_TIERS) {
    const tierConfig = config[key]
    const active = Boolean(config.enabled && tierConfig.enabled && tierConfig.limitTokens > 0)
    const usedTokens = Math.round(Math.max(0, Number(usage[key]) || 0) * 100) / 100
    const limitTokens = active ? tierConfig.limitTokens : 0
    const exhausted = active && usedTokens >= limitTokens
    if (exhausted) exhaustedTiers.push(key)
    tiers[key] = {
      key,
      ...tierConfig,
      ...(active ? {} : { enabled: false }),
      usedTokens,
      remainingTokens: active ? Math.max(0, Math.round((limitTokens - usedTokens) * 100) / 100) : 0,
      percent: active && limitTokens > 0 ? Math.min(100, Math.round((usedTokens / limitTokens) * 10000) / 100) : 0,
      exhausted
    }
  }
  return {
    providerId,
    enabled: config.enabled,
    exhausted: config.enabled && exhaustedTiers.length > 0,
    exhaustedTiers,
    tiers
  }
}

export function getProviderQuotaBlock(providerId: string, now = Date.now()): ProviderQuotaBlock | null {
  const view = getProviderQuotaView(providerId, now)
  if (!view.exhausted || view.exhaustedTiers.length === 0) return null
  const tier = view.exhaustedTiers[0]
  const tierView = view.tiers[tier]
  const tierLabel = QUOTA_TIER_LABELS[tier]
  const providerName = providerDisplayName(providerId)
  return {
    providerId,
    providerName,
    tier,
    tierLabel,
    nextResetAt: tierView.nextResetAt,
    message: `提供商「${providerName}」${tierLabel}额度已用完（已用 ${formatTokenCount(tierView.usedTokens)} / ${formatTokenCount(tierView.limitTokens)} tokens），将在 ${formatQuotaResetTime(tierView.nextResetAt)} 重置`
  }
}

/** Charge weighted token usage to all active quota tiers of a provider. */
export function chargeProviderQuota(providerId: string, modelId: string, totalTokens: number, now = Date.now()): void {
  if (!(totalTokens > 0)) return
  const state = getState()
  const config = state.providerQuotas[providerId]
  if (!config || !config.enabled) return
  refreshProviderQuota(providerId, now)
  const activeTiers = PROVIDER_QUOTA_TIERS.filter((tier) => config[tier].enabled && config[tier].limitTokens > 0)
  if (activeTiers.length === 0) return
  const multiplier = getProviderQuotaMultiplier(providerId, modelId)
  const weighted = Math.round(totalTokens * multiplier * 100) / 100
  if (!(weighted > 0)) return
  const usage = state.providerQuotaUsage[providerId] || (state.providerQuotaUsage[providerId] = sanitizeProviderQuotaUsage(null))
  for (const tier of activeTiers) {
    usage[tier] = Math.round(((Number(usage[tier]) || 0) + weighted) * 100) / 100
  }
  persist()
}

/** Store a gateway log and charge provider quota for successful token-using requests. */
export function recordGatewayLog(log: GatewayLog): void {
  addLog(log)
  if (log.status === 'success' && log.providerId && log.totalTokens > 0) {
    chargeProviderQuota(log.providerId, log.modelResolved || log.modelRequested, log.totalTokens)
  }
}

function parseTierInput(
  tier: ProviderQuotaTierKey,
  rawInput: unknown,
  previous: ProviderQuotaTierConfig,
  quotaEnabled: boolean,
  now = new Date()
): ProviderQuotaTierConfig {
  const input = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? (rawInput as Record<string, any>) : {}
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : previous.enabled
  const label = QUOTA_TIER_LABELS[tier]
  let limitTokens = 0
  if (enabled) {
    const rawLimit = input.limitTokens !== undefined ? input.limitTokens : previous.limitTokens
    const limit = Number(rawLimit)
    if (quotaEnabled && (!Number.isFinite(limit) || limit <= 0)) {
      throw new GatewayError(`${label}额度上限需为大于 0 的整数`, 400, 'invalid_input')
    }
    limitTokens = Number.isFinite(limit) && limit > 0 ? Math.min(1e15, Math.floor(limit)) : 0
  }
  let nextResetAt = previous.nextResetAt || nextBoundaryForTier(tier, now).toISOString()
  if (input.nextResetAt !== undefined) {
    const text = String(input.nextResetAt ?? '').trim()
    const ms = text ? Date.parse(text) : Number.NaN
    if (!Number.isFinite(ms)) {
      throw new GatewayError(`${label}下次重置时间格式无效`, 400, 'invalid_input')
    }
    nextResetAt = new Date(ms).toISOString()
  }
  return { enabled, limitTokens, nextResetAt }
}

/** Validate and persist provider quota config, resetting usage for newly enabled / disabled tiers. */
export function saveProviderQuota(providerId: string, input: unknown): ProviderQuotaResponse {
  const state = getState()
  const body = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, any>) : {}
  const previous = normalizeProviderQuotaConfig(state.providerQuotas[providerId])
  const enabled = body.enabled !== undefined ? Boolean(body.enabled) : previous.enabled
  const next: ProviderQuotaConfig = {
    enabled,
    hourly: parseTierInput('hourly', body.hourly, previous.hourly, enabled),
    weekly: parseTierInput('weekly', body.weekly, previous.weekly, enabled),
    monthly: parseTierInput('monthly', body.monthly, previous.monthly, enabled)
  }
  if (enabled) {
    const active = PROVIDER_QUOTA_TIERS.filter((tier) => next[tier].enabled)
    if (active.length === 0) {
      throw new GatewayError('启用自定义额度时，请至少启用一个小时 / 周 / 月额度层级', 400, 'invalid_input')
    }
    if (next.hourly.enabled && next.weekly.enabled && next.weekly.limitTokens < next.hourly.limitTokens) {
      throw new GatewayError('周额度上限不能小于小时额度上限（周额度包含小时额度）', 400, 'invalid_input')
    }
    if (next.weekly.enabled && next.monthly.enabled && next.monthly.limitTokens < next.weekly.limitTokens) {
      throw new GatewayError('月额度上限不能小于周额度上限（月额度包含周额度）', 400, 'invalid_input')
    }
    if (next.hourly.enabled && next.monthly.enabled && next.monthly.limitTokens < next.hourly.limitTokens) {
      throw new GatewayError('月额度上限不能小于小时额度上限（月额度包含小时额度）', 400, 'invalid_input')
    }
  }
  const previousUsage = state.providerQuotaUsage[providerId] || sanitizeProviderQuotaUsage(null)
  const nextUsage = sanitizeProviderQuotaUsage(previousUsage)
  for (const tier of PROVIDER_QUOTA_TIERS) {
    const wasActive = previous.enabled && previous[tier].enabled && previous[tier].limitTokens > 0
    const isActive = next.enabled && next[tier].enabled && next[tier].limitTokens > 0
    if (!isActive || !wasActive) nextUsage[tier] = 0
  }
  state.providerQuotas[providerId] = next
  state.providerQuotaUsage[providerId] = nextUsage
  persist()
  refreshProviderQuota(providerId)
  const saved = state.providerQuotas[providerId]
  return { quota: saved, status: getProviderQuotaView(providerId) }
}

export function clearProviderQuota(providerId: string): void {
  const state = getState()
  delete state.providerQuotas[providerId]
  delete state.providerQuotaUsage[providerId]
}

export function getProviderQuotaConfigOrDefault(providerId: string): ProviderQuotaConfig {
  return normalizeProviderQuotaConfig(getState().providerQuotas[providerId])
}

export type { ProviderConfig }
