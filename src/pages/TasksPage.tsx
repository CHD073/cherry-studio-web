import { useRefreshOnRouteActive } from '../hooks/useRefreshOnRouteActive'
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  CalendarClock,
  CircleAlert,
  Clock,
  History,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  Webhook
} from 'lucide-react'
import type { GatewayModel, ScheduledTask, TasksState, TaskTrigger, TaskWebhookFormat } from '../../shared/types'
import { api, errorMessage } from '../api'
import { cn, formatCacheHitRate, formatDuration, formatNumber, formatTime, formatTokens, truncate } from '../utils'
import {
  Badge,
  Button,
  Card,
  ConfirmModal,
  CopyButton,
  Disclosure,
  EmptyState,
  Field,
  Input,
  Modal,
  Notice,
  PageHeader,
  PageState,
  SectionTitle,
  Select,
  Spinner,
  StatCard,
  Switch,
  Tabs,
  Textarea,
  useToast
} from '../components/ui'

type TasksTab = 'tasks' | 'logs'

const SCHEDULE_PRESETS = [
  { label: '每小时', value: '0 * * * *' },
  { label: '每天 09:00', value: '0 9 * * *' },
  { label: '每周一 09:00', value: '0 9 * * 1' },
  { label: '每 5 分钟', value: '*/5 * * * *' }
]

const TRIGGER_LABEL: Record<TaskTrigger, string> = { schedule: '定时', manual: '手动', webhook: 'Webhook' }

const WEBHOOK_FORMAT_LABEL: Record<TaskWebhookFormat, string> = {
  json: '通用 JSON',
  dingtalk: '钉钉群机器人',
  wecom: '企业微信群机器人',
  feishu: '飞书群机器人'
}

