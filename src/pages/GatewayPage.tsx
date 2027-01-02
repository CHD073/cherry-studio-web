import { useRefreshOnRouteActive } from '../hooks/useRefreshOnRouteActive'
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  Activity,
  CircleAlert,
  CircleCheck,
  CircleSlash,
  Clock,
  Code2,
  Copy,
  Gauge,
  History,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  Router,
  Send,
  Sparkles,
  Trash2,
  Zap
} from 'lucide-react'
import type { GatewayKeyInfo, GatewayLog, GatewayModel, GatewayState } from '../../shared/types'
import { classifyModelKind, MODEL_KIND_ENDPOINTS, MODEL_KIND_LABELS } from '../../shared/modelKind'
import { api, errorMessage, getAdminToken } from '../api'
import { capabilityLabel, modelMetaSummary } from '../modelMeta'
import { cn, copyText, formatCacheHitRate, formatDuration, formatNumber, formatTime, formatTokens, relativeTime, truncate } from '../utils'
import {
  Badge,
  Button,
  Card,
  CodeBlock,
  ConfirmModal,
  Dot,
  EmptyState,
  Field,
  Input,
  Modal,
  Notice,
  PageHeader,
  PageState,
  ProviderAvatar,
  SectionTitle,
  Segmented,
  Select,
  Spinner,
  Switch,
  Tabs,
  useToast
} from '../components/ui'

type GatewayTab = 'keys' | 'playground' | 'logs'
type LogFilter = 'all' | 'success' | 'error'

interface CreatedKey {
  key: string
  keyInfo: GatewayKeyInfo
}

