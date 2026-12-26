import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  CircleAlert,
  Database,
  Globe,
  KeyRound,
  MessageSquare,
  Plug,
  RefreshCw,
  Trash2,
  Wrench
} from 'lucide-react'
import type {
  GatewayKeyInfo,
  McpGatewayState,
  McpKeyAccess,
  McpServerView,
  McpStatus
} from '../../../shared/types'
import { api, errorMessage } from '../../api'
import { cn, formatDuration, formatNumber, formatTime, relativeTime, truncate } from '../../utils'
import {
  Badge,
  Button,
  Card,
  CodeBlock,
  CopyButton,
  Dot,
  Modal,
  Notice,
  SectionTitle,
  Select,
  Spinner,
  Switch,
  useToast
} from '../../components/ui'

const STATUS_META: Record<McpStatus, { label: string; tone: 'ok' | 'brand' | 'err' | 'neutral' }> = {
  connected: { label: '已连接', tone: 'ok' },
  connecting: { label: '连接中', tone: 'brand' },
  error: { label: '连接失败', tone: 'err' },
  disconnected: { label: '未连接', tone: 'neutral' }
}

/**
 * MCP aggregated gateway card: one Streamable HTTP endpoint (`/mcp`) that exposes every enabled
 * and connected MCP server, with per-gateway-key access scopes and recent call logs.
 */
