import { useCallback, useEffect, useId, useState, type FormEvent } from 'react'
import { KeyRound, LogOut, Menu, Moon, ShieldCheck, Sun, X } from 'lucide-react'
import { cn } from './utils'
import { api, errorMessage, setAdminToken } from './api'
import { Button, Field, Input, Spinner, ToastProvider } from './components/ui'
import {
  NAV_GROUPS,
  groupForRoute,
  isRoute,
  lastRouteForGroup,
  rememberGroupRoute,
  type Route
} from './navigation'
import { ProvidersPage } from './pages/ProvidersPage'
import { GatewayPage } from './pages/GatewayPage'
import { McpPage } from './pages/McpPage'
import { KnowledgePage } from './pages/KnowledgePage'
import { MemoryPage } from './pages/MemoryPage'
import { TasksPage } from './pages/TasksPage'
import { PromptsPage } from './pages/PromptsPage'
import { SkillsPage } from './pages/SkillsPage'
import { ExposedModelsPage } from './pages/ExposedModelsPage'
import { RoutingPage } from './pages/RoutingPage'
import { OverviewPage } from './pages/OverviewPage'
import { ChannelsPage } from './pages/ChannelsPage'
import { MiniAppsPage } from './pages/MiniAppsPage'
import { BackupPage } from './pages/BackupPage'

type Theme = 'light' | 'dark'

