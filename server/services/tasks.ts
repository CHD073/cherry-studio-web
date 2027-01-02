/**
 * Always-on scheduled tasks (cron) with optional outbound webhook delivery and inbound webhook
 * triggers. Tasks call a gateway model (non-streaming) and store the latest result + run logs.
 */
import { randomBytes } from 'node:crypto'
import type { ScheduledTask, TaskDeliveryResult, TaskRun, TasksState, TaskTrigger, TaskWebhookFormat } from '../../shared/types'
import { newId } from '../security'
import { getState, persist } from '../store'
import { GatewayError } from '../errors'
import { resolveChatTarget } from './modelGroups'
import { runRoutedChat } from './routing'
import { chargeProviderQuota } from './providerQuota'

const MAX_TASKS = 50
const MAX_TASK_LOGS = 100
const MAX_PROMPT_CHARS = 8000
const MAX_OUTPUT_STORE = 4000
const MAX_RUN_OUTPUT = 8000
const TICK_MS = Math.max(50, Number(process.env.TASK_TICK_MS) || 10000)
const EXECUTION_TIMEOUT_MS = 120000
const WEBHOOK_TIMEOUT_MS = 10000

// ---------------------------------------------------------------------------
// Cron parsing & next-run computation
// ---------------------------------------------------------------------------

export interface CronSpec {
  seconds: Set<number>
  minutes: Set<number>
  hours: Set<number>
  days: Set<number>
  months: Set<number>
  weekdays: Set<number>
  domRestricted: boolean
  dowRestricted: boolean
}

function invalidCron(message: string): never {
  throw new GatewayError(`cron 表达式无效：${message}`, 400, 'invalid_cron')
}

function parseCronField(field: string, min: number, max: number, label: string): Set<number> {
  const values = new Set<number>()
  for (const part of field.split(',')) {
    if (!part) invalidCron(`${label}字段包含空项`)
    const pieces = part.split('/')
    if (pieces.length > 2) invalidCron(`${label}字段「${part}」格式错误`)
    const [rangePart, stepPart] = pieces
    let step = 1
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) invalidCron(`${label}字段「${part}」步长必须是正整数`)
      step = Number(stepPart)
      if (step < 1 || step > max - min + 1) invalidCron(`${label}字段「${part}」步长超出范围`)
    }
    let start = min
    let end = max
    if (rangePart === '*') {
      // full range
    } else if (/^\d+$/.test(rangePart)) {
      const value = Number(rangePart)
      if (value < min || value > max) invalidCron(`${label}字段取值 ${value} 超出范围 ${min}-${max}`)
      if (stepPart !== undefined) {
        start = value
      } else {
        start = value
        end = value
      }
    } else if (/^\d+-\d+$/.test(rangePart)) {
      const [a, b] = rangePart.split('-').map(Number)
      if (a < min || b > max || a > b) invalidCron(`${label}字段范围 ${rangePart} 超出 ${min}-${max}`)
      start = a
      end = b
    } else {
      invalidCron(`${label}字段「${part}」格式错误`)
    }
    for (let value = start; value <= end; value += step) values.add(value)
  }
  if (values.size === 0) invalidCron(`${label}字段没有匹配值`)
  return values
}

/** Parse a 5-field (minute hour day month weekday) or 6-field (second minute ... weekday) cron expression. */
export function parseCron(expression: string): CronSpec {
  const raw = String(expression || '').trim().split(/\s+/).filter(Boolean)
  if (raw.length !== 5 && raw.length !== 6) {
    invalidCron('需要 5 位（分 时 日 月 周）或 6 位（秒 分 时 日 月 周）')
  }
  const fields = raw.length === 5 ? ['0', ...raw] : raw
  const [secondField, minuteField, hourField, dayField, monthField, weekdayField] = fields
  const seconds = parseCronField(secondField, 0, 59, '秒')
  const minutes = parseCronField(minuteField, 0, 59, '分')
  const hours = parseCronField(hourField, 0, 23, '时')
  const days = parseCronField(dayField, 1, 31, '日')
  const months = parseCronField(monthField, 1, 12, '月')
  const rawWeekdays = parseCronField(weekdayField, 0, 7, '周')
  const weekdays = new Set<number>()
  for (const value of rawWeekdays) weekdays.add(value === 7 ? 0 : value)
  return {
    seconds,
    minutes,
    hours,
    days,
    months,
    weekdays,
    domRestricted: !dayField.startsWith('*'),
    dowRestricted: !weekdayField.startsWith('*')
  }
}