function formatNextRun(iso?: string | null): string {
  if (!iso) return '—'
  const target = Date.parse(iso)
  if (!Number.isFinite(target)) return '—'
  const diff = target - Date.now()
  if (diff <= 0) return '即将执行'
  if (diff < 60_000) return `${Math.max(1, Math.ceil(diff / 1000))} 秒后`
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)} 分钟后`
  if (diff < 86_400_000) return `${(diff / 3_600_000).toFixed(1)} 小时后`
  return `${(diff / 86_400_000).toFixed(1)} 天后`
}

function formatTick(ms: number): string {
  if (ms >= 60_000) return `${Math.round(ms / 60_000)} 分钟`
  if (ms >= 1000) return `${Number.isInteger(ms / 1000) ? ms / 1000 : (ms / 1000).toFixed(1)} 秒`
  return `${ms} 毫秒`
}

/**
 * Scheduled tasks page: tabbed between Task List and Run Logs, with unified StatCards
 * and a two-tab TaskModal (Basic & Prompt vs Webhooks).
 */
export function TasksPage() {
  const { toast } = useToast()
  const [tab, setTab] = useState<TasksTab>('tasks')
  const [data, setData] = useState<TasksState | null>(null)
  const [models, setModels] = useState<GatewayModel[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [busyId, setBusyId] = useState('')
  const [modalOpen, setModalOpen] = useState(false)
  const [editing, setEditing] = useState<ScheduledTask | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<ScheduledTask | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [clearingLogs, setClearingLogs] = useState(false)

  const load = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true)
      setLoadError('')
    }
    try {
      const [tasksRes, gatewayRes] = await Promise.all([api.getTasks(), api.getGateway().catch(() => null)])
      setData(tasksRes)
      if (gatewayRes) setModels(gatewayRes.models)
    } catch (error) {
      if (!silent) setLoadError(errorMessage(error))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useRefreshOnRouteActive('tasks', () => {
    void load(true)
  })

  const enabledCount = useMemo(() => (data?.tasks || []).filter((task) => task.enabled).length, [data])
  const successCount = useMemo(() => (data?.tasks || []).filter((task) => task.lastStatus === 'success').length, [data])
  const failedCount = useMemo(() => (data?.tasks || []).filter((task) => task.lastStatus === 'error').length, [data])

  const toggleTask = async (task: ScheduledTask, enabled: boolean) => {
    setBusyId(task.id)
    try {
      const res = await api.updateTask(task.id, { enabled })
      setData(res)
      toast(enabled ? `已启用「${task.name}」` : `已停用「${task.name}」`)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setBusyId('')
    }
  }

  const runTaskNow = async (task: ScheduledTask) => {
    setBusyId(task.id)
    try {
      const res = await api.runTask(task.id)
      setData(res.state)
      if (res.run.status === 'success') {
        toast(`「${task.name}」执行成功（${formatDuration(res.run.durationMs)}）`)
        if (res.run.delivery && !res.run.delivery.ok) {
          toast(`Webhook 投递失败：${res.run.delivery.error || '未知错误'}`, 'error')
        }
      } else {
        toast(`「${task.name}」执行失败：${res.run.error || '未知错误'}`, 'error')
      }
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setBusyId('')
    }
  }

  const openCreate = () => {
    setEditing(null)
    setModalOpen(true)
  }

  const openEdit = (task: ScheduledTask) => {
    setEditing(task)
    setModalOpen(true)
  }

  const closeModal = () => {
    setModalOpen(false)
    setEditing(null)
  }

  const handleSaved = (state: TasksState, message: string) => {
    setData(state)
    closeModal()
    toast(message)
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      const res = await api.deleteTask(deleteTarget.id)
      setData(res)
      toast(`已删除任务「${deleteTarget.name}」`)
      setDeleteTarget(null)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setDeleting(false)
    }
  }

  const clearLogs = async () => {
    setClearingLogs(true)
    try {
      const res = await api.clearTaskLogs()
      setData(res)
      toast('已清空运行日志')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setClearingLogs(false)
    }
  }

  return (
    <div>
      <PageHeader
        eyebrow="自动化与扩展"
        title="定时任务"
        description="按 Cron 表达式自动调用模型网关并推送结果，同时支持入站 Webhook 随时触发。"
        actions={
          <>
            <Button
              variant="ghost"
              size="sm"
              icon={<RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />}
              onClick={() => void load()}
              disabled={loading}
            >
              刷新
            </Button>
            <Button variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} onClick={openCreate}>
              新建任务
            </Button>
          </>
        }
      />

      {loading && !data ? (
        <PageState kind="loading" message="正在载入定时任务…" />
      ) : !data && loadError ? (
        <PageState kind="error" message={loadError} onRetry={() => void load()} />
      ) : data ? (
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
            <StatCard icon={<CalendarClock className="h-4 w-4" />} label="任务总数" value={formatNumber(data.tasks.length)} unit="/ 50" hint={`每 ${formatTick(data.tickMs)} 巡检`} />
            <StatCard
              icon={<Clock className="h-4 w-4" />}
              label="已启用"
              value={formatNumber(enabledCount)}
              unit="个"
              hint={`已停用 ${data.tasks.length - enabledCount} 个`}
              tone={enabledCount > 0 ? 'ok' : 'neutral'}
            />
            <StatCard
              icon={<Play className="h-4 w-4" />}
              label="上次执行成功"
              value={formatNumber(successCount)}
              unit="个"
              hint={failedCount > 0 ? `上次失败 ${failedCount} 个` : '无异常任务'}
              tone={failedCount > 0 ? 'warn' : 'info'}
            />
            <StatCard
              icon={<History className="h-4 w-4" />}
              label="运行日志"
              value={formatNumber(data.logs.length)}
              unit="条"
              hint="最多保留最近 100 条"
              onClick={() => setTab('logs')}
            />
          </div>

          <Tabs<TasksTab>
            value={tab}
            onChange={setTab}
            options={[
              { value: 'tasks', label: '任务列表', icon: <CalendarClock className="h-3.5 w-3.5" />, count: data.tasks.length },
              { value: 'logs', label: '运行日志', icon: <History className="h-3.5 w-3.5" />, count: data.logs.length }
            ]}
            extra="支持 5/6 位 Cron · 模板变量 {{date}} / {{time}} / {{taskName}}"
          />

          {tab === 'tasks' && (
            <>
              {data.tasks.length === 0 ? (
                <Card>
                  <EmptyState
                    className="border-0 bg-transparent py-8"
                    icon={<CalendarClock className="h-6 w-6" />}
                    title="还没有定时任务"
                    description="例如每天 9 点生成行业早报并推送到钉钉/飞书/企微群，或通过入站 Webhook 随时触发一段提示词。"
                  >
                    <Button variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} onClick={openCreate}>
                      新建任务
                    </Button>
                  </EmptyState>
                </Card>
              ) : (
                <div className="grid grid-cols-1 items-start gap-4 2xl:grid-cols-2">
                  {data.tasks.map((task) => (
                    <TaskCard
                      key={task.id}
                      task={task}
                      busy={busyId === task.id}
                      onToggle={(next) => void toggleTask(task, next)}
                      onRun={() => void runTaskNow(task)}
                      onEdit={() => openEdit(task)}
                      onDelete={() => setDeleteTarget(task)}
                    />
                  ))}
                </div>
              )}

              <Disclosure title="调度周期、Cron 格式与模板变量说明">
                调度器每 {formatTick(data.tickMs)} 检查一次到期任务（可通过环境变量 <code className="font-mono">TASK_TICK_MS</code> 调整）；服务离线期间错过的触发不会补跑。支持 5 位（分 时 日 月 周）或 6 位（秒 分 时 日 月 周）Cron；提示词支持变量 <code className="font-mono">{'{{date}}'}</code>、<code className="font-mono">{'{{time}}'}</code>、<code className="font-mono">{'{{datetime}}'}</code>、<code className="font-mono">{'{{taskName}}'}</code>。
              </Disclosure>
            </>
          )}

          {tab === 'logs' && (
            <Card padded={false} className="overflow-hidden">
              <div className="p-5 pb-4">
                <SectionTitle
                  icon={<History className="h-4 w-4" />}
                  title={`运行日志（${data.logs.length}）`}
                  subtitle="按时间倒序记录定时、手动与 Webhook 触发的执行结果和出站投递状态。"
                  actions={
                    <Button
                      variant="danger-ghost"
                      size="sm"
                      icon={<Trash2 className="h-3.5 w-3.5" />}
                      onClick={() => void clearLogs()}
                      loading={clearingLogs}
                      disabled={data.logs.length === 0}
                    >
                      清空日志
                    </Button>
                  }
                />
              </div>
              {data.logs.length === 0 ? (
                <div className="border-t border-line px-5 py-8">
                  <EmptyState compact icon={<Clock className="h-5 w-5" />} title="还没有运行记录" description="点击任务卡片上的运行按钮立即测试，或等待下一次 Cron 触发。" />
                </div>
              ) : (
                <ul className="divide-y divide-line border-t border-line">
                  {data.logs.map((log) => (
                    <li key={log.id} className="px-5 py-3 text-xs">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="font-mono text-xs text-ink-3 tabular-nums">{formatTime(log.startedAt)}</span>
                        <Badge tone={log.trigger === 'manual' ? 'neutral' : log.trigger === 'webhook' ? 'brand' : 'info'}>
                          {TRIGGER_LABEL[log.trigger]}
                        </Badge>
                        <span className="text-[13px] font-medium text-ink">{log.taskName}</span>
                        <Badge tone={log.status === 'success' ? 'ok' : 'err'}>{log.status === 'success' ? '成功' : '失败'}</Badge>
                        {log.delivery && (
                          <Badge tone={log.delivery.ok ? 'ok' : 'err'} title={log.delivery.error || (log.delivery.status ? `HTTP ${log.delivery.status}` : '')}>
                            {log.delivery.ok ? 'Webhook 已投递' : 'Webhook 失败'}
                          </Badge>
                        )}
                        <span className="ml-auto font-mono text-xs text-ink-3 tabular-nums">
                          {formatDuration(log.durationMs)}
                          {(log.promptTokens || 0) + (log.completionTokens || 0) > 0
                            ? ` · ${formatTokens((log.promptTokens || 0) + (log.completionTokens || 0))} tokens${(log.promptTokens || 0) > 0 ? ` · 缓存 ${formatCacheHitRate(log.cachedTokens, log.promptTokens)}` : ''}`
                            : ''}
                        </span>
                      </div>
                      {log.error ? (
                        <div className="mt-1.5 break-words text-xs leading-relaxed text-err">{truncate(log.error, 240)}</div>
                      ) : log.output ? (
                        <div className="mt-1.5 break-words text-xs leading-relaxed text-ink-2">{truncate(log.output, 260)}</div>
                      ) : null}
                      {log.delivery && !log.delivery.ok && log.delivery.error && (
                        <div className="mt-1 break-words text-xs text-err">{truncate(log.delivery.error, 200)}</div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          )}
        </div>
      ) : null}

      <TaskModal open={modalOpen} editing={editing} models={models} onClose={closeModal} onSaved={handleSaved} />

      <ConfirmModal
        open={Boolean(deleteTarget)}
        onClose={() => {
          if (!deleting) setDeleteTarget(null)
        }}
        onConfirm={() => void confirmDelete()}
        loading={deleting}
        title={`删除任务「${deleteTarget?.name || ''}」？`}
        message="将停止该任务的定时调度并移除其入站 Webhook 地址；历史运行日志会保留。此操作不可撤销。"
        confirmLabel="删除任务"
      />
    </div>
  )
}

function TaskCard({
  task,
  busy,
  onToggle,
  onRun,
  onEdit,
  onDelete
}: {
  task: ScheduledTask
  busy: boolean
  onToggle: (next: boolean) => void
  onRun: () => void
  onEdit: () => void
  onDelete: () => void
}) {
  const hookUrl = `${window.location.origin}/hooks/${task.hookToken}`
  return (
    <Card padded={false} className="flex flex-col overflow-hidden transition-colors hover:border-line-strong">
      <div className="p-4 sm:p-5">
        <div className="flex items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-brand">
            <CalendarClock className="h-4.5 w-4.5" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h2 className="break-words text-[15px] font-semibold leading-6 tracking-tight text-ink">{task.name}</h2>
              <Badge tone={task.enabled ? 'ok' : 'neutral'}>{task.enabled ? '已启用' : '已停用'}</Badge>
              {task.lastStatus && <Badge tone={task.lastStatus === 'success' ? 'ok' : 'err'}>上次{task.lastStatus === 'success' ? '成功' : '失败'}</Badge>}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-3">
              <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-ink-2">{task.schedule}</code>
              <span className="opacity-50">·</span>
              <span className="truncate font-mono text-[11.5px] text-ink-2">{task.model}</span>
              <span className="opacity-50">·</span>
              <span className="tabular-nums">执行 {formatNumber(task.runCount)} 次</span>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {busy && <Spinner className="mr-1 h-3.5 w-3.5" />}
            <Button variant="ghost" size="icon-sm" icon={<Play className="h-3.5 w-3.5" />} onClick={onRun} disabled={busy} title="立即运行" aria-label={`立即运行 ${task.name}`} />
            <Button variant="ghost" size="icon-sm" icon={<Pencil className="h-3.5 w-3.5" />} onClick={onEdit} disabled={busy} title="编辑任务" aria-label={`编辑任务 ${task.name}`} />
            <Button variant="danger-ghost" size="icon-sm" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={onDelete} disabled={busy} title="删除任务" aria-label={`删除任务 ${task.name}`} />
            <span className="mx-1 h-4 w-px bg-line" />
            <Switch checked={task.enabled} onChange={onToggle} disabled={busy} label={`${task.enabled ? '停用' : '启用'}任务 ${task.name}`} />
          </div>
        </div>

        <div className="mt-3.5 grid grid-cols-2 gap-2.5 rounded-xl bg-surface-2/70 px-3.5 py-2.5 text-xs sm:grid-cols-3">
          <div className="min-w-0">
            <div className="text-[11px] text-ink-3">下次执行</div>
            <div className="mt-0.5 truncate font-medium text-ink tabular-nums" title={task.nextRunAt || ''}>
              {task.enabled && task.nextRunAt ? formatNextRun(task.nextRunAt) : '—'}
            </div>
          </div>
          <div className="min-w-0">
            <div className="text-[11px] text-ink-3">上次执行</div>
            <div className="mt-0.5 truncate text-ink-2 tabular-nums" title={task.lastRunAt || ''}>
              {task.lastRunAt ? formatTime(task.lastRunAt) : '尚未执行'}
            </div>
          </div>
          <div className="min-w-0">
            <div className="text-[11px] text-ink-3">Webhook</div>
            <div className="mt-0.5 truncate text-ink-2">
              {task.webhookEnabled ? '入站开' : '入站关'}
              {task.webhookUrl ? ` · ${WEBHOOK_FORMAT_LABEL[task.webhookFormat || 'json']}` : ''}
            </div>
          </div>
        </div>

        {(task.lastOutput || task.lastError) && (
          <div
            className={cn(
              'mt-3 rounded-xl px-3.5 py-2.5 text-xs leading-relaxed',
              task.lastError ? 'border border-err/25 bg-err-soft text-err' : 'bg-surface-2/60 text-ink-2'
            )}
          >
            {task.lastError ? task.lastError : truncate(task.lastOutput || '', 200)}
          </div>
        )}

        {task.webhookEnabled && (
          <div className="mt-3 flex items-center gap-2 rounded-xl border border-line bg-surface-2/50 px-3 py-2">
            <Webhook className="h-3.5 w-3.5 shrink-0 text-ink-3" />
            <code className="min-w-0 flex-1 truncate font-mono text-xs text-ink-2" title={hookUrl}>
              {hookUrl}
            </code>
            <CopyButton text={hookUrl} size="icon-sm" variant="ghost" title="复制入站 Webhook 地址" />
          </div>
        )}
      </div>
    </Card>
  )
}

function TaskModal({
  open,
  editing,
  models,
  onClose,
  onSaved
}: {
  open: boolean
  editing: ScheduledTask | null
  models: GatewayModel[]
  onClose: () => void
  onSaved: (state: TasksState, message: string) => void
}) {
  const { toast } = useToast()
  const [modalTab, setModalTab] = useState<'basic' | 'webhook'>('basic')
  const [name, setName] = useState('')
  const [schedule, setSchedule] = useState('0 9 * * *')
  const [model, setModel] = useState('')
  const [systemPrompt, setSystemPrompt] = useState('')
  const [userPrompt, setUserPrompt] = useState('')
  const [maxTokens, setMaxTokens] = useState('1024')
  const [webhookUrl, setWebhookUrl] = useState('')
  const [webhookFormat, setWebhookFormat] = useState<TaskWebhookFormat>('json')
  const [webhookEnabled, setWebhookEnabled] = useState(false)
  const [enabled, setEnabled] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    setModalTab('basic')
    setName(editing?.name || '')
    setSchedule(editing?.schedule || '0 9 * * *')
    setModel(editing?.model || models[0]?.qualified || '')
    setSystemPrompt(editing?.systemPrompt || '')
    setUserPrompt(editing?.userPrompt || '')
    setMaxTokens(String(editing?.maxTokens || 1024))
    setWebhookUrl(editing?.webhookUrl || '')
    setWebhookFormat(editing?.webhookFormat || 'json')
    setWebhookEnabled(editing?.webhookEnabled ?? false)
    setEnabled(editing?.enabled ?? true)
    setError('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing])

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (saving) return
    setError('')
    setSaving(true)
    try {
      const payload = {
        name: name.trim(),
        schedule: schedule.trim(),
        model,
        systemPrompt: systemPrompt.trim(),
        userPrompt: userPrompt.trim(),
        maxTokens: Number(maxTokens) || 1024,
        webhookUrl: webhookUrl.trim(),
        webhookFormat,
        webhookEnabled,
        enabled
      }
      const res = editing ? await api.updateTask(editing.id, payload) : await api.createTask(payload)
      onSaved(res, editing ? `任务「${name.trim()}」已更新` : `任务「${name.trim()}」已创建`)
    } catch (err) {
      const message = errorMessage(err)
      setError(message)
      toast(message, 'error')
    } finally {
      setSaving(false)
    }
  }

  const modelMissing = Boolean(model) && !models.some((item) => item.qualified === model)

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!saving) onClose()
      }}
      size="lg"
      title={editing ? '编辑定时任务' : '新建定时任务'}
      description="按调度时间自动调用模型并记录结果，可选配置出站推送或入站触发。"
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
          <CalendarClock className="h-4 w-4" />
        </span>
      }
      footer={
        <>
          <div className="mr-auto flex items-center gap-2">
            <Switch checked={enabled} onChange={setEnabled} label="启用任务" />
            <span className="text-xs font-medium text-ink-2">{enabled ? '启用任务' : '已停用'}</span>
          </div>
          <Button variant="secondary" size="sm" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button
            type="submit"
            form="task-form"
            variant="primary"
            size="sm"
            loading={saving}
            disabled={!name.trim() || !schedule.trim() || !model || !userPrompt.trim()}
          >
            {editing ? '保存修改' : '创建任务'}
          </Button>
        </>
      }
    >
      <form id="task-form" onSubmit={submit} className="space-y-4">
        <Tabs<'basic' | 'webhook'>
          value={modalTab}
          onChange={setModalTab}
          options={[
            { value: 'basic', label: '调度与提示词', icon: <CalendarClock className="h-3.5 w-3.5" /> },
            { value: 'webhook', label: 'Webhook 推送与触发', icon: <Webhook className="h-3.5 w-3.5" />, dot: Boolean(webhookUrl.trim() || webhookEnabled) }
          ]}
        />

        {modalTab === 'basic' && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <Field label="任务名称" htmlFor="task-name" required>
                <Input id="task-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：每日行业早报" maxLength={80} autoFocus />
              </Field>
              <Field label="使用的模型" htmlFor="task-model" required hint={modelMissing ? '当前模型在网关中不可用，请重选' : undefined}>
                <Select id="task-model" value={model} onChange={(event) => setModel(event.target.value)}>
                  {!model && <option value="">请选择模型</option>}
                  {modelMissing && <option value={model}>{model}（当前不可用）</option>}
                  {models.map((item) => (
                    <option key={item.qualified} value={item.qualified}>
                      {item.name}（{item.providerName}）
                    </option>
                  ))}
                </Select>
              </Field>
            </div>

            <Field label="Cron 表达式" htmlFor="task-schedule" required hint="5 位（分 时 日 月 周）或 6 位（含秒），服务器本地时区">
              <Input id="task-schedule" value={schedule} onChange={(event) => setSchedule(event.target.value)} placeholder="0 9 * * *" spellCheck={false} className="font-mono" />
              <div className="mt-2 flex flex-wrap gap-1.5">
                {SCHEDULE_PRESETS.map((preset) => (
                  <button
                    key={preset.value}
                    type="button"
                    onClick={() => setSchedule(preset.value)}
                    className={cn(
                      'rounded-lg border px-2.5 py-1 text-xs transition-colors',
                      schedule.trim() === preset.value
                        ? 'border-brand/40 bg-brand-soft font-medium text-brand'
                        : 'border-line bg-surface-2 text-ink-2 hover:border-line-strong hover:text-ink'
                    )}
                    title={preset.value}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </Field>

            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-[minmax(0,1fr)_160px]">
              <Field label="系统提示词（可选）" htmlFor="task-system">
                <Input id="task-system" value={systemPrompt} onChange={(event) => setSystemPrompt(event.target.value)} placeholder="例如：你是一名资深行业分析师，简洁输出要点" />
              </Field>
              <Field label="最大输出 Token" htmlFor="task-max-tokens">
                <Input id="task-max-tokens" type="number" min={1} max={8192} value={maxTokens} onChange={(event) => setMaxTokens(event.target.value)} className="font-mono" />
              </Field>
            </div>

            <Field label="用户提示词" htmlFor="task-user" required hint="支持 {{date}} / {{time}} / {{datetime}} / {{taskName}}">
              <Textarea
                id="task-user"
                rows={4}
                value={userPrompt}
                onChange={(event) => setUserPrompt(event.target.value)}
                placeholder="例如：请整理 {{date}} 的行业要闻，输出 5 条要点，每条不超过 60 字。"
              />
            </Field>
          </div>
        )}

        {modalTab === 'webhook' && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <Field label="出站推送格式" htmlFor="task-webhook-format">
                <Select id="task-webhook-format" value={webhookFormat} onChange={(event) => setWebhookFormat(event.target.value as TaskWebhookFormat)}>
                  <option value="json">通用 JSON（task.completed）</option>
                  <option value="dingtalk">钉钉群机器人</option>
                  <option value="wecom">企业微信群机器人</option>
                  <option value="feishu">飞书群机器人</option>
                </Select>
              </Field>
              <Field label="出站 Webhook URL（可选）" htmlFor="task-webhook-url" hint="运行结束后 POST 推送结果">
                <Input id="task-webhook-url" value={webhookUrl} onChange={(event) => setWebhookUrl(event.target.value)} placeholder="https://example.com/hooks/task" spellCheck={false} />
              </Field>
            </div>

            <div className="flex items-start justify-between gap-3 rounded-xl border border-line bg-surface-2/50 px-4 py-3.5">
              <div className="min-w-0">
                <div className="text-[13.5px] font-medium text-ink">启用入站 Webhook 触发</div>
                <p className="mt-0.5 text-xs leading-relaxed text-ink-3">
                  外部系统可 POST <code className="font-mono">/hooks/&lt;token&gt;</code> 触发任务，支持请求体传入 <code className="font-mono">prompt</code> 覆盖提示词。
                </p>
              </div>
              <Switch checked={webhookEnabled} onChange={setWebhookEnabled} label="启用入站 Webhook 触发" />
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