export function McpGatewayCard({
  servers,
  onOpenGateway,
  refreshKey = 0
}: {
  servers: McpServerView[]
  onOpenGateway?: () => void
  /** Bump to force a reload (e.g. after built-in web tools config changed). */
  refreshKey?: number
}) {
  const { toast } = useToast()
  const [gateway, setGateway] = useState<McpGatewayState | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [toggling, setToggling] = useState(false)
  const [busyKeyId, setBusyKeyId] = useState<string | null>(null)
  const [clearingLogs, setClearingLogs] = useState(false)
  const [toolsKey, setToolsKey] = useState<GatewayKeyInfo | null>(null)
  const [toolsUnrestricted, setToolsUnrestricted] = useState(true)
  const [toolsDraft, setToolsDraft] = useState<Record<string, boolean>>({})
  const [savingTools, setSavingTools] = useState(false)
  const loadedRef = useRef(false)

  // Re-fetch whenever server connection state / capability counts change.
  const signature = useMemo(
    () =>
      servers
        .map((server) => `${server.id}:${server.enabled ? 1 : 0}:${server.status}:${server.tools.length}:${server.resources.length}:${server.prompts.length}`)
        .join('|'),
    [servers]
  )

  const load = useCallback(async (silent: boolean) => {
    if (!silent) setLoading(true)
    try {
      const res = await api.getMcpGateway()
      setGateway(res)
      setLoadError('')
    } catch (error) {
      setLoadError(errorMessage(error))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load(loadedRef.current)
    loadedRef.current = true
  }, [signature, refreshKey, load])

  const toggleGateway = async (next: boolean) => {
    setToggling(true)
    try {
      const res = await api.setMcpGatewayEnabled(next)
      setGateway(res)
      toast(next ? 'MCP 聚合网关已启用' : 'MCP 聚合网关已停用')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setToggling(false)
    }
  }

  const changeKeyAccess = async (key: GatewayKeyInfo, access: McpKeyAccess) => {
    setBusyKeyId(key.id)
    try {
      const res = await api.updateGatewayKey(key.id, { mcpAccess: access })
      setGateway((prev) =>
        prev ? { ...prev, keys: prev.keys.map((item) => (item.id === key.id ? res.keyInfo : item)) } : prev
      )
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setBusyKeyId(null)
    }
  }

  const handleModeChange = (key: GatewayKeyInfo, mode: string) => {
    if (mode === 'all') {
      void changeKeyAccess(key, 'all')
      return
    }
    if (mode === 'none') {
      void changeKeyAccess(key, 'none')
      return
    }
    // "指定服务器": seed with the currently enabled servers (or every server if none is enabled).
    const all = gateway?.servers || []
    const enabledIds = all.filter((server) => server.enabled).map((server) => server.id)
    const seed = enabledIds.length > 0 ? enabledIds : all.map((server) => server.id)
    if (seed.length === 0) {
      toast('请先添加 MCP 服务器，再按服务器授权', 'info')
      return
    }
    void changeKeyAccess(key, seed)
  }

  const toggleServerForId = (key: GatewayKeyInfo, serverId: string, checked: boolean) => {
    const current = Array.isArray(key.mcpAccess) ? key.mcpAccess : []
    const nextIds = checked ? [...current, serverId] : current.filter((id) => id !== serverId)
    void changeKeyAccess(key, nextIds.length > 0 ? nextIds : 'none')
  }

  const clearLogs = async () => {
    setClearingLogs(true)
    try {
      await api.clearMcpGatewayLogs()
      setGateway((prev) =>
        prev
          ? {
              ...prev,
              logs: [],
              stats: { ...prev.stats, totalRequests: 0, successRequests: 0 },
              keys: prev.keys.map((key) => ({ ...key, mcpRequestCount: 0, mcpLastUsedAt: null }))
            }
          : prev
      )
      toast('已清空 MCP 调用日志')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setClearingLogs(false)
    }
  }

  // Tools that can currently be exposed, grouped for the per-key allowlist editor.
  const availableTools = useMemo(() => {
    if (!gateway) return [] as Array<{ name: string; label: string; group: string }>
    const list: Array<{ name: string; label: string; group: string }> = []
    for (const name of gateway.builtinTools) list.push({ name, label: name, group: '内置工具' })
    for (const server of gateway.servers) {
      if (!server.enabled) continue
      const view = servers.find((item) => item.id === server.id)
      if (!view || view.status !== 'connected') continue
      for (const tool of view.tools) list.push({ name: `${server.slug}__${tool.name}`, label: tool.name, group: server.name })
    }
    return list
  }, [gateway, servers])

  const groupedTools = useMemo(() => {
    const groups = new Map<string, Array<{ name: string; label: string }>>()
    for (const tool of availableTools) {
      const bucket = groups.get(tool.group) || []
      bucket.push({ name: tool.name, label: tool.label })
      groups.set(tool.group, bucket)
    }
    return [...groups.entries()]
  }, [availableTools])

  const openToolEditor = (key: GatewayKeyInfo) => {
    setToolsKey(key)
    const allow = Array.isArray(key.mcpTools) ? key.mcpTools : null
    setToolsUnrestricted(allow === null)
    const draft: Record<string, boolean> = {}
    if (allow) for (const name of allow) draft[name] = true
    setToolsDraft(draft)
  }

  const saveTools = async () => {
    if (!toolsKey) return
    setSavingTools(true)
    try {
      let access: string[] | null = null
      if (!toolsUnrestricted) {
        const availableNames = new Set(availableTools.map((tool) => tool.name))
        const existing = Array.isArray(toolsKey.mcpTools) ? toolsKey.mcpTools : []
        const selected: string[] = availableTools.filter((tool) => toolsDraft[tool.name]).map((tool) => tool.name)
        // Keep allowlisted names that are temporarily unavailable (e.g. disconnected servers) unless unchecked.
        for (const name of existing) {
          if (!availableNames.has(name) && toolsDraft[name] !== false && !selected.includes(name)) selected.push(name)
        }
        access = [...new Set(selected)]
      }
      const res = await api.updateGatewayKey(toolsKey.id, { mcpTools: access })
      setGateway((prev) => (prev ? { ...prev, keys: prev.keys.map((item) => (item.id === toolsKey.id ? res.keyInfo : item)) } : prev))
      toast(access === null ? `「${toolsKey.name}」可使用全部 MCP 工具` : `已限制「${toolsKey.name}」只能调用 ${access.length} 个工具`)
      setToolsKey(null)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setSavingTools(false)
    }
  }

  const selectedToolCount = availableTools.filter((tool) => toolsDraft[tool.name]).length

  const activeServers = gateway ? gateway.servers.filter((server) => server.enabled && server.status === 'connected').length : 0
  const endpoint = gateway?.endpoint || ''
  const keyPlaceholder = '<网关密钥>'
  const claudeCommand = `claude mcp add --transport http cherry-web ${endpoint} \\\n  --header "Authorization: Bearer ${keyPlaceholder}"`
  const jsonSnippet = `{
  "mcpServers": {
    "cherry-web": {
      "type": "http",
      "url": "${endpoint}",
      "headers": {
        "Authorization": "Bearer ${keyPlaceholder}"
      }
    }
  }
}`

  return (
    <Card>
      <SectionTitle
        icon={<Globe className="h-4 w-4" />}
        title={
          <span className="inline-flex flex-wrap items-center gap-2">
            MCP 聚合网关
            {gateway && (
              <Badge tone={gateway.enabled ? 'ok' : 'neutral'} icon={<Dot tone={gateway.enabled ? 'ok' : 'neutral'} />}>
                {gateway.enabled ? '运行中' : '已停用'}
              </Badge>
            )}
          </span>
        }
        subtitle="把已启用并连接的 MCP 服务器聚合为一个 Streamable HTTP 端点。本地 Agent 只需配置一个地址与网关密钥，即可使用全部工具、资源与 Prompt；工具与 Prompt 名称格式为「服务器前缀__原名」。"
        actions={
          <>
            <Button
              variant="ghost"
              size="icon-sm"
              icon={<RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />}
              onClick={() => void load(true)}
              disabled={loading}
              title="刷新 MCP 网关状态"
              aria-label="刷新 MCP 网关状态"
            />
            <Switch
              checked={gateway?.enabled ?? false}
              onChange={(next) => void toggleGateway(next)}
              disabled={!gateway || toggling}
              size="md"
              label="启用 MCP 聚合网关"
            />
          </>
        }
      />

      {!gateway && loading && (
        <div className="mt-4 flex items-center gap-2 text-[13px] text-ink-2">
          <Spinner className="h-4 w-4 text-brand" />
          正在载入 MCP 网关状态…
        </div>
      )}

      {!gateway && loadError && (
        <Notice tone="err" className="mt-4">
          {loadError}
        </Notice>
      )}

      {gateway && (
        <div className="mt-4 space-y-4">
          {/* Endpoint */}
          <div className="flex items-center gap-3 rounded-xl border border-line bg-surface-2/70 px-3.5 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-[10px] font-semibold uppercase tracking-[0.1em] text-ink-3">Streamable HTTP 端点</div>
              <code className="mt-0.5 block truncate font-mono text-[13px] text-ink" title={gateway.endpoint}>
                {gateway.endpoint}
              </code>
            </div>
            <CopyButton text={gateway.endpoint} size="icon-sm" variant="ghost" title="复制端点地址" />
          </div>

          {!gateway.enabled && (
            <Notice tone="warn">聚合网关已停用，访问 /mcp 会返回 503。打开右上角开关即可恢复。</Notice>
          )}
          {gateway.servers.length === 0 && (
            <Notice tone="info">还没有 MCP 服务器。先在下方添加并连接服务器，网关会自动把它们的工具聚合进来。</Notice>
          )}

          {/* Stats */}
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <StatTile
              icon={<Plug className="h-3.5 w-3.5" />}
              label="聚合服务器"
              value={`${activeServers}/${gateway.servers.length}`}
              hint={gateway.servers.length === 0 ? '尚未添加' : '已连接/总数'}
            />
            <StatTile
              icon={<Wrench className="h-3.5 w-3.5" />}
              label="可调用工具"
              value={String(gateway.stats.totalTools)}
              hint="服务器 + 内置工具"
            />
            <StatTile
              icon={<Database className="h-3.5 w-3.5" />}
              label="资源与 Prompt"
              value={`${gateway.stats.totalResources} / ${gateway.stats.totalPrompts}`}
              hint="资源 / Prompt"
            />
            <StatTile
              icon={<RefreshCw className="h-3.5 w-3.5" />}
              label="网关调用"
              value={formatNumber(gateway.stats.totalRequests)}
              hint={`成功 ${formatNumber(gateway.stats.successRequests)} 次`}
            />
          </div>

          {/* Server prefixes & built-in tools */}
          {(gateway.servers.length > 0 || gateway.builtinTools.length > 0) && (
            <div>
              <div className="text-[13px] font-semibold text-ink">服务器与工具前缀</div>
              <ul className="mt-2 divide-y divide-line overflow-hidden rounded-xl border border-line">
                {gateway.servers.map((server) => {
                  const meta = STATUS_META[server.status]
                  return (
                    <li key={server.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3.5 py-2.5 text-xs">
                      <span className="truncate text-[13px] font-medium text-ink">{server.name}</span>
                      <code
                        className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-ink-2"
                        title={`工具与 Prompt 名称前缀：${server.slug}__<原名>`}
                      >
                        {server.slug}
                      </code>
                      {!server.enabled ? (
                        <Badge tone="neutral" icon={<Dot tone="neutral" />}>
                          已停用
                        </Badge>
                      ) : (
                        <Badge tone={meta.tone} icon={<Dot tone={meta.tone} pulse={server.status === 'connecting'} />}>
                          {meta.label}
                        </Badge>
                      )}
                      <span className="ml-auto text-[11px] text-ink-3">
                        {server.tools} 工具 · {server.resources} 资源 · {server.prompts} Prompt
                      </span>
                    </li>
                  )
                })}
                {gateway.builtinTools.length > 0 && (
                  <li className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3.5 py-2.5 text-xs">
                    <span className="text-[13px] font-medium text-ink">内置联网工具</span>
                    <Badge tone="brand">内置</Badge>
                    <span className="ml-auto flex flex-wrap items-center gap-1.5">
                      {gateway.builtinTools.map((name) => (
                        <code key={name} className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-ink-2">
                          {name}
                        </code>
                      ))}
                    </span>
                  </li>
                )}
              </ul>
              <p className="mt-1.5 text-[11px] leading-relaxed text-ink-3">
                只有「已启用且已连接」的服务器会暴露给 Agent
                {gateway.servers.some((s) => s.enabled && s.status === 'connected') && (
                  <>
                    ；调用服务器工具名示例：<code className="font-mono">{gateway.servers.find((s) => s.enabled && s.status === 'connected')?.slug}__工具原名</code>
                  </>
                )}
                ；资源请使用 resources/list 返回的 <code className="font-mono">cherry-mcp://</code> 地址。
                {gateway.builtinTools.length > 0 && ' 内置工具 web_search / web_fetch 无需前缀，可在「内置联网工具」卡片中配置。'}
              </p>
            </div>
          )}

          {/* Keys & scopes */}
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-ink">
                <KeyRound className="h-3.5 w-3.5 text-ink-3" />
                接入密钥与权限
              </div>
              <span className="text-[11px] text-ink-3">复用 API 网关密钥，按密钥限定可访问的服务器</span>
            </div>

            {gateway.keys.length === 0 ? (
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-line bg-surface-2/40 px-3.5 py-3 text-xs text-ink-3">
                <span>还没有网关密钥。先创建一个密钥，Agent 才能通过 Authorization: Bearer 访问 /mcp。</span>
                {onOpenGateway && (
                  <Button variant="secondary" size="sm" icon={<KeyRound className="h-3.5 w-3.5" />} onClick={onOpenGateway}>
                    去 API 网关创建
                  </Button>
                )}
              </div>
            ) : (
              <ul className="mt-2 divide-y divide-line overflow-hidden rounded-xl border border-line">
                {gateway.keys.map((key) => {
                  const mode = key.mcpAccess === 'all' ? 'all' : key.mcpAccess === 'none' ? 'none' : 'custom'
                  const selected = Array.isArray(key.mcpAccess) ? (key.mcpAccess as string[]) : []
                  const busy = busyKeyId === key.id
                  return (
                    <li key={key.id} className="px-3.5 py-3">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                        <span className="truncate text-[13px] font-semibold text-ink">{key.name}</span>
                        <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-ink-2">{key.prefix}••••••</code>
                        <Badge tone={key.enabled ? 'ok' : 'neutral'} icon={<Dot tone={key.enabled ? 'ok' : 'neutral'} />}>
                          {key.enabled ? '启用中' : '已停用'}
                        </Badge>
                        <div className="ml-auto flex items-center gap-2">
                          {busy && <Spinner className="h-3.5 w-3.5" />}
                          <Button
                            variant="secondary"
                            size="xs"
                            icon={<Wrench className="h-3 w-3" />}
                            onClick={() => openToolEditor(key)}
                            disabled={busy}
                            title="设置该密钥可调用的具体工具"
                          >
                            工具权限
                          </Button>
                          <span className="text-[11px] text-ink-3">MCP 访问</span>
                          <Select
                            selectSize="sm"
                            wrapperClassName="w-32"
                            value={mode}
                            disabled={busy}
                            onChange={(event) => handleModeChange(key, event.target.value)}
                            aria-label={`${key.name} 的 MCP 访问范围`}
                          >
                            <option value="all">全部服务器</option>
                            <option value="custom">指定服务器</option>
                            <option value="none">禁止访问</option>
                          </Select>
                        </div>
                      </div>

                      {mode === 'custom' && (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {gateway.servers.length === 0 ? (
                            <span className="text-[11.5px] text-ink-3">还没有可选服务器</span>
                          ) : (
                            gateway.servers.map((server) => {
                              const checked = selected.includes(server.id)
                              return (
                                <label
                                  key={server.id}
                                  className={cn(
                                    'inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-lg border px-2 py-1 text-[11.5px] transition-colors',
                                    checked
                                      ? 'border-brand/35 bg-brand-soft text-brand'
                                      : 'border-line bg-surface-2 text-ink-2 hover:border-line-strong',
                                    busy && 'cursor-not-allowed opacity-60'
                                  )}
                                >
                                  <input
                                    type="checkbox"
                                    className="h-3 w-3 shrink-0"
                                    checked={checked}
                                    disabled={busy}
                                    onChange={(event) => toggleServerForId(key, server.id, event.target.checked)}
                                  />
                                  <span className="truncate">{server.name}</span>
                                  {!server.enabled && <span className="shrink-0 opacity-60">（已停用）</span>}
                                </label>
                              )
                            })
                          )}
                        </div>
                      )}

                      <div className="mt-1 text-[11px] text-ink-3">
                        {key.mcpAccess === 'all'
                          ? '可使用全部已启用的 MCP 服务器'
                          : key.mcpAccess === 'none'
                            ? '不允许通过 MCP 聚合网关访问'
                            : `仅可使用所选的 ${selected.length} 个服务器`}
                        {(key.mcpRequestCount || 0) > 0 &&
                          ` · 已调用 ${formatNumber(key.mcpRequestCount || 0)} 次 · ${relativeTime(key.mcpLastUsedAt)}`}
                        {!key.enabled && ' · 密钥已停用，模型接口与 MCP 访问均不可用'}
                        {' · '}
                        {Array.isArray(key.mcpTools) ? `工具白名单：仅 ${key.mcpTools.length} 个允许` : '工具：不限制'}
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
            <p className="mt-1.5 text-[11px] leading-relaxed text-ink-3">
              权限修改立即生效。密钥明文与创建、停用、删除仍统一在「API 网关」中管理。
            </p>
          </div>

          {/* Snippets */}
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-[13px] font-semibold text-ink">接入示例</div>
              <span className="text-[11px] text-ink-3">
                把 <code className="font-mono">{keyPlaceholder}</code> 换成上方任意一个已授权且启用中的 <code className="font-mono">csw-</code> 密钥
              </span>
            </div>
            <div className="mt-2 grid gap-3 xl:grid-cols-2">
              <div className="min-w-0">
                <div className="mb-1 text-[11px] font-medium text-ink-2">Claude Code</div>
                <CodeBlock code={claudeCommand} maxHeight="max-h-32" />
              </div>
              <div className="min-w-0">
                <div className="mb-1 text-[11px] font-medium text-ink-2">通用 mcpServers JSON（Claude Desktop / Cursor / Cherry Studio 等）</div>
                <CodeBlock code={jsonSnippet} maxHeight="max-h-44" />
              </div>
            </div>
          </div>

          {/* Recent calls */}
          {gateway.logs.length > 0 && (
            <div>
              <div className="flex items-center justify-between gap-2">
                <div className="text-[13px] font-semibold text-ink">最近调用</div>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<Trash2 className="h-3.5 w-3.5" />}
                  onClick={() => void clearLogs()}
                  loading={clearingLogs}
                >
                  清空日志
                </Button>
              </div>
              <ul className="mt-2 divide-y divide-line overflow-hidden rounded-xl border border-line">
                {gateway.logs.slice(0, 12).map((log) => (
                  <li key={log.id} className="px-3.5 py-2.5 text-xs">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="font-mono text-[11px] text-ink-3">{formatTime(log.ts)}</span>
                      <Badge tone={log.status === 'success' ? 'ok' : 'err'}>{log.status === 'success' ? '成功' : '失败'}</Badge>
                      <span className="text-ink-3">{log.keyName}</span>
                      <span className="rounded bg-surface-3 px-1.5 py-0.5 text-[10.5px] text-ink-3">
                        {log.action === 'tool' ? '工具' : log.action === 'resource' ? '资源' : 'Prompt'}
                      </span>
                      <code className="break-all rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-ink-2">{log.target}</code>
                      <span className="ml-auto text-[11px] text-ink-3">{formatDuration(log.durationMs)}</span>
                    </div>
                    {log.error && <div className="mt-1 break-words text-[11.5px] text-err">{truncate(log.error, 240)}</div>}
                  </li>
                ))}
              </ul>
              {gateway.logs.length > 12 && (
                <div className="mt-1.5 text-[11px] text-ink-3">仅显示最近 12 条，共 {gateway.logs.length} 条（最多保留 200 条）</div>
              )}
            </div>
          )}

          {gateway.servers.length > 0 && gateway.stats.totalTools === 0 && gateway.enabled && (
            <div className="flex items-start gap-2 rounded-xl border border-line bg-surface-2/60 px-3.5 py-2.5 text-[11.5px] leading-relaxed text-ink-3">
              <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>当前没有已连接的服务器，Agent 会看到空的工具列表。请确认服务器已启用并连接成功；网关在收到列表请求时也会自动尝试连接它们。</span>
            </div>
          )}
        </div>
      )}

      <Modal
        open={Boolean(toolsKey)}
        onClose={() => {
          if (!savingTools) setToolsKey(null)
        }}
        size="md"
        title={`工具权限 · ${toolsKey?.name || ''}`}
        description="在 mcpAccess 服务器范围之内进一步限制该密钥可调用的具体工具（含 web_search、memory_*、knowledge_*、skill_* 等内置工具）。未列入白名单的工具不会出现在 tools/list，调用时返回未授权错误。"
        icon={
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
            <Wrench className="h-4 w-4" />
          </span>
        }
      >
        {toolsKey && (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-surface-2/50 px-3.5 py-3">
              <div className="min-w-0">
                <div className="text-[13px] font-medium text-ink">不限制工具</div>
                <p className="mt-0.5 text-[11.5px] leading-relaxed text-ink-3">允许调用 mcpAccess 范围内全部当前暴露的工具（默认）</p>
              </div>
              <Switch
                checked={toolsUnrestricted}
                onChange={(next) => {
                  setToolsUnrestricted(next)
                  if (!next) {
                    const draft: Record<string, boolean> = {}
                    const existing = Array.isArray(toolsKey.mcpTools) ? toolsKey.mcpTools : []
                    for (const name of existing) draft[name] = true
                    setToolsDraft(draft)
                  }
                }}
                label="不限制工具"
              />
            </div>

            {!toolsUnrestricted && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-ink-3">
                  <span>
                    已勾选 <span className="font-semibold text-ink">{selectedToolCount}</span> 个工具
                    {selectedToolCount === 0 && '（未勾选任何工具将不允许调用任何 MCP 工具）'}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      className="text-brand hover:underline"
                      onClick={() => {
                        const draft: Record<string, boolean> = {}
                        for (const tool of availableTools) draft[tool.name] = true
                        for (const name of Array.isArray(toolsKey.mcpTools) ? toolsKey.mcpTools : []) draft[name] = true
                        setToolsDraft(draft)
                      }}
                    >
                      全选
                    </button>
                    <button type="button" className="text-ink-2 hover:underline" onClick={() => setToolsDraft({})}>
                      清空
                    </button>
                  </div>
                </div>
                {groupedTools.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-line bg-surface-2/40 px-3.5 py-4 text-xs text-ink-3">
                    当前没有已暴露的工具：请先连接 MCP 服务器，或在「内置联网工具 / 知识库 / 记忆 / Skills」中启用相应能力。
                  </p>
                ) : (
                  <div className="scroll-area max-h-[min(50vh,420px)] overflow-auto rounded-xl border border-line">
                    {groupedTools.map(([group, tools]) => (
                      <div key={group} className="border-b border-line last:border-b-0">
                        <div className="sticky top-0 z-10 bg-surface-2 px-3.5 py-1.5 text-[10.5px] font-semibold uppercase tracking-[0.1em] text-ink-3">{group}</div>
                        <ul className="divide-y divide-line">
                          {tools.map((tool) => (
                            <li key={tool.name}>
                              <label className="flex cursor-pointer items-center gap-2.5 px-3.5 py-2 text-xs hover:bg-surface-2/60">
                                <input
                                  type="checkbox"
                                  className="h-3.5 w-3.5 shrink-0"
                                  checked={Boolean(toolsDraft[tool.name])}
                                  onChange={(event) => setToolsDraft((prev) => ({ ...prev, [tool.name]: event.target.checked }))}
                                />
                                <code className="break-all font-mono text-[11.5px] text-ink">{tool.name}</code>
                              </label>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                )}
                {Array.isArray(toolsKey.mcpTools) && (
                  <p className="text-[11px] leading-relaxed text-ink-3">
                    当前白名单（{toolsKey.mcpTools.length} 个）：<code className="font-mono">{toolsKey.mcpTools.join(', ') || '（空）'}</code>
                  </p>
                )}
              </>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <Button variant="secondary" size="sm" onClick={() => setToolsKey(null)} disabled={savingTools}>
                取消
              </Button>
              <Button variant="primary" size="sm" loading={savingTools} onClick={() => void saveTools()}>
                保存工具权限
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </Card>
  )
}

function StatTile({
  icon,
  label,
  value,
  hint
}: {
  icon: React.ReactNode
  label: string
  value: string
  hint: string
}) {
  return (
    <div className="rounded-xl border border-line bg-surface-2/50 px-3 py-2.5">
      <div className="flex items-center gap-1.5 text-[11px] font-medium text-ink-3">
        {icon}
        {label}
      </div>
      <div className="mt-1 flex items-baseline gap-1.5">
        <span className="text-lg font-semibold tracking-tight text-ink">{value}</span>
        <span className="truncate text-[11px] text-ink-3">{hint}</span>
      </div>
    </div>
  )
}