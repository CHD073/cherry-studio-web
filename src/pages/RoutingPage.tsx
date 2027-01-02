import { useRefreshOnRouteActive } from '../hooks/useRefreshOnRouteActive'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { BarChart3, Gauge, Plus, RefreshCw, Route, Save, Shuffle, Trash2 } from 'lucide-react'
import type { GatewayModel, RoutingState } from '../../shared/types'
import { api, errorMessage } from '../api'
import { cn } from '../utils'
import {
  Button,
  Card,
  Disclosure,
  Field,
  Input,
  PageHeader,
  PageState,
  SectionTitle,
  Select,
  Switch,
  Tabs,
  useToast
} from '../components/ui'

type RoutingTab = 'aliases' | 'policy' | 'pricing'

interface PricingRow {
  id?: string
  model: string
  inputPer1M: string
  outputPer1M: string
}

function initialRoutingTab(): RoutingTab {
  if (typeof window === 'undefined') return 'aliases'
  const hash = window.location.hash
  const queryIndex = hash.indexOf('?')
  if (queryIndex >= 0) {
    const tabParam = new URLSearchParams(hash.slice(queryIndex + 1)).get('tab')
    if (tabParam === 'policy' || tabParam === 'pricing' || tabParam === 'aliases') return tabParam
  }
  return 'aliases'
}

/**
 * Focused Model Routing & Pricing page:
 * aliases, global retry/fallback policy, and reference model pricing.
 * (Usage analytics now lives on its own first-class UsagePage.)
 */