function cronDayMatches(spec: CronSpec, date: Date): boolean {
  const dayMatch = spec.days.has(date.getDate())
  const weekdayMatch = spec.weekdays.has(date.getDay())
  if (spec.domRestricted && spec.dowRestricted) return dayMatch || weekdayMatch
  if (spec.domRestricted) return dayMatch
  if (spec.dowRestricted) return weekdayMatch
  return true
}

/** Next matching local time strictly after `from`. */
export function nextCronDate(spec: CronSpec, from: Date): Date {
  const date = new Date(from.getTime())
  date.setMilliseconds(0)
  date.setSeconds(date.getSeconds() + 1)
  for (let guard = 0; guard < 500_000; guard++) {
    if (!spec.months.has(date.getMonth() + 1)) {
      date.setMonth(date.getMonth() + 1, 1)
      date.setHours(0, 0, 0, 0)
      continue
    }
    if (!cronDayMatches(spec, date)) {
      date.setDate(date.getDate() + 1)
      date.setHours(0, 0, 0, 0)
      continue
    }
    if (!spec.hours.has(date.getHours())) {
      date.setHours(date.getHours() + 1, 0, 0, 0)
      continue
    }
    if (!spec.minutes.has(date.getMinutes())) {
      date.setMinutes(date.getMinutes() + 1, 0, 0)
      continue
    }
    if (!spec.seconds.has(date.getSeconds())) {
      date.setSeconds(date.getSeconds() + 1, 0)
      continue
    }
    return date
  }
  invalidCron('无法匹配到未来时间（例如指定了 2 月 31 日）')
}

function computeNextRunAt(schedule: string, from: Date, allowNull = false): string | null {
  try {
    return nextCronDate(parseCron(schedule), from).toISOString()
  } catch (error) {
    if (allowNull) return null
    throw error
  }
}

// ---------------------------------------------------------------------------
// Templates & validation
// ---------------------------------------------------------------------------

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function renderTemplate(text: string, taskName: string, now = new Date()): string {
  const date = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
  const time = `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`
  return text
    .replace(/\{\{\s*date\s*\}\}/g, date)
    .replace(/\{\{\s*time\s*\}\}/g, time)
    .replace(/\{\{\s*datetime\s*\}\}/g, `${date} ${time}`)
    .replace(/\{\{\s*taskName\s*\}\}/g, taskName)
}

function cleanPrompt(value: unknown, field: string, required: boolean): string | undefined {
  if (value === undefined || value === null) {
    if (required) throw new GatewayError(`${field} 不能为空`, 400, 'invalid_input')
    return undefined
  }
  const text = String(value).trim()
  if (!text) {
    if (required) throw new GatewayError(`${field} 不能为空`, 400, 'invalid_input')
    return undefined
  }
  if (text.length > MAX_PROMPT_CHARS) throw new GatewayError(`${field} 过长（上限 ${MAX_PROMPT_CHARS} 字符）`, 400, 'invalid_input')
  return text
}

function cleanModel(value: unknown): string {
  const model = String(value ?? '').trim()
  if (!model) throw new GatewayError('请选择任务使用的模型', 400, 'invalid_input')
  try {
    resolveChatTarget(model)
  } catch (error) {
    throw new GatewayError(error instanceof Error ? error.message : '模型不可用', 400, 'model_not_found')
  }
  return model
}

function cleanWebhookUrl(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const url = String(value).trim()
  if (!url) return undefined
  if (url.length > 1000) throw new GatewayError('webhookUrl 过长（上限 1000 字符）', 400, 'invalid_input')
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('protocol')
  } catch {
    throw new GatewayError('webhookUrl 格式无效，需以 http:// 或 https:// 开头', 400, 'invalid_input')
  }
  return url
}

function cleanWebhookFormat(value: unknown, fallback: TaskWebhookFormat = 'json'): TaskWebhookFormat {
  if (value === undefined || value === null || value === '') return fallback
  const format = String(value).trim().toLowerCase()
  if (format === 'json' || format === 'dingtalk' || format === 'wecom' || format === 'feishu') return format
  throw new GatewayError('webhookFormat 仅支持 json、dingtalk、wecom、feishu', 400, 'invalid_input')
}

function cleanMaxTokens(value: unknown, fallback = 1024): number {
  if (value === undefined || value === null || value === '') return fallback
  const num = Number(value)
  if (!Number.isFinite(num) || num < 1 || num > 8192) throw new GatewayError('maxTokens 需为 1-8192 之间的数字', 400, 'invalid_input')
  return Math.floor(num)
}

