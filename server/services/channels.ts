/**
 * Two-way IM channels: Telegram bot long-polling (getUpdates / sendMessage) and a generic inbound
 * webhook channel (POST /channels/<token>/message). Messages are answered by the gateway model
 * with short per-session conversation history kept in memory.
 */
import { randomBytes } from 'node:crypto'
import type { ChannelRecord, ChannelsState } from '../../shared/types'
import { newId } from '../security'
import { getState, persist } from '../store'
import { handleChatRequest } from './gateway'
import { GatewayError } from './llm'
import { resolveChatTarget } from './modelGroups'

const MAX_CHANNELS = 30
const MAX_PROMPT_CHARS = 4000
const MAX_MESSAGE_CHARS = 8000
const MAX_HISTORY = 12
const MAX_SESSIONS = 100
const POLL_INTERVAL_MS = Math.max(50, Number(process.env.CHANNEL_POLL_MS) || 2000)

interface Runtime {
  stopped: boolean
  status: 'idle' | 'polling' | 'error'
  abort?: AbortController
}

const runtimes = new Map<string, Runtime>()
const sessions = new Map<string, Map<string, Array<{ role: 'user' | 'assistant'; content: string }>>>()

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function newWebhookToken(): string {
  return `cht_${randomBytes(18).toString('base64url')}`
}

function cleanBaseUrl(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return 'https://api.telegram.org'
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('protocol')
  } catch {
    throw new GatewayError('Telegram API 地址格式无效，需以 http:// 或 https:// 开头', 400, 'invalid_input')
  }
  return raw.replace(/\/+$/, '')
}

function cleanTelegram(input: { botToken?: unknown; apiBaseUrl?: unknown }, existing?: ChannelRecord['telegram']): { botToken: string; apiBaseUrl: string } {
  const botToken = input.botToken !== undefined ? String(input.botToken ?? '').trim() : existing?.botToken || ''
  if (!botToken) throw new GatewayError('Telegram 频道需要填写 Bot Token', 400, 'invalid_input')
  if (botToken.length > 200) throw new GatewayError('Bot Token 过长', 400, 'invalid_input')
  return { botToken, apiBaseUrl: input.apiBaseUrl !== undefined ? cleanBaseUrl(input.apiBaseUrl) : existing?.apiBaseUrl || 'https://api.telegram.org' }
}

function cleanModel(value: unknown): string {
  const model = String(value ?? '').trim()
  if (!model) throw new GatewayError('请选择频道使用的模型', 400, 'invalid_input')
  try {
    resolveChatTarget(model)
  } catch (error) {
    throw new GatewayError(error instanceof Error ? error.message : '模型不可用', 400, 'model_not_found')
  }
  return model
}

function cleanSystemPrompt(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const text = String(value).trim()
  if (!text) return undefined
  if (text.length > MAX_PROMPT_CHARS) throw new GatewayError(`系统提示词过长（上限 ${MAX_PROMPT_CHARS} 字符）`, 400, 'invalid_input')
  return text
}

function toView(channel: ChannelRecord): ChannelRecord {
  return { ...channel, status: runtimes.get(channel.id)?.status || 'idle' }
}

export function buildChannelsState(): ChannelsState {
  return { channels: getState().channels.map(toView) }
}

function requireChannel(id: string): ChannelRecord {
  const channel = getState().channels.find((item) => item.id === id)
  if (!channel) throw new GatewayError('频道不存在', 404, 'not_found')
  return channel
}

export function createChannel(input: Record<string, unknown>): ChannelsState {
  const channels = getState().channels
  if (channels.length >= MAX_CHANNELS) throw new GatewayError(`频道数量已达上限（${MAX_CHANNELS} 个）`, 400, 'channel_limit_reached')
  const name = String(input.name ?? '').trim().slice(0, 80)
  if (!name) throw new GatewayError('请填写频道名称', 400, 'invalid_input')
  if (channels.some((item) => item.name === name)) throw new GatewayError(`频道「${name}」已存在`, 409, 'already_exists')
  const type = input.type === 'telegram' ? 'telegram' : 'webhook'
  const model = cleanModel(input.model)
  const systemPrompt = cleanSystemPrompt(input.systemPrompt)
  const telegram = type === 'telegram' ? cleanTelegram({ botToken: input.botToken, apiBaseUrl: input.apiBaseUrl }) : undefined
  const now = new Date().toISOString()
  const record: ChannelRecord = {
    id: newId('ch'),
    name,
    type,
    enabled: input.enabled !== false,
    model,
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(telegram ? { telegram } : {}),
    webhookToken: newWebhookToken(),
    createdAt: now,
    updatedAt: now,
    messageCount: 0,
    lastMessageAt: null
  }
  channels.push(record)
  persist()
  if (record.enabled && record.type === 'telegram') startTelegramPolling(record.id)
  return buildChannelsState()
}