export function RoutingPage({ onOpenUsage }: { onOpenUsage?: () => void } = {}) {
  const { toast } = useToast()
  const [routing, setRouting] = useState<RoutingState | null>(null)
  const [models, setModels] = useState<GatewayModel[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [busy, setBusy] = useState('')
  const [tab, setTab] = useState<RoutingTab>(() => initialRoutingTab())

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
        const [routingRes, gatewayRes] = await Promise.all([api.getRouting(), api.getGateway().catch(() => null)])
        applyRouting(routingRes)
        if (gatewayRes) {
          setModels(gatewayRes.models)
          const exposedSingle = new Set(
            gatewayRes.models.filter((model) => model.providerId !== 'model-group').map((model) => model.qualified)
          )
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

  useRefreshOnRouteActive('routing', () => {
    void load(true)
  })

  useEffect(() => {
    if (!aliasTarget && models.length > 0) setAliasTarget(models[0].qualified)
  }, [models, aliasTarget])

  useEffect(() => {
    const handleHash = () => setTab(initialRoutingTab())
    window.addEventListener('hashchange', handleHash)
    return () => window.removeEventListener('hashchange', handleHash)
  }, [])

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
      toast('模型单价已保存')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setSavingPricing(false)
    }
  }

  const singleModels = useMemo(() => models.filter((model) => model.providerId !== 'model-group'), [models])
  const groupModels = useMemo(() => models.filter((model) => model.providerId === 'model-group'), [models])
  const aliasTargets = useMemo(() => [...singleModels, ...groupModels], [singleModels, groupModels])

  const policyDirty =
    Boolean(routing) &&
    (Number(retries) !== routing?.settings.retries ||
      fallbackEnabled !== routing?.settings.fallbackEnabled ||
      fallbackModels.join(',') !== routing?.settings.fallbackModels.join(','))

  return (
    <div>
      <PageHeader
        eyebrow="模型与网关"
        title="路由与单价"
        description="管理模型别名映射、全局重试与回退策略，以及用量看板的费用参考单价。"
        actions={
          <>
            {onOpenUsage && (
              <Button variant="secondary" size="sm" icon={<BarChart3 className="h-3.5 w-3.5" />} onClick={onOpenUsage}>
                用量统计
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              icon={<RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />}
              onClick={() => void load()}
              disabled={loading}
            >
              刷新
            </Button>
          </>
        }
      />

      {loading && !routing ? (
        <PageState kind="loading" message="正在载入路由与单价配置…" />
      ) : !routing && loadError ? (
        <PageState kind="error" message={loadError} onRetry={() => void load()} />
      ) : routing ? (
        <div className="space-y-5">
          <Tabs<RoutingTab>
            value={tab}
            onChange={setTab}
            options={[
              { value: 'aliases', label: '模型别名', icon: <Route className="h-3.5 w-3.5" />, count: routing.aliases.length },
              { value: 'policy', label: '重试与回退', icon: <Shuffle className="h-3.5 w-3.5" />, dot: policyDirty },
              { value: 'pricing', label: '模型单价', icon: <Gauge className="h-3.5 w-3.5" />, count: pricingRows.length }
            ]}
            extra={
              tab === 'aliases'
                ? '别名优先于模型名称解析'
                : tab === 'policy'
                  ? '仅对 408 / 429 / 5xx / 网络错误触发'
                  : '仅用于用量统计费用估算'
            }
          />

          {tab === 'aliases' && (
            <div className="space-y-4">
              <Card>
                <SectionTitle
                  icon={<Route className="h-4 w-4" />}
                  title={`模型别名（${routing.aliases.length}）`}
                  subtitle="将客户端请求的模型名映射到已开启「对外显示」的单模型或模型路由组。"
                />
                <div className="mt-4 flex flex-col gap-3 rounded-xl border border-line bg-surface-2/50 p-4 lg:flex-row lg:items-end">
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
                  <Field label="目标（单模型或模型路由组）" htmlFor="alias-target" className="lg:w-80">
                    <Select
                      id="alias-target"
                      value={aliasTarget}
                      onChange={(event) => setAliasTarget(event.target.value)}
                      disabled={aliasTargets.length === 0}
                    >
                      {!aliasTarget && <option value="">请选择单模型或模型路由组</option>}
                      {singleModels.length > 0 && (
                        <optgroup label="对外显示模型">
                          {singleModels.map((model) => (
                            <option key={model.qualified} value={model.qualified}>
                              {model.id}（{model.providerName}）
                            </option>
                          ))}
                        </optgroup>
                      )}
                      {groupModels.length > 0 && (
                        <optgroup label="模型路由组">
                          {groupModels.map((model) => (
                            <option key={model.qualified} value={model.qualified}>
                              {model.id}（模型路由组）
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
                  <p className="mt-4 text-xs text-ink-3">
                    还没有模型别名。{aliasTargets.length === 0 ? '请先在「模型服务」中开启模型的对外显示，或创建「模型路由组」。' : ''}
                  </p>
                ) : (
                  <ul className="mt-4 divide-y divide-line overflow-hidden rounded-xl border border-line">
                    {routing.aliases.map((item) => (
                      <li key={item.id} className="flex flex-wrap items-center gap-x-2.5 gap-y-1 px-4 py-3 text-[13px]">
                        <code className="rounded bg-surface-3 px-2 py-0.5 font-mono text-xs text-ink">{item.alias}</code>
                        <span className="text-ink-3">→</span>
                        <code className="rounded bg-surface-2 px-2 py-0.5 font-mono text-xs text-ink-2">{item.target}</code>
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

              <Disclosure title="别名命名与解析规则">
                别名支持中文、字母、数字与单个空格（≤ 80 字符，不含冒号或连续空格）。别名优先于单模型名解析，不能与模型路由组重名，也不能指向另一个别名。
              </Disclosure>
            </div>
          )}

          {tab === 'policy' && (
            <div className="space-y-4">
              <Card>
                <SectionTitle
                  icon={<Shuffle className="h-4 w-4" />}
                  title="全局重试与回退"
                  subtitle="遇到上游超时、限流或 5xx 时自动重试同一模型，耗尽后按顺序回退到备用单模型。"
                />
                <div className="mt-4 space-y-4">
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <Field label="单模型最大重试次数" htmlFor="routing-retries" hint="0–5 次，两次尝试之间有短暂退避">
                      <Select id="routing-retries" value={retries} onChange={(event) => setRetries(event.target.value)}>
                        {['0', '1', '2', '3', '4', '5'].map((value) => (
                          <option key={value} value={value}>
                            {value} 次
                          </option>
                        ))}
                      </Select>
                    </Field>
                    <div className="flex items-start justify-between gap-3 rounded-xl border border-line bg-surface-2/50 px-4 py-3">
                      <div className="min-w-0">
                        <div className="text-[13px] font-medium text-ink">启用回退模型</div>
                        <p className="mt-0.5 text-xs leading-relaxed text-ink-3">最多选择 10 个对外显示的模型，按顺序依次尝试。</p>
                      </div>
                      <Switch checked={fallbackEnabled} onChange={setFallbackEnabled} label="启用回退模型" />
                    </div>
                  </div>

                  <Field label="回退顺序（点击选择或取消）" hint="模型路由组自带成员故障转移，这里仅列出已开启「对外显示」的单模型。">
                    {singleModels.length === 0 ? (
                      <p className="text-xs text-ink-3">当前没有对外显示的单模型，请先在「模型服务」中打开模型的「对外显示」开关。</p>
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
                                'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition-colors',
                                selected
                                  ? 'border-brand/40 bg-brand-soft font-medium text-brand'
                                  : 'border-line bg-surface-2 text-ink-2 hover:border-line-strong hover:text-ink'
                              )}
                              title={model.qualified}
                            >
                              {selected && (
                                <span className="rounded bg-brand px-1 text-[10.5px] font-semibold text-white dark:text-[#22090d]">
                                  {index + 1}
                                </span>
                              )}
                              <span className="max-w-44 truncate">{model.name}</span>
                              <span className="max-w-32 truncate font-mono text-[11px] opacity-70">{model.providerName}</span>
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </Field>

                  {fallbackModels.length > 0 && (
                    <div className="rounded-xl border border-line bg-surface-2/50 px-3.5 py-2.5 text-xs text-ink-2">
                      当前回退链路：{fallbackModels.map((ref, index) => `${index + 1}. ${ref}`).join(' → ')}
                    </div>
                  )}

                  <div className="flex items-center gap-2.5 pt-1">
                    <Button
                      variant="primary"
                      size="sm"
                      icon={<Save className="h-3.5 w-3.5" />}
                      onClick={() => void savePolicy()}
                      loading={savingPolicy}
                      disabled={!policyDirty}
                    >
                      {policyDirty ? '保存重试与回退策略' : '策略已保存'}
                    </Button>
                    {policyDirty && <span className="text-xs text-warn">有未保存的修改</span>}
                  </div>
                </div>
              </Card>

              <Disclosure title="哪些错误会触发重试与回退？">
                仅 408 / 429 / 5xx 及网络连接错误会触发重试和回退；400 / 401 / 404 等请求参数或鉴权错误不会重试也不会回退。日志会记录实际使用的模型与是否发生回退。
              </Disclosure>
            </div>
          )}

          {tab === 'pricing' && (
            <Card>
              <SectionTitle
                icon={<Gauge className="h-4 w-4" />}
                title="模型参考单价"
                subtitle="按每百万输入 / 输出 Token 单价估算费用，仅用于「用量统计」看板展示。"
              />
              <div className="mt-4 space-y-4">
                <div className="flex items-end gap-3">
                  <Field label="货币单位" htmlFor="routing-currency" className="w-28">
                    <Input
                      id="routing-currency"
                      value={currency}
                      onChange={(event) => setCurrency(event.target.value)}
                      maxLength={12}
                      placeholder="USD"
                    />
                  </Field>
                  <span className="pb-2.5 text-xs text-ink-3">展示后缀（如 USD、CNY、¥）</span>
                </div>

                {pricingRows.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-line bg-surface-2/40 px-4 py-4 text-xs text-ink-3">
                    还没有单价配置，费用看板将显示为 0。点击下方按钮为常用模型添加参考单价。
                  </p>
                ) : (
                  <ul className="space-y-2.5">
                    {pricingRows.map((row, index) => (
                      <li
                        key={row.id || `new-${index}`}
                        className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,0.8fr)_minmax(0,0.8fr)_auto] items-end gap-2.5"
                      >
                        <Field label={index === 0 ? '模型（短 ID 或 provider:model）' : undefined} htmlFor={`pricing-model-${index}`}>
                          <Input
                            id={`pricing-model-${index}`}
                            value={row.model}
                            onChange={(event) => updatePricingRow(index, { model: event.target.value })}
                            placeholder="gpt-4o 或 providerId:modelId"
                            className="font-mono text-xs"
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
                            className="font-mono text-xs"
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
                            className="font-mono text-xs"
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

                <div className="flex flex-wrap items-center gap-2 pt-1">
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
        </div>
      ) : null}
    </div>
  )
}