function newHookToken(): string {
  return `whk_${randomBytes(18).toString('base64url')}`
}

// ---------------------------------------------------------------------------
// Admin state & CRUD
// ---------------------------------------------------------------------------

export function buildTasksState(): TasksState {
  return {
    tasks: getState().tasks.tasks,
    logs: getState().tasks.logs,
    tickMs: TICK_MS,
    now: new Date().toISOString()
  }
}

export function createTask(input: Record<string, unknown>): TasksState {
  const tasks = getState().tasks.tasks
  if (tasks.length >= MAX_TASKS) throw new GatewayError(`任务数量已达上限（${MAX_TASKS} 个）`, 400, 'task_limit_reached')
  const name = String(input.name ?? '').trim().slice(0, 80)
  if (!name) throw new GatewayError('请填写任务名称', 400, 'invalid_input')
  if (tasks.some((task) => task.name === name)) throw new GatewayError(`任务「${name}」已存在`, 409, 'already_exists')
  const schedule = String(input.schedule ?? '').trim()
  if (!schedule) throw new GatewayError('请填写 cron 表达式', 400, 'invalid_input')
  parseCron(schedule)
  const model = cleanModel(input.model)
  const userPrompt = cleanPrompt(input.userPrompt, 'userPrompt', true)!
  const systemPrompt = cleanPrompt(input.systemPrompt, 'systemPrompt', false)
  const maxTokens = cleanMaxTokens(input.maxTokens)
  const webhookUrl = cleanWebhookUrl(input.webhookUrl)
  const webhookFormat = cleanWebhookFormat(input.webhookFormat, 'json')
  const enabled = input.enabled !== false
  const webhookEnabled = input.webhookEnabled === true
  const now = new Date()
  const task: ScheduledTask = {
    id: newId('task'),
    name,
    schedule,
    enabled,
    model,
    ...(systemPrompt ? { systemPrompt } : {}),
    userPrompt,
    maxTokens,
    ...(webhookUrl ? { webhookUrl, webhookFormat } : {}),
    webhookEnabled,
    hookToken: newHookToken(),
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    lastRunAt: null,
    lastStatus: null,
    runCount: 0,
    nextRunAt: enabled ? computeNextRunAt(schedule, now) : null
  }
  tasks.push(task)
  persist()
  return buildTasksState()
}

function requireTask(id: string): ScheduledTask {
  const task = getState().tasks.tasks.find((item) => item.id === id)
  if (!task) throw new GatewayError('任务不存在', 404, 'not_found')
  return task
}

export function updateTask(id: string, input: Record<string, unknown>): TasksState {
  const task = requireTask(id)
  if (input.name !== undefined) {
    const name = String(input.name ?? '').trim().slice(0, 80)
    if (!name) throw new GatewayError('任务名称不能为空', 400, 'invalid_input')
    if (getState().tasks.tasks.some((item) => item.id !== id && item.name === name)) {
      throw new GatewayError(`任务「${name}」已存在`, 409, 'already_exists')
    }
    task.name = name
  }
  let scheduleChanged = false
  if (input.schedule !== undefined) {
    const schedule = String(input.schedule ?? '').trim()
    if (!schedule) throw new GatewayError('cron 表达式不能为空', 400, 'invalid_input')
    parseCron(schedule)
    if (schedule !== task.schedule) {
      task.schedule = schedule
      scheduleChanged = true
    }
  }
  if (input.model !== undefined) task.model = cleanModel(input.model)
  if (input.userPrompt !== undefined) task.userPrompt = cleanPrompt(input.userPrompt, 'userPrompt', true)!
  if (input.systemPrompt !== undefined) {
    const systemPrompt = cleanPrompt(input.systemPrompt, 'systemPrompt', false)
    if (systemPrompt) task.systemPrompt = systemPrompt
    else delete task.systemPrompt
  }
  if (input.maxTokens !== undefined) task.maxTokens = cleanMaxTokens(input.maxTokens, task.maxTokens)
  if (input.webhookUrl !== undefined) {
    const webhookUrl = cleanWebhookUrl(input.webhookUrl)
    if (webhookUrl) task.webhookUrl = webhookUrl
    else delete task.webhookUrl
  }
  if (input.webhookFormat !== undefined) task.webhookFormat = cleanWebhookFormat(input.webhookFormat, task.webhookFormat || 'json')
  if (input.webhookEnabled !== undefined) task.webhookEnabled = Boolean(input.webhookEnabled)
  let enabledChanged = false
  if (input.enabled !== undefined) {
    const enabled = Boolean(input.enabled)
    if (enabled !== task.enabled) {
      task.enabled = enabled
      enabledChanged = true
    }
  }
  if (task.enabled) {
    if (scheduleChanged || enabledChanged || !task.nextRunAt) {
      task.nextRunAt = computeNextRunAt(task.schedule, new Date())
    }
  } else {
    task.nextRunAt = null
  }
  task.updatedAt = new Date().toISOString()
  persist()
  return buildTasksState()
}