export function updateChannel(id: string, input: Record<string, unknown>): ChannelsState {
  const channel = requireChannel(id)
  if (input.name !== undefined) {
    const name = String(input.name ?? '').trim().slice(0, 80)
    if (!name) throw new GatewayError('频道名称不能为空', 400, 'invalid_input')
    if (getState().channels.some((item) => item.id !== id && item.name === name)) throw new GatewayError(`频道「${name}」已存在`, 409, 'already_exists')
    channel.name = name
  }
  if (input.model !== undefined) channel.model = cleanModel(input.model)
  if (input.systemPrompt !== undefined) {
    const systemPrompt = cleanSystemPrompt(input.systemPrompt)
    if (systemPrompt) channel.systemPrompt = systemPrompt
    else delete channel.systemPrompt
  }
  let restart = false
  if (input.type !== undefined && (input.type === 'telegram' || input.type === 'webhook') && input.type !== channel.type) {
    if (input.type === 'telegram' && !channel.telegram) throw new GatewayError('切换到 Telegram 频道需要填写 Bot Token', 400, 'invalid_input')
    channel.type = input.type
    restart = true
  }
  if (channel.type === 'telegram' && (input.botToken !== undefined || input.apiBaseUrl !== undefined)) {
    channel.telegram = cleanTelegram({ botToken: input.botToken, apiBaseUrl: input.apiBaseUrl }, channel.telegram)
    restart = true
  }
  if (input.enabled !== undefined) {
    const enabled = Boolean(input.enabled)
    if (enabled !== channel.enabled) restart = true
    channel.enabled = enabled
  }
  channel.updatedAt = new Date().toISOString()
  persist()
  if (restart) {
    stopChannel(id)
    if (channel.enabled && channel.type === 'telegram') startTelegramPolling(id)
  }
  return buildChannelsState()
}

export function deleteChannel(id: string): ChannelsState {
  requireChannel(id)
  stopChannel(id)
  sessions.delete(id)
  getState().channels = getState().channels.filter((item) => item.id !== id)
  persist()
  return buildChannelsState()
}

function markChannelError(channelId: string, message: string): void {
  const channel = getState().channels.find((item) => item.id === channelId)
  if (!channel) return
  channel.lastError = message.slice(0, 500)
  persist()
}

// ---------------------------------------------------------------------------
// Message handling (shared by Telegram polling and the generic inbound webhook)
// ---------------------------------------------------------------------------

export async function handleChannelMessage(channelId: string, sessionKey: string, text: unknown): Promise<string> {
  const channel = getState().channels.find((item) => item.id === channelId)
  if (!channel) throw new GatewayError('频道不存在', 404, 'not_found')
  const cleanText = typeof text === 'string' ? text.trim() : ''
  if (!cleanText) throw new GatewayError('消息内容 text 不能为空', 400, 'invalid_input')
  if (cleanText.length > MAX_MESSAGE_CHARS) throw new GatewayError(`消息过长（上限 ${MAX_MESSAGE_CHARS} 字符）`, 400, 'invalid_input')

  const key = String(sessionKey || 'default').slice(0, 120) || 'default'
  let channelSessions = sessions.get(channelId)
  if (!channelSessions) {
    channelSessions = new Map()
    sessions.set(channelId, channelSessions)
  }
  let history = channelSessions.get(key) || []
  const messages: Array<{ role: string; content: string }> = []
  if (channel.systemPrompt) messages.push({ role: 'system', content: channel.systemPrompt })
  for (const item of history) messages.push(item)
  messages.push({ role: 'user', content: cleanText })

  const result = await handleChatRequest({
    body: { model: channel.model, messages, max_tokens: 1024, stream: false },
    keyName: `IM 频道：${channel.name}`.slice(0, 80)
  })
  if (result.status !== 200 || !result.json) {
    const message = result.json?.error?.message || `模型调用失败（HTTP ${result.status}）`
    markChannelError(channelId, message)
    throw new GatewayError(message.slice(0, 500), 502, 'channel_model_error')
  }
  const content = result.json?.choices?.[0]?.message?.content
  const reply = typeof content === 'string' ? content : content === undefined || content === null ? '' : String(content)

  history.push({ role: 'user', content: cleanText }, { role: 'assistant', content: reply.slice(0, 4000) })
  if (history.length > MAX_HISTORY) history = history.slice(-MAX_HISTORY)
  channelSessions.set(key, history)
  if (channelSessions.size > MAX_SESSIONS) {
    const oldest = channelSessions.keys().next().value
    if (oldest !== undefined) channelSessions.delete(oldest)
  }
  const live = getState().channels.find((item) => item.id === channelId)
  if (live) {
    live.messageCount = (live.messageCount || 0) + 1
    live.lastMessageAt = new Date().toISOString()
    live.lastReply = reply.slice(0, 500)
    delete live.lastError
    persist()
  }
  return reply
}

