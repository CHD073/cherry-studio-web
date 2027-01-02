import { useEffect, useMemo, useState } from 'react'
import { CircleAlert, Gauge, RefreshCw, Save } from 'lucide-react'
import type {
  ModelConfig,
  ProviderConfig,
  ProviderQuotaConfig,
  ProviderQuotaResponse,
  ProviderQuotaTierKey,
  ProviderQuotaView
} from '../../../shared/types'
import { PROVIDER_QUOTA_TIERS, QUOTA_MULTIPLIER_MAX, QUOTA_MULTIPLIER_MIN, QUOTA_TIER_LABELS } from '../../../shared/quota'
import { api, errorMessage } from '../../api'
import { formatNumber, formatTokens } from '../../utils'
import { Badge, Button, Input, Notice, Spinner, Switch, useToast } from '../../components/ui'

interface TierDraft {
  enabled: boolean
  limit: string
  nextResetAt: string
}

interface QuotaDraft {
  enabled: boolean
  hourly: TierDraft
  weekly: TierDraft
  monthly: TierDraft
}

const TIER_HINTS: Record<ProviderQuotaTierKey, string> = {
  hourly: '独立小时窗口',
  weekly: '包含小时额度',
  monthly: '包含周额度'
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function isoToLocalInput(iso: string): string {
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return ''
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function localInputToIso(value: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  return date.toISOString()
}

function draftFromConfig(config: ProviderQuotaConfig): QuotaDraft {
  const tier = (key: ProviderQuotaTierKey): TierDraft => ({
    enabled: config[key].enabled,
    limit: config[key].limitTokens ? String(config[key].limitTokens) : '',
    nextResetAt: isoToLocalInput(config[key].nextResetAt)
  })
  return {
    enabled: config.enabled,
    hourly: tier('hourly'),
    weekly: tier('weekly'),
    monthly: tier('monthly')
  }
}

function payloadFromDraft(draft: QuotaDraft): ProviderQuotaConfig {
  const tier = (key: ProviderQuotaTierKey) => {
    const item = draft[key]
    const limit = Number(item.limit)
    const limitTokens = item.enabled ? Math.floor(limit) : 0
    if (item.enabled && (!Number.isFinite(limit) || limit <= 0)) {
      throw new Error(`${QUOTA_TIER_LABELS[key]}额度上限需为大于 0 的整数`)
    }
    const nextResetAt = localInputToIso(item.nextResetAt)
    if (item.enabled && !nextResetAt) {
      throw new Error(`${QUOTA_TIER_LABELS[key]}下次重置时间不能为空`)
    }
    return {
      enabled: item.enabled,
      limitTokens,
      nextResetAt: nextResetAt || new Date().toISOString()
    }
  }
  return { enabled: draft.enabled, hourly: tier('hourly'), weekly: tier('weekly'), monthly: tier('monthly') }
}

function tierStatusLabel(key: ProviderQuotaTierKey): string {
  return `${QUOTA_TIER_LABELS[key]}额度`
}

export function ProviderQuotaPanel({
  providerId,
  models,
  onProviderUpdated,
  onSaved
}: {
  providerId: string
  models: ModelConfig[]
  onProviderUpdated?: (provider: ProviderConfig) => void
  onSaved?: () => void
}) {
  const { toast } = useToast()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [savingMultipliers, setSavingMultipliers] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState<ProviderQuotaView | null>(null)
  const [draft, setDraft] = useState<QuotaDraft | null>(null)
  const [multipliers, setMultipliers] = useState<Record<string, string>>({})

  const load = async () => {
    setLoading(true)
    setError('')
    try {
      const res: ProviderQuotaResponse = await api.getProviderQuota(providerId)
      setStatus(res.status)
      setDraft(draftFromConfig(res.quota))
      setMultipliers(Object.fromEntries(models.map((model) => [model.id, String(model.quotaMultiplier ?? 1)])))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerId])

  useEffect(() => {
    setMultipliers((prev) => {
      const next: Record<string, string> = {}
      for (const model of models) {
        next[model.id] = prev[model.id] ?? String(model.quotaMultiplier ?? 1)
      }
      return next
    })
  }, [models])

  const exhaustedBlock = useMemo(() => {
    if (!status?.exhausted || status.exhaustedTiers.length === 0) return ''
    const tier = status.exhaustedTiers[0]
    const view = status.tiers[tier]
    return `${tierStatusLabel(tier)}已用完（${formatNumber(view.usedTokens)} / ${formatNumber(view.limitTokens)} tokens），将在 ${new Date(view.nextResetAt).toLocaleString('zh-CN', { hour12: false })} 重置`
  }, [status])

  const changedModels = useMemo(
    () =>
      models.filter((model) => {
        const desired = Number(multipliers[model.id] ?? model.quotaMultiplier ?? 1)
        const current = Number(model.quotaMultiplier ?? 1)
        return Number.isFinite(desired) && Math.abs(desired - current) > 1e-9
      }),
    [models, multipliers]
  )

  const updateTier = (key: ProviderQuotaTierKey, partial: Partial<TierDraft>) => {
    setDraft((prev) => (prev ? { ...prev, [key]: { ...prev[key], ...partial } } : prev))
  }

  const handleSaveQuota = async () => {
    if (!draft || saving) return
    setSaving(true)
    setError('')
    try {
      const payload = payloadFromDraft(draft)
      const res = await api.updateProviderQuota(providerId, payload)
      setStatus(res.status)
      setDraft(draftFromConfig(res.quota))
      toast('额度设置已保存')
    } catch (err) {
      const message = errorMessage(err)
      setError(message)
      toast(message, 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleSetAllOne = () => {
    setMultipliers(Object.fromEntries(models.map((model) => [model.id, '1'])))
  }

  const handleSaveMultipliers = async () => {
    if (changedModels.length === 0 || savingMultipliers) return
    setSavingMultipliers(true)
    setError('')
    try {
      const nextMultipliers: Record<string, string> = { ...multipliers }
      let lastProvider: ProviderConfig | null = null
      for (const model of changedModels) {
        const raw = Number(multipliers[model.id] ?? 1)
        if (!Number.isFinite(raw) || raw < QUOTA_MULTIPLIER_MIN || raw > QUOTA_MULTIPLIER_MAX) {
          throw new Error(`模型「${model.id}」倍率需为 ${QUOTA_MULTIPLIER_MIN}–${QUOTA_MULTIPLIER_MAX} 之间的数字`)
        }
        const rounded = Math.round(raw * 100) / 100
        const res = await api.updateModel(providerId, { modelId: model.id, quotaMultiplier: rounded })
        if (res.provider) lastProvider = res.provider
        nextMultipliers[model.id] = String(rounded)
      }
      setMultipliers(nextMultipliers)
      if (lastProvider && onProviderUpdated) onProviderUpdated(lastProvider)
      toast(`已保存 ${changedModels.length} 个模型倍率`)
      onSaved?.()
    } catch (err) {
      const message = errorMessage(err)
      setError(message)
      toast(message, 'error')
    } finally {
      setSavingMultipliers(false)
    }
  }

  if (loading && !draft) {
    return (
      <div className="flex items-center justify-center gap-2 py-16 text-sm text-ink-2">
        <Spinner className="h-4 w-4 text-brand" /> 正在加载额度设置…
      </div>
    )
  }

  if (!draft) {
    return (
      <div className="pt-4">
        <Notice tone="err" icon={<CircleAlert className="h-4 w-4" />}>
          {error || '额度设置加载失败'}
          <button type="button" onClick={() => void load()} className="ml-2 font-medium underline">
            重试
          </button>
        </Notice>
      </div>
    )
  }

  return (
    <div className="space-y-4 pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
            <Gauge className="h-4 w-4 text-brand" />
            自定义额度与模型倍率
          </div>
          <div className="mt-0.5 text-xs leading-relaxed text-ink-3">
            额度按 Token 计量（实际消耗 = 总 Token × 模型倍率）；三层为嵌套关系：周额度包含小时已用，月额度包含周已用。同时启用时需满足 月 ≥ 周 ≥ 小时，任一启用层级耗尽即拦截调用并触发模型路由组自动熔断，重置后自动恢复。
          </div>
        </div>
        <Button variant="secondary" size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => void load()} loading={loading}>
          刷新额度
        </Button>
      </div>

      {error && (
        <Notice tone="err" icon={<CircleAlert className="h-4 w-4" />}>
          {error}
        </Notice>
      )}
      {status?.exhausted && (
        <Notice tone="err" icon={<CircleAlert className="h-4 w-4" />}>
          <span className="font-semibold">额度已用完：</span>
          {exhaustedBlock}。模型路由组中该提供商的成员会自动跳过，重置后恢复。
        </Notice>
      )}

      <div className="rounded-xl border border-line bg-surface-2/40 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-[13px] font-semibold text-ink">额度层级</div>
          <label className="inline-flex items-center gap-2 text-xs text-ink-2">
            <Switch
              checked={draft.enabled}
              onChange={(next) => setDraft((prev) => (prev ? { ...prev, enabled: next } : prev))}
              label="启用自定义额度"
            />
            {draft.enabled ? '启用自定义额度' : '未启用（不限制额度）'}
          </label>
        </div>

        <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-3">
          {PROVIDER_QUOTA_TIERS.map((key) => {
            const tierDraft = draft[key]
            const tierStatus = status?.tiers[key]
            const inputsDisabled = !draft.enabled || !tierDraft.enabled
            const activeStatus = Boolean(tierStatus?.enabled && draft.enabled)
            return (
              <div key={key} className="rounded-xl border border-line bg-surface p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
                      {tierStatusLabel(key)}
                      {tierStatus?.exhausted && <Badge tone="err">已用尽</Badge>}
                    </div>
                    <div className="mt-0.5 text-[11px] text-ink-3">{TIER_HINTS[key]}</div>
                  </div>
                  <Switch
                    checked={tierDraft.enabled}
                    disabled={!draft.enabled}
                    onChange={(next) => updateTier(key, { enabled: next })}
                    label={`启用${tierStatusLabel(key)}`}
                  />
                </div>

                <div className="mt-3 space-y-2.5">
                  <div>
                    <label className="text-[11.5px] font-medium text-ink-2" htmlFor={`quota-${providerId}-${key}-limit`}>
                      额度上限（Token）
                    </label>
                    <Input
                      id={`quota-${providerId}-${key}-limit`}
                      type="number"
                      min={1}
                      step={1}
                      inputSize="sm"
                      className="mt-1 font-mono"
                      value={tierDraft.limit}
                      disabled={inputsDisabled}
                      placeholder="例如 1000000"
                      onChange={(event) => updateTier(key, { limit: event.target.value })}
                    />
                  </div>
                  <div>
                    <label className="text-[11.5px] font-medium text-ink-2" htmlFor={`quota-${providerId}-${key}-reset`}>
                      下次重置时间
                    </label>
                    <Input
                      id={`quota-${providerId}-${key}-reset`}
                      type="datetime-local"
                      inputSize="sm"
                      className="mt-1"
                      value={tierDraft.nextResetAt}
                      disabled={inputsDisabled}
                      onChange={(event) => updateTier(key, { nextResetAt: event.target.value })}
                    />
                  </div>
                </div>

                {activeStatus && tierStatus && (
                  <div className="mt-3 space-y-1.5">
                    <div className="flex items-center justify-between gap-2 text-[11px] text-ink-3">
                      <span>当前周期已用</span>
                      <span className="font-mono text-ink-2">
                        {formatTokens(tierStatus.usedTokens)} / {formatTokens(tierStatus.limitTokens)}
                      </span>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full bg-surface-3">
                      <div
                        className={tierStatus.exhausted ? 'h-full rounded-full bg-err' : tierStatus.percent >= 80 ? 'h-full rounded-full bg-warn' : 'h-full rounded-full bg-brand'}
                        style={{ width: `${Math.min(100, Math.max(0, tierStatus.percent))}%` }}
                      />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px] text-ink-3">
                      <span>剩余 {formatNumber(tierStatus.remainingTokens)} tokens（{tierStatus.percent}%）</span>
                      <span>下次重置 {new Date(tierStatus.nextResetAt).toLocaleString('zh-CN', { hour12: false })}</span>
                    </div>
                  </div>
                )}
                {!activeStatus && (
                  <div className="mt-3 text-[11px] text-ink-3">该层级未启用；启用后按上限统计并从启用时开始计数。</div>
                )}
              </div>
            )
          })}
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button variant="primary" size="sm" icon={<Save className="h-3.5 w-3.5" />} loading={saving} onClick={() => void handleSaveQuota()}>
            保存额度设置
          </Button>
          <span className="text-[11px] text-ink-3">
            每次重置只清零对应层级并自动推进到下一个周期；重置下层不会减少上层已用量。
          </span>
        </div>
      </div>

      <div className="rounded-xl border border-line bg-surface-2/40 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-[13px] font-semibold text-ink">模型倍率</div>
            <div className="mt-0.5 text-xs text-ink-3">
              实际计入额度 = 总 Token × 模型倍率；默认 1，范围 {QUOTA_MULTIPLIER_MIN}–{QUOTA_MULTIPLIER_MAX}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="ghost" size="sm" onClick={handleSetAllOne} disabled={models.length === 0}>
              全部设为 1
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={<Save className="h-3.5 w-3.5" />}
              loading={savingMultipliers}
              disabled={changedModels.length === 0}
              onClick={() => void handleSaveMultipliers()}
            >
              保存倍率{changedModels.length > 0 ? `（${changedModels.length}）` : ''}
            </Button>
          </div>
        </div>

        {models.length === 0 ? (
          <div className="mt-3 rounded-lg border border-dashed border-line px-4 py-6 text-center text-xs text-ink-3">
            还没有模型，添加模型后即可设置倍率。
          </div>
        ) : (
          <div className="mt-3 space-y-1.5">
            {models.map((model) => (
              <div key={model.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface px-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12.5px] font-medium text-ink">{model.name || model.id}</div>
                  <div className="mt-0.5 truncate font-mono text-[10.5px] text-ink-3">{model.id}</div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <span className="text-[11px] text-ink-3">倍率</span>
                  <Input
                    type="number"
                    min={QUOTA_MULTIPLIER_MIN}
                    max={QUOTA_MULTIPLIER_MAX}
                    step={0.01}
                    inputSize="sm"
                    className="w-24 font-mono"
                    value={multipliers[model.id] ?? String(model.quotaMultiplier ?? 1)}
                    aria-label={`模型 ${model.name || model.id} 倍率`}
                    onChange={(event) => setMultipliers((prev) => ({ ...prev, [model.id]: event.target.value }))}
                  />
                  <span className="text-[11px] text-ink-3">×</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
