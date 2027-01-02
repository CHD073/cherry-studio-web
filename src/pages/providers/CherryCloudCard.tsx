import { useCallback, useEffect, useRef, useState } from 'react'
import {
  CircleAlert,
  Cloud,
  ExternalLink,
  Gauge,
  KeyRound,
  LogOut,
  Pencil,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Zap
} from 'lucide-react'
import { CHERRY_CLOUD_PROVIDER_ID, type CherryCloudQuotaPool, type CherryCloudQuotaWindow, type CherryCloudStatus, type ModelConfig, type TestResult } from '../../../shared/types'
import { api, errorMessage } from '../../api'
import { capabilityLabel, modelMetaSummary } from '../../modelMeta'
import { cn, formatDuration, formatTime } from '../../utils'
import {
  Badge,
  Button,
  Card,
  Field,
  Input,
  Notice,
  SectionTitle,
  Spinner,
  Switch,
  useToast
} from '../../components/ui'
import { ModelMetaModal } from './ModelMetaModal'
import { ProviderQuotaPanel } from './ProviderQuotaPanel'

type BusyAction = 'login' | 'cancel' | 'refresh' | 'logout' | 'toggle' | 'complete' | ''

export interface CherryCloudSummary {
  phase: CherryCloudStatus['phase']
  connected: boolean
  enabled: boolean
  planName?: string
  modelCount: number
}

/**
 * Cherry Plus / Cherry Cloud account panel: web-side OAuth login (PKCE + Ed25519 device key),
 * loopback callback with manual callback-URL completion for remote deployments, entitled model
 * listing and sign-out. Raw tokens and device keys never leave the server.
 *
 * Rendered as a standalone card by default, or embedded in the provider workspace (`embedded`),
 * where the parent list shows the login status reported through `onStatusChange`.
 */
