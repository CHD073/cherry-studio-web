import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Activity,
  ArrowUpRight,
  BarChart3,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Info,
  PieChart,
  RefreshCw
} from 'lucide-react'
import type {
  UsageBucket,
  UsageDashboard,
  UsageDayBucket,
  UsagePerfStat,
  UsagePerfSummary
} from '../../../shared/types'
import { api, errorMessage } from '../../api'
import { cn, formatCacheHitRate, formatNumber, formatTokens } from '../../utils'
import {
  Badge,
  Button,
  Card,
  Drawer,
  EmptyState,
  Notice,
  SectionTitle,
  Segmented,
  Select,
  Spinner
} from '../../components/ui'

const INPUT_COLOR = '#5b5bd6'
const OUTPUT_COLOR = '#8b5cf6'
const OTHER_COLOR = '#94a3b8'

type SubTab = 'overview' | 'composition' | 'performance'
type RangeDays = 7 | 30 | 90 | 'all'
type UsageMetric = 'tokens' | 'requests' | 'cost'
type PerfMetricKey = 'ttftMs' | 'speed' | 'durationMs' | 'thinkMs'

const PERF_METRICS: Array<{ key: PerfMetricKey; label: string; unit: string }> = [
  { key: 'ttftMs', label: '首 Token 延迟', unit: '秒' },
  { key: 'speed', label: '模型生成速度', unit: 'Token/秒' },
  { key: 'durationMs', label: '完整响应耗时', unit: '秒' },
  { key: 'thinkMs', label: '思考耗时', unit: '秒' }
]

const PERF_UNIT: Record<PerfMetricKey, string> = { ttftMs: '秒', speed: 'Token/秒', durationMs: '秒', thinkMs: '秒' }
const PERF_LABEL: Record<PerfMetricKey, string> = { ttftMs: '首 Token 延迟', speed: '模型生成速度', durationMs: '完整响应耗时', thinkMs: '思考耗时' }

function totalTokensOf(bucket: UsageBucket): number {
  return (bucket.promptTokens || 0) + (bucket.completionTokens || 0)
}

function formatDayShort(day: string): string {
  const parts = day.split('-')
  return parts.length === 3 ? `${parts[1]}/${parts[2]}` : day
}

function formatPerfValue(kind: PerfMetricKey, value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  if (kind === 'speed') return value.toFixed(2)
  return (value / 1000).toFixed(2)
}

function providerNameFromFacets(data: UsageDashboard | null, providerId?: string): string {
  if (!providerId) return ''
  if (providerId === 'cherryai-subscription') return 'Cherry Plus'
  return data?.facets.providers.find((item) => item.providerId === providerId)?.providerName || providerId
}

function metricTotal(value: number, metric: UsageMetric, currency: string): string {
  if (metric === 'tokens') return formatTokens(value)
  if (metric === 'requests') return formatNumber(value)
  return `${value.toFixed(4)} ${currency}`
}

function metricShort(value: number, metric: UsageMetric, currency: string): string {
  if (metric === 'tokens') return formatTokens(value)
  if (metric === 'requests') return formatNumber(Math.round(value))
  return value >= 100 ? formatNumber(Math.round(value)) : value.toFixed(2)
}

/**
 * Full usage statistics panel (路由与用量 → 用量与费用): 总览 / 构成 / 性能 sub-tabs with a day
 * range (7 / 30 / 90 days + 累计), previous-period arrows and provider / model filters.
 */
