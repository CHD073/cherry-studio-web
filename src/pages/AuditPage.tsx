import { useRefreshOnRouteActive } from '../hooks/useRefreshOnRouteActive'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { CircleAlert, CircleCheck, FileClock, RefreshCw, Search, ShieldAlert, Trash2 } from 'lucide-react'
import type { AuditLogEntry } from '../../shared/types'
import { api, errorMessage } from '../api'
import { cn, formatNumber, formatTime } from '../utils'
import {
  Badge,
  Button,
  Card,
  ConfirmModal,
  Disclosure,
  EmptyState,
  Input,
  PageHeader,
  PageState,
  Segmented,
  StatCard,
  useToast
} from '../components/ui'

type MethodFilter = 'ALL' | 'POST' | 'PATCH' | 'DELETE'
type StatusFilter = 'all' | 'ok' | 'err'

const ACTOR_LABEL: Record<string, string> = {
  'admin-token': '管理员令牌',
  'admin-token-invalid': '无效令牌',
  anonymous: '未认证',
  public: '公开（无鉴权）',
  open: '开放模式'
}

/**
 * Full admin audit trail page (extracted from OverviewPage): shows up to 500 write operations
 * from GET /api/audit with method, status, and keyword filtering.
 */
export function AuditPage() {
  const { toast } = useToast()
  const [logs, setLogs] = useState<AuditLogEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [search, setSearch] = useState('')
  const [methodFilter, setMethodFilter] = useState<MethodFilter>('ALL')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [confirmClear, setConfirmClear] = useState(false)
  const [clearing, setClearing] = useState(false)

  const load = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true)
      setLoadError('')
    }
    try {
      const res = await api.getAudit()
      setLogs(res.logs || [])
    } catch (error) {
      if (!silent) setLoadError(errorMessage(error))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useRefreshOnRouteActive('audit', () => {
    void load(true)
  })

  const handleClear = async () => {
    setClearing(true)
    try {
      await api.clearAuditLogs()
      setLogs([])
      setConfirmClear(false)
      toast('已清空审计日志')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setClearing(false)
    }
  }

  const stats = useMemo(() => {
    const okCount = logs.filter((entry) => entry.ok).length
    const failCount = logs.length - okCount
    const deleteCount = logs.filter((entry) => entry.method === 'DELETE').length
    return { total: logs.length, okCount, failCount, deleteCount }
  }, [logs])

  const filtered = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    return logs.filter((entry) => {
      if (methodFilter !== 'ALL' && entry.method !== methodFilter) return false
      if (statusFilter === 'ok' && !entry.ok) return false
      if (statusFilter === 'err' && entry.ok) return false
      if (!keyword) return true
      const actorText = ACTOR_LABEL[entry.actor] || entry.actor
      return [entry.path, entry.method, String(entry.status), entry.actor, actorText].some((item) =>
        item.toLowerCase().includes(keyword)
      )
    })
  }, [logs, methodFilter, statusFilter, search])

  return (
    <div>
      <PageHeader
        eyebrow="系统"
        title="审计日志"
        description="追踪所有管理端写操作（创建、修改、删除）以及失败或未授权的请求记录。"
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
            <Button
              variant="danger-ghost"
              size="sm"
              icon={<Trash2 className="h-3.5 w-3.5" />}
              onClick={() => setConfirmClear(true)}
              disabled={logs.length === 0}
            >
              清空审计
            </Button>
          </>
        }
      />

      {loading && logs.length === 0 ? (
        <PageState kind="loading" message="正在载入审计日志…" />
      ) : loadError && logs.length === 0 ? (
        <PageState kind="error" message={loadError} onRetry={() => void load()} />
      ) : (
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
            <StatCard icon={<FileClock className="h-4 w-4" />} label="审计记录" value={formatNumber(stats.total)} unit="条" hint="服务端最多保留 500 条" />
            <StatCard icon={<CircleCheck className="h-4 w-4" />} label="成功操作" value={formatNumber(stats.okCount)} unit="次" tone="ok" />
            <StatCard
              icon={<CircleAlert className="h-4 w-4" />}
              label="失败 / 未授权"
              value={formatNumber(stats.failCount)}
              unit="次"
              tone={stats.failCount > 0 ? 'err' : 'neutral'}
            />
            <StatCard
              icon={<ShieldAlert className="h-4 w-4" />}
              label="删除类操作"
              value={formatNumber(stats.deleteCount)}
              unit="次"
              tone={stats.deleteCount > 0 ? 'warn' : 'neutral'}
            />
          </div>

          <Card padded={false} className="overflow-hidden">
            <div className="flex flex-col gap-3 border-b border-line px-5 py-3.5 lg:flex-row lg:items-center lg:justify-between">
              <div className="relative w-full lg:w-72">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-3" />
                <Input
                  inputSize="sm"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="筛选接口路径、状态码或操作者…"
                  className="pl-8"
                  aria-label="筛选审计日志"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Segmented<MethodFilter>
                  size="sm"
                  value={methodFilter}
                  onChange={setMethodFilter}
                  options={[
                    { value: 'ALL', label: '全部方法' },
                    { value: 'POST', label: 'POST' },
                    { value: 'PATCH', label: 'PATCH' },
                    { value: 'DELETE', label: 'DELETE' }
                  ]}
                />
                <Segmented<StatusFilter>
                  size="sm"
                  value={statusFilter}
                  onChange={setStatusFilter}
                  options={[
                    { value: 'all', label: '全部结果' },
                    { value: 'ok', label: '成功' },
                    { value: 'err', label: '异常' }
                  ]}
                />
              </div>
            </div>

            {logs.length === 0 ? (
              <div className="p-6">
                <EmptyState
                  icon={<FileClock className="h-6 w-6" />}
                  title="暂无审计记录"
                  description="在管理界面执行新增、修改或删除操作后，这里会自动记录每次请求的接口路径与执行结果。"
                />
              </div>
            ) : filtered.length === 0 ? (
              <div className="px-5 py-12 text-center text-[13px] text-ink-2">
                没有符合筛选条件的审计记录。
                <button
                  type="button"
                  className="ml-1 font-medium text-brand hover:underline"
                  onClick={() => {
                    setSearch('')
                    setMethodFilter('ALL')
                    setStatusFilter('all')
                  }}
                >
                  重置筛选
                </button>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-[13px]">
                  <thead>
                    <tr className="border-b border-line bg-surface-2/60 text-xs font-medium text-ink-3">
                      <th className="whitespace-nowrap px-5 py-2.5">时间</th>
                      <th className="whitespace-nowrap px-3 py-2.5">方法</th>
                      <th className="px-3 py-2.5">接口路径</th>
                      <th className="whitespace-nowrap px-3 py-2.5">状态</th>
                      <th className="whitespace-nowrap px-5 py-2.5 text-right">操作者</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {filtered.map((entry) => (
                      <tr key={entry.id} className="transition-colors hover:bg-surface-2/40">
                        <td className="whitespace-nowrap px-5 py-3 font-mono text-xs text-ink-3 tabular-nums">
                          {formatTime(entry.ts)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-3">
                          <Badge
                            tone={
                              entry.method === 'DELETE'
                                ? 'err'
                                : entry.method === 'POST'
                                  ? 'ok'
                                  : entry.method === 'PATCH'
                                    ? 'info'
                                    : 'neutral'
                            }
                          >
                            {entry.method}
                          </Badge>
                        </td>
                        <td className="px-3 py-3">
                          <code className="break-all rounded bg-surface-2 px-1.5 py-0.5 font-mono text-xs text-ink">
                            {entry.path}
                          </code>
                        </td>
                        <td className="whitespace-nowrap px-3 py-3 font-mono text-xs tabular-nums">
                          <span className={cn('font-medium', entry.ok ? 'text-ok' : 'text-err')}>{entry.status}</span>
                        </td>
                        <td className="whitespace-nowrap px-5 py-3 text-right text-xs text-ink-2">
                          {ACTOR_LABEL[entry.actor] || entry.actor}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <Disclosure title="审计记录范围说明">
            仅记录管理端写操作（POST / PUT / PATCH / DELETE）的元数据（时间、方法、路径、HTTP 状态与认证主体），不保存请求体与密钥明文；最多保留最近 500 条记录。
          </Disclosure>
        </div>
      )}

      <ConfirmModal
        open={confirmClear}
        onClose={() => {
          if (!clearing) setConfirmClear(false)
        }}
        onConfirm={() => void handleClear()}
        loading={clearing}
        title="清空全部审计日志？"
        message="将删除当前保存的所有管理端操作审计记录，此操作不可撤销。"
        confirmLabel="清空审计"
      />
    </div>
  )
}
