import { useRefreshOnRouteActive } from '../hooks/useRefreshOnRouteActive'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Check,
  CircleAlert,
  Copy,
  Gauge,
  KeyRound,
  Plug,
  Plus,
  RefreshCw,
  Save,
  Search,
  Settings2,
  ShieldCheck,
  Trash2,
  Wrench
} from 'lucide-react'
import type { GatewayKeyInfo, GatewayState, McpGatewayState, McpKeyAccess, McpServerView } from '../../shared/types'
import { api, errorMessage } from '../api'
import { cn, copyText, formatNumber, formatTime, formatTokens, relativeTime } from '../utils'
import {
  Badge,
  Button,
  Card,
  ConfirmModal,
  CopyButton,
  Disclosure,
  Dot,
  Drawer,
  EmptyState,
  Field,
  Input,
  Modal,
  Notice,
  PageHeader,
  PageState,
  Select,
  Spinner,
  StatCard,
  Switch,
  Tabs,
  useToast
} from '../components/ui'

interface CreatedKey {
  key: string
  keyInfo: GatewayKeyInfo
}

function mcpAccessSummary(key: GatewayKeyInfo): { label: string; restricted: boolean } {
  if (key.mcpAccess === 'none') return { label: '禁止 MCP', restricted: true }
  if (Array.isArray(key.mcpAccess)) return { label: `指定 ${key.mcpAccess.length} 个服务器`, restricted: true }
  return { label: '全部 MCP 服务器', restricted: false }
}

function quotaSummary(key: GatewayKeyInfo): string {
  const parts: string[] = []
  if (key.limits?.dailyRequests) {
    parts.push(`日 ${formatNumber(key.quotaUsage?.dayRequests || 0)}/${formatNumber(key.limits.dailyRequests)} 次`)
  }
  if (key.limits?.monthlyTokens) {
    parts.push(`月 ${formatTokens(key.quotaUsage?.monthTokens || 0)}/${formatTokens(key.limits.monthlyTokens)}`)
  }
  return parts.length > 0 ? parts.join(' · ') : '配额不限'
}

/**
 * Unified Gateway Keys & Permissions page:
 * consolidates key lifecycle (create / rename / enable / delete), per-key /v1 quotas
 * (daily requests & monthly tokens), and MCP gateway server/tool allowlists in one place.
 */