export function CherryCloudCard({
  onOpenGateway,
  embedded = false,
  onStatusChange
}: {
  onOpenGateway?: () => void
  embedded?: boolean
  onStatusChange?: (summary: CherryCloudSummary) => void
}) {
  const { toast } = useToast()
  const [status, setStatus] = useState<CherryCloudStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [busy, setBusy] = useState<BusyAction>('')
  const [quotaRefreshing, setQuotaRefreshing] = useState(false)
  const [manualOpen, setManualOpen] = useState(false)
  const [callbackUrl, setCallbackUrl] = useState('')
  const [actionError, setActionError] = useState('')
  const [editModel, setEditModel] = useState<ModelConfig | null>(null)
  const [busyModelId, setBusyModelId] = useState<string | null>(null)
  const [testingModels, setTestingModels] = useState<Record<string, boolean>>({})
  const [modelTests, setModelTests] = useState<Record<string, TestResult>>({})
  const handledHashRef = useRef(false)
  const statusCallbackRef = useRef(onStatusChange)
  statusCallbackRef.current = onStatusChange

  // Report login status to the parent list (embedded mode) whenever it changes.
  useEffect(() => {
    if (!status) return
    statusCallbackRef.current?.({
      phase: status.phase,
      connected: Boolean(status.connected),
      enabled: status.enabled !== false,
      planName: status.plan?.name,
      modelCount: status.models.length
    })
  }, [status])

  const load = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true)
      setLoadError('')
    }
    try {
      setStatus(await api.getCherryCloud())
    } catch (error) {
      if (!silent) setLoadError(errorMessage(error))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // Opening the Cherry Plus workspace refreshes models + quota once when the quota snapshot is
  // missing or older than 2 minutes (does not block the UI or other actions).
  const autoRefreshTriedRef = useRef(false)
  useEffect(() => {
    if (autoRefreshTriedRef.current || !status || status.phase !== 'signed-in' || !status.connected) return
    const updatedAt = status.quotaUpdatedAt ? Date.parse(status.quotaUpdatedAt) : 0
    if (updatedAt && Date.now() - updatedAt < 2 * 60_000) return
    autoRefreshTriedRef.current = true
    setQuotaRefreshing(true)
    api
      .refreshCherryCloud()
      .then((next) => {
        if (next.phase === 'signed-in') setStatus(next)
      })
      .catch(() => {
        // Keep the last known quota snapshot; the user can retry with 「同步模型与额度」.
      })
      .finally(() => setQuotaRefreshing(false))
  }, [status])

  // Show a toast after the OAuth loopback redirects back to /#/providers?cherry=success|error.
  useEffect(() => {
    if (handledHashRef.current) return
    const hash = window.location.hash
    const queryIndex = hash.indexOf('?')
    if (queryIndex < 0) return
    const params = new URLSearchParams(hash.slice(queryIndex + 1))
    const result = params.get('cherry')
    if (!result) return
    handledHashRef.current = true
    if (result === 'success') toast('Cherry Cloud 登录成功，正在同步模型')
    else toast(`Cherry Cloud 登录失败：${params.get('reason') || '授权未完成'}`, 'error')
    const cleanHash = hash.slice(0, queryIndex)
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${cleanHash || '#/providers'}`)
  }, [toast])

  // While a browser authorization is pending, poll status until the loopback/manual exchange finishes.
  useEffect(() => {
    if (status?.phase !== 'pending') return
    const timer = window.setInterval(async () => {
      try {
        const next = await api.getCherryCloud()
        if (next.phase !== 'pending') {
          setStatus(next)
          if (next.phase === 'signed-in') toast('Cherry Cloud 登录成功')
        }
      } catch {
        // transient poll error; keep waiting
      }
    }, 1500)
    return () => window.clearInterval(timer)
  }, [status?.phase, toast])

  const startLogin = async () => {
    if (busy) return
    setBusy('login')
    setActionError('')
    try {
      const next = await api.startCherryCloudLogin()
      setStatus(next)
      if (next.login?.authorizationUrl) {
        const opened = window.open(next.login.authorizationUrl, '_blank', 'noopener,noreferrer')
        toast(opened ? '已打开 Cherry Cloud 登录页，请在新窗口完成登录' : '请点击「打开 Cherry Cloud 登录页」完成登录')
      } else if (next.connected) {
        toast('Cherry Cloud 已登录')
      }
    } catch (error) {
      const message = errorMessage(error)
      setActionError(message)
      toast(message, 'error')
    } finally {
      setBusy('')
    }
  }

  const cancelLogin = async () => {
    if (busy) return
    setBusy('cancel')
    setActionError('')
    try {
      setStatus(await api.cancelCherryCloudLogin())
      setManualOpen(false)
      setCallbackUrl('')
      toast('已取消 Cherry Cloud 登录')
    } catch (error) {
      const message = errorMessage(error)
      setActionError(message)
      toast(message, 'error')
    } finally {
      setBusy('')
    }
  }

  const completeManual = async () => {
    const raw = callbackUrl.trim()
    if (!raw || busy) return
    setBusy('complete')
    setActionError('')
    try {
      const next = await api.completeCherryCloudLogin(raw)
      setStatus(next)
      setManualOpen(false)
      setCallbackUrl('')
      if (next.connected) toast('Cherry Cloud 登录成功')
      else toast(next.lastError || '模型同步未完成，请稍后点击「同步模型」重试', 'error')
    } catch (error) {
      const message = errorMessage(error)
      setActionError(message)
      toast(message, 'error')
    } finally {
      setBusy('')
    }
  }

  const refreshModels = async () => {
    if (busy) return
    setBusy('refresh')
    setActionError('')
    try {
      const next = await api.refreshCherryCloud()
      setStatus(next)
      toast(`Cherry Cloud 已刷新，当前可用模型 ${next.models.length} 个`)
    } catch (error) {
      const message = errorMessage(error)
      setActionError(message)
      toast(message, 'error')
    } finally {
      setBusy('')
    }
  }

  const toggleEnabled = async (enabled: boolean) => {
    if (busy) return
    setBusy('toggle')
    setActionError('')
    try {
      setStatus(await api.setCherryCloudEnabled(enabled))
      toast(enabled ? 'Cherry Plus 已在网关中启用' : 'Cherry Plus 已在网关中停用')
    } catch (error) {
      const message = errorMessage(error)
      setActionError(message)
      toast(message, 'error')
    } finally {
      setBusy('')
    }
  }

  const logout = async () => {
    if (busy) return
    setBusy('logout')
    setActionError('')
    try {
      setStatus(await api.logoutCherryCloud())
      setManualOpen(false)
      setCallbackUrl('')
      toast('已退出 Cherry Cloud 登录')
    } catch (error) {
      const message = errorMessage(error)
      setActionError(message)
      toast(message, 'error')
    } finally {
      setBusy('')
    }
  }

  const handleToggleModel = async (modelId: string, enabled: boolean) => {
    setBusyModelId(modelId)
    try {
      await api.updateModel(CHERRY_CLOUD_PROVIDER_ID, { modelId, enabled })
      setStatus((prev) =>
        prev
          ? {
              ...prev,
              models: prev.models.map((item) => (item.id === modelId ? { ...item, enabled } : item))
            }
          : prev
      )
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setBusyModelId(null)
    }
  }

  const handleTestModel = async (modelId: string) => {
    if (testingModels[modelId]) return
    setTestingModels((prev) => ({ ...prev, [modelId]: true }))
    try {
      const result = await api.testProviderModel(CHERRY_CLOUD_PROVIDER_ID, { modelId })
      setModelTests((prev) => ({ ...prev, [modelId]: result }))
      if (!result.ok) {
        toast(`模型 ${modelId} 连接失败：${result.message}`, 'error')
      }
    } catch (error) {
      const message = errorMessage(error)
      setModelTests((prev) => ({ ...prev, [modelId]: { ok: false, message, latencyMs: 0, modelId } }))
      toast(`模型 ${modelId} 连接失败：${message}`, 'error')
    } finally {
      setTestingModels((prev) => {
        const next = { ...prev }
        delete next[modelId]
        return next
      })
    }
  }

  const phase = status?.phase || 'signed-out'
  const connected = Boolean(status?.connected)
  const errorText = actionError || status?.lastError || ''

  const headerActions = (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {connected && (
        <div className="flex items-center gap-2 rounded-lg border border-line bg-surface-2 px-2.5 py-1.5">
          <span className="text-[12px] font-medium text-ink-2">在网关中启用</span>
          <Switch checked={status?.enabled !== false} onChange={(next) => void toggleEnabled(next)} disabled={Boolean(busy)} label="在网关中启用 Cherry Plus" />
        </div>
      )}
      {connected && (
        <>
          <Button
            variant="ghost"
            size="sm"
            icon={<RefreshCw className={cn('h-3.5 w-3.5', busy === 'refresh' && 'animate-spin')} />}
            onClick={() => void refreshModels()}
            loading={busy === 'refresh'}
            disabled={Boolean(busy) && busy !== 'refresh'}
          >
            同步模型与额度
          </Button>
          <Button
            variant="danger-ghost"
            size="sm"
            icon={<LogOut className="h-3.5 w-3.5" />}
            onClick={() => void logout()}
            loading={busy === 'logout'}
            disabled={Boolean(busy) && busy !== 'logout'}
          >
            退出登录
          </Button>
        </>
      )}
    </div>
  )

  const body = (
    <>
      {loading && !status ? (
        <div className="mt-4 flex items-center justify-center gap-2.5 rounded-xl border border-line bg-surface-2/40 py-8 text-sm text-ink-2">
          <Spinner className="h-4 w-4 text-brand" />
          正在读取 Cherry Cloud 登录状态…
        </div>
      ) : !status && loadError ? (
        <div className="mt-4 rounded-xl border border-err/25 bg-err-soft px-3.5 py-3 text-[13px] text-err">
          <div className="flex items-start gap-2">
            <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <span className="min-w-0 flex-1 break-words">读取 Cherry Cloud 状态失败：{loadError}</span>
            <Button variant="secondary" size="xs" onClick={() => void load()}>
              重试
            </Button>
          </div>
        </div>
      ) : status ? (
        <div className="mt-4">
          {phase === 'signed-out' && (
            <div className="rounded-xl border border-line bg-surface-2/40 px-4 py-4">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
                    <KeyRound className="h-3.5 w-3.5 text-brand" />
                    使用 Cherry Cloud 账号登录
                  </div>
                  <p className="mt-1 max-w-3xl text-[12px] leading-relaxed text-ink-2">
                    点击登录后会在新窗口打开 Cherry Cloud 网页，完成登录 / 扫码授权后自动回到本页面；当前服务器区域：
                    <span className="font-medium text-ink">{status.edition === 'cn' ? '国内版（cloud.cherryai.com.cn）' : '国际版（cloud.cherryai.com）'}</span>
                    。如果 Cherry Studio 桌面端已登录，不影响桌面端会话。
                  </p>
                </div>
                <Button
                  variant="primary"
                  size="md"
                  icon={<Sparkles className="h-4 w-4" />}
                  onClick={() => void startLogin()}
                  loading={busy === 'login'}
                  disabled={Boolean(busy) && busy !== 'login'}
                  className="shrink-0"
                >
                  登录 Cherry Cloud
                </Button>
              </div>
              {errorText && (
                <Notice tone="err" icon={<CircleAlert className="h-4 w-4" />} className="mt-3">
                  {errorText}
                </Notice>
              )}
            </div>
          )}

          {phase === 'pending' && status.login && (
            <div className="rounded-xl border border-warn/30 bg-warn-soft/60 px-4 py-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-warn/15 text-warn">
                  <ShieldCheck className="h-4.5 w-4.5" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-semibold text-ink">等待浏览器授权…</div>
                  <div className="mt-0.5 text-[11.5px] text-ink-2">
                    登录请求有效期至 {formatTime(status.login.expiresAt)}（{status.login.region === 'cn' ? '国内版' : '国际版'}）。在新窗口完成登录后本卡片会自动更新。
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="primary"
                    size="sm"
                    icon={<ExternalLink className="h-3.5 w-3.5" />}
                    onClick={() => window.open(status.login!.authorizationUrl, '_blank', 'noopener,noreferrer')}
                  >
                    打开 Cherry Cloud 登录页
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => void cancelLogin()} loading={busy === 'cancel'} disabled={Boolean(busy) && busy !== 'cancel'}>
                    取消登录
                  </Button>
                </div>
              </div>

              <div className="mt-3 rounded-lg border border-line bg-surface/70 px-3 py-2.5">
                <div className="text-[11px] font-medium text-ink-3">授权页面地址（若未自动弹出，可复制到浏览器打开）</div>
                <code className="mt-1 block break-all font-mono text-[11px] leading-relaxed text-ink-2">{status.login.authorizationUrl}</code>
              </div>

              <div className="mt-3">
                <button
                  type="button"
                  onClick={() => setManualOpen((prev) => !prev)}
                  className="text-[12px] font-medium text-brand hover:underline"
                >
                  {manualOpen ? '收起手动完成登录' : '无法自动回调？手动粘贴回调地址完成登录'}
                </button>
                {manualOpen && (
                  <div className="mt-2.5 rounded-xl border border-line bg-surface px-3.5 py-3">
                    <Field
                      label="Cherry Cloud 回调地址"
                      htmlFor="cherry-callback-url"
                      hint="当 Cherry Studio Web 部署在远程服务器时，浏览器登录后的 http://127.0.0.1:<端口>/cloud-auth/callback?... 地址可能无法打开：请复制浏览器地址栏中的完整 URL 粘贴到这里。"
                    >
                      <Input
                        id="cherry-callback-url"
                        value={callbackUrl}
                        onChange={(event) => setCallbackUrl(event.target.value)}
                        placeholder="http://127.0.0.1:xxxxx/cloud-auth/callback?authorization_id=...&state=...&handoff_code=..."
                        spellCheck={false}
                        autoComplete="off"
                      />
                    </Field>
                    <div className="mt-2.5 flex justify-end">
                      <Button
                        variant="primary"
                        size="sm"
                        icon={<ShieldCheck className="h-3.5 w-3.5" />}
                        onClick={() => void completeManual()}
                        loading={busy === 'complete'}
                        disabled={!callbackUrl.trim() || (Boolean(busy) && busy !== 'complete')}
                      >
                        提交回调地址完成登录
                      </Button>
                    </div>
                  </div>
                )}
              </div>

              {errorText && (
                <Notice tone="err" icon={<CircleAlert className="h-4 w-4" />} className="mt-3">
                  {errorText}
                </Notice>
              )}
            </div>
          )}

          {phase === 'signed-in' && status.account && (
            <div className="space-y-3.5">
              {status.enabled === false && (
                <Notice tone="warn" icon={<CircleAlert className="h-4 w-4" />}>
                  Cherry Plus 已在网关中停用：已登录状态保留，但模型不会出现在 /v1、Playground 与模型路由中。打开右上角「在网关中启用」即可恢复使用。
                </Notice>
              )}
              {errorText && (
                <Notice tone="err" icon={<CircleAlert className="h-4 w-4" />}>
                  {errorText}
                </Notice>
              )}
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <InfoTile label="账号" value={status.account.displayName || 'Cherry Cloud 用户'} hint={status.account.accountId.slice(0, 8) + '…'} />
                <InfoTile
                  label="套餐"
                  value={status.plan?.name || '未获取到套餐'}
                  hint={status.plan ? (status.plan.isFree ? '免费权益' : '付费订阅') : '点击同步模型重试'}
                />
                <InfoTile
                  label="登录有效期"
                  value={new Date(status.account.sessionExpiresAt).toLocaleDateString('zh-CN')}
                  hint={status.apiOrigin.replace(/^https?:\/\//, '')}
                />
                <InfoTile
                  label="可用模型"
                  value={`${status.models.length} 个`}
                  hint={status.lastSyncAt ? `上次同步 ${formatTime(status.lastSyncAt)}` : '尚未同步'}
                />
              </div>

              <QuotaSection
                pools={status.quotaPools || []}
                updatedAt={status.quotaUpdatedAt}
                refreshing={quotaRefreshing || busy === 'refresh'}
                onRefresh={() => void refreshModels()}
              />

              {status.models.length === 0 ? (
                <div className="rounded-xl border border-dashed border-line px-4 py-6 text-center text-[13px] text-ink-2">
                  已登录，但还没有同步到可用的 Cherry Plus 模型。
                  <button type="button" onClick={() => void refreshModels()} className="ml-1 font-medium text-brand hover:underline">
                    立即同步模型
                  </button>
                </div>
              ) : (
                <div>
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <div className="text-[12px] font-medium text-ink-2">
                      已授权模型（开启「对外显示」直接出现在 /v1/models；关闭仅隐藏单模型入口，仍可用于模型路由组与测试）
                    </div>
                    {onOpenGateway && (
                      <button type="button" onClick={onOpenGateway} className="inline-flex items-center gap-1 text-[12px] font-medium text-brand hover:underline">
                        前往 API 网关
                        <ExternalLink className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
                    {status.models.map((model) => {
                      const summary = modelMetaSummary(model)
                      const manualCount = model.manualFields?.length || 0
                      const busyModel = busyModelId === model.id
                      const isTesting = Boolean(testingModels[model.id])
                      const test = modelTests[model.id]
                      return (
                        <div key={model.id} className="flex h-full flex-col rounded-xl border border-line bg-surface-2/50 px-3.5 py-2.5">
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                              <span className="break-words text-[13px] font-semibold leading-5 text-ink">{model.name}</span>
                              {!model.enabled && (
                                <Badge tone="neutral" title="仅不对外显示，仍可作为模型路由组成员使用并测试连接">
                                  不对外显示
                                </Badge>
                              )}
                              {manualCount > 0 && <Badge tone="warn" title="手动编辑的字段在同步模型时会恢复为自动值">手动 {manualCount}</Badge>}
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              {busyModel && <Spinner className="mr-0.5 h-3.5 w-3.5" />}
                              {!isTesting && test && (
                                test.ok ? (
                                  <span
                                    className="inline-flex items-center rounded-md bg-ok-soft px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-ok"
                                    title={`连接成功 · 耗时 ${formatDuration(test.latencyMs)}`}
                                  >
                                    {formatDuration(test.latencyMs)}
                                  </span>
                                ) : (
                                  <span
                                    className="inline-flex max-w-[100px] items-center truncate rounded-md bg-err-soft px-1.5 py-0.5 text-[11px] font-medium text-err"
                                    title={test.message}
                                  >
                                    连接失败
                                  </span>
                                )
                              )}
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                icon={
                                  isTesting ? (
                                    <Spinner className="h-3.5 w-3.5 text-brand" />
                                  ) : (
                                    <Zap
                                      className={cn(
                                        'h-3.5 w-3.5',
                                        test ? (test.ok ? 'text-ok' : 'text-err') : 'text-ink-2'
                                      )}
                                    />
                                  )
                                }
                                onClick={() => void handleTestModel(model.id)}
                                disabled={busyModel || isTesting}
                                title={
                                  isTesting
                                    ? '正在测试模型连接…'
                                    : test?.ok
                                      ? `上次测试成功（${formatDuration(test.latencyMs)}），点击重测`
                                      : test
                                        ? `上次测试失败：${test.message}（点击重测）`
                                        : '测试模型连接'
                                }
                                aria-label={`测试模型 ${model.name} 连接`}
                              />
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                icon={<Pencil className="h-3.5 w-3.5" />}
                                onClick={() => setEditModel(model)}
                                disabled={busyModel}
                                title="编辑模型信息"
                                aria-label={`编辑模型 ${model.name}`}
                              />
                              <div
                                className="ml-0.5 flex items-center gap-1 rounded-lg border border-line/80 bg-surface px-1.5 py-0.5"
                                title={model.enabled ? '对外显示：已开启（出现在 /v1/models）' : '对外显示：已关闭（不对外显示，仍可用于模型路由组）'}
                              >
                                <span className="hidden text-[10.5px] text-ink-3 sm:inline">对外</span>
                                <Switch
                                  checked={model.enabled}
                                  onChange={(next) => void handleToggleModel(model.id, next)}
                                  disabled={busyModel}
                                  label={`${model.enabled ? '关闭' : '开启'}模型 ${model.name} 对外显示`}
                                />
                              </div>
                            </div>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5">
                            <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[10.5px] text-ink-2">{model.id}</code>
                            {(model.capabilities || []).map((capability) => (
                              <span key={capability} className="rounded-full bg-surface px-2 py-0.5 text-[10.5px] text-ink-3" title={capability}>
                                {capabilityLabel(capability)}
                              </span>
                            ))}
                          </div>
                          {summary && (
                            <div className="mt-1.5 break-words text-[11px] leading-relaxed text-ink-3" title={summary}>
                              {summary}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}

              <ProviderQuotaPanel
                providerId={CHERRY_CLOUD_PROVIDER_ID}
                models={status.models}
                onSaved={() => void load(true)}
              />

              <Notice tone="neutral" className="text-[11.5px]">
                模型调用通过 Cherry Cloud 的 <code className="font-mono">/v1/chat/completions</code> 接口发出，并携带设备签名与 Bearer accessToken；accessToken 过期时会自动使用 refreshToken 刷新。退出登录只会清除本服务端的会话，不会退出 Cherry Studio 桌面端。
              </Notice>
            </div>
          )}
        </div>
      ) : null}
      <ModelMetaModal
        providerId={CHERRY_CLOUD_PROVIDER_ID}
        model={editModel}
        isCloud
        onClose={() => setEditModel(null)}
        onSaved={(_result, message) => {
          setEditModel(null)
          toast(message)
          // The Cloud model edit returns the refreshed virtual provider; reload the full status (models + quota).
          void load(true)
        }}
      />
    </>
  )

  if (embedded) {
    return (
      <div className="p-4 sm:p-5">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 items-start gap-3.5">
            <span className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-brand-soft text-brand">
              <Cloud className="h-6 w-6" />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                <h2 className="truncate text-lg font-semibold tracking-tight text-ink">Cherry Plus</h2>
                <Badge tone="brand">Cherry Cloud 账号</Badge>
                {phase === 'signed-in' && <Badge tone="ok">已登录</Badge>}
                {phase === 'pending' && <Badge tone="warn">等待浏览器授权</Badge>}
                {phase === 'signed-out' && <Badge tone="neutral">未登录</Badge>}
                {status?.plan && <Badge tone="brand">{status.plan.name}</Badge>}
              </div>
              <p className="mt-1 max-w-2xl text-xs leading-relaxed text-ink-3">
                通过 Cherry Cloud 官方网页授权登录，已授权的 Cherry Plus 模型会自动接入 API 网关与 Playground。设备密钥、refreshToken 与 accessToken 只保存在本机服务端（加密存储），不会返回给浏览器。
              </p>
            </div>
          </div>
          <div className="shrink-0 self-start">{headerActions}</div>
        </div>
        {body}
      </div>
    )
  }

  return (
    <Card className="mb-5">
      <SectionTitle
        icon={<Cloud className="h-4 w-4" />}
        title={
          <span className="inline-flex flex-wrap items-center gap-2">
            Cherry Plus
            <span className="text-[12px] font-normal text-ink-3">Cherry Cloud 账号登录</span>
            {phase === 'signed-in' && <Badge tone="ok">已登录</Badge>}
            {phase === 'pending' && <Badge tone="warn">等待浏览器授权</Badge>}
            {phase === 'signed-out' && <Badge tone="neutral">未登录</Badge>}
            {status?.plan && <Badge tone="brand">{status.plan.name}</Badge>}
          </span>
        }
        subtitle="通过 Cherry Cloud 官方网页授权登录，已授权的 Cherry Plus 模型会自动接入 API 网关与 Playground。设备密钥、refreshToken 和 accessToken 只保存在本机服务端（加密存储），不会返回给浏览器。"
        actions={headerActions}
      />
      {body}
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Subscription quota ("用量"): remaining percentage bars per quota pool window
// ---------------------------------------------------------------------------

function quotaRemainingPercent(win: CherryCloudQuotaWindow): number {
  if (win.limitUnits <= 0) return 0
  const remaining = Math.max(0, win.limitUnits - win.usedUnits)
  return Math.max(0, Math.min(100, Math.floor((remaining / win.limitUnits) * 100)))
}

function quotaWindowLabel(win: CherryCloudQuotaWindow): string {
  if (win.windowType === 'subscription_month') return '订阅月额度'
  if (win.windowType === 'calendar_day') return '今日额度'
  const days = win.durationSeconds / 86400
  if (days >= 1 && Number.isInteger(days)) return `${days} 天额度`
  const hours = Math.max(1, Math.round(win.durationSeconds / 3600))
  return `${hours} 小时额度`
}

function formatQuotaTime(iso?: string): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function quotaWindowNote(win: CherryCloudQuotaWindow): string {
  if (win.windowType === 'subscription_month') {
    const end = formatQuotaTime(win.periodEnd || win.nextRecoveryAt)
    return end ? `本期至 ${end}；下期付款确认后获得新额度。` : '本期额度在下期付款确认后获得新额度。'
  }
  if (win.windowType === 'calendar_day') return '每日重置。'
  const next = formatQuotaTime(win.nextRecoveryAt)
  return next ? `下次恢复：${next}` : '按周期自动恢复。'
}

function QuotaSection({
  pools,
  updatedAt,
  refreshing,
  onRefresh
}: {
  pools: CherryCloudQuotaPool[]
  updatedAt: string | null
  refreshing: boolean
  onRefresh: () => void
}) {
  const windows = pools.flatMap((pool) => pool.windows.map((win) => ({ pool, win })))
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h3 className="text-[13px] font-semibold text-ink">用量</h3>
          <span className="text-[11px] text-ink-3">{updatedAt ? `更新于 ${formatTime(updatedAt)}` : '尚未获取额度'}</span>
        </div>
        <Button
          variant="ghost"
          size="xs"
          icon={<RefreshCw className={cn('h-3 w-3', refreshing && 'animate-spin')} />}
          onClick={onRefresh}
          disabled={refreshing}
        >
          刷新额度
        </Button>
      </div>

      {windows.length === 0 ? (
        <div className="rounded-xl border border-dashed border-line px-4 py-3.5 text-xs leading-relaxed text-ink-3">
          {refreshing
            ? '正在获取 Cherry Plus 用量额度…'
            : '当前账号没有可展示的额度池（免费独立模型的每日次数池不在账号额度接口中）。点击「刷新额度」可重新获取。'}
        </div>
      ) : (
        <div className="grid grid-cols-1 items-start gap-3 lg:grid-cols-2">
          {windows.map(({ pool, win }, index) => {
            const percent = quotaRemainingPercent(win)
            const barColor = percent <= 10 ? 'bg-err' : percent <= 25 ? 'bg-warn' : 'bg-ok'
            const label = quotaWindowLabel(win)
            return (
              <div key={`${pool.allocationId}-${win.windowType}-${win.durationSeconds}-${index}`} className="rounded-xl border border-line bg-surface px-4 py-3.5">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="flex min-w-0 items-center gap-1.5 text-[13px] font-semibold text-ink">
                    <Gauge className="h-3.5 w-3.5 shrink-0 text-ink-3" />
                    <span className="truncate" title={pool.displayName}>
                      {label}
                    </span>
                  </span>
                  <span className="shrink-0 font-mono text-[12.5px] font-semibold tabular-nums text-ink-2">剩余 {percent}%</span>
                </div>
                <div
                  className="mt-2.5 h-2 overflow-hidden rounded-full bg-surface-3"
                  role="progressbar"
                  aria-label={`${label} 剩余 ${percent}%`}
                  aria-valuenow={percent}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  title={`${pool.displayName}${pool.currency ? ` · ${pool.currency}` : ''}${pool.measurementKind === 'requests' ? ' · 按次数' : ''}`}
                >
                  <div className={cn('h-full rounded-full transition-[width] duration-500', barColor)} style={{ width: `${percent}%` }} />
                </div>
                <p className="mt-1.5 text-[11.5px] leading-relaxed text-ink-3">
                  {quotaWindowNote(win)}
                  {pool.measurementKind === 'requests' && win.limitUnits > 0 ? ` 已用 ${win.usedUnits} / ${win.limitUnits} 次。` : ''}
                </p>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function InfoTile({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="rounded-xl border border-line bg-surface-2/50 px-3 py-2.5">
      <div className="text-[11px] font-medium text-ink-3">{label}</div>
      <div className="mt-1 truncate text-[15px] font-semibold tracking-tight text-ink" title={value}>
        {value}
      </div>
      <div className="mt-0.5 truncate text-[11px] text-ink-3" title={hint}>
        {hint}
      </div>
    </div>
  )
}