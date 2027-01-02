import { useRefreshOnRouteActive } from '../hooks/useRefreshOnRouteActive'
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  Activity,
  Check,
  ChevronRight,
  CircleAlert,
  Clock,
  GripVertical,
  Layers,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  Trash2,
  X,
  Zap
} from 'lucide-react'
import type {
  ModelGroup,
  ModelGroupFailoverReason,
  ModelGroupMember,
  ModelGroupRetryReason,
  ModelGroupStrategy,
  ModelGroupView,
  ModelGroupsState,
  RealModelOption
} from '../../shared/types'
import { api, errorMessage } from '../api'
import { cn, formatCacheHitRate, formatDuration, formatNumber, formatTime, formatTokens } from '../utils'
import {
  Badge,
  Button,
  Card,
  ConfirmModal,
  Disclosure,
  EmptyState,
  Field,
  Input,
  Modal,
  Notice,
  PageHeader,
  PageState,
  Select,
  Switch,
  Tabs,
  useToast
} from '../components/ui'

const STRATEGY_LABEL: Record<ModelGroupStrategy, string> = {
  priority: '优先级',
  weighted: '权重随机',
  round_robin: '轮询'
}

const RETRY_OPTIONS: Array<{ value: ModelGroupRetryReason; label: string }> = [
  { value: 'timeout', label: '超时' },
  { value: 'rate_limit', label: '限流 429' },
  { value: 'server_error', label: '服务端错误 5xx' },
  { value: 'network', label: '网络错误' }
]

const FAILOVER_OPTIONS: Array<{ value: ModelGroupFailoverReason; label: string }> = [
  ...RETRY_OPTIONS,
  { value: 'auth', label: '鉴权失败 401/403' },
  { value: 'not_found', label: '模型不存在 404' }
]

const REASON_LABEL: Record<string, string> = Object.fromEntries(FAILOVER_OPTIONS.map((item) => [item.value, item.label]))

const EVENT_TONE: Record<string, 'ok' | 'err' | 'warn' | 'brand' | 'neutral'> = {
  failover: 'brand',
  failure: 'err',
  timeout: 'warn',
  rate_limit: 'warn',
  circuit_open: 'err',
  quota_exhausted: 'err',
  half_open: 'warn',
  health_ok: 'ok',
  health_fail: 'err',
  exhausted: 'err',
  unavailable: 'err',
  reset: 'brand',
  created: 'ok',
  updated: 'neutral'
}

type DetailTab = 'monitor' | 'config'

function strategySummaryShort(group: ModelGroup): string {
  if (group.strategy === 'priority') return '优先级'
  if (group.strategy === 'weighted') return '权重随机'
  if (!group.roundRobin.enabled) return '轮询→优先级'
  return group.roundRobin.weighted ? '加权轮询' : '轮询'
}

function strategySummary(group: ModelGroup): string {
  if (group.strategy === 'priority') return '优先级故障转移'
  if (group.strategy === 'weighted') return '按权重随机'
  if (!group.roundRobin.enabled) return '轮询（已关闭 → 优先级）'
  return group.roundRobin.weighted ? '加权平滑轮询' : '等权轮询'
}

function memberOptionLabel(model: RealModelOption): string {
  return model.publicDisplay === false ? `${model.providerName} · ${model.modelId}（仅内部）` : `${model.providerName} · ${model.modelId}`
}

/**
 * 模型路由组 page: compose multiple provider models (including models hidden from standalone public
 * display) into one high-availability gateway model with priority/weighted/round-robin routing,
 * failover, circuit breaking and optional active health checks.
 */