export function KeysPage({ onOpenGateway, onOpenMcp }: { onOpenGateway: () => void; onOpenMcp: () => void }) {
  const { toast } = useToast()
  const [gateway, setGateway] = useState<GatewayState | null>(null)
  const [mcpGateway, setMcpGateway] = useState<McpGatewayState | null>(null)
  const [mcpServers, setMcpServers] = useState<McpServerView[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [search, setSearch] = useState('')
  const [busyKeyId, setBusyKeyId] = useState('')
  const [copyingKeyId, setCopyingKeyId] = useState('')

  // Create key modal state
  const [createOpen, setCreateOpen] = useState(false)
  const [newKeyName, setNewKeyName] = useState('')
  const [newKeyMcpMode, setNewKeyMcpMode] = useState<'all' | 'none'>('all')
  const [creatingKey, setCreatingKey] = useState(false)
  const [createError, setCreateError] = useState('')
  const [createdKey, setCreatedKey] = useState<CreatedKey | null>(null)

  // Config drawer & delete confirmation
  const [editingKeyId, setEditingKeyId] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<GatewayKeyInfo | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [rotateTarget, setRotateTarget] = useState<GatewayKeyInfo | null>(null)
  const [rotatingKey, setRotatingKey] = useState(false)
  const [rotatedKey, setRotatedKey] = useState<CreatedKey | null>(null)

  const load = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true)
      setLoadError('')
    }
    try {
      const [gatewayRes, mcpGatewayRes, mcpServersRes] = await Promise.all([
        api.getGateway(),
        api.getMcpGateway().catch(() => null),
        api.listMcpServers().catch(() => ({ servers: [] as McpServerView[] }))
      ])
      setGateway(gatewayRes)
      if (mcpGatewayRes) setMcpGateway(mcpGatewayRes)
      setMcpServers(mcpServersRes.servers)
    } catch (error) {
      if (!silent) setLoadError(errorMessage(error))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useRefreshOnRouteActive('keys', () => {
    void load(true)
  })

  const keys = gateway?.keys || []

  const filteredKeys = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    if (!keyword) return keys
    return keys.filter((key) =>
      [key.name, key.prefix, key.id].some((text) => text.toLowerCase().includes(keyword))
    )
  }, [keys, search])

  const editingKey = useMemo(
    () => (editingKeyId ? keys.find((key) => key.id === editingKeyId) || null : null),
    [keys, editingKeyId]
  )

  const stats = useMemo(() => {
    const enabled = keys.filter((k) => k.enabled).length
    const withQuota = keys.filter((k) => Boolean(k.limits)).length
    const mcpRestricted = keys.filter(
      (k) => k.mcpAccess !== 'all' || Array.isArray(k.mcpTools)
    ).length
    return { total: keys.length, enabled, withQuota, mcpRestricted }
  }, [keys])

  const applyUpdatedKey = useCallback((updated: GatewayKeyInfo) => {
    setGateway((prev) =>
      prev ? { ...prev, keys: prev.keys.map((item) => (item.id === updated.id ? updated : item)) } : prev
    )
    setMcpGateway((prev) =>
      prev ? { ...prev, keys: prev.keys.map((item) => (item.id === updated.id ? updated : item)) } : prev
    )
  }, [])

  const openCreate = () => {
    setNewKeyName('')
    setNewKeyMcpMode('all')
    setCreateError('')
    setCreatedKey(null)
    setCreateOpen(true)
  }

  const closeCreate = () => {
    if (creatingKey) return
    setCreateOpen(false)
    setCreatedKey(null)
    setCreateError('')
  }

  const handleCreate = async () => {
    setCreatingKey(true)
    setCreateError('')
    try {
      const res = await api.createGatewayKey(newKeyName.trim(), newKeyMcpMode)
      setCreatedKey(res)
      await load(true)
    } catch (error) {
      setCreateError(errorMessage(error))
    } finally {
      setCreatingKey(false)
    }
  }

  const handleToggleEnabled = async (key: GatewayKeyInfo, next: boolean) => {
    setBusyKeyId(key.id)
    try {
      const res = await api.updateGatewayKey(key.id, { enabled: next })
      applyUpdatedKey(res.keyInfo)
      toast(next ? `已启用密钥「${key.name}」` : `已停用密钥「${key.name}」`)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setBusyKeyId('')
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
      setCopyingKeyId('')
    }
  }

  const handleRotateKey = async () => {
    if (!rotateTarget || rotatingKey) return
    setRotatingKey(true)
    try {
      const res = await api.rotateGatewayKey(rotateTarget.id)
      applyUpdatedKey(res.keyInfo)
      setRotatedKey(res)
      setRotateTarget(null)
      toast(`密钥「${res.keyInfo.name}」已轮转，旧密钥立即失效`)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setRotatingKey(false)
    }
  }

  const handleDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      await api.deleteGatewayKey(deleteTarget.id)
      setGateway((prev) =>
        prev ? { ...prev, keys: prev.keys.filter((item) => item.id !== deleteTarget.id) } : prev
      )
      if (editingKeyId === deleteTarget.id) setEditingKeyId(null)
      toast(`已删除密钥「${deleteTarget.name}」`)
      setDeleteTarget(null)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div>
      <PageHeader
        eyebrow="模型与网关"
        title="密钥与权限"
        description="统一管理网关密钥的启停、/v1 请求与 Token 配额，以及 MCP 聚合网关的服务器与工具权限。"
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
              创建密钥
            </Button>
          </>
        }
      />

      {loading && !gateway ? (
        <PageState kind="loading" message="正在载入网关密钥与权限配置…" />
      ) : loadError && !gateway ? (
        <PageState kind="error" message={loadError} onRetry={() => void load()} />
      ) : gateway ? (
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
            <StatCard
              icon={<KeyRound className="h-4 w-4" />}
              label="密钥总数"
              value={formatNumber(stats.total)}
              unit="个"
              hint="同时用于 /v1 与 /mcp"
            />
            <StatCard
              icon={<ShieldCheck className="h-4 w-4" />}
              label="启用中"
              value={formatNumber(stats.enabled)}
              unit={`/ ${stats.total}`}
              hint={stats.total - stats.enabled > 0 ? `${stats.total - stats.enabled} 个已停用` : '全部处于可用状态'}
              tone={stats.enabled > 0 ? 'ok' : 'neutral'}
            />
            <StatCard
              icon={<Gauge className="h-4 w-4" />}
              label="已设配额"
              value={formatNumber(stats.withQuota)}
              unit="个密钥"
              hint="按日请求数 / 按月 Token 限流"
              tone={stats.withQuota > 0 ? 'brand' : 'neutral'}
            />
            <StatCard
              icon={<Plug className="h-4 w-4" />}
              label="MCP 权限受限"
              value={formatNumber(stats.mcpRestricted)}
              unit="个密钥"
              hint="限定服务器范围或工具白名单"
              tone={stats.mcpRestricted > 0 ? 'info' : 'neutral'}
            />
          </div>

          <Card padded={false} className="overflow-hidden">
            <div className="flex flex-col gap-3 border-b border-line px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-2">
                <h2 className="text-[15px] font-semibold tracking-tight text-ink">网关密钥列表</h2>
                <Badge tone="neutral">{keys.length}</Badge>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {keys.length > 0 && (
                  <div className="relative w-full sm:w-64">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-3" />
                    <Input
                      inputSize="sm"
                      value={search}
                      onChange={(event) => setSearch(event.target.value)}
                      placeholder="搜索密钥名称或前缀…"
                      className="pl-8"
                      aria-label="搜索网关密钥"
                    />
                  </div>
                )}
                <Button variant="secondary" size="sm" onClick={onOpenGateway}>
                  API 网关
                </Button>
                <Button variant="secondary" size="sm" onClick={onOpenMcp}>
                  MCP 服务器
                </Button>
              </div>
            </div>

            {keys.length === 0 ? (
              <div className="p-6">
                <EmptyState
                  icon={<KeyRound className="h-6 w-6" />}
                  title="还没有网关密钥"
                  description="创建一个密钥后，即可在 OpenAI SDK、Claude Code、Cherry Studio 或 MCP 客户端中通过 Bearer Token 接入。"
                >
                  <Button variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} onClick={openCreate}>
                    创建第一个密钥
                  </Button>
                </EmptyState>
              </div>
            ) : filteredKeys.length === 0 ? (
              <div className="px-5 py-12 text-center text-[13px] text-ink-2">
                没有匹配「{search}」的密钥。
                <button type="button" className="ml-1 font-medium text-brand hover:underline" onClick={() => setSearch('')}>
                  清除搜索
                </button>
              </div>
            ) : (
              <ul className="divide-y divide-line">
                {filteredKeys.map((key) => {
                  const busy = busyKeyId === key.id
                  const mcp = mcpAccessSummary(key)
                  const toolWhitelistCount = Array.isArray(key.mcpTools) ? key.mcpTools.length : null
                  return (
                    <li
                      key={key.id}
                      className="flex flex-col gap-3 px-5 py-4 transition-colors hover:bg-surface-2/50 lg:flex-row lg:items-center"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-[14px] font-semibold text-ink">{key.name}</span>
                          <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11.5px] text-ink-2">
                            {key.prefix}••••••
                          </code>
                          <Badge tone={key.enabled ? 'ok' : 'neutral'} icon={<Dot tone={key.enabled ? 'ok' : 'neutral'} />}>
                            {key.enabled ? '启用中' : '已停用'}
                          </Badge>
                        </div>

                        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-2">
                          <span className="tabular-nums">
                            调用 <strong className="font-medium text-ink">{formatNumber(key.requestCount)}</strong> 次
                            <span className="mx-1.5 text-ink-3">·</span>
                            <span className="text-ink-3">{relativeTime(key.lastUsedAt)}</span>
                          </span>
                          {key.rotatedAt && (
                            <span className="text-ink-3">轮转于 {formatTime(key.rotatedAt)}</span>
                          )}
                          <span className="inline-flex items-center gap-1 text-ink-2">
                            <Gauge className="h-3.5 w-3.5 text-ink-3" />
                            <span className={cn(key.limits ? 'font-medium text-ink' : 'text-ink-3')}>{quotaSummary(key)}</span>
                          </span>
                          <span className="inline-flex items-center gap-1 text-ink-2">
                            <Plug className="h-3.5 w-3.5 text-ink-3" />
                            <span className={cn(mcp.restricted ? 'font-medium text-ink' : 'text-ink-3')}>{mcp.label}</span>
                            {toolWhitelistCount !== null && (
                              <span className="rounded bg-info-soft px-1.5 py-px text-[11px] font-medium text-info">
                                仅 {toolWhitelistCount} 个工具
                              </span>
                            )}
                          </span>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-2 self-end lg:self-auto">
                        {busy && <Spinner className="h-3.5 w-3.5" />}
                        <Button
                          variant="secondary"
                          size="sm"
                          icon={<Settings2 className="h-3.5 w-3.5" />}
                          onClick={() => setEditingKeyId(key.id)}
                        >
                          配额与权限
                        </Button>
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
                        <Switch
                          checked={key.enabled}
                          onChange={(next) => void handleToggleEnabled(key, next)}
                          disabled={busy}
                          label={`${key.enabled ? '停用' : '启用'}密钥 ${key.name}`}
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
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </Card>

          <Disclosure title="关于网关密钥、配额重置与安全存储">
            <ul className="list-disc space-y-1.5 pl-4">
              <li>
                调用 <code className="rounded bg-surface-3 px-1 font-mono text-[11.5px]">/v1/*</code> 或{' '}
                <code className="rounded bg-surface-3 px-1 font-mono text-[11.5px]">/mcp</code> 时，将密钥放在{' '}
                <code className="rounded bg-surface-3 px-1 font-mono text-[11.5px]">Authorization: Bearer &lt;密钥&gt;</code> 请求头中。
              </li>
              <li>密钥密文由服务端使用 AES-256-GCM 加密保存，可在列表或 API 网关页随时复制、轮转；旧版本只保存哈希的密钥需先轮转一次才能复制。</li>
              <li>每日请求次数按服务器本地日期重置，每月 Token 按本地月份重置；配额仅作用于 /v1 接口，超限返回 HTTP 429。</li>
            </ul>
          </Disclosure>
        </div>
      ) : null}

      {/* Unified key configuration drawer */}
      <KeyConfigDrawer
        keyInfo={editingKey}
        mcpGateway={mcpGateway}
        mcpServers={mcpServers}
        onClose={() => setEditingKeyId(null)}
        onUpdated={applyUpdatedKey}
        onRequestDelete={(key) => setDeleteTarget(key)}
      />

      {/* Create key modal */}
      <Modal
        open={createOpen && !createdKey}
        onClose={closeCreate}
        size="md"
        title="创建网关密钥"
        description="创建后会立即生成以 csw- 开头的密钥，可在密钥列表中随时复制或轮转。"
        icon={
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
            <KeyRound className="h-4.5 w-4.5" />
          </span>
        }
        footer={
          <>
            <Button variant="secondary" size="sm" onClick={closeCreate} disabled={creatingKey}>
              取消
            </Button>
            <Button variant="primary" size="sm" onClick={() => void handleCreate()} loading={creatingKey} icon={<Plus className="h-4 w-4" />}>
              生成密钥
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <Field label="密钥名称" htmlFor="keys-create-name" hint="用于在列表、日志和用量中辨认用途，留空将自动命名。">
            <Input
              id="keys-create-name"
              value={newKeyName}
              onChange={(event) => setNewKeyName(event.target.value)}
              placeholder="例如：Claude Code / 团队共享 / 个人终端"
              maxLength={60}
              autoFocus
              onKeyDown={(event) => {
                if (event.key === 'Enter') void handleCreate()
              }}
            />
          </Field>
          <Field label="默认 MCP 权限" htmlFor="keys-create-mcp" hint="创建后可随时在「配额与权限」抽屉中细化到指定服务器或工具。">
            <Select
              id="keys-create-mcp"
              value={newKeyMcpMode}
              onChange={(event) => setNewKeyMcpMode(event.target.value as 'all' | 'none')}
            >
              <option value="all">允许访问全部 MCP 服务器</option>
              <option value="none">仅限 /v1 模型接口（禁止 MCP）</option>
            </Select>
          </Field>
          {createError && <Notice tone="err">{createError}</Notice>}
        </div>
      </Modal>

      {/* Created key one-time reveal modal */}
      <Modal
        open={Boolean(createdKey)}
        onClose={closeCreate}
        size="md"
        title="密钥已生成"
        description="请复制并更新到使用该密钥的客户端；之后也可以在密钥列表中随时复制或轮转。"
        icon={
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-ok-soft text-ok">
            <Check className="h-4.5 w-4.5" />
          </span>
        }
        footer={
          <Button variant="primary" size="sm" onClick={closeCreate}>
            我已保存
          </Button>
        }
      >
        {createdKey && (
          <div className="space-y-3">
            <div className="flex items-center gap-2 rounded-xl border border-line bg-surface-2 px-3.5 py-3">
              <code className="min-w-0 flex-1 break-all font-mono text-[13px] font-medium text-ink">{createdKey.key}</code>
              <CopyButton text={createdKey.key} label="复制" size="sm" variant="secondary" />
            </div>
            <Notice tone="warn" icon={<CircleAlert className="h-4 w-4" />}>
              名称：{createdKey.keyInfo.name}。服务端使用 AES-256-GCM 加密保存密钥密文，仅管理员可复制或轮转。
            </Notice>
          </div>
        )}
      </Modal>

      {/* Rotated key modal */}
      <Modal
        open={Boolean(rotatedKey)}
        onClose={() => setRotatedKey(null)}
        size="md"
        title="密钥已轮转"
        description="旧密钥已立即失效。请复制新密钥并更新到使用它的客户端。"
        icon={
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-ok-soft text-ok">
            <Check className="h-4.5 w-4.5" />
          </span>
        }
        footer={
          <Button variant="primary" size="sm" onClick={() => setRotatedKey(null)}>
            我已保存
          </Button>
        }
      >
        {rotatedKey && (
          <div className="space-y-3">
            <div className="flex items-center gap-2 rounded-xl border border-line bg-surface-2 px-3.5 py-3">
              <code className="min-w-0 flex-1 break-all font-mono text-[13px] font-medium text-ink">{rotatedKey.key}</code>
              <CopyButton text={rotatedKey.key} label="复制" size="sm" variant="secondary" />
            </div>
            <Notice tone="warn" icon={<CircleAlert className="h-4 w-4" />}>
              名称：{rotatedKey.keyInfo.name}。名称、配额与权限保持不变，调用统计继续累计。
            </Notice>
          </div>
        )}
      </Modal>

      {/* Rotate confirmation */}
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

      {/* Delete confirmation */}
      <ConfirmModal
        open={Boolean(deleteTarget)}
        onClose={() => {
          if (!deleting) setDeleteTarget(null)
        }}
        onConfirm={() => void handleDelete()}
        loading={deleting}
        title={`删除密钥「${deleteTarget?.name || ''}」？`}
        message="使用该密钥的客户端将立即收到 401 未授权错误，历史请求日志会保留。此操作不可撤销。"
        confirmLabel="删除密钥"
      />
    </div>
  )
}

// ---------------------------------------------------------------------------
// Key Configuration Drawer (Basic + Quotas + MCP Permissions)
// ---------------------------------------------------------------------------

type DrawerTab = 'general' | 'mcp'

function KeyConfigDrawer({
  keyInfo,
  mcpGateway,
  mcpServers,
  onClose,
  onUpdated,
  onRequestDelete
}: {
  keyInfo: GatewayKeyInfo | null
  mcpGateway: McpGatewayState | null
  mcpServers: McpServerView[]
  onClose: () => void
  onUpdated: (next: GatewayKeyInfo) => void
  onRequestDelete: (key: GatewayKeyInfo) => void
}) {
  const { toast } = useToast()
  const [tab, setTab] = useState<DrawerTab>('general')

  // General & quota form
  const [name, setName] = useState('')
  const [daily, setDaily] = useState('')
  const [monthly, setMonthly] = useState('')
  const [savingGeneral, setSavingGeneral] = useState(false)

  // MCP access & tool whitelist form
  const [mcpMode, setMcpMode] = useState<'all' | 'custom' | 'none'>('all')
  const [selectedServers, setSelectedServers] = useState<string[]>([])
  const [toolsUnrestricted, setToolsUnrestricted] = useState(true)
  const [toolsDraft, setToolsDraft] = useState<Record<string, boolean>>({})
  const [savingMcp, setSavingMcp] = useState(false)

  useEffect(() => {
    if (!keyInfo) return
    setTab('general')
    setName(keyInfo.name)
    setDaily(keyInfo.limits?.dailyRequests ? String(keyInfo.limits.dailyRequests) : '')
    setMonthly(keyInfo.limits?.monthlyTokens ? String(keyInfo.limits.monthlyTokens) : '')

    const mode = keyInfo.mcpAccess === 'all' ? 'all' : keyInfo.mcpAccess === 'none' ? 'none' : 'custom'
    setMcpMode(mode)
    setSelectedServers(Array.isArray(keyInfo.mcpAccess) ? [...keyInfo.mcpAccess] : [])

    const allow = Array.isArray(keyInfo.mcpTools) ? keyInfo.mcpTools : null
    setToolsUnrestricted(allow === null)
    const draft: Record<string, boolean> = {}
    if (allow) for (const item of allow) draft[item] = true
    setToolsDraft(draft)
  }, [keyInfo])

  const availableTools = useMemo(() => {
    if (!mcpGateway) return [] as Array<{ name: string; label: string; group: string }>
    const list: Array<{ name: string; label: string; group: string }> = []
    for (const toolName of mcpGateway.builtinTools) {
      list.push({ name: toolName, label: toolName, group: '内置工具' })
    }
    for (const server of mcpGateway.servers) {
      if (!server.enabled) continue
      const view = mcpServers.find((item) => item.id === server.id)
      if (!view || view.status !== 'connected') continue
      for (const tool of view.tools) {
        list.push({ name: `${server.slug}__${tool.name}`, label: tool.name, group: server.name })
      }
    }
    return list
  }, [mcpGateway, mcpServers])

  const groupedTools = useMemo(() => {
    const map = new Map<string, Array<{ name: string; label: string }>>()
    for (const tool of availableTools) {
      const bucket = map.get(tool.group) || []
      bucket.push({ name: tool.name, label: tool.label })
      map.set(tool.group, bucket)
    }
    return [...map.entries()]
  }, [availableTools])

  const saveGeneral = async () => {
    if (!keyInfo) return
    const trimmed = name.trim()
    if (!trimmed) {
      toast('密钥名称不能为空', 'error')
      return
    }
    setSavingGeneral(true)
    try {
      const res = await api.updateGatewayKey(keyInfo.id, {
        name: trimmed,
        limits: {
          dailyRequests: Math.max(0, Number(daily) || 0),
          monthlyTokens: Math.max(0, Number(monthly) || 0)
        }
      })
      onUpdated(res.keyInfo)
      toast(`已保存「${res.keyInfo.name}」的基础与配额配置`)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setSavingGeneral(false)
    }
  }

  const saveMcp = async () => {
    if (!keyInfo) return
    setSavingMcp(true)
    try {
      const mcpAccess: McpKeyAccess =
        mcpMode === 'all' ? 'all' : mcpMode === 'none' ? 'none' : selectedServers.length > 0 ? selectedServers : 'none'

      let mcpTools: string[] | null = null
      if (!toolsUnrestricted) {
        const availableSet = new Set(availableTools.map((t) => t.name))
        const existing = Array.isArray(keyInfo.mcpTools) ? keyInfo.mcpTools : []
        const chosen = availableTools.filter((t) => toolsDraft[t.name]).map((t) => t.name)
        for (const oldName of existing) {
          if (!availableSet.has(oldName) && toolsDraft[oldName] !== false && !chosen.includes(oldName)) {
            chosen.push(oldName)
          }
        }
        mcpTools = [...new Set(chosen)]
      }

      const res = await api.updateGatewayKey(keyInfo.id, { mcpAccess, mcpTools })
      onUpdated(res.keyInfo)
      toast(`已更新「${res.keyInfo.name}」的 MCP 权限`)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setSavingMcp(false)
    }
  }

  const toggleServer = (serverId: string) => {
    setSelectedServers((prev) =>
      prev.includes(serverId) ? prev.filter((id) => id !== serverId) : [...prev, serverId]
    )
  }

  const selectedToolCount = availableTools.filter((t) => toolsDraft[t.name]).length
  const dayUsed = keyInfo?.quotaUsage?.dayRequests || 0
  const monthUsed = keyInfo?.quotaUsage?.monthTokens || 0
  const dayLimit = keyInfo?.limits?.dailyRequests || 0
  const monthLimit = keyInfo?.limits?.monthlyTokens || 0

  return (
    <Drawer
      open={Boolean(keyInfo)}
      onClose={onClose}
      title={keyInfo ? `配置密钥 · ${keyInfo.name}` : '配置密钥'}
      subtitle={keyInfo ? `${keyInfo.prefix}•••••• · 创建于 ${formatTime(keyInfo.createdAt)}` : undefined}
      widthClass="max-w-xl"
    >
      {keyInfo && (
        <div className="space-y-5">
          <Tabs<DrawerTab>
            value={tab}
            onChange={setTab}
            options={[
              { value: 'general', label: '基础与配额', icon: <Gauge className="h-3.5 w-3.5" /> },
              { value: 'mcp', label: 'MCP 权限', icon: <Plug className="h-3.5 w-3.5" /> }
            ]}
          />

          {tab === 'general' && (
            <div className="space-y-5">
              <Field label="密钥名称" htmlFor="drawer-key-name">
                <Input
                  id="drawer-key-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  maxLength={60}
                />
              </Field>

              <div className="space-y-3 rounded-xl border border-line bg-surface-2/50 p-4">
                <div className="text-[13px] font-semibold text-ink">/v1 请求与 Token 配额</div>
                <p className="text-xs leading-relaxed text-ink-3">留空或填 0 表示不限制，超限后调用 /v1/* 返回 429。</p>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field label="每日请求上限" htmlFor="drawer-key-daily">
                    <Input
                      id="drawer-key-daily"
                      type="number"
                      min={0}
                      value={daily}
                      onChange={(event) => setDaily(event.target.value)}
                      placeholder="不限"
                      className="font-mono"
                    />
                  </Field>
                  <Field label="每月 Token 上限" htmlFor="drawer-key-monthly">
                    <Input
                      id="drawer-key-monthly"
                      type="number"
                      min={0}
                      value={monthly}
                      onChange={(event) => setMonthly(event.target.value)}
                      placeholder="不限"
                      className="font-mono"
                    />
                  </Field>
                </div>

                {/* Current quota usage progress */}
                <div className="space-y-2 border-t border-line/80 pt-3 text-xs">
                  <QuotaMeter label="今日已用请求" usedText={`${formatNumber(dayUsed)} 次`} limitText={dayLimit ? `${formatNumber(dayLimit)} 次` : '不限'} ratio={dayLimit ? Math.min(1, dayUsed / dayLimit) : 0} showBar={dayLimit > 0} />
                  <QuotaMeter label="本月已用 Token" usedText={formatTokens(monthUsed)} limitText={monthLimit ? formatTokens(monthLimit) : '不限'} ratio={monthLimit ? Math.min(1, monthUsed / monthLimit) : 0} showBar={monthLimit > 0} />
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 pt-1">
                <Button
                  variant="danger-ghost"
                  size="sm"
                  icon={<Trash2 className="h-3.5 w-3.5" />}
                  onClick={() => onRequestDelete(keyInfo)}
                >
                  删除密钥
                </Button>
                <Button variant="primary" size="sm" icon={<Save className="h-3.5 w-3.5" />} onClick={() => void saveGeneral()} loading={savingGeneral}>
                  保存基础与配额
                </Button>
              </div>
            </div>
          )}

          {tab === 'mcp' && (
            <div className="space-y-5">
              <Field label="MCP 服务器访问范围" htmlFor="drawer-mcp-mode" hint="控制该密钥通过 /mcp 聚合网关能看到哪些 MCP 服务器。">
                <Select
                  id="drawer-mcp-mode"
                  value={mcpMode}
                  onChange={(event) => setMcpMode(event.target.value as 'all' | 'custom' | 'none')}
                >
                  <option value="all">全部已启用服务器</option>
                  <option value="custom">仅限指定服务器</option>
                  <option value="none">禁止访问 MCP 聚合网关</option>
                </Select>
              </Field>

              {mcpMode === 'custom' && (
                <div className="space-y-2 rounded-xl border border-line bg-surface-2/50 p-3.5">
                  <div className="text-xs font-semibold text-ink">允许访问的服务器</div>
                  {!mcpGateway || mcpGateway.servers.length === 0 ? (
                    <p className="text-xs text-ink-3">尚未添加任何 MCP 服务器。</p>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {mcpGateway.servers.map((server) => {
                        const checked = selectedServers.includes(server.id)
                        return (
                          <button
                            key={server.id}
                            type="button"
                            onClick={() => toggleServer(server.id)}
                            className={cn(
                              'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition-colors',
                              checked
                                ? 'border-brand/40 bg-brand-soft font-medium text-brand'
                                : 'border-line bg-surface text-ink-2 hover:border-line-strong hover:text-ink'
                            )}
                          >
                            <Dot tone={server.status === 'connected' ? 'ok' : server.status === 'error' ? 'err' : 'neutral'} />
                            <span>{server.name}</span>
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}

              {mcpMode !== 'none' && (
                <div className="space-y-3 rounded-xl border border-line bg-surface-2/50 p-4">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
                        <Wrench className="h-3.5 w-3.5 text-ink-3" />
                        细粒度工具白名单
                      </div>
                      <p className="mt-0.5 text-xs text-ink-3">开启限制后，仅白名单内的工具对客户端可见。</p>
                    </div>
                    <Switch
                      checked={!toolsUnrestricted}
                      onChange={(restricted) => setToolsUnrestricted(!restricted)}
                      label="启用工具白名单"
                    />
                  </div>

                  {!toolsUnrestricted && (
                    <div className="space-y-3 border-t border-line/80 pt-3">
                      <div className="flex items-center justify-between gap-2 text-xs text-ink-2">
                        <span>已允许 {selectedToolCount} / {availableTools.length} 个在线工具</span>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            className="font-medium text-brand hover:underline"
                            onClick={() => {
                              const next: Record<string, boolean> = {}
                              for (const t of availableTools) next[t.name] = true
                              setToolsDraft(next)
                            }}
                          >
                            全选
                          </button>
                          <button
                            type="button"
                            className="font-medium text-ink-3 hover:text-ink hover:underline"
                            onClick={() => setToolsDraft({})}
                          >
                            清空
                          </button>
                        </div>
                      </div>

                      {groupedTools.length === 0 ? (
                        <p className="text-xs text-ink-3">当前没有在线的 MCP 工具或内置工具。</p>
                      ) : (
                        <div className="space-y-3">
                          {groupedTools.map(([groupName, tools]) => (
                            <div key={groupName}>
                              <div className="mb-1.5 text-[11.5px] font-semibold text-ink-3">{groupName}</div>
                              <div className="flex flex-wrap gap-1.5">
                                {tools.map((tool) => {
                                  const active = Boolean(toolsDraft[tool.name])
                                  return (
                                    <button
                                      key={tool.name}
                                      type="button"
                                      onClick={() => setToolsDraft((prev) => ({ ...prev, [tool.name]: !prev[tool.name] }))}
                                      className={cn(
                                        'rounded-lg border px-2 py-1 font-mono text-[11.5px] transition-colors',
                                        active
                                          ? 'border-brand/40 bg-brand-soft font-medium text-brand'
                                          : 'border-line bg-surface text-ink-2 hover:border-line-strong hover:text-ink'
                                      )}
                                      title={tool.name}
                                    >
                                      {tool.label}
                                    </button>
                                  )
                                })}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <Button variant="primary" size="sm" icon={<Save className="h-3.5 w-3.5" />} onClick={() => void saveMcp()} loading={savingMcp}>
                  保存 MCP 权限
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </Drawer>
  )
}

function QuotaMeter({
  label,
  usedText,
  limitText,
  ratio,
  showBar
}: {
  label: string
  usedText: string
  limitText: string
  ratio: number
  showBar: boolean
}) {
  const toneClass = ratio >= 0.9 ? 'bg-err' : ratio >= 0.7 ? 'bg-warn' : 'bg-brand'
  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <span className="text-ink-2">{label}</span>
        <span className="font-mono text-ink tabular-nums">
          {usedText} <span className="text-ink-3">/ {limitText}</span>
        </span>
      </div>
      {showBar && (
        <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-surface-3">
          <div className={cn('h-full rounded-full transition-all', toneClass)} style={{ width: `${Math.round(ratio * 100)}%` }} />
        </div>
      )}
    </div>
  )
}