export function UsageStatsPanel({ pricingCount, refreshKey = 0 }: { pricingCount: number; refreshKey?: number }) {
  const [subTab, setSubTab] = useState<SubTab>('overview')
  const [rangeDays, setRangeDays] = useState<RangeDays>(30)
  const [offset, setOffset] = useState(0)
  const [providerId, setProviderId] = useState('')
  const [modelKey, setModelKey] = useState('')
  const [stat, setStat] = useState<UsagePerfStat>('median')
  const [metric, setMetric] = useState<UsageMetric>('tokens')
  const [distDim, setDistDim] = useState<'model' | 'provider'>('model')
  const [distMetric, setDistMetric] = useState<UsageMetric>('tokens')
  const [perfMetric, setPerfMetric] = useState<PerfMetricKey>('ttftMs')
  const [data, setData] = useState<UsageDashboard | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [detailOpen, setDetailOpen] = useState(false)
  const [reloadToken, setReloadToken] = useState(0)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const result = await api.getUsage({
        days: rangeDays === 'all' ? 'all' : rangeDays,
        offset: rangeDays === 'all' ? 0 : offset,
        providerId: providerId || undefined,
        modelKey: modelKey || undefined,
        stat
      })
      setData(result)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [rangeDays, offset, providerId, modelKey, stat])

  useEffect(() => {
    void load()
  }, [load, refreshKey, reloadToken])

  // Keep the selected model valid for the selected provider.
  useEffect(() => {
    if (!data || !modelKey) return
    if (!data.facets.models.some((item) => item.modelKey === modelKey)) setModelKey('')
  }, [data, modelKey])

  const modelOptions = useMemo(
    () => (data?.facets.models || []).filter((item) => !providerId || item.providerId === providerId),
    [data, providerId]
  )

  const rangeLabel = useMemo(() => {
    if (rangeDays === 'all') return '累计（趋势展示最近 90 天）'
    if (data?.range) return `${formatDayShort(data.range.from)} – ${formatDayShort(data.range.to)}`
    return ''
  }, [rangeDays, data])

  const handleRangeChange = (value: string) => {
    const next: RangeDays = value === 'all' ? 'all' : (Number(value) as 7 | 30 | 90)
    setRangeDays(next)
    setOffset(0)
  }

  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <SectionTitle
          icon={<BarChart3 className="h-4 w-4" />}
          title="用量统计"
          subtitle="累计所有 /v1 网关请求：Token 构成（输入 / 输出 / 缓存读取 / 缓存写入 / 推理）、用量分布、日趋势与响应性能。Token 以 K / M / B 显示，悬浮可看精确值。"
        />
        <Button
          variant="ghost"
          size="sm"
          icon={<RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />}
          onClick={() => setReloadToken((value) => value + 1)}
          disabled={loading}
        >
          刷新用量
        </Button>
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <Segmented<SubTab>
          value={subTab}
          onChange={setSubTab}
          options={[
            { value: 'overview', label: '总览', icon: <BarChart3 className="h-3.5 w-3.5" /> },
            { value: 'composition', label: '构成', icon: <PieChart className="h-3.5 w-3.5" /> },
            { value: 'performance', label: '性能', icon: <Activity className="h-3.5 w-3.5" /> }
          ]}
        />
        {data && (
          <div className="hidden items-center gap-3 text-[11.5px] text-ink-3 sm:flex">
            <span>缓存命中率 <span className="font-medium text-ink-2">{formatCacheHitRate(data.totals.cachedTokens, data.totals.promptTokens)}</span></span>
            <span>
              成功率{' '}
              <span className="font-medium text-ink-2">
                {data.totals.requests > 0 ? `${Math.round((data.totals.successRequests / data.totals.requests) * 1000) / 10}%` : '—'}
              </span>
            </span>
          </div>
        )}
      </div>

      {/* Filters */}
      <div className="mt-4 flex flex-col gap-2.5 rounded-xl border border-line bg-surface-2/40 p-3 xl:flex-row xl:items-center xl:flex-wrap">
        <div className="flex flex-wrap items-center gap-1.5">
          <Select selectSize="sm" value={String(rangeDays)} onChange={(event) => handleRangeChange(event.target.value)} aria-label="时间范围" className="w-[92px]">
            <option value="7">7 天</option>
            <option value="30">30 天</option>
            <option value="90">90 天</option>
            <option value="all">累计</option>
          </Select>
          <span className="text-[12px] font-medium text-ink-2">{rangeLabel}</span>
          {rangeDays !== 'all' && (
            <>
              <Button
                variant="ghost"
                size="icon-sm"
                icon={<ChevronLeft className="h-4 w-4" />}
                onClick={() => setOffset((value) => value + 1)}
                title="上一周期"
                aria-label="上一周期"
              />
              <Button
                variant="ghost"
                size="icon-sm"
                icon={<ChevronRight className="h-4 w-4" />}
                onClick={() => setOffset((value) => Math.max(0, value - 1))}
                disabled={offset === 0}
                title="下一周期"
                aria-label="下一周期"
              />
            </>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 xl:ml-auto">
          <Select
            selectSize="sm"
            value={providerId}
            onChange={(event) => {
              setProviderId(event.target.value)
              setModelKey('')
            }}
            aria-label="服务商筛选"
            className="w-[150px]"
          >
            <option value="">全部服务商</option>
            {(data?.facets.providers || []).map((provider) => (
              <option key={provider.providerId} value={provider.providerId}>
                {provider.providerName}
              </option>
            ))}
          </Select>
          <Select selectSize="sm" value={modelKey} onChange={(event) => setModelKey(event.target.value)} aria-label="模型筛选" className="w-[200px]">
            <option value="">全部模型</option>
            {modelOptions.map((item) => (
              <option key={item.modelKey} value={item.modelKey}>
                {providerId ? item.modelId || item.modelKey : `${item.providerName || ''} · ${item.modelId || item.modelKey}`}
              </option>
            ))}
          </Select>
          {loading && <Spinner className="h-4 w-4" />}
        </div>
      </div>

      {error && (
        <Notice
          tone="err"
          icon={<CircleAlert className="h-4 w-4" />}
          className="mt-3"
          actions={
            <Button variant="secondary" size="xs" onClick={() => setReloadToken((value) => value + 1)}>
              重试
            </Button>
          }
        >
          读取用量数据失败：{error}
        </Notice>
      )}

      {!data ? (
        loading ? (
          <div className="flex items-center justify-center gap-2.5 py-16 text-sm text-ink-2">
            <Spinner className="h-4 w-4 text-brand" />
            正在载入用量统计…
          </div>
        ) : null
      ) : (
        <>
          {subTab === 'overview' && (
            <OverviewTab
              data={data}
              metric={metric}
              onMetricChange={setMetric}
              pricingCount={pricingCount}
              rangeDays={rangeDays}
              onOpenDetail={() => setDetailOpen(true)}
            />
          )}
          {subTab === 'composition' && <CompositionTab data={data} dim={distDim} onDimChange={setDistDim} metric={distMetric} onMetricChange={setDistMetric} />}
          {subTab === 'performance' && (
            <PerformanceTab data={data} stat={stat} onStatChange={setStat} metric={perfMetric} onMetricChange={setPerfMetric} />
          )}

          <Drawer
            open={detailOpen}
            onClose={() => setDetailOpen(false)}
            title={`模型调用明细（${data.byModel.length}）`}
            subtitle={`${rangeDays === 'all' ? '累计' : `${rangeDays} 天`}${data.range ? ` · ${formatDayShort(data.range.from)} – ${formatDayShort(data.range.to)}` : ''}${providerId ? ' · 已按服务商筛选' : ''}${modelKey ? ' · 已按模型筛选' : ''}`}
            widthClass="max-w-3xl"
          >
            {data.byModel.length === 0 ? (
              <EmptyState compact icon={<BarChart3 className="h-5 w-5" />} title="暂无调用记录" description="当前筛选范围内还没有 /v1 网关请求。" />
            ) : (
              <div className="overflow-x-auto rounded-xl border border-line">
                <table className="w-full min-w-[640px] border-collapse text-left text-xs">
                  <thead className="bg-surface-2 text-[11px] text-ink-3">
                    <tr className="border-b border-line">
                      <th className="px-3.5 py-2 font-semibold">模型</th>
                      <th className="px-3 py-2 text-right font-semibold">请求</th>
                      <th className="px-3 py-2 text-right font-semibold">输入 Token</th>
                      <th className="px-3 py-2 text-right font-semibold">输出 Token</th>
                      <th className="px-3 py-2 text-right font-semibold">缓存命中</th>
                      <th className="px-3.5 py-2 text-right font-semibold">费用（{data.currency}）</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {data.byModel.map((item) => (
                      <tr key={item.model} className="hover:bg-surface-2/60">
                        <td className="px-3.5 py-2.5">
                          <div className="break-all font-mono text-[11.5px] font-medium text-ink">{item.modelId || item.model}</div>
                          <div className="mt-0.5 truncate text-[10.5px] text-ink-3">{providerNameFromFacets(data, item.providerId) || item.providerId || item.model}</div>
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
            <p className="mt-3 text-[11px] leading-relaxed text-ink-3">
              Token 为 K / M / B 紧凑显示，悬浮可看精确值；缓存命中率 = 缓存读取 ÷ 输入 Token；费用按当前配置的模型单价估算。
            </p>
          </Drawer>
        </>
      )}
    </Card>
  )
}

// ---------------------------------------------------------------------------
// 总览
// ---------------------------------------------------------------------------

function OverviewTab({
  data,
  metric,
  onMetricChange,
  pricingCount,
  rangeDays,
  onOpenDetail
}: {
  data: UsageDashboard
  metric: UsageMetric
  onMetricChange: (metric: UsageMetric) => void
  pricingCount: number
  rangeDays: RangeDays
  onOpenDetail: () => void
}) {
  const totals = data.totals
  const totalTokens = totalTokensOf(totals)
  const bigValue =
    metric === 'tokens' ? formatTokens(totalTokens) : metric === 'requests' ? formatNumber(totals.requests) : `${data.cost.toFixed(4)} ${data.currency}`

  return (
    <div className="mt-4">
      <div className="rounded-2xl border border-line bg-surface-2/30 p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[11.5px] font-medium text-ink-3">{metric === 'tokens' ? '总 Token' : metric === 'requests' ? '调用次数' : '估算费用'}</div>
            <div className="mt-1 break-all text-3xl font-semibold tracking-tight text-ink sm:text-4xl">{bigValue}</div>
            {metric === 'tokens' && (
              <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-ink-2">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full" style={{ background: INPUT_COLOR }} />
                  输入 <span className="font-medium text-ink">{formatTokens(totals.promptTokens)}</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full" style={{ background: OUTPUT_COLOR }} />
                  输出 <span className="font-medium text-ink">{formatTokens(totals.completionTokens)}</span>
                </span>
                <span className="text-ink-3">缓存命中率 {formatCacheHitRate(totals.cachedTokens, totals.promptTokens)}</span>
              </div>
            )}
          </div>
          <Segmented<UsageMetric>
            size="sm"
            value={metric}
            onChange={onMetricChange}
            options={[
              { value: 'tokens', label: 'Tokens' },
              { value: 'requests', label: '调用次数' },
              { value: 'cost', label: '费用' }
            ]}
          />
        </div>
        <UsageTrendChart days={data.byDay} metric={metric} currency={data.currency} />
      </div>

      <div className="mt-4 divide-y divide-line rounded-2xl border border-line">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-[13px]">
          <span className="text-ink-2">调用</span>
          <span className="font-mono font-medium text-ink">
            {formatNumber(totals.requests)}
            <span className="ml-2 font-sans text-[11px] font-normal text-ink-3">
              成功 {formatNumber(totals.successRequests)} · 失败 {Math.max(0, totals.requests - totals.successRequests)}
            </span>
          </span>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-[13px]">
          <span className="inline-flex items-center gap-1.5 text-ink-2">
            费用说明 <Info className="h-3.5 w-3.5 text-ink-3" />
          </span>
          <span className="text-[11.5px] leading-relaxed text-ink-3">
            估算 {data.cost.toFixed(4)} {data.currency} · 按当前 {pricingCount} 条模型单价计算（未配置单价的模型按 0 计）{rangeDays === 'all' ? ' · 累计全部历史' : ''}
          </span>
        </div>
        <button
          type="button"
          onClick={onOpenDetail}
          className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left text-[13px] transition-colors hover:bg-surface-2/60"
        >
          <span className="text-ink-2">模型调用明细</span>
          <span className="inline-flex items-center gap-1 font-mono text-ink">
            {formatNumber(totals.requests)}
            <ChevronRight className="h-4 w-4 text-ink-3" />
          </span>
        </button>
      </div>
    </div>
  )
}

function UsageTrendChart({ days, metric, currency }: { days: UsageDayBucket[]; metric: UsageMetric; currency: string }) {
  const values = days.map((bucket) => ({
    day: bucket.day,
    bucket,
    input: bucket.promptTokens || 0,
    output: bucket.completionTokens || 0,
    tokens: totalTokensOf(bucket),
    requests: bucket.requests || 0,
    cost: bucket.cost || 0
  }))
  const max = Math.max(
    0,
    ...values.map((item) => (metric === 'tokens' ? item.tokens : metric === 'requests' ? item.requests : item.cost))
  )
  if (values.length === 0 || max <= 0) {
    return (
      <div className="mt-4 flex h-44 items-center justify-center rounded-xl border border-dashed border-line text-[12.5px] text-ink-3">
        {metric === 'cost' ? '当前时间范围内暂无调用记录或未配置模型单价' : '当前时间范围内暂无调用记录'}
      </div>
    )
  }
  const ticks = [max, max / 2, 0]
  const labels = values.length <= 2 ? values.map((v) => v.day) : [values[0].day, values[Math.floor((values.length - 1) / 2)].day, values[values.length - 1].day]
  const barColor = metric === 'tokens' ? INPUT_COLOR : INPUT_COLOR

  return (
    <div className="mt-4">
      <div className="flex gap-2">
        {/* Y axis */}
        <div className="flex h-44 w-12 shrink-0 flex-col justify-between pb-0 text-right font-mono text-[10.5px] leading-none text-ink-3">
          {ticks.map((tick, index) => (
            <span key={index}>{metricShort(tick, metric, currency)}</span>
          ))}
        </div>
        {/* Plot */}
        <div className="relative min-w-0 flex-1">
          <div className="pointer-events-none absolute inset-0 flex flex-col justify-between">
            <div className="border-t border-line" />
            <div className="border-t border-dashed border-line" />
            <div className="border-t border-line" />
          </div>
          <div className="relative flex h-44 items-end gap-[2px] sm:gap-1" role="img" aria-label="每日用量趋势柱状图">
            {values.map((item) => {
              const total = metric === 'tokens' ? item.tokens : metric === 'requests' ? item.requests : item.cost
              const inputHeight = metric === 'tokens' ? (item.input / max) * 100 : 0
              const outputHeight = metric === 'tokens' ? (item.output / max) * 100 : 0
              const singleHeight = metric === 'tokens' ? 0 : (total / max) * 100
              const tooltip =
                `${item.day} · 输入 ${formatTokens(item.input)} · 输出 ${formatTokens(item.output)} · 合计 ${formatTokens(item.tokens)}` +
                ` · 缓存命中 ${formatCacheHitRate(item.bucket.cachedTokens, item.bucket.promptTokens)}` +
                ` · 调用 ${formatNumber(item.requests)} 次 · 费用 ${item.cost.toFixed(4)} ${currency}`
              return (
                <div
                  key={item.day}
                  className="group relative flex h-full min-w-0 flex-1 flex-col justify-end"
                  style={values.length <= 14 ? { maxWidth: 40 } : undefined}
                  title={tooltip}
                >
                  {metric === 'tokens' ? (
                    <>
                      {item.output > 0 && (
                        <div
                          className="w-full rounded-t-[3px] transition-opacity group-hover:opacity-80"
                          style={{ height: `${Math.max(1.5, outputHeight)}%`, background: OUTPUT_COLOR }}
                        />
                      )}
                      {item.input > 0 && (
                        <div
                          className={cn('w-full transition-opacity group-hover:opacity-80', item.output === 0 && 'rounded-t-[3px]')}
                          style={{ height: `${Math.max(1.5, inputHeight)}%`, background: INPUT_COLOR }}
                        />
                      )}
                    </>
                  ) : (
                    total > 0 && (
                      <div
                        className="w-full rounded-t-[3px] transition-opacity group-hover:opacity-80"
                        style={{ height: `${Math.max(1.5, singleHeight)}%`, background: barColor }}
                      />
                    )
                  )}
                </div>
              )
            })}
          </div>
        </div>
      </div>
      <div className="ml-14 mt-2 flex items-center justify-between gap-2 font-mono text-[10.5px] text-ink-3">
        {labels.map((day, index) => (
          <span key={`${day}-${index}`}>{formatDayShort(day)}</span>
        ))}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 构成
// ---------------------------------------------------------------------------

function CompositionTab({
  data,
  dim,
  onDimChange,
  metric,
  onMetricChange
}: {
  data: UsageDashboard
  dim: 'model' | 'provider'
  onDimChange: (dim: 'model' | 'provider') => void
  metric: UsageMetric
  onMetricChange: (metric: UsageMetric) => void
}) {
  const totals = data.totals
  const totalTokens = totalTokensOf(totals)
  const inputPct = totalTokens > 0 ? (totals.promptTokens / totalTokens) * 100 : 0
  const outputPct = totalTokens > 0 ? 100 - inputPct : 0
  const uncachedInput = Math.max(0, totals.promptTokens - totals.cachedTokens)

  const rawItems = useMemo(() => {
    if (dim === 'model') {
      return data.byModel.map((item) => ({
        key: item.model,
        name: item.modelId || item.model,
        sub: providerNameFromFacets(data, item.providerId) || item.providerId || '',
        value: metric === 'tokens' ? totalTokensOf(item) : metric === 'requests' ? item.requests : item.cost
      }))
    }
    return data.byProvider.map((item) => ({
      key: item.providerId,
      name: item.providerName,
      sub: '',
      value: metric === 'tokens' ? totalTokensOf(item) : metric === 'requests' ? item.requests : item.cost
    }))
  }, [data, dim, metric])

  const items = useMemo(() => {
    const sorted = rawItems.filter((item) => item.value > 0).sort((a, b) => b.value - a.value)
    if (sorted.length <= 8) return sorted
    const top = sorted.slice(0, 7)
    const rest = sorted.slice(7)
    return [...top, { key: '__other__', name: '其他', sub: `${rest.length} 项`, value: rest.reduce((sum, item) => sum + item.value, 0) }]
  }, [rawItems])
  const distTotal = items.reduce((sum, item) => sum + item.value, 0)
  const maxValue = items[0]?.value || 0

  return (
    <div className="mt-4 space-y-4">
      <div className="rounded-2xl border border-line bg-surface-2/30 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[15px] font-semibold text-ink">Token 构成</h3>
          <span className="text-[11.5px] text-ink-3">缓存命中率 {formatCacheHitRate(totals.cachedTokens, totals.promptTokens)}</span>
        </div>
        <div className="mt-4 grid grid-cols-2 gap-4">
          <div>
            <div className="flex items-center gap-1.5 text-[12px] text-ink-2">
              <span className="h-2 w-2 rounded-full" style={{ background: INPUT_COLOR }} />
              输入
            </div>
            <div className="mt-1 text-3xl font-semibold tracking-tight text-ink sm:text-4xl" title={`${formatNumber(totals.promptTokens)} tokens`}>
              {formatTokens(totals.promptTokens)}
            </div>
          </div>
          <div>
            <div className="flex items-center gap-1.5 text-[12px] text-ink-2">
              <span className="h-2 w-2 rounded-full" style={{ background: OUTPUT_COLOR }} />
              输出
            </div>
            <div className="mt-1 text-3xl font-semibold tracking-tight text-ink sm:text-4xl" title={`${formatNumber(totals.completionTokens)} tokens`}>
              {formatTokens(totals.completionTokens)}
            </div>
          </div>
        </div>
        <div
          className="mt-4 flex h-2.5 overflow-hidden rounded-full bg-surface-3"
          role="img"
          aria-label={`输入占比 ${inputPct.toFixed(1)}%，输出占比 ${outputPct.toFixed(1)}%`}
        >
          {totalTokens > 0 && <div className="h-full" style={{ width: `${inputPct}%`, background: INPUT_COLOR }} />}
          {totalTokens > 0 && <div className="h-full" style={{ width: `${outputPct}%`, background: OUTPUT_COLOR }} />}
        </div>
        <dl className="mt-4 grid grid-cols-2 gap-x-8 gap-y-2.5 text-[13px] sm:grid-cols-4">
          <CompositionRow label="未缓存输入" value={uncachedInput} hint={`输入 − 缓存读取 = ${formatNumber(uncachedInput)}`} />
          <CompositionRow label="缓存读取" value={totals.cachedTokens} hint={`${formatNumber(totals.cachedTokens)} tokens`} />
          <CompositionRow label="缓存写入" value={totals.cacheWriteTokens} hint={`${formatNumber(totals.cacheWriteTokens)} tokens`} />
          <CompositionRow label="其中推理" value={totals.reasoningTokens} hint={`${formatNumber(totals.reasoningTokens)} tokens（输出的一部分）`} />
        </dl>
        <p className="mt-3 text-[11px] leading-relaxed text-ink-3">
          输入 = 未缓存输入 + 缓存读取 + 缓存写入；缓存读取与缓存写入来自上游 usage（OpenAI / DeepSeek / Anthropic / Gemini），未返回时记为 0。推理 Token 为输出 Token 的一部分（OpenAI reasoning_tokens / Gemini thoughtsTokenCount），未返回时记为 0。
        </p>
      </div>

      <div className="rounded-2xl border border-line bg-surface-2/30 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-[15px] font-semibold text-ink">用量分布</h3>
          <div className="flex flex-wrap items-center gap-2">
            <Segmented<'model' | 'provider'>
              size="sm"
              value={dim}
              onChange={onDimChange}
              options={[
                { value: 'model', label: '模型' },
                { value: 'provider', label: '服务商' }
              ]}
            />
            <Segmented<UsageMetric>
              size="sm"
              value={metric}
              onChange={onMetricChange}
              options={[
                { value: 'tokens', label: 'Tokens' },
                { value: 'requests', label: '调用次数' },
                { value: 'cost', label: '费用' }
              ]}
            />
          </div>
        </div>
        {distTotal <= 0 || items.length === 0 ? (
          <EmptyState compact className="mt-4 border-dashed" icon={<PieChart className="h-5 w-5" />} title="暂无用量分布" description="当前筛选范围内还没有可统计的用量。" />
        ) : (
          <div className="mt-5 grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 lg:grid-cols-4">
            {items.map((item) => {
              const percent = distTotal > 0 ? (item.value / distTotal) * 100 : 0
              const height = maxValue > 0 ? Math.max(4, (item.value / maxValue) * 100) : 0
              const valueLabel =
                metric === 'tokens'
                  ? `${formatTokens(item.value)} tokens`
                  : metric === 'requests'
                    ? `${formatNumber(item.value)} 次`
                    : `${item.value.toFixed(4)} ${data.currency}`
              return (
                <div key={item.key} className="flex min-w-0 flex-col items-center text-center" title={`${item.name}${item.sub ? ` · ${item.sub}` : ''} · ${valueLabel} · ${percent.toFixed(1)}%`}>
                  <div className="font-mono text-[15px] font-semibold tracking-tight text-ink">{percent.toFixed(1)}%</div>
                  <div className="mt-2 flex h-28 w-full items-end justify-center">
                    <div
                      className="w-11 rounded-t-lg transition-opacity hover:opacity-80 sm:w-14"
                      style={{ height: `${height}%`, background: item.key === '__other__' ? OTHER_COLOR : INPUT_COLOR }}
                    />
                  </div>
                  <div className="mt-2 w-full break-all text-[12px] font-medium leading-snug text-ink">{item.name}</div>
                  {item.sub && <div className="mt-0.5 w-full truncate text-[11px] text-ink-3">{item.sub}</div>}
                  <div className="mt-1 font-mono text-[11.5px] text-ink-2">{metricTotal(item.value, metric, data.currency)}</div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

function CompositionRow({ label, value, hint }: { label: string; value: number; hint: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2 sm:flex-col sm:items-start sm:gap-0.5">
      <dt className="text-[12px] text-ink-3">{label}</dt>
      <dd className="font-mono text-[14px] font-medium text-ink" title={hint}>
        {formatTokens(value)}
      </dd>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 性能
// ---------------------------------------------------------------------------

function PerformanceTab({
  data,
  stat,
  onStatChange,
  metric,
  onMetricChange
}: {
  data: UsageDashboard
  stat: UsagePerfStat
  onStatChange: (stat: UsagePerfStat) => void
  metric: PerfMetricKey
  onMetricChange: (metric: PerfMetricKey) => void
}) {
  const perf = data.performance
  const overall: UsagePerfSummary = perf.overall
  const rows = useMemo(
    () =>
      perf.byModel
        .map((item) => ({
          key: item.modelKey,
          name: item.modelId || item.model,
          provider: providerNameFromFacets(data, item.providerId) || item.providerId || '',
          metric: item[metric]
        }))
        .filter((row) => row.metric.samples > 0 && row.metric.value !== null)
        .sort((a, b) => (b.metric.value || 0) - (a.metric.value || 0)),
    [perf, data, metric]
  )
  const maxValue = rows[0]?.metric.value || 0
  const noSamples = overall.durationMs.samples === 0 && overall.ttftMs.samples === 0 && overall.speed.samples === 0

  return (
    <div className="mt-4 space-y-4">
      <div className="rounded-2xl border border-line bg-surface-2/30 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-[15px] font-semibold text-ink">响应性能</h3>
          <Segmented<UsagePerfStat>
            size="sm"
            value={stat}
            onChange={onStatChange}
            options={[
              { value: 'median', label: '中位数' },
              { value: 'mean', label: '平均值' },
              { value: 'p95', label: 'P95' }
            ]}
          />
        </div>
        <div className="mt-4 grid grid-cols-2 gap-x-6 gap-y-5 lg:grid-cols-4">
          {PERF_METRICS.map((item) => {
            const value = overall[item.key]
            return (
              <div key={item.key}>
                <div className="text-[12px] text-ink-3">{item.label}</div>
                <div className="mt-1 flex items-baseline gap-1.5">
                  <span className="text-2xl font-semibold tracking-tight text-ink">{formatPerfValue(item.key, value.value)}</span>
                  <span className="text-[11.5px] text-ink-3">{item.unit}</span>
                </div>
                <div className="mt-1 text-[11px] text-ink-3">有效样本：{value.samples}</div>
              </div>
            )
          })}
        </div>
        {noSamples ? (
          <p className="mt-4 rounded-xl border border-dashed border-line px-3.5 py-3 text-[11.5px] leading-relaxed text-ink-3">
            当前筛选范围内暂无性能样本。首 Token 延迟与思考耗时来自流式请求；升级前的历史请求只计入完整响应耗时与生成速度，升级后的新请求会自动累计。
          </p>
        ) : (
          overall.ttftMs.samples === 0 && (
            <p className="mt-4 text-[11.5px] leading-relaxed text-ink-3">首 Token 延迟仅统计流式请求；非流式请求与升级前的历史请求没有该项数据。</p>
          )
        )}
      </div>

      <div className="rounded-2xl border border-line bg-surface-2/30 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-[15px] font-semibold text-ink">按模型 · {PERF_LABEL[metric]}</h3>
          <Segmented<PerfMetricKey>
            size="sm"
            value={metric}
            onChange={onMetricChange}
            options={PERF_METRICS.map((item) => ({ value: item.key, label: item.label.replace('模型', '') }))}
          />
        </div>
        {rows.length === 0 ? (
          <EmptyState
            compact
            className="mt-4 border-dashed"
            icon={<Activity className="h-5 w-5" />}
            title="暂无有效样本"
            description={
              metric === 'ttftMs' || metric === 'thinkMs'
                ? '首 Token 延迟与思考耗时仅统计流式请求，且思考耗时需要模型先输出思考内容再输出正式回答。'
                : '成功请求产生输出 Token 且耗时足够后，这里会显示按模型的性能数据。'
            }
          />
        ) : (
          <ul className="mt-4 space-y-3.5">
            {rows.map((row) => (
              <li key={row.key}>
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="min-w-0 break-all text-[13px] font-medium text-ink">{row.name}</span>
                  <span className="shrink-0 font-mono text-[12.5px] font-medium text-ink">
                    {formatPerfValue(metric, row.metric.value)} {PERF_UNIT[metric]}
                  </span>
                </div>
                <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] text-ink-3">
                  <span className="truncate">{row.provider}</span>
                  <span>有效样本：{row.metric.samples}</span>
                </div>
                <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-surface-3">
                  <div
                    className="h-full rounded-full"
                    style={{ width: `${maxValue > 0 ? Math.max(2, ((row.metric.value || 0) / maxValue) * 100) : 0}%`, background: INPUT_COLOR }}
                  />
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 总览页用量概览卡片
// ---------------------------------------------------------------------------

export function UsageOverviewCard({ usage, onOpenUsage }: { usage: UsageDashboard; onOpenUsage?: () => void }) {
  const totals = usage.totals
  const totalTokens = totalTokensOf(totals)
  const inputPct = totalTokens > 0 ? (totals.promptTokens / totalTokens) * 100 : 0
  const outputPct = totalTokens > 0 ? 100 - inputPct : 0
  const recentDays = usage.byDay.slice(-14)
  const maxDay = Math.max(0, ...recentDays.map((day) => totalTokensOf(day)))
  const topModels = useMemo(() => {
    const sorted = [...usage.byModel].sort((a, b) => totalTokensOf(b) - totalTokensOf(a)).filter((item) => totalTokensOf(item) > 0)
    const total = sorted.reduce((sum, item) => sum + totalTokensOf(item), 0)
    return sorted.slice(0, 3).map((item) => ({ key: item.model, name: item.modelId || item.model, provider: providerNameFromFacets(usage, item.providerId), tokens: totalTokensOf(item), percent: total > 0 ? (totalTokensOf(item) / total) * 100 : 0 }))
  }, [usage])
  const perf = usage.performance.overall

  return (
    <Card>
      <SectionTitle
        icon={<BarChart3 className="h-4 w-4" />}
        title="用量概览"
        subtitle="累计所有 /v1 网关请求的 Token 构成、缓存命中率、近 14 天趋势、模型分布与响应性能。"
        actions={
          onOpenUsage ? (
            <Button variant="ghost" size="sm" icon={<ArrowUpRight className="h-3.5 w-3.5" />} onClick={onOpenUsage}>
              查看用量看板
            </Button>
          ) : undefined
        }
      />
      <div className="mt-4 grid items-stretch gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,0.9fr)]">
        {/* Totals & composition */}
        <div className="rounded-xl border border-line bg-surface-2/40 p-3.5">
          <div className="text-[11px] font-medium text-ink-3">累计 Token</div>
          <div className="mt-1 text-2xl font-semibold tracking-tight text-ink" title={`${formatNumber(totalTokens)} tokens`}>
            {formatTokens(totalTokens)}
          </div>
          <div className="mt-2.5 flex h-2 overflow-hidden rounded-full bg-surface-3" role="img" aria-label={`输入 ${inputPct.toFixed(1)}%，输出 ${outputPct.toFixed(1)}%`}>
            {totalTokens > 0 && <div className="h-full" style={{ width: `${inputPct}%`, background: INPUT_COLOR }} />}
            {totalTokens > 0 && <div className="h-full" style={{ width: `${outputPct}%`, background: OUTPUT_COLOR }} />}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-ink-2">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full" style={{ background: INPUT_COLOR }} />
              输入 {formatTokens(totals.promptTokens)}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full" style={{ background: OUTPUT_COLOR }} />
              输出 {formatTokens(totals.completionTokens)}
            </span>
          </div>
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            <Badge tone="brand">缓存命中 {formatCacheHitRate(totals.cachedTokens, totals.promptTokens)}</Badge>
            {totals.reasoningTokens > 0 && <Badge tone="neutral">推理 {formatTokens(totals.reasoningTokens)}</Badge>}
            {totals.cacheWriteTokens > 0 && <Badge tone="neutral">缓存写入 {formatTokens(totals.cacheWriteTokens)}</Badge>}
          </div>
          <div className="mt-2.5 text-[11px] leading-relaxed text-ink-3">
            调用 {formatNumber(totals.requests)} 次 · 成功 {formatNumber(totals.successRequests)} 次 · 估算费用 {usage.cost.toFixed(4)} {usage.currency}
          </div>
        </div>

        {/* 14-day trend + top models */}
        <div className="rounded-xl border border-line bg-surface-2/40 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-ink-3">近 14 天 Token 趋势</span>
            <span className="inline-flex items-center gap-2 text-[10.5px] text-ink-3">
              <span className="inline-flex items-center gap-1">
                <span className="h-1.5 w-1.5 rounded-full" style={{ background: INPUT_COLOR }} />
                输入
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-1.5 w-1.5 rounded-full" style={{ background: OUTPUT_COLOR }} />
                输出
              </span>
            </span>
          </div>
          {recentDays.length === 0 || maxDay <= 0 ? (
            <div className="mt-2 flex h-20 items-center justify-center rounded-lg border border-dashed border-line text-[11.5px] text-ink-3">暂无近 14 天用量</div>
          ) : (
            <div className="mt-2 flex h-20 items-end gap-1" role="img" aria-label="近 14 天 Token 趋势">
              {recentDays.map((day) => {
                const tokens = totalTokensOf(day)
                const inputH = maxDay > 0 ? ((day.promptTokens || 0) / maxDay) * 100 : 0
                const outputH = maxDay > 0 ? ((day.completionTokens || 0) / maxDay) * 100 : 0
                return (
                  <div
                    key={day.day}
                    className="flex h-full min-w-0 flex-1 flex-col justify-end"
                    style={recentDays.length <= 7 ? { maxWidth: 36 } : undefined}
                    title={`${day.day} · 输入 ${formatTokens(day.promptTokens)} · 输出 ${formatTokens(day.completionTokens)} · 合计 ${formatTokens(tokens)} · 缓存命中 ${formatCacheHitRate(day.cachedTokens, day.promptTokens)}`}
                  >
                    {day.completionTokens > 0 && <div className="w-full rounded-t-[2px]" style={{ height: `${Math.max(2, outputH)}%`, background: OUTPUT_COLOR }} />}
                    {day.promptTokens > 0 && (
                      <div className={cn('w-full', day.completionTokens === 0 && 'rounded-t-[2px]')} style={{ height: `${Math.max(2, inputH)}%`, background: INPUT_COLOR }} />
                    )}
                  </div>
                )
              })}
            </div>
          )}
          <div className="mt-3 space-y-1.5">
            {topModels.length === 0 ? (
              <div className="text-[11px] text-ink-3">暂无模型用量</div>
            ) : (
              topModels.map((item) => (
                <div key={item.key} className="flex items-center gap-2 text-[11.5px]">
                  <span className="min-w-0 flex-1 truncate font-medium text-ink" title={`${item.name}${item.provider ? ` · ${item.provider}` : ''}`}>
                    {item.name}
                  </span>
                  <span className="shrink-0 font-mono text-ink-2">{item.percent.toFixed(1)}%</span>
                  <span className="w-12 shrink-0 text-right font-mono text-[11px] text-ink-3" title={`${formatNumber(item.tokens)} tokens`}>
                    {formatTokens(item.tokens)}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Performance summary */}
        <div className="rounded-xl border border-line bg-surface-2/40 p-3.5">
          <div className="text-[11px] font-medium text-ink-3">响应性能（中位数）</div>
          <div className="mt-2.5 space-y-3">
            <OverviewPerfRow label="首 Token 延迟" value={formatPerfValue('ttftMs', perf.ttftMs.value)} unit="秒" samples={perf.ttftMs.samples} />
            <OverviewPerfRow label="模型生成速度" value={formatPerfValue('speed', perf.speed.value)} unit="Token/秒" samples={perf.speed.samples} />
            <OverviewPerfRow label="完整响应耗时" value={formatPerfValue('durationMs', perf.durationMs.value)} unit="秒" samples={perf.durationMs.samples} />
          </div>
          {perf.ttftMs.samples === 0 && (
            <p className="mt-2.5 text-[11px] leading-relaxed text-ink-3">首 Token 延迟与思考耗时仅统计流式请求，升级前的历史请求暂无此数据。</p>
          )}
        </div>
      </div>
    </Card>
  )
}

function OverviewPerfRow({ label, value, unit, samples }: { label: string; value: string; unit: string; samples: number }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <div className="min-w-0">
        <div className="text-[11.5px] text-ink-2">{label}</div>
        <div className="text-[10.5px] text-ink-3">有效样本：{samples}</div>
      </div>
      <div className="shrink-0 text-right">
        <span className="font-mono text-[15px] font-semibold text-ink">{value}</span>
        <span className="ml-1 text-[10.5px] text-ink-3">{unit}</span>
      </div>
    </div>
  )
}