function randomId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`
}

/** Chat Playground only lists chat-capable models and model groups. */
function isChatGatewayModel(model: GatewayModel): boolean {
  return model.kind === 'group' || classifyModelKind(model) === 'chat'
}

function isNonChatModel(model: GatewayModel): boolean {
  return model.kind !== 'group' && classifyModelKind(model) !== 'chat'
}

/** Playground uses raw fetch for streaming; it still needs the admin token when admin auth is enabled. */
function playgroundChatHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const adminToken = getAdminToken()
  if (adminToken) headers.Authorization = `Bearer ${adminToken}`
  return headers
}

async function playgroundChatError(res: Response): Promise<string> {
  let message = `请求失败（HTTP ${res.status}）`
  try {
    const data = await res.json()
    const code = data?.error?.code || (typeof data?.error === 'string' ? data.error : undefined)
    if (res.status === 401 && (code === 'admin_auth_required' || code === 'admin_token_invalid')) {
      window.dispatchEvent(new CustomEvent('csw-auth-required'))
    }
    message = data?.error?.message || data?.message || message
  } catch {
    // keep the generic HTTP message
  }
  return message
}

export function GatewayPage({
  onOpenProviders,
  onOpenModelGroups,
  onOpenKeys,
  active = true
}: {
  onOpenProviders: () => void
  onOpenModelGroups: () => void
  onOpenKeys?: () => void
  active?: boolean
}) {
  const { toast } = useToast()
  const [gateway, setGateway] = useState<GatewayState | null>(null)
  const [logs, setLogs] = useState<GatewayLog[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [tab, setTab] = useState<GatewayTab>('keys')
  const [playgroundModel, setPlaygroundModel] = useState('')
  const [togglingGateway, setTogglingGateway] = useState(false)

  const [createOpen, setCreateOpen] = useState(false)
  const [newKeyName, setNewKeyName] = useState('')
  const [creatingKey, setCreatingKey] = useState(false)
  const [createdKey, setCreatedKey] = useState<CreatedKey | null>(null)
  const [createError, setCreateError] = useState('')

  const [busyKeyId, setBusyKeyId] = useState<string | null>(null)
  const [copyingKeyId, setCopyingKeyId] = useState<string | null>(null)
  const [renameTarget, setRenameTarget] = useState<GatewayKeyInfo | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<GatewayKeyInfo | null>(null)
  const [deletingKey, setDeletingKey] = useState(false)
  const [rotateTarget, setRotateTarget] = useState<GatewayKeyInfo | null>(null)
  const [rotatingKey, setRotatingKey] = useState(false)
  const [rotatedKey, setRotatedKey] = useState<CreatedKey | null>(null)
  const [clearLogsOpen, setClearLogsOpen] = useState(false)
  const [clearingLogs, setClearingLogs] = useState(false)

  const gatewayRef = useRef<GatewayState | null>(null)
  gatewayRef.current = gateway

  const load = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true)
      setLoadError('')
    }
    try {
      const state = await api.getGateway()
      setGateway(state)
      setLoadError('')
    } catch (error) {
      if (!silent) setLoadError(errorMessage(error))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  const loadLogs = useCallback(async () => {
    try {
      const res = await api.getGatewayLogs()
      setLogs(res.logs || [])
    } catch {
      // Keep the last visible logs when a background refresh fails.
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useRefreshOnRouteActive('gateway', () => {
    void load(true)
    if (tab === 'logs') void loadLogs()
  })

  useEffect(() => {
    if (!active) return
    const refresh = () => {
      if (document.visibilityState !== 'visible') return
      void load(true)
      if (tab === 'logs') void loadLogs()
    }
    const timer = window.setInterval(refresh, 8000)
    window.addEventListener('focus', refresh)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [active, load, loadLogs, tab])

  // Logs are loaded lazily only when the logs tab is actually viewed.
  useEffect(() => {
    if (active && tab === 'logs') void loadLogs()
  }, [active, tab, loadLogs])

  // Keep the Playground model selection pointing at an available chat-capable model.
  useEffect(() => {
    const models = (gateway?.models || []).filter(isChatGatewayModel)
    if (models.length === 0) {
      if (playgroundModel) setPlaygroundModel('')
      return
    }
    if (!playgroundModel || !models.some((model) => model.qualified === playgroundModel)) {
      setPlaygroundModel(models[0].qualified)
    }
  }, [gateway, playgroundModel])

  const handleToggleGateway = async (next: boolean) => {
    setTogglingGateway(true)
    try {
      const state = await api.setGatewayEnabled(next)
      setGateway(state)
      toast(next ? 'API 网关已启用' : 'API 网关已停用，/v1 请求将返回 503')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setTogglingGateway(false)
    }
  }

  const openCreateKey = () => {
    setNewKeyName('')
    setCreateError('')
    setCreatedKey(null)
    setCreateOpen(true)
  }

  const closeCreateKey = () => {
    if (creatingKey) return
    setCreateOpen(false)
    setCreatedKey(null)
    setCreateError('')
  }

  const handleCreateKey = async () => {
    setCreatingKey(true)
    setCreateError('')
    try {
      const res = await api.createGatewayKey(newKeyName.trim())
      setCreatedKey(res)
      await load(true)
    } catch (error) {
      setCreateError(errorMessage(error))
    } finally {
      setCreatingKey(false)
    }
  }

  const handleToggleKey = async (key: GatewayKeyInfo, enabled: boolean) => {
    setBusyKeyId(key.id)
    try {
      const res = await api.updateGatewayKey(key.id, { enabled })
      setGateway((prev) => (prev ? { ...prev, keys: prev.keys.map((item) => (item.id === key.id ? res.keyInfo : item)) } : prev))
      toast(enabled ? `已启用密钥「${key.name}」` : `已停用密钥「${key.name}」`)
    } catch (error) {
      toast(errorMessage(error), 'error')
      await load(true)
    } finally {
      setBusyKeyId(null)
    }
  }

  const handleCopyKey = async (key: GatewayKeyInfo) => {
    if (copyingKeyId) return
    setCopyingKeyId(key.id)
    try {
      const res = await api.getGatewayKeySecret(key.id)
      const ok = await copyText(res.key)
      if (ok) toast(`已复制密钥「${key.name}」`)
      else toast('复制失败，请检查浏览器剪贴板权限', 'error')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setCopyingKeyId(null)
    }
  }

  const handleRotateKey = async () => {
    if (!rotateTarget || rotatingKey) return
    setRotatingKey(true)
    try {
      const res = await api.rotateGatewayKey(rotateTarget.id)
      setGateway((prev) =>
        prev ? { ...prev, keys: prev.keys.map((item) => (item.id === res.keyInfo.id ? res.keyInfo : item)) } : prev
      )
      setRotatedKey(res)
      setRotateTarget(null)
      toast(`密钥「${res.keyInfo.name}」已轮转，旧密钥立即失效`)
      await load(true)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setRotatingKey(false)
    }
  }

  const openRename = (key: GatewayKeyInfo) => {
    setRenameTarget(key)
    setRenameValue(key.name)
  }

  const handleRename = async () => {
    if (!renameTarget) return
    if (!renameValue.trim()) {
      toast('密钥名称不能为空', 'error')
      return
    }
    setRenaming(true)
    try {
      const res = await api.updateGatewayKey(renameTarget.id, { name: renameValue.trim() })
      setGateway((prev) => (prev ? { ...prev, keys: prev.keys.map((item) => (item.id === renameTarget.id ? res.keyInfo : item)) } : prev))
      setRenameTarget(null)
      toast('密钥已重命名')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setRenaming(false)
    }
  }

  const handleDeleteKey = async () => {
    if (!deleteTarget) return
    setDeletingKey(true)
    try {
      await api.deleteGatewayKey(deleteTarget.id)
      setGateway((prev) =>
        prev ? { ...prev, keys: prev.keys.filter((item) => item.id !== deleteTarget.id) } : prev
      )
      setDeleteTarget(null)
      toast(`已删除密钥「${deleteTarget.name}」`)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setDeletingKey(false)
    }
  }

  const handleClearLogs = async () => {
    setClearingLogs(true)
    try {
      await api.clearGatewayLogs()
      setLogs([])
      setClearLogsOpen(false)
      await load(true)
      toast('请求日志已清空')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setClearingLogs(false)
    }
  }

  const useModelInPlayground = (model: GatewayModel) => {
    setPlaygroundModel(model.qualified)
    setTab('playground')
  }

  return (
    <div>
      <PageHeader
        eyebrow="模型与网关"
        title="API 网关"
        description="统一封装 OpenAI 与 Anthropic 兼容接口，内置 Playground 调试与实时请求日志。"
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

      {loading && !gateway ? (
        <PageState kind="loading" message="正在载入网关状态…" />
      ) : loadError && !gateway ? (
        <PageState kind="error" message={loadError} onRetry={() => void load()} />
      ) : gateway ? (
        <div className="space-y-5">
          <GatewayOverview
            gateway={gateway}
            loading={loading}
            toggling={togglingGateway}
            onToggle={handleToggleGateway}
            onOpenProviders={onOpenProviders}
            onOpenModelGroups={onOpenModelGroups}
            onOpenPlayground={() => setTab('playground')}
          />

          <Tabs<GatewayTab>
            value={tab}
            onChange={setTab}
            options={[
              { value: 'keys', label: '接入与密钥', icon: <KeyRound className="h-3.5 w-3.5" />, count: gateway.keys.length },
              { value: 'playground', label: 'Playground', icon: <Sparkles className="h-3.5 w-3.5" /> },
              { value: 'logs', label: '请求日志', icon: <History className="h-3.5 w-3.5" />, count: gateway.stats.totalRequests }
            ]}
            extra={
              <span className="inline-flex items-center gap-1.5">
                <Zap className="h-3.5 w-3.5 text-ok" />
                支持流式（SSE）与非流式响应
              </span>
            }
          />

          {/* Keep panels mounted so Playground conversations survive tab switches. */}
          <div className={tab === 'keys' ? 'space-y-5' : 'hidden'}>
            <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]">
              <Card>
                <SectionTitle
                  icon={<KeyRound className="h-4 w-4" />}
                  title="网关密钥"
                  subtitle="调用 /v1/* 时放在 Authorization: Bearer <密钥> 请求头中。密钥密文由服务端加密保存，可随时复制或轮转。"
                  actions={
                    <>
                      {onOpenKeys && (
                        <Button variant="secondary" size="sm" onClick={onOpenKeys}>
                          配额与权限
                        </Button>
                      )}
                      <Button variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} onClick={openCreateKey}>
                        创建密钥
                      </Button>
                    </>
                  }
                />

                {gateway.keys.length === 0 ? (
                  <EmptyState
                    compact
                    className="mt-4"
                    icon={<KeyRound className="h-5 w-5" />}
                    title="还没有网关密钥"
                    description="创建一个密钥，就可以在 Open WebUI、Cherry Studio、Cursor 或其他 OpenAI 兼容客户端中接入这个网关。"
                  >
                    <Button variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} onClick={openCreateKey}>
                      创建第一个密钥
                    </Button>
                  </EmptyState>
                ) : (
                  <ul className="mt-4 divide-y divide-line overflow-hidden rounded-xl border border-line">
                    {gateway.keys.map((key) => {
                      const busy = busyKeyId === key.id
                      return (
                        <li key={key.id} className="flex flex-col gap-3 px-3.5 py-3 transition-colors hover:bg-surface-2/60 sm:flex-row sm:items-center">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate text-[13.5px] font-semibold text-ink">{key.name}</span>
                              {key.enabled ? (
                                <Badge tone="ok" icon={<Dot tone="ok" />}>
                                  启用中
                                </Badge>
                              ) : (
                                <Badge tone="neutral" icon={<Dot tone="neutral" />}>
                                  已停用
                                </Badge>
                              )}
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-ink-3">
                              <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-ink-2">{key.prefix}••••••••</code>
                              <span>创建于 {formatTime(key.createdAt)}</span>
                              <span className="opacity-50">·</span>
                              <span>已调用 {formatNumber(key.requestCount)} 次</span>
                              <span className="opacity-50">·</span>
                              <span>{relativeTime(key.lastUsedAt)}</span>
                              {key.rotatedAt && (
                                <>
                                  <span className="opacity-50">·</span>
                                  <span>轮转于 {formatTime(key.rotatedAt)}</span>
                                </>
                              )}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1 self-end sm:self-auto">
                            {busy && <Spinner className="mr-1 h-3.5 w-3.5" />}
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              icon={copyingKeyId === key.id ? <Spinner className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                              onClick={() => void handleCopyKey(key)}
                              disabled={busy || copyingKeyId === key.id}
                              title={key.copyable ? '复制密钥' : '旧密钥仅保存了哈希，请先轮转后再复制'}
                              aria-label={`复制密钥 ${key.name}`}
                            />
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              icon={<RefreshCw className="h-3.5 w-3.5" />}
                              onClick={() => setRotateTarget(key)}
                              disabled={busy}
                              title="轮转密钥（生成新密钥，旧密钥立即失效）"
                              aria-label={`轮转密钥 ${key.name}`}
                            />
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              icon={<Pencil className="h-3.5 w-3.5" />}
                              onClick={() => openRename(key)}
                              disabled={busy}
                              title="重命名"
                              aria-label={`重命名密钥 ${key.name}`}
                            />
                            <Button
                              variant="danger-ghost"
                              size="icon-sm"
                              icon={<Trash2 className="h-3.5 w-3.5" />}
                              onClick={() => setDeleteTarget(key)}
                              disabled={busy}
                              title="删除密钥"
                              aria-label={`删除密钥 ${key.name}`}
                            />
                            <span className="mx-1 h-5 w-px bg-line" />
                            <Switch
                              checked={key.enabled}
                              onChange={(next) => handleToggleKey(key, next)}
                              disabled={busy}
                              label={`${key.enabled ? '停用' : '启用'}密钥 ${key.name}`}
                            />
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                )}

                <div className="mt-3.5 flex items-start gap-2 rounded-xl bg-surface-2 px-3 py-2.5 text-xs leading-relaxed text-ink-3">
                  <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warn" />
                  <span>
                    新密钥使用 AES-256-GCM 加密保存密文，可在本页随时复制或轮转；轮转后旧密钥立即失效。旧版本创建且未保存密文的密钥，轮转一次后即可复制。
                  </span>
                </div>
              </Card>

              <QuickStartCard
                endpoint={gateway.endpoint}
                exampleModel={gateway.models[0]?.qualified || 'providerId:modelId'}
                hasModels={gateway.models.length > 0}
                onOpenProviders={onOpenProviders}
              />
            </div>

            <ModelsCard models={gateway.models} onUse={useModelInPlayground} onOpenProviders={onOpenProviders} onOpenModelGroups={onOpenModelGroups} />
          </div>

          <div className={tab === 'playground' ? '' : 'hidden'}>
            <PlaygroundPanel
              models={gateway.models}
              modelValue={playgroundModel}
              onModelChange={setPlaygroundModel}
              gatewayEnabled={gateway.enabled}
              onOpenProviders={onOpenProviders}
              onOpenModelGroups={onOpenModelGroups}
              onFinished={() => void load(true)}
            />
          </div>

          <div className={tab === 'logs' ? '' : 'hidden'}>
            <LogsPanel logs={logs} onRequestClear={() => setClearLogsOpen(true)} />
          </div>

          <CreateKeyModal
            open={createOpen && !createdKey}
            name={newKeyName}
            onNameChange={setNewKeyName}
            error={createError}
            submitting={creatingKey}
            onClose={closeCreateKey}
            onSubmit={handleCreateKey}
          />

          <CreatedKeyModal created={createdKey} onClose={closeCreateKey} />
          <CreatedKeyModal created={rotatedKey} title="网关密钥已轮转" onClose={() => setRotatedKey(null)} />

          <ConfirmModal
            open={Boolean(rotateTarget)}
            onClose={() => {
              if (!rotatingKey) setRotateTarget(null)
            }}
            onConfirm={() => void handleRotateKey()}
            loading={rotatingKey}
            title={`轮转密钥「${rotateTarget?.name || ''}」？`}
            message="将生成一个新密钥并替换当前密钥，旧密钥立即失效（使用它的客户端会收到 401）。名称、启停状态、配额、MCP 权限与调用统计会保留。"
            confirmLabel="轮转密钥"
          />

          <Modal
            open={Boolean(renameTarget)}
            onClose={() => {
              if (!renaming) setRenameTarget(null)
            }}
            size="sm"
            title="重命名密钥"
            icon={
              <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
                <Pencil className="h-4 w-4" />
              </span>
            }
            footer={
              <>
                <Button variant="secondary" size="sm" onClick={() => setRenameTarget(null)} disabled={renaming}>
                  取消
                </Button>
                <Button variant="primary" size="sm" onClick={handleRename} loading={renaming}>
                  保存名称
                </Button>
              </>
            }
          >
            <Field label="密钥名称" hint="仅用于在日志和列表中辨认，例如「团队共享」「本地开发」。">
              <Input
                value={renameValue}
                onChange={(event) => setRenameValue(event.target.value)}
                maxLength={60}
                autoFocus
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void handleRename()
                }}
              />
            </Field>
          </Modal>

          <ConfirmModal
            open={Boolean(deleteTarget)}
            onClose={() => setDeleteTarget(null)}
            onConfirm={handleDeleteKey}
            loading={deletingKey}
            title={`删除密钥「${deleteTarget?.name || ''}」？`}
            message="使用该密钥的客户端会立即收到 401 未授权错误，已有请求日志会保留。此操作不可撤销。"
            confirmLabel="删除密钥"
          />

          <ConfirmModal
            open={clearLogsOpen}
            onClose={() => setClearLogsOpen(false)}
            onConfirm={handleClearLogs}
            loading={clearingLogs}
            title="清空全部请求日志？"
            message="将删除最近的全部请求记录，并同时重置所有密钥的调用次数与最近使用时间。此操作不可撤销。"
            confirmLabel="清空日志"
          />
        </div>
      ) : null}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

function GatewayOverview({
  gateway,
  loading,
  toggling,
  onToggle,
  onOpenProviders,
  onOpenModelGroups,
  onOpenPlayground
}: {
  gateway: GatewayState
  loading: boolean
  toggling: boolean
  onToggle: (next: boolean) => void
  onOpenProviders: () => void
  onOpenModelGroups: () => void
  onOpenPlayground: () => void
}) {
  const { stats } = gateway
  const successRate = stats.totalRequests > 0 ? Math.round((stats.successRequests / stats.totalRequests) * 100) : null
  const promptTokens = stats.totalPromptTokens ?? 0

  return (
    <Card padded={false} className="overflow-hidden">
      {/* Top status + endpoint strip */}
      <div className="flex flex-col gap-3 px-4 py-3.5 sm:px-5 lg:flex-row lg:items-center">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-brand">
            <Router className="h-4.5 w-4.5" />
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[14.5px] font-semibold tracking-tight text-ink">模型网关</span>
            <Badge tone={gateway.enabled ? 'ok' : 'neutral'} icon={<Dot tone={gateway.enabled ? 'ok' : 'neutral'} pulse={gateway.enabled} />}>
              {gateway.enabled ? '运行中' : '已停用'}
            </Badge>
          </div>
        </div>

        <div className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-line bg-surface-2/70 px-3 py-1.5">
          <span className="shrink-0 text-[11px] font-medium text-ink-3">Base URL</span>
          <code className="min-w-0 flex-1 truncate font-mono text-xs text-ink" title={gateway.endpoint}>
            {gateway.endpoint}
          </code>
          <CopyButtonInline text={gateway.endpoint} label="复制" />
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2.5">
          <span className="text-xs text-ink-3">{gateway.enabled ? '接受 /v1 请求' : '返回 503'}</span>
          <Switch checked={gateway.enabled} onChange={onToggle} disabled={toggling || loading} size="md" label="启用 API 网关" />
        </div>
      </div>

      {/* Compact horizontal metrics strip */}
      <div className="grid grid-cols-2 divide-y divide-line border-t border-line bg-surface-2/40 sm:grid-cols-4 sm:divide-x sm:divide-y-0">
        <div className="flex items-center justify-between gap-2 px-4 py-2.5 sm:px-5">
          <span className="inline-flex items-center gap-1.5 text-xs text-ink-3">
            <Activity className="h-3.5 w-3.5" />
            请求
          </span>
          <span className="font-mono text-sm font-semibold text-ink tabular-nums">{formatNumber(stats.totalRequests)}</span>
        </div>
        <div className="flex items-center justify-between gap-2 px-4 py-2.5 sm:px-5">
          <span className="inline-flex items-center gap-1.5 text-xs text-ink-3">
            <CircleCheck className="h-3.5 w-3.5" />
            成功率
          </span>
          <span className="font-mono text-sm font-semibold text-ink tabular-nums">{successRate === null ? '—' : `${successRate}%`}</span>
        </div>
        <div
          className="flex items-center justify-between gap-2 px-4 py-2.5 sm:px-5"
          title={promptTokens > 0 ? `缓存命中 ${formatCacheHitRate(stats.totalCachedTokens || 0, promptTokens)}` : undefined}
        >
          <span className="inline-flex items-center gap-1.5 text-xs text-ink-3">
            <Gauge className="h-3.5 w-3.5" />
            Token
          </span>
          <span className="font-mono text-sm font-semibold text-ink tabular-nums">{formatTokens(stats.totalTokens)}</span>
        </div>
        <button
          type="button"
          onClick={onOpenPlayground}
          className="flex items-center justify-between gap-2 px-4 py-2.5 text-left transition-colors hover:bg-surface-2 sm:px-5"
          title="前往 Playground 调试模型"
        >
          <span className="inline-flex items-center gap-1.5 text-xs text-ink-3">
            <Sparkles className="h-3.5 w-3.5 text-brand" />
            可用模型
          </span>
          <span className="font-mono text-sm font-semibold text-brand tabular-nums">{formatNumber(gateway.models.length)}</span>
        </button>
      </div>

      {(!gateway.enabled || gateway.models.length === 0) && (
        <div className="space-y-2 border-t border-line px-4 py-3 sm:px-5">
          {!gateway.enabled && (
            <Notice tone="warn">
              网关当前已停用：外部 <code className="font-mono">/v1/*</code> 请求将返回 503，Playground 仍可本地调试。
            </Notice>
          )}
          {gateway.models.length === 0 && (
            <Notice
              tone="info"
              actions={
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <Button variant="primary" size="xs" onClick={onOpenProviders}>
                    前往模型服务
                  </Button>
                  <Button variant="secondary" size="xs" onClick={onOpenModelGroups}>
                    模型路由组
                  </Button>
                </div>
              }
            >
              当前没有对外显示的模型：请先在「模型服务」中打开模型的「对外显示」开关，或前往「模型路由组」创建模型路由组。
            </Notice>
          )}
        </div>
      )}
    </Card>
  )
}

function CopyButtonInline({ text, label }: { text: string; label: string }) {
  // Small wrapper so the overview keeps its own compact copy styling.
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | null>(null)
  useEffect(
    () => () => {
      if (timer.current) window.clearTimeout(timer.current)
    },
    []
  )
  const handle = async () => {
    const ok = await copyText(text)
    if (!ok) return
    setCopied(true)
    if (timer.current) window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied(false), 1600)
  }
  return (
    <Button
      variant="secondary"
      size="xs"
      onClick={handle}
      icon={copied ? <CircleCheck className="h-3.5 w-3.5 text-ok" /> : <Code2 className="h-3.5 w-3.5" />}
    >
      {copied ? '已复制' : label}
    </Button>
  )
}

// ---------------------------------------------------------------------------
// Quick start
// ---------------------------------------------------------------------------

function QuickStartCard({
  endpoint,
  exampleModel,
  hasModels,
  onOpenProviders
}: {
  endpoint: string
  exampleModel: string
  hasModels: boolean
  onOpenProviders: () => void
}) {
  const [lang, setLang] = useState<'curl' | 'anthropic' | 'js'>('curl')
  const code = useMemo(() => {
    if (lang === 'curl') {
      return `curl ${endpoint}/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer YOUR_GATEWAY_KEY" \\
  -d '{
    "model": "${exampleModel}",
    "messages": [
      { "role": "user", "content": "你好，请介绍一下你自己" }
    ],
    "stream": true
  }'`
    }
    if (lang === 'anthropic') {
      return `curl ${endpoint}/messages \\
  -H "Content-Type: application/json" \\
  -H "x-api-key: YOUR_GATEWAY_KEY" \\
  -H "anthropic-version: 2023-06-01" \\
  -d '{
    "model": "${exampleModel}",
    "max_tokens": 1024,
    "system": "你是一个乐于助人的助手。",
    "messages": [
      { "role": "user", "content": "你好，请介绍一下你自己" }
    ],
    "stream": true
  }'`
    }
    return `const res = await fetch("${endpoint}/chat/completions", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "Authorization": "Bearer YOUR_GATEWAY_KEY"
  },
  body: JSON.stringify({
    model: "${exampleModel}",
    messages: [{ role: "user", content: "你好，请介绍一下你自己" }]
  })
});

const data = await res.json();
console.log(data.choices[0].message.content);`
  }, [lang, endpoint, exampleModel])

  return (
    <Card>
      <SectionTitle
        icon={<Zap className="h-4 w-4" />}
        title="快速接入"
        subtitle="把 Base URL 与密钥填进任意 OpenAI 兼容客户端即可，也提供 Anthropic Messages 兼容接口。"
        actions={
          <Segmented<'curl' | 'anthropic' | 'js'>
            size="sm"
            value={lang}
            onChange={setLang}
            options={[
              { value: 'curl', label: 'cURL' },
              { value: 'anthropic', label: 'Anthropic' },
              { value: 'js', label: 'JavaScript' }
            ]}
          />
        }
      />
      <div className="mt-4">
        <CodeBlock code={code} maxHeight="max-h-[330px]" />
      </div>
      <div className="mt-3.5 grid grid-cols-1 gap-2 text-xs sm:grid-cols-3">
        <div className="flex items-center gap-2 rounded-lg bg-surface-2 px-2.5 py-2">
          <Badge tone="ok">POST</Badge>
          <code className="truncate font-mono text-[11.5px] text-ink-2">/chat/completions</code>
        </div>
        <div className="flex items-center gap-2 rounded-lg bg-surface-2 px-2.5 py-2">
          <Badge tone="brand">POST</Badge>
          <code className="truncate font-mono text-[11.5px] text-ink-2">/messages</code>
        </div>
        <div className="flex items-center gap-2 rounded-lg bg-surface-2 px-2.5 py-2">
          <Badge tone="info">GET</Badge>
          <code className="truncate font-mono text-[11.5px] text-ink-2">/models</code>
        </div>
      </div>
      <ul className="mt-3.5 space-y-1.5 text-xs leading-relaxed text-ink-2">
        <li className="flex gap-2">
          <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-brand" />
          <span>
            将代码中的 <code className="rounded bg-surface-3 px-1 font-mono text-[11px]">YOUR_GATEWAY_KEY</code> 替换为刚创建的网关密钥。
          </span>
        </li>
        <li className="flex gap-2">
          <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-brand" />
          <span>
            <code className="rounded bg-surface-3 px-1 font-mono text-[11px]">model</code> 可以使用带提供商前缀的限定 ID（如{' '}
            <code className="break-all rounded bg-surface-3 px-1 font-mono text-[11px]">providerId:modelId</code>），避免同名模型冲突。
          </span>
        </li>
        <li className="flex gap-2">
          <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-brand" />
          <span>
            是否支持 <code className="rounded bg-surface-3 px-1 font-mono text-[11px]">stream: true</code> 取决于上游；网关会原样转发 SSE 流。
          </span>
        </li>
        <li className="flex gap-2">
          <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-brand" />
          <span>
            Anthropic Messages：<code className="rounded bg-surface-3 px-1 font-mono text-[11px]">POST /v1/messages</code>（含{' '}
            <code className="rounded bg-surface-3 px-1 font-mono text-[11px]">count_tokens</code>）兼容 Claude Code / Anthropic SDK，支持{' '}
            <code className="rounded bg-surface-3 px-1 font-mono text-[11px]">x-api-key</code> 或 Bearer 鉴权，可路由到任意已配置的上游协议。
          </span>
        </li>
      </ul>
      {!hasModels && (
        <Notice
          tone="warn"
          className="mt-3.5"
          actions={
            <Button variant="secondary" size="xs" onClick={onOpenProviders} className="shrink-0">
              去添加
            </Button>
          }
        >
          当前没有可用模型，示例中的 model 仅作占位。
        </Notice>
      )}
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Available models
// ---------------------------------------------------------------------------

function ModelsCard({
  models,
  onUse,
  onOpenProviders,
  onOpenModelGroups
}: {
  models: GatewayModel[]
  onUse: (model: GatewayModel) => void
  onOpenProviders: () => void
  onOpenModelGroups: () => void
}) {
  const { toast } = useToast()
  const [search, setSearch] = useState('')
  const [testingId, setTestingId] = useState<string | null>(null)
  const [confirmTest, setConfirmTest] = useState<GatewayModel | null>(null)
  const keyword = search.trim().toLowerCase()

  const runNonChatTest = async (model: GatewayModel) => {
    if (testingId || model.providerId === 'model-group') return
    setTestingId(model.qualified)
    try {
      const res = await api.testProviderModel(model.providerId, { modelId: model.id })
      if (res.ok) toast(res.message || '连接成功')
      else toast(res.message || '连接失败', 'error')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setTestingId(null)
    }
  }

  const handleModelTest = (model: GatewayModel) => {
    if (!isNonChatModel(model)) {
      onUse(model)
      return
    }
    if (classifyModelKind(model) === 'image') setConfirmTest(model)
    else void runNonChatTest(model)
  }

  const filtered = useMemo(() => {
    if (!keyword) return models
    return models.filter((model) =>
      [model.id, model.qualified, model.providerName, model.providerId, model.name].some((text) => text.toLowerCase().includes(keyword))
    )
  }, [models, keyword])

  return (
    <>
    <Card>
      <SectionTitle
        icon={<Sparkles className="h-4 w-4" />}
        title={`可用模型（${models.length}）`}
        subtitle="列出「模型服务」中已开启「对外显示」的单模型，以及「模型路由组」中已启用的模型路由组。"
        actions={
          models.length > 0 ? (
            <div className="relative w-full sm:w-64">
              <Input
                inputSize="sm"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="搜索模型或供应商…"
                aria-label="搜索可用模型"
              />
            </div>
          ) : undefined
        }
      />

      {models.length === 0 ? (
        <EmptyState
          compact
          className="mt-4"
          icon={<Router className="h-5 w-5" />}
          title="网关暂时没有对外显示的模型"
          description="在「模型服务」中打开任意模型的「对外显示」开关，或在「模型路由组」中创建模型路由组后，它们会出现在这里与 /v1/models 中。"
        >
          <Button variant="primary" size="sm" onClick={onOpenProviders}>
            前往模型服务
          </Button>
          <Button variant="secondary" size="sm" onClick={onOpenModelGroups}>
            前往模型路由组
          </Button>
        </EmptyState>
      ) : filtered.length === 0 ? (
        <div className="mt-4 rounded-xl border border-dashed border-line-strong px-4 py-9 text-center text-[13px] text-ink-2">
          没有匹配「{search}」的模型。
          <button type="button" onClick={() => setSearch('')} className="ml-1 font-medium text-brand hover:underline">
            清除搜索
          </button>
        </div>
      ) : (
        <div className="scroll-area mt-4 grid max-h-[460px] grid-cols-1 gap-2 overflow-y-auto pr-1 md:grid-cols-2 2xl:grid-cols-3">
          {filtered.map((model) => {
            const metaSummary = modelMetaSummary(model)
            const capabilityText = (model.capabilities || []).map(capabilityLabel)
            return (
            <div
              key={model.qualified}
              className="group flex flex-col gap-2 rounded-xl border border-line bg-surface-2/50 p-3 transition-all hover:border-brand/35 hover:bg-brand-soft/30"
            >
              <div className="flex items-start gap-2.5">
                <ProviderAvatar name={model.providerName} color={model.providerColor} size="sm" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="break-all font-mono text-xs font-semibold leading-5 text-ink">{model.id}</span>
                    {model.providerId === 'model-group' && <Badge tone="brand">模型路由组</Badge>}
                    {isNonChatModel(model) && (
                      <Badge tone="neutral" title={`连接测试会调用 ${MODEL_KIND_ENDPOINTS[classifyModelKind(model)]}`}>
                        {MODEL_KIND_LABELS[classifyModelKind(model)]}
                      </Badge>
                    )}
                    {model.shared && (
                      <Badge tone="warn" title="其他供应商也暴露了同名模型，建议使用限定 ID 调用">
                        同名
                      </Badge>
                    )}
                  </div>
                  <div className="mt-0.5 truncate text-[11.5px] text-ink-2">{model.providerName}</div>
                  {metaSummary && (
                    <div className="mt-0.5 break-words text-[11px] leading-relaxed text-ink-3" title={metaSummary}>
                      {metaSummary}
                    </div>
                  )}
                </div>
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => handleModelTest(model)}
                  disabled={testingId === model.qualified}
                  className="shrink-0 text-brand hover:bg-brand-soft"
                >
                  {testingId === model.qualified ? <Spinner className="h-3.5 w-3.5" /> : '测试'}
                </Button>
              </div>
              <div className="flex items-center justify-between gap-2 text-[11px] text-ink-3">
                <code className="min-w-0 break-all rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[10.5px] text-ink-2">{model.qualified}</code>
                <span className="shrink-0" title={capabilityText.join(' · ')}>
                  {capabilityText.slice(0, 2).join(' · ')}
                </span>
              </div>
            </div>
            )
          })}
        </div>
      )}
      {models.length > 0 && filtered.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-1 text-xs text-ink-3">
          <span>
            显示 {filtered.length} / {models.length} 个模型
          </span>
          <span>对话模型「测试」带入 Playground；向量、重排、生图、语音模型直接探测对应接口</span>
        </div>
      )}
    </Card>
    <ConfirmModal
      open={Boolean(confirmTest)}
      onClose={() => setConfirmTest(null)}
      onConfirm={() => {
        const target = confirmTest
        setConfirmTest(null)
        if (target) void runNonChatTest(target)
      }}
      title={`测试图像生成模型「${confirmTest?.name || confirmTest?.id || ''}」？`}
      message="连接测试会真实调用上游生成 1 张最小测试图，可能产生费用。"
      confirmLabel="开始测试"
    />
    </>
  )
}

