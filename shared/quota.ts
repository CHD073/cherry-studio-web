import type { ProviderQuotaConfig, ProviderQuotaTierConfig, ProviderQuotaTierKey } from './types'

export const PROVIDER_QUOTA_TIERS: readonly ProviderQuotaTierKey[] = ['hourly', 'weekly', 'monthly']
export const QUOTA_TIER_LABELS: Record<ProviderQuotaTierKey, string> = {
  hourly: '小时',
  weekly: '周',
  monthly: '月'
}
export const QUOTA_MULTIPLIER_DEFAULT = 1
export const QUOTA_MULTIPLIER_MIN = 0.01
export const QUOTA_MULTIPLIER_MAX = 1000

export function quotaMultiplierOrDefault(value: unknown): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return QUOTA_MULTIPLIER_DEFAULT
  return Math.min(QUOTA_MULTIPLIER_MAX, Math.max(QUOTA_MULTIPLIER_MIN, Math.round(n * 100) / 100))
}

export function nextBoundaryForTier(tier: ProviderQuotaTierKey, now = new Date()): Date {
  const d = new Date(now)
  if (tier === 'hourly') {
    d.setMinutes(0, 0, 0)
    d.setHours(d.getHours() + 1)
    return d
  }
  if (tier === 'weekly') {
    const day = d.getDay()
    const delta = ((8 - day) % 7) || 7
    d.setHours(0, 0, 0, 0)
    d.setDate(d.getDate() + delta)
    return d
  }
  d.setHours(0, 0, 0, 0)
  d.setDate(1)
  d.setMonth(d.getMonth() + 1)
  return d
}

function addCalendarMonthClamped(date: Date, months: number): Date {
  const day = date.getDate()
  const result = new Date(date)
  result.setDate(1)
  result.setMonth(result.getMonth() + months)
  const lastDay = new Date(result.getFullYear(), result.getMonth() + 1, 0).getDate()
  result.setDate(Math.min(day, lastDay))
  return result
}

export function addTierInterval(date: Date, tier: ProviderQuotaTierKey): Date {
  const d = new Date(date)
  if (tier === 'hourly') {
    d.setHours(d.getHours() + 1)
    return d
  }
  if (tier === 'weekly') {
    d.setDate(d.getDate() + 7)
    return d
  }
  return addCalendarMonthClamped(d, 1)
}

/**
 * Advance a tier's next reset timestamp until it is strictly after `nowMs`. The configured
 * anchor (date/time within the period) is preserved; monthly resets clamp to the month's last day.
 */
export function advanceNextResetAt(tier: ProviderQuotaTierKey, currentIso: string, nowMs: number): string {
  const parsed = Date.parse(currentIso)
  let next = Number.isFinite(parsed) ? new Date(parsed) : nextBoundaryForTier(tier, new Date(nowMs))
  if (!Number.isFinite(parsed)) {
    while (next.getTime() <= nowMs) next = addTierInterval(next, tier)
    return next.toISOString()
  }
  let guard = 0
  while (next.getTime() <= nowMs && guard < 100000) {
    next = addTierInterval(next, tier)
    guard += 1
  }
  if (guard >= 100000) next = nextBoundaryForTier(tier, new Date(nowMs))
  return next.toISOString()
}

export function defaultQuotaTierConfig(tier: ProviderQuotaTierKey, now = new Date()): ProviderQuotaTierConfig {
  return { enabled: false, limitTokens: 0, nextResetAt: nextBoundaryForTier(tier, now).toISOString() }
}

export function defaultProviderQuotaConfig(now = new Date()): ProviderQuotaConfig {
  return {
    enabled: false,
    hourly: defaultQuotaTierConfig('hourly', now),
    weekly: defaultQuotaTierConfig('weekly', now),
    monthly: defaultQuotaTierConfig('monthly', now)
  }
}

function validIsoOrFallback(value: unknown, tier: ProviderQuotaTierKey, now: Date): string {
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) return new Date(ms).toISOString()
  }
  return nextBoundaryForTier(tier, now).toISOString()
}

/** Lenient normalization used for persisted data and backup import (never throws). */
export function normalizeProviderQuotaConfig(raw: unknown, now = new Date()): ProviderQuotaConfig {
  const base = defaultProviderQuotaConfig(now)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
  const obj = raw as Record<string, any>
  const tier = (key: ProviderQuotaTierKey): ProviderQuotaTierConfig => {
    const src = obj[key] && typeof obj[key] === 'object' && !Array.isArray(obj[key]) ? obj[key] : {}
    const limit = Number(src.limitTokens)
    return {
      enabled: src.enabled === true,
      limitTokens: Number.isFinite(limit) && limit > 0 ? Math.min(1e15, Math.floor(limit)) : 0,
      nextResetAt: validIsoOrFallback(src.nextResetAt, key, now)
    }
  }
  return {
    enabled: obj.enabled === true,
    hourly: tier('hourly'),
    weekly: tier('weekly'),
    monthly: tier('monthly')
  }
}

export function sanitizeProviderQuotaUsage(raw: unknown): Record<ProviderQuotaTierKey, number> {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, any>) : {}
  const out = { hourly: 0, weekly: 0, monthly: 0 }
  for (const key of PROVIDER_QUOTA_TIERS) {
    const n = Number(src[key])
    if (Number.isFinite(n) && n > 0) out[key] = Math.round(n * 100) / 100
  }
  return out
}
