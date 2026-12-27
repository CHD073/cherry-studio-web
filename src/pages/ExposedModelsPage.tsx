import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  Activity,
  Boxes,
  ChevronRight,
  CircleAlert,
  Clock,
  Cpu,
  ExternalLink,
  Layers,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  Trash2,
  Zap
} from 'lucide-react'
import type {
  ExposedModelView,
  ExposedModelsState,
  GatewayModel,
  ModelGroup,
  ModelGroupFailoverReason,
  ModelGroupMember,
  ModelGroupRetryReason,
  ModelGroupStrategy,
  ModelGroupView,
  ModelGroupsState,
  RealModelOption,
  RoutingState
} from '../../shared/types'
import { PUBLIC_MODEL_NAME_PATTERN, PUBLIC_MODEL_NAME_RULE } from '../../shared/types'
import { capabilityLabel, inputModalityLabel, outputModalityLabel, reasoningSummary } from '../modelMeta'
import { api, errorMessage } from '../api'
import { cn, formatCacheHitRate, formatContextWindow, formatDuration, formatNumber, formatTime, formatTokens } from '../utils'
import {
  Badge,
  Button,
  Card,
  CodeBlock,
  ConfirmModal,
  Disclosure,
  EmptyState,
  Field,
  Input,
  Modal,
  Notice,
  PageHeader,
  Segmented,
  Select,
  Spinner,
  Switch,
  Tabs,
  Textarea,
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
type TypeFilter = 'all' | 'model' | 'group'

type ListItem =
  | { key: string; kind: 'model'; model: ExposedModelView }
  | { key: string; kind: 'group'; group: ModelGroupView }

type DeleteTarget = { kind: 'model'; model: ExposedModelView } | { kind: 'group'; group: ModelGroupView }

function exposedNameIssue(name: string, reserved: Set<string>, otherSelected: string[] = []): string {
  const value = name.trim()
  if (!value) return '请填写对外模型名称'
  if (!PUBLIC_MODEL_NAME_PATTERN.test(value)) return PUBLIC_MODEL_NAME_RULE
  if (reserved.has(value)) return `名称「${value}」已被占用`
  if (otherSelected.includes(value)) return `名称「${value}」重复`
  return ''
}

function uniqueDefaultName(base: string, taken: Set<string>): string {
  let candidate = base.slice(0, 80)
  let suffix = 2
  while (taken.has(candidate)) {
    const tail = `-${suffix}`
    candidate = `${base.slice(0, 80 - tail.length)}${tail}`
    suffix += 1
  }
  return candidate
}

function strategySummaryShort(group: ModelGroup): string {
  if (group.strategy === 'priority') return '优先级'
  if (group.strategy === 'weighted') return '权重随机'
  if (!group.roundRobin.enabled) return '轮询→优先级'
  return group.roundRobin.weighted ? '加权轮询' : '轮询'
}

function realOptionToGatewayModel(option: RealModelOption): GatewayModel {
  return {
    id: option.modelId,
    qualified: option.target,
    providerId: option.providerId,
    providerName: option.providerName,
    providerColor: option.providerColor,
    name: option.modelName,
    capabilities: option.capabilities,
    contextWindow: option.contextWindow,
    maxOutputTokens: option.maxOutputTokens,
    inputModalities: option.inputModalities,
    outputModalities: option.outputModalities,
    reasoning: option.reasoning
  }
}

/**
 * 对外模型 page: a curated list of published single real models and model groups. Only entries
 * shown here appear in GET /v1/models and resolve through the gateway. Single models and groups
 * share one list; details are split into tabs, and adding/editing happens in dedicated modals.
 */
export function ExposedModelsPage({ onOpenGateway }: { onOpenGateway: () => void }) {
  const { toast } = useToast()
  const [exposed, setExposed] = useState<ExposedModelsState | null>(null)
  const [groupsState, setGroupsState] = useState<ModelGroupsState | null>(null)
  const [routing, setRouting] = useState<RoutingState | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all')
  const [search, setSearch] = useState('')
  const [detailTab, setDetailTab] = useState<DetailTab>('monitor')

  const [groupModalOpen, setGroupModalOpen] = useState(false)
  const [editingGroup, setEditingGroup] = useState<ModelGroup | null>(null)
  const [addModelsOpen, setAddModelsOpen] = useState(false)
  const [addPreselectAll, setAddPreselectAll] = useState(false)
  const [editModel, setEditModel] = useState<ExposedModelView | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [busyId, setBusyId] = useState('')
  const [busyAction, setBusyAction] = useState('')

  const load = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true)
      setLoadError('')
    }
    try {
      const [exposedRes, groupsRes, routingRes] = await Promise.all([
        api.getExposedModels(),
        api.getModelGroups(),
        api.getRouting().catch(() => null)
      ])
      setExposed(exposedRes)
      setGroupsState(groupsRes)
      if (routingRes) setRouting(routingRes)
    } catch (error) {
      if (!silent) setLoadError(errorMessage(error))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // Live monitoring refresh for group runtime stats.
  useEffect(() => {
    const timer = window.setInterval(() => void load(true), 5000)
    return () => window.clearInterval(timer)
  }, [load])

  const items: ListItem[] = useMemo(() => {
    const models = (exposed?.models || []).map((model): ListItem => ({ key: `model:${model.id}`, kind: 'model', model }))
    const groups = (groupsState?.groups || []).map((group): ListItem => ({ key: `group:${group.id}`, kind: 'group', group }))
    return [...models, ...groups]
  }, [exposed, groupsState])

  const filteredItems = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    return items.filter((item) => {
      if (typeFilter === 'model' && item.kind !== 'model') return false
      if (typeFilter === 'group' && item.kind !== 'group') return false
      if (!keyword) return true
      if (item.kind === 'model') {
        return [item.model.name, item.model.displayName || '', item.model.target, item.model.modelId, item.model.providerName].some((text) =>
          text.toLowerCase().includes(keyword)
        )
      }
      return [item.group.name, item.group.description || '', strategySummaryShort(item.group)].some((text) => text.toLowerCase().includes(keyword))
    })
  }, [items, typeFilter, search])

  // Keep the selection valid as entries are added or removed.
  useEffect(() => {
    if (items.length === 0) {
      if (selectedKey !== null) setSelectedKey(null)
      return
    }
    if (!selectedKey || !items.some((item) => item.key === selectedKey)) {
      setSelectedKey(items[0].key)
    }
  }, [items, selectedKey])

  useEffect(() => {
    setDetailTab('monitor')
  }, [selectedKey])

  const selectedItem = useMemo(() => items.find((item) => item.key === selectedKey) || null, [items, selectedKey])

  const enabledGroupNames = useMemo(() => new Set((groupsState?.groups || []).filter((group) => group.enabled).map((group) => group.name)), [groupsState])
  const allGroupNames = useMemo(() => new Set((groupsState?.groups || []).map((group) => group.name)), [groupsState])
  const exposedNames = useMemo(() => new Set((exposed?.models || []).map((model) => model.name)), [exposed])

  const counts = useMemo(() => {
    const modelList = exposed?.models || []
    const groupList = groupsState?.groups || []
    return {
      total: modelList.length + groupList.length,
      // A single model shadowed by an enabled same-name group is not effectively published.
      enabled:
        modelList.filter((model) => model.enabled && model.available && !enabledGroupNames.has(model.name)).length +
        groupList.filter((group) => group.enabled).length,
      models: modelList.length,
      groups: groupList.length,
      unpublished: (exposed?.realModels || []).filter((option) => !option.exposedId).length
    }
  }, [exposed, groupsState, enabledGroupNames])

  // Same names are allowed between groups and single models (an enabled group wins), so only
  // exposed names and aliases block a new exposed name.
  const reservedNames = useMemo(() => {
    const names = new Set<string>()
    for (const model of exposed?.models || []) names.add(model.name)
    for (const alias of routing?.aliases || []) names.add(alias.alias)
    return names
  }, [exposed, routing])

  const groupModelOptions = useMemo<GatewayModel[]>(() => (exposed?.realModels || []).map(realOptionToGatewayModel), [exposed])

  const openAddModels = (preselectAll = false) => {
    setAddPreselectAll(preselectAll)
    setAddModelsOpen(true)
  }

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

  const toggleModel = async (model: ExposedModelView, nextEnabled: boolean) => {
    if (busyId) return
    setBusyId(model.id)
    setBusyAction('toggle')
    try {
      setExposed(await api.updateExposedModel(model.id, { enabled: nextEnabled }))
      toast(nextEnabled ? `对外模型「${model.name}」已启用` : `对外模型「${model.name}」已停用`)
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
      if (deleteTarget.kind === 'model') {
        setExposed(await api.deleteExposedModel(deleteTarget.model.id))
        toast(`已删除对外模型「${deleteTarget.model.name}」`)
      } else {
        setGroupsState(await api.deleteModelGroup(deleteTarget.group.id))
        toast(`已删除模型组「${deleteTarget.group.name}」`)
      }
      setDeleteTarget(null)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setDeleting(false)
    }
  }

  const handleModelsSaved = (state: ExposedModelsState, message: string) => {
    const previousIds = new Set((exposed?.models || []).map((model) => model.id))
    setExposed(state)
    setAddModelsOpen(false)
    setEditModel(null)
    const created = state.models.find((model) => !previousIds.has(model.id))
    if (created) setSelectedKey(`model:${created.id}`)
    toast(message)
  }

  const handleGroupSaved = (state: ModelGroupsState, message: string) => {
    const previousIds = new Set((groupsState?.groups || []).map((group) => group.id))
    setGroupsState(state)
    setGroupModalOpen(false)
    if (!editingGroup) {
      const created = state.groups.find((group) => !previousIds.has(group.id))
      if (created) setSelectedKey(`group:${created.id}`)
    }
    setEditingGroup(null)
    toast(message)
  }

  return (
    <div>
      <PageHeader
        eyebrow="模型与网关"
        title="对外模型"
        description="只有在这里添加的单模型或模型组才会暴露在 /v1/models 并供客户端调用。"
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
            <Button variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} onClick={() => openAddModels(false)}>
              添加模型
            </Button>
          </>
        }
      />

      {loading && !exposed ? (
        <Card className="flex flex-col items-center justify-center gap-3 py-20">
          <Spinner className="h-6 w-6 text-brand" />
          <div className="text-sm text-ink-2">正在载入对外模型…</div>
        </Card>
      ) : !exposed && loadError ? (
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
      ) : exposed && groupsState ? (
        items.length === 0 ? (
          <Card padded={false} className="overflow-hidden">
            <div className="grid-dots border-b border-line bg-surface-2/50 px-6 py-10 sm:px-10 sm:py-12">
              <EmptyState
                className="border-0 bg-transparent py-0"
                icon={<Cpu className="h-6 w-6" />}
                title="还没有对外模型"
                description="未添加的真实模型默认不对外：既不会出现在 /v1/models，也不能被客户端直接调用。添加单个模型（如 deepseek-chat）或模型组（如 chat-pro）后即可对外提供服务。"
              >
                <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => openAddModels(false)}>
                  添加模型
                </Button>
                <Button variant="secondary" icon={<Layers className="h-4 w-4" />} onClick={openAddGroup}>
                  添加模型组
                </Button>
              </EmptyState>
            </div>
            {counts.unpublished > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-6 py-3.5 sm:px-10">
                <div className="text-xs leading-relaxed text-ink-2">
                  当前有 <span className="font-semibold text-ink">{counts.unpublished}</span> 个已启用真实模型尚未发布（来自已启用的供应商与 Cherry Plus）。
                </div>
                <Button variant="soft" size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => openAddModels(true)}>
                  添加全部已启用模型
                </Button>
              </div>
            )}
            <div className="flex items-start gap-2 px-6 py-4 text-xs leading-relaxed text-ink-3 sm:px-10">
              <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                对外模型名与模型组名直接作为 <code className="font-mono">model</code> 参数，支持中文、字母、数字、单个空格与 . _ - / ( ) [ ] @ +，不能含冒号、连续空格或以空格结尾；同名时模型组优先，同名单模型被覆盖。别名不能与对外模型、模型组重名。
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
                    <h2 className="text-[13px] font-semibold text-ink">对外模型列表</h2>
                    <Badge tone="neutral">{counts.total}</Badge>
                  </div>
                </div>
                <div className="mt-2 grid grid-cols-2 gap-1.5">
                  <Button variant="primary" size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => openAddModels(false)} className="w-full">
                    添加模型
                  </Button>
                  <Button variant="secondary" size="sm" icon={<Layers className="h-3.5 w-3.5" />} onClick={openAddGroup} className="w-full">
                    添加模型组
                  </Button>
                </div>
                <div className="mt-2.5 grid grid-cols-3 gap-1.5">
                  <ListStat label="已发布" value={`${counts.enabled}/${counts.total}`} />
                  <ListStat label="单模型" value={String(counts.models)} />
                  <ListStat label="模型组" value={String(counts.groups)} />
                </div>
                <div className="relative mt-2.5">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-3" />
                  <Input
                    inputSize="sm"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder="搜索对外名称或真实模型…"
                    className="pl-8"
                    aria-label="搜索对外模型"
                  />
                </div>
                <Segmented<TypeFilter>
                  className="mt-2.5"
                  size="sm"
                  fullWidth
                  value={typeFilter}
                  onChange={setTypeFilter}
                  options={[
                    { value: 'all', label: '全部', count: counts.total },
                    { value: 'model', label: '单模型', count: counts.models },
                    { value: 'group', label: '模型组', count: counts.groups }
                  ]}
                />
              </div>

              <div className="scroll-area flex-1 space-y-1 overflow-y-auto p-2">
                {filteredItems.length === 0 ? (
                  <div className="px-3 py-6 text-center text-xs leading-relaxed text-ink-2">
                    没有符合条件的对外模型。
                    <button
                      type="button"
                      className="ml-1 font-medium text-brand hover:underline"
                      onClick={() => {
                        setSearch('')
                        setTypeFilter('all')
                      }}
                    >
                      清除筛选
                    </button>
                  </div>
                ) : (
                  filteredItems.map((item) => {
                    const active = item.key === selectedKey
                    if (item.kind === 'model') {
                      const model = item.model
                      const shadowed = enabledGroupNames.has(model.name)
                      const stateBadge = !model.enabled ? (
                        <Badge tone="neutral">停用</Badge>
                      ) : !model.available ? (
                        <Badge tone="err">目标不可用</Badge>
                      ) : shadowed ? (
                        <Badge tone="warn" title="存在同名且已启用的模型组：客户端使用该名称时优先调用模型组">
                          被模型组覆盖
                        </Badge>
                      ) : (
                        <Badge tone="ok">正常</Badge>
                      )
                      return (
                        <button
                          key={item.key}
                          type="button"
                          onClick={() => setSelectedKey(item.key)}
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
                            <Cpu className="h-4 w-4" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-1.5">
                              <span className={cn('truncate text-[13px] font-semibold', active ? 'text-brand' : 'text-ink')}>{model.name}</span>
                              {stateBadge}
                            </span>
                            <span className="mt-0.5 block truncate text-[11px] text-ink-3">
                              单模型 · {model.providerName} · {model.modelId}
                            </span>
                          </span>
                          <ChevronRight className={cn('h-4 w-4 shrink-0 transition-colors', active ? 'text-brand' : 'text-ink-3/50 group-hover:text-ink-3')} />
                        </button>
                      )
                    }
                    const group = item.group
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
                        key={item.key}
                        type="button"
                        onClick={() => setSelectedKey(item.key)}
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
                            模型组 · {strategySummaryShort(group)} · {group.members.length} 成员 · {formatNumber(group.runtime.stats.requests)} 请求
                          </span>
                        </span>
                        <ChevronRight className={cn('h-4 w-4 shrink-0 transition-colors', active ? 'text-brand' : 'text-ink-3/50 group-hover:text-ink-3')} />
                      </button>
                    )
                  })
                )}
              </div>

              <div className="border-t border-line bg-surface-2/50 px-3.5 py-2.5 text-[11px] leading-relaxed text-ink-3">
                对外模型名即客户端 <code className="font-mono">model</code> 参数 · 监控每 5 秒自动刷新
              </div>
            </Card>

            {/* Right workspace */}
            <div className="min-w-0">
              {selectedItem?.kind === 'model' && (
                <ExposedModelDetail
                  key={selectedItem.model.id}
                  model={selectedItem.model}
                  conflictGroup={(groupsState?.groups || []).find((group) => group.name === selectedItem.model.name) || null}
                  busy={busyId === selectedItem.model.id}
                  onToggle={(enabled) => void toggleModel(selectedItem.model, enabled)}
                  onEdit={() => setEditModel(selectedItem.model)}
                  onDelete={() => setDeleteTarget({ kind: 'model', model: selectedItem.model })}
                  onOpenGateway={onOpenGateway}
                />
              )}
              {selectedItem?.kind === 'group' && (
                <GroupDetail
                  key={selectedItem.group.id}
                  group={selectedItem.group}
                  conflictModelName={exposedNames.has(selectedItem.group.name) ? selectedItem.group.name : undefined}
                  tab={detailTab}
                  onTabChange={setDetailTab}
                  busy={busyId === selectedItem.group.id}
                  busyAction={busyAction}
                  onEdit={() => {
                    setEditingGroup(selectedItem.group)
                    setGroupModalOpen(true)
                  }}
                  onDelete={() => setDeleteTarget({ kind: 'group', group: selectedItem.group })}
                  onToggle={(enabled) => void runGroupAction(selectedItem.group, 'toggle', enabled)}
                  onHealthCheck={() => void runGroupAction(selectedItem.group, 'health')}
                  onReset={() => void runGroupAction(selectedItem.group, 'reset')}
                />
              )}
            </div>
          </div>
        )
      ) : null}

      <AddModelsModal
        open={addModelsOpen}
        exposed={exposed}
        reservedNames={reservedNames}
        groupNames={allGroupNames}
        preselectAll={addPreselectAll}
        onClose={() => setAddModelsOpen(false)}
        onSaved={handleModelsSaved}
      />

      <EditModelModal
        model={editModel}
        reservedNames={reservedNames}
        groupNames={allGroupNames}
        onClose={() => setEditModel(null)}
        onSaved={handleModelsSaved}
      />

      <GroupModal
        open={groupModalOpen}
        editing={editingGroup}
        models={groupModelOptions}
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
        title={
          deleteTarget?.kind === 'model'
            ? `删除对外模型「${deleteTarget.model.name}」？`
            : `删除模型组「${deleteTarget?.kind === 'group' ? deleteTarget.group.name : ''}」？`
        }
        message={
          deleteTarget?.kind === 'model' ? (
            <>
              删除后客户端将无法再通过 <code className="font-mono">{deleteTarget.model.name}</code> 调用该模型，它也会从 <code className="font-mono">/v1/models</code> 中消失。
              真实模型与供应商配置不受影响，仍可在「模型服务」中查看。指向该名称的模型别名将失效。此操作不可撤销。
            </>
          ) : (
            '删除后该模型组名称不再可用，所有成员配置、熔断状态与监控事件会被清除；使用该组名的客户端请求将返回 404。指向该模型组的别名将失效。此操作不可撤销。'
          )
        }
        confirmLabel={deleteTarget?.kind === 'model' ? '删除对外模型' : '删除模型组'}
      />
    </div>
  )
}

