import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import {
  Activity,
  Boxes,
  ChevronRight,
  CircleAlert,
  Clock,
  Pencil,
  Plus,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Trash2,
  Zap
} from 'lucide-react'
import type {
  GatewayModel,
  ModelGroup,
  ModelGroupFailoverReason,
  ModelGroupMember,
  ModelGroupRetryReason,
  ModelGroupStrategy,
  ModelGroupView,
  ModelGroupsState
} from '../../shared/types'
import { api, errorMessage } from '../api'
import { cn, formatDuration, formatNumber, formatTime } from '../utils'
import {
  Badge,
  Button,
  Card,
  ConfirmModal,
  EmptyState,
  Field,
  Input,
  Modal,
  Notice,
  PageHeader,
  Select,
  Spinner,
  Switch,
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
    members: group.members.map((member) => ({
      id: member.id,
      model: member.model,
      priority: String(member.priority),
      weight: String(member.weight),
      enabled: member.enabled
    }))
  }
}

function strategySummary(group: ModelGroup): string {
  if (group.strategy === 'priority') return '优先级故障转移'
  if (group.strategy === 'weighted') return '按权重随机'
  if (!group.roundRobin.enabled) return '轮询（已关闭 → 优先级）'
  return group.roundRobin.weighted ? '加权平滑轮询' : '等权轮询'
}

function strategySummaryShort(group: ModelGroup): string {
  if (group.strategy === 'priority') return '优先级'
  if (group.strategy === 'weighted') return '权重随机'
  if (!group.roundRobin.enabled) return '轮询→优先级'
  return group.roundRobin.weighted ? '加权轮询' : '轮询'
}

/**
 * Model groups page: a left list of groups and a right workspace with two tabs. "概览监控" shows
 * live stats, per-member health / circuit state and recent events; "成员与策略" shows the member
 * table and the active timeout / retry / circuit breaker / health check configuration. Editing
 * happens in a dedicated modal.
 */
