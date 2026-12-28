import { useRefreshOnRouteActive } from '../hooks/useRefreshOnRouteActive'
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
  Disclosure,
  EmptyState,
  Field,
  Input,
  Modal,
  Notice,
  PageHeader,
  PageState,
  Select,
  StatCard,
  Switch,
  Textarea,
  useToast
} from '../components/ui'

const TYPE_LABEL: Record<ChannelType, string> = {
  webhook: 'Webhook',
  telegram: 'Telegram'
}

function statusText(channel: ChannelRecord): string {
  if (!channel.enabled) return '已停用'
  if (channel.type !== 'telegram') return '已启用'
  return channel.status === 'polling' ? '轮询中' : channel.status === 'error' ? '轮询异常' : '待启动'
}

/**
 * IM channels page: two-way Telegram bot channels and generic webhook channels
 * with clean StatCards, streamlined channel cards, and sticky-footer modals.
 */
export function ChannelsPage({ active = true }: { active?: boolean }) {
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

  useRefreshOnRouteActive('channels', () => {
    void load(true)
  })

  useEffect(() => {
    if (!active) return
    if (!data?.channels.some((channel) => channel.type === 'telegram' && channel.enabled)) return
    const timer = window.setInterval(() => void load(true), 5000)
    return () => window.clearInterval(timer)
  }, [active, data, load])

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
        eyebrow="自动化与扩展"
        title="IM 频道"
        description="将模型接入 Telegram Bot（长轮询）或自定义 Webhook 回调，保留会话短期上下文。"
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
        <PageState kind="loading" message="正在载入 IM 频道…" />
      ) : !data && loadError ? (
        <PageState kind="error" message={loadError} onRetry={() => void load()} />
      ) : data ? (
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
            <StatCard icon={<MessageCircle className="h-4 w-4" />} label="频道总数" value={formatNumber(channels.length)} unit="/ 30" />
            <StatCard
              icon={<Webhook className="h-4 w-4" />}
              label="已启用"
              value={formatNumber(enabledCount)}
              unit="个"
              tone={enabledCount > 0 ? 'ok' : 'neutral'}
            />
            <StatCard
              icon={<Bot className="h-4 w-4" />}
              label="Telegram 轮询"
              value={formatNumber(telegramPolling)}
              unit="个在线"
              tone={telegramPolling > 0 ? 'info' : 'neutral'}
            />
            <StatCard icon={<Send className="h-4 w-4" />} label="累计回复" value={formatNumber(totalMessages)} unit="次" tone="brand" />
          </div>

          {channels.length === 0 ? (
            <Card>
              <EmptyState
                className="border-0 bg-transparent py-8"
                icon={<MessageCircle className="h-6 w-6" />}
                title="还没有 IM 频道"
                description="创建 Telegram Bot 或 Webhook 频道，选择目标模型即可在聊天工具中直接对话。"
              >
                <Button variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} onClick={openCreate}>
                  新建频道
                </Button>
              </EmptyState>
            </Card>
          ) : (
            <div className="grid grid-cols-1 items-start gap-4 2xl:grid-cols-2">
              {channels.map((channel) => {
                const isTelegram = channel.type === 'telegram'
                const busy = togglingId === channel.id
                const inboundUrl = `${window.location.origin}/channels/${channel.webhookToken}/message`
                const badgeTone = !channel.enabled
                  ? 'neutral'
                  : isTelegram && channel.status === 'error'
                    ? 'err'
                    : isTelegram && channel.status !== 'polling'
                      ? 'warn'
                      : 'ok'
                return (
                  <Card key={channel.id} padded={false} className="flex flex-col overflow-hidden transition-colors hover:border-line-strong">
                    <div className="flex-1 p-4 sm:p-5">
                      <div className="flex items-start gap-3">
                        <span
                          className={cn(
                            'flex h-9 w-9 shrink-0 items-center justify-center rounded-xl',
                            isTelegram ? 'bg-info-soft text-info' : 'bg-brand-soft text-brand'
                          )}
                        >
                          {isTelegram ? <Bot className="h-4.5 w-4.5" /> : <Webhook className="h-4.5 w-4.5" />}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <h2 className="break-words text-[15px] font-semibold leading-6 tracking-tight text-ink">{channel.name}</h2>
                            <Badge tone={isTelegram ? 'info' : 'brand'}>{TYPE_LABEL[channel.type]}</Badge>
                            <Badge tone={badgeTone}>{statusText(channel)}</Badge>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-3">
                            <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-ink-2">{channel.model}</code>
                            <span className="opacity-50">·</span>
                            <span className="tabular-nums">{formatNumber(channel.messageCount || 0)} 条消息</span>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button variant="ghost" size="icon-sm" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => openEdit(channel)} title="编辑频道" aria-label={`编辑频道 ${channel.name}`} />
                          <Button variant="danger-ghost" size="icon-sm" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setDeleteTarget(channel)} title="删除频道" aria-label={`删除频道 ${channel.name}`} />
                          <span className="mx-1 h-4 w-px bg-line" />
                          <Switch checked={channel.enabled} onChange={(next) => void toggleEnabled(channel, next)} disabled={busy} label={`启用频道 ${channel.name}`} />
                        </div>
                      </div>

                      {channel.systemPrompt && (
                        <p className="mt-3 line-clamp-2 rounded-xl bg-surface-2/60 px-3 py-2 text-xs leading-relaxed text-ink-2">
                          <span className="font-medium text-ink-3">系统提示词：</span>
                          {channel.systemPrompt}
                        </p>
                      )}

                      <div className="mt-3 flex items-center gap-2 rounded-xl border border-line bg-surface-2/50 px-3 py-2">
                        <div className="min-w-0 flex-1">
                          <div className="text-[11px] text-ink-3">{isTelegram ? 'Telegram Bot Token' : '入站 Webhook'}</div>
                          <code className="mt-0.5 block truncate font-mono text-xs text-ink-2">
                            {isTelegram
                              ? channel.telegram?.botToken
                                ? `${channel.telegram.botToken.slice(0, 6)}••••••`
                                : '未配置'
                              : inboundUrl}
                          </code>
                        </div>
                        <CopyButton
                          text={isTelegram ? channel.webhookToken : inboundUrl}
                          size="icon-sm"
                          variant="ghost"
                          title={isTelegram ? '复制频道测试令牌' : '复制入站地址'}
                        />
                      </div>

                      {channel.lastError && (
                        <div className="mt-3 flex items-start gap-1.5 rounded-xl border border-err/25 bg-err-soft px-3 py-2 text-xs text-err">
                          <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                          <span className="break-words">{channel.lastError}</span>
                        </div>
                      )}

                      {!channel.lastError && channel.lastReply && (
                        <div className="mt-3 rounded-xl bg-surface-2/60 px-3 py-2 text-xs leading-relaxed text-ink-2">
                          <span className="font-medium text-ink-3">最近回复：</span>
                          {truncate(channel.lastReply, 150)}
                        </div>
                      )}
                    </div>

                    <div className="flex items-center justify-between gap-2 border-t border-line bg-surface-2/40 px-4 py-2.5 sm:px-5">
                      <span className="text-xs text-ink-3 tabular-nums">
                        {channel.lastMessageAt ? `最近消息 ${formatTime(channel.lastMessageAt)}` : `更新于 ${formatTime(channel.updatedAt)}`}
                      </span>
                      <Button variant="secondary" size="xs" icon={<Send className="h-3 w-3" />} onClick={() => setTestTarget(channel)}>
                        测试消息
                      </Button>
                    </div>
                  </Card>
                )
              })}
            </div>
          )}

          <Disclosure title="Webhook 调用格式与会话上下文说明">
            <ul className="list-disc space-y-1.5 pl-4 text-xs">
              <li>
                入站地址：<code className="font-mono">POST /channels/&lt;webhookToken&gt;/message</code>，JSON 请求体{' '}
                <code className="font-mono">{'{"text":"你好","sessionId":"demo"}'}</code>（仅凭频道令牌鉴权，请妥善保管地址）。
              </li>
              <li>每个 <code className="font-mono">sessionId</code> 在内存中保留最近 12 条上下文，服务重启后清空；频道调用同样沿用路由策略并计入网关日志。</li>
            </ul>
          </Disclosure>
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
        message="删除后该频道的入站 Webhook 立即失效，Telegram 轮询也会停止。此操作不可撤销。"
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
      description="绑定模型与可选系统提示词；Webhook 开箱可用，Telegram 填写 Bot Token 后自动开始轮询。"
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
          <MessageCircle className="h-4 w-4" />
        </span>
      }
      footer={
        <>
          <div className="mr-auto flex items-center gap-2">
            <Switch checked={enabled} onChange={setEnabled} label="启用频道" />
            <span className="text-xs font-medium text-ink-2">{enabled ? '启用频道' : '已停用'}</span>
          </div>
          <Button variant="secondary" size="sm" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button
            type="submit"
            form="channel-form"
            variant="primary"
            size="sm"
            loading={saving}
            disabled={!name.trim() || !model.trim() || (needsToken && !botToken.trim())}
          >
            {editing ? '保存修改' : '创建频道'}
          </Button>
        </>
      }
    >
      <form id="channel-form" onSubmit={submit} className="space-y-4">
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
          <Field label="频道名称" htmlFor="channel-name" required>
            <Input id="channel-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：客服助手" maxLength={80} autoFocus />
          </Field>
          <Field label="频道类型" htmlFor="channel-type" required>
            <Select id="channel-type" value={type} onChange={(event) => setType(event.target.value as ChannelType)}>
              <option value="webhook">Webhook（入站回调）</option>
              <option value="telegram">Telegram Bot（长轮询）</option>
            </Select>
          </Field>
        </div>

        <Field label="绑定模型" htmlFor="channel-model" required>
          <Select id="channel-model" value={model} onChange={(event) => setModel(event.target.value)}>
            {!model && <option value="">请选择模型</option>}
            {model && !models.some((item) => item.qualified === model) && <option value={model}>{model}（当前配置）</option>}
            {models.map((item) => (
              <option key={item.qualified} value={item.qualified}>
                {item.providerName} · {item.id}
              </option>
            ))}
          </Select>
        </Field>

        <Field label="系统提示词（可选）" htmlFor="channel-system">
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
          <div className="space-y-3 rounded-xl border border-line bg-surface-2/50 p-4">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
              <Bot className="h-3.5 w-3.5 text-info" />
              Telegram Bot 配置
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field
                label={editing?.type === 'telegram' && editing.telegram?.botToken ? 'Bot Token（留空不变）' : 'Bot Token'}
                htmlFor="channel-bot-token"
                required={needsToken}
                hint="从 @BotFather 获取"
              >
                <Input
                  id="channel-bot-token"
                  type="password"
                  value={botToken}
                  onChange={(event) => setBotToken(event.target.value)}
                  placeholder={needsToken ? '123456:ABC-DEF...' : '留空继续使用已保存 Token'}
                  autoComplete="new-password"
                  maxLength={200}
                />
              </Field>
              <Field label="API 地址（可选）" htmlFor="channel-api-base" hint="默认 https://api.telegram.org">
                <Input id="channel-api-base" value={apiBaseUrl} onChange={(event) => setApiBaseUrl(event.target.value)} placeholder="https://api.telegram.org" />
              </Field>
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
      description="本地验证该频道的模型调用与上下文，不会向 Telegram 真实聊天发送消息。"
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
          <Send className="h-4 w-4" />
        </span>
      }
      footer={
        <>
          <span className="mr-auto text-xs text-ink-3">{channel?.enabled ? '频道已启用' : '频道已停用，测试将返回 403'}</span>
          <Button variant="secondary" size="sm" onClick={onClose} disabled={sending}>
            关闭
          </Button>
          <Button type="submit" form="channel-test-form" variant="primary" size="sm" loading={sending} icon={<Send className="h-3.5 w-3.5" />} disabled={!text.trim()}>
            发送测试消息
          </Button>
        </>
      }
    >
      <form id="channel-test-form" onSubmit={submit} className="space-y-4">
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-[minmax(0,1fr)_160px]">
          <Field label="消息内容" htmlFor="channel-test-text" required>
            <Input id="channel-test-text" value={text} onChange={(event) => setText(event.target.value)} placeholder="输入要发送的消息" maxLength={8000} />
          </Field>
          <Field label="会话 ID" htmlFor="channel-test-session">
            <Input id="channel-test-session" value={sessionId} onChange={(event) => setSessionId(event.target.value)} placeholder="demo" maxLength={100} />
          </Field>
        </div>
        {(reply || error) && (
          <div
            className={cn(
              'rounded-xl border px-4 py-3 text-[13px] leading-relaxed',
              error ? 'border-err/25 bg-err-soft text-err' : 'border-line bg-surface-2/60 text-ink'
            )}
          >
            <div className="mb-1 text-xs font-medium text-ink-3">{error ? '发送失败' : '模型回复'}</div>
            <div className="whitespace-pre-wrap break-words">{error || reply}</div>
          </div>
        )}
      </form>
    </Modal>
  )
}