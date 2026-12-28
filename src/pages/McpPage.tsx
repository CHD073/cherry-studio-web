import { useRefreshOnRouteActive } from '../hooks/useRefreshOnRouteActive'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Boxes,
  CircleAlert,
  Database,
  Globe,
  Layers,
  Link2,
  MessageSquare,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  Unplug,
  Wrench
} from 'lucide-react'
import type { McpServerInput, McpServerView, McpTemplate } from '../../shared/types'
import { api, errorMessage } from '../api'
import { cn, transportLabel } from '../utils'
import {
  Badge,
  Button,
  Card,
  ConfirmModal,
  CopyButton,
  Disclosure,
  Dot,
  EmptyState,
  Input,
  MenuIconTrigger,
  PageHeader,
  PageState,
  StatCard,
  Tabs,
  useToast
} from '../components/ui'
import { McpGatewayCard } from './mcp/McpGatewayCard'
import { WebToolsCard } from './mcp/WebToolsCard'
import { McpServerDrawer, type McpDrawerTab } from './mcp/McpServerDrawer'
import { McpServerModal } from './mcp/McpServerModal'

type McpTab = 'servers' | 'gateway' | 'web-tools'

const STATUS_META: Record<McpServerView['status'], { label: string; tone: 'ok' | 'brand' | 'err' | 'neutral' }> = {
  connected: { label: '已连接', tone: 'ok' },
  connecting: { label: '连接中', tone: 'brand' },
  error: { label: '连接失败', tone: 'err' },
  disconnected: { label: '未连接', tone: 'neutral' }
}

function serverTarget(server: McpServerView): string {
  if (server.transport === 'stdio') return [server.command || '', ...server.args].join(' ').trim()
  return server.url || ''
}

function templateToInput(template: McpTemplate): McpServerInput {
  return {
    name: template.name,
    transport: template.transport,
    command: template.command,
    args: template.args || [],
    env: template.env,
    url: template.url,
    headers: template.headers,
    enabled: true
  }
}

