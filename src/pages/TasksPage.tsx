import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  CalendarClock,
  CircleAlert,
  Clock,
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
  EmptyState,
  Field,
  Input,
  Modal,
  Notice,
  PageHeader,
  SectionTitle,
  Select,
  Spinner,
  Switch,
  Textarea,
  useToast
} from '../components/ui'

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
 * Scheduled tasks page: cron tasks that call a gateway model, optional outbound webhook delivery,
 * per-task inbound webhook triggers, manual runs and recent run logs.
 */
export function TasksPage() {
  const { toast } = useToast()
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

  const enabledCount = useMemo(() => (data?.tasks || []).filter((task) => task.enabled).length, [data])
  const successCount = useMemo(() => (data?.tasks || []).filter((task) => task.lastStatus === 'success').length, [data])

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
        title="定时任务"
        description="常驻 cron 调度：到点自动调用模型网关生成内容，写入运行日志并可通过出站 Webhook 推送结果；每个任务还有独立的入站 Webhook 地址（POST /hooks/<token>）可随时触发。服务离线期间错过的触发不会补跑。"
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
        <Card className="flex flex-col items-center justify-center gap-3 py-20">
          <Spinner className="h-6 w-6 text-brand" />
          <div className="text-sm text-ink-2">正在载入定时任务…</div>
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
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
            <SummaryTile icon={<CalendarClock className="h-4 w-4" />} label="任务总数" value={formatNumber(data.tasks.length)} hint="最多 50 个" />
            <SummaryTile icon={<Clock className="h-4 w-4" />} label="已启用" value={formatNumber(enabledCount)} hint={`未启用 ${data.tasks.length - enabledCount} 个`} tone={enabledCount > 0 ? 'ok' : 'neutral'} />
            <SummaryTile icon={<Play className="h-4 w-4" />} label="上次执行成功" value={formatNumber(successCount)} hint={`上次失败 ${data.tasks.filter((t) => t.lastStatus === 'error').length} 个`} />
            <SummaryTile icon={<Webhook className="h-4 w-4" />} label="运行日志" value={formatNumber(data.logs.length)} hint="最多保留最近 100 条" />
          </div>

          <Notice tone="neutral" icon={<Clock className="h-4 w-4" />}>
            调度器每 {formatTick(data.tickMs)} 检查一次到期任务（可用 TASK_TICK_MS 调整）；cron 支持 5 位（分 时 日 月 周）或 6 位（秒 分 时 日 月 周，秒级仅建议调试时使用）。提示词模板变量：{'{{date}}'}、{'{{time}}'}、{'{{datetime}}'}、{'{{taskName}}'}。
          </Notice>

          {data.tasks.length === 0 ? (
            <Card padded={false} className="overflow-hidden">
              <div className="grid-dots border-b border-line bg-surface-2/50 px-6 py-10 sm:px-10 sm:py-12">
                <EmptyState
                  className="border-0 bg-transparent py-0"
                  icon={<CalendarClock className="h-6 w-6" />}
                  title="还没有定时任务"
                  description="创建一个任务，例如每天 9 点生成行业早报并用 Webhook 推送到群机器人；或让外部系统通过入站 Webhook 随时触发一段固定的模型提示词。"
                >
                  <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={openCreate}>
                    新建任务
                  </Button>
                </EmptyState>
              </div>
            </Card>
          ) : (
            <div className="grid items-start gap-4 2xl:grid-cols-2">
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

          {/* Run logs */}
          <Card padded={false} className="overflow-hidden">
            <div className="p-5 pb-4">
              <SectionTitle
                icon={<Clock className="h-4 w-4" />}
                title={`运行日志（${data.logs.length}）`}
                subtitle="包含定时、手动与 Webhook 触发，按时间倒序显示；记录状态、耗时、token、输出预览与出站 Webhook 投递结果。"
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
              <div className="border-t border-line px-5 py-6 sm:px-6">
                <EmptyState compact icon={<Clock className="h-5 w-5" />} title="还没有运行记录" description="点击任务卡片上的播放按钮立即运行，或等待下一次 cron 触发。" />
              </div>
            ) : (
              <ul className="divide-y divide-line border-t border-line">
                {data.logs.map((log) => (
                  <li key={log.id} className="px-4 py-2.5 text-xs sm:px-5">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="font-mono text-[11px] text-ink-3">{formatTime(log.startedAt)}</span>
                      <Badge tone={log.trigger === 'manual' ? 'neutral' : log.trigger === 'webhook' ? 'brand' : 'info'}>{TRIGGER_LABEL[log.trigger]}</Badge>
                      <span className="font-medium text-ink">{log.taskName}</span>
                      <Badge tone={log.status === 'success' ? 'ok' : 'err'}>{log.status === 'success' ? '成功' : '失败'}</Badge>
                      {log.delivery && (
                        <Badge tone={log.delivery.ok ? 'ok' : 'err'} title={log.delivery.error || (log.delivery.status ? `HTTP ${log.delivery.status}` : '')}>
                          {log.delivery.ok ? 'Webhook 已投递' : 'Webhook 投递失败'}
                        </Badge>
                      )}
                      <span className="ml-auto text-[11px] text-ink-3">
                        {formatDuration(log.durationMs)}
                        {(log.promptTokens || 0) + (log.completionTokens || 0) > 0
                          ? ` · ${formatTokens((log.promptTokens || 0) + (log.completionTokens || 0))} tokens${(log.promptTokens || 0) > 0 ? ` · 缓存命中 ${formatCacheHitRate(log.cachedTokens, log.promptTokens)}` : ''}`
                          : ''}
                      </span>
                    </div>
                    {log.error ? (
                      <div className="mt-1 break-words text-[11.5px] leading-relaxed text-err">{truncate(log.error, 240)}</div>
                    ) : log.output ? (
                      <div className="mt-1 break-words text-[11.5px] leading-relaxed text-ink-2">{truncate(log.output, 260)}</div>
                    ) : null}
                    {log.delivery && !log.delivery.ok && log.delivery.error && (
                      <div className="mt-1 break-words text-[11.5px] text-err">{truncate(log.delivery.error, 200)}</div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Card>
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
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-brand">
            <CalendarClock className="h-5 w-5" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h2 className="break-words text-[15px] font-semibold leading-6 tracking-tight text-ink">{task.name}</h2>
              <Badge tone={task.enabled ? 'ok' : 'neutral'}>{task.enabled ? '已启用' : '已停用'}</Badge>
              {task.lastStatus && (
                <Badge tone={task.lastStatus === 'success' ? 'ok' : 'err'}>上次{task.lastStatus === 'success' ? '成功' : '失败'}</Badge>
              )}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-ink-3">
              <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-ink-2">{task.schedule}</code>
              <span className="opacity-50">·</span>
              <span>模型 <code className="font-mono">{task.model}</code></span>
              <span className="opacity-50">·</span>
              <span>已执行 {formatNumber(task.runCount)} 次</span>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {busy && <Spinner className="mr-1 h-3.5 w-3.5" />}
            <Button
              variant="ghost"
              size="icon-sm"
              icon={<Play className="h-3.5 w-3.5" />}
              onClick={onRun}
              disabled={busy}
              title="立即运行"
              aria-label={`立即运行 ${task.name}`}
            />
            <Button
              variant="ghost"
              size="icon-sm"
              icon={<Pencil className="h-3.5 w-3.5" />}
              onClick={onEdit}
              disabled={busy}
              title="编辑任务"
              aria-label={`编辑任务 ${task.name}`}
            />
            <Button
              variant="danger-ghost"
              size="icon-sm"
              icon={<Trash2 className="h-3.5 w-3.5" />}
              onClick={onDelete}
              disabled={busy}
              title="删除任务"
              aria-label={`删除任务 ${task.name}`}
            />
            <span className="mx-1 h-5 w-px bg-line" />
            <Switch checked={task.enabled} onChange={onToggle} disabled={busy} label={`${task.enabled ? '停用' : '启用'}任务 ${task.name}`} />
          </div>
        </div>

        <div className="mt-3.5 grid grid-cols-2 gap-2 rounded-xl border border-line bg-surface-2/60 px-3 py-2.5 text-[11.5px] sm:grid-cols-3">
          <div className="min-w-0">
            <div className="text-[10px] font-semibold uppercase tracking-[0.1em] text-ink-3">下次执行</div>
            <div className="mt-0.5 truncate text-ink-2" title={task.nextRunAt || ''}>
              {task.enabled && task.nextRunAt ? `${formatTime(task.nextRunAt)} · ${formatNextRun(task.nextRunAt)}` : '—'}
            </div>
          </div>
          <div className="min-w-0">
            <div className="text-[10px] font-semibold uppercase tracking-[0.1em] text-ink-3">上次执行</div>
            <div className="mt-0.5 truncate text-ink-2" title={task.lastRunAt || ''}>
              {task.lastRunAt ? `${formatTime(task.lastRunAt)}${task.lastDurationMs !== undefined ? ` · ${formatDuration(task.lastDurationMs)}` : ''}` : '尚未执行'}
            </div>
          </div>
          <div className="min-w-0">
            <div className="text-[10px] font-semibold uppercase tracking-[0.1em] text-ink-3">Webhook</div>
            <div className="mt-0.5 truncate text-ink-2">
              {task.webhookEnabled ? '入站已启用' : '入站未启用'}
              {task.webhookUrl ? ' · 已配置出站' : ''}
            </div>
          </div>
        </div>

        {(task.lastOutput || task.lastError) && (
          <div
            className={cn(
              'mt-3 rounded-xl border px-3 py-2.5 text-xs leading-relaxed',
              task.lastError ? 'border-err/25 bg-err-soft text-err' : 'border-line bg-surface-2/60 text-ink-2'
            )}
          >
            {task.lastError ? task.lastError : truncate(task.lastOutput || '', 220)}
          </div>
        )}

        {(task.webhookEnabled || task.webhookUrl) && (
          <div className="mt-3 space-y-2">
            {task.webhookEnabled && (
              <div className="flex items-center gap-2 rounded-xl border border-line bg-surface-2/60 px-3 py-2">
                <Webhook className="h-3.5 w-3.5 shrink-0 text-ink-3" />
                <div className="min-w-0 flex-1">
                  <div className="text-[10px] font-semibold uppercase tracking-[0.1em] text-ink-3">
                    入站 Webhook（POST，可带 {'{"prompt":"..."}'} 覆盖提示词）
                  </div>
                  <code className="mt-0.5 block truncate font-mono text-[11px] text-ink-2" title={hookUrl}>
                    {hookUrl}
                  </code>
                </div>
                <CopyButton text={hookUrl} size="icon-sm" variant="ghost" title="复制入站 Webhook 地址" />
              </div>
            )}
            {task.webhookUrl && (
              <div className="truncate text-[11px] text-ink-3" title={task.webhookUrl}>
                出站 Webhook（{WEBHOOK_FORMAT_LABEL[task.webhookFormat || 'json']}）：<code className="font-mono">{task.webhookUrl}</code>
              </div>
            )}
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
    // Only reset the form when the modal opens or switches to another task, not when models refresh.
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
      description="到点后使用所选模型执行一次非流式对话，输出写入任务与运行日志；可选通过出站 Webhook 推送结果，并通过入站 Webhook 随时触发。"
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
          <CalendarClock className="h-4 w-4" />
        </span>
      }
    >
      <form onSubmit={submit} className="space-y-3.5">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="任务名称" htmlFor="task-name" required>
            <Input id="task-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：每日行业早报" maxLength={80} />
          </Field>
          <Field label="使用的模型" htmlFor="task-model" required hint={modelMissing ? '当前模型在网关中不可用，请重新选择。' : '来自「模型服务」中已启用的模型'}>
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

        <Field
          label="cron 表达式"
          htmlFor="task-schedule"
          required
          hint="5 位：分 时 日 月 周；6 位：秒 分 时 日 月 周。例如 0 9 * * 1-5 表示工作日每天 9:00。使用服务器本地时区。"
        >
          <Input
            id="task-schedule"
            value={schedule}
            onChange={(event) => setSchedule(event.target.value)}
            placeholder="0 9 * * *"
            spellCheck={false}
            className="font-mono"
          />
          <div className="mt-2 flex flex-wrap gap-1.5">
            {SCHEDULE_PRESETS.map((preset) => (
              <button
                key={preset.value}
                type="button"
                onClick={() => setSchedule(preset.value)}
                className={cn(
                  'rounded-lg border px-2 py-1 text-[11.5px] transition-colors',
                  schedule.trim() === preset.value
                    ? 'border-brand/35 bg-brand-soft text-brand'
                    : 'border-line bg-surface-2 text-ink-2 hover:border-line-strong hover:text-ink'
                )}
                title={preset.value}
              >
                {preset.label}
              </button>
            ))}
          </div>
        </Field>

        <Field label="系统提示词（可选）" htmlFor="task-system">
          <Textarea
            id="task-system"
            rows={2}
            value={systemPrompt}
            onChange={(event) => setSystemPrompt(event.target.value)}
            placeholder="例如：你是一名资深行业分析师，请用简洁的中文输出要点。"
          />
        </Field>

        <Field
          label="用户提示词"
          htmlFor="task-user"
          required
          hint="支持模板变量：{{date}}（YYYY-MM-DD）、{{time}}（HH:mm:ss）、{{datetime}}、{{taskName}}；入站 Webhook 传入 prompt 时本次运行会用它覆盖此提示词。"
        >
          <Textarea
            id="task-user"
            rows={4}
            value={userPrompt}
            onChange={(event) => setUserPrompt(event.target.value)}
            placeholder="例如：请整理 {{date}} 的行业要闻，输出 5 条要点，每条不超过 60 字。"
          />
        </Field>

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="最大输出 Token" htmlFor="task-max-tokens" hint="1-8192，默认 1024">
            <Input
              id="task-max-tokens"
              type="number"
              min={1}
              max={8192}
              value={maxTokens}
              onChange={(event) => setMaxTokens(event.target.value)}
              className="font-mono"
            />
          </Field>
          <Field label="出站 Webhook 格式" htmlFor="task-webhook-format" hint="IM 群机器人会自动包装成机器人要求的文本消息结构">
            <Select
              id="task-webhook-format"
              value={webhookFormat}
              onChange={(event) => setWebhookFormat(event.target.value as TaskWebhookFormat)}
            >
              <option value="json">通用 JSON（task.completed 事件）</option>
              <option value="dingtalk">钉钉群机器人（msgtype=text）</option>
              <option value="wecom">企业微信群机器人（msgtype=text）</option>
              <option value="feishu">飞书群机器人（msg_type=text）</option>
            </Select>
          </Field>
        </div>

        <Field
          label="出站 Webhook URL（可选）"
          htmlFor="task-webhook-url"
          hint="每次运行结束（含模型失败）都会向该地址 POST；投递失败会记录在运行日志中，不影响任务成功状态。填写 IM 群机器人的 Webhook 地址时请选择对应格式。"
        >
          <Input
            id="task-webhook-url"
            value={webhookUrl}
            onChange={(event) => setWebhookUrl(event.target.value)}
            placeholder="https://example.com/hooks/task"
            spellCheck={false}
          />
        </Field>

        <div className="space-y-2.5 rounded-xl border border-line bg-surface-2/50 px-3.5 py-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-ink">启用入站 Webhook 触发</div>
              <p className="mt-0.5 text-[11.5px] leading-relaxed text-ink-3">
                启用后，外部系统可 POST 到 <code className="rounded bg-surface-3 px-1 font-mono text-[11px]">/hooks/&lt;token&gt;</code> 触发任务，令牌在{editing ? '保存后保持不变' : '创建时自动生成'}。
              </p>
            </div>
            <Switch checked={webhookEnabled} onChange={setWebhookEnabled} label="启用入站 Webhook 触发" />
          </div>
          <div className="flex items-start justify-between gap-3 border-t border-line pt-2.5">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-ink">{editing ? '启用任务' : '创建后立即启用'}</div>
              <p className="mt-0.5 text-[11.5px] leading-relaxed text-ink-3">停用任务不会执行定时与 Webhook 触发，但仍可点击「立即运行」做手动测试。</p>
            </div>
            <Switch checked={enabled} onChange={setEnabled} label="启用任务" />
          </div>
        </div>

        {error && (
          <Notice tone="err" icon={<CircleAlert className="h-4 w-4" />}>
            {error}
          </Notice>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button variant="secondary" size="sm" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            loading={saving}
            disabled={!name.trim() || !schedule.trim() || !model || !userPrompt.trim()}
          >
            {editing ? '保存修改' : '创建任务'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

function SummaryTile({
  icon,
  label,
  value,
  hint,
  tone = 'neutral'
}: {
  icon: React.ReactNode
  label: string
  value: string
  hint: string
  tone?: 'ok' | 'neutral'
}) {
  return (
    <div className="rounded-2xl border border-line bg-surface px-4 py-3.5 shadow-card">
      <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-ink-3">
        <span className={tone === 'ok' ? 'text-ok' : 'text-ink-3'}>{icon}</span>
        {label}
      </div>
      <div className="mt-1.5 flex items-baseline gap-2">
        <span className="text-xl font-semibold tracking-tight text-ink">{value}</span>
        <span className="truncate text-[11px] text-ink-3">{hint}</span>
      </div>
    </div>
  )
}