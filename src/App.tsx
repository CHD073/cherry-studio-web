import { useCallback, useEffect, useState, type FormEvent } from 'react'
import {
  BookOpen,
  Boxes,
  Brain,
  CalendarClock,
  Cloud,
  KeyRound,
  Layers,
  LayoutDashboard,
  LayoutGrid,
  LogOut,
  Menu,
  MessageCircle,
  MessageSquareText,
  Moon,
  Plug,
  Route,
  Router,
  ShieldCheck,
  Sun,
  X
} from 'lucide-react'
import { cn } from './utils'
import { api, errorMessage, setAdminToken } from './api'
import { Button, Field, Input, Spinner, ToastProvider } from './components/ui'
import { ProvidersPage } from './pages/ProvidersPage'
import { GatewayPage } from './pages/GatewayPage'
import { McpPage } from './pages/McpPage'
import { KnowledgePage } from './pages/KnowledgePage'
import { MemoryPage } from './pages/MemoryPage'
import { TasksPage } from './pages/TasksPage'
import { PromptsPage } from './pages/PromptsPage'
import { SkillsPage } from './pages/SkillsPage'
import { ModelGroupsPage } from './pages/ModelGroupsPage'
import { RoutingPage } from './pages/RoutingPage'
import { OverviewPage } from './pages/OverviewPage'
import { ChannelsPage } from './pages/ChannelsPage'
import { MiniAppsPage } from './pages/MiniAppsPage'
import { BackupPage } from './pages/BackupPage'

type Route =
  | 'overview'
  | 'providers'
  | 'gateway'
  | 'mcp'
  | 'knowledge'
  | 'memory'
  | 'tasks'
  | 'prompts'
  | 'skills'
  | 'channels'
  | 'apps'
  | 'groups'
  | 'routing'
  | 'backup'
type Theme = 'light' | 'dark'

const NAV_ITEMS: Array<{ route: Route; label: string; description: string; icon: typeof Boxes }> = [
  { route: 'overview', label: '总览', description: '服务状态、配额与审计', icon: LayoutDashboard },
  { route: 'providers', label: '模型服务', description: '供应商与模型列表', icon: Boxes },
  { route: 'gateway', label: 'API 网关', description: '统一接口与调用日志', icon: Router },
  { route: 'mcp', label: 'MCP 服务器', description: '工具、资源与 Prompt', icon: Plug },
  { route: 'knowledge', label: '知识库', description: '文档向量化与检索', icon: BookOpen },
  { route: 'memory', label: '记忆', description: '跨 Agent 长期记忆', icon: Brain },
  { route: 'tasks', label: '定时任务', description: 'Cron 调度与 Webhook', icon: CalendarClock },
  { route: 'prompts', label: '提示词库', description: '模板与 MCP Prompts', icon: MessageSquareText },
  { route: 'skills', label: 'Skills', description: '技能包与分发', icon: Layers },
  { route: 'channels', label: 'IM 频道', description: 'Telegram 与 Webhook 双向对话', icon: MessageCircle },
  { route: 'apps', label: 'Mini Apps', description: '沙箱托管的 HTML 小工具', icon: LayoutGrid },
  { route: 'groups', label: '模型组', description: '高可用、故障转移与健康检查', icon: Boxes },
  { route: 'routing', label: '路由与用量', description: '别名、回退、费用看板', icon: Route },
  { route: 'backup', label: '备份与同步', description: '快照导出与 WebDAV', icon: Cloud }
]

const ROUTES: Route[] = [
  'overview',
  'providers',
  'gateway',
  'mcp',
  'knowledge',
  'memory',
  'tasks',
  'prompts',
  'skills',
  'channels',
  'apps',
  'groups',
  'routing',
  'backup'
]