// ---------------------------------------------------------------------------
// Playground
// ---------------------------------------------------------------------------

interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  pending?: boolean
  error?: string
  meta?: string
}

interface UsageLike {
  prompt?: number
  completion?: number
  total?: number
  cached?: number
}

const STARTERS = ['用三句话解释什么是 MCP', '写一个 JavaScript 防抖函数', '帮我制定一个周末学习计划']

type PlaygroundMode = 'single' | 'compare'

interface CompareResult {
  pending: boolean
  content: string
  error?: string
  meta?: string
}

interface CompareRound {
  id: string
  prompt: string
  models: string[]
  results: Record<string, CompareResult>
}

function extractUsage(value: any): UsageLike | null {
  if (!value || typeof value !== 'object') return null
  const prompt = value.prompt_tokens ?? value.promptTokens ?? value.input_tokens
  const completion = value.completion_tokens ?? value.completionTokens ?? value.output_tokens
  const total = value.total_tokens ?? value.totalTokens
  if (prompt === undefined && completion === undefined && total === undefined) return null
  const promptTokens = Number(prompt) || 0
  const cachedRaw =
    value.prompt_tokens_details?.cached_tokens ??
    value.input_tokens_details?.cached_tokens ??
    value.prompt_cache_hit_tokens ??
    value.cache_read_input_tokens ??
    0
  return {
    prompt: promptTokens,
    completion: Number(completion) || 0,
    total: Number(total) || promptTokens + (Number(completion) || 0),
    cached: Math.min(promptTokens, Math.max(0, Number(cachedRaw) || 0))
  }
}