function parseRoute(): Route {
  const value = window.location.hash.replace(/^#\/?/, '').split(/[/?]/)[0]
  // Legacy `#/groups` route now lives at `#/exposed` (对外模型).
  const normalized = value === 'groups' ? 'exposed' : value
  return isRoute(normalized) ? normalized : 'overview'
}

function readTheme(): Theme {
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light'
}

function BrandMark({ className }: { className?: string }) {
  // Unique gradient id per instance: the desktop sidebar and mobile drawer render BrandMark at the
  // same time, and a gradient defined inside a display:none subtree is not reliably resolvable.
  const gradientId = `csw-brand-gradient-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  return (
    <svg viewBox="0 0 64 64" className={cn('h-9 w-9 shrink-0 drop-shadow-sm', className)} aria-hidden="true">
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#f0606f" />
          <stop offset="1" stopColor="#c73c4e" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="16" fill={`url(#${gradientId})`} />
      <circle cx="25" cy="38" r="12" fill="white" fillOpacity="0.95" />
      <circle cx="42" cy="38" r="12" fill="white" fillOpacity="0.7" />
      <path d="M33 28c0-8 4-13 10-15-1 7-5 12-10 15z" fill="#a7e3b5" />
      <path d="M33 27c-2-6-6-9-11-10 1 5 5 9 11 10z" fill="#5fc27d" />
    </svg>
  )
}

function AdminLogin({ onSuccess }: { onSuccess: () => void }) {
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const value = token.trim()
    if (!value || busy) return
    setBusy(true)
    setError('')
    try {
      await api.login(value)
      setAdminToken(value)
      onSuccess()
    } catch (err) {
      setError(errorMessage(err))
      setToken('')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="grid-dots flex min-h-screen items-center justify-center bg-canvas px-4 py-10">
      <form onSubmit={submit} className="w-full max-w-md rounded-2xl border border-line bg-surface p-6 shadow-pop sm:p-8">
        <div className="flex items-center gap-3">
          <BrandMark />
          <div className="min-w-0">
            <h1 className="text-[17px] font-semibold tracking-tight text-ink">Cherry Studio Web</h1>
            <p className="mt-0.5 text-xs font-medium tracking-wide text-ink-3">管理界面登录</p>
          </div>
        </div>

        <p className="mt-5 text-[13px] leading-relaxed text-ink-2">
          服务端已启用管理接口访问令牌（
          <code className="rounded bg-surface-3 px-1 font-mono text-[11.5px]">CHERRY_WEB_ADMIN_TOKEN</code>
          ）。请输入管理员令牌后继续。
        </p>

        <Field label="管理员令牌" htmlFor="csw-admin-token" error={error || undefined} className="mt-5">
          <Input
            id="csw-admin-token"
            type="password"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            placeholder="输入管理员令牌"
            autoFocus
            autoComplete="current-password"
            invalid={Boolean(error)}
          />
        </Field>

        <Button
          type="submit"
          variant="primary"
          size="md"
          className="mt-5 w-full"
          loading={busy}
          disabled={!token.trim()}
          icon={<KeyRound className="h-4 w-4" />}
        >
          登录管理界面
        </Button>

        <div className="mt-5 space-y-1.5 rounded-xl border border-line bg-surface-2/70 px-3.5 py-3 text-[11.5px] leading-relaxed text-ink-3">
          <p>· 管理员令牌来自服务端环境变量 CHERRY_WEB_ADMIN_TOKEN；修改令牌并重启服务后，旧令牌立即失效。</p>
          <p>· 登录后令牌只保存在本机浏览器的 localStorage 中，并随管理 API 请求以 Authorization: Bearer 发送。</p>
          <p>· 模型网关（/v1/*）与 MCP 聚合网关（/mcp）不受影响，继续使用各自的网关密钥。</p>
        </div>
      </form>
    </div>
  )
}

/**
 * Two-column Cherry Studio style sidebar: a slim icon rail for top-level groups (总览 / 模型 / 知识 /
 * 自动化 / 系统) and a secondary menu listing the pages of the active group. Clicking a rail icon
 * returns to the last visited page of that group.
 */
function SidebarContent({
  route,
  onNavigate,
  theme,
  onToggleTheme,
  onCloseMobile,
  onLogout
}: {
  route: Route
  onNavigate: (route: Route) => void
  theme: Theme
  onToggleTheme: () => void
  onCloseMobile?: () => void
  onLogout?: () => void
}) {
  const activeGroup = groupForRoute(route)
  // Single-page groups (总览 / 系统) skip the secondary menu and only show the icon rail.
  const hasSecondary = activeGroup.items.length > 1

  return (
    <div className="flex h-full">
      {/* Icon rail */}
      <div className={cn('flex shrink-0 flex-col items-center border-r border-line bg-surface-2/60 py-4', hasSecondary ? 'w-[68px]' : 'w-full')}>
        <div className="mb-4 flex h-9 w-9 items-center justify-center" title="Cherry Studio Web">
          <BrandMark className="h-9 w-9" />
        </div>
        <nav className="flex w-full flex-1 flex-col items-center gap-1 overflow-y-auto px-1.5" aria-label="主导航分组">
          {NAV_GROUPS.map((group) => {
            const Icon = group.icon
            const active = group.id === activeGroup.id
            return (
              <button
                key={group.id}
                type="button"
                onClick={() => onNavigate(lastRouteForGroup(group))}
                aria-label={group.label}
                aria-current={active ? 'true' : undefined}
                title={`${group.label} · ${group.caption}`}
                className={cn(
                  'group relative flex w-full flex-col items-center gap-1 rounded-xl px-1 py-2 transition-colors duration-150',
                  active ? 'bg-brand-soft text-brand' : 'text-ink-2 hover:bg-surface-3 hover:text-ink'
                )}
              >
                {active && <span className="absolute -left-1.5 top-1/2 h-5 w-[3px] -translate-y-1/2 rounded-r-full bg-brand" />}
                <Icon className="h-[18px] w-[18px]" />
                <span className="text-[11px] font-medium leading-none">{group.label}</span>
              </button>
            )
          })}
        </nav>
        <div className="mt-2 flex flex-col items-center gap-1 border-t border-line px-2 pt-2.5">
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={theme === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
            title={theme === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
            className="flex h-9 w-9 items-center justify-center rounded-xl text-ink-2 transition-colors hover:bg-surface-3 hover:text-ink"
          >
            {theme === 'dark' ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
          </button>
          {onLogout && (
            <button
              type="button"
              onClick={onLogout}
              aria-label="退出管理登录"
              title="退出管理登录"
              className="flex h-9 w-9 items-center justify-center rounded-xl text-ink-2 transition-colors hover:bg-err-soft hover:text-err"
            >
              <LogOut className="h-4 w-4" />
            </button>
          )}
          {onCloseMobile && !hasSecondary && (
            <button
              type="button"
              onClick={onCloseMobile}
              aria-label="关闭导航"
              title="关闭导航"
              className="flex h-9 w-9 items-center justify-center rounded-xl text-ink-2 transition-colors hover:bg-surface-3 hover:text-ink lg:hidden"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      {/* Secondary menu */}
      {hasSecondary && (
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-start justify-between gap-2 px-4 pb-3 pt-5">
          <div className="min-w-0">
            <div className="truncate text-[15px] font-semibold leading-5 tracking-tight text-ink">{activeGroup.label}</div>
            <div className="mt-0.5 truncate text-[11px] leading-4 text-ink-3">
              {activeGroup.caption} · {activeGroup.items.length} 个页面
            </div>
          </div>
          {onCloseMobile && (
            <button
              type="button"
              onClick={onCloseMobile}
              aria-label="关闭导航"
              className="-mr-1 rounded-lg p-1.5 text-ink-3 transition-colors hover:bg-surface-3 hover:text-ink lg:hidden"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        <nav className="flex-1 overflow-y-auto px-2.5 py-1" aria-label={`${activeGroup.label}页面`}>
          <div className="space-y-0.5">
            {activeGroup.items.map((item) => {
              const Icon = item.icon
              const active = item.route === route
              return (
                <button
                  key={item.route}
                  type="button"
                  onClick={() => onNavigate(item.route)}
                  aria-current={active ? 'page' : undefined}
                  title={item.description}
                  className={cn(
                    'relative flex h-[38px] w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] font-medium transition-colors duration-150',
                    active ? 'bg-brand-soft text-brand' : 'text-ink-2 hover:bg-surface-3 hover:text-ink'
                  )}
                >
                  {active && <span className="absolute left-0 top-1/2 h-4 w-[3px] -translate-y-1/2 rounded-r-full bg-brand" />}
                  <Icon className="h-4 w-4 shrink-0" />
                  <span className="truncate">{item.label}</span>
                </button>
              )
            })}
          </div>
        </nav>

        <div className="px-4 pb-4 pt-2">
          <div
            className="flex items-center gap-1.5 text-[11px] leading-4 text-ink-3"
            title="供应商密钥与 MCP 凭据均在本机加密保存，请求直接从本机发往上游；网关密钥明文仅展示一次。"
          >
            <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-ok" />
            <span className="truncate">本地优先 · 密钥加密保存</span>
          </div>
        </div>
      </div>
      )}
    </div>
  )
}

export default function App() {
  const [route, setRoute] = useState<Route>(() => parseRoute())
  const [theme, setTheme] = useState<Theme>(() => readTheme())
  const [mobileOpen, setMobileOpen] = useState(false)
  const [authState, setAuthState] = useState<'checking' | 'ok' | 'required'>('checking')
  const [authEnabled, setAuthEnabled] = useState(false)

  useEffect(() => {
    let cancelled = false
    api
      .authStatus()
      .then((status) => {
        if (cancelled) return
        setAuthEnabled(status.required)
        setAuthState(status.required && !status.authenticated ? 'required' : 'ok')
      })
      .catch(() => {
        // Backend unreachable: let the pages show their own connection error instead of blocking on login.
        if (!cancelled) setAuthState('ok')
      })
    const handleAuthRequired = () => setAuthState('required')
    window.addEventListener('csw-auth-required', handleAuthRequired)
    return () => {
      cancelled = true
      window.removeEventListener('csw-auth-required', handleAuthRequired)
    }
  }, [])

  useEffect(() => {
    if (!window.location.hash) window.history.replaceState(null, '', '#/overview')
    else if (/^#\/groups(\/|\?|$)/.test(window.location.hash)) window.history.replaceState(null, '', '#/exposed')
    const handleHash = () => {
      // Normalize the legacy `#/groups` hash in place so the address bar reflects `#/exposed`.
      if (/^#\/groups(\/|\?|$)/.test(window.location.hash)) {
        window.history.replaceState(null, '', window.location.hash.replace(/^#\/groups/, '#/exposed'))
      }
      setRoute(parseRoute())
      setMobileOpen(false)
      window.scrollTo({ top: 0 })
    }
    window.addEventListener('hashchange', handleHash)
    return () => window.removeEventListener('hashchange', handleHash)
  }, [])

  // Remember the last visited page per group so the icon rail can jump straight back to it.
  useEffect(() => {
    rememberGroupRoute(route)
  }, [route])

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark')
    try {
      localStorage.setItem('csw-theme', theme)
    } catch {
      // storage may be unavailable in private mode
    }
  }, [theme])

  useEffect(() => {
    if (!mobileOpen) return
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMobileOpen(false)
    }
    window.addEventListener('keydown', handleKey)
    return () => {
      document.body.style.overflow = previous
      window.removeEventListener('keydown', handleKey)
    }
  }, [mobileOpen])

  const navigate = useCallback((next: Route) => {
    if (parseRoute() === next) {
      setRoute(next)
      setMobileOpen(false)
      window.scrollTo({ top: 0 })
      return
    }
    window.location.hash = `#/${next}`
  }, [])

  const toggleTheme = useCallback(() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark')), [])

  const handleLoggedIn = useCallback(() => setAuthState('ok'), [])

  const handleLogout = useCallback(() => {
    setAdminToken('')
    setAuthState('required')
  }, [])

  if (authState === 'checking') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-canvas">
        <div className="flex items-center gap-2.5 text-sm text-ink-2">
          <Spinner className="h-5 w-5 text-brand" />
          正在检查管理会话…
        </div>
      </div>
    )
  }

  if (authState === 'required') {
    return <AdminLogin onSuccess={handleLoggedIn} />
  }

  const sidebarHasSecondary = groupForRoute(route).items.length > 1

  return (
    <ToastProvider>
      {/* Desktop sidebar */}
      <aside
        className={cn(
          'fixed inset-y-0 left-0 z-30 hidden border-r border-line bg-surface lg:block',
          sidebarHasSecondary ? 'w-64' : 'w-[68px]'
        )}
      >
        <SidebarContent
          route={route}
          onNavigate={navigate}
          theme={theme}
          onToggleTheme={toggleTheme}
          onLogout={authEnabled ? handleLogout : undefined}
        />
      </aside>

      {/* Mobile top bar */}
      <header className="sticky top-0 z-30 flex items-center gap-2 border-b border-line bg-surface/90 px-3 py-2.5 backdrop-blur-md lg:hidden">
        <button
          type="button"
          onClick={() => setMobileOpen(true)}
          aria-label="打开导航"
          className="rounded-lg p-2 text-ink-2 transition-colors hover:bg-surface-3 hover:text-ink"
        >
          <Menu className="h-5 w-5" />
        </button>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <BrandMark className="h-7 w-7" />
          <span className="truncate text-sm font-semibold tracking-tight text-ink">Cherry Studio Web</span>
        </div>
        <button
          type="button"
          onClick={toggleTheme}
          aria-label={theme === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
          className="rounded-lg p-2 text-ink-2 transition-colors hover:bg-surface-3 hover:text-ink"
        >
          {theme === 'dark' ? <Moon className="h-4.5 w-4.5" /> : <Sun className="h-4.5 w-4.5" />}
        </button>
      </header>

      {/* Mobile drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden" role="dialog" aria-modal="true" aria-label="导航">
          <div className="absolute inset-0 animate-fade-in bg-black/45 backdrop-blur-[2px] dark:bg-black/65" onClick={() => setMobileOpen(false)} />
          <aside
            className={cn(
              'absolute inset-y-0 left-0 animate-pop-in border-r border-line bg-surface shadow-pop',
              sidebarHasSecondary ? 'w-[min(264px,86vw)]' : 'w-[68px]'
            )}
          >
            <SidebarContent
              route={route}
              onNavigate={navigate}
              theme={theme}
              onToggleTheme={toggleTheme}
              onCloseMobile={() => setMobileOpen(false)}
              onLogout={authEnabled ? handleLogout : undefined}
            />
          </aside>
        </div>
      )}

      <div className={cn(sidebarHasSecondary ? 'lg:pl-64' : 'lg:pl-[68px]')}>
        <main className="mx-auto w-full max-w-[1480px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
          {route === 'overview' && <OverviewPage onOpenUsage={() => { window.location.hash = '#/routing?tab=usage' }} />}
          {route === 'providers' && <ProvidersPage onOpenGateway={() => navigate('gateway')} />}
          {route === 'gateway' && <GatewayPage onOpenProviders={() => navigate('providers')} onOpenExposedModels={() => navigate('exposed')} />}
          {route === 'mcp' && <McpPage onOpenGateway={() => navigate('gateway')} />}
          {route === 'knowledge' && <KnowledgePage />}
          {route === 'memory' && <MemoryPage />}
          {route === 'tasks' && <TasksPage />}
          {route === 'prompts' && <PromptsPage />}
          {route === 'skills' && <SkillsPage />}
          {route === 'channels' && <ChannelsPage />}
          {route === 'apps' && <MiniAppsPage />}
          {route === 'exposed' && <ExposedModelsPage onOpenGateway={() => navigate('gateway')} />}
          {route === 'routing' && <RoutingPage />}
          {route === 'backup' && <BackupPage />}
        </main>
      </div>
    </ToastProvider>
  )
}