export function ModelGroupsPage() {
  const { toast } = useToast()
  const [data, setData] = useState<ModelGroupsState | null>(null)
  const [models, setModels] = useState<GatewayModel[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [modalOpen, setModalOpen] = useState(false)
  const [editing, setEditing] = useState<ModelGroup | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<ModelGroup | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [busyId, setBusyId] = useState('')
  const [busyAction, setBusyAction] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detailTab, setDetailTab] = useState<DetailTab>('monitor')

  const load = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true)
      setLoadError('')
    }
    try {
      const [groupsRes, gatewayRes] = await Promise.all([api.getModelGroups(), api.getGateway().catch(() => null)])
      setData(groupsRes)
      if (gatewayRes) setModels(gatewayRes.models.filter((model) => model.providerId !== 'model-group'))
    } catch (error) {
      if (!silent) setLoadError(errorMessage(error))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // Live monitoring refresh.
  useEffect(() => {
    const timer = window.setInterval(() => void load(true), 5000)
    return () => window.clearInterval(timer)
  }, [load])

  const groups = data?.groups || []

  // Keep the selection valid as groups are created or deleted.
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

  const totals = useMemo(
    () => ({
      enabled: groups.filter((group) => group.enabled).length,
      requests: groups.reduce((sum, group) => sum + group.runtime.stats.requests, 0),
      failover: groups.reduce((sum, group) => sum + group.runtime.stats.failoverSuccesses, 0)
    }),
    [groups]
  )

  const openCreate = () => {
    setEditing(null)
    setModalOpen(true)
  }

  const runAction = async (group: ModelGroup, action: 'toggle' | 'health' | 'reset', nextEnabled?: boolean) => {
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
      setData(result)
      toast(
        action === 'toggle'
          ? nextEnabled
            ? `模型组「${group.name}」已启用`
            : `模型组「${group.name}」已停用`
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
      setData(await api.deleteModelGroup(deleteTarget.id))
      toast(`已删除模型组「${deleteTarget.name}」`)
      setDeleteTarget(null)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setDeleting(false)
    }
  }

  const handleSaved = (state: ModelGroupsState, message: string) => {
    const previousIds = new Set(groups.map((group) => group.id))
    setData(state)
    setModalOpen(false)
    if (!editing) {
      const created = state.groups.find((group) => !previousIds.has(group.id))
      if (created) setSelectedId(created.id)
    }
    setEditing(null)
    toast(message)
  }

  return (
    <div>
      <PageHeader
        title="模型组"
        description="把不同供应商的多个模型组成一个高可用模型：对外暴露统一模型名，失败、超时或限流时自动故障转移。"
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
            <Button variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} onClick={openCreate}>
              新建模型组
            </Button>
          </>
        }
      />

      {loading && !data ? (
        <Card className="flex flex-col items-center justify-center gap-3 py-20">
          <Spinner className="h-6 w-6 text-brand" />
          <div className="text-sm text-ink-2">正在载入模型组…</div>
        </Card>
      ) : !data && loadError ? (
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
      ) : data ? (
        groups.length === 0 ? (
          <Card padded={false} className="overflow-hidden">
            <div className="grid-dots border-b border-line bg-surface-2/50 px-6 py-10 sm:px-10 sm:py-12">
              <EmptyState
                className="border-0 bg-transparent py-0"
                icon={<Boxes className="h-6 w-6" />}
                title="还没有模型组"
                description="把同一用途的多个供应商模型加入模型组（例如主用 DeepSeek、备用 GLM / Qwen），客户端只需填写模型组名称即可获得自动重试、超时切换、熔断与健康检查能力。"
              >
                <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={openCreate}>
                  新建模型组
                </Button>
              </EmptyState>
            </div>
            <div className="flex items-start gap-2 px-6 py-4 text-xs leading-relaxed text-ink-3 sm:px-10">
              <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                模型组名称直接作为对外模型 ID（同时支持 <code className="font-mono">group:&lt;组名&gt;</code>），优先级高于模型别名与真实模型。
              </span>
            </div>
          </Card>
        ) : (
          <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[280px_minmax(0,1fr)] 2xl:grid-cols-[300px_minmax(0,1fr)]">
            {/* Left list */}
            <Card
              padded={false}
              className="flex max-h-[360px] flex-col overflow-hidden xl:sticky xl:top-6 xl:max-h-[calc(100vh-3rem)]"
            >
              <div className="border-b border-line px-3 pb-3 pt-3.5">
                <div className="flex items-center justify-between gap-2 px-1">
                  <div className="flex items-center gap-1.5">
                    <h2 className="text-[13px] font-semibold text-ink">模型组列表</h2>
                    <Badge tone="neutral">{groups.length}</Badge>
                  </div>
                  <Button
                    variant="soft"
                    size="icon-sm"
                    icon={<Plus className="h-4 w-4" />}
                    onClick={openCreate}
                    title="新建模型组"
                    aria-label="新建模型组"
                  />
                </div>
                <div className="mt-2.5 grid grid-cols-3 gap-1.5">
                  <ListStat label="已启用" value={`${totals.enabled}/${groups.length}`} />
                  <ListStat label="请求" value={formatNumber(totals.requests)} />
                  <ListStat label="转移" value={formatNumber(totals.failover)} />
                </div>
              </div>

              <div className="scroll-area flex-1 space-y-1 overflow-y-auto p-2">
                {groups.map((group) => {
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
                        <Boxes className="h-4 w-4" />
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
                      <ChevronRight
                        className={cn('h-4 w-4 shrink-0 transition-colors', active ? 'text-brand' : 'text-ink-3/50 group-hover:text-ink-3')}
                      />
                    </button>
                  )
                })}
              </div>

              <div className="border-t border-line bg-surface-2/50 px-3.5 py-2.5 text-[11px] leading-relaxed text-ink-3">
                组名即对外模型 ID · 监控每 5 秒自动刷新
              </div>
            </Card>

            {/* Right workspace */}
            <div className="min-w-0">
              {selectedGroup && (
                <GroupDetail
                  key={selectedGroup.id}
                  group={selectedGroup}
                  tab={detailTab}
                  onTabChange={setDetailTab}
                  busy={busyId === selectedGroup.id}
                  busyAction={busyAction}
                  onEdit={() => {
                    setEditing(selectedGroup)
                    setModalOpen(true)
                  }}
                  onDelete={() => setDeleteTarget(selectedGroup)}
                  onToggle={(enabled) => void runAction(selectedGroup, 'toggle', enabled)}
                  onHealthCheck={() => void runAction(selectedGroup, 'health')}
                  onReset={() => void runAction(selectedGroup, 'reset')}
                />
              )}
            </div>
          </div>
        )
      ) : null}

      <GroupModal
        open={modalOpen}
        editing={editing}
        models={models}
        minHealthIntervalMs={data?.minHealthIntervalMs || 5000}
        onClose={() => {
          setModalOpen(false)
          setEditing(null)
        }}
        onSaved={handleSaved}
      />

      <ConfirmModal
        open={Boolean(deleteTarget)}
        onClose={() => {
          if (!deleting) setDeleteTarget(null)
        }}
        onConfirm={() => void confirmDelete()}
        loading={deleting}
        title={`删除模型组「${deleteTarget?.name || ''}」？`}
        message="删除后该模型组名称不再可用，所有成员配置、熔断状态与监控事件会被清除；使用该组名的客户端请求将返回 404。此操作不可撤销。"
        confirmLabel="删除模型组"
      />
    </div>
  )
}

function ListStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-line bg-surface-2/60 px-2 py-1.5">
      <div className="text-[10.5px] leading-4 text-ink-3">{label}</div>
      <div className="truncate font-mono text-[13px] font-semibold leading-5 text-ink">{value}</div>
    </div>
  )
}

function GroupDetail({
  group,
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
              <Boxes className="h-5 w-5" />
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
              <Switch checked={group.enabled} onChange={onToggle} disabled={busy} label={`启用模型组 ${group.name}`} />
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
              title="删除模型组"
              aria-label={`删除模型组 ${group.name}`}
            />
          </div>
        </div>

        <div className="mt-4 flex items-center justify-between gap-2 border-b border-line">
          <div className="flex items-center gap-1" role="tablist" aria-label="模型组详情">
            <DetailTabButton active={tab === 'monitor'} onClick={() => onTabChange('monitor')} icon={<Activity className="h-3.5 w-3.5" />} label="概览监控" />
            <DetailTabButton active={tab === 'config'} onClick={() => onTabChange('config')} icon={<Settings2 className="h-3.5 w-3.5" />} label="成员与策略" />
          </div>
          <div className="hidden text-[11px] text-ink-3 xl:block">
            {tab === 'monitor'
              ? `熔断中 ${openCircuits} · 健康检查不通过 ${unhealthy} · 每 5 秒刷新`
              : '修改成员或策略请点击「编辑配置」'}
          </div>
        </div>

        {tab === 'monitor' ? <MonitorTab group={group} /> : <ConfigTab group={group} />}
      </div>
    </Card>
  )
}