/** Generic inbound webhook: POST /channels/<webhookToken>/message with { text, sessionId? }. */
export async function triggerChannelByToken(token: string, body: Record<string, unknown>): Promise<{ reply: string; sessionId: string; channelId: string }> {
  const raw = String(token || '').trim()
  const channel = raw ? getState().channels.find((item) => item.webhookToken === raw) : undefined
  if (!channel) throw new GatewayError('频道 Webhook 令牌无效', 404, 'invalid_channel_token')
  if (!channel.enabled) throw new GatewayError('该频道已停用', 403, 'channel_disabled')
  const sessionId = typeof body?.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim().slice(0, 100) : 'default'
  const reply = await handleChannelMessage(channel.id, `webhook:${sessionId}`, body?.text)
  return { reply, sessionId, channelId: channel.id }
}

// ---------------------------------------------------------------------------
// Telegram polling
// ---------------------------------------------------------------------------

export function stopChannel(id: string): void {
  const rt = runtimes.get(id)
  if (!rt) return
  rt.stopped = true
  rt.abort?.abort()
  runtimes.delete(id)
}

export function startTelegramPolling(channelId: string): void {
  if (runtimes.has(channelId)) return
  const rt: Runtime = { stopped: false, status: 'polling' }
  runtimes.set(channelId, rt)
  void telegramLoop(channelId, rt)
}

async function telegramLoop(channelId: string, rt: Runtime): Promise<void> {
  let offset = 0
  while (!rt.stopped) {
    const channel = getState().channels.find((item) => item.id === channelId)
    if (!channel || !channel.enabled || channel.type !== 'telegram' || !channel.telegram?.botToken) break
    const base = (channel.telegram.apiBaseUrl || 'https://api.telegram.org').replace(/\/+$/, '')
    const token = channel.telegram.botToken
    try {
      rt.status = 'polling'
      rt.abort = new AbortController()
      const res = await fetch(`${base}/bot${token}/getUpdates?timeout=0&offset=${offset}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.any([rt.abort.signal, AbortSignal.timeout(15000)])
      })
      if (!res.ok) throw new Error(`Telegram getUpdates 返回 HTTP ${res.status}`)
      const json: any = await res.json()
      if (json?.ok === false) throw new Error(`Telegram getUpdates 错误：${json?.description || 'unknown'}`)
      const updates: any[] = Array.isArray(json?.result) ? json.result : []
      for (const update of updates) {
        if (typeof update?.update_id === 'number') offset = Math.max(offset, update.update_id + 1)
        const message = update?.message
        const text = typeof message?.text === 'string' ? message.text.trim() : ''
        const chatId = message?.chat?.id
        if (!text || chatId === undefined || chatId === null) continue
        try {
          const reply = await handleChannelMessage(channelId, `telegram:${chatId}`, text)
          const sendRes = await fetch(`${base}/bot${token}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: chatId, text: reply.slice(0, 4000) }),
            signal: rt.abort.signal
          })
          if (!sendRes.ok) throw new Error(`Telegram sendMessage 返回 HTTP ${sendRes.status}`)
          await sendRes.body?.cancel().catch(() => undefined)
        } catch (error) {
          if (!rt.stopped) markChannelError(channelId, errorText(error))
        }
      }
    } catch (error) {
      if (!rt.stopped) {
        rt.status = 'error'
        markChannelError(channelId, errorText(error))
      }
    }
    if (rt.stopped) break
    await sleep(POLL_INTERVAL_MS)
  }
  if (runtimes.get(channelId) === rt) runtimes.delete(channelId)
}

/** Start polling for all enabled Telegram channels (called at server startup). */
export function startAllChannels(): void {
  for (const channel of getState().channels) {
    if (channel.enabled && channel.type === 'telegram' && channel.telegram?.botToken) startTelegramPolling(channel.id)
  }
}

export function shutdownChannels(): void {
  for (const id of [...runtimes.keys()]) stopChannel(id)
}