// ---------------------------------------------------------------------------
// Single model detail
// ---------------------------------------------------------------------------

function ExposedModelDetail({
  model,
  conflictGroup = null,
  busy,
  onToggle,
  onEdit,
  onDelete,
  onOpenGateway
}: {
  model: ExposedModelView
  conflictGroup?: { name: string; enabled: boolean } | null
  busy: boolean
  onToggle: (enabled: boolean) => void
  onEdit: () => void
  onDelete: () => void
  onOpenGateway: () => void
}) {
  const endpoint = typeof window !== 'undefined' ? `${window.location.origin}/v1/chat/completions` : 'http://127.0.0.1:8787/v1/chat/completions'
  const curl = `curl ${endpoint} \\\n  -H "Authorization: Bearer <你的网关密钥>" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${model.name}","messages":[{"role":"user","content":"你好"}]}'`

  return (
    <Card padded={false} className="overflow-hidden">
      <div className="p-4 sm:p-5">
        <div className="flex flex-col gap-4 xl:flex-row xl:items-start xl:justify-between">
          <div className="flex min-w-0 items-start gap-3.5">
            <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-brand-soft text-brand">
              <Cpu className="h-5 w-5" />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                <h2 className="break-all text-lg font-semibold tracking-tight text-ink">{model.name}</h2>
                <Badge tone="brand">单模型</Badge>
                <Badge tone={model.enabled ? 'ok' : 'neutral'}>{model.enabled ? '已启用' : '已停用'}</Badge>
                {!model.available && <Badge tone="err">目标不可用</Badge>}
                <Badge tone="neutral">{model.providerName}</Badge>
              </div>
              {model.description && <p className="mt-1 max-w-2xl text-xs leading-relaxed text-ink-2">{model.description}</p>}
              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ink-3">
                <span>
                  真实模型 <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[10.5px] text-ink-2">{model.target}</code>
                </span>
                {model.contextWindow ? <span>上下文 {formatContextWindow(model.contextWindow)}</span> : null}
                <span>更新于 {formatTime(model.updatedAt)}</span>
              </div>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <div className="mr-1 flex items-center gap-2 rounded-lg border border-line bg-surface-2 px-2.5 py-1.5">
              <span className="text-[11.5px] font-medium text-ink-2">启用</span>
              <Switch checked={model.enabled} onChange={onToggle} disabled={busy} label={`启用对外模型 ${model.name}`} />
            </div>
            <Button variant="secondary" size="sm" icon={<Pencil className="h-3.5 w-3.5" />} onClick={onEdit}>
              编辑
            </Button>
            <Button
              variant="danger-ghost"
              size="icon-sm"
              icon={<Trash2 className="h-3.5 w-3.5" />}
              onClick={onDelete}
              title="删除对外模型"
              aria-label={`删除对外模型 ${model.name}`}
            />
          </div>
        </div>

        {!model.available && (
          <Notice tone="err" icon={<CircleAlert className="h-4 w-4" />} className="mt-4">
            <span className="font-semibold">目标模型当前不可用：</span>
            {model.unavailableReason || '所属提供商或真实模型已停用 / 被删除'}
            。该对外模型不会出现在 /v1/models，客户端调用会返回 404；请到「模型服务」重新启用对应供应商与模型，或删除此条目。
          </Notice>
        )}
        {model.enabled && model.available && (
          <Notice tone="neutral" className="mt-4 text-[12px]">
            该模型已对外发布：客户端可使用 <code className="font-mono">{model.name}</code> 调用，并会出现在 <code className="font-mono">GET /v1/models</code>、Playground、定时任务与 IM 频道的模型选择中。
          </Notice>
        )}
        {conflictGroup && conflictGroup.enabled && (
          <Notice tone="warn" className="mt-3 text-[12px]">
            存在同名且已启用的模型组「<code className="font-mono">{conflictGroup.name}</code>」：<span className="font-semibold">模型组优先</span>，客户端使用{' '}
            <code className="font-mono">{conflictGroup.name}</code> 将调用模型组；当前单模型被覆盖，不会出现在 <code className="font-mono">/v1/models</code>、Playground 与回退模型选择中。停用、改名或删除同名模型组后自动恢复。
          </Notice>
        )}
        {conflictGroup && !conflictGroup.enabled && (
          <Notice tone="info" className="mt-3 text-[12px]">
            存在同名模型组「<code className="font-mono">{conflictGroup.name}</code>」（当前已停用）：客户端使用{' '}
            <code className="font-mono">{conflictGroup.name}</code> 调用当前单模型；启用该模型组后将优先调用模型组，本单模型会被覆盖。
          </Notice>
        )}

        <div className="mt-4 grid grid-cols-2 gap-2.5 lg:grid-cols-4">
          <InfoTile label="对外模型 ID" value={model.name} mono hint="客户端 model 参数" />
          <InfoTile label="真实模型" value={model.modelId} mono hint={model.providerName} />
          <InfoTile label="显示名" value={model.displayName || '—'} hint="用于 Playground 与列表展示" />
          <InfoTile label="最大输出" value={model.maxOutputTokens ? formatContextWindow(model.maxOutputTokens) : '—'} hint="客户端未传 max_tokens 时自动填入" mono />
        </div>

        {(model.contextWindow || model.inputModalities?.length || model.outputModalities?.length || model.reasoning || (model.capabilities && model.capabilities.length > 0)) && (
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            {model.contextWindow ? <Badge tone="neutral">上下文 {formatContextWindow(model.contextWindow)}</Badge> : null}
            {model.inputModalities?.length ? (
              <Badge tone="outline">输入 {model.inputModalities.map(inputModalityLabel).join(' / ')}</Badge>
            ) : null}
            {model.outputModalities?.length ? (
              <Badge tone="outline">输出 {model.outputModalities.map(outputModalityLabel).join(' / ')}</Badge>
            ) : null}
            {model.reasoning ? (
              <Badge tone="brand" title={model.reasoning.wireDialect ? `目录标注协议：${model.reasoning.wireDialect}` : undefined}>
                思考 {reasoningSummary(model.reasoning)}
              </Badge>
            ) : null}
            {(model.capabilities || []).slice(0, 10).map((cap) => (
              <span key={cap} className="rounded bg-surface-3 px-1.5 py-0.5 text-[10.5px] leading-4 text-ink-2" title={cap}>
                {capabilityLabel(cap)}
              </span>
            ))}
          </div>
        )}

        <div className="mt-5">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[13px] font-semibold text-ink">调用示例</h3>
            <button type="button" onClick={onOpenGateway} className="inline-flex items-center gap-1 text-[12px] font-medium text-brand hover:underline">
              前往 API 网关 <ExternalLink className="h-3 w-3" />
            </button>
          </div>
          <CodeBlock code={curl} maxHeight="max-h-48" />
          <p className="mt-2 text-[11px] leading-relaxed text-ink-3">
            将 <code className="font-mono">&lt;你的网关密钥&gt;</code> 替换为 API 网关中创建的密钥；OpenAI SDK、Anthropic 兼容端点（<code className="font-mono">/v1/messages</code>）与 Responses（<code className="font-mono">/v1/responses</code>）同样使用此模型名。模型组同样直接填写组名。
          </p>
        </div>
      </div>
    </Card>
  )
}

