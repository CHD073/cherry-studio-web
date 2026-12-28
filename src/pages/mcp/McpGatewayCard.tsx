import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowRight,
  Database,
  Globe,
  KeyRound,
  Plug,
  RefreshCw,
  Trash2,
  Wrench
} from 'lucide-react'
import type { McpGatewayState, McpServerView, McpStatus } from '../../../shared/types'
import { api, errorMessage } from '../../api'
import { cn, formatDuration, formatNumber, formatTime, truncate } from '../../utils'
import {
  Badge,
  Button,
  Card,
  CodeBlock,
  CopyButton,
  Disclosure,
  Dot,
  Notice,
  SectionTitle,
  Segmented,
  Spinner,
  StatCard,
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
 * Streamlined MCP aggregated gateway view:
 * endpoint & switch, stats, server prefix overview, client snippets, recent logs,
 * and a clean shortcut to the unified Keys & Permissions page.
 */
export function McpGatewayCard({
  servers,
  onOpenKeys,
  refreshKey = 0
}: {
  servers: McpServerView[]
  onOpenKeys?: () => void
  /** Bump to force a reload (e.g. after built-in web tools config changed). */
  refreshKey?: number
}) {
  const { toast } = useToast()
  const [gateway, setGateway] = useState<McpGatewayState | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [toggling, setToggling] = useState(false)
  const [clearingLogs, setClearingLogs] = useState(false)
  const [snippetTab, setSnippetTab] = useState<'claude' | 'json'>('claude')
  const loadedRef = useRef(false)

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
      const res = await api.getMcpGateway(true)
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
      setGateway((prev) => ({ ...res, logs: prev?.logs ?? res.logs ?? [] }))
      toast(next ? 'MCP 聚合网关已启用' : 'MCP 聚合网关已停用')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setToggling(false)
    }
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

  if (!gateway && loading) {
    return (
      <Card className="flex items-center justify-center gap-2.5 py-16 text-sm text-ink-2">
        <Spinner className="h-5 w-5 text-brand" />
        正在载入 MCP 聚合网关状态…
      </Card>
    )
  }

  if (!gateway && loadError) {
    return (
      <Card>
        <Notice tone="err">{loadError}</Notice>
      </Card>
    )
  }

  if (!gateway) return null

  const activeServers = gateway.servers.filter((server) => server.enabled && server.status === 'connected').length
  const allowedKeys = gateway.keys.filter((key) => key.enabled && key.mcpAccess !== 'none').length
  const endpoint = gateway.endpoint || ''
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
    <div className="space-y-5">
      {/* Status & endpoint bar */}
      <Card>
        <SectionTitle
          icon={<Globe className="h-4 w-4" />}
          title={
            <span className="inline-flex flex-wrap items-center gap-2">
              MCP 聚合网关
              <Badge tone={gateway.enabled ? 'ok' : 'neutral'} icon={<Dot tone={gateway.enabled ? 'ok' : 'neutral'} />}>
                {gateway.enabled ? '运行中' : '已停用'}
              </Badge>
            </span>
          }
          subtitle="将已连接的 MCP 服务器与内置工具聚合为单一 Streamable HTTP 端点。"
          actions={
            <>
              <Button
                variant="ghost"
                size="icon-sm"
                icon={<RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />}
                onClick={() => void load(true)}
                disabled={loading}
                title="刷新状态"
                aria-label="刷新 MCP 网关状态"
              />
              <Switch
                checked={gateway.enabled}
                onChange={(next) => void toggleGateway(next)}
                disabled={toggling}
                size="md"
                label="启用 MCP 聚合网关"
              />
            </>
          }
        />

        <div className="mt-4 flex items-center gap-3 rounded-xl border border-line bg-surface-2/70 px-3.5 py-2.5">
          <div className="min-w-0 flex-1">
            <div className="text-[11px] font-medium uppercase tracking-wider text-ink-3">Streamable HTTP 端点</div>
            <code className="mt-0.5 block truncate font-mono text-[13px] text-ink" title={gateway.endpoint}>
              {gateway.endpoint}
            </code>
          </div>
          <CopyButton text={gateway.endpoint} label="复制" size="sm" variant="secondary" />
        </div>

        {!gateway.enabled && (
          <Notice tone="warn" className="mt-3.5">
            聚合网关已停用，访问 /mcp 将返回 503。
          </Notice>
        )}
      </Card>

      {/* Metrics */}
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <StatCard icon={<Plug className="h-4 w-4" />} label="聚合服务器" value={`${activeServers}/${gateway.servers.length}`} unit="已连接" tone={activeServers > 0 ? 'ok' : 'neutral'} />
        <StatCard icon={<Wrench className="h-4 w-4" />} label="可调用工具" value={String(gateway.stats.totalTools)} unit="个" hint="服务器 + 内置工具" tone="brand" />
        <StatCard icon={<Database className="h-4 w-4" />} label="资源 / Prompt" value={`${gateway.stats.totalResources} / ${gateway.stats.totalPrompts}`} tone="info" />
        <StatCard icon={<RefreshCw className="h-4 w-4" />} label="累计调用" value={formatNumber(gateway.stats.totalRequests)} unit="次" hint={`成功 ${formatNumber(gateway.stats.successRequests)} 次`} />
      </div>

      {/* Main two-column workspace: Snippets + Access shortcut | Server prefixes */}
      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-2">
        <Card className="min-w-0">
          <SectionTitle
            title="客户端接入示例"
            subtitle="将 <网关密钥> 替换为「密钥与权限」中已授权的 csw- 密钥。"
            actions={
              <Segmented<'claude' | 'json'>
                size="sm"
                value={snippetTab}
                onChange={setSnippetTab}
                options={[
                  { value: 'claude', label: 'Claude Code' },
                  { value: 'json', label: 'mcpServers JSON' }
                ]}
              />
            }
          />
          <div className="mt-4">
            <CodeBlock code={snippetTab === 'claude' ? claudeCommand : jsonSnippet} maxHeight="max-h-56" />
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-surface-2/60 px-3.5 py-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand">
                <KeyRound className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <div className="text-[13px] font-semibold text-ink">
                  {allowedKeys} / {gateway.keys.length} 个密钥可访问 MCP
                </div>
                <div className="text-xs text-ink-3">按密钥控制可访问的服务器范围与工具白名单</div>
              </div>
            </div>
            {onOpenKeys && (
              <Button variant="secondary" size="sm" onClick={onOpenKeys}>
                管理密钥权限
                <ArrowRight className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>
        </Card>

        <Card className="min-w-0">
          <SectionTitle
            title="已聚合服务器与工具前缀"
            subtitle="工具与 Prompt 名称统一格式为「前缀__原名」，内置工具无需前缀。"
          />
          {gateway.servers.length === 0 && gateway.builtinTools.length === 0 ? (
            <div className="mt-4 rounded-xl border border-dashed border-line px-4 py-8 text-center text-xs text-ink-3">
              还没有可聚合的服务器或内置工具。
            </div>
          ) : (
            <ul className="mt-4 divide-y divide-line overflow-hidden rounded-xl border border-line">
              {gateway.servers.map((server) => {
                const meta = STATUS_META[server.status]
                return (
                  <li key={server.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3.5 py-2.5 text-xs">
                    <span className="truncate text-[13px] font-medium text-ink">{server.name}</span>
                    <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11.5px] text-ink-2">{server.slug}</code>
                    {!server.enabled ? (
                      <Badge tone="neutral">已停用</Badge>
                    ) : (
                      <Badge tone={meta.tone} icon={<Dot tone={meta.tone} pulse={server.status === 'connecting'} />}>
                        {meta.label}
                      </Badge>
                    )}
                    <span className="ml-auto text-xs text-ink-3 tabular-nums">
                      {server.tools} 工具 · {server.resources} 资源 · {server.prompts} Prompt
                    </span>
                  </li>
                )
              })}
              {gateway.builtinTools.length > 0 && (
                <li className="flex flex-wrap items-center gap-x-2 gap-y-1.5 px-3.5 py-2.5 text-xs">
                  <span className="text-[13px] font-medium text-ink">内置工具</span>
                  <Badge tone="brand">内置</Badge>
                  <span className="ml-auto flex flex-wrap items-center gap-1">
                    {gateway.builtinTools.map((name) => (
                      <code key={name} className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-ink-2">
                        {name}
                      </code>
                    ))}
                  </span>
                </li>
              )}
            </ul>
          )}

          <Disclosure title="命名与连接规则" className="mt-4">
            只有「已启用且已连接」的服务器会暴露给 Agent；资源 URI 使用 <code className="font-mono">cherry-mcp://</code> 地址。若收到列表请求时有已启用服务器尚未连接，网关会自动尝试连接。
          </Disclosure>
        </Card>
      </div>

      {/* Recent MCP calls */}
      {gateway.logs.length > 0 && (
        <Card>
          <SectionTitle
            title={`最近调用记录（${Math.min(gateway.logs.length, 15)} / ${gateway.logs.length}）`}
            subtitle="按时间倒序展示最近的工具、资源与 Prompt 调用。"
            actions={
              <Button variant="danger-ghost" size="sm" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => void clearLogs()} loading={clearingLogs}>
                清空日志
              </Button>
            }
          />
          <ul className="mt-4 divide-y divide-line overflow-hidden rounded-xl border border-line">
            {gateway.logs.slice(0, 15).map((log) => (
              <li key={log.id} className="px-4 py-2.5 text-xs">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="font-mono text-xs text-ink-3 tabular-nums">{formatTime(log.ts)}</span>
                  <Badge tone={log.status === 'success' ? 'ok' : 'err'}>{log.status === 'success' ? '成功' : '失败'}</Badge>
                  <span className="text-ink-2">{log.keyName}</span>
                  <span className="rounded bg-surface-3 px-1.5 py-0.5 text-[11px] text-ink-3">
                    {log.action === 'tool' ? '工具' : log.action === 'resource' ? '资源' : 'Prompt'}
                  </span>
                  <code className="break-all rounded bg-surface-2 px-1.5 py-0.5 font-mono text-xs text-ink">{log.target}</code>
                  <span className="ml-auto font-mono text-xs text-ink-3 tabular-nums">{formatDuration(log.durationMs)}</span>
                </div>
                {log.error && <div className="mt-1 break-words text-xs text-err">{truncate(log.error, 240)}</div>}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  )
}