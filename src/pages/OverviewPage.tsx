import { useCallback, useEffect, useState } from 'react'
import {
  BookOpen,
  Brain,
  CalendarClock,
  CircleAlert,
  FileClock,
  KeyRound,
  Layers,
  LayoutDashboard,
  MessageCircle,
  MessageSquareText,
  Plug,
  RefreshCw,
  Route,
  Save,
  Trash2
} from 'lucide-react'
import type { AuditLogEntry, GatewayKeyInfo, OverviewState } from '../../shared/types'
import { api, errorMessage } from '../api'
import { cn, formatCacheHitRate, formatNumber, formatTime, formatTokens } from '../utils'
import { UsageOverviewCard } from './usage/UsageDashboard'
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
  Spinner,
  useToast
} from '../components/ui'

const ACTOR_LABEL: Record<string, string> = {
  'admin-token': '管理员令牌',
  'admin-token-invalid': '无效令牌',
  anonymous: '未认证',
  public: '公开（无鉴权）',
  open: '开放模式'
}

/**
 * Service overview page: counts across every module, cumulative usage highlights, per-key quota
 * management and the recent admin audit trail.
 */
export function OverviewPage({ onOpenUsage }: { onOpenUsage?: () => void } = {}) {
  const { toast } = useToast()
  const [overview, setOverview] = useState<OverviewState | null>(null)
  const [keys, setKeys] = useState<GatewayKeyInfo[]>([])
  const [drafts, setDrafts] = useState<Record<string, { daily: string; monthly: string }>>({})
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [savingKeyId, setSavingKeyId] = useState('')
  const [clearingAudit, setClearingAudit] = useState(false)

  const applyKeys = useCallback((list: GatewayKeyInfo[]) => {
    setKeys(list)
    setDrafts((prev) => {
      const next: Record<string, { daily: string; monthly: string }> = {}
      for (const key of list) {
        next[key.id] = prev[key.id] || {
          daily: key.limits?.dailyRequests ? String(key.limits.dailyRequests) : '',
          monthly: key.limits?.monthlyTokens ? String(key.limits.monthlyTokens) : ''
        }
      }
      return next
    })
  }, [])

  const load = useCallback(
    async (silent = false) => {
      if (!silent) {
        setLoading(true)
        setLoadError('')
      }
      try {
        const [overviewRes, gatewayRes] = await Promise.all([api.getOverview(), api.getGateway()])
        setOverview(overviewRes)
        applyKeys(gatewayRes.keys)
      } catch (error) {
        if (!silent) setLoadError(errorMessage(error))
      } finally {
        if (!silent) setLoading(false)
      }
    },
    [applyKeys]
  )

  useEffect(() => {
    void load()
  }, [load])

  const saveQuota = async (key: GatewayKeyInfo) => {
    const draft = drafts[key.id] || { daily: '', monthly: '' }
    setSavingKeyId(key.id)
    try {
      const res = await api.updateGatewayKey(key.id, {
        limits: { dailyRequests: Number(draft.daily) || 0, monthlyTokens: Number(draft.monthly) || 0 }
      })
      applyKeys(keys.map((item) => (item.id === key.id ? res.keyInfo : item)))
      toast(res.keyInfo.limits ? `已更新「${key.name}」的配额` : `已清除「${key.name}」的配额（不限制）`)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setSavingKeyId('')
    }
  }

  const clearAudit = async () => {
    setClearingAudit(true)
    try {
      await api.clearAuditLogs()
      await load(true)
      toast('已清空审计日志')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setClearingAudit(false)
    }
  }

  const counts = overview?.counts

  return (
    <div>
      <PageHeader
        title="总览"
        description="一站式查看各服务的运行状态与累计用量，管理每个网关密钥的每日请求 / 每月 Token 配额，并审计所有管理端写操作。详细的路由策略、单价与按模型用量请前往「路由与用量」页。"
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

      {loading && !overview ? (
        <Card className="flex flex-col items-center justify-center gap-3 py-20">
          <Spinner className="h-6 w-6 text-brand" />
          <div className="text-sm text-ink-2">正在载入服务总览…</div>
        </Card>
      ) : !overview && loadError ? (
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
      ) : overview && counts ? (
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
            <StatCard
              icon={<Plug className="h-4 w-4" />}
              label="模型服务与 API 网关"
              value={formatNumber(counts.enabledModels)}
              unit="个可用模型"
              hint={`${counts.providers} 个供应商 · 对外模型 ${counts.exposedModels} 个 · 模型组 ${counts.modelGroups} 个 · 网关${counts.gatewayEnabled ? '已开启' : '已关闭'}`}
              tone={counts.gatewayEnabled ? 'ok' : 'warn'}
            />
            <StatCard
              icon={<Route className="h-4 w-4" />}
              label="MCP 聚合网关"
              value={formatNumber(counts.mcpConnected)}
              unit={`/ ${counts.mcpServers} 个服务器已连接`}
              hint={`聚合网关${counts.mcpGatewayEnabled ? '已开启' : '已停用'} · 别名 ${counts.aliases} 个 · 模型组 ${counts.modelGroups} 个`}
              tone={counts.mcpGatewayEnabled ? 'ok' : 'warn'}
            />
            <StatCard
              icon={<BookOpen className="h-4 w-4" />}
              label="知识库"
              value={formatNumber(counts.knowledgeBases)}
              unit="个知识库"
              hint={`${counts.knowledgeDocuments} 篇文档 · ${formatNumber(counts.knowledgeChunks)} 个切片`}
            />
            <StatCard
              icon={<Brain className="h-4 w-4" />}
              label="长期记忆"
              value={formatNumber(counts.memoryRecords)}
              unit="条记忆"
              hint="与知识库共用 Embedding 模型"
            />
            <StatCard
              icon={<CalendarClock className="h-4 w-4" />}
              label="定时任务"
              value={formatNumber(counts.tasks)}
              unit="个任务"
              hint={`${counts.tasksEnabled} 个已启用 · 支持入站 / 出站 Webhook`}
            />
            <StatCard
              icon={<MessageSquareText className="h-4 w-4" />}
              label="提示词与 Skills"
              value={formatNumber(counts.promptTemplates + counts.skills)}
              unit="个模板 / 技能"
              hint={`${counts.promptTemplates} 个提示词模板 · ${counts.skills} 个 Skill`}
            />
            <StatCard
              icon={<MessageCircle className="h-4 w-4" />}
              label="IM 频道与 Mini Apps"
              value={formatNumber(counts.channels + counts.miniApps)}
              unit="个扩展"
              hint={`${counts.channelsEnabled}/${counts.channels} 个频道启用 · ${counts.miniAppsEnabled}/${counts.miniApps} 个 Mini App 启用`}
            />
            <StatCard
              icon={<Layers className="h-4 w-4" />}
              label="累计网关请求"
              value={formatNumber(overview.usage.totals.requests)}
              unit="次"
              hint={`成功 ${formatNumber(overview.usage.totals.successRequests)} 次`}
            />
            <StatCard
              icon={<Route className="h-4 w-4" />}
              label="累计 Token 与估算费用"
              value={formatTokens(overview.usage.totals.promptTokens + overview.usage.totals.completionTokens)}
              unit="tokens"
              hint={`输入 ${formatTokens(overview.usage.totals.promptTokens)} · 输出 ${formatTokens(overview.usage.totals.completionTokens)} · 缓存命中 ${formatCacheHitRate(overview.usage.totals.cachedTokens, overview.usage.totals.promptTokens)}`}
            />
          </div>

          <UsageOverviewCard usage={overview.usage} onOpenUsage={onOpenUsage} />

          <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,0.52fr)_minmax(0,0.48fr)]">
            {/* Key quotas */}
            <Card>
              <SectionTitle
                icon={<KeyRound className="h-4 w-4" />}
                title="密钥配额（/v1 接口）"
                subtitle="每日请求次数按服务器本地日期重置，每月 Token 用量按本地月份重置；留空或 0 表示不限制。超过配额后该密钥调用 /v1/* 会返回 429 quota_exceeded。配额只统计 /v1 网关请求，不影响 /mcp 工具调用。"
                actions={
                  <Button variant="ghost" size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => void load(true)}>
                    刷新
                  </Button>
                }
              />
              {keys.length === 0 ? (
                <EmptyState
                  compact
                  className="mt-4 border-dashed"
                  icon={<KeyRound className="h-5 w-5" />}
                  title="还没有网关密钥"
                  description="在「API 网关」页创建密钥后，即可在这里为它设置每日请求与每月 Token 配额。"
                />
              ) : (
                <ul className="mt-4 space-y-2.5">
                  {keys.map((key) => {
                    const draft = drafts[key.id] || { daily: '', monthly: '' }
                    const usage = key.quotaUsage
                    const busy = savingKeyId === key.id
                    return (
                      <li key={key.id} className="rounded-xl border border-line bg-surface-2/40 px-3.5 py-3">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="truncate text-[13px] font-semibold text-ink">{key.name}</span>
                          <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-ink-2">{key.prefix}••••••</code>
                          {key.enabled ? <Badge tone="ok">启用中</Badge> : <Badge tone="neutral">已停用</Badge>}
                          {key.limits ? <Badge tone="brand">已设配额</Badge> : <Badge tone="neutral">不限</Badge>}
                        </div>
                        <div className="mt-1 text-[11.5px] text-ink-3">
                          今日已用 {formatNumber(usage?.dayRequests || 0)} 次{key.limits?.dailyRequests ? ` / ${formatNumber(key.limits.dailyRequests)} 次` : ''} · 本月已用{' '}
                          {formatTokens(usage?.monthTokens || 0)} tokens{key.limits?.monthlyTokens ? ` / ${formatTokens(key.limits.monthlyTokens)} tokens` : ''}
                        </div>
                        <div className="mt-2.5 flex flex-wrap items-end gap-2">
                          <Field label="每日请求上限" htmlFor={`quota-daily-${key.id}`} className="w-32">
                            <Input
                              id={`quota-daily-${key.id}`}
                              type="number"
                              min={0}
                              value={draft.daily}
                              onChange={(event) => setDrafts((prev) => ({ ...prev, [key.id]: { ...draft, daily: event.target.value } }))}
                              placeholder="不限"
                              className="font-mono text-[12px]"
                              inputSize="sm"
                            />
                          </Field>
                          <Field label="每月 Token 上限" htmlFor={`quota-monthly-${key.id}`} className="w-40">
                            <Input
                              id={`quota-monthly-${key.id}`}
                              type="number"
                              min={0}
                              value={draft.monthly}
                              onChange={(event) => setDrafts((prev) => ({ ...prev, [key.id]: { ...draft, monthly: event.target.value } }))}
                              placeholder="不限"
                              className="font-mono text-[12px]"
                              inputSize="sm"
                            />
                          </Field>
                          <Button variant="primary" size="sm" icon={<Save className="h-3.5 w-3.5" />} onClick={() => void saveQuota(key)} loading={busy}>
                            保存配额
                          </Button>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </Card>

            {/* Recent audit trail */}
            <Card>
              <SectionTitle
                icon={<FileClock className="h-4 w-4" />}
                title="最近管理操作审计"
                subtitle="记录所有修改类 /api/* 请求（方法、路径、状态、操作者），不保存请求体；未授权或失败的写请求同样记录。这里展示最近 12 条，完整列表见 GET /api/audit（最多保留 500 条）。"
                actions={
                  <Button
                    variant="danger-ghost"
                    size="sm"
                    icon={<Trash2 className="h-3.5 w-3.5" />}
                    onClick={() => void clearAudit()}
                    loading={clearingAudit}
                    disabled={overview.audit.length === 0}
                  >
                    清空审计
                  </Button>
                }
              />
              {overview.audit.length === 0 ? (
                <EmptyState compact className="mt-4 border-dashed" icon={<FileClock className="h-5 w-5" />} title="暂无审计记录" description="对管理 API 进行写操作（创建、修改、删除）后，这里会出现操作记录。" />
              ) : (
                <ul className="mt-4 divide-y divide-line overflow-hidden rounded-xl border border-line">
                  {overview.audit.map((entry: AuditLogEntry) => (
                    <li key={entry.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3.5 py-2.5 text-xs">
                      <span className="font-mono text-[11px] text-ink-3">{formatTime(entry.ts)}</span>
                      <Badge
                        tone={entry.method === 'DELETE' ? 'err' : entry.method === 'POST' ? 'ok' : entry.method === 'PATCH' ? 'info' : 'neutral'}
                      >
                        {entry.method}
                      </Badge>
                      <code className="min-w-0 max-w-full break-all rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-ink-2">{entry.path}</code>
                      <span className={cn('ml-auto shrink-0 text-[11px]', entry.ok ? 'text-ink-3' : 'font-medium text-err')}>
                        {entry.status} · {ACTOR_LABEL[entry.actor] || entry.actor}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>

          <Notice tone="neutral">
            本页数据来自各服务的内存状态与持久化累计计数，刷新间隔由你手动控制；如需监控告警，可定时轮询 <code className="rounded bg-surface-3 px-1 font-mono text-[11px]">GET /api/overview</code>、<code className="rounded bg-surface-3 px-1 font-mono text-[11px]">GET /api/usage</code> 与{' '}
            <code className="rounded bg-surface-3 px-1 font-mono text-[11px]">GET /api/health</code>。
          </Notice>
        </div>
      ) : null}
    </div>
  )
}

function StatCard({
  icon,
  label,
  value,
  unit,
  hint,
  tone = 'neutral'
}: {
  icon: React.ReactNode
  label: string
  value: string
  unit: string
  hint: string
  tone?: 'ok' | 'warn' | 'neutral'
}) {
  return (
    <div className="rounded-2xl border border-line bg-surface px-4 py-3.5 shadow-card">
      <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-ink-3">
        <span className={tone === 'ok' ? 'text-ok' : tone === 'warn' ? 'text-warn' : 'text-ink-3'}>{icon}</span>
        {label}
      </div>
      <div className="mt-1.5 flex items-baseline gap-1.5">
        <span className="text-xl font-semibold tracking-tight text-ink">{value}</span>
        <span className="truncate text-[11px] text-ink-3">{unit}</span>
      </div>
      <div className="mt-0.5 truncate text-[11px] text-ink-3" title={hint}>
        {hint}
      </div>
    </div>
  )
}