export function deleteTask(id: string): TasksState {
  requireTask(id)
  getState().tasks.tasks = getState().tasks.tasks.filter((task) => task.id !== id)
  persist()
  return buildTasksState()
}

export function clearTaskLogs(): TasksState {
  getState().tasks.logs = []
  persist()
  return buildTasksState()
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

const runningTaskIds = new Set<string>()

async function deliverWebhook(url: string, payload: Record<string, unknown>): Promise<TaskDeliveryResult> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'CherryStudioWeb-Tasks/0.1' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS)
    })
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 200)
      return { ok: false, status: res.status, error: `Webhook 返回 HTTP ${res.status}${text ? `：${text}` : ''}` }
    }
    await res.body?.cancel().catch(() => undefined)
    return { ok: true, status: res.status }
  } catch (error: any) {
    return {
      ok: false,
      error: `Webhook 投递失败：${error?.name === 'TimeoutError' ? '请求超时' : error?.message || String(error)}`
    }
  }
}

async function executeTask(
  taskId: string,
  trigger: TaskTrigger,
  options: { promptOverride?: string } = {}
): Promise<{ run: TaskRun; state: TasksState }> {
  const task = getState().tasks.tasks.find((item) => item.id === taskId)
  if (!task) throw new GatewayError('任务不存在', 404, 'not_found')
  if (runningTaskIds.has(taskId)) throw new GatewayError('任务正在运行中，请稍后再试', 409, 'task_running')
  runningTaskIds.add(taskId)
  const startedAtMs = Date.now()
  const startedAt = new Date(startedAtMs).toISOString()
  const runId = newId('run')
  let status: 'success' | 'error' = 'error'
  let output: string | undefined
  let error: string | undefined
  let promptTokens = 0
  let completionTokens = 0
  let cachedTokens = 0
  let delivery: TaskDeliveryResult | undefined
  try {
    try {
      const now = new Date()
      const system = renderTemplate(task.systemPrompt || '', task.name, now).trim()
      const rawUser = options.promptOverride && options.promptOverride.trim() ? options.promptOverride.trim() : task.userPrompt
      const user = renderTemplate(rawUser, task.name, now).trim()
      if (!user) throw new GatewayError('任务提示词为空', 400, 'invalid_input')
      const messages: Array<Record<string, string>> = []
      if (system) messages.push({ role: 'system', content: system })
      messages.push({ role: 'user', content: user })
      const routed = await runRoutedChat(
        task.model,
        { model: task.model, messages, max_tokens: task.maxTokens, stream: false },
        AbortSignal.timeout(EXECUTION_TIMEOUT_MS)
      )
      if (routed.resolutionError || !routed.result) {
        error = routed.resolutionError?.message || '模型调用失败'
      } else if (!routed.result.ok) {
        error = routed.errors.length > 1 ? routed.errors.slice(-4).join('；') : routed.result.error || '模型调用失败'
      } else if (routed.result.json) {
        const text = routed.result.json?.choices?.[0]?.message?.content
        output = typeof text === 'string' ? text : routed.result.tracker?.preview || ''
        const usage = routed.result.tracker?.usage
        promptTokens = usage?.promptTokens || 0
        completionTokens = usage?.completionTokens || 0
        cachedTokens = usage?.cachedTokens || 0
        if (routed.provider && routed.model) {
          chargeProviderQuota(routed.provider.id, routed.model.id, usage?.totalTokens || promptTokens + completionTokens)
        }
        status = 'success'
      } else {
        error = '上游未返回内容'
      }
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught)
    }
    const durationMs = Date.now() - startedAtMs
    if (task.webhookUrl) {
      const summaryText = (status === 'success' ? output || '（无输出）' : `执行失败：${error || '未知错误'}`).slice(0, 1800)
      const message = `[${task.name}] ${summaryText}`
      const genericPayload = {
        event: 'task.completed',
        taskId: task.id,
        taskName: task.name,
        runId,
        trigger,
        startedAt,
        status,
        model: task.model,
        output: output ?? null,
        error: error ?? null,
        usage: { promptTokens, completionTokens, cachedTokens }
      }
      const format = task.webhookFormat || 'json'
      const payload =
        format === 'dingtalk' || format === 'wecom'
          ? { msgtype: 'text', text: { content: message } }
          : format === 'feishu'
            ? { msg_type: 'text', content: { text: message } }
            : genericPayload
      delivery = await deliverWebhook(task.webhookUrl, payload)
    }
    const run: TaskRun = {
      id: runId,
      taskId: task.id,
      taskName: task.name,
      trigger,
      startedAt,
      durationMs,
      status,
      model: task.model,
      ...(output !== undefined ? { output: output.slice(0, MAX_RUN_OUTPUT) } : {}),
      ...(error ? { error: error.slice(0, 1000) } : {}),
      promptTokens,
      completionTokens,
      cachedTokens,
      ...(delivery ? { delivery } : {})
    }
    // The task may have been deleted while its model call was in flight.
    const live = getState().tasks.tasks.find((item) => item.id === task.id)
    if (live) {
      live.lastRunAt = startedAt
      live.lastStatus = status
      live.lastDurationMs = durationMs
      live.runCount = (live.runCount || 0) + 1
      if (error) live.lastError = error.slice(0, 500)
      else delete live.lastError
      if (output !== undefined) live.lastOutput = output.slice(0, MAX_OUTPUT_STORE)
      else delete live.lastOutput
    }
    const logs = getState().tasks.logs
    logs.unshift(run)
    if (logs.length > MAX_TASK_LOGS) logs.length = MAX_TASK_LOGS
    persist()
    return { run, state: buildTasksState() }
  } finally {
    runningTaskIds.delete(taskId)
  }
}