function DetailTabButton({ active, onClick, icon, label }: { active: boolean; onClick: () => void; icon: ReactNode; label: string }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        '-mb-px inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2.5 text-[13px] font-medium transition-colors',
        active ? 'border-brand text-brand' : 'border-transparent text-ink-2 hover:text-ink'
      )}
    >
      {icon}
      {label}
    </button>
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
          value={formatNumber(stats.promptTokens + stats.completionTokens)}
          hint={`输入 ${formatNumber(stats.promptTokens)} · 输出 ${formatNumber(stats.completionTokens)}`}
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
        <Badge tone={runtime.health === 'healthy' ? 'ok' : runtime.health === 'unhealthy' ? 'err' : 'neutral'}>
          {runtime.health === 'healthy' ? '健康' : runtime.health === 'unhealthy' ? '健康检查不通过' : '健康未知'}
        </Badge>
        <Badge tone={runtime.circuit === 'closed' ? 'ok' : runtime.circuit === 'half_open' ? 'warn' : 'err'}>
          {runtime.circuit === 'closed' ? '熔断关闭' : runtime.circuit === 'half_open' ? '半开探测' : `熔断打开${cooldown > 0 ? `（${cooldown}s）` : ''}`}
        </Badge>
        {runtime.available ? <Badge tone="ok">可用</Badge> : <Badge tone="err">当前跳过</Badge>}
      </div>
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
          <span className="text-[11px] text-ink-3">按优先级从小到大尝试；同优先级按权重从高到低</span>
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

      <div className="grid items-start gap-4 xl:grid-cols-2">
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
          调用方式：<code className="font-mono">{'POST /v1/chat/completions'}</code>（以及 <code className="font-mono">/v1/messages</code>、<code className="font-mono">/v1/responses</code>、Playground、定时任务、IM 频道）的 <code className="font-mono">model</code> 填模型组名称即可；<code className="font-mono">GET /v1/models</code> 会列出组名与 <code className="font-mono">group:&lt;组名&gt;</code>。故障转移只发生在响应开始输出之前，流式响应中途断开不会重新切换。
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
  models: GatewayModel[]
  minHealthIntervalMs: number
  onClose: () => void
  onSaved: (state: ModelGroupsState, message: string) => void
}) {
  const { toast } = useToast()
  const [form, setForm] = useState<GroupFormState>(DEFAULT_FORM)
  const [pickModel, setPickModel] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    setForm(editing ? formFromGroup(editing) : { ...DEFAULT_FORM, members: [] })
    setPickModel('')
    setError('')
  }, [open, editing])

  const usedModels = useMemo(() => new Set(form.members.map((member) => member.model)), [form.members])
  const addableModels = useMemo(() => models.filter((model) => !usedModels.has(model.qualified)), [models, usedModels])

  useEffect(() => {
    if (!open) return
    if (pickModel && !usedModels.has(pickModel)) return
    setPickModel(addableModels[0]?.qualified || '')
  }, [open, pickModel, usedModels, addableModels])

  const patch = (partial: Partial<GroupFormState>) => setForm((prev) => ({ ...prev, ...partial }))

  const toggleReason = <T extends string>(field: 'retryOn' | 'failoverOn', value: T) => {
    setForm((prev) => {
      const list = prev[field] as string[]
      const next = list.includes(value) ? list.filter((item) => item !== value) : [...list, value]
      return { ...prev, [field]: next } as GroupFormState
    })
  }

  const addMember = () => {
    const model = pickModel || addableModels[0]?.qualified
    if (!model) return
    setForm((prev) => ({
      ...prev,
      members: [
        ...prev.members,
        {
          model,
          priority: String(prev.members.length + 1),
          weight: '1',
          enabled: true
        }
      ]
    }))
  }

  const updateMember = (index: number, partial: Partial<MemberDraft>) => {
    setForm((prev) => ({ ...prev, members: prev.members.map((member, i) => (i === index ? { ...member, ...partial } : member)) }))
  }

  const removeMember = (index: number) => {
    setForm((prev) => ({ ...prev, members: prev.members.filter((_, i) => i !== index) }))
  }

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (saving) return
    if (!form.name.trim()) {
      setError('请填写模型组名称')
      return
    }
    if (form.members.length === 0) {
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
        members: form.members.map((member) => ({
          ...(member.id ? { id: member.id } : {}),
          model: member.model,
          priority: Number(member.priority),
          weight: Number(member.weight),
          enabled: member.enabled
        }))
      }
      const result = editing ? await api.updateModelGroup(editing.id, payload) : await api.createModelGroup(payload)
      onSaved(result, editing ? `模型组「${form.name.trim()}」已更新` : `模型组「${form.name.trim()}」已创建`)
    } catch (err) {
      const message = errorMessage(err)
      setError(message)
      toast(message, 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!saving) onClose()
      }}
      size="2xl"
      title={editing ? '编辑模型组' : '新建模型组'}
      description="模型组名直接作为对外模型 ID（也接受 group:<组名>），优先级高于别名与真实模型。成员必须是当前可用的真实模型（可来自不同供应商）。"
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
          <Boxes className="h-4 w-4" />
        </span>
      }
    >
      <form onSubmit={submit} className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="模型组名称（对外模型 ID）" htmlFor="mg-name" required hint="字母/数字开头，可含 . _ - /，≤ 80 字符，不能含冒号或空格">
            <Input id="mg-name" value={form.name} onChange={(event) => patch({ name: event.target.value })} placeholder="例如：chat-pro" maxLength={80} />
          </Field>
          <Field label="策略" htmlFor="mg-strategy" required hint={form.strategy === 'priority' ? '按优先级数字从小到大依次尝试，同优先级按权重降序' : form.strategy === 'weighted' ? '每次请求在可用成员中按权重随机选择，失败后从剩余成员按权重继续' : '按配置顺序轮流选择成员（可在下方配置等权或按权重轮询）'}>
            <Select id="mg-strategy" value={form.strategy} onChange={(event) => patch({ strategy: event.target.value as ModelGroupStrategy })}>
              <option value="priority">优先级（priority）</option>
              <option value="weighted">权重随机（weighted）</option>
              <option value="round_robin">轮询（round_robin）</option>
            </Select>
          </Field>
        </div>

        <Field label="描述（可选）" htmlFor="mg-desc">
          <Input id="mg-desc" value={form.description} onChange={(event) => patch({ description: event.target.value })} placeholder="例如：主力 DeepSeek，备用 GLM / Qwen，限流或故障时自动切换" maxLength={500} />
        </Field>

        {form.strategy === 'round_robin' && (
          <div className="rounded-xl border border-line bg-surface-2/50 p-3.5">
            <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-ink">
              <Clock className="h-3.5 w-3.5 text-brand" />
              轮询配置
            </div>
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2.5">
              <label className="inline-flex items-center gap-2 text-[13px] text-ink-2">
                <Switch checked={form.roundRobinEnabled} onChange={(next) => patch({ roundRobinEnabled: next })} label="启用轮询" />
                启用轮询（关闭后回退为优先级顺序）
              </label>
              <label className="inline-flex items-center gap-2 text-[13px] text-ink-2">
                <Switch checked={form.roundRobinWeighted} onChange={(next) => patch({ roundRobinWeighted: next })} disabled={!form.roundRobinEnabled} label="按权重轮询" />
                按权重平滑轮询（否则按配置顺序等权轮询）
              </label>
            </div>
          </div>
        )}

        <div className="rounded-xl border border-line bg-surface-2/40 p-3.5">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                <ShieldCheck className="h-3.5 w-3.5 text-ok" />
                成员模型（{form.members.length}）
              </div>
              <div className="mt-0.5 text-[11px] text-ink-3">优先级 1-100（越小越先尝试）；权重 1-100；最多 20 个成员。</div>
            </div>
            <div className="flex min-w-0 items-center gap-2">
              <Select value={pickModel} onChange={(event) => setPickModel(event.target.value)} disabled={addableModels.length === 0} aria-label="选择要添加的模型" className="max-w-[280px]">
                {addableModels.length === 0 && <option value="">没有可添加的模型</option>}
                {addableModels.map((model) => (
                  <option key={model.qualified} value={model.qualified}>
                    {model.providerName} · {model.id}
                  </option>
                ))}
              </Select>
              <Button type="button" variant="secondary" size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={addMember} disabled={addableModels.length === 0 || form.members.length >= 20}>
                添加成员
              </Button>
            </div>
          </div>

          {form.members.length === 0 ? (
            <div className="rounded-lg border border-dashed border-line px-3 py-5 text-center text-xs text-ink-3">
              还没有成员。请从上方选择已启用的真实模型并点击「添加成员」；至少添加 1 个，建议配置 2 个以上来自不同供应商的模型。
            </div>
          ) : (
            <div className="space-y-2">
              {form.members.map((member, index) => (
                <div key={`${member.id || 'new'}-${index}`} className="rounded-xl border border-line bg-surface px-3 py-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Select value={member.model} onChange={(event) => updateMember(index, { model: event.target.value })} aria-label={`成员 ${index + 1} 模型`} className="min-w-[220px] flex-1">
                      {!models.some((model) => model.qualified === member.model) && <option value={member.model}>{member.model}（当前配置）</option>}
                      {models.map((model) => (
                        <option key={model.qualified} value={model.qualified} disabled={usedModels.has(model.qualified) && model.qualified !== member.model}>
                          {model.providerName} · {model.id}
                        </option>
                      ))}
                    </Select>
                    <label className="inline-flex items-center gap-1.5 text-[12px] text-ink-2">
                      <Switch checked={member.enabled} onChange={(next) => updateMember(index, { enabled: next })} label={`启用成员 ${index + 1}`} />
                      启用
                    </label>
                    <Button type="button" variant="danger-ghost" size="icon-sm" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => removeMember(index)} title="移除成员" aria-label={`移除成员 ${index + 1}`} />
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-2.5 sm:max-w-sm">
                    <Field label="优先级" htmlFor={`mg-member-priority-${index}`} hint="1 最高，100 最低">
                      <Input
                        id={`mg-member-priority-${index}`}
                        type="number"
                        min={1}
                        max={100}
                        value={member.priority}
                        onChange={(event) => updateMember(index, { priority: event.target.value })}
                        inputSize="sm"
                        className="font-mono"
                      />
                    </Field>
                    <Field label="权重" htmlFor={`mg-member-weight-${index}`} hint="weighted / 加权轮询使用">
                      <Input
                        id={`mg-member-weight-${index}`}
                        type="number"
                        min={1}
                        max={100}
                        value={member.weight}
                        onChange={(event) => updateMember(index, { weight: event.target.value })}
                        inputSize="sm"
                        className="font-mono"
                      />
                    </Field>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="单次尝试超时（毫秒）" htmlFor="mg-timeout" required hint="1000-180000">
            <Input id="mg-timeout" type="number" min={1000} max={180000} step={500} value={form.timeoutMs} onChange={(event) => patch({ timeoutMs: event.target.value })} className="font-mono" />
          </Field>
          <Field label="同成员重试次数" htmlFor="mg-retries" required hint="0-5">
            <Input id="mg-retries" type="number" min={0} max={5} value={form.retries} onChange={(event) => patch({ retries: event.target.value })} className="font-mono" />
          </Field>
          <Field label="重试退避基数（毫秒）" htmlFor="mg-backoff" required hint="0-5000，按尝试次数递增">
            <Input id="mg-backoff" type="number" min={0} max={5000} step={100} value={form.retryBackoffMs} onChange={(event) => patch({ retryBackoffMs: event.target.value })} className="font-mono" />
          </Field>
        </div>

        <div className="grid gap-3 rounded-xl border border-line bg-surface-2/40 p-3.5 lg:grid-cols-2">
          <div>
            <div className="mb-2 text-xs font-semibold text-ink">可重试原因</div>
            <div className="flex flex-wrap gap-1.5">
              {RETRY_OPTIONS.map((option) => (
                <ReasonCheckbox key={option.value} checked={form.retryOn.includes(option.value)} onChange={() => toggleReason('retryOn', option.value)} label={option.label} />
              ))}
            </div>
          </div>
          <div>
            <div className="mb-2 text-xs font-semibold text-ink">故障转移触发原因</div>
            <div className="flex flex-wrap gap-1.5">
              {FAILOVER_OPTIONS.map((option) => (
                <ReasonCheckbox key={option.value} checked={form.failoverOn.includes(option.value)} onChange={() => toggleReason('failoverOn', option.value)} label={option.label} />
              ))}
            </div>
            <div className="mt-2 text-[11px] leading-relaxed text-ink-3">400 / 413 / 422 属于请求本身错误，始终不重试、不切换、不计熔断。</div>
          </div>
        </div>

        <div className="grid gap-3 lg:grid-cols-2">
          <div className="rounded-xl border border-line bg-surface-2/40 p-3.5">
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                <Zap className="h-3.5 w-3.5 text-warn" />
                熔断器
              </div>
              <Switch checked={form.cbEnabled} onChange={(next) => patch({ cbEnabled: next })} label="启用熔断器" />
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <Field label="失败阈值" htmlFor="mg-cb-threshold" hint="1-20 次">
                <Input id="mg-cb-threshold" type="number" min={1} max={20} value={form.cbThreshold} onChange={(event) => patch({ cbThreshold: event.target.value })} disabled={!form.cbEnabled} inputSize="sm" className="font-mono" />
              </Field>
              <Field label="统计窗口（毫秒）" htmlFor="mg-cb-window" hint="1000-600000">
                <Input id="mg-cb-window" type="number" min={1000} max={600000} step={1000} value={form.cbWindow} onChange={(event) => patch({ cbWindow: event.target.value })} disabled={!form.cbEnabled} inputSize="sm" className="font-mono" />
              </Field>
              <Field label="冷却时间（毫秒）" htmlFor="mg-cb-cooldown" hint="500-600000">
                <Input id="mg-cb-cooldown" type="number" min={500} max={600000} step={500} value={form.cbCooldown} onChange={(event) => patch({ cbCooldown: event.target.value })} disabled={!form.cbEnabled} inputSize="sm" className="font-mono" />
              </Field>
              <Field label="半开探测并发数" htmlFor="mg-cb-halfopen" hint="1-10">
                <Input id="mg-cb-halfopen" type="number" min={1} max={10} value={form.cbHalfOpen} onChange={(event) => patch({ cbHalfOpen: event.target.value })} disabled={!form.cbEnabled} inputSize="sm" className="font-mono" />
              </Field>
            </div>
          </div>

          <div className="rounded-xl border border-line bg-surface-2/40 p-3.5">
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                <Activity className="h-3.5 w-3.5 text-info" />
                主动健康检查
              </div>
              <Switch checked={form.hcEnabled} onChange={(next) => patch({ hcEnabled: next })} label="启用主动健康检查" />
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <Field label="检查间隔（毫秒）" htmlFor="mg-hc-interval" hint={`最小 ${minHealthIntervalMs}`}>
                <Input id="mg-hc-interval" type="number" min={minHealthIntervalMs} max={3600000} step={1000} value={form.hcInterval} onChange={(event) => patch({ hcInterval: event.target.value })} disabled={!form.hcEnabled} inputSize="sm" className="font-mono" />
              </Field>
              <Field label="探测超时（毫秒）" htmlFor="mg-hc-timeout" hint="500-60000">
                <Input id="mg-hc-timeout" type="number" min={500} max={60000} step={500} value={form.hcTimeout} onChange={(event) => patch({ hcTimeout: event.target.value })} disabled={!form.hcEnabled} inputSize="sm" className="font-mono" />
              </Field>
              <Field label="连续失败阈值" htmlFor="mg-hc-threshold" hint="1-10 次">
                <Input id="mg-hc-threshold" type="number" min={1} max={10} value={form.hcThreshold} onChange={(event) => patch({ hcThreshold: event.target.value })} disabled={!form.hcEnabled} inputSize="sm" className="font-mono" />
              </Field>
              <Field label="探测提示词" htmlFor="mg-hc-prompt" hint="max_tokens=1 的极小请求">
                <Input id="mg-hc-prompt" value={form.hcPrompt} onChange={(event) => patch({ hcPrompt: event.target.value })} disabled={!form.hcEnabled} maxLength={200} inputSize="sm" />
              </Field>
            </div>
            <div className="mt-2 text-[11px] leading-relaxed text-ink-3">主动探测会对每个成员发起一次 max_tokens=1 的对话请求并消耗少量 Token；默认关闭，仅靠真实请求与熔断被动判断健康。</div>
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-surface-2/50 px-3.5 py-2.5">
          <div>
            <div className="text-[13px] font-medium text-ink">启用模型组</div>
            <div className="mt-0.5 text-[11px] text-ink-3">停用后从 /v1/models 与请求解析中移除，配置和监控计数保留。</div>
          </div>
          <Switch checked={form.enabled} onChange={(next) => patch({ enabled: next })} label="启用模型组" />
        </div>

        {error && (
          <Notice tone="err" icon={<CircleAlert className="h-4 w-4" />}>
            {error}
          </Notice>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button type="submit" variant="primary" size="sm" loading={saving} disabled={!form.name.trim() || form.members.length === 0}>
            {editing ? '保存修改' : '创建模型组'}
          </Button>
        </div>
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