export function McpPage({ onOpenGateway }: { onOpenGateway?: () => void }) {
  const { toast } = useToast()
  const [tab, setTab] = useState<McpTab>('servers')
  const [servers, setServers] = useState<McpServerView[]>([])
  const [templates, setTemplates] = useState<McpTemplate[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [search, setSearch] = useState('')
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set())

  const [modalOpen, setModalOpen] = useState(false)
  const [editing, setEditing] = useState<McpServerView | null>(null)
  const [detailId, setDetailId] = useState<string | null>(null)
  const [detailTab, setDetailTab] = useState<McpDrawerTab | undefined>(undefined)
  const [deleteTarget, setDeleteTarget] = useState<McpServerView | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [addingDemo, setAddingDemo] = useState(false)
  const [gatewayRefresh, setGatewayRefresh] = useState(0)

  const load = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true)
      setLoadError('')
    }
    try {
      const [serversRes, templatesRes] = await Promise.all([api.listMcpServers(), api.listMcpTemplates()])
      setServers(serversRes.servers)
      setTemplates(templatesRes.templates)
    } catch (error) {
      if (!silent) setLoadError(errorMessage(error))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useRefreshOnRouteActive('mcp', () => {
    void load(true)
  })

  const updateServer = useCallback((next: McpServerView) => {
    setServers((prev) => prev.map((item) => (item.id === next.id ? next : item)))
  }, [])

  const connectServer = useCallback(
    async (server: McpServerView) => {
      setBusyIds((prev) => new Set(prev).add(server.id))
      setServers((prev) => prev.map((item) => (item.id === server.id ? { ...item, status: 'connecting', error: undefined } : item)))
      try {
        const res = await api.connectMcpServer(server.id)
        const next = res.server
        updateServer(next)
        if (next.status === 'connected') {
          toast(`「${next.name}」已连接：${next.tools.length} 个工具、${next.resources.length} 个资源、${next.prompts.length} 个 Prompt`)
        } else {
          toast(`「${next.name}」连接失败：${next.error || '未知错误'}`, 'error')
        }
      } catch (error) {
        const message = errorMessage(error)
        setServers((prev) => prev.map((item) => (item.id === server.id ? { ...item, status: 'error', error: message } : item)))
        toast(`「${server.name}」连接失败：${message}`, 'error')
      } finally {
        setBusyIds((prev) => {
          const next = new Set(prev)
          next.delete(server.id)
          return next
        })
      }
    },
    [toast, updateServer]
  )

  const handleConnect = (server: McpServerView) => {
    void connectServer(server)
  }

  const handleDisconnect = async (server: McpServerView) => {
    setBusyIds((prev) => new Set(prev).add(server.id))
    try {
      const res = await api.disconnectMcpServer(server.id)
      updateServer(res.server)
      toast(`已断开「${server.name}」`)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev)
        next.delete(server.id)
        return next
      })
    }
  }

  const openAdd = () => {
    setEditing(null)
    setModalOpen(true)
  }

  const closeModal = () => {
    setModalOpen(false)
    setEditing(null)
  }

  const openEdit = (server: McpServerView) => {
    setEditing(server)
    setModalOpen(true)
  }

  const openDetail = (server: McpServerView, nextTab?: McpDrawerTab) => {
    setDetailTab(nextTab)
    setDetailId(server.id)
  }

  const handleCreated = (server: McpServerView) => {
    setServers((prev) => [...prev, server])
    closeModal()
    setTab('servers')
    toast(`已添加「${server.name}」，正在连接…`, 'info')
    void connectServer(server)
  }

  const handleUpdated = (next: McpServerView) => {
    const wasConnected = editing?.status === 'connected'
    updateServer(next)
    closeModal()
    if (wasConnected) {
      toast('配置已更新，正在重新连接…', 'info')
      void connectServer(next)
    } else {
      toast('配置已更新')
    }
  }

  const handleImported = (created: McpServerView[], errors: string[]) => {
    setServers((prev) => [...prev, ...created])
    closeModal()
    setTab('servers')
    if (errors.length > 0) {
      toast(`已导入 ${created.length} 个服务器，${errors.length} 个失败：${errors[0]}`, 'error')
    } else {
      toast(`已导入 ${created.length} 个 MCP 服务器，点击「连接」即可使用`)
    }
  }

  const handleDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      await api.deleteMcpServer(deleteTarget.id)
      setServers((prev) => prev.filter((item) => item.id !== deleteTarget.id))
      if (detailId === deleteTarget.id) setDetailId(null)
      toast(`已删除「${deleteTarget.name}」`)
      setDeleteTarget(null)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setDeleting(false)
    }
  }

  const handleQuickDemo = async () => {
    const demo = templates.find((template) => template.key === 'demo')
    if (!demo) {
      openAdd()
      return
    }
    setAddingDemo(true)
    try {
      const res = await api.createMcpServer(templateToInput(demo))
      handleCreated(res.server)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setAddingDemo(false)
    }
  }

  const connectedCount = useMemo(() => servers.filter((server) => server.status === 'connected').length, [servers])
  const toolCount = useMemo(() => servers.reduce((sum, server) => sum + server.tools.length, 0), [servers])
  const assetCount = useMemo(() => servers.reduce((sum, server) => sum + server.resources.length + server.prompts.length, 0), [servers])

  const filteredServers = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    if (!keyword) return servers
    return servers.filter((server) =>
      [server.name, server.transport, transportLabel(server.transport), server.command || '', (server.args || []).join(' '), server.url || ''].some(
        (text) => text.toLowerCase().includes(keyword)
      )
    )
  }, [servers, search])

  const detailServer = useMemo(() => (detailId ? servers.find((server) => server.id === detailId) || null : null), [servers, detailId])

  return (
    <div>
      <PageHeader
        eyebrow="能力与工具"
        title="MCP 与联网工具"
        description="管理本地与远程 MCP 服务器，统一聚合为 /mcp 端点，并配置内置网页搜索与抓取工具。"
        actions={
          <>
            <Button
              variant="ghost"
              size="sm"
              icon={<RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />}
              onClick={() => {
                void load()
                setGatewayRefresh((prev) => prev + 1)
              }}
              disabled={loading}
            >
              刷新
            </Button>
            <Button variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} onClick={openAdd}>
              添加服务器
            </Button>
          </>
        }
      />

      {loading && servers.length === 0 ? (
        <PageState kind="loading" message="正在载入 MCP 服务器与模板…" />
      ) : loadError && servers.length === 0 ? (
        <PageState kind="error" message={loadError} onRetry={() => void load()} />
      ) : (
        <div className="space-y-5">
          <Tabs<McpTab>
            value={tab}
            onChange={setTab}
            options={[
              { value: 'servers', label: 'MCP 服务器', icon: <Plug className="h-3.5 w-3.5" />, count: servers.length },
              { value: 'gateway', label: '聚合网关 (/mcp)', icon: <Globe className="h-3.5 w-3.5" /> },
              { value: 'web-tools', label: '内置联网工具', icon: <Wrench className="h-3.5 w-3.5" /> }
            ]}
            extra={
              tab === 'servers'
                ? `${connectedCount}/${servers.length} 已连接 · ${toolCount} 个工具`
                : tab === 'gateway'
                  ? '统一 Streamable HTTP 入口'
                  : 'web_search / web_fetch 无需额外安装'
            }
          />

          {tab === 'servers' && (
            <div className="space-y-5">
              {servers.length > 0 && (
                <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
                  <StatCard icon={<Boxes className="h-4 w-4" />} label="MCP 服务器" value={String(servers.length)} unit="个" hint="支持 stdio / SSE / HTTP" />
                  <StatCard
                    icon={<Plug className="h-4 w-4" />}
                    label="已连接"
                    value={String(connectedCount)}
                    unit={`/ ${servers.length}`}
                    hint={connectedCount === servers.length ? '全部连接正常' : `${servers.length - connectedCount} 个未连接或异常`}
                    tone={connectedCount > 0 ? 'ok' : 'neutral'}
                  />
                  <StatCard icon={<Wrench className="h-4 w-4" />} label="可用工具" value={String(toolCount)} unit="个" hint="来自已连接服务器" tone="brand" />
                  <StatCard icon={<Layers className="h-4 w-4" />} label="资源与 Prompt" value={String(assetCount)} unit="项" hint="可在详情中调试" tone="info" />
                </div>
              )}

              {servers.length === 0 ? (
                <Card padded={false} className="overflow-hidden">
                  <div className="border-b border-line bg-surface-2/50 px-6 py-10 sm:px-10 sm:py-12">
                    <EmptyState
                      className="border-0 bg-transparent py-0"
                      icon={<Plug className="h-6 w-6" />}
                      title="还没有 MCP 服务器"
                      description="添加 MCP 服务器来扩展模型能力：操作文件、查询数据库或接入外部工具。也可以先添加离线可用的演示服务器体验。"
                    >
                      <Button variant="primary" icon={<Sparkles className="h-4 w-4" />} onClick={handleQuickDemo} loading={addingDemo}>
                        一键添加演示服务器
                      </Button>
                      <Button variant="secondary" icon={<Plus className="h-4 w-4" />} onClick={openAdd}>
                        浏览模板与导入
                      </Button>
                    </EmptyState>
                  </div>
                  {templates.length > 0 && (
                    <div className="px-6 py-5 sm:px-10">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-ink-3">
                        <span className="inline-flex items-center gap-1.5 font-medium text-ink-2">
                          <Sparkles className="h-3.5 w-3.5 text-brand" /> 内置模板
                        </span>
                        <span className="hidden sm:inline">·</span>
                        <span>支持一键配置 Filesystem、Memory、GitHub、Playwright，或导入 mcpServers JSON</span>
                      </div>
                      <div className="mt-3 flex flex-wrap gap-2">
                        {templates.slice(0, 8).map((template) => (
                          <span
                            key={template.key}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface-2/60 px-2.5 py-1.5 text-xs text-ink-2"
                          >
                            {template.transport === 'stdio' ? <Terminal className="h-3 w-3 text-ink-3" /> : <Globe className="h-3 w-3 text-ink-3" />}
                            {template.name}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </Card>
              ) : (
                <>
                  <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                    <div className="relative sm:w-80">
                      <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-3" />
                      <Input
                        value={search}
                        onChange={(event) => setSearch(event.target.value)}
                        placeholder="搜索名称、命令或地址…"
                        className="pl-9"
                        aria-label="搜索 MCP 服务器"
                      />
                    </div>
                    <div className="text-xs text-ink-3">
                      显示 {filteredServers.length} / {servers.length} 个服务器
                    </div>
                  </div>

                  {filteredServers.length === 0 ? (
                    <Card>
                      <EmptyState
                        compact
                        className="border-0 bg-transparent py-6"
                        icon={<Search className="h-5 w-5" />}
                        title={`没有匹配「${search}」的服务器`}
                        description="试试搜索其他关键字，或清除搜索条件查看全部服务器。"
                      >
                        <Button variant="secondary" size="sm" onClick={() => setSearch('')}>
                          清除搜索
                        </Button>
                      </EmptyState>
                    </Card>
                  ) : (
                    <div className="grid grid-cols-1 items-start gap-4 2xl:grid-cols-2">
                      {filteredServers.map((server) => (
                        <ServerCard
                          key={server.id}
                          server={server}
                          busy={busyIds.has(server.id)}
                          onConnect={() => handleConnect(server)}
                          onDisconnect={() => void handleDisconnect(server)}
                          onDetail={(drawerTab) => openDetail(server, drawerTab)}
                          onEdit={() => openEdit(server)}
                          onDelete={() => setDeleteTarget(server)}
                        />
                      ))}
                    </div>
                  )}

                  <Disclosure title="安全运行说明">
                    MCP 服务器以本机当前用户权限运行，请仅添加可信来源的服务器。stdio 类型会在本机启动子进程，环境变量与请求头均加密保存在本机 data 目录。
                  </Disclosure>
                </>
              )}
            </div>
          )}

          {tab === 'gateway' && (
            <McpGatewayCard servers={servers} onOpenKeys={onOpenGateway} refreshKey={gatewayRefresh} />
          )}

          {tab === 'web-tools' && (
            <WebToolsCard onChanged={() => setGatewayRefresh((prev) => prev + 1)} />
          )}
        </div>
      )}

      {detailServer && (
        <McpServerDrawer
          server={detailServer}
          initialTab={detailTab}
          onClose={() => setDetailId(null)}
          onEdit={openEdit}
        />
      )}

      <McpServerModal
        open={modalOpen}
        templates={templates}
        editing={editing}
        onClose={closeModal}
        onCreated={handleCreated}
        onUpdated={handleUpdated}
        onImported={handleImported}
      />

      <ConfirmModal
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void handleDelete()}
        loading={deleting}
        title={`删除 MCP 服务器「${deleteTarget?.name || ''}」？`}
        message={
          <>
            将断开连接并删除它的全部配置（包括命令、参数、环境变量与请求头）。
            {deleteTarget && deleteTarget.tools.length > 0 && (
              <>
                {' '}
                当前已发现的 <span className="font-semibold text-ink">{deleteTarget.tools.length} 个工具</span> 也将一并移除。
              </>
            )}{' '}
            此操作不可撤销。
          </>
        }
        confirmLabel="删除服务器"
      />
    </div>
  )
}

// ---------------------------------------------------------------------------
// Server card
// ---------------------------------------------------------------------------

function ServerCard({
  server,
  busy,
  onConnect,
  onDisconnect,
  onDetail,
  onEdit,
  onDelete
}: {
  server: McpServerView
  busy: boolean
  onConnect: () => void
  onDisconnect: () => void
  onDetail: (tab?: McpDrawerTab) => void
  onEdit: () => void
  onDelete: () => void
}) {
  const meta = STATUS_META[server.status]
  const target = serverTarget(server)
  const connecting = server.status === 'connecting'
  const connected = server.status === 'connected'
  const actionBusy = busy || connecting
  const limitedError = server.error ? (server.error.length > 220 ? `${server.error.slice(0, 220)}…` : server.error) : ''
  const credentialCount = server.transport === 'stdio' ? Object.keys(server.env || {}).length : Object.keys(server.headers || {}).length

  return (
    <Card padded={false} className="flex flex-col overflow-hidden transition-colors hover:border-line-strong">
      <div className="flex flex-1 flex-col p-4 sm:p-5">
        <div className="flex items-start gap-3">
          <span
            className={cn(
              'flex h-10 w-10 shrink-0 items-center justify-center rounded-xl shadow-xs',
              server.transport === 'stdio' ? 'bg-[#1f2937] text-white dark:bg-[#e7e5e4] dark:text-[#1c1917]' : 'bg-info-soft text-info'
            )}
          >
            {server.transport === 'stdio' ? <Terminal className="h-4.5 w-4.5" /> : <Globe className="h-4.5 w-4.5" />}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h2 className="break-words text-[15px] font-semibold leading-6 tracking-tight text-ink">{server.name}</h2>
              <Badge tone={meta.tone} icon={<Dot tone={meta.tone} pulse={connecting} />}>
                {meta.label}
              </Badge>
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-3">
              <span>{transportLabel(server.transport)}</span>
              {server.serverInfo?.name && (
                <>
                  <span className="opacity-50">·</span>
                  <span className="truncate">
                    {server.serverInfo.title || server.serverInfo.name}
                    {server.serverInfo.version ? ` v${server.serverInfo.version}` : ''}
                  </span>
                </>
              )}
              {credentialCount > 0 && (
                <>
                  <span className="opacity-50">·</span>
                  <span>{credentialCount} 个{server.transport === 'stdio' ? '环境变量' : '请求头'}</span>
                </>
              )}
            </div>
          </div>
          <MenuIconTrigger
            ariaLabel={`更多操作：${server.name}`}
            items={[
              { label: '编辑配置', icon: <Pencil className="h-3.5 w-3.5" />, onClick: onEdit },
              { label: '删除服务器', icon: <Trash2 className="h-3.5 w-3.5" />, onClick: onDelete, danger: true }
            ]}
          />
        </div>

        <div className="mt-3.5 flex items-center gap-2 rounded-xl border border-line bg-surface-2/60 px-3 py-2">
          <code className="min-w-0 flex-1 truncate font-mono text-xs text-ink-2" title={target}>
            {target || '—'}
          </code>
          {target && <CopyButton text={target} size="icon-sm" variant="ghost" title="复制命令或地址" className="shrink-0" />}
        </div>

        {limitedError && (
          <div
            className={cn(
              'mt-3 flex items-start gap-2 rounded-xl border px-3 py-2.5 text-xs leading-relaxed',
              server.status === 'error' ? 'border-err/25 bg-err-soft text-err' : 'border-warn/25 bg-warn-soft text-warn'
            )}
            title={server.error}
          >
            <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 break-words">{limitedError}</span>
          </div>
        )}

        <div className="mt-3.5 grid grid-cols-3 gap-2">
          <CapabilityTile
            icon={<Wrench className="h-3.5 w-3.5" />}
            label="工具"
            count={server.tools.length}
            tone="brand"
            onClick={() => onDetail('tools')}
            title="查看并调用工具"
          />
          <CapabilityTile
            icon={<Database className="h-3.5 w-3.5" />}
            label="资源"
            count={server.resources.length}
            tone="info"
            onClick={() => onDetail('resources')}
            title="查看并读取资源"
          />
          <CapabilityTile
            icon={<MessageSquare className="h-3.5 w-3.5" />}
            label="Prompt"
            count={server.prompts.length}
            tone="warn"
            onClick={() => onDetail('prompts')}
            title="查看并获取 Prompt"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 border-t border-line bg-surface-2/40 px-4 py-3 sm:px-5">
        {connected ? (
          <Button variant="secondary" size="sm" icon={<Unplug className="h-3.5 w-3.5" />} onClick={onDisconnect} loading={busy}>
            断开连接
          </Button>
        ) : (
          <Button variant="primary" size="sm" icon={<Link2 className="h-3.5 w-3.5" />} onClick={onConnect} loading={actionBusy}>
            {connecting || busy ? '连接中…' : server.status === 'error' ? '重新连接' : '连接'}
          </Button>
        )}
        <Button variant="secondary" size="sm" icon={<Wrench className="h-3.5 w-3.5" />} onClick={() => onDetail()}>
          {connected ? '详情与调用' : '查看详情'}
        </Button>
      </div>
    </Card>
  )
}

function CapabilityTile({
  icon,
  label,
  count,
  tone,
  onClick,
  title
}: {
  icon: React.ReactNode
  label: string
  count: number
  tone: 'brand' | 'info' | 'warn'
  onClick: () => void
  title: string
}) {
  const toneClass =
    tone === 'brand'
      ? 'bg-brand-soft text-brand'
      : tone === 'info'
        ? 'bg-info-soft text-info'
        : 'bg-warn-soft text-warn'
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className="group flex items-center gap-2 rounded-xl border border-line bg-surface px-2.5 py-2 text-left transition-all hover:border-brand/30 hover:bg-surface-2"
    >
      <span className={cn('flex h-7 w-7 shrink-0 items-center justify-center rounded-lg', toneClass)}>{icon}</span>
      <span className="min-w-0">
        <span className="block text-[15px] font-semibold leading-5 text-ink tabular-nums">{count}</span>
        <span className="block truncate text-[11px] leading-4 text-ink-3">{label}</span>
      </span>
    </button>
  )
}
