import { useCallback, useEffect, useState, type FormEvent } from 'react'
import {
  Bot,
  CircleAlert,
  MessageCircle,
  Pencil,
  Plus,
  RefreshCw,
  Send,
  Trash2,
  Webhook
} from 'lucide-react'
import type { ChannelRecord, ChannelsState, ChannelType, GatewayModel } from '../../shared/types'
import { api, errorMessage } from '../api'
import { cn, formatNumber, formatTime, truncate } from '../utils'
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

const TYPE_LABEL: Record<ChannelType, string> = {
  webhook: 'Webhook',
  telegram: 'Telegram Bot'
}

function statusText(channel: ChannelRecord): string {
  if (!channel.enabled) return '已停用'
  if (channel.type !== 'telegram') return '等待消息'
  return channel.status === 'polling' ? '轮询中' : channel.status === 'error' ? '轮询异常' : '待启动'
}

/**
 * IM channels page: two-way Telegram bot channels (long-polling getUpdates -> model -> sendMessage)
 * and generic webhook channels exposing POST /channels/<token>/message with an inline test box.
 */
export function ChannelsPage() {
  const { toast } = useToast()
  const [data, setData] = useState<ChannelsState | null>(null)
  const [models, setModels] = useState<GatewayModel[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [modalOpen, setModalOpen] = useState(false)
  const [editing, setEditing] = useState<ChannelRecord | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<ChannelRecord | null>(null)
  const [testTarget, setTestTarget] = useState<ChannelRecord | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [togglingId, setTogglingId] = useState('')

  const load = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true)
      setLoadError('')
    }
    try {
      const [channels, gateway] = await Promise.all([api.getChannels(), api.getGateway()])
      setData(channels)
      setModels(gateway.models)
    } catch (error) {
      if (!silent) setLoadError(errorMessage(error))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // Poll silently while any Telegram channel is active so runtime status / new messages show up.
  useEffect(() => {
    if (!data?.channels.some((channel) => channel.type === 'telegram' && channel.enabled)) return
    const timer = window.setInterval(() => void load(true), 5000)
    return () => window.clearInterval(timer)
  }, [data, load])

  const openCreate = () => {
    setEditing(null)
    setModalOpen(true)
  }

  const openEdit = (channel: ChannelRecord) => {
    setEditing(channel)
    setModalOpen(true)
  }

  const toggleEnabled = async (channel: ChannelRecord, next: boolean) => {
    setTogglingId(channel.id)
    try {
      setData(await api.updateChannel(channel.id, { enabled: next }))
      toast(next ? `频道「${channel.name}」已启用` : `频道「${channel.name}」已停用`)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setTogglingId('')
    }
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      setData(await api.deleteChannel(deleteTarget.id))
      toast(`已删除频道「${deleteTarget.name}」`)
      setDeleteTarget(null)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setDeleting(false)
    }
  }

  const handleSaved = (state: ChannelsState, message: string) => {
    setData(state)
    setModalOpen(false)
    setEditing(null)
    toast(message)
  }

  const channels = data?.channels || []
  const enabledCount = channels.filter((channel) => channel.enabled).length
  const telegramPolling = channels.filter((channel) => channel.type === 'telegram' && channel.enabled && channel.status === 'polling').length
  const totalMessages = channels.reduce((sum, channel) => sum + (channel.messageCount || 0), 0)

  return (
    <div>
      <PageHeader
        title="IM 频道"
        description="把模型接入即时通讯：Telegram Bot 通过长轮询自动收发消息；Webhook 频道提供独立的入站地址 POST /channels/<token>/message，同步返回模型回复。每个会话保留最近 12 条上下文，频道调用同样计入网关日志与用量。"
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
              新建频道
            </Button>
          </>
        }
      />

      {loading && !data ? (
        <Card className="flex flex-col items-center justify-center gap-3 py-20">
          <Spinner className="h-6 w-6 text-brand" />
          <div className="text-sm text-ink-2">正在载入 IM 频道…</div>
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
          <Card>
            <SectionTitle
              icon={<MessageCircle className="h-4 w-4" />}
              title="双向 IM 频道"
              subtitle="每个频道绑定一个网关模型（支持模型别名）与可选系统提示词。Telegram 频道启用后自动轮询 getUpdates 并调用 sendMessage 回复；Webhook 频道可用于任意 IM 机器人回调或自有脚本。"
            />
            <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <MiniStat label="频道总数" value={formatNumber(channels.length)} hint="上限 30 个" />
              <MiniStat label="已启用" value={formatNumber(enabledCount)} hint="停用后不再响应" />
              <MiniStat label="Telegram 轮询中" value={formatNumber(telegramPolling)} hint="getUpdates / sendMessage" />
              <MiniStat label="累计消息" value={formatNumber(totalMessages)} hint="模型回复次数" />
            </div>
            <Notice tone="neutral" className="mt-4">
              Webhook 频道消息格式：<code className="font-mono">POST /channels/&lt;webhookToken&gt;/message</code>，请求体{' '}
              <code className="font-mono">{'{"text":"你好","sessionId":"demo"}'}</code>；<code className="font-mono">sessionId</code> 相同的消息共享短期上下文。该接口不需要管理员令牌，仅凭频道令牌鉴权，请妥善保管地址。
            </Notice>
          </Card>

          {channels.length === 0 ? (
            <Card padded={false} className="overflow-hidden">
              <div className="grid-dots border-b border-line bg-surface-2/50 px-6 py-10 sm:px-10 sm:py-12">
                <EmptyState
                  className="border-0 bg-transparent py-0"
                  icon={<MessageCircle className="h-6 w-6" />}
                  title="还没有 IM 频道"
                  description="新建一个 Telegram Bot 频道或 Webhook 频道，选择要使用的模型，然后把入站地址接入你的聊天机器人或脚本。"
                >
                  <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={openCreate}>
                    新建频道
                  </Button>
                </EmptyState>
              </div>
            </Card>
          ) : (
            <div className="grid items-start gap-4 2xl:grid-cols-2">
              {channels.map((channel) => {
                const isTelegram = channel.type === 'telegram'
                const busy = togglingId === channel.id
                const inboundUrl = `${window.location.origin}/channels/${channel.webhookToken}/message`
                const model = models.find((item) => item.qualified === channel.model || item.id === channel.model)
                return (
                  <Card key={channel.id} padded={false} className="flex flex-col overflow-hidden transition-colors hover:border-line-strong">
                    <div className="flex-1 p-4 sm:p-5">
                      <div className="flex items-start gap-3">
                        <span
                          className={cn(
                            'flex h-10 w-10 shrink-0 items-center justify-center rounded-xl',
                            isTelegram ? 'bg-info-soft text-info' : 'bg-brand-soft text-brand'
                          )}
                        >
                          {isTelegram ? <Bot className="h-5 w-5" /> : <Webhook className="h-5 w-5" />}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <h2 className="break-words text-[15px] font-semibold leading-6 tracking-tight text-ink">{channel.name}</h2>
                            <Badge tone={isTelegram ? 'info' : 'brand'}>{TYPE_LABEL[channel.type]}</Badge>
                            {channel.enabled ? <Badge tone="ok">已启用</Badge> : <Badge tone="neutral">已停用</Badge>}
                            {isTelegram && channel.enabled && (
                              <Badge tone={channel.status === 'error' ? 'err' : channel.status === 'polling' ? 'ok' : 'warn'}>{statusText(channel)}</Badge>
                            )}
                          </div>
                          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-ink-3">
                            <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[10.5px] text-ink-2">{channel.model}</code>
                            {model && model.qualified !== channel.model && <span>{model.providerName} · {model.id}</span>}
                            <span>消息 {formatNumber(channel.messageCount || 0)} 次</span>
                            <span>最近消息 {channel.lastMessageAt ? formatTime(channel.lastMessageAt) : '暂无'}</span>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Switch
                            checked={channel.enabled}
                            onChange={(next) => void toggleEnabled(channel, next)}
                            disabled={busy}
                            label={`启用频道 ${channel.name}`}
                          />
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            icon={<Pencil className="h-3.5 w-3.5" />}
                            onClick={() => openEdit(channel)}
                            title="编辑频道"
                            aria-label={`编辑频道 ${channel.name}`}
                          />
                          <Button
                            variant="danger-ghost"
                            size="icon-sm"
                            icon={<Trash2 className="h-3.5 w-3.5" />}
                            onClick={() => setDeleteTarget(channel)}
                            title="删除频道"
                            aria-label={`删除频道 ${channel.name}`}
                          />
                        </div>
                      </div>

                      {channel.systemPrompt && (
                        <div className="mt-3 rounded-xl border border-line bg-surface-2/60 px-3.5 py-2.5">
                          <div className="text-[11px] font-medium text-ink-3">系统提示词</div>
                          <p className="mt-1 whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-ink-2">{truncate(channel.systemPrompt, 220)}</p>
                        </div>
                      )}

                      <div className="mt-3 rounded-xl border border-line bg-surface-2/40 px-3.5 py-3">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="text-[11px] font-medium text-ink-3">
                              {isTelegram ? 'Telegram 配置' : '入站 Webhook 地址'}
                            </div>
                            {isTelegram ? (
                              <div className="mt-1 space-y-0.5 text-[11.5px] text-ink-2">
                                <div>
                                  Bot Token：{' '}
                                  <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[10.5px]">
                                    {channel.telegram?.botToken ? `${channel.telegram.botToken.slice(0, 6)}••••••` : '未配置'}
                                  </code>
                                </div>
                                <div className="break-all">
                                  API 地址：<code className="font-mono text-[10.5px]">{channel.telegram?.apiBaseUrl || 'https://api.telegram.org'}</code>
                                </div>
                              </div>
                            ) : (
                              <code className="mt-1 block break-all font-mono text-[11px] text-ink-2">{inboundUrl}</code>
                            )}
                          </div>
                          <CopyButton
                            text={isTelegram ? channel.webhookToken : inboundUrl}
                            size="icon-sm"
                            variant="ghost"
                            title={isTelegram ? '复制频道 Webhook 令牌' : '复制入站地址'}
                          />
                        </div>
                        <div className="mt-2 border-t border-line pt-2 text-[11px] leading-relaxed text-ink-3">
                          {isTelegram
                            ? '也可用测试 Webhook 地址本地验证模型：POST /channels/<webhookToken>/message。真实聊天由 Bot 轮询自动处理。'
                            : '示例：curl -X POST "<地址>" -H "Content-Type: application/json" -d \'{"text":"你好","sessionId":"demo"}\''}
                        </div>
                      </div>

                      {(channel.lastReply || channel.lastError) && (
                        <div className="mt-3 space-y-1.5 text-[11.5px] leading-relaxed">
                          {channel.lastError && (
                            <div className="flex items-start gap-1.5 rounded-lg bg-err-soft px-3 py-2 text-err">
                              <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                              <span className="break-words">{channel.lastError}</span>
                            </div>
                          )}
                          {channel.lastReply && (
                            <div className="rounded-lg bg-surface-2/70 px-3 py-2 text-ink-2">
                              <span className="font-medium text-ink-3">最近回复：</span>
                              <span className="break-words">{truncate(channel.lastReply, 180)}</span>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center justify-between gap-2 border-t border-line bg-surface-2/40 px-4 py-2.5">
                      <span className="text-[11px] text-ink-3">更新于 {formatTime(channel.updatedAt)}</span>
                      <Button
                        variant="secondary"
                        size="xs"
                        icon={<Send className="h-3 w-3" />}
                        onClick={() => setTestTarget(channel)}
                      >
                        测试消息
                      </Button>
                    </div>
                  </Card>
                )
              })}
            </div>
          )}

          <div className="flex items-start gap-2 rounded-xl border border-line bg-surface-2/60 px-3.5 py-3 text-xs leading-relaxed text-ink-3">
            <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              频道调用使用统一的模型路由（别名、重试与回退），并以 <code className="font-mono">api=openai</code> 写入网关日志；上下文只保存在内存中（每个会话最多 12 条），服务重启后清空。Telegram Bot Token 以明文保存在本机{' '}
              <code className="font-mono">data/db.json</code>。
            </span>
          </div>
        </div>
      ) : null}

      <ChannelModal
        open={modalOpen}
        editing={editing}
        models={models}
        onClose={() => {
          setModalOpen(false)
          setEditing(null)
        }}
        onSaved={handleSaved}
      />

      <TestChannelModal channel={testTarget} onClose={() => setTestTarget(null)} />

      <ConfirmModal
        open={Boolean(deleteTarget)}
        onClose={() => {
          if (!deleting) setDeleteTarget(null)
        }}
        onConfirm={() => void confirmDelete()}
        loading={deleting}
        title={`删除频道「${deleteTarget?.name || ''}」？`}
        message="删除后该频道的入站 Webhook 会立即失效，Telegram 轮询也会停止，会话上下文同时清除。此操作不可撤销。"
        confirmLabel="删除频道"
      />
    </div>
  )
}

function ChannelModal({
  open,
  editing,
  models,
  onClose,
  onSaved
}: {
  open: boolean
  editing: ChannelRecord | null
  models: GatewayModel[]
  onClose: () => void
  onSaved: (state: ChannelsState, message: string) => void
}) {
  const { toast } = useToast()
  const [name, setName] = useState('')
  const [type, setType] = useState<ChannelType>('webhook')
  const [model, setModel] = useState('')
  const [systemPrompt, setSystemPrompt] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [botToken, setBotToken] = useState('')
  const [apiBaseUrl, setApiBaseUrl] = useState('https://api.telegram.org')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    setName(editing?.name || '')
    setType(editing?.type || 'webhook')
    const existingModel = editing?.model || ''
    const matched = models.find((item) => item.qualified === existingModel || item.id === existingModel)
    setModel(matched?.qualified || existingModel || models[0]?.qualified || '')
    setSystemPrompt(editing?.systemPrompt || '')
    setEnabled(editing?.enabled !== false)
    setBotToken('')
    setApiBaseUrl(editing?.telegram?.apiBaseUrl || 'https://api.telegram.org')
    setError('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing])

  const needsToken = type === 'telegram' && (!editing || editing.type !== 'telegram' || !editing.telegram?.botToken)

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (saving) return
    setError('')
    setSaving(true)
    try {
      const payload: Record<string, unknown> = {
        name: name.trim(),
        type,
        model: model.trim(),
        systemPrompt: systemPrompt.trim(),
        enabled
      }
      if (type === 'telegram') {
        payload.apiBaseUrl = apiBaseUrl.trim() || 'https://api.telegram.org'
        if (botToken.trim()) payload.botToken = botToken.trim()
      }
      const res = editing ? await api.updateChannel(editing.id, payload) : await api.createChannel(payload)
      onSaved(res, editing ? `频道「${name.trim()}」已更新` : `频道「${name.trim()}」已创建`)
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
      size="lg"
      title={editing ? '编辑 IM 频道' : '新建 IM 频道'}
      description="频道的每条消息都会调用所选模型生成回复，并沿用模型路由的重试与回退策略。Webhook 频道无需额外配置即可通过入站地址使用；Telegram 频道需填写 Bot Token，保存后立即开始长轮询。"
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
          <MessageCircle className="h-4 w-4" />
        </span>
      }
    >
      <form onSubmit={submit} className="space-y-3.5">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="频道名称" htmlFor="channel-name" required>
            <Input id="channel-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：客服助手" maxLength={80} />
          </Field>
          <Field label="频道类型" htmlFor="channel-type" required>
            <Select id="channel-type" value={type} onChange={(event) => setType(event.target.value as ChannelType)}>
              <option value="webhook">Webhook（通用入站 + 同步回复）</option>
              <option value="telegram">Telegram Bot（长轮询自动收发）</option>
            </Select>
          </Field>
        </div>

        <Field label="模型" htmlFor="channel-model" required hint="支持模型别名；列表来自「模型服务」中已启用的模型">
          <Select id="channel-model" value={model} onChange={(event) => setModel(event.target.value)}>
            {!model && <option value="">请选择模型</option>}
            {model && !models.some((item) => item.qualified === model) && <option value={model}>{model}（当前配置）</option>}
            {models.map((item) => (
              <option key={item.qualified} value={item.qualified}>
                {item.providerName} · {item.id}
                {item.shared ? '（同名，使用限定 ID）' : ''}
              </option>
            ))}
          </Select>
        </Field>

        <Field label="系统提示词（可选）" htmlFor="channel-system" hint="作为 system 消息附加在每次频道对话前，上限 4000 字符">
          <Textarea
            id="channel-system"
            rows={3}
            value={systemPrompt}
            onChange={(event) => setSystemPrompt(event.target.value)}
            placeholder="例如：你是一个简洁的客服助手，回答不超过三句话。"
            maxLength={4000}
          />
        </Field>

        {type === 'telegram' && (
          <div className="rounded-xl border border-line bg-surface-2/50 p-3.5">
            <div className="mb-3 flex items-center gap-1.5 text-xs font-semibold text-ink">
              <Bot className="h-3.5 w-3.5 text-info" />
              Telegram Bot 配置
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field
                label={editing?.type === 'telegram' && editing.telegram?.botToken ? 'Bot Token（留空保持不变）' : 'Bot Token'}
                htmlFor="channel-bot-token"
                required={needsToken}
                hint="从 @BotFather 获取，启用后自动调用 getUpdates / sendMessage"
              >
                <Input
                  id="channel-bot-token"
                  type="password"
                  value={botToken}
                  onChange={(event) => setBotToken(event.target.value)}
                  placeholder={needsToken ? '例如：123456:ABC-DEF...' : '留空则继续使用已保存的 Token'}
                  autoComplete="new-password"
                  maxLength={200}
                />
              </Field>
              <Field label="API 地址（可选）" htmlFor="channel-api-base" hint="默认 https://api.telegram.org；可指向反向代理或自建 Bot API">
                <Input
                  id="channel-api-base"
                  value={apiBaseUrl}
                  onChange={(event) => setApiBaseUrl(event.target.value)}
                  placeholder="https://api.telegram.org"
                />
              </Field>
            </div>
          </div>
        )}

        <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-surface-2/50 px-3.5 py-2.5">
          <div>
            <div className="text-[13px] font-medium text-ink">启用频道</div>
            <div className="mt-0.5 text-[11px] text-ink-3">停用后不响应入站消息，Telegram 轮询也会停止；配置与历史保留。</div>
          </div>
          <Switch checked={enabled} onChange={setEnabled} label="启用频道" />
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
            disabled={!name.trim() || !model.trim() || (needsToken && !botToken.trim())}
          >
            {editing ? '保存修改' : '创建频道'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

function TestChannelModal({ channel, onClose }: { channel: ChannelRecord | null; onClose: () => void }) {
  const [text, setText] = useState('你好，请介绍一下你自己')
  const [sessionId, setSessionId] = useState('demo')
  const [sending, setSending] = useState(false)
  const [reply, setReply] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    if (!channel) return
    setText('你好，请介绍一下你自己')
    setSessionId('demo')
    setReply('')
    setError('')
  }, [channel])

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!channel || sending || !text.trim()) return
    setSending(true)
    setReply('')
    setError('')
    try {
      const res = await api.sendChannelMessage(channel.webhookToken, { text: text.trim(), sessionId: sessionId.trim() || 'default' })
      setReply(res.reply)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSending(false)
    }
  }

  return (
    <Modal
      open={Boolean(channel)}
      onClose={() => {
        if (!sending) onClose()
      }}
      size="lg"
      title={`测试频道「${channel?.name || ''}」`}
      description="通过该频道的 Webhook 地址发送一条消息，验证模型调用与上下文。消息会计入频道消息数、网关日志与用量；Telegram 频道不会把测试回复发到真实聊天窗口。"
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
          <Send className="h-4 w-4" />
        </span>
      }
    >
      <form onSubmit={submit} className="space-y-3.5">
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_160px]">
          <Field label="消息内容" htmlFor="channel-test-text" required>
            <Input id="channel-test-text" value={text} onChange={(event) => setText(event.target.value)} placeholder="输入要发送的消息" maxLength={8000} />
          </Field>
          <Field label="会话 ID" htmlFor="channel-test-session" hint="相同 ID 共享上下文">
            <Input id="channel-test-session" value={sessionId} onChange={(event) => setSessionId(event.target.value)} placeholder="demo" maxLength={100} />
          </Field>
        </div>
        {(reply || error) && (
          <div
            className={cn(
              'rounded-xl border px-3.5 py-3 text-[13px] leading-relaxed',
              error ? 'border-err/25 bg-err-soft text-err' : 'border-line bg-surface-2/60 text-ink'
            )}
          >
            <div className="mb-1 text-[11px] font-medium text-ink-3">{error ? '发送失败' : '模型回复'}</div>
            <div className="whitespace-pre-wrap break-words">{error || reply}</div>
          </div>
        )}
        <div className="flex items-center justify-between gap-2 pt-1">
          <span className="text-[11px] text-ink-3">
            {channel?.enabled ? '频道已启用' : '注意：频道当前已停用，测试会返回 403'}
          </span>
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" onClick={onClose} disabled={sending}>
              关闭
            </Button>
            <Button type="submit" variant="primary" size="sm" loading={sending} icon={<Send className="h-3.5 w-3.5" />} disabled={!text.trim()}>
              发送测试消息
            </Button>
          </div>
        </div>
      </form>
    </Modal>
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