function PlaygroundPanel({
  models: allModels,
  modelValue,
  onModelChange,
  gatewayEnabled,
  onOpenProviders,
  onOpenModelGroups,
  onFinished
}: {
  models: GatewayModel[]
  modelValue: string
  onModelChange: (value: string) => void
  gatewayEnabled: boolean
  onOpenProviders: () => void
  onOpenModelGroups: () => void
  onFinished: () => void
}) {
  // Only chat-capable models / model groups can be used with /chat/completions.
  const models = useMemo(() => allModels.filter(isChatGatewayModel), [allModels])
  const hasNonChatModels = useMemo(() => allModels.some(isNonChatModel), [allModels])
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [mode, setMode] = useState<PlaygroundMode>('single')
  const [compareModels, setCompareModels] = useState<string[]>([])
  const [compareRounds, setCompareRounds] = useState<CompareRound[]>([])
  const [input, setInput] = useState('')
  const [systemPrompt, setSystemPrompt] = useState('')
  const [stream, setStream] = useState(true)
  const [busy, setBusy] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const compareAbortRef = useRef<AbortController[]>([])
  const scrollRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages, compareRounds])

  useEffect(
    () => () => {
      abortRef.current?.abort()
      for (const controller of compareAbortRef.current) controller.abort()
    },
    []
  )

  // Keep the comparison selection pointing at 2-4 currently available models.
  useEffect(() => {
    if (models.length < 2 && mode === 'compare') setMode('single')
    setCompareModels((prev) => {
      const valid = prev.filter((qualified) => models.some((model) => model.qualified === qualified))
      if (valid.length >= 2) return valid
      const extra = models
        .map((model) => model.qualified)
        .filter((qualified) => !valid.includes(qualified))
        .slice(0, 2 - valid.length)
      return [...valid, ...extra]
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [models])

  const selectedModel = models.find((model) => model.qualified === modelValue)

  const stop = () => {
    abortRef.current?.abort()
    for (const controller of compareAbortRef.current) controller.abort()
  }

  const clearConversation = () => {
    if (busy) {
      abortRef.current?.abort()
      for (const controller of compareAbortRef.current) controller.abort()
    }
    setMessages([])
    setCompareRounds([])
  }

  const toggleCompareModel = (qualified: string) => {
    setCompareModels((prev) => {
      if (prev.includes(qualified)) {
        if (prev.length <= 2) return prev
        return prev.filter((item) => item !== qualified)
      }
      if (prev.length >= 4) return prev
      return [...prev, qualified]
    })
  }

  const sendCompare = async (text: string, selected: GatewayModel[]) => {
    const roundId = randomId()
    const usageByModel: Record<string, UsageLike | null> = {}
    const results: Record<string, CompareResult> = {}
    for (const model of selected) {
      results[model.qualified] = { pending: true, content: '' }
    }

    setCompareRounds((prev) => [...prev, { id: roundId, prompt: text, models: selected.map((model) => model.qualified), results }])
    setInput('')
    setBusy(true)

    const controllers = selected.map(() => new AbortController())
    compareAbortRef.current = controllers
    const systemMessages = systemPrompt.trim() ? [{ role: 'system', content: systemPrompt.trim() }] : []
    const requestMessages = [...systemMessages, { role: 'user', content: text }]

    const patch = (qualified: string, partial: Partial<CompareResult>) => {
      setCompareRounds((prev) =>
        prev.map((round) =>
          round.id === roundId
            ? { ...round, results: { ...round.results, [qualified]: { ...round.results[qualified], ...partial } } }
            : round
        )
      )
    }

    const runModel = async (model: GatewayModel, controller: AbortController) => {
      const started = performance.now()
      let full = ''
      const metaFor = (elapsed: number, stopped = false) => {
        const parts = [stopped ? '已手动停止' : formatDuration(elapsed), `${model.providerName} · ${model.id}`]
        const usage = usageByModel[model.qualified]
        if (usage && usage.total) {
          const cache = (usage.prompt || 0) > 0 ? ` · 缓存命中 ${formatCacheHitRate(usage.cached, usage.prompt)}` : ''
          parts.push(`${formatTokens(usage.prompt || 0)} 输入 / ${formatTokens(usage.completion || 0)} 输出 · ${formatTokens(usage.total)} tokens${cache}`)
        }
        return parts.join(' · ')
      }

      const handleStreamEvent = (rawEvent: string) => {
        const dataLines = rawEvent
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, ''))
        if (dataLines.length === 0) return
        const payload = dataLines.join('\n').trim()
        if (!payload || payload === '[DONE]') return
        let chunk: any
        try {
          chunk = JSON.parse(payload)
        } catch {
          return
        }
        if (chunk?.usage) usageByModel[model.qualified] = extractUsage(chunk.usage) || usageByModel[model.qualified]
        if (Array.isArray(chunk?.choices)) {
          for (const choice of chunk.choices) {
            const piece = typeof choice?.delta?.content === 'string' ? choice.delta.content : ''
            if (piece) {
              full += piece
              patch(model.qualified, { content: full })
            }
          }
        }
      }

      try {
        const res = await fetch('/api/gateway/chat', {
          method: 'POST',
          headers: playgroundChatHeaders(),
          body: JSON.stringify({ model: model.qualified, messages: requestMessages, stream: true }),
          signal: controller.signal
        })
        if (!res.ok) throw new Error(await playgroundChatError(res))
        if (!res.body) throw new Error('当前浏览器不支持读取流式响应')
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let match = /\r?\n\r?\n/.exec(buffer)
          while (match) {
            const rawEvent = buffer.slice(0, match.index)
            buffer = buffer.slice(match.index + match[0].length)
            handleStreamEvent(rawEvent)
            match = /\r?\n\r?\n/.exec(buffer)
          }
        }
        buffer += decoder.decode()
        if (buffer.trim()) handleStreamEvent(buffer)
        const elapsed = Math.round(performance.now() - started)
        patch(model.qualified, { pending: false, content: full || '（模型没有返回文本内容）', meta: metaFor(elapsed) })
      } catch (error: any) {
        const elapsed = Math.round(performance.now() - started)
        if (error?.name === 'AbortError') {
          patch(model.qualified, { pending: false, content: full || '已停止生成', meta: metaFor(elapsed, true) })
        } else {
          patch(model.qualified, { pending: false, content: full, error: errorMessage(error), meta: formatDuration(elapsed) })
        }
      }
    }

    try {
      await Promise.allSettled(selected.map((model, index) => runModel(model, controllers[index])))
    } finally {
      if (compareAbortRef.current === controllers) {
        compareAbortRef.current = []
        setBusy(false)
      }
      onFinished()
    }
  }

  const send = async (overrideText?: string) => {
    const text = (overrideText ?? input).trim()
    if (!text || busy) return
    if (mode === 'compare') {
      const selected = compareModels
        .map((qualified) => models.find((model) => model.qualified === qualified))
        .filter((model): model is GatewayModel => Boolean(model))
        .slice(0, 4)
      if (selected.length < 2) return
      await sendCompare(text, selected)
      return
    }
    if (!selectedModel) return
    const userMessage: ChatMessage = { id: randomId(), role: 'user', content: text }
    const assistantId = randomId()
    // Only completed, non-error turns are sent back as history.
    const history = messages
      .filter((message) => !message.pending && !message.error && message.content.trim().length > 0)
      .map((message) => ({ role: message.role, content: message.content }))
    const requestMessages = [...(systemPrompt.trim() ? [{ role: 'system', content: systemPrompt.trim() }] : []), ...history, { role: 'user', content: text }]

    setMessages((prev) => [...prev, userMessage, { id: assistantId, role: 'assistant', content: '', pending: true }])
    setInput('')
    setBusy(true)
    const controller = new AbortController()
    abortRef.current = controller
    const started = performance.now()
    let full = ''
    let usage: UsageLike | null = null

    const patch = (partial: Partial<ChatMessage>) => {
      setMessages((prev) => prev.map((message) => (message.id === assistantId ? { ...message, ...partial } : message)))
    }

    const metaFor = (elapsed: number) => {
      const parts = [formatDuration(elapsed), `${selectedModel.providerName} · ${selectedModel.id}`]
      if (usage && usage.total) {
        const cache = (usage.prompt || 0) > 0 ? ` · 缓存命中 ${formatCacheHitRate(usage.cached, usage.prompt)}` : ''
        parts.push(`${formatTokens(usage.prompt || 0)} 输入 / ${formatTokens(usage.completion || 0)} 输出 · ${formatTokens(usage.total)} tokens${cache}`)
      }
      return parts.join(' · ')
    }

    const handleStreamEvent = (rawEvent: string) => {
      const dataLines = rawEvent
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
      if (dataLines.length === 0) return
      const payload = dataLines.join('\n').trim()
      if (!payload || payload === '[DONE]') return
      let chunk: any
      try {
        chunk = JSON.parse(payload)
      } catch {
        return
      }
      if (chunk?.usage) usage = extractUsage(chunk.usage) || usage
      if (Array.isArray(chunk?.choices)) {
        for (const choice of chunk.choices) {
          const delta = choice?.delta
          const piece = typeof delta?.content === 'string' ? delta.content : ''
          if (piece) {
            full += piece
            patch({ content: full })
          }
        }
      }
    }

    try {
      const res = await fetch('/api/gateway/chat', {
        method: 'POST',
        headers: playgroundChatHeaders(),
        body: JSON.stringify({ model: modelValue, messages: requestMessages, stream }),
        signal: controller.signal
      })

      if (!res.ok) throw new Error(await playgroundChatError(res))

      if (stream) {
        if (!res.body) throw new Error('当前浏览器不支持读取流式响应')
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let match = /\r?\n\r?\n/.exec(buffer)
          while (match) {
            const rawEvent = buffer.slice(0, match.index)
            buffer = buffer.slice(match.index + match[0].length)
            handleStreamEvent(rawEvent)
            match = /\r?\n\r?\n/.exec(buffer)
          }
        }
        buffer += decoder.decode()
        if (buffer.trim()) handleStreamEvent(buffer)
        const elapsed = Math.round(performance.now() - started)
        patch({
          pending: false,
          content: full || '（模型没有返回文本内容）',
          meta: metaFor(elapsed)
        })
      } else {
        const data = await res.json()
        usage = extractUsage(data?.usage) || usage
        const content = data?.choices?.[0]?.message?.content
        full = typeof content === 'string' ? content : ''
        const elapsed = Math.round(performance.now() - started)
        patch({
          pending: false,
          content: full || '（模型没有返回文本内容）',
          meta: metaFor(elapsed)
        })
      }
    } catch (error: any) {
      const elapsed = Math.round(performance.now() - started)
      if (error?.name === 'AbortError') {
        patch({
          pending: false,
          content: full || '已停止生成',
          meta: `已手动停止 · ${formatDuration(elapsed)}`
        })
      } else {
        patch({
          pending: false,
          error: errorMessage(error),
          meta: formatDuration(elapsed)
        })
      }
    } finally {
      abortRef.current = null
      setBusy(false)
      onFinished()
    }
  }

  const handleSubmit = (event?: FormEvent) => {
    event?.preventDefault()
    void send()
  }

  return (
    <Card>
      <SectionTitle
        icon={<Sparkles className="h-4 w-4" />}
        title="Playground"
        subtitle={
          mode === 'compare'
            ? '选择 2-4 个模型，同一提示词并行发送并排对比回复速度、Token 用量与内容；每轮独立请求（携带系统提示词），同样写入日志与累计用量。'
            : '直接通过网关内部接口测试对话，无需填写密钥；每次请求同样会记入日志并累计 Token。可切换到「多模型对比」并排比较多个模型。'
        }
        actions={
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            {models.length >= 2 && (
              <Segmented<PlaygroundMode>
                size="sm"
                value={mode}
                onChange={(next) => {
                  if (next === 'compare') {
                    const initial = models
                      .map((model) => model.qualified)
                      .filter((qualified) => compareModels.includes(qualified))
                    if (initial.length < 2) {
                      setCompareModels(models.slice(0, 2).map((model) => model.qualified))
                    }
                  }
                  setMode(next)
                }}
                options={[
                  { value: 'single', label: '单模型', icon: <Sparkles className="h-3 w-3" /> },
                  { value: 'compare', label: '多模型对比', icon: <Zap className="h-3 w-3" /> }
                ]}
              />
            )}
            <Button
              variant="ghost"
              size="sm"
              icon={<Trash2 className="h-3.5 w-3.5" />}
              onClick={clearConversation}
              disabled={busy || (mode === 'compare' ? compareRounds.length === 0 : messages.length === 0)}
            >
              清空对话
            </Button>
          </div>
        }
      />

      {!gatewayEnabled && (
        <Notice tone="warn" className="mt-3.5">
          网关目前处于停用状态，Playground 仍可用于本地测试；启停开关只影响外部 <code className="font-mono">/v1/*</code> 请求。
        </Notice>
      )}

      {models.length === 0 ? (
        <EmptyState
          compact
          className="mt-4"
          icon={<Sparkles className="h-5 w-5" />}
          title={hasNonChatModels ? '当前没有可用于对话的模型' : '还没有可以测试的模型'}
          description={
            hasNonChatModels
              ? '当前对外显示的模型均为非对话模型（向量嵌入、重排序、图像生成或语音）。请到「模型服务」点击闪电按钮测试，或使用对应的 /v1/embeddings、/v1/rerank、/v1/images/generations、/v1/audio/* 接口调用。'
              : '请先在「模型服务」中打开模型的「对外显示」开关，或前往「模型路由组」创建模型路由组，然后回到这里发送消息。'
          }
        >
          <Button variant="primary" size="sm" onClick={onOpenProviders}>
            前往模型服务
          </Button>
          <Button variant="secondary" size="sm" onClick={onOpenModelGroups}>
            前往模型路由组
          </Button>
        </EmptyState>
      ) : (
        <>
          {mode === 'single' ? (
            <div className="mt-4 flex flex-col gap-3 lg:flex-row lg:items-end">
              <div className="min-w-0 flex-1">
                <label htmlFor="playground-model" className="mb-1.5 block text-[13px] font-medium text-ink">
                  模型
                </label>
                <Select
                  id="playground-model"
                  value={modelValue}
                  onChange={(event) => onModelChange(event.target.value)}
                  disabled={busy}
                  aria-label="选择模型"
                >
                  {models.map((model) => (
                    <option key={model.qualified} value={model.qualified}>
                      {model.providerName} · {model.id}
                      {model.shared ? '（同名，使用限定 ID）' : ''}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="min-w-0 flex-1">
                <label htmlFor="playground-system" className="mb-1.5 block text-[13px] font-medium text-ink">
                  系统提示词 <span className="font-normal text-ink-3">（可选）</span>
                </label>
                <Input
                  id="playground-system"
                  value={systemPrompt}
                  onChange={(event) => setSystemPrompt(event.target.value)}
                  placeholder="例如：你是一个简洁、准确的中文助手"
                  disabled={busy}
                  maxLength={2000}
                />
              </div>
              <div className="flex h-10 shrink-0 items-center gap-2.5 rounded-lg border border-line bg-surface-2 px-3">
                <span className="text-[13px] font-medium text-ink">流式输出</span>
                <Switch checked={stream} onChange={setStream} disabled={busy} label="流式输出" />
              </div>
            </div>
          ) : (
            <div className="mt-4 space-y-3">
              <div>
                <div className="mb-1.5 flex flex-wrap items-center gap-x-2 text-[13px] font-medium text-ink">
                  对比模型
                  <span className="text-[11px] font-normal text-ink-3">
                    已选 {compareModels.length} 个（最少 2 个、最多 4 个），点击切换；同一提示词并行发送
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {models.map((model) => {
                    const active = compareModels.includes(model.qualified)
                    const atLimit = !active && compareModels.length >= 4
                    const atMinimum = active && compareModels.length <= 2
                    return (
                      <button
                        key={model.qualified}
                        type="button"
                        onClick={() => toggleCompareModel(model.qualified)}
                        disabled={busy || atLimit}
                        aria-pressed={active}
                        title={atLimit ? '最多选择 4 个模型' : atMinimum ? '至少保留 2 个模型，可先增加其他模型后再取消' : undefined}
                        className={cn(
                          'inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed',
                          active
                            ? 'border-brand/40 bg-brand-soft text-brand'
                            : 'border-line bg-surface text-ink-2 hover:border-brand/40 hover:bg-brand-soft/60 hover:text-brand',
                          atLimit && 'opacity-55'
                        )}
                      >
                        <span
                          className={cn(
                            'flex h-3.5 w-3.5 items-center justify-center rounded-full border',
                            active ? 'border-brand bg-brand text-white dark:text-[#2a0c11]' : 'border-line-strong'
                          )}
                        >
                          {active && <CircleCheck className="h-3 w-3" />}
                        </span>
                        {model.providerName} · {model.id}
                        {model.shared ? '（限定）' : ''}
                      </button>
                    )
                  })}
                </div>
              </div>
              <div>
                <label htmlFor="playground-system" className="mb-1.5 block text-[13px] font-medium text-ink">
                  系统提示词 <span className="font-normal text-ink-3">（可选，发送给所有对比模型）</span>
                </label>
                <Input
                  id="playground-system"
                  value={systemPrompt}
                  onChange={(event) => setSystemPrompt(event.target.value)}
                  placeholder="例如：你是一个简洁、准确的中文助手"
                  disabled={busy}
                  maxLength={2000}
                />
              </div>
            </div>
          )}

          <div className="mt-4 overflow-hidden rounded-2xl border border-line bg-surface-2/40">
            <div
              ref={scrollRef}
              className={cn(
                'scroll-area min-h-[280px] space-y-4 overflow-y-auto p-4 sm:p-5',
                mode === 'compare' ? 'max-h-[min(60vh,580px)]' : 'h-[min(48vh,420px)]'
              )}
              aria-live="polite"
            >
              {mode === 'single' ? (
                messages.length === 0 ? (
                  <div className="flex h-full flex-col items-center justify-center text-center">
                    <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-brand-soft text-brand">
                      <Sparkles className="h-6 w-6" />
                    </span>
                    <div className="mt-3 text-sm font-semibold text-ink">开始一段测试对话</div>
                    <p className="mt-1 max-w-md text-[13px] leading-relaxed text-ink-2">
                      当前模型：<span className="font-medium text-ink">{selectedModel?.providerName} · {selectedModel?.id}</span>
                      <br />
                      输入消息，或从下面的示例开始。
                    </p>
                    <div className="mt-4 flex flex-wrap justify-center gap-2">
                      {STARTERS.map((starter) => (
                        <button
                          key={starter}
                          type="button"
                          onClick={() => {
                            setInput(starter)
                            inputRef.current?.focus()
                          }}
                          className="rounded-full border border-line bg-surface px-3 py-1.5 text-xs text-ink-2 shadow-xs transition-colors hover:border-brand/40 hover:bg-brand-soft hover:text-brand"
                        >
                          {starter}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  messages.map((message) => <ChatBubble key={message.id} message={message} />)
                )
              ) : compareRounds.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center text-center">
                  <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-warn-soft text-warn">
                    <Zap className="h-6 w-6" />
                  </span>
                  <div className="mt-3 text-sm font-semibold text-ink">多模型并行对比</div>
                  <p className="mt-1 max-w-lg text-[13px] leading-relaxed text-ink-2">
                    已选 {compareModels.length} 个模型：
                    <span className="font-medium text-ink">
                      {compareModels
                        .map((qualified) => {
                          const model = models.find((item) => item.qualified === qualified)
                          return model ? `${model.providerName} · ${model.id}` : qualified
                        })
                        .join('、')}
                    </span>
                    <br />
                    输入提示词后同时发送，每个模型独立流式回复并显示耗时、Token 与错误信息。
                  </p>
                  <div className="mt-4 flex flex-wrap justify-center gap-2">
                    {STARTERS.map((starter) => (
                      <button
                        key={starter}
                        type="button"
                        onClick={() => {
                          setInput(starter)
                          inputRef.current?.focus()
                        }}
                        className="rounded-full border border-line bg-surface px-3 py-1.5 text-xs text-ink-2 shadow-xs transition-colors hover:border-brand/40 hover:bg-brand-soft hover:text-brand"
                      >
                        {starter}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                compareRounds.map((round) => (
                  <div key={round.id} className="space-y-3">
                    <div className="flex justify-end">
                      <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-brand px-3.5 py-2.5 text-[13.5px] leading-relaxed text-white shadow-xs dark:text-[#2a0c11]">
                        {round.prompt}
                      </div>
                    </div>
                    <div className="overflow-x-auto pb-1">
                      <div
                        className="grid grid-cols-1 gap-3"
                        style={{ gridTemplateColumns: `repeat(${round.models.length}, minmax(250px, 1fr))` }}
                      >
                        {round.models.map((qualified) => (
                          <CompareColumn
                            key={qualified}
                            model={models.find((item) => item.qualified === qualified)}
                            qualified={qualified}
                            result={round.results[qualified] || { pending: true, content: '' }}
                          />
                        ))}
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>

            <form onSubmit={handleSubmit} className="border-t border-line bg-surface p-3 sm:p-4">
              <div className="flex items-end gap-2">
                <textarea
                  ref={inputRef}
                  value={input}
                  onChange={(event) => setInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                      event.preventDefault()
                      if (!busy && input.trim()) void send()
                    }
                  }}
                  rows={2}
                  placeholder={
                    busy
                      ? mode === 'compare'
                        ? '正在等待对比模型回复…'
                        : '正在生成回复…'
                      : mode === 'compare'
                        ? '输入提示词，Enter 同时发送给所选模型，Shift + Enter 换行'
                        : '输入消息，Enter 发送，Shift + Enter 换行'
                  }
                  disabled={busy}
                  className="min-h-[52px] flex-1 resize-none rounded-xl border border-line-strong bg-surface px-3.5 py-2.5 text-sm leading-relaxed text-ink shadow-xs transition-[border-color,box-shadow] placeholder:text-ink-3 focus:border-brand focus:outline-none focus:ring-2 focus:ring-brand/20 disabled:cursor-not-allowed disabled:opacity-60"
                />
                {busy ? (
                  <Button variant="secondary" size="md" icon={<CircleSlash className="h-4 w-4" />} onClick={stop} className="h-[52px]">
                    停止
                  </Button>
                ) : (
                  <Button
                    type="submit"
                    variant="primary"
                    size="md"
                    icon={mode === 'compare' ? <Zap className="h-4 w-4" /> : <Send className="h-4 w-4" />}
                    disabled={!input.trim() || (mode === 'single' ? !selectedModel : compareModels.length < 2)}
                    className="h-[52px]"
                  >
                    {mode === 'compare' ? '并行对比' : '发送'}
                  </Button>
                )}
              </div>
              <div className="mt-2 flex flex-wrap items-center justify-between gap-1 text-[11px] text-ink-3">
                <span>
                  {mode === 'compare'
                    ? '每个模型独立请求、不共享历史上下文；请留意模型可能产生不准确的内容。'
                    : '回复由所选模型的上游服务生成，请留意模型可能产生不准确的内容。'}
                </span>
                <span>{mode === 'compare' ? `多模型并行 · ${compareModels.length} 个模型 · 流式（SSE）` : stream ? '流式（SSE）' : '非流式'}</span>
              </div>
            </form>
          </div>
        </>
      )}
    </Card>
  )
}

function CompareColumn({
  model,
  qualified,
  result
}: {
  model?: GatewayModel
  qualified: string
  result: CompareResult
}) {
  return (
    <div className="flex min-w-0 flex-col rounded-2xl border border-line bg-surface shadow-xs">
      <div className="flex items-center gap-2 border-b border-line px-3 py-2">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand">
          <Sparkles className="h-3.5 w-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[12px] font-semibold text-ink" title={model ? `${model.providerName} · ${model.id}` : qualified}>
            {model ? model.providerName : '模型'} · {model ? model.id : qualified}
          </div>
          <div className="truncate font-mono text-[10.5px] text-ink-3">{qualified}</div>
        </div>
        {result.pending ? (
          <Badge tone="brand">生成中</Badge>
        ) : result.error ? (
          <Badge tone="err">失败</Badge>
        ) : (
          <Badge tone="ok">完成</Badge>
        )}
      </div>
      <div className="flex-1 p-3">
        <div
          className={cn(
            'rounded-xl border px-3 py-2.5 text-[13px] leading-relaxed',
            result.error ? 'border-err/25 bg-err-soft text-err' : 'border-line bg-surface-2/50 text-ink'
          )}
        >
          {result.content && <div className="whitespace-pre-wrap break-words">{result.content}</div>}
          {result.pending && !result.content && (
            <div className="flex items-center gap-1.5 py-0.5" aria-label="正在等待模型回复">
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-ink-3 [animation-delay:-0.3s]" />
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-ink-3 [animation-delay:-0.15s]" />
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-ink-3" />
            </div>
          )}
          {result.pending && result.content && <span className="ml-0.5 inline-block h-4 w-1.5 animate-blink rounded-xs bg-brand align-middle" />}
          {result.error && (
            <div className={cn('flex items-start gap-1.5 text-[12.5px]', result.content && 'mt-2 border-t border-err/20 pt-2')}>
              <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="break-words">{result.error}</span>
            </div>
          )}
        </div>
        {result.meta && <div className="mt-1.5 px-0.5 text-[11px] leading-relaxed text-ink-3">{result.meta}</div>}
      </div>
    </div>
  )
}

function ChatBubble({ message }: { message: ChatMessage }) {
  const isUser = message.role === 'user'
  if (isUser) {
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-brand px-3.5 py-2.5 text-[13.5px] leading-relaxed text-white shadow-xs dark:text-[#2a0c11]">
          {message.content}
        </div>
      </div>
    )
  }
  return (
    <div className="flex items-start gap-2.5">
      <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand">
        <Sparkles className="h-3.5 w-3.5" />
      </span>
      <div className="min-w-0 max-w-[88%]">
        <div
          className={cn(
            'rounded-2xl rounded-tl-md border px-3.5 py-2.5 text-[13.5px] leading-relaxed shadow-xs',
            message.error ? 'border-err/25 bg-err-soft text-err' : 'border-line bg-surface text-ink'
          )}
        >
          {message.content && <div className="whitespace-pre-wrap break-words">{message.content}</div>}
          {message.pending && !message.content && (
            <div className="flex items-center gap-1.5 py-0.5" aria-label="正在生成回复">
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-ink-3 [animation-delay:-0.3s]" />
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-ink-3 [animation-delay:-0.15s]" />
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-ink-3" />
            </div>
          )}
          {message.pending && message.content && <span className="ml-0.5 inline-block h-4 w-1.5 animate-blink rounded-xs bg-brand align-middle" />}
          {message.error && (
            <div className={cn('flex items-start gap-1.5 text-[13px]', message.content && 'mt-2 border-t border-err/20 pt-2')}>
              <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="break-words">{message.error}</span>
            </div>
          )}
        </div>
        {message.meta && <div className="mt-1 px-1 text-[11px] text-ink-3">{message.meta}</div>}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------

function LogsPanel({ logs, onRequestClear }: { logs: GatewayLog[]; onRequestClear: () => void }) {
  const [filter, setFilter] = useState<LogFilter>('all')
  const [search, setSearch] = useState('')

  const counts = useMemo(
    () => ({
      all: logs.length,
      success: logs.filter((log) => log.status === 'success').length,
      error: logs.filter((log) => log.status === 'error').length
    }),
    [logs]
  )

  const filtered = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    return logs.filter((log) => {
      if (filter !== 'all' && log.status !== filter) return false
      if (!keyword) return true
      return [log.modelRequested, log.modelResolved || '', log.providerName || '', log.keyName, log.error || '', log.preview || ''].some((text) =>
        text.toLowerCase().includes(keyword)
      )
    })
  }, [logs, filter, search])

  return (
    <Card padded={false} className="overflow-hidden">
      <div className="p-5 pb-4">
        <SectionTitle
          icon={<History className="h-4 w-4" />}
          title={`请求日志（${logs.length}）`}
          subtitle="记录通过 /v1 与 Playground 发出的对话请求，按时间倒序显示，最多保留最近 500 条。"
          actions={
            <Button
              variant="danger-ghost"
              size="sm"
              icon={<Trash2 className="h-3.5 w-3.5" />}
              onClick={onRequestClear}
              disabled={logs.length === 0}
            >
              清空日志
            </Button>
          }
        />
        <div className="mt-4 flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
          <Segmented<LogFilter>
            size="sm"
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'all', label: '全部', count: counts.all },
              { value: 'success', label: '成功', count: counts.success },
              { value: 'error', label: '失败', count: counts.error }
            ]}
          />
          <div className="relative sm:w-72">
            <Input
              inputSize="sm"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索模型、密钥、预览或错误…"
              aria-label="搜索请求日志"
              className="pl-3"
            />
          </div>
        </div>
      </div>

      {logs.length === 0 ? (
        <div className="px-5 pb-6 sm:px-6">
          <EmptyState
            compact
            icon={<Activity className="h-5 w-5" />}
            title="还没有请求记录"
            description="在 Playground 中发送一条消息，或使用网关密钥调用 /v1/chat/completions，请求摘要会出现在这里。"
          />
        </div>
      ) : filtered.length === 0 ? (
        <div className="border-t border-line px-5 py-10 text-center text-[13px] text-ink-2">
          没有符合筛选条件的日志。
          <button
            type="button"
            onClick={() => {
              setFilter('all')
              setSearch('')
            }}
            className="ml-1 font-medium text-brand hover:underline"
          >
            清除筛选
          </button>
        </div>
      ) : (
        <div className="scroll-area max-h-[min(62vh,640px)] overflow-auto border-t border-line">
          <table className="w-full min-w-[960px] border-collapse text-left text-xs">
            <thead className="sticky top-0 z-10 bg-surface-2 text-[11px] uppercase tracking-wide text-ink-3">
              <tr className="border-b border-line">
                <th className="whitespace-nowrap px-4 py-2.5 font-semibold">时间</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-semibold">状态</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-semibold">模型 / 提供商</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-semibold">密钥</th>
                <th className="whitespace-nowrap px-3 py-2.5 font-semibold">模式</th>
                <th className="whitespace-nowrap px-3 py-2.5 text-right font-semibold">耗时</th>
                <th className="whitespace-nowrap px-3 py-2.5 text-right font-semibold">Tokens</th>
                <th className="px-4 py-2.5 font-semibold">预览 / 错误</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {filtered.map((log) => (
                <tr key={log.id} className="align-top transition-colors hover:bg-surface-2/70">
                  <td className="whitespace-nowrap px-4 py-3 font-mono text-[11.5px] text-ink-2" title={new Date(log.ts).toLocaleString('zh-CN')}>
                    {formatTime(log.ts)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-3">
                    <Badge tone={log.status === 'success' ? 'ok' : 'err'} icon={log.status === 'success' ? <CircleCheck className="h-3 w-3" /> : <CircleAlert className="h-3 w-3" />}>
                      {log.status === 'success' ? '成功' : '失败'} · {log.httpStatus}
                    </Badge>
                  </td>
                  <td className="px-3 py-3">
                    <div className="max-w-[230px] break-all font-mono text-[11.5px] font-medium text-ink">{log.modelRequested || '-'}</div>
                    <div className="mt-0.5 flex max-w-[260px] flex-wrap items-center gap-1 text-[11px] text-ink-3" title={log.providerName || ''}>
                      <span className="truncate">
                        {log.providerName || '—'}
                        {log.protocol ? ` · ${log.protocol}` : ''}
                      </span>
                      {log.modelGroup && <span className="rounded bg-brand-soft px-1 py-0.5 text-[10px] text-brand">模型路由组 {log.modelGroup.name}</span>}
                      {log.modelGroup?.failoverUsed && (
                        <span className="rounded bg-warn-soft px-1 py-0.5 text-[10px] text-warn">故障转移{log.modelGroup.failoverCount > 0 ? ` ×${log.modelGroup.failoverCount}` : ''}</span>
                      )}
                      {log.alias && <span className="rounded bg-brand-soft px-1 py-0.5 text-[10px] text-brand">别名 {log.alias}</span>}
                      {log.fallbackUsed && !log.modelGroup && <span className="rounded bg-warn-soft px-1 py-0.5 text-[10px] text-warn">回退</span>}
                      {log.attempts && log.attempts > 1 && !log.fallbackUsed && !log.modelGroup && (
                        <span className="rounded bg-surface-3 px-1 py-0.5 text-[10px] text-ink-3">重试 ×{log.attempts}</span>
                      )}
                      {log.modelGroup && log.modelGroup.selectedMember && (
                        <span className="w-full truncate font-mono text-[10px] text-ink-3" title={log.modelGroup.selectedMember}>
                          实际成员 {log.modelGroup.selectedMember}
                        </span>
                      )}
                    </div>
                    {log.modelGroup?.attempts && log.modelGroup.attempts.length > 0 && (
                      <details className="mt-1 max-w-[280px]">
                        <summary className="cursor-pointer select-none text-[10.5px] text-ink-3 hover:text-brand">尝试明细（{log.modelGroup.attempts.length}）</summary>
                        <ul className="mt-1 space-y-1 rounded-lg border border-line bg-surface-2/60 px-2 py-1.5">
                          {log.modelGroup.attempts.map((attempt, index) => (
                            <li key={index} className="text-[10.5px] leading-relaxed text-ink-3">
                              <div className="flex flex-wrap items-center gap-1">
                                <span className="break-all font-mono text-ink-2">{attempt.model}</span>
                                <span
                                  className={cn(
                                    'rounded px-1 py-0.5 text-[9.5px] font-medium',
                                    attempt.status === 'success'
                                      ? 'bg-ok-soft text-ok'
                                      : attempt.status === 'skipped'
                                        ? 'bg-surface-3 text-ink-3'
                                        : 'bg-err-soft text-err'
                                  )}
                                >
                                  {attempt.status === 'success' ? '成功' : attempt.status === 'skipped' ? '跳过' : attempt.status === 'timeout' ? '超时' : '失败'}
                                  {attempt.attempt ? ` #${attempt.attempt}` : ''}
                                  {attempt.httpStatus ? ` · ${attempt.httpStatus}` : ''}
                                </span>
                                <span>{formatDuration(attempt.durationMs)}</span>
                                {attempt.reason && <span className="font-mono">{attempt.reason}</span>}
                              </div>
                              {attempt.error && <div className="break-words text-err/90">{truncate(attempt.error, 120)}</div>}
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-3 py-3 text-[11.5px] text-ink-2">{log.keyName || '—'}</td>
                  <td className="whitespace-nowrap px-3 py-3">
                    <div className="flex items-center gap-1.5">
                      <Badge tone={log.api === 'anthropic' ? 'brand' : log.api === 'responses' ? 'info' : 'neutral'}>
                        {log.api === 'anthropic' ? 'Anthropic' : log.api === 'responses' ? 'Responses' : 'OpenAI'}
                      </Badge>
                      <Badge tone={log.stream ? 'info' : 'neutral'}>{log.stream ? '流式' : '非流式'}</Badge>
                    </div>
                  </td>
                  <td className="whitespace-nowrap px-3 py-3 text-right font-mono text-[11.5px] text-ink-2">{formatDuration(log.durationMs)}</td>
                  <td
                    className="whitespace-nowrap px-3 py-3 text-right font-mono text-[11.5px] text-ink-2"
                    title={`输入 ${formatTokens(log.promptTokens)} / 输出 ${formatTokens(log.completionTokens)} / 合计 ${formatTokens(log.totalTokens)}${(log.promptTokens || 0) > 0 ? ` / 缓存命中 ${formatCacheHitRate(log.cachedTokens, log.promptTokens)}` : ''}（${formatNumber(log.promptTokens)} 输入 · ${formatNumber(log.completionTokens)} 输出 · ${formatNumber(log.cachedTokens || 0)} 缓存命中 tokens）`}
                  >
                    {log.totalTokens ? formatTokens(log.totalTokens) : '—'}
                  </td>
                  <td className="max-w-[280px] px-4 py-3">
                    {log.error ? (
                      <div className="break-words text-[11.5px] leading-relaxed text-err" title={log.error}>
                        {truncate(log.error, 90)}
                      </div>
                    ) : log.preview ? (
                      <div className="break-words text-[11.5px] leading-relaxed text-ink-2" title={log.preview}>
                        {truncate(log.preview, 90)}
                      </div>
                    ) : (
                      <span className="text-ink-3">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {logs.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-1 border-t border-line bg-surface-2/50 px-4 py-2.5 text-[11px] text-ink-3">
          <span>
            显示 {filtered.length} / {logs.length} 条日志
          </span>
          <span className="inline-flex items-center gap-1">
            <Clock className="h-3 w-3" /> 时间为浏览器本地时区
          </span>
        </div>
      )}
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Key modals
// ---------------------------------------------------------------------------

function CreateKeyModal({
  open,
  name,
  onNameChange,
  error,
  submitting,
  onClose,
  onSubmit
}: {
  open: boolean
  name: string
  onNameChange: (value: string) => void
  error: string
  submitting: boolean
  onClose: () => void
  onSubmit: () => void
}) {
  return (
    <Modal
      open={open}
      onClose={() => {
        if (!submitting) onClose()
      }}
      size="sm"
      title="创建网关密钥"
      description="密钥用于调用 OpenAI 兼容、Anthropic 兼容与 MCP 接口。创建后可在密钥列表中随时复制或轮转。"
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
          <KeyRound className="h-4.5 w-4.5" />
        </span>
      }
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={onClose} disabled={submitting}>
            取消
          </Button>
          <Button variant="primary" size="sm" onClick={onSubmit} loading={submitting} icon={<Plus className="h-4 w-4" />}>
            创建密钥
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="密钥名称" hint="用于区分调用来源，例如「我的笔记本」「团队共享」「测试脚本」。留空会自动生成名称。">
          <Input
            value={name}
            onChange={(event) => onNameChange(event.target.value)}
            placeholder={`密钥 ${new Date().toLocaleDateString('zh-CN')}`}
            maxLength={60}
            autoFocus
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !submitting) onSubmit()
            }}
          />
        </Field>
        {error && <Notice tone="err">{error}</Notice>}
      </div>
    </Modal>
  )
}

function CreatedKeyModal({
  created,
  title = '网关密钥已创建',
  onClose
}: {
  created: CreatedKey | null
  title?: string
  onClose: () => void
}) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    setCopied(false)
  }, [created?.key])
  if (!created) return null
  const handleCopy = async () => {
    const ok = await copyText(created.key)
    if (!ok) return
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1800)
  }
  return (
    <Modal
      open
      onClose={onClose}
      size="md"
      title={title}
      description={
        <>
          密钥「{created.keyInfo.name}」已生效。请复制并更新到使用该密钥的客户端；之后也可以在密钥列表中随时复制或轮转。
        </>
      }
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-ok-soft text-ok">
          <CircleCheck className="h-4.5 w-4.5" />
        </span>
      }
      footer={
        <Button variant="primary" size="sm" onClick={onClose}>
          我已保存，关闭
        </Button>
      }
    >
      <div className="space-y-3.5">
        <div className="rounded-xl border border-brand/25 bg-brand-soft/60 p-3.5">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-ink-3">完整密钥</span>
            <Badge tone="brand">{created.keyInfo.prefix}…</Badge>
          </div>
          <code className="block select-all break-all rounded-lg border border-line bg-surface px-3 py-2.5 font-mono text-[12.5px] leading-relaxed text-ink">{created.key}</code>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" size="sm" onClick={handleCopy} icon={copied ? <CircleCheck className="h-4 w-4" /> : <KeyRound className="h-4 w-4" />}>
            {copied ? '已复制到剪贴板' : '复制密钥'}
          </Button>
          <span className="text-xs text-ink-3">也可以直接选中上方文本复制。</span>
        </div>
        <Notice tone="warn">
          请通过安全渠道保存或分享此密钥。服务端使用 AES-256-GCM 加密保存密钥密文，仅持有管理员令牌的管理界面可复制或轮转。
        </Notice>
      </div>
    </Modal>
  )
}