export async function runTaskManually(id: string): Promise<{ run: TaskRun; state: TasksState }> {
  requireTask(id)
  return executeTask(id, 'manual')
}

export async function triggerTaskByHook(token: string, promptOverride?: string): Promise<{ run: TaskRun; state: TasksState }> {
  const raw = String(token || '').trim()
  if (!raw) throw new GatewayError('Webhook 令牌无效', 404, 'invalid_hook')
  const task = getState().tasks.tasks.find((item) => item.hookToken === raw)
  if (!task) throw new GatewayError('Webhook 令牌无效', 404, 'invalid_hook')
  if (!task.webhookEnabled || !task.enabled) {
    throw new GatewayError('该任务的入站 Webhook 触发未启用，或任务已停用', 403, 'hook_disabled')
  }
  const override = typeof promptOverride === 'string' ? promptOverride.trim().slice(0, MAX_PROMPT_CHARS) : undefined
  return executeTask(task.id, 'webhook', { promptOverride: override || undefined })
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

let timer: ReturnType<typeof setInterval> | null = null
let ticking = false

async function tickScheduler(): Promise<void> {
  if (ticking) return
  ticking = true
  try {
    const now = Date.now()
    const tasks = getState().tasks.tasks
    const due: ScheduledTask[] = []
    for (const task of tasks) {
      if (!task.enabled) {
        if (task.nextRunAt !== null) task.nextRunAt = null
        continue
      }
      if (!task.nextRunAt) {
        task.nextRunAt = computeNextRunAt(task.schedule, new Date(now), true)
        continue
      }
      const dueAt = Date.parse(task.nextRunAt)
      if (Number.isFinite(dueAt) && dueAt <= now) {
        due.push(task)
        // Advance before running: missed occurrences while the server was busy are skipped.
        task.nextRunAt = computeNextRunAt(task.schedule, new Date(now), true)
      }
    }
    if (due.length > 0) persist()
    for (const task of due) {
      if (runningTaskIds.has(task.id)) continue
      void executeTask(task.id, 'schedule').catch((error) => {
        console.error('[tasks] 定时执行失败：', error)
      })
    }
  } catch (error) {
    console.error('[tasks] 调度器检查失败：', error)
  } finally {
    ticking = false
  }
}

/** Start the background cron scheduler (idempotent). Missed runs while offline are skipped, not replayed. */
export function startTaskScheduler(): void {
  if (timer) return
  const now = new Date()
  for (const task of getState().tasks.tasks) {
    if (task.enabled) {
      if (!task.nextRunAt || Date.parse(task.nextRunAt) <= now.getTime()) {
        task.nextRunAt = computeNextRunAt(task.schedule, now, true)
      }
    } else {
      task.nextRunAt = null
    }
  }
  persist()
  timer = setInterval(() => {
    void tickScheduler()
  }, TICK_MS)
  timer.unref?.()
  void tickScheduler()
}

export function stopTaskScheduler(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}