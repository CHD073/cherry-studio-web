import { useCallback, useEffect, useRef, useState } from 'react'
import {
  CircleAlert,
  Cloud,
  ExternalLink,
  KeyRound,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Sparkles
} from 'lucide-react'
import type { CherryCloudStatus } from '../../../shared/types'
import { api, errorMessage } from '../../api'
import { cn, formatContextWindow, formatTime } from '../../utils'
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

const CAPABILITY_LABEL: Record<string, string> = {
  'function-call': '工具调用',
  reasoning: '推理',
  'image-recognition': '图像理解',
  'video-recognition': '视频理解'
}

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
  const [manualOpen, setManualOpen] = useState(false)
  const [callbackUrl, setCallbackUrl] = useState('')
  const [actionError, setActionError] = useState('')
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
            同步模型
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
                    <div className="text-[12px] font-medium text-ink-2">已授权模型（自动接入网关，可直接在 Playground / /v1 调用）</div>
                    {onOpenGateway && (
                      <button type="button" onClick={onOpenGateway} className="inline-flex items-center gap-1 text-[12px] font-medium text-brand hover:underline">
                        前往 API 网关
                        <ExternalLink className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                  <div className="grid items-start gap-2.5 lg:grid-cols-2">
                    {status.models.map((model) => (
                      <div key={model.id} className="rounded-xl border border-line bg-surface-2/50 px-3.5 py-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[13px] font-semibold text-ink">{model.name}</span>
                          <Badge tone={model.enabled ? 'ok' : 'neutral'}>{model.enabled ? '已启用' : '已停用'}</Badge>
                          {model.contextWindow && <Badge tone="neutral">{formatContextWindow(model.contextWindow)} 上下文</Badge>}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[10.5px] text-ink-2">{model.id}</code>
                          {(model.capabilities || []).map((capability) => (
                            <span key={capability} className="rounded-full bg-surface px-2 py-0.5 text-[10.5px] text-ink-3">
                              {CAPABILITY_LABEL[capability] || capability}
                            </span>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <Notice tone="neutral" className="text-[11.5px]">
                模型调用通过 Cherry Cloud 的 <code className="font-mono">/v1/chat/completions</code> 接口发出，并携带设备签名与 Bearer accessToken；accessToken 过期时会自动使用 refreshToken 刷新。退出登录只会清除本服务端的会话，不会退出 Cherry Studio 桌面端。
              </Notice>
            </div>
          )}
        </div>
      ) : null}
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