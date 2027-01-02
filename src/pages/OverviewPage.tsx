import { useRefreshOnRouteActive } from '../hooks/useRefreshOnRouteActive'
import { useCallback, useEffect, useState } from 'react'
import {
  Activity,
  ArrowRight,
  BookOpen,
  Boxes,
  Brain,
  CalendarClock,
  ChevronRight,
  FileClock,
  KeyRound,
  Layers,
  MessageCircle,
  MessageSquareText,
  Plug,
  RefreshCw,
  Router
} from 'lucide-react'
import type { AuditLogEntry, GatewayKeyInfo, OverviewState } from '../../shared/types'
import { api, errorMessage } from '../api'
import type { Route } from '../navigation'
import { cn, formatCacheHitRate, formatNumber, formatTime, formatTokens } from '../utils'
import { UsageOverviewCard } from './usage/UsageDashboard'
import { Badge, Button, Card, PageHeader, PageState, SectionTitle, StatCard } from '../components/ui'

/**
 * Streamlined Service Overview page:
 * pure observability & fast navigation entry point (quota editing moved to KeysPage,
 * full audit trail moved to AuditPage).
 */
export function OverviewPage({ onNavigate }: { onNavigate: (route: Route) => void }) {
  const [overview, setOverview] = useState<OverviewState | null>(null)
  const [keys, setKeys] = useState<GatewayKeyInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')

  const load = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true)
      setLoadError('')
    }
    try {
      const [overviewRes, gatewayRes] = await Promise.all([api.getOverview(), api.getGateway()])
      setOverview(overviewRes)
      setKeys(gatewayRes.keys)
    } catch (error) {
      if (!silent) setLoadError(errorMessage(error))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useRefreshOnRouteActive('overview', () => {
    void load(true)
  })

  const counts = overview?.counts
  const totals = overview?.usage.totals
  const totalTokens = (totals?.promptTokens || 0) + (totals?.completionTokens || 0)
  const successRate =
    totals && totals.requests > 0 ? `${Math.round((totals.successRequests / totals.requests) * 1000) / 10}%` : '—'

  const enabledKeys = keys.filter((k) => k.enabled).length
  const quotaKeys = keys.filter((k) => Boolean(k.limits)).length
  const recentAudit: AuditLogEntry[] = (overview?.audit || []).slice(0, 5)

  return (
    <div>
      <PageHeader
        eyebrow="工作台"
        title="总览"
        description="全局服务运行状态、累计用量与模块快捷入口。"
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
        <PageState kind="loading" message="正在载入服务总览…" />
      ) : !overview && loadError ? (
        <PageState kind="error" message={loadError} onRetry={() => void load()} />
      ) : overview && counts && totals ? (
        <div className="space-y-5">
          {/* Primary 4 KPI tiles — balanced 4-col row, clickable to drill down */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <StatCard
              icon={<Boxes className="h-4 w-4" />}
              label="模型与 API 网关"
              value={formatNumber(counts.enabledModels)}
              unit="个可用模型"
              hint={`${counts.providers} 供应商 · 对外显示 ${counts.exposedModels} · 模型路由组 ${counts.modelGroups}`}
              tone={counts.gatewayEnabled ? 'ok' : 'warn'}
              onClick={() => onNavigate('providers')}
            />
            <StatCard
              icon={<Plug className="h-4 w-4" />}
              label="MCP 聚合网关"
              value={`${formatNumber(counts.mcpConnected)} / ${formatNumber(counts.mcpServers)}`}
              unit="已连接"
              hint={counts.mcpGatewayEnabled ? '聚合网关运行中' : '聚合网关已停用'}
              tone={counts.mcpGatewayEnabled ? 'ok' : 'warn'}
              onClick={() => onNavigate('mcp')}
            />
            <StatCard
              icon={<Router className="h-4 w-4" />}
              label="累计网关请求"
              value={formatNumber(totals.requests)}
              unit="次"
              hint={`成功率 ${successRate} · 成功 ${formatNumber(totals.successRequests)} 次`}
              tone="info"
              onClick={() => onNavigate('gateway')}
            />
            <StatCard
              icon={<Activity className="h-4 w-4" />}
              label="累计 Token"
              value={formatTokens(totalTokens)}
              unit="tokens"
              hint={`输入 ${formatTokens(totals.promptTokens)} · 输出 ${formatTokens(totals.completionTokens)} · 缓存 ${formatCacheHitRate(totals.cachedTokens, totals.promptTokens)}`}
              tone="brand"
              onClick={() => onNavigate('usage')}
            />
          </div>

          {/* Usage highlights */}
          <UsageOverviewCard usage={overview.usage} onOpenUsage={() => onNavigate('usage')} />

          {/* Balanced 2x3 module status grid */}
          <Card>
            <SectionTitle title="能力与扩展模块" subtitle="点击任意模块直接进入配置与管理。" />
            <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              <ModuleTile
                icon={<BookOpen className="h-4 w-4" />}
                title="知识库"
                metric={`${formatNumber(counts.knowledgeBases)} 个`}
                detail={`${formatNumber(counts.knowledgeDocuments)} 篇文档 · ${formatNumber(counts.knowledgeChunks)} 切片`}
                onClick={() => onNavigate('knowledge')}
              />
              <ModuleTile
                icon={<Brain className="h-4 w-4" />}
                title="长期记忆"
                metric={`${formatNumber(counts.memoryRecords)} 条`}
                detail="跨 Agent 命名空间记忆"
                onClick={() => onNavigate('memory')}
              />
              <ModuleTile
                icon={<MessageSquareText className="h-4 w-4" />}
                title="提示词库"
                metric={`${formatNumber(counts.promptTemplates)} 个`}
                detail="支持变量模板与 MCP Prompts"
                onClick={() => onNavigate('prompts')}
              />
              <ModuleTile
                icon={<Layers className="h-4 w-4" />}
                title="Skills"
                metric={`${formatNumber(counts.skills)} 个`}
                detail="技能包管理与分发"
                onClick={() => onNavigate('skills')}
              />
              <ModuleTile
                icon={<CalendarClock className="h-4 w-4" />}
                title="定时任务"
                metric={`${counts.tasksEnabled} / ${counts.tasks}`}
                detail="已启用任务 · Cron 与 Webhook"
                onClick={() => onNavigate('tasks')}
              />
              <ModuleTile
                icon={<MessageCircle className="h-4 w-4" />}
                title="频道与小工具"
                metric={`${counts.channelsEnabled + counts.miniAppsEnabled} 个启用`}
                detail={`${counts.channels} 个 IM 频道 · ${counts.miniApps} 个 Mini App`}
                onClick={() => onNavigate('channels')}
              />
            </div>
          </Card>

          {/* Compact Security & Governance shortcuts (replacing inline quota forms & audit dump) */}
          <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-2">
            <Card className="min-w-0">
              <SectionTitle
                icon={<KeyRound className="h-4 w-4" />}
                title="密钥与配额概览"
                subtitle="网关密钥、配额限制与 MCP 权限已统一归口管理。"
                actions={
                  <Button variant="secondary" size="sm" onClick={() => onNavigate('keys')}>
                    管理密钥
                    <ArrowRight className="h-3.5 w-3.5" />
                  </Button>
                }
              />
              <div className="mt-4 grid grid-cols-3 gap-2.5">
                <div className="min-w-0 rounded-xl border border-line bg-surface-2/60 px-2.5 py-3 sm:px-3.5">
                  <div className="text-xs text-ink-3">密钥总数</div>
                  <div className="mt-1 text-lg font-semibold text-ink tabular-nums">{formatNumber(keys.length)}</div>
                </div>
                <div className="min-w-0 rounded-xl border border-line bg-surface-2/60 px-2.5 py-3 sm:px-3.5">
                  <div className="text-xs text-ink-3">启用中</div>
                  <div className="mt-1 text-lg font-semibold text-ok tabular-nums">{formatNumber(enabledKeys)}</div>
                </div>
                <div className="min-w-0 rounded-xl border border-line bg-surface-2/60 px-2.5 py-3 sm:px-3.5">
                  <div className="text-xs text-ink-3">已设配额</div>
                  <div className="mt-1 text-lg font-semibold text-brand tabular-nums">{formatNumber(quotaKeys)}</div>
                </div>
              </div>
            </Card>

            <Card className="min-w-0">
              <SectionTitle
                icon={<FileClock className="h-4 w-4" />}
                title="最近管理审计"
                subtitle="仅展示最新 5 条写操作记录。"
                actions={
                  <Button variant="secondary" size="sm" onClick={() => onNavigate('audit')}>
                    查看全部
                    <ArrowRight className="h-3.5 w-3.5" />
                  </Button>
                }
              />
              {recentAudit.length === 0 ? (
                <div className="mt-4 rounded-xl border border-dashed border-line px-4 py-6 text-center text-xs text-ink-3">
                  暂无管理操作审计记录
                </div>
              ) : (
                <ul className="mt-4 divide-y divide-line overflow-hidden rounded-xl border border-line">
                  {recentAudit.map((entry) => (
                    <li key={entry.id} className="flex items-center gap-2 px-3 py-2 text-xs">
                      <Badge
                        tone={
                          entry.method === 'DELETE'
                            ? 'err'
                            : entry.method === 'POST'
                              ? 'ok'
                              : entry.method === 'PATCH'
                                ? 'info'
                                : 'neutral'
                        }
                      >
                        {entry.method}
                      </Badge>
                      <code className="min-w-0 flex-1 truncate font-mono text-xs text-ink-2">{entry.path}</code>
                      <span className={cn('shrink-0 font-mono text-[11.5px] tabular-nums', entry.ok ? 'text-ink-3' : 'font-medium text-err')}>
                        {entry.status}
                      </span>
                      <span className="hidden shrink-0 font-mono text-[11px] text-ink-3 tabular-nums sm:inline">
                        {formatTime(entry.ts)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function ModuleTile({
  icon,
  title,
  metric,
  detail,
  onClick
}: {
  icon: React.ReactNode
  title: string
  metric: string
  detail: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="group flex items-center gap-3 rounded-xl border border-line bg-surface-2/40 px-3.5 py-3 text-left transition-all hover:border-line-strong hover:bg-surface-2"
    >
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface text-ink-2 shadow-xs">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-[13.5px] font-semibold text-ink">{title}</span>
          <span className="shrink-0 font-mono text-xs font-medium text-ink-2 tabular-nums">{metric}</span>
        </div>
        <div className="mt-0.5 truncate text-xs text-ink-3">{detail}</div>
      </div>
      <ChevronRight className="h-4 w-4 shrink-0 text-ink-3 transition-transform group-hover:translate-x-0.5 group-hover:text-ink" />
    </button>
  )
}