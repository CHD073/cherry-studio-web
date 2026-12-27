import { useCallback, useEffect, useMemo, useState } from 'react'
import { BarChart3, CircleAlert, Gauge, Plus, RefreshCw, Route, Save, Shuffle, Trash2 } from 'lucide-react'
import type { GatewayModel, RoutingState, UsageDashboard } from '../../shared/types'
import { api, errorMessage } from '../api'
import { cn, formatCacheHitRate, formatNumber, formatTokens } from '../utils'
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  Input,
  Notice,
  PageHeader,
  SectionTitle,
  Segmented,
  Select,
  Spinner,
  Switch,
  useToast
} from '../components/ui'

type RoutingTab = 'aliases' | 'policy' | 'pricing' | 'usage'

interface PricingRow {
  id?: string
  model: string
  inputPer1M: string
  outputPer1M: string
}

/**
 * Model routing & usage page: aliases, retry / fallback policy, model pricing and the cumulative
 * usage / cost dashboard (backed by the gateway log aggregator).
 */
export function RoutingPage() {
  const { toast } = useToast()
  const [routing, setRouting] = useState<RoutingState | null>(null)
  const [usage, setUsage] = useState<UsageDashboard | null>(null)
  const [models, setModels] = useState<GatewayModel[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [busy, setBusy] = useState('')
  const [tab, setTab] = useState<RoutingTab>('aliases')

  // Alias form
  const [aliasName, setAliasName] = useState('')
  const [aliasTarget, setAliasTarget] = useState('')
  const [addingAlias, setAddingAlias] = useState(false)

  // Retry / fallback form
  const [retries, setRetries] = useState('0')
  const [fallbackEnabled, setFallbackEnabled] = useState(false)
  const [fallbackModels, setFallbackModels] = useState<string[]>([])
  const [savingPolicy, setSavingPolicy] = useState(false)

  // Pricing form
  const [currency, setCurrency] = useState('USD')
  const [pricingRows, setPricingRows] = useState<PricingRow[]>([])
  const [savingPricing, setSavingPricing] = useState(false)

  const applyRouting = useCallback((next: RoutingState) => {
    setRouting(next)
    setRetries(String(next.settings.retries))
    setFallbackEnabled(next.settings.fallbackEnabled)
    setFallbackModels([...next.settings.fallbackModels])
    setCurrency(next.settings.pricingCurrency || 'USD')
    setPricingRows(
      next.settings.pricing.map((item) => ({
        id: item.id,
        model: item.model,
        inputPer1M: String(item.inputPer1M),
        outputPer1M: String(item.outputPer1M)
      }))
    )
  }, [])

  const load = useCallback(
    async (silent = false) => {
      if (!silent) {
        setLoading(true)
        setLoadError('')
      }
      try {
        const [routingRes, usageRes, gatewayRes] = await Promise.all([api.getRouting(), api.getUsage(), api.getGateway().catch(() => null)])
        applyRouting(routingRes)
        setUsage(usageRes)
        if (gatewayRes) {
          setModels(gatewayRes.models)
          // Legacy fallback entries pointing at raw real models are dropped locally; only exposed single models can be fallbacks.
          const exposedSingle = new Set(gatewayRes.models.filter((model) => model.providerId !== 'model-group').map((model) => model.qualified))
          setFallbackModels((prev) => prev.filter((ref) => exposedSingle.has(ref)))
        }
        setAliasTarget((prev) => prev || gatewayRes?.models[0]?.qualified || '')
      } catch (error) {
        if (!silent) setLoadError(errorMessage(error))
      } finally {
        if (!silent) setLoading(false)
      }
    },
    [applyRouting]
  )

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (!aliasTarget && models.length > 0) setAliasTarget(models[0].qualified)
  }, [models, aliasTarget])

  const refreshUsage = async () => {
    try {
      setUsage(await api.getUsage())
    } catch {
      // usage refresh is best-effort
    }
  }

  const addAlias = async () => {
    if (!aliasName.trim() || !aliasTarget || addingAlias) return
    setAddingAlias(true)
    try {
      const res = await api.createAlias({ alias: aliasName.trim(), target: aliasTarget })
      applyRouting(res)
      setAliasName('')
      toast(`已创建别名「${aliasName.trim()}」→ ${aliasTarget}`)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setAddingAlias(false)
    }
  }

  const removeAlias = async (id: string, alias: string) => {
    setBusy(`alias:${id}`)
    try {
      applyRouting(await api.deleteAlias(id))
      toast(`已删除别名「${alias}」`)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setBusy('')
    }
  }

  const toggleFallbackModel = (ref: string) => {
    setFallbackModels((prev) =>
      prev.includes(ref) ? prev.filter((item) => item !== ref) : prev.length >= 10 ? prev : [...prev, ref]
    )
  }

  const savePolicy = async () => {
    setSavingPolicy(true)
    try {
      const res = await api.updateRouting({ retries: Number(retries), fallbackEnabled, fallbackModels })
      applyRouting(res)
      toast('重试与回退策略已保存')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setSavingPolicy(false)
    }
  }

  const updatePricingRow = (index: number, patch: Partial<PricingRow>) => {
    setPricingRows((prev) => prev.map((row, rowIndex) => (rowIndex === index ? { ...row, ...patch } : row)))
  }

  const savePricing = async () => {
    setSavingPricing(true)
    try {
      const res = await api.updateRouting({
        pricingCurrency: currency.trim() || 'USD',
        pricing: pricingRows
          .filter((row) => row.model.trim())
          .map((row) => ({
            ...(row.id ? { id: row.id } : {}),
            model: row.model.trim(),
            inputPer1M: Number(row.inputPer1M) || 0,
            outputPer1M: Number(row.outputPer1M) || 0
          }))
      })
      applyRouting(res)
      await refreshUsage()
      toast('模型单价已保存，费用看板已更新')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setSavingPricing(false)
    }
  }

  const successRate = usage && usage.totals.requests > 0 ? Math.round((usage.totals.successRequests / usage.totals.requests) * 1000) / 10 : null
  const singleModels = useMemo(() => models.filter((model) => model.providerId !== 'model-group'), [models])
  const groupModels = useMemo(() => models.filter((model) => model.providerId === 'model-group'), [models])
  const aliasTargets = useMemo(() => [...singleModels, ...groupModels], [singleModels, groupModels])

  const aliasDirty =
    Boolean(routing) &&
    (Number(retries) !== routing?.settings.retries ||
      fallbackEnabled !== routing?.settings.fallbackEnabled ||
      fallbackModels.join(',') !== routing?.settings.fallbackModels.join(','))

  return (
    <div>
      <PageHeader
        title="路由与用量"
        description="模型别名、重试与回退、模型单价和用量费用看板。四类配置分标签展示，按需切换。"
        actions={
          <Button
            variant="ghost"
            size="sm"
            icon={<RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />}
            onClick={() => void load()}
            disabled={loading}
          >
            刷新
          </Button>
        }
      />

      {loading && !routing ? (
        <Card className="flex flex-col items-center justify-center gap-3 py-20">
          <Spinner className="h-6 w-6 text-brand" />
          <div className="text-sm text-ink-2">正在载入路由与用量数据…</div>
        </Card>
      ) : !routing && loadError ? (
        <Card className="flex flex-col items-center justify-center gap-3 py-16 text-center">
          <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-err-soft text-err">
            <CircleAlert className="h-6 w-6" />
          </span>
          <div className="text-base font-semibold text-ink">加载失败</div>
          <div className="max-w-md text-[13px] leading-relaxed text-ink-2">{loadError}</div>
          <Button variant="primary" size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => void load()}>
            重试
          </Button>
        </Card>
      ) : routing ? (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Segmented<RoutingTab>
              value={tab}
              onChange={setTab}
              options={[
                { value: 'aliases', label: '模型别名', icon: <Route className="h-3.5 w-3.5" />, count: routing.aliases.length },
                { value: 'policy', label: '重试与回退', icon: <Shuffle className="h-3.5 w-3.5" /> },
                { value: 'pricing', label: '模型单价', icon: <Gauge className="h-3.5 w-3.5" />, count: pricingRows.length },
                { value: 'usage', label: '用量与费用', icon: <BarChart3 className="h-3.5 w-3.5" /> }
              ]}
            />
            <div className="hidden items-center gap-1.5 text-xs text-ink-3 sm:flex">
              {tab === 'aliases' && '别名可指向对外单模型或模型组'}
              {tab === 'policy' && '408 / 429 / 5xx / 网络错误才会重试与回退'}
              {tab === 'pricing' && '单价仅用于看板估算，不参与计费'}
              {tab === 'usage' && '累计所有 /v1 网关请求'}
            </div>
          </div>

          {tab === 'aliases' && (
          <Card>
            <SectionTitle
              icon={<Route className="h-4 w-4" />}
              title={`模型别名（${routing.aliases.length}）`}
              subtitle="别名优先于对外模型名解析；目标必须是已发布的对外单模型或已启用的模型组（同名时模型组优先），不能指向另一个别名。别名不能与对外模型、模型组重名。客户端可继续使用 Claude 官方模型名，由别名映射到对外模型或模型组。"
            />
            <div className="mt-4 flex flex-col gap-2.5 rounded-xl border border-line bg-surface-2/40 p-3.5 lg:flex-row lg:items-end">
              <Field label="别名（客户端请求的 model）" htmlFor="alias-name" className="min-w-0 flex-1">
                <Input
                  id="alias-name"
                  value={aliasName}
                  onChange={(event) => setAliasName(event.target.value)}
                  placeholder="例如：claude-sonnet-4-5-20250929"
                  spellCheck={false}
                  className="font-mono"
                  maxLength={80}
                />
              </Field>
              <Field label="目标（对外单模型或模型组）" htmlFor="alias-target" className="lg:w-80">
                <Select id="alias-target" value={aliasTarget} onChange={(event) => setAliasTarget(event.target.value)} disabled={aliasTargets.length === 0}>
                  {!aliasTarget && <option value="">请选择对外模型或模型组</option>}
                  {singleModels.length > 0 && (
                    <optgroup label="对外单模型">
                      {singleModels.map((model) => (
                        <option key={model.qualified} value={model.qualified}>
                          {model.name}（{model.providerName}）
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {groupModels.length > 0 && (
                    <optgroup label="模型组">
                      {groupModels.map((model) => (
                        <option key={model.qualified} value={model.qualified}>
                          {model.id}（模型组）
                        </option>
                      ))}
                    </optgroup>
                  )}
                </Select>
              </Field>
              <Button
                variant="primary"
                size="md"
                icon={<Plus className="h-4 w-4" />}
                onClick={() => void addAlias()}
                loading={addingAlias}
                disabled={!aliasName.trim() || !aliasTarget || aliasTargets.length === 0}
              >
                添加别名
              </Button>
            </div>
            {routing.aliases.length === 0 ? (
              <p className="mt-3 text-xs text-ink-3">
                还没有模型别名。{aliasTargets.length === 0 ? '请先到「对外模型」添加对外单模型或模型组。' : ''}
              </p>
            ) : (
              <ul className="mt-3 divide-y divide-line overflow-hidden rounded-xl border border-line">
                {routing.aliases.map((item) => (
                  <li key={item.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3.5 py-2.5 text-xs">
                    <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11.5px] text-ink">{item.alias}</code>
                    <span className="text-ink-3">→</span>
                    <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11.5px] text-ink-2">{item.target}</code>
                    <Button
                      variant="danger-ghost"
                      size="icon-sm"
                      icon={<Trash2 className="h-3.5 w-3.5" />}
                      onClick={() => void removeAlias(item.id, item.alias)}
                      loading={busy === `alias:${item.id}`}
                      title="删除别名"
                      aria-label={`删除别名 ${item.alias}`}
                      className="ml-auto"
                    />
                  </li>
                ))}
              </ul>
            )}
          </Card>
          )}

          {tab === 'policy' && (
            <Card>
              <SectionTitle
                icon={<Shuffle className="h-4 w-4" />}
                title="重试与回退"
                subtitle="只有可重试错误（408 / 429 / 5xx / 网络错误）才会重试同一模型；重试耗尽后按顺序尝试回退模型（仅可选择对外单模型，模型组自带成员故障转移）。400 / 401 / 404 等不重试、不回退；主模型解析失败也不会回退。"
              />
              <div className="mt-4 space-y-3.5">
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="每个模型的最大重试次数" htmlFor="routing-retries" hint="0-5 次；两次尝试之间有短暂退避">
                    <Select id="routing-retries" value={retries} onChange={(event) => setRetries(event.target.value)}>
                      {['0', '1', '2', '3', '4', '5'].map((value) => (
                        <option key={value} value={value}>
                          {value} 次
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <div className="flex items-start justify-between gap-3 rounded-xl border border-line bg-surface-2/50 px-3.5 py-3">
                    <div className="min-w-0">
                      <div className="text-[13px] font-medium text-ink">启用回退模型</div>
                      <p className="mt-0.5 text-[11.5px] leading-relaxed text-ink-3">开启后按下方顺序尝试，最多 10 个；日志会记录 fallbackUsed 与实际使用的模型。</p>
                    </div>
                    <Switch checked={fallbackEnabled} onChange={setFallbackEnabled} label="启用回退模型" />
                  </div>
                </div>
                <Field label="回退顺序（点击选择）" hint="按选择顺序依次尝试；再次点击取消。仅列出已发布的对外单模型；模型组请使用自身的成员故障转移。">
                  {singleModels.length === 0 ? (
                    <p className="text-xs text-ink-3">当前没有已发布的对外单模型，请先到「对外模型」添加。</p>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {singleModels.map((model) => {
                        const index = fallbackModels.indexOf(model.qualified)
                        const selected = index >= 0
                        return (
                          <button
                            key={model.qualified}
                            type="button"
                            onClick={() => toggleFallbackModel(model.qualified)}
                            className={cn(
                              'inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11.5px] transition-colors',
                              selected ? 'border-brand/35 bg-brand-soft text-brand' : 'border-line bg-surface-2 text-ink-2 hover:border-line-strong hover:text-ink'
                            )}
                            title={model.qualified}
                          >
                            {selected && <span className="rounded bg-brand px-1 text-[10px] font-semibold text-white dark:text-[#22090d]">{index + 1}</span>}
                            <span className="max-w-44 truncate">{model.name}</span>
                            <span className="max-w-32 truncate font-mono text-[10.5px] opacity-60">{model.providerName}</span>
                          </button>
                        )
                      })}
                    </div>
                  )}
                </Field>
                {fallbackModels.length > 0 && (
                  <div className="rounded-xl border border-line bg-surface-2/50 px-3 py-2 text-[11.5px] text-ink-2">
                    回退顺序：{fallbackModels.map((ref, index) => `${index + 1}. ${ref}`).join(' → ')}
                  </div>
                )}
                <div className="flex items-center gap-2">
                  <Button variant="primary" size="sm" icon={<Save className="h-3.5 w-3.5" />} onClick={() => void savePolicy()} loading={savingPolicy} disabled={!aliasDirty}>
                    {aliasDirty ? '保存重试与回退策略' : '策略已保存'}
                  </Button>
                  {aliasDirty && <span className="text-[11px] text-ink-3">有未保存的修改</span>}
                </div>
                </div>
            </Card>
          )}

          {tab === 'pricing' && (
            <Card>
              <SectionTitle
                icon={<Gauge className="h-4 w-4" />}
                title="模型单价"
                subtitle="用于估算费用：按模型累计的输入 / 输出 Token × 每百万 Token 单价。模型可填短 ID 或 providerId:modelId（短 ID 会匹配同名的所有供应商）。单价只是看板估算，不参与计费。"
              />
              <div className="mt-4 space-y-3">
                <div className="flex items-end gap-3">
                  <Field label="货币单位" htmlFor="routing-currency" className="w-28">
                    <Input id="routing-currency" value={currency} onChange={(event) => setCurrency(event.target.value)} maxLength={12} placeholder="USD" />
                  </Field>
                  <span className="pb-2.5 text-[11.5px] text-ink-3">仅作为费用展示后缀（如 USD、CNY、¥）</span>
                </div>
                {pricingRows.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-line bg-surface-2/40 px-3.5 py-3 text-xs text-ink-3">还没有单价配置，费用看板显示为 0。点击下方按钮为常用模型添加单价。</p>
                ) : (
                  <ul className="space-y-2">
                    {pricingRows.map((row, index) => (
                      <li key={row.id || `new-${index}`} className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,0.8fr)_minmax(0,0.8fr)_auto] items-end gap-2">
                        <Field label={index === 0 ? '模型' : undefined} htmlFor={`pricing-model-${index}`}>
                          <Input
                            id={`pricing-model-${index}`}
                            value={row.model}
                            onChange={(event) => updatePricingRow(index, { model: event.target.value })}
                            placeholder="mock-chat 或 providerId:modelId"
                            className="font-mono text-[12px]"
                            list="routing-model-options"
                          />
                        </Field>
                        <Field label={index === 0 ? '输入 / 1M' : undefined} htmlFor={`pricing-in-${index}`}>
                          <Input
                            id={`pricing-in-${index}`}
                            type="number"
                            min={0}
                            step="0.01"
                            value={row.inputPer1M}
                            onChange={(event) => updatePricingRow(index, { inputPer1M: event.target.value })}
                            className="font-mono text-[12px]"
                          />
                        </Field>
                        <Field label={index === 0 ? '输出 / 1M' : undefined} htmlFor={`pricing-out-${index}`}>
                          <Input
                            id={`pricing-out-${index}`}
                            type="number"
                            min={0}
                            step="0.01"
                            value={row.outputPer1M}
                            onChange={(event) => updatePricingRow(index, { outputPer1M: event.target.value })}
                            className="font-mono text-[12px]"
                          />
                        </Field>
                        <Button
                          variant="danger-ghost"
                          size="icon-sm"
                          icon={<Trash2 className="h-3.5 w-3.5" />}
                          onClick={() => setPricingRows((prev) => prev.filter((_, rowIndex) => rowIndex !== index))}
                          title="删除这条单价"
                          aria-label={`删除第 ${index + 1} 条模型单价`}
                        />
                      </li>
                    ))}
                  </ul>
                )}
                <datalist id="routing-model-options">
                  {models.map((model) => (
                    <option key={model.qualified} value={model.qualified} />
                  ))}
                </datalist>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<Plus className="h-4 w-4" />}
                    onClick={() => setPricingRows((prev) => [...prev, { model: '', inputPer1M: '0', outputPer1M: '0' }])}
                    disabled={pricingRows.length >= 200}
                  >
                    添加单价
                  </Button>
                  <Button variant="primary" size="sm" icon={<Save className="h-3.5 w-3.5" />} onClick={() => void savePricing()} loading={savingPricing}>
                    保存单价
                  </Button>
                </div>
              </div>
            </Card>
          )}

          {tab === 'usage' && (
          <>
          <Card>
            <SectionTitle
              icon={<BarChart3 className="h-4 w-4" />}
              title="用量看板"
              subtitle="累计所有 /v1 网关请求（对话、Anthropic Messages、Responses、Embeddings、图像、语音、Rerank 等）：请求数、成功率、Token 用量（K / M / B）、缓存命中率与按单价估算的费用；按本地日期归档，保留最近 90 天。"
              actions={
                <Button variant="ghost" size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => void refreshUsage()}>
                  刷新用量
                </Button>
              }
            />
            {usage && (
              <>
                <div className="mt-4 grid grid-cols-2 gap-3 xl:grid-cols-5">
                  <UsageTile label="总请求数" value={formatNumber(usage.totals.requests)} hint={`成功 ${formatNumber(usage.totals.successRequests)} 次`} />
                  <UsageTile label="成功率" value={successRate === null ? '—' : `${successRate}%`} hint={usage.totals.requests === 0 ? '暂无请求' : `${usage.totals.requests - usage.totals.successRequests} 次失败`} />
                  <UsageTile
                    label="Token 用量"
                    value={formatTokens(usage.totals.promptTokens + usage.totals.completionTokens)}
                    hint={`输入 ${formatTokens(usage.totals.promptTokens)} · 输出 ${formatTokens(usage.totals.completionTokens)}`}
                  />
                  <UsageTile
                    label="缓存命中率"
                    value={formatCacheHitRate(usage.totals.cachedTokens, usage.totals.promptTokens)}
                    hint={`缓存命中 ${formatTokens(usage.totals.cachedTokens)} / 输入 ${formatTokens(usage.totals.promptTokens)}`}
                  />
                  <UsageTile label="估算费用" value={`${usage.cost.toFixed(4)} ${usage.currency}`} hint={routing.settings.pricing.length === 0 ? '未配置单价' : `按 ${routing.settings.pricing.length} 条单价估算`} />
                </div>

                <div className="mt-4 grid items-start gap-4 xl:grid-cols-[minmax(0,1.35fr)_minmax(0,0.65fr)]">
                  <div>
                    <div className="mb-2 text-[13px] font-semibold text-ink">按模型</div>
                    {usage.byModel.length === 0 ? (
                      <EmptyState compact className="border-dashed" icon={<Gauge className="h-5 w-5" />} title="还没有调用记录" description="通过 /v1 网关或 Playground 发起一次请求后，这里就会出现按模型聚合的用量。" />
                    ) : (
                      <div className="overflow-x-auto rounded-xl border border-line">
                        <table className="w-full min-w-[620px] border-collapse text-left text-xs">
                          <thead className="bg-surface-2 text-[11px] text-ink-3">
                            <tr className="border-b border-line">
                              <th className="px-3.5 py-2 font-semibold">模型</th>
                              <th className="px-3 py-2 text-right font-semibold">请求</th>
                              <th className="px-3 py-2 text-right font-semibold">输入 Token</th>
                              <th className="px-3 py-2 text-right font-semibold">输出 Token</th>
                              <th className="px-3 py-2 text-right font-semibold">缓存命中</th>
                              <th className="px-3.5 py-2 text-right font-semibold">费用（{usage.currency}）</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-line">
                            {usage.byModel.map((item) => (
                              <tr key={item.model} className="hover:bg-surface-2/60">
                                <td className="px-3.5 py-2.5">
                                  <div className="break-all font-mono text-[11.5px] font-medium text-ink">{item.modelId || item.model}</div>
                                  <div className="mt-0.5 truncate text-[10.5px] text-ink-3">{item.providerId || item.model}</div>
                                </td>
                                <td className="px-3 py-2.5 text-right font-mono text-[11.5px] text-ink-2">
                                  {formatNumber(item.requests)}
                                  <span className="ml-1 text-[10px] text-ink-3">（失败 {item.requests - item.successRequests}）</span>
                                </td>
                                <td className="px-3 py-2.5 text-right font-mono text-[11.5px] text-ink-2" title={`${formatNumber(item.promptTokens)} tokens`}>
                                  {formatTokens(item.promptTokens)}
                                </td>
                                <td className="px-3 py-2.5 text-right font-mono text-[11.5px] text-ink-2" title={`${formatNumber(item.completionTokens)} tokens`}>
                                  {formatTokens(item.completionTokens)}
                                </td>
                                <td
                                  className="px-3 py-2.5 text-right font-mono text-[11.5px] text-ink-2"
                                  title={`缓存命中 ${formatNumber(item.cachedTokens || 0)} / 输入 ${formatNumber(item.promptTokens)} tokens`}
                                >
                                  {formatCacheHitRate(item.cachedTokens, item.promptTokens)}
                                  {(item.cachedTokens || 0) > 0 && <span className="ml-1 text-[10px] text-ink-3">{formatTokens(item.cachedTokens)}</span>}
                                </td>
                                <td className="px-3.5 py-2.5 text-right font-mono text-[11.5px] font-medium text-ink">{item.cost > 0 ? item.cost.toFixed(4) : '—'}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                  <div>
                    <div className="mb-2 text-[13px] font-semibold text-ink">按日（最近 {Math.min(usage.byDay.length, 14)} 天）</div>
                    {usage.byDay.length === 0 ? (
                      <EmptyState compact className="border-dashed" icon={<Gauge className="h-5 w-5" />} title="暂无按日统计" description="用量会按服务器本地日期累计。" />
                    ) : (
                      <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line">
                        {usage.byDay.slice(-14).reverse().map((item) => (
                          <li key={item.day} className="flex items-center gap-2 px-3.5 py-2 text-xs">
                            <span className="font-mono text-[11.5px] text-ink-2">{item.day}</span>
                            <span className="ml-auto text-right text-[11px] text-ink-3" title={`输入 ${formatNumber(item.promptTokens)} · 输出 ${formatNumber(item.completionTokens)} · 缓存命中 ${formatNumber(item.cachedTokens || 0)} tokens`}>
                              {formatNumber(item.requests)} 次 · {formatTokens(item.promptTokens + item.completionTokens)} tokens
                              {item.promptTokens > 0 ? ` · 缓存 ${formatCacheHitRate(item.cachedTokens, item.promptTokens)}` : ''}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              </>
            )}
          </Card>

          <div className="flex items-start gap-2 rounded-xl border border-line bg-surface-2/60 px-3.5 py-3 text-xs leading-relaxed text-ink-3">
            <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              累计用量保存在 data/db.json 中，升级前产生的历史请求不会回填；缓存命中数来自上游返回的 usage（OpenAI / DeepSeek 的 prompt_tokens_details.cached_tokens 或 prompt_cache_hit_tokens、Anthropic 的 cache_read_input_tokens、Gemini 的 cachedContentTokenCount），缓存命中率 = 缓存命中 Token ÷ 输入 Token，历史请求按 0 计算。图像 / 语音 / Rerank 等请求没有 Token 用量，只计入请求数。重试与回退会增加上游调用次数，但日志与用量仍只记一次客户端请求。
            </span>
          </div>
          </>
          )}
        </div>
      ) : null}
    </div>
  )
}

function UsageTile({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="rounded-xl border border-line bg-surface-2/50 px-3.5 py-3">
      <div className="text-[11px] font-medium text-ink-3">{label}</div>
      <div className="mt-1 text-xl font-semibold tracking-tight text-ink">{value}</div>
      <div className="mt-0.5 truncate text-[11px] text-ink-3">{hint}</div>
    </div>
  )
}