export function ModelGroupsPage({ active = true }: { active?: boolean }) {
  const { toast } = useToast()
  const [groupsState, setGroupsState] = useState<ModelGroupsState | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [detailTab, setDetailTab] = useState<DetailTab>('monitor')

  const [groupModalOpen, setGroupModalOpen] = useState(false)
  const [editingGroup, setEditingGroup] = useState<ModelGroup | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<ModelGroupView | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [busyId, setBusyId] = useState('')
  const [busyAction, setBusyAction] = useState('')

  const load = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true)
      setLoadError('')
    }
    try {
      setGroupsState(await api.getModelGroups())
    } catch (error) {
      if (!silent) setLoadError(errorMessage(error))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useRefreshOnRouteActive('groups', () => {
    void load(true)
  })

  // Live monitoring refresh for group runtime stats (only while this page is active).
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load(true)
    }, 5000)
    return () => window.clearInterval(timer)
  }, [active, load])

  const groups = groupsState?.groups || []
  const realModels = groupsState?.realModels || []

  const filteredGroups = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    if (!keyword) return groups
    return groups.filter((group) =>
      [group.name, group.description || '', strategySummaryShort(group), ...group.members.map((m) => m.model)].some((text) =>
        text.toLowerCase().includes(keyword)
      )
    )
  }, [groups, search])

  // Keep the selection valid as groups are added or removed.
  useEffect(() => {
    if (groups.length === 0) {
      if (selectedId !== null) setSelectedId(null)
      return
    }
    if (!selectedId || !groups.some((group) => group.id === selectedId)) {
      setSelectedId(groups[0].id)
    }
  }, [groups, selectedId])

  useEffect(() => {
    setDetailTab('monitor')
  }, [selectedId])

  const selectedGroup = useMemo(() => groups.find((group) => group.id === selectedId) || null, [groups, selectedId])

  // Track publicly displayed single model names so we can notify when a group shadows a single model.
  const publicSingleModelNames = useMemo(
    () => new Set(realModels.filter((model) => model.publicDisplay !== false).map((model) => model.modelId)),
    [realModels]
  )

  const counts = useMemo(() => {
    const enabled = groups.filter((group) => group.enabled).length
    const members = groups.reduce((sum, group) => sum + group.members.length, 0)
    return { total: groups.length, enabled, members }
  }, [groups])

  const openAddGroup = () => {
    setEditingGroup(null)
    setGroupModalOpen(true)
  }

  const runGroupAction = async (group: ModelGroupView, action: 'toggle' | 'health' | 'reset', nextEnabled?: boolean) => {
    if (busyId) return
    setBusyId(group.id)
    setBusyAction(action)
    try {
      const result =
        action === 'toggle'
          ? await api.updateModelGroup(group.id, { enabled: Boolean(nextEnabled) })
          : action === 'health'
            ? await api.healthCheckModelGroup(group.id)
            : await api.resetModelGroup(group.id)
      setGroupsState(result)
      toast(
        action === 'toggle'
          ? nextEnabled
            ? `模型路由组「${group.name}」已启用`
            : `模型路由组「${group.name}」已停用`
          : action === 'health'
            ? `已完成「${group.name}」的健康检查`
            : `已重置「${group.name}」的熔断与健康状态`
      )
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setBusyId('')
      setBusyAction('')
    }
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      setGroupsState(await api.deleteModelGroup(deleteTarget.id))
      toast(`已删除模型路由组「${deleteTarget.name}」`)
      setDeleteTarget(null)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setDeleting(false)
    }
  }

  const handleGroupSaved = (state: ModelGroupsState, message: string) => {
    const previousIds = new Set(groups.map((group) => group.id))
    setGroupsState(state)
    setGroupModalOpen(false)
    if (!editingGroup) {
      const created = state.groups.find((group) => !previousIds.has(group.id))
      if (created) setSelectedId(created.id)
    }
    setEditingGroup(null)
    toast(message)
  }

  return (
    <div>
      <PageHeader
        eyebrow="模型与网关"
        title="模型路由组"
        description="将多个供应商的模型组合为一个高可用网关模型，支持优先级、权重随机、轮询、自动故障转移与熔断；单模型的对外显示开关位于「模型服务」。"
        actions={
          <>
            <Button
              variant="ghost"
              size="sm"
              icon={<RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />}
              onClick={() => void load()}
              disabled={loading}
              className="hidden sm:inline-flex"
            >
              刷新
            </Button>
            <Button variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} onClick={openAddGroup}>
              新建模型路由组
            </Button>
          </>
        }
      />

      {loading && !groupsState ? (
        <PageState kind="loading" message="正在载入模型路由组…" />
      ) : !groupsState && loadError ? (
        <PageState kind="error" message={loadError} onRetry={() => void load()} />
      ) : groupsState ? (
        groups.length === 0 ? (
          <Card padded={false} className="overflow-hidden">
            <div className="grid-dots border-b border-line bg-surface-2/50 px-6 py-10 sm:px-10 sm:py-12">
              <EmptyState
                className="border-0 bg-transparent py-0"
                icon={<Layers className="h-6 w-6" />}
                title="还没有模型路由组"
                description="模型路由组可将多个供应商的模型聚合成一个对外名称（如 chat-pro），提供自动故障转移、权重分发、熔断保护与主动健康检查。即使成员模型在「模型服务」中关闭了「对外显示」，也依然可以加入模型路由组。"
              >
                <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={openAddGroup}>
                  新建模型路由组
                </Button>
              </EmptyState>
            </div>
            <div className="flex items-start gap-2 px-6 py-4 text-xs leading-relaxed text-ink-3 sm:px-10">
              <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                模型路由组名称直接作为客户端 <code className="font-mono">model</code> 参数；若与已开启「对外显示」的单模型同名，已启用的模型路由组优先级更高。
              </span>
            </div>
          </Card>
        ) : (
          <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[280px_minmax(0,1fr)] 2xl:grid-cols-[300px_minmax(0,1fr)]">
            {/* Left list */}
            <Card
              padded={false}
              className="flex max-h-[420px] flex-col overflow-hidden xl:sticky xl:top-6 xl:max-h-[calc(100vh-3rem)]"
            >
              <div className="border-b border-line px-3 pb-3 pt-3.5">
                <div className="flex items-center justify-between gap-2 px-1">
                  <div className="flex items-center gap-1.5">
                    <h2 className="text-[13px] font-semibold text-ink">模型路由组列表</h2>
                    <Badge tone="neutral">{counts.total}</Badge>
                  </div>
                  <Button
                    variant="soft"
                    size="icon-sm"
                    icon={<Plus className="h-4 w-4" />}
                    onClick={openAddGroup}
                    title="新建模型路由组"
                    aria-label="新建模型路由组"
                  />
                </div>
                <div className="mt-2.5 grid grid-cols-2 gap-1.5">
                  <ListStat label="已启用" value={`${counts.enabled}/${counts.total}`} />
                  <ListStat label="总成员数" value={String(counts.members)} />
                </div>
                <div className="relative mt-2.5">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-3" />
                  <Input
                    inputSize="sm"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder="搜索模型路由组名或成员…"
                    className="pl-8"
                    aria-label="搜索模型路由组"
                  />
                </div>
              </div>

              <div className="scroll-area flex-1 space-y-1 overflow-y-auto p-2">
                {filteredGroups.length === 0 ? (
                  <div className="px-3 py-6 text-center text-xs leading-relaxed text-ink-2">
                    没有符合条件的模型路由组。
                    <button
                      type="button"
                      className="ml-1 font-medium text-brand hover:underline"
                      onClick={() => setSearch('')}
                    >
                      清除搜索
                    </button>
                  </div>
                ) : (
                  filteredGroups.map((group) => {
                    const active = group.id === selectedId
                    const openCircuits = group.runtime.members.filter((member) => member.circuit === 'open').length
                    const unhealthy = group.runtime.members.filter((member) => member.health === 'unhealthy').length
                    const stopped = group.members.filter((member) => !member.enabled).length
                    const stateBadge = !group.enabled ? (
                      <Badge tone="neutral">停用</Badge>
                    ) : openCircuits > 0 ? (
                      <Badge tone="err">熔断 {openCircuits}</Badge>
                    ) : unhealthy > 0 ? (
                      <Badge tone="warn">不健康 {unhealthy}</Badge>
                    ) : stopped === group.members.length ? (
                      <Badge tone="warn">无可用成员</Badge>
                    ) : (
                      <Badge tone="ok">正常</Badge>
                    )
                    return (
                      <button
                        key={group.id}
                        type="button"
                        onClick={() => setSelectedId(group.id)}
                        aria-current={active ? 'true' : undefined}
                        className={cn(
                          'group flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left transition-colors',
                          active ? 'bg-brand-soft' : 'hover:bg-surface-2'
                        )}
                      >
                        <span
                          className={cn(
                            'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors',
                            active ? 'bg-brand text-white dark:text-[#22090d]' : 'bg-surface-3 text-ink-2'
                          )}
                        >
                          <Layers className="h-4 w-4" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span className={cn('truncate text-[13px] font-semibold', active ? 'text-brand' : 'text-ink')}>{group.name}</span>
                            {stateBadge}
                          </span>
                          <span className="mt-0.5 block truncate text-[11px] text-ink-3">
                            {strategySummaryShort(group)} · {group.members.length} 成员 · {formatNumber(group.runtime.stats.requests)} 请求
                          </span>
                        </span>
                        <ChevronRight className={cn('h-4 w-4 shrink-0 transition-colors', active ? 'text-brand' : 'text-ink-3/50 group-hover:text-ink-3')} />
                      </button>
                    )
                  })
                )}
              </div>

              <div className="border-t border-line bg-surface-2/50 px-3.5 py-2.5 text-[11px] leading-relaxed text-ink-3">
                模型路由组名即客户端 <code className="font-mono">model</code> 参数 · 监控每 5 秒自动刷新
              </div>
            </Card>

            {/* Right workspace */}
            <div className="min-w-0">
              {selectedGroup && (
                <GroupDetail
                  key={selectedGroup.id}
                  group={selectedGroup}
                  conflictModelName={publicSingleModelNames.has(selectedGroup.name) ? selectedGroup.name : undefined}
                  tab={detailTab}
                  onTabChange={setDetailTab}
                  busy={busyId === selectedGroup.id}
                  busyAction={busyAction}
                  onEdit={() => {
                    setEditingGroup(selectedGroup)
                    setGroupModalOpen(true)
                  }}
                  onDelete={() => setDeleteTarget(selectedGroup)}
                  onToggle={(enabled) => void runGroupAction(selectedGroup, 'toggle', enabled)}
                  onHealthCheck={() => void runGroupAction(selectedGroup, 'health')}
                  onReset={() => void runGroupAction(selectedGroup, 'reset')}
                />
              )}
            </div>
          </div>
        )
      ) : null}

      <GroupModal
        open={groupModalOpen}
        editing={editingGroup}
        models={realModels}
        minHealthIntervalMs={groupsState?.minHealthIntervalMs || 5000}
        onClose={() => {
          setGroupModalOpen(false)
          setEditingGroup(null)
        }}
        onSaved={handleGroupSaved}
      />

      <ConfirmModal
        open={Boolean(deleteTarget)}
        onClose={() => {
          if (!deleting) setDeleteTarget(null)
        }}
        onConfirm={() => void confirmDelete()}
        loading={deleting}
        title={`删除模型路由组「${deleteTarget?.name || ''}」？`}
        message="删除后该模型路由组名称不再可用，所有成员配置、熔断状态与监控事件会被清除；使用该组名的客户端请求将返回 404（除非存在同名且开启对外显示的单模型）。指向该模型路由组的别名将失效。此操作不可撤销。"
        confirmLabel="删除模型路由组"
      />
    </div>
  )
}

function ListStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-line bg-surface-2/60 px-2.5 py-1.5">
      <div className="text-[10.5px] leading-4 text-ink-3">{label}</div>
      <div className="truncate font-mono text-[13px] font-semibold leading-5 text-ink">{value}</div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Group detail
// ---------------------------------------------------------------------------

function GroupDetail({
  group,
  conflictModelName,
  tab,
  onTabChange,
  busy,
  busyAction,
  onEdit,
  onDelete,
  onToggle,
  onHealthCheck,
  onReset
}: {
  group: ModelGroupView
  conflictModelName?: string
  tab: DetailTab
  onTabChange: (tab: DetailTab) => void
  busy: boolean
  busyAction: string
  onEdit: () => void
  onDelete: () => void
  onToggle: (enabled: boolean) => void
  onHealthCheck: () => void
  onReset: () => void
}) {
  const runtime = group.runtime
  const openCircuits = runtime.members.filter((member) => member.circuit === 'open').length
  const unhealthy = runtime.members.filter((member) => member.health === 'unhealthy').length

  return (
    <Card padded={false} className="overflow-hidden">
      <div className="p-4 sm:p-5">
        <div className="flex flex-col gap-4 xl:flex-row xl:items-start xl:justify-between">
          <div className="flex min-w-0 items-start gap-3.5">
            <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-brand-soft text-brand">
              <Layers className="h-5 w-5" />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                <h2 className="break-words text-lg font-semibold tracking-tight text-ink">{group.name}</h2>
                <Badge tone="brand">{strategySummary(group)}</Badge>
                <Badge tone={group.enabled ? 'ok' : 'neutral'}>{group.enabled ? '已启用' : '已停用'}</Badge>
                <Badge tone="neutral">{group.members.length} 个成员</Badge>
                {runtime.healthCheckRunning && <Badge tone="info">健康检查中</Badge>}
              </div>
              {group.description && <p className="mt-1 max-w-2xl text-xs leading-relaxed text-ink-2">{group.description}</p>}
              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ink-3">
                <span>超时 {formatDuration(group.timeoutMs)}</span>
                <span>重试 {group.retries} 次（退避 {group.retryBackoffMs} ms）</span>
                <span>
                  熔断 {group.circuitBreaker.enabled ? `${group.circuitBreaker.failureThreshold} 次 / ${Math.round(group.circuitBreaker.cooldownMs / 1000)}s` : '关闭'}
                </span>
                <span>健康检查 {group.healthCheck.enabled ? `每 ${Math.round(group.healthCheck.intervalMs / 1000)}s` : '关闭'}</span>
                {runtime.nextHealthCheckAt && <span>下次检查 {formatTime(runtime.nextHealthCheckAt)}</span>}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <div className="mr-1 flex items-center gap-2 rounded-lg border border-line bg-surface-2 px-2.5 py-1.5">
              <span className="text-[11.5px] font-medium text-ink-2">启用</span>
              <Switch checked={group.enabled} onChange={onToggle} disabled={busy} label={`启用模型路由组 ${group.name}`} />
            </div>
            <Button
              variant="ghost"
              size="sm"
              icon={<Activity className={cn('h-3.5 w-3.5', busy && busyAction === 'health' && 'animate-spin')} />}
              onClick={onHealthCheck}
              disabled={busy}
            >
              健康检查
            </Button>
            <Button variant="ghost" size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={onReset} disabled={busy}>
              重置熔断
            </Button>
            <Button variant="secondary" size="sm" icon={<Pencil className="h-3.5 w-3.5" />} onClick={onEdit}>
              编辑配置
            </Button>
            <Button
              variant="danger-ghost"
              size="icon-sm"
              icon={<Trash2 className="h-3.5 w-3.5" />}
              onClick={onDelete}
              title="删除模型路由组"
              aria-label={`删除模型路由组 ${group.name}`}
            />
          </div>
        </div>

        {conflictModelName && group.enabled && (
          <Notice tone="warn" className="mt-4 text-[12px]">
            存在同名且开启了「对外显示」的单模型「<code className="font-mono">{conflictModelName}</code>」：<span className="font-semibold">模型路由组优先</span>，客户端使用{' '}
            <code className="font-mono">{conflictModelName}</code> 将调用本模型路由组；该单模型当前被覆盖。停用、改名或删除本模型路由组后自动恢复。
          </Notice>
        )}
        {conflictModelName && !group.enabled && (
          <Notice tone="info" className="mt-4 text-[12px]">
            存在同名且开启了「对外显示」的单模型「<code className="font-mono">{conflictModelName}</code>」：本模型路由组当前已停用，客户端使用{' '}
            <code className="font-mono">{conflictModelName}</code> 将直接调用该单模型；启用本模型路由组后该名称将优先调用模型路由组。
          </Notice>
        )}

        <Tabs<'monitor' | 'config'>
          className="mt-4"
          value={tab}
          onChange={onTabChange}
          options={[
            { value: 'monitor', label: '概览监控', icon: <Activity className="h-3.5 w-3.5" /> },
            { value: 'config', label: '成员与策略', icon: <Settings2 className="h-3.5 w-3.5" /> }
          ]}
          extra={
            tab === 'monitor'
              ? `熔断中 ${openCircuits} · 不健康 ${unhealthy} · 每 5 秒刷新`
              : '修改成员或策略请点击「编辑配置」'
          }
        />

        {tab === 'monitor' ? <MonitorTab group={group} /> : <ConfigTab group={group} />}
      </div>
    </Card>
  )
}