function parseRoute(): Route {
  const value = window.location.hash.replace(/^#\/?/, '').split(/[/?]/)[0] as Route
  return ROUTES.includes(value) ? value : 'overview'
}

function readTheme(): Theme {
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light'
}

function BrandMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" className={cn('h-9 w-9 shrink-0 drop-shadow-sm', className)} aria-hidden="true">
      <defs>
        <linearGradient id="csw-brand-gradient" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#f0606f" />
          <stop offset="1" stopColor="#c73c4e" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="16" fill="url(#csw-brand-gradient)" />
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
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-3 px-5 pb-5 pt-5">
        <BrandMark />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[15px] font-semibold leading-5 tracking-tight text-ink">Cherry Studio Web</div>
          <div className="mt-0.5 text-[11px] font-medium tracking-wide text-ink-3">本地 Agent 的在线能力中心</div>
        </div>
        {onCloseMobile && (
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label="关闭导航"
            className="rounded-lg p-1.5 text-ink-3 transition-colors hover:bg-surface-3 hover:text-ink lg:hidden"
          >
            <X className="h-4.5 w-4.5" />
          </button>
        )}
      </div>

      <nav className="flex-1 overflow-y-auto px-3 py-2" aria-label="主导航">
        <div className="px-2.5 pb-2 text-[10.5px] font-semibold uppercase tracking-[0.14em] text-ink-3">工作台</div>
        <div className="space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon
            const active = route === item.route
            return (
              <button
                key={item.route}
                type="button"
                onClick={() => onNavigate(item.route)}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'group relative flex w-full items-center gap-3 rounded-xl px-2.5 py-2.5 text-left transition-all duration-150',
                  active
                    ? 'bg-brand-soft text-brand shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--brand)_18%,transparent)]'
                    : 'text-ink-2 hover:bg-surface-3 hover:text-ink'
                )}
              >
                <span
                  className={cn(
                    'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors',
                    active ? 'bg-brand text-white shadow-xs dark:text-[#22090d]' : 'bg-surface-3 text-ink-2 group-hover:bg-surface group-hover:text-ink'
                  )}
                >
                  <Icon className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className={cn('block text-[13.5px] font-semibold leading-5', active ? 'text-brand' : 'text-ink')}>{item.label}</span>
                  <span className="mt-0.5 block truncate text-[11px] leading-4 text-ink-3">{item.description}</span>
                </span>
              </button>
            )
          })}
        </div>
      </nav>

      <div className="space-y-2.5 px-3 pb-4">
        <div className="rounded-xl border border-line bg-surface-2/80 p-3.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
            <ShieldCheck className="h-3.5 w-3.5 text-ok" />
            本地优先
          </div>
          <p className="mt-1.5 text-[11.5px] leading-relaxed text-ink-3">
            供应商密钥与 MCP 凭据均在本机加密保存，请求直接从本机发往上游。
          </p>
          <div className="mt-2.5 flex items-center gap-1.5 text-[11px] text-ink-3">
            <KeyRound className="h-3 w-3" />
            网关密钥明文仅展示一次
          </div>
        </div>
        <button
          type="button"
          onClick={onToggleTheme}
          className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-[13px] font-medium text-ink-2 transition-colors hover:bg-surface-3 hover:text-ink"
        >
          <span className="inline-flex items-center gap-2">
            {theme === 'dark' ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
            {theme === 'dark' ? '深色外观' : '浅色外观'}
          </span>
          <span className="rounded-md bg-surface-3 px-1.5 py-0.5 text-[10.5px] font-medium text-ink-3">
            {theme === 'dark' ? '切换到浅色' : '切换到深色'}
          </span>
        </button>
        {onLogout && (
          <button
            type="button"
            onClick={onLogout}
            className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-[13px] font-medium text-ink-2 transition-colors hover:bg-surface-3 hover:text-ink"
          >
            <span className="inline-flex items-center gap-2">
              <LogOut className="h-4 w-4" />
              退出管理登录
            </span>
            <span className="rounded-md bg-surface-3 px-1.5 py-0.5 text-[10.5px] font-medium text-ink-3">已启用令牌</span>
          </button>
        )}
      </div>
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
    const handleHash = () => {
      setRoute(parseRoute())
      setMobileOpen(false)
      window.scrollTo({ top: 0 })
    }
    window.addEventListener('hashchange', handleHash)
    return () => window.removeEventListener('hashchange', handleHash)
  }, [])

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

  return (
    <ToastProvider>
      {/* Desktop sidebar */}
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-64 border-r border-line bg-surface lg:block">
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
          <aside className="absolute inset-y-0 left-0 w-[min(290px,86vw)] animate-pop-in border-r border-line bg-surface shadow-pop">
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

      <div className="lg:pl-64">
        <main className="mx-auto w-full max-w-[1480px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
          {route === 'overview' && <OverviewPage />}
          {route === 'providers' && <ProvidersPage onOpenGateway={() => navigate('gateway')} />}
          {route === 'gateway' && <GatewayPage onOpenProviders={() => navigate('providers')} />}
          {route === 'mcp' && <McpPage onOpenGateway={() => navigate('gateway')} />}
          {route === 'knowledge' && <KnowledgePage />}
          {route === 'memory' && <MemoryPage />}
          {route === 'tasks' && <TasksPage />}
          {route === 'prompts' && <PromptsPage />}
          {route === 'skills' && <SkillsPage />}
          {route === 'channels' && <ChannelsPage />}
          {route === 'apps' && <MiniAppsPage />}
          {route === 'groups' && <ModelGroupsPage />}
          {route === 'routing' && <RoutingPage />}
          {route === 'backup' && <BackupPage />}
        </main>
      </div>
    </ToastProvider>
  )
}