function InfoTile({ label, value, hint, mono }: { label: string; value: string; hint: string; mono?: boolean }) {
  return (
    <div className="min-w-0 rounded-xl border border-line bg-surface-2/50 px-3 py-2.5">
      <div className="text-[11px] font-medium text-ink-3">{label}</div>
      <div className={cn('mt-1 truncate text-[13px] font-semibold tracking-tight text-ink', mono && 'font-mono text-[12px]')} title={value}>
        {value}
      </div>
      <div className="mt-0.5 truncate text-[11px] text-ink-3" title={hint}>
        {hint}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Add single models modal (batch select from enabled real models)
// ---------------------------------------------------------------------------

function AddModelsModal({
  open,
  exposed,
  reservedNames,
  groupNames,
  preselectAll,
  onClose,
  onSaved
}: {
  open: boolean
  exposed: ExposedModelsState | null
  reservedNames: Set<string>
  groupNames: Set<string>
  preselectAll: boolean
  onClose: () => void
  onSaved: (state: ExposedModelsState, message: string) => void
}) {
  const { toast } = useToast()
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<Record<string, { name: string; displayName: string }>>({})
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const candidates = useMemo(() => (exposed?.realModels || []).filter((option) => !option.exposedId), [exposed])
  // Live references so the 5-second parent refresh does not reset the in-progress selection.
  const candidatesRef = useRef(candidates)
  candidatesRef.current = candidates
  const reservedRef = useRef(reservedNames)
  reservedRef.current = reservedNames

  useEffect(() => {
    if (!open) return
    setSearch('')
    setError('')
    if (preselectAll) {
      const taken = new Set(reservedRef.current)
      const next: Record<string, { name: string; displayName: string }> = {}
      for (const option of candidatesRef.current) {
        const name = uniqueDefaultName(option.modelId, taken)
        taken.add(name)
        next[option.target] = { name, displayName: '' }
      }
      setSelected(next)
    } else {
      setSelected({})
    }
  }, [open, preselectAll])

  const filtered = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    if (!keyword) return candidates
    return candidates.filter((option) =>
      [option.modelId, option.modelName, option.providerName, option.target].some((text) => text.toLowerCase().includes(keyword))
    )
  }, [candidates, search])

  const selectedTargets = Object.keys(selected)
  const selectedNames = selectedTargets.map((target) => (selected[target]?.name || '').trim()).filter(Boolean)
  const hasIssue = selectedTargets.some((target) => {
    const current = (selected[target]?.name || '').trim()
    return Boolean(exposedNameIssue(current, reservedNames, selectedNames.filter((name) => name !== current)))
  })

  const toggle = (option: RealModelOption) => {
    setSelected((prev) => {
      if (prev[option.target]) {
        const next = { ...prev }
        delete next[option.target]
        return next
      }
      const taken = new Set([...reservedNames, ...Object.values(prev).map((item) => item.name.trim()).filter(Boolean)])
      return { ...prev, [option.target]: { name: uniqueDefaultName(option.modelId, taken), displayName: '' } }
    })
  }

  const selectAllVisible = () => {
    setSelected((prev) => {
      const taken = new Set([...reservedNames, ...Object.values(prev).map((item) => item.name.trim()).filter(Boolean)])
      const next = { ...prev }
      for (const option of filtered) {
        if (next[option.target]) continue
        const name = uniqueDefaultName(option.modelId, taken)
        taken.add(name)
        next[option.target] = { name, displayName: '' }
      }
      return next
    })
  }

  const patch = (target: string, partial: Partial<{ name: string; displayName: string }>) => {
    setSelected((prev) => (prev[target] ? { ...prev, [target]: { ...prev[target], ...partial } } : prev))
  }

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (saving || selectedTargets.length === 0) return
    const payload = selectedTargets.map((target) => ({
      target,
      name: selected[target].name.trim(),
      ...(selected[target].displayName.trim() ? { displayName: selected[target].displayName.trim() } : {})
    }))
    setSaving(true)
    setError('')
    try {
      const state = await api.createExposedModels(payload)
      onSaved(state, payload.length > 1 ? `已添加 ${payload.length} 个对外模型` : `已添加对外模型「${payload[0].name}」`)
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
      size="xl"
      title="添加模型"
      description="从已启用的真实模型（各供应商与 Cherry Plus）中选择要对外发布的模型。未选中的模型不会出现在 /v1/models，也不能被客户端调用。"
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
          <Cpu className="h-4 w-4" />
        </span>
      }
    >
      <form onSubmit={submit} className="space-y-3.5">
        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="relative sm:w-72">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-3" />
            <Input
              inputSize="sm"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索供应商、模型 ID 或名称…"
              className="pl-8"
              aria-label="搜索可添加的真实模型"
            />
          </div>
          <div className="flex items-center gap-2">
            <span className="text-[11.5px] text-ink-3">
              已选 {selectedTargets.length} / {candidates.length}
            </span>
            <Button type="button" variant="ghost" size="xs" onClick={selectAllVisible} disabled={filtered.length === 0 || candidates.length === selectedTargets.length}>
              全选当前
            </Button>
            <Button type="button" variant="ghost" size="xs" onClick={() => setSelected({})} disabled={selectedTargets.length === 0}>
              清空
            </Button>
          </div>
        </div>

        {candidates.length === 0 ? (
          <div className="rounded-xl border border-dashed border-line px-4 py-8 text-center text-[13px] leading-relaxed text-ink-2">
            没有可添加的真实模型：所有已启用模型都已发布，或还没有已启用的模型。
            <br />
            请先到「模型服务」添加供应商并启用模型（或登录 Cherry Plus）。
          </div>
        ) : filtered.length === 0 ? (
          <div className="rounded-xl border border-dashed border-line px-4 py-8 text-center text-[13px] text-ink-2">
            没有匹配「{search}」的已启用真实模型。
            <button
              type="button"
              className="ml-1 font-medium text-brand hover:underline"
              onClick={() => setSearch('')}
            >
              清除搜索
            </button>
          </div>
        ) : (
          <div className="scroll-area max-h-[46vh] space-y-2 overflow-y-auto pr-1">
            {filtered.map((option) => {
              const picked = selected[option.target]
              const issue = picked ? exposedNameIssue(picked.name, reservedNames, selectedNames.filter((name) => name !== picked.name.trim())) : ''
              return (
                <div
                  key={option.target}
                  className={cn(
                    'rounded-xl border px-3.5 py-3 transition-colors',
                    picked ? 'border-brand/40 bg-brand-soft/25' : 'border-line bg-surface-2/30 hover:border-line-strong'
                  )}
                >
                  <div className="flex items-start gap-3">
                    <input
                      type="checkbox"
                      checked={Boolean(picked)}
                      onChange={() => toggle(option)}
                      className="mt-1 h-4 w-4 shrink-0 accent-brand"
                      aria-label={`选择 ${option.providerName} ${option.modelId}`}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="break-all font-mono text-[12.5px] font-semibold text-ink">{option.modelId}</span>
                        {option.modelName && option.modelName !== option.modelId && <span className="truncate text-[12px] text-ink-2">{option.modelName}</span>}
                        <Badge tone="neutral">{option.providerName}</Badge>
                        {option.contextWindow ? <span className="text-[11px] text-ink-3">上下文 {formatContextWindow(option.contextWindow)}</span> : null}
                        {option.maxOutputTokens ? <span className="text-[11px] text-ink-3">最大输出 {formatContextWindow(option.maxOutputTokens)}</span> : null}
                        {option.inputModalities?.length ? <span className="text-[11px] text-ink-3">输入 {option.inputModalities.map(inputModalityLabel).join('/')}</span> : null}
                        {option.outputModalities?.length ? <span className="text-[11px] text-ink-3">输出 {option.outputModalities.map(outputModalityLabel).join('/')}</span> : null}
                        {option.reasoning ? <span className="text-[11px] text-ink-3">思考 {reasoningSummary(option.reasoning)}</span> : null}
                      </div>
                      {option.capabilities && option.capabilities.length > 0 && (
                        <div className="mt-1 flex flex-wrap gap-1">
                          {option.capabilities.slice(0, 6).map((cap) => (
                            <span key={cap} className="rounded bg-surface-3 px-1.5 py-0.5 text-[10px] leading-4 text-ink-3" title={cap}>
                              {capabilityLabel(cap)}
                            </span>
                          ))}
                        </div>
                      )}
                      {picked && (
                        <div className="mt-2.5 grid gap-2.5 sm:grid-cols-2">
                          <Field
                            label="对外模型名（客户端 model）"
                            htmlFor={`add-name-${option.target}`}
                            error={issue || undefined}
                            hint={picked && !issue && groupNames.has(picked.name.trim()) ? '已有同名模型组：发布后模型组优先，此单模型会被覆盖' : undefined}
                          >
                            <Input
                              id={`add-name-${option.target}`}
                              inputSize="sm"
                              value={picked.name}
                              onChange={(event) => patch(option.target, { name: event.target.value })}
                              placeholder="例如 deepseek-chat"
                              className="font-mono"
                              maxLength={80}
                              invalid={Boolean(issue)}
                            />
                          </Field>
                          <Field label="显示名（可选）" htmlFor={`add-display-${option.target}`}>
                            <Input
                              id={`add-display-${option.target}`}
                              inputSize="sm"
                              value={picked.displayName}
                              onChange={(event) => patch(option.target, { displayName: event.target.value })}
                              placeholder={option.modelName || option.modelId}
                              maxLength={80}
                            />
                          </Field>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {error && (
          <Notice tone="err" icon={<CircleAlert className="h-4 w-4" />}>
            {error}
          </Notice>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <span className="text-[11px] leading-relaxed text-ink-3">
            对外模型名需以中文、字母或数字开头，可含中文、字母、数字、空格与 . _ - / ( ) [ ] @ +（≤ 80 字符），不能与已有对外模型或别名重名，不能包含冒号、连续空格，也不能以空格结尾；可与模型组同名（同名时模型组优先，该单模型会被覆盖）。
          </span>
          <div className="flex items-center gap-2">
            <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={saving}>
              取消
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              loading={saving}
              disabled={selectedTargets.length === 0 || hasIssue}
              icon={<Plus className="h-3.5 w-3.5" />}
            >
              添加{selectedTargets.length > 0 ? ` ${selectedTargets.length} 个` : ''}对外模型
            </Button>
          </div>
        </div>
      </form>
    </Modal>
  )
}

// ---------------------------------------------------------------------------
// Edit single model modal
// ---------------------------------------------------------------------------

function EditModelModal({
  model,
  reservedNames,
  groupNames,
  onClose,
  onSaved
}: {
  model: ExposedModelView | null
  reservedNames: Set<string>
  groupNames: Set<string>
  onClose: () => void
  onSaved: (state: ExposedModelsState, message: string) => void
}) {
  const { toast } = useToast()
  const [name, setName] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [description, setDescription] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!model) return
    setName(model.name)
    setDisplayName(model.displayName || '')
    setDescription(model.description || '')
    setEnabled(model.enabled)
    setError('')
  }, [model])

  const otherNames = useMemo(() => {
    const next = new Set(reservedNames)
    if (model) next.delete(model.name)
    return next
  }, [reservedNames, model])

  const issue = model ? exposedNameIssue(name, otherNames) : ''

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!model || saving || issue) return
    setSaving(true)
    setError('')
    try {
      const state = await api.updateExposedModel(model.id, {
        name: name.trim(),
        displayName: displayName.trim(),
        description: description.trim(),
        enabled
      })
      onSaved(state, `对外模型「${name.trim()}」已更新`)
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
      open={Boolean(model)}
      onClose={() => {
        if (!saving) onClose()
      }}
      size="lg"
      title="编辑对外模型"
      description="修改对外模型名会影响客户端调用时填写的 model 参数；指向旧名称的别名需要重新设置。"
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
          <Cpu className="h-4 w-4" />
        </span>
      }
    >
      <form onSubmit={submit} className="space-y-3.5">
        <div className="rounded-xl border border-line bg-surface-2/50 px-3.5 py-2.5 text-[12px] text-ink-2">
          真实模型：<code className="font-mono text-ink">{model?.target}</code>
          <span className="mx-2 opacity-40">·</span>
          {model?.providerName}
          {model && !model.available && <span className="ml-2 text-err">（当前不可用）</span>}
        </div>
        <Field
          label="对外模型名（客户端 model）"
          htmlFor="edit-exposed-name"
          required
          error={issue || undefined}
          hint={!issue && groupNames.has(name.trim()) ? '已有同名模型组：保存后模型组优先，此单模型会被覆盖' : undefined}
        >
          <Input id="edit-exposed-name" value={name} onChange={(event) => setName(event.target.value)} className="font-mono" maxLength={80} invalid={Boolean(issue)} />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="显示名（可选）" htmlFor="edit-exposed-display">
            <Input id="edit-exposed-display" value={displayName} onChange={(event) => setDisplayName(event.target.value)} placeholder={model?.modelName || model?.modelId || ''} maxLength={80} />
          </Field>
          <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-surface-2/50 px-3.5 py-2.5">
            <div>
              <div className="text-[13px] font-medium text-ink">启用</div>
              <div className="mt-0.5 text-[11px] text-ink-3">停用后不可调用且不出现在 /v1/models</div>
            </div>
            <Switch checked={enabled} onChange={setEnabled} label="启用对外模型" />
          </div>
        </div>
        <Field label="描述（可选）" htmlFor="edit-exposed-desc">
          <Textarea id="edit-exposed-desc" value={description} onChange={(event) => setDescription(event.target.value)} placeholder="例如：日常对话主力模型" maxLength={300} className="min-h-[72px]" />
        </Field>
        {error && (
          <Notice tone="err" icon={<CircleAlert className="h-4 w-4" />}>
            {error}
          </Notice>
        )}
        <div className="flex items-center justify-end gap-2 pt-1">
          <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button type="submit" variant="primary" size="sm" loading={saving} disabled={Boolean(issue)}>
            保存修改
          </Button>
        </div>
      </form>
    </Modal>
  )
}

// ---------------------------------------------------------------------------
// Model group panels (reused from the previous 模型组 page)
// ---------------------------------------------------------------------------

function ListStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-line bg-surface-2/60 px-2 py-1.5">
      <div className="text-[10.5px] leading-4 text-ink-3">{label}</div>
      <div className="truncate font-mono text-[13px] font-semibold leading-5 text-ink">{value}</div>
    </div>
  )
}

function strategySummary(group: ModelGroup): string {
  if (group.strategy === 'priority') return '优先级故障转移'
  if (group.strategy === 'weighted') return '按权重随机'
  if (!group.roundRobin.enabled) return '轮询（已关闭 → 优先级）'
  return group.roundRobin.weighted ? '加权平滑轮询' : '等权轮询'
}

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
                <Badge tone="brand">模型组</Badge>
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

        {conflictModelName && group.enabled && (
          <Notice tone="warn" className="mt-4 text-[12px]">
            存在同名对外单模型「<code className="font-mono">{conflictModelName}</code>」：<span className="font-semibold">模型组优先</span>，客户端使用{' '}
            <code className="font-mono">{conflictModelName}</code> 调用本模型组；该单模型当前被覆盖，不会出现在 <code className="font-mono">/v1/models</code> 与 Playground 中。停用、改名或删除本模型组后单模型自动恢复。
          </Notice>
        )}
        {conflictModelName && !group.enabled && (
          <Notice tone="info" className="mt-4 text-[12px]">
            存在同名对外单模型「<code className="font-mono">{conflictModelName}</code>」：本模型组当前已停用，客户端使用{' '}
            <code className="font-mono">{conflictModelName}</code> 将调用该单模型；启用本模型组后该名称将优先调用模型组。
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
          <span className="text-[11px] text-ink-3">成员可来自不同供应商，无需先发布为对外单模型；按优先级从小到大尝试，同优先级按权重从高到低</span>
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
          调用方式：<code className="font-mono">{'POST /v1/chat/completions'}</code>（以及 <code className="font-mono">/v1/messages</code>、<code className="font-mono">/v1/responses</code>、Playground、定时任务、IM 频道）的 <code className="font-mono">model</code> 直接填模型组名称即可；故障转移只发生在响应开始输出之前，流式响应中途断开不会重新切换。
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
  const [modalTab, setModalTab] = useState<'basic' | 'resilience'>('basic')
  const [form, setForm] = useState<GroupFormState>(DEFAULT_FORM)
  const [pickModel, setPickModel] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    setModalTab('basic')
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
      setModalTab('basic')
      setError('请填写模型组名称')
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
      title={editing ? '编辑模型组' : '添加模型组'}
      description="将多个供应商的真实模型组合为一个高可用对外模型 ID，支持优先级、权重随机与轮询调度。"
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
          <Layers className="h-4 w-4" />
        </span>
      }
      footer={
        <>
          <div className="mr-auto flex items-center gap-2">
            <Switch checked={form.enabled} onChange={(next) => patch({ enabled: next })} label="启用模型组" />
            <span className="text-xs font-medium text-ink-2">{form.enabled ? '启用模型组' : '已停用'}</span>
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
            {editing ? '保存修改' : '创建模型组'}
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
            <div className="grid gap-3.5 sm:grid-cols-2">
              <Field label="模型组名称（对外模型 ID）" htmlFor="mg-name" required>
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
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
                    <ShieldCheck className="h-4 w-4 text-ok" />
                    成员模型（{form.members.length}）
                  </div>
                  <div className="mt-0.5 text-xs text-ink-3">优先级 1–100（越小越优先）· 权重 1–100 · 最多 20 个成员</div>
                </div>
                <div className="flex min-w-0 items-center gap-2">
                  <Select
                    value={pickModel}
                    onChange={(event) => setPickModel(event.target.value)}
                    disabled={addableModels.length === 0}
                    aria-label="选择要添加的模型"
                    selectSize="sm"
                    className="max-w-[260px]"
                  >
                    {addableModels.length === 0 && <option value="">没有可添加的模型</option>}
                    {addableModels.map((model) => (
                      <option key={model.qualified} value={model.qualified}>
                        {model.providerName} · {model.id}
                      </option>
                    ))}
                  </Select>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    icon={<Plus className="h-3.5 w-3.5" />}
                    onClick={addMember}
                    disabled={addableModels.length === 0 || form.members.length >= 20}
                  >
                    添加成员
                  </Button>
                </div>
              </div>

              {form.members.length === 0 ? (
                <div className="rounded-lg border border-dashed border-line px-4 py-6 text-center text-xs text-ink-3">
                  请从右上角选择已启用的真实模型并添加；建议至少配置 2 个不同供应商的模型。
                </div>
              ) : (
                <div className="space-y-2">
                  {form.members.map((member, index) => (
                    <div key={`${member.id || 'new'}-${index}`} className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface px-3 py-2.5">
                      <Select
                        value={member.model}
                        onChange={(event) => updateMember(index, { model: event.target.value })}
                        aria-label={`成员 ${index + 1} 模型`}
                        selectSize="sm"
                        wrapperClassName="min-w-[200px] flex-1"
                      >
                        {!models.some((model) => model.qualified === member.model) && <option value={member.model}>{member.model}（当前配置）</option>}
                        {models.map((model) => (
                          <option key={model.qualified} value={model.qualified} disabled={usedModels.has(model.qualified) && model.qualified !== member.model}>
                            {model.providerName} · {model.id}
                          </option>
                        ))}
                      </Select>
                      <div className="flex items-center gap-1.5">
                        <span className="text-[11.5px] text-ink-3">优先级</span>
                        <Input
                          id={`mg-member-priority-${index}`}
                          type="number"
                          min={1}
                          max={100}
                          value={member.priority}
                          onChange={(event) => updateMember(index, { priority: event.target.value })}
                          inputSize="sm"
                          className="w-16 font-mono"
                          aria-label={`成员 ${index + 1} 优先级`}
                        />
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
                  ))}
                </div>
              )}
            </div>

            <Disclosure title="名称与优先级规则">
              模型组名称支持中文、字母、数字、单个空格与 <code className="font-mono">. _ - / ( ) [ ] @ +</code>（≤ 80 字符，不含冒号）。可与对外单模型同名（同名时模型组优先），不能与别名重名。成员直接引用已启用的真实模型，无需先发布为对外单模型。
            </Disclosure>
          </div>
        )}

        {modalTab === 'resilience' && (
          <div className="space-y-4">
            <div className="grid gap-3.5 sm:grid-cols-3">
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

            <div className="grid gap-4 rounded-xl border border-line bg-surface-2/40 p-4 lg:grid-cols-2">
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

            <div className="grid gap-4 lg:grid-cols-2">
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