function MonitorTab({ group }: { group: ModelGroupView }) {
  const runtime = group.runtime
  const stats = runtime.stats
  const successRate = stats.requests > 0 ? Math.round((stats.successes / stats.requests) * 1000) / 10 : null
  const failoverRate = stats.failoverRequests > 0 ? Math.round((stats.failoverSuccesses / stats.failoverRequests) * 1000) / 10 : null
  const runtimeByMember = new Map(runtime.members.map((member) => [member.memberId, member]))

  return (
    <div className="pt-4">
      <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        <MiniStat label="请求数" value={formatNumber(stats.requests)} hint={`成功 ${formatNumber(stats.successes)} · 失败 ${formatNumber(stats.failures)}`} />
        <MiniStat label="成功率" value={successRate === null ? '—' : `${successRate}%`} hint={`共尝试 ${formatNumber(stats.totalAttempts)} 次`} />
        <MiniStat
          label="故障转移"
          value={formatNumber(stats.failoverSuccesses)}
          hint={failoverRate === null ? '暂无转移' : `${failoverRate}% 转移请求成功`}
        />
        <MiniStat
          label="Token 用量"
          value={formatTokens(stats.promptTokens + stats.completionTokens)}
          hint={`输入 ${formatTokens(stats.promptTokens)} · 输出 ${formatTokens(stats.completionTokens)} · 缓存 ${formatCacheHitRate(stats.cachedTokens, stats.promptTokens)}`}
        />
      </div>

      <div className="mt-5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[13px] font-semibold text-ink">成员状态（{group.members.length}）</h3>
          <span className="text-[11px] text-ink-3">健康检查与熔断状态保存在内存中，重启或编辑配置后重置</span>
        </div>
        <div className="space-y-2">
          {group.members.map((member) => {
            const rt = runtimeByMember.get(member.id)
            if (!rt) return null
            return <MemberRuntimeRow key={member.id} member={member} runtime={rt} />
          })}
        </div>
      </div>

      <div className="mt-5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[13px] font-semibold text-ink">最近事件与监控（{runtime.events.length}）</h3>
          <span className="text-[11px] text-ink-3">保留最近 50 条：故障转移、熔断、健康检查等</span>
        </div>
        {runtime.events.length === 0 ? (
          <div className="rounded-xl border border-dashed border-line px-4 py-6 text-center text-xs text-ink-3">
            暂无事件。发起请求或执行健康检查后，这里会记录故障转移、熔断与健康状态变化。
          </div>
        ) : (
          <ul className="max-h-72 divide-y divide-line overflow-y-auto rounded-xl border border-line bg-surface">
            {runtime.events.map((event) => (
              <li key={event.id} className="flex items-start gap-2 px-3.5 py-2 text-[11.5px] leading-relaxed">
                <span className="w-14 shrink-0 font-mono text-[10.5px] text-ink-3">{formatTime(event.ts)}</span>
                <Badge tone={EVENT_TONE[event.type] || 'neutral'}>{event.type}</Badge>
                <span className="min-w-0 flex-1 break-words text-ink-2">{event.message}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

function MemberRuntimeRow({
  member,
  runtime
}: {
  member: ModelGroupMember
  runtime: ModelGroupView['runtime']['members'][number]
}) {
  const cooldown = runtime.circuit === 'open' && runtime.circuitOpenUntil ? Math.max(0, Math.ceil((runtime.circuitOpenUntil - Date.now()) / 1000)) : 0
  const avgLatency = runtime.stats.attempts > 0 ? Math.round(runtime.stats.totalLatencyMs / runtime.stats.attempts) : null

  return (
    <div className={cn('rounded-xl border px-3.5 py-3', member.enabled ? 'border-line bg-surface-2/40' : 'border-dashed border-line bg-surface-2/20 opacity-70')}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[13px] font-semibold text-ink">{runtime.providerName || '未知供应商'}</span>
        {!member.enabled && <Badge tone="neutral">成员已停用</Badge>}
        {runtime.quotaExhausted && <Badge tone="err">额度熔断</Badge>}
        <Badge tone={runtime.health === 'healthy' ? 'ok' : runtime.health === 'unhealthy' ? 'err' : 'neutral'}>
          {runtime.health === 'healthy' ? '健康' : runtime.health === 'unhealthy' ? '健康检查不通过' : '健康未知'}
        </Badge>
        <Badge tone={runtime.circuit === 'closed' ? 'ok' : runtime.circuit === 'half_open' ? 'warn' : 'err'}>
          {runtime.circuit === 'closed' ? '熔断关闭' : runtime.circuit === 'half_open' ? '半开探测' : `熔断打开${cooldown > 0 ? `（${cooldown}s）` : ''}`}
        </Badge>
        {runtime.available ? <Badge tone="ok">可用</Badge> : <Badge tone="err">{runtime.quotaExhausted ? '额度用尽' : '当前跳过'}</Badge>}
      </div>
      {runtime.quotaExhausted && runtime.quotaMessage && (
        <div className="mt-1.5 flex items-start gap-1.5 rounded-lg bg-err-soft px-2.5 py-1.5 text-[11.5px] leading-relaxed text-err">
          <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="break-words">{runtime.quotaMessage}；额度重置后自动恢复。</span>
        </div>
      )}
      <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-ink-3">
        <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[10.5px] text-ink-2">{member.model}</code>
        <span className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[10.5px]">P{member.priority}</span>
        <span className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[10.5px]">W{member.weight}</span>
        <span>
          尝试 {runtime.stats.attempts} · 成功 {runtime.stats.successes} · 失败 {runtime.stats.failures} · 超时 {runtime.stats.timeouts} · 限流 {runtime.stats.rateLimits}
        </span>
        {avgLatency !== null && <span>平均 {formatDuration(avgLatency)}</span>}
        {runtime.lastLatencyMs !== null && <span>最近 {formatDuration(runtime.lastLatencyMs)}</span>}
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-ink-3">
        <span>上次成功 {runtime.lastSuccessAt ? formatTime(runtime.lastSuccessAt) : '—'}</span>
        <span>· 上次失败 {runtime.lastFailureAt ? formatTime(runtime.lastFailureAt) : '—'}</span>
        {runtime.lastHealthCheckAt && <span>· 健康检查 {formatTime(runtime.lastHealthCheckAt)}</span>}
      </div>
      {runtime.lastError && (
        <div className="mt-1.5 flex items-start gap-1.5 rounded-lg bg-err-soft px-2.5 py-1.5 text-[11.5px] leading-relaxed text-err">
          <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="break-words">
            {runtime.lastFailureReason ? `[${runtime.lastFailureReason}] ` : ''}
            {runtime.lastError}
          </span>
        </div>
      )}
    </div>
  )
}

function ConfigTab({ group }: { group: ModelGroupView }) {
  const runtimeByMember = new Map(group.runtime.members.map((member) => [member.memberId, member]))
  const cb = group.circuitBreaker
  const hc = group.healthCheck

  return (
    <div className="space-y-4 pt-4">
      <div>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[13px] font-semibold text-ink">成员模型（{group.members.length}）</h3>
          <span className="text-[11px] text-ink-3">成员可来自任意已启用供应商（不要求开启对外显示）；弹窗中拖动成员调整优先级（1 起自动编号），按优先级从小到大尝试，同优先级按权重从高到低</span>
        </div>
        <div className="overflow-x-auto rounded-xl border border-line">
          <table className="w-full min-w-[560px] border-collapse text-left text-xs">
            <thead className="bg-surface-2 text-[11px] text-ink-3">
              <tr className="border-b border-line">
                <th className="px-3.5 py-2 font-semibold">成员模型</th>
                <th className="px-3 py-2 font-semibold">供应商</th>
                <th className="px-3 py-2 text-right font-semibold">优先级</th>
                <th className="px-3 py-2 text-right font-semibold">权重</th>
                <th className="px-3.5 py-2 text-right font-semibold">状态</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {group.members.map((member) => (
                <tr key={member.id} className={cn('hover:bg-surface-2/60', !member.enabled && 'opacity-70')}>
                  <td className="px-3.5 py-2.5">
                    <div className="break-all font-mono text-[11.5px] font-medium text-ink">{member.model}</div>
                  </td>
                  <td className="px-3 py-2.5 text-[11.5px] text-ink-2">{runtimeByMember.get(member.id)?.providerName || '—'}</td>
                  <td className="px-3 py-2.5 text-right font-mono text-[11.5px] text-ink-2">P{member.priority}</td>
                  <td className="px-3 py-2.5 text-right font-mono text-[11.5px] text-ink-2">W{member.weight}</td>
                  <td className="px-3.5 py-2.5 text-right">
                    <Badge tone={member.enabled ? 'ok' : 'neutral'}>{member.enabled ? '已启用' : '已停用'}</Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
        <div className="rounded-xl border border-line bg-surface-2/30 p-3.5">
          <div className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold text-ink">
            <Clock className="h-3.5 w-3.5 text-brand" />
            选择、超时与重试
          </div>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 text-[12px]">
            <ConfigRow label="选择策略" value={STRATEGY_LABEL[group.strategy]} />
            <ConfigRow label="轮询" value={group.strategy === 'round_robin' ? (group.roundRobin.enabled ? (group.roundRobin.weighted ? '加权平滑轮询' : '等权轮询') : '关闭（回退为优先级）') : '未使用'} />
            <ConfigRow label="单次尝试超时" value={formatDuration(group.timeoutMs)} />
            <ConfigRow label="同成员重试" value={`${group.retries} 次 · 退避基数 ${group.retryBackoffMs} ms`} />
            <ConfigRow
              label="可重试原因"
              value={group.retryOn.length > 0 ? group.retryOn.map((reason) => REASON_LABEL[reason] || reason).join('、') : '不重试'}
              className="col-span-2"
            />
            <ConfigRow
              label="故障转移触发原因"
              value={group.failoverOn.length > 0 ? group.failoverOn.map((reason) => REASON_LABEL[reason] || reason).join('、') : '不切换'}
              className="col-span-2"
            />
          </dl>
          <p className="mt-2.5 text-[11px] leading-relaxed text-ink-3">400 / 413 / 422 属于请求本身错误，始终不重试、不切换、不计熔断。</p>
        </div>

        <div className="space-y-4">
          <div className="rounded-xl border border-line bg-surface-2/30 p-3.5">
            <div className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold text-ink">
              <Zap className="h-3.5 w-3.5 text-warn" />
              熔断器
              <Badge tone={cb.enabled ? 'ok' : 'neutral'}>{cb.enabled ? '已启用' : '已关闭'}</Badge>
            </div>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 text-[12px]">
              <ConfigRow label="失败阈值" value={`${cb.failureThreshold} 次`} />
              <ConfigRow label="统计窗口" value={formatDuration(cb.failureWindowMs)} />
              <ConfigRow label="冷却时间" value={formatDuration(cb.cooldownMs)} />
              <ConfigRow label="半开探测并发" value={`${cb.halfOpenMaxAttempts}`} />
            </dl>
          </div>

          <div className="rounded-xl border border-line bg-surface-2/30 p-3.5">
            <div className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold text-ink">
              <ShieldCheck className="h-3.5 w-3.5 text-ok" />
              主动健康检查
              <Badge tone={hc.enabled ? 'ok' : 'neutral'}>{hc.enabled ? '已启用' : '默认关闭'}</Badge>
            </div>
            {hc.enabled ? (
              <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 text-[12px]">
                <ConfigRow label="检查间隔" value={formatDuration(hc.intervalMs)} />
                <ConfigRow label="探测超时" value={formatDuration(hc.timeoutMs)} />
                <ConfigRow label="连续失败阈值" value={`${hc.failureThreshold} 次`} />
                <ConfigRow label="探测提示词" value={hc.prompt || 'ping'} />
              </dl>
            ) : (
              <p className="text-[11.5px] leading-relaxed text-ink-3">
                未开启定时探测，仅根据真实请求结果与熔断器被动判断健康状态；仍可随时点击右上角「健康检查」手动触发一次 max_tokens=1 的探测。
              </p>
            )}
          </div>
        </div>
      </div>

      <div className="flex items-start gap-2 rounded-xl border border-line bg-surface-2/60 px-3.5 py-3 text-xs leading-relaxed text-ink-3">
        <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>
          调用方式：<code className="font-mono">{'POST /v1/chat/completions'}</code>（以及 <code className="font-mono">/v1/messages</code>、<code className="font-mono">/v1/responses</code>、Playground、定时任务、IM 频道）的 <code className="font-mono">model</code> 直接填模型路由组名称即可；故障转移只发生在响应开始输出之前，流式响应中途断开不会重新切换。
        </span>
      </div>
    </div>
  )
}

function ConfigRow({ label, value, className }: { label: string; value: string; className?: string }) {
  return (
    <div className={cn('min-w-0', className)}>
      <dt className="text-[11px] text-ink-3">{label}</dt>
      <dd className="mt-0.5 break-words text-[12px] font-medium text-ink">{value}</dd>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Group create / edit modal
// ---------------------------------------------------------------------------

interface MemberDraft {
  id?: string
  model: string
  priority: string
  weight: string
  enabled: boolean
}

interface GroupFormState {
  name: string
  description: string
  enabled: boolean
  strategy: ModelGroupStrategy
  timeoutMs: string
  retries: string
  retryBackoffMs: string
  retryOn: ModelGroupRetryReason[]
  failoverOn: ModelGroupFailoverReason[]
  roundRobinEnabled: boolean
  roundRobinWeighted: boolean
  cbEnabled: boolean
  cbThreshold: string
  cbWindow: string
  cbCooldown: string
  cbHalfOpen: string
  hcEnabled: boolean
  hcInterval: string
  hcTimeout: string
  hcThreshold: string
  hcPrompt: string
  members: MemberDraft[]
}

const DEFAULT_FORM: GroupFormState = {
  name: '',
  description: '',
  enabled: true,
  strategy: 'priority',
  timeoutMs: '30000',
  retries: '0',
  retryBackoffMs: '200',
  retryOn: ['timeout', 'rate_limit', 'server_error', 'network'],
  failoverOn: ['timeout', 'rate_limit', 'server_error', 'network', 'auth', 'not_found'],
  roundRobinEnabled: true,
  roundRobinWeighted: false,
  cbEnabled: true,
  cbThreshold: '3',
  cbWindow: '60000',
  cbCooldown: '30000',
  cbHalfOpen: '1',
  hcEnabled: false,
  hcInterval: '60000',
  hcTimeout: '10000',
  hcThreshold: '2',
  hcPrompt: 'ping',
  members: []
}

function renumberMembers(members: MemberDraft[]): MemberDraft[] {
  let changed = false
  const next = members.map((member, index) => {
    const priority = String(index + 1)
    if (member.priority === priority) return member
    changed = true
    return { ...member, priority }
  })
  return changed ? next : members
}

function reorderMembers(members: MemberDraft[], from: number, to: number): MemberDraft[] {
  if (from === to || from < 0 || to < 0 || from >= members.length || to >= members.length) return members
  const next = [...members]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved)
  return renumberMembers(next)
}

function normalizeMemberOrder(members: MemberDraft[], strategy: ModelGroupStrategy, roundRobinEnabled: boolean): MemberDraft[] {
  if (strategy === 'round_robin' && roundRobinEnabled) return renumberMembers(members)
  return renumberMembers(
    members
      .map((member, index) => ({ member, index }))
      .sort((a, b) => {
        const priorityDiff = (Number(a.member.priority) || 0) - (Number(b.member.priority) || 0)
        if (priorityDiff !== 0) return priorityDiff
        const weightDiff = (Number(b.member.weight) || 0) - (Number(a.member.weight) || 0)
        if (weightDiff !== 0) return weightDiff
        return a.index - b.index
      })
      .map((item) => item.member)
  )
}

function formFromGroup(group: ModelGroup): GroupFormState {
  return {
    name: group.name,
    description: group.description || '',
    enabled: group.enabled,
    strategy: group.strategy,
    timeoutMs: String(group.timeoutMs),
    retries: String(group.retries),
    retryBackoffMs: String(group.retryBackoffMs),
    retryOn: [...group.retryOn],
    failoverOn: [...group.failoverOn],
    roundRobinEnabled: group.roundRobin.enabled,
    roundRobinWeighted: group.roundRobin.weighted,
    cbEnabled: group.circuitBreaker.enabled,
    cbThreshold: String(group.circuitBreaker.failureThreshold),
    cbWindow: String(group.circuitBreaker.failureWindowMs),
    cbCooldown: String(group.circuitBreaker.cooldownMs),
    cbHalfOpen: String(group.circuitBreaker.halfOpenMaxAttempts),
    hcEnabled: group.healthCheck.enabled,
    hcInterval: String(group.healthCheck.intervalMs),
    hcTimeout: String(group.healthCheck.timeoutMs),
    hcThreshold: String(group.healthCheck.failureThreshold),
    hcPrompt: group.healthCheck.prompt || 'ping',
    members: normalizeMemberOrder(
      group.members.map((member) => ({
        id: member.id,
        model: member.model,
        priority: String(member.priority),
        weight: String(member.weight),
        enabled: member.enabled
      })),
      group.strategy,
      group.roundRobin.enabled
    )
  }
}

function GroupModal({
  open,
  editing,
  models,
  minHealthIntervalMs,
  onClose,
  onSaved
}: {
  open: boolean
  editing: ModelGroup | null
  models: RealModelOption[]
  minHealthIntervalMs: number
  onClose: () => void
  onSaved: (state: ModelGroupsState, message: string) => void
}) {
  const { toast } = useToast()
  const [modalTab, setModalTab] = useState<'basic' | 'resilience'>('basic')
  const [form, setForm] = useState<GroupFormState>(DEFAULT_FORM)
  const [pickModel, setPickModel] = useState('')
  const [modelQuery, setModelQuery] = useState('')
  const [modelMenuOpen, setModelMenuOpen] = useState(false)
  const [activeModelIndex, setActiveModelIndex] = useState(0)
  const [dragState, setDragState] = useState<{ from: number; to: number } | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const modelPickerRef = useRef<HTMLDivElement | null>(null)
  const memberRowsRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{ pointerId: number; from: number; to: number } | null>(null)

  useEffect(() => {
    if (!open) return
    setModalTab('basic')
    setForm(editing ? formFromGroup(editing) : { ...DEFAULT_FORM, members: [] })
    setPickModel('')
    setModelQuery('')
    setModelMenuOpen(false)
    setActiveModelIndex(0)
    setDragState(null)
    setError('')
  }, [open, editing])

  const usedModels = useMemo(() => new Set(form.members.map((member) => member.model)), [form.members])
  const addableModels = useMemo(() => models.filter((model) => !usedModels.has(model.target)), [models, usedModels])

  useEffect(() => {
    if (!open) return
    if (pickModel && !usedModels.has(pickModel) && addableModels.some((model) => model.target === pickModel)) return
    setPickModel(addableModels[0]?.target || '')
  }, [open, pickModel, usedModels, addableModels])

  const selectedModel = useMemo(() => addableModels.find((model) => model.target === pickModel) || null, [addableModels, pickModel])
  const filteredAddable = useMemo(() => {
    const tokens = modelQuery.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) return addableModels
    return addableModels.filter((model) => {
      const haystack = `${memberOptionLabel(model)} ${model.providerName} ${model.modelId} ${model.target}`.toLowerCase()
      return tokens.every((token) => haystack.includes(token))
    })
  }, [addableModels, modelQuery])
  const activeIndex = filteredAddable.length === 0 ? 0 : Math.min(activeModelIndex, filteredAddable.length - 1)
  const effectivePick = modelMenuOpen ? filteredAddable[activeIndex] || null : selectedModel

  const openModelPicker = () => {
    if (addableModels.length === 0 || form.members.length >= 20) return
    setModelQuery('')
    setModelMenuOpen(true)
    const selectedIndex = addableModels.findIndex((model) => model.target === pickModel)
    setActiveModelIndex(selectedIndex >= 0 ? selectedIndex : 0)
  }

  const selectPickModel = (target: string) => {
    setPickModel(target)
    setModelQuery('')
    setModelMenuOpen(false)
  }

  useEffect(() => {
    if (!modelMenuOpen) return
    const handlePointerDown = (event: PointerEvent) => {
      if (modelPickerRef.current && !modelPickerRef.current.contains(event.target as Node)) {
        setModelMenuOpen(false)
        setModelQuery('')
      }
    }
    window.addEventListener('pointerdown', handlePointerDown)
    return () => window.removeEventListener('pointerdown', handlePointerDown)
  }, [modelMenuOpen])

  const moveMember = useCallback((from: number, to: number) => {
    setForm((prev) => ({ ...prev, members: reorderMembers(prev.members, from, to) }))
  }, [])

  useEffect(() => {
    if (!open) return
    const handlePointerMove = (event: PointerEvent) => {
      const drag = dragRef.current
      if (!drag || event.pointerId !== drag.pointerId) return
      const container = memberRowsRef.current
      if (!container) return
      const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-member-row]'))
      if (rows.length === 0) return
      let target = -1
      for (let i = 0; i < rows.length; i++) {
        const rect = rows[i].getBoundingClientRect()
        if (event.clientY >= rect.top && event.clientY <= rect.bottom) {
          target = i
          break
        }
      }
      if (target < 0) {
        if (event.clientY < rows[0].getBoundingClientRect().top) target = 0
        else if (event.clientY > rows[rows.length - 1].getBoundingClientRect().bottom) target = rows.length - 1
      }
      if (target >= 0 && target !== drag.to) {
        drag.to = target
        setDragState({ from: drag.from, to: target })
      }
    }
    const finishDrag = (event: PointerEvent) => {
      const drag = dragRef.current
      if (!drag || event.pointerId !== drag.pointerId) return
      dragRef.current = null
      setDragState(null)
      if (drag.from !== drag.to) moveMember(drag.from, drag.to)
    }
    const cancelDrag = (event: PointerEvent) => {
      const drag = dragRef.current
      if (!drag || event.pointerId !== drag.pointerId) return
      dragRef.current = null
      setDragState(null)
    }
    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', finishDrag)
    window.addEventListener('pointercancel', cancelDrag)
    return () => {
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', finishDrag)
      window.removeEventListener('pointercancel', cancelDrag)
      dragRef.current = null
      setDragState(null)
    }
  }, [open, moveMember])

  const focusDragHandle = (index: number) => {
    requestAnimationFrame(() => {
      memberRowsRef.current?.querySelector<HTMLButtonElement>(`[data-drag-handle="${index}"]`)?.focus()
    })
  }

  const patch = (partial: Partial<GroupFormState>) => setForm((prev) => ({ ...prev, ...partial }))

  const toggleReason = <T extends string>(field: 'retryOn' | 'failoverOn', value: T) => {
    setForm((prev) => {
      const list = prev[field] as string[]
      const next = list.includes(value) ? list.filter((item) => item !== value) : [...list, value]
      return { ...prev, [field]: next } as GroupFormState
    })
  }

  const addMember = () => {
    const model = effectivePick?.target
    if (!model || form.members.length >= 20) return
    setForm((prev) => ({
      ...prev,
      members: renumberMembers([
        ...prev.members,
        {
          model,
          priority: String(prev.members.length + 1),
          weight: '1',
          enabled: true
        }
      ])
    }))
    setPickModel('')
    setModelQuery('')
    setModelMenuOpen(false)
    setActiveModelIndex(0)
  }

  const updateMember = (index: number, partial: Partial<MemberDraft>) => {
    setForm((prev) => ({ ...prev, members: prev.members.map((member, i) => (i === index ? { ...member, ...partial } : member)) }))
  }

  const removeMember = (index: number) => {
    setForm((prev) => ({ ...prev, members: renumberMembers(prev.members.filter((_, i) => i !== index)) }))
  }

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (saving) return
    if (!form.name.trim()) {
      setModalTab('basic')
      setError('请填写模型路由组名称')
      return
    }
    if (form.members.length === 0) {
      setModalTab('basic')
      setError('请至少添加一个成员模型')
      return
    }
    setSaving(true)
    setError('')
    try {
      const payload: Record<string, unknown> = {
        name: form.name.trim(),
        description: form.description.trim(),
        enabled: form.enabled,
        strategy: form.strategy,
        timeoutMs: Number(form.timeoutMs),
        retries: Number(form.retries),
        retryBackoffMs: Number(form.retryBackoffMs),
        retryOn: form.retryOn,
        failoverOn: form.failoverOn,
        roundRobin: { enabled: form.roundRobinEnabled, weighted: form.roundRobinWeighted },
        circuitBreaker: {
          enabled: form.cbEnabled,
          failureThreshold: Number(form.cbThreshold),
          failureWindowMs: Number(form.cbWindow),
          cooldownMs: Number(form.cbCooldown),
          halfOpenMaxAttempts: Number(form.cbHalfOpen)
        },
        healthCheck: {
          enabled: form.hcEnabled,
          intervalMs: Number(form.hcInterval),
          timeoutMs: Number(form.hcTimeout),
          failureThreshold: Number(form.hcThreshold),
          prompt: form.hcPrompt.trim() || 'ping'
        },
        members: form.members.map((member, index) => ({
          ...(member.id ? { id: member.id } : {}),
          model: member.model,
          priority: index + 1,
          weight: Number(member.weight),
          enabled: member.enabled
        }))
      }
      const result = editing ? await api.updateModelGroup(editing.id, payload) : await api.createModelGroup(payload)
      onSaved(result, editing ? `模型路由组「${form.name.trim()}」已更新` : `模型路由组「${form.name.trim()}」已创建`)
    } catch (err) {
      const message = errorMessage(err)
      setError(message)
      toast(message, 'error')
    } finally {
      setSaving(false)
    }
  }

  const resilienceSummary = [
    `超时 ${form.timeoutMs}ms`,
    `重试 ${form.retries} 次`,
    form.cbEnabled ? '熔断已开' : '熔断关',
    form.hcEnabled ? '主动检查开' : '被动检查'
  ].join(' · ')

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!saving) onClose()
      }}
      size="xl"
      title={editing ? '编辑模型路由组' : '新建模型路由组'}
      description="将多个供应商的模型组合为一个高可用网关模型 ID，支持优先级、权重随机与轮询调度。"
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
          <Layers className="h-4 w-4" />
        </span>
      }
      footer={
        <>
          <div className="mr-auto flex items-center gap-2">
            <Switch checked={form.enabled} onChange={(next) => patch({ enabled: next })} label="启用模型路由组" />
            <span className="text-xs font-medium text-ink-2">{form.enabled ? '启用模型路由组' : '已停用'}</span>
          </div>
          <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button
            type="submit"
            form="model-group-form"
            variant="primary"
            size="sm"
            loading={saving}
            disabled={!form.name.trim() || form.members.length === 0}
          >
            {editing ? '保存修改' : '创建模型路由组'}
          </Button>
        </>
      }
    >
      <form id="model-group-form" onSubmit={submit} className="space-y-4">
        <Tabs<'basic' | 'resilience'>
          value={modalTab}
          onChange={setModalTab}
          options={[
            { value: 'basic', label: '基础与成员', icon: <Layers className="h-3.5 w-3.5" />, count: form.members.length },
            { value: 'resilience', label: '容错与监控', icon: <ShieldCheck className="h-3.5 w-3.5" /> }
          ]}
          extra={modalTab === 'resilience' ? resilienceSummary : `策略：${STRATEGY_LABEL[form.strategy]}`}
        />

        {modalTab === 'basic' && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <Field label="模型路由组名称（客户端 model ID）" htmlFor="mg-name" required>
                <Input id="mg-name" value={form.name} onChange={(event) => patch({ name: event.target.value })} placeholder="例如：chat-pro" maxLength={80} />
              </Field>
              <Field
                label="调度策略"
                htmlFor="mg-strategy"
                required
                hint={
                  form.strategy === 'priority'
                    ? '按优先级从小到大依次尝试'
                    : form.strategy === 'weighted'
                      ? '按权重随机分配，失败自动切下一个'
                      : '按顺序或权重平滑轮流分配'
                }
              >
                <Select id="mg-strategy" value={form.strategy} onChange={(event) => patch({ strategy: event.target.value as ModelGroupStrategy })}>
                  <option value="priority">优先级（priority）</option>
                  <option value="weighted">权重随机（weighted）</option>
                  <option value="round_robin">轮询（round_robin）</option>
                </Select>
              </Field>
            </div>

            <Field label="描述（可选）" htmlFor="mg-desc">
              <Input
                id="mg-desc"
                value={form.description}
                onChange={(event) => patch({ description: event.target.value })}
                placeholder="例如：主力 DeepSeek，备用 GLM / Qwen，限流时自动切换"
                maxLength={500}
              />
            </Field>

            {form.strategy === 'round_robin' && (
              <div className="flex flex-wrap items-center gap-x-6 gap-y-2.5 rounded-xl border border-line bg-surface-2/50 px-4 py-3">
                <label className="inline-flex items-center gap-2 text-[13px] text-ink-2">
                  <Switch checked={form.roundRobinEnabled} onChange={(next) => patch({ roundRobinEnabled: next })} label="启用轮询" />
                  启用轮询（关闭后回退优先级）
                </label>
                <label className="inline-flex items-center gap-2 text-[13px] text-ink-2">
                  <Switch
                    checked={form.roundRobinWeighted}
                    onChange={(next) => patch({ roundRobinWeighted: next })}
                    disabled={!form.roundRobinEnabled}
                    label="按权重轮询"
                  />
                  按权重平滑轮询
                </label>
              </div>
            )}

            {/* Members */}
            <div className="space-y-3 rounded-xl border border-line bg-surface-2/40 p-4">
              <div className="flex flex-wrap items-start justify-between gap-2.5">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
                    <ShieldCheck className="h-4 w-4 text-ok" />
                    成员模型（{form.members.length}）
                  </div>
                  <div className="mt-0.5 text-xs text-ink-3">拖动调整顺序，靠前优先（优先级自动 1–N）· 权重 1–100 · 最多 20 个成员（含未对外显示模型）</div>
                </div>
                <div ref={modelPickerRef} className="flex w-full min-w-0 items-center gap-2 sm:w-auto">
                  <div className="relative min-w-0 flex-1 sm:w-[280px] sm:flex-none">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-3" />
                    <Input
                      inputSize="sm"
                      value={modelMenuOpen ? modelQuery : selectedModel ? memberOptionLabel(selectedModel) : ''}
                      onChange={(event) => {
                        setModelQuery(event.target.value)
                        setModelMenuOpen(true)
                        setActiveModelIndex(0)
                      }}
                      onFocus={openModelPicker}
                      onClick={() => {
                        if (!modelMenuOpen) openModelPicker()
                      }}
                      onBlur={(event) => {
                        const next = event.relatedTarget as Node | null
                        if (next && modelPickerRef.current?.contains(next)) return
                        setModelMenuOpen(false)
                        setModelQuery('')
                      }}
                      onKeyDown={(event) => {
                        if (addableModels.length === 0 || form.members.length >= 20) return
                        if (event.key === 'ArrowDown') {
                          event.preventDefault()
                          if (!modelMenuOpen) openModelPicker()
                          else if (filteredAddable.length > 0) setActiveModelIndex((activeIndex + 1) % filteredAddable.length)
                        } else if (event.key === 'ArrowUp') {
                          event.preventDefault()
                          if (!modelMenuOpen) openModelPicker()
                          else if (filteredAddable.length > 0) setActiveModelIndex((activeIndex - 1 + filteredAddable.length) % filteredAddable.length)
                        } else if (event.key === 'Enter') {
                          if (modelMenuOpen && effectivePick) {
                            event.preventDefault()
                            selectPickModel(effectivePick.target)
                          }
                        } else if (event.key === 'Escape') {
                          if (modelMenuOpen) {
                            event.preventDefault()
                            setModelMenuOpen(false)
                            setModelQuery('')
                          }
                        }
                      }}
                      disabled={addableModels.length === 0 || form.members.length >= 20}
                      placeholder={addableModels.length === 0 ? '没有可添加的模型' : '点击查看全部，输入筛选模型…'}
                      className="pl-8 pr-7"
                      role="combobox"
                      aria-label="筛选并选择要添加的模型"
                      aria-expanded={modelMenuOpen}
                      aria-controls="mg-model-picker-list"
                      aria-autocomplete="list"
                      aria-activedescendant={modelMenuOpen && filteredAddable.length > 0 ? `mg-model-option-${activeIndex}` : undefined}
                      autoComplete="off"
                    />
                    {modelMenuOpen && modelQuery && (
                      <button
                        type="button"
                        aria-label="清空筛选"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => {
                          setModelQuery('')
                          setActiveModelIndex(0)
                        }}
                        className="absolute right-1.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-ink-3 hover:bg-surface-3 hover:text-ink"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                    {modelMenuOpen && (
                      <div
                        id="mg-model-picker-list"
                        role="listbox"
                        className="absolute left-0 right-0 top-full z-30 mt-1 max-h-60 overflow-y-auto rounded-lg border border-line-strong bg-surface p-1 shadow-lg"
                      >
                        {filteredAddable.length === 0 ? (
                          <div className="px-2.5 py-2 text-xs text-ink-3">没有匹配的模型</div>
                        ) : (
                          filteredAddable.map((model, optionIndex) => (
                            <button
                              key={model.target}
                              id={`mg-model-option-${optionIndex}`}
                              type="button"
                              role="option"
                              aria-selected={optionIndex === activeIndex}
                              onMouseDown={(event) => event.preventDefault()}
                              onMouseEnter={() => setActiveModelIndex(optionIndex)}
                              onClick={() => selectPickModel(model.target)}
                              className={cn(
                                'flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors',
                                optionIndex === activeIndex ? 'bg-brand-soft text-brand' : 'text-ink-2 hover:bg-surface-2'
                              )}
                            >
                              <span className="min-w-0 truncate">{memberOptionLabel(model)}</span>
                              {model.target === pickModel && <Check className="h-3.5 w-3.5 shrink-0" />}
                            </button>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    icon={<Plus className="h-3.5 w-3.5" />}
                    onClick={addMember}
                    disabled={!effectivePick || form.members.length >= 20}
                  >
                    添加成员
                  </Button>
                </div>
              </div>

              {form.members.length === 0 ? (
                <div className="rounded-lg border border-dashed border-line px-4 py-6 text-center text-xs text-ink-3">
                  请从上方选择模型并添加；建议至少配置 2 个不同供应商的模型。关闭了「对外显示」的模型也可在此选用。
                </div>
              ) : (
                <div ref={memberRowsRef} className="space-y-2">
                  {form.members.map((member, index) => {
                    const isDragging = dragState?.from === index
                    const isDragTarget = dragState !== null && dragState.to === index && dragState.from !== index
                    return (
                      <div
                        key={`${member.id || 'new'}-${index}`}
                        data-member-row
                        className={cn(
                          'flex flex-wrap items-center gap-2 rounded-xl border bg-surface px-2.5 py-2.5 transition-[border-color,box-shadow,opacity] sm:px-3',
                          isDragging
                            ? 'border-brand/60 opacity-60 shadow-sm'
                            : isDragTarget
                              ? 'border-brand ring-2 ring-brand/25'
                              : 'border-line'
                        )}
                      >
                        <button
                          type="button"
                          data-drag-handle={index}
                          disabled={form.members.length <= 1}
                          aria-label={`拖动调整成员 ${index + 1} 的顺序，或按上下方向键移动`}
                          title={form.members.length > 1 ? '拖动调整顺序' : '只有一个成员'}
                          onPointerDown={(event) => {
                            if (form.members.length <= 1) return
                            if (event.pointerType === 'mouse' && event.button !== 0) return
                            event.preventDefault()
                            event.currentTarget.focus()
                            dragRef.current = { pointerId: event.pointerId, from: index, to: index }
                            setDragState({ from: index, to: index })
                          }}
                          onKeyDown={(event) => {
                            if (event.key === 'ArrowUp' && index > 0) {
                              event.preventDefault()
                              moveMember(index, index - 1)
                              focusDragHandle(index - 1)
                            } else if (event.key === 'ArrowDown' && index < form.members.length - 1) {
                              event.preventDefault()
                              moveMember(index, index + 1)
                              focusDragHandle(index + 1)
                            }
                          }}
                          className="flex h-8 w-6 shrink-0 cursor-grab touch-none items-center justify-center rounded-md text-ink-3 transition-colors hover:bg-surface-3 hover:text-ink focus-visible:outline-2 focus-visible:outline-brand active:cursor-grabbing disabled:cursor-default disabled:opacity-40"
                        >
                          <GripVertical className="h-4 w-4" />
                        </button>
                        <Select
                          value={member.model}
                          onChange={(event) => updateMember(index, { model: event.target.value })}
                          aria-label={`成员 ${index + 1} 模型`}
                          selectSize="sm"
                          wrapperClassName="min-w-[200px] flex-1"
                        >
                          {!models.some((model) => model.target === member.model) && <option value={member.model}>{member.model}（当前配置）</option>}
                          {models.map((model) => (
                            <option key={model.target} value={model.target} disabled={usedModels.has(model.target) && model.target !== member.model}>
                              {memberOptionLabel(model)}
                            </option>
                          ))}
                        </Select>
                        <div className="flex items-center gap-1.5">
                          <span className="text-[11.5px] text-ink-3">优先级</span>
                          <span
                            className="inline-flex h-8 min-w-9 items-center justify-center rounded-lg border border-line bg-surface-2 px-2 font-mono text-xs font-semibold text-ink"
                            aria-label={`成员 ${index + 1} 优先级 ${index + 1}`}
                            title="拖动左侧手柄调整顺序，优先级自动编号"
                          >
                            {index + 1}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="text-[11.5px] text-ink-3">权重</span>
                          <Input
                            id={`mg-member-weight-${index}`}
                            type="number"
                            min={1}
                            max={100}
                            value={member.weight}
                            onChange={(event) => updateMember(index, { weight: event.target.value })}
                            inputSize="sm"
                            className="w-16 font-mono"
                            aria-label={`成员 ${index + 1} 权重`}
                          />
                        </div>
                        <Switch checked={member.enabled} onChange={(next) => updateMember(index, { enabled: next })} label={`启用成员 ${index + 1}`} />
                        <Button
                          type="button"
                          variant="danger-ghost"
                          size="icon-sm"
                          icon={<Trash2 className="h-3.5 w-3.5" />}
                          onClick={() => removeMember(index)}
                          title="移除成员"
                          aria-label={`移除成员 ${index + 1}`}
                        />
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            <Disclosure title="名称与优先级规则">
              模型路由组名称支持中文、字母、数字、单个空格与 <code className="font-mono">. _ - / ( ) [ ] @ +</code>（≤ 80 字符，不含冒号）。可与单模型同名（同名时模型路由组优先），不能与别名重名。成员来自已启用的提供商，无需开启「对外显示」。
            </Disclosure>
          </div>
        )}

        {modalTab === 'resilience' && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
              <Field label="单次尝试超时（ms）" htmlFor="mg-timeout" required hint="1000–180000">
                <Input id="mg-timeout" type="number" min={1000} max={180000} step={500} value={form.timeoutMs} onChange={(event) => patch({ timeoutMs: event.target.value })} className="font-mono" />
              </Field>
              <Field label="同成员重试次数" htmlFor="mg-retries" required hint="0–5 次">
                <Input id="mg-retries" type="number" min={0} max={5} value={form.retries} onChange={(event) => patch({ retries: event.target.value })} className="font-mono" />
              </Field>
              <Field label="重试退避基数（ms）" htmlFor="mg-backoff" required hint="0–5000，按次递增">
                <Input id="mg-backoff" type="number" min={0} max={5000} step={100} value={form.retryBackoffMs} onChange={(event) => patch({ retryBackoffMs: event.target.value })} className="font-mono" />
              </Field>
            </div>

            <div className="grid grid-cols-1 gap-4 rounded-xl border border-line bg-surface-2/40 p-4 lg:grid-cols-2">
              <div>
                <div className="mb-2 text-xs font-semibold text-ink">可重试错误</div>
                <div className="flex flex-wrap gap-1.5">
                  {RETRY_OPTIONS.map((option) => (
                    <ReasonCheckbox key={option.value} checked={form.retryOn.includes(option.value)} onChange={() => toggleReason('retryOn', option.value)} label={option.label} />
                  ))}
                </div>
              </div>
              <div>
                <div className="mb-2 text-xs font-semibold text-ink">故障转移触发错误</div>
                <div className="flex flex-wrap gap-1.5">
                  {FAILOVER_OPTIONS.map((option) => (
                    <ReasonCheckbox key={option.value} checked={form.failoverOn.includes(option.value)} onChange={() => toggleReason('failoverOn', option.value)} label={option.label} />
                  ))}
                </div>
                <div className="mt-2 text-xs text-ink-3">400 / 413 / 422 属请求错误，永不重试、不切换、不熔断。</div>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <div className="rounded-xl border border-line bg-surface-2/40 p-4">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
                    <Zap className="h-4 w-4 text-warn" />
                    熔断器
                  </div>
                  <Switch checked={form.cbEnabled} onChange={(next) => patch({ cbEnabled: next })} label="启用熔断器" />
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  <Field label="失败阈值" htmlFor="mg-cb-threshold" hint="1–20 次">
                    <Input id="mg-cb-threshold" type="number" min={1} max={20} value={form.cbThreshold} onChange={(event) => patch({ cbThreshold: event.target.value })} disabled={!form.cbEnabled} inputSize="sm" className="font-mono" />
                  </Field>
                  <Field label="统计窗口（ms）" htmlFor="mg-cb-window" hint="1000–600000">
                    <Input id="mg-cb-window" type="number" min={1000} max={600000} step={1000} value={form.cbWindow} onChange={(event) => patch({ cbWindow: event.target.value })} disabled={!form.cbEnabled} inputSize="sm" className="font-mono" />
                  </Field>
                  <Field label="冷却时间（ms）" htmlFor="mg-cb-cooldown" hint="500–600000">
                    <Input id="mg-cb-cooldown" type="number" min={500} max={600000} step={500} value={form.cbCooldown} onChange={(event) => patch({ cbCooldown: event.target.value })} disabled={!form.cbEnabled} inputSize="sm" className="font-mono" />
                  </Field>
                  <Field label="半开探测并发" htmlFor="mg-cb-halfopen" hint="1–10">
                    <Input id="mg-cb-halfopen" type="number" min={1} max={10} value={form.cbHalfOpen} onChange={(event) => patch({ cbHalfOpen: event.target.value })} disabled={!form.cbEnabled} inputSize="sm" className="font-mono" />
                  </Field>
                </div>
              </div>

              <div className="rounded-xl border border-line bg-surface-2/40 p-4">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
                    <Activity className="h-4 w-4 text-info" />
                    主动健康检查
                  </div>
                  <Switch checked={form.hcEnabled} onChange={(next) => patch({ hcEnabled: next })} label="启用主动健康检查" />
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  <Field label="检查间隔（ms）" htmlFor="mg-hc-interval" hint={`最小 ${minHealthIntervalMs}`}>
                    <Input id="mg-hc-interval" type="number" min={minHealthIntervalMs} max={3600000} step={1000} value={form.hcInterval} onChange={(event) => patch({ hcInterval: event.target.value })} disabled={!form.hcEnabled} inputSize="sm" className="font-mono" />
                  </Field>
                  <Field label="探测超时（ms）" htmlFor="mg-hc-timeout" hint="500–60000">
                    <Input id="mg-hc-timeout" type="number" min={500} max={60000} step={500} value={form.hcTimeout} onChange={(event) => patch({ hcTimeout: event.target.value })} disabled={!form.hcEnabled} inputSize="sm" className="font-mono" />
                  </Field>
                  <Field label="连续失败阈值" htmlFor="mg-hc-threshold" hint="1–10 次">
                    <Input id="mg-hc-threshold" type="number" min={1} max={10} value={form.hcThreshold} onChange={(event) => patch({ hcThreshold: event.target.value })} disabled={!form.hcEnabled} inputSize="sm" className="font-mono" />
                  </Field>
                  <Field label="探测提示词" htmlFor="mg-hc-prompt" hint="max_tokens=1">
                    <Input id="mg-hc-prompt" value={form.hcPrompt} onChange={(event) => patch({ hcPrompt: event.target.value })} disabled={!form.hcEnabled} maxLength={200} inputSize="sm" />
                  </Field>
                </div>
                <p className="mt-2 text-xs text-ink-3">默认关闭，仅通过真实请求被动熔断；开启后会定时发送极小探测请求。</p>
              </div>
            </div>
          </div>
        )}

        {error && (
          <Notice tone="err" icon={<CircleAlert className="h-4 w-4" />}>
            {error}
          </Notice>
        )}
      </form>
    </Modal>
  )
}

function ReasonCheckbox({ checked, onChange, label }: { checked: boolean; onChange: () => void; label: string }) {
  return (
    <label
      className={cn(
        'inline-flex cursor-pointer select-none items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] transition-colors',
        checked ? 'border-brand/40 bg-brand-soft text-brand' : 'border-line bg-surface text-ink-2 hover:border-line-strong'
      )}
    >
      <input type="checkbox" checked={checked} onChange={onChange} className="h-3.5 w-3.5 accent-brand" />
      {label}
    </label>
  )
}

function MiniStat({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="rounded-xl border border-line bg-surface-2/50 px-3 py-2.5">
      <div className="text-[11px] font-medium text-ink-3">{label}</div>
      <div className="mt-1 flex items-baseline gap-1.5">
        <span className="text-lg font-semibold tracking-tight text-ink">{value}</span>
        <span className="truncate text-[11px] text-ink-3">{hint}</span>
      </div>
    </div>
  )
}
