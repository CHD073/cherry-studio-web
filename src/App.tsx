import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  CornerDownLeft,
  KeyRound,
  LogOut,
  Menu,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  ShieldCheck,
  Sun,
  X
} from 'lucide-react'
import { cn } from './utils'
import { api, errorMessage, setAdminToken } from './api'
import { Button, Field, Input, Modal, Spinner, ToastProvider } from './components/ui'
import { ALL_ITEMS, NAV_GROUPS, groupForRoute, isRoute, itemForRoute, type Route } from './navigation'
import { ProvidersPage } from './pages/ProvidersPage'
import { GatewayPage } from './pages/GatewayPage'
import { KeysPage } from './pages/KeysPage'
import { McpPage } from './pages/McpPage'
import { KnowledgePage } from './pages/KnowledgePage'
import { MemoryPage } from './pages/MemoryPage'
import { TasksPage } from './pages/TasksPage'
import { PromptsPage } from './pages/PromptsPage'
import { SkillsPage } from './pages/SkillsPage'
import { ModelGroupsPage } from './pages/ModelGroupsPage'
import { RoutingPage } from './pages/RoutingPage'
import { OverviewPage } from './pages/OverviewPage'
import { UsagePage } from './pages/UsagePage'
import { ChannelsPage } from './pages/ChannelsPage'
import { MiniAppsPage } from './pages/MiniAppsPage'
import { AuditPage } from './pages/AuditPage'
import { BackupPage } from './pages/BackupPage'

type Theme = 'light' | 'dark'

const SIDEBAR_COLLAPSED_KEY = 'csw-sidebar-collapsed'

function normalizeLegacyHash(rawHash: string): string | null {
  if (!rawHash) return '#/overview'
  if (/^#\/exposed(\/|\?|$)/.test(rawHash)) {
    return rawHash.replace(/^#\/exposed/, '#/groups')
  }
  if (/^#\/routing\?/.test(rawHash)) {
    const query = rawHash.slice(rawHash.indexOf('?') + 1)
    if (new URLSearchParams(query).get('tab') === 'usage') {
      return '#/usage'
    }
  }
  return null
}

function parseRoute(): Route {
  const raw = window.location.hash
  const redirected = normalizeLegacyHash(raw)
  const effective = redirected ?? raw
  const value = effective.replace(/^#\/?/, '').split(/[/?]/)[0]
  return isRoute(value) ? value : 'overview'
}

function readTheme(): Theme {
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light'
}

function readSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

function BrandMark({ className }: { className?: string }) {
  // Unique gradient id per instance: desktop sidebar and mobile drawer can render simultaneously.
  const gradientId = `csw-brand-gradient-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  return (
    <svg viewBox="0 0 64 64" className={cn('h-8 w-8 shrink-0 drop-shadow-xs', className)} aria-hidden="true">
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
    <div className="flex min-h-screen items-center justify-center bg-canvas px-4 py-10">
      <form onSubmit={submit} className="w-full max-w-md rounded-2xl border border-line bg-surface p-6 shadow-pop sm:p-8">
        <div className="flex items-center gap-3">
          <BrandMark className="h-9 w-9" />
          <div className="min-w-0">
            <h1 className="text-[17px] font-semibold tracking-tight text-ink">Cherry Studio Web</h1>
            <p className="mt-0.5 text-xs font-medium text-ink-3">管理界面登录</p>
          </div>
        </div>

        <p className="mt-5 text-[13px] leading-relaxed text-ink-2">
          服务端已启用管理访问令牌（
          <code className="rounded bg-surface-3 px-1 font-mono text-xs">CHERRY_WEB_ADMIN_TOKEN</code>
          ），请输入后继续。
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

        <div className="mt-5 space-y-1.5 rounded-xl border border-line bg-surface-2/70 px-3.5 py-3 text-xs leading-relaxed text-ink-3">
          <p>· 令牌仅保存在本机浏览器的 localStorage 中，修改服务端环境变量后旧令牌立即失效。</p>
          <p>· /v1 模型网关与 /mcp 聚合网关不受影响，继续使用网关密钥鉴权。</p>
        </div>
      </form>
    </div>
  )
}

/**
 * Fixed-width, manually collapsible grouped sidebar.
 * Eliminates layout jumping across routes and surfaces all 5 top-level groups cleanly.
 */
function SidebarContent({
  route,
  collapsed,
  onToggleCollapse,
  onNavigate,
  onOpenSearch,
  theme,
  onToggleTheme,
  onCloseMobile,
  onLogout
}: {
  route: Route
  collapsed: boolean
  onToggleCollapse?: () => void
  onNavigate: (route: Route) => void
  onOpenSearch: () => void
  theme: Theme
  onToggleTheme: () => void
  onCloseMobile?: () => void
  onLogout?: () => void
}) {
  const activeNavRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    activeNavRef.current?.scrollIntoView({ block: 'nearest' })
  }, [route])

  return (
    <div className="flex h-full flex-col">
      {/* Brand header */}
      <div
        className={cn(
          'flex h-14 shrink-0 items-center border-b border-line/80',
          collapsed ? 'justify-center px-2' : 'justify-between gap-2 px-3.5'
        )}
      >
        <button
          type="button"
          onClick={() => onNavigate('overview')}
          className={cn('flex min-w-0 items-center gap-2.5 rounded-lg text-left transition-opacity hover:opacity-90', collapsed && 'justify-center')}
          title="Cherry Studio Web"
        >
          <BrandMark />
          {!collapsed && (
            <span className="min-w-0">
              <span className="block truncate text-[14px] font-semibold leading-tight tracking-tight text-ink">
                Cherry Studio
              </span>
              <span className="block truncate text-[11px] leading-tight text-ink-3">Web 管理台</span>
            </span>
          )}
        </button>

        {!collapsed && onToggleCollapse && (
          <button
            type="button"
            onClick={onToggleCollapse}
            aria-label="收起侧边栏"
            title="收起侧边栏"
            className="rounded-lg p-1.5 text-ink-3 transition-colors hover:bg-surface-3 hover:text-ink"
          >
            <PanelLeftClose className="h-4 w-4" />
          </button>
        )}

        {onCloseMobile && (
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label="关闭导航"
            className="rounded-lg p-1.5 text-ink-3 transition-colors hover:bg-surface-3 hover:text-ink lg:hidden"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* Quick jump search trigger */}
      <div className={cn('shrink-0 pt-3', collapsed ? 'px-2.5' : 'px-3')}>
        <button
          type="button"
          onClick={onOpenSearch}
          title="快速跳转（⌘K / Ctrl+K）"
          aria-label="快速跳转页面"
          className={cn(
            'flex w-full items-center rounded-xl border border-line bg-surface-2/80 text-xs text-ink-3 transition-colors hover:border-line-strong hover:bg-surface-3/70 hover:text-ink',
            collapsed ? 'h-9 justify-center' : 'h-9 justify-between px-2.5'
          )}
        >
          <span className="flex items-center gap-2">
            <Search className="h-3.5 w-3.5 shrink-0" />
            {!collapsed && <span>快速跳转…</span>}
          </span>
          {!collapsed && (
            <kbd className="rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-[10.5px] leading-none text-ink-3">
              ⌘K
            </kbd>
          )}
        </button>
      </div>

      {/* Grouped navigation */}
      <nav
        className={cn('scroll-area flex-1 overflow-y-auto py-2', collapsed ? 'px-2' : 'px-2.5')}
        aria-label="主导航"
      >
        {NAV_GROUPS.map((group, groupIndex) => (
          <div key={group.id} className={cn(groupIndex > 0 && (collapsed ? 'mt-2.5 border-t border-line/80 pt-2.5' : 'mt-4'))}>
            {!collapsed && (
              <div className="mb-1 px-2.5 text-[11px] font-semibold tracking-wider text-ink-3">
                {group.label}
              </div>
            )}
            <div className="space-y-0.5">
              {group.items.map((item) => {
                const Icon = item.icon
                const active = item.route === route
                return (
                  <button
                    key={item.route}
                    ref={active ? activeNavRef : undefined}
                    type="button"
                    onClick={() => onNavigate(item.route)}
                    aria-current={active ? 'page' : undefined}
                    title={collapsed ? `${group.label} · ${item.label} — ${item.description}` : item.description}
                    className={cn(
                      'group relative flex w-full items-center rounded-lg text-left transition-colors duration-150',
                      collapsed ? 'mx-auto h-9 w-10 justify-center' : 'h-[34px] gap-2.5 px-2.5 text-[13px]',
                      active
                        ? 'bg-brand-soft font-medium text-brand'
                        : 'text-ink-2 hover:bg-surface-3/80 hover:text-ink'
                    )}
                  >
                    {active && (
                      <span
                        className={cn(
                          'absolute left-0 top-1/2 h-4 w-[3px] -translate-y-1/2 rounded-r-full bg-brand',
                          collapsed && '-left-1'
                        )}
                      />
                    )}
                    <Icon className="h-4 w-4 shrink-0" />
                    {!collapsed && <span className="truncate">{item.label}</span>}
                  </button>
                )
              })}
            </div>
          </div>
        ))}
      </nav>

      {/* Footer actions */}
      <div className={cn('shrink-0 border-t border-line/80 py-2.5', collapsed ? 'flex flex-col items-center gap-1 px-2' : 'space-y-1 px-2.5')}>
        {collapsed && onToggleCollapse && (
          <button
            type="button"
            onClick={onToggleCollapse}
            aria-label="展开侧边栏"
            title="展开侧边栏"
            className="flex h-9 w-10 items-center justify-center rounded-lg text-ink-2 transition-colors hover:bg-surface-3 hover:text-ink"
          >
            <PanelLeftOpen className="h-4 w-4" />
          </button>
        )}

        <button
          type="button"
          onClick={onToggleTheme}
          aria-label={theme === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
          title={theme === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
          className={cn(
            'flex items-center rounded-lg text-[13px] text-ink-2 transition-colors hover:bg-surface-3 hover:text-ink',
            collapsed ? 'h-9 w-10 justify-center' : 'h-8 w-full gap-2.5 px-2.5'
          )}
        >
          {theme === 'dark' ? <Moon className="h-4 w-4 shrink-0" /> : <Sun className="h-4 w-4 shrink-0" />}
          {!collapsed && <span>{theme === 'dark' ? '深色外观' : '浅色外观'}</span>}
        </button>

        {onLogout && (
          <button
            type="button"
            onClick={onLogout}
            aria-label="退出管理登录"
            title="退出管理登录"
            className={cn(
              'flex items-center rounded-lg text-[13px] text-ink-2 transition-colors hover:bg-err-soft hover:text-err',
              collapsed ? 'h-9 w-10 justify-center' : 'h-8 w-full gap-2.5 px-2.5'
            )}
          >
            <LogOut className="h-4 w-4 shrink-0" />
            {!collapsed && <span>退出登录</span>}
          </button>
        )}

        {!collapsed && (
          <div
            className="flex items-center gap-1.5 px-2.5 pt-1 text-[11.5px] text-ink-3"
            title="供应商密钥与 MCP 凭据均在本机加密保存，请求直接从本机发往上游。"
          >
            <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-ok" />
            <span className="truncate">本地优先 · 密钥加密保存</span>
          </div>
        )}
      </div>
    </div>
  )
}

/** Command palette for instant keyboard navigation across all routes (⌘K / Ctrl+K). */
function QuickJumpModal({
  open,
  currentRoute,
  onClose,
  onSelect
}: {
  open: boolean
  currentRoute: Route
  onClose: () => void
  onSelect: (route: Route) => void
}) {
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  const matches = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    if (!keyword) return ALL_ITEMS
    return ALL_ITEMS.filter((item) => {
      const group = groupForRoute(item.route)
      const haystack = [item.label, item.description, item.route, group.label, ...(item.keywords || [])]
      return haystack.some((text) => text.toLowerCase().includes(keyword))
    })
  }, [query])

  useEffect(() => {
    if (!open) return
    setQuery('')
    setCursor(0)
    window.setTimeout(() => inputRef.current?.focus(), 20)
  }, [open])

  useEffect(() => {
    setCursor(0)
  }, [query])

  const choose = (next: Route) => {
    onSelect(next)
    onClose()
  }

  return (
    <Modal open={open} onClose={onClose} size="md" closable={false} bodyClassName="p-0">
      <div className="flex items-center gap-2.5 border-b border-line px-4 py-3">
        <Search className="h-4 w-4 shrink-0 text-ink-3" />
        <input
          ref={inputRef}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              setCursor((prev) => (matches.length > 0 ? (prev + 1) % matches.length : 0))
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              setCursor((prev) => (matches.length > 0 ? (prev - 1 + matches.length) % matches.length : 0))
            } else if (event.key === 'Enter' && matches[cursor]) {
              event.preventDefault()
              choose(matches[cursor].route)
            }
          }}
          placeholder="搜索页面、功能或关键词（如 配额、Playground、WebDAV）…"
          className="min-w-0 flex-1 bg-transparent text-sm text-ink placeholder:text-ink-3 focus:outline-none"
          aria-label="快速跳转搜索"
        />
        <kbd className="rounded border border-line bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-ink-3">ESC</kbd>
      </div>

      <div className="scroll-area max-h-[360px] overflow-y-auto p-2">
        {matches.length === 0 ? (
          <div className="px-4 py-10 text-center text-[13px] text-ink-3">没有匹配的页面</div>
        ) : (
          <ul className="space-y-0.5">
            {matches.map((item, index) => {
              const Icon = item.icon
              const group = groupForRoute(item.route)
              const highlighted = index === cursor
              const isCurrent = item.route === currentRoute
              return (
                <li key={item.route}>
                  <button
                    type="button"
                    onMouseEnter={() => setCursor(index)}
                    onClick={() => choose(item.route)}
                    className={cn(
                      'flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors',
                      highlighted ? 'bg-brand-soft/80 text-ink' : 'text-ink-2 hover:bg-surface-2'
                    )}
                  >
                    <span
                      className={cn(
                        'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg',
                        highlighted ? 'bg-brand text-white dark:text-[#22090d]' : 'bg-surface-3 text-ink-2'
                      )}
                    >
                      <Icon className="h-4 w-4" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2">
                        <span className="truncate text-[13.5px] font-medium text-ink">{item.label}</span>
                        <span className="rounded bg-surface-3 px-1.5 py-px text-[11px] text-ink-3">{group.label}</span>
                        {isCurrent && <span className="text-[11px] font-medium text-brand">当前</span>}
                      </span>
                      <span className="mt-0.5 block truncate text-xs text-ink-3">{item.description}</span>
                    </span>
                    {highlighted && <CornerDownLeft className="h-3.5 w-3.5 shrink-0 text-brand" />}
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </Modal>
  )
}

export default function App() {
  const [route, setRoute] = useState<Route>(() => parseRoute())
  const [visited, setVisited] = useState<Set<Route>>(() => new Set([parseRoute()]))
  const [theme, setTheme] = useState<Theme>(() => readTheme())
  const [collapsed, setCollapsed] = useState<boolean>(() => readSidebarCollapsed())
  const [mobileOpen, setMobileOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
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
    const initialRedirect = normalizeLegacyHash(window.location.hash)
    if (initialRedirect) window.history.replaceState(null, '', initialRedirect)

    const handleHash = () => {
      const redirected = normalizeLegacyHash(window.location.hash)
      if (redirected) window.history.replaceState(null, '', redirected)
      setRoute(parseRoute())
      setMobileOpen(false)
      window.scrollTo({ top: 0 })
    }
    window.addEventListener('hashchange', handleHash)
    return () => window.removeEventListener('hashchange', handleHash)
  }, [])

  const previousRouteRef = useRef<Route | null>(null)

  // Keep visited pages mounted (hidden with CSS) so switching back is instant and does not
  // re-fetch the same data or flash a full-page loading spinner.
  useEffect(() => {
    setVisited((prev) => {
      if (prev.has(route)) return prev
      const next = new Set(prev)
      next.add(route)
      return next
    })
    if (previousRouteRef.current && previousRouteRef.current !== route) {
      window.dispatchEvent(new CustomEvent('csw-route-active', { detail: { route } }))
    }
    previousRouteRef.current = route
  }, [route])

  // Keep page document.title synced with current route.
  useEffect(() => {
    const item = itemForRoute(route)
    document.title = `${item.label} · Cherry Studio Web`
  }, [route])

  // Global ⌘K / Ctrl+K shortcut for Quick Jump.
  useEffect(() => {
    if (authState !== 'ok') return
    const handleKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setSearchOpen((prev) => !prev)
      }
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [authState])

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark')
    try {
      localStorage.setItem('csw-theme', theme)
    } catch {
      // storage may be unavailable in private mode
    }
  }, [theme])

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0')
    } catch {
      // ignore storage errors
    }
  }, [collapsed])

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
  const toggleCollapsed = useCallback(() => setCollapsed((prev) => !prev), [])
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

  const activeItem = itemForRoute(route)

  return (
    <ToastProvider>
      {/* Desktop fixed-width collapsible sidebar */}
      <aside
        className={cn(
          'fixed inset-y-0 left-0 z-30 hidden border-r border-line bg-surface transition-[width] duration-200 lg:block',
          collapsed ? 'w-[68px]' : 'w-[244px]'
        )}
      >
        <SidebarContent
          route={route}
          collapsed={collapsed}
          onToggleCollapse={toggleCollapsed}
          onNavigate={navigate}
          onOpenSearch={() => setSearchOpen(true)}
          theme={theme}
          onToggleTheme={toggleTheme}
          onLogout={authEnabled ? handleLogout : undefined}
        />
      </aside>

      {/* Mobile top bar */}
      <header className="sticky top-0 z-30 flex h-14 items-center gap-2 border-b border-line bg-surface/95 px-3 backdrop-blur-md lg:hidden">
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
          <span className="truncate text-sm font-semibold tracking-tight text-ink">{activeItem.label}</span>
        </div>
        <button
          type="button"
          onClick={() => setSearchOpen(true)}
          aria-label="快速跳转"
          className="rounded-lg p-2 text-ink-2 transition-colors hover:bg-surface-3 hover:text-ink"
        >
          <Search className="h-4.5 w-4.5" />
        </button>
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
          <aside className="absolute inset-y-0 left-0 w-[min(264px,86vw)] animate-pop-in border-r border-line bg-surface shadow-pop">
            <SidebarContent
              route={route}
              collapsed={false}
              onNavigate={navigate}
              onOpenSearch={() => {
                setMobileOpen(false)
                setSearchOpen(true)
              }}
              theme={theme}
              onToggleTheme={toggleTheme}
              onCloseMobile={() => setMobileOpen(false)}
              onLogout={authEnabled ? handleLogout : undefined}
            />
          </aside>
        </div>
      )}

      {/* Main workspace */}
      <div className={cn('transition-[padding] duration-200', collapsed ? 'lg:pl-[68px]' : 'lg:pl-[244px]')}>
        <main className="mx-auto w-full max-w-[1440px] px-4 py-6 sm:px-6 lg:px-8 lg:py-7">
          {(() => {
            const page = (name: Route, node: ReactNode) =>
              visited.has(name) ? (
                <div key={name} className={route === name ? '' : 'hidden'}>
                  {node}
                </div>
              ) : null
            return (
              <>
                {page('overview', <OverviewPage onNavigate={navigate} />)}
                {page('usage', <UsagePage onOpenPricing={() => { window.location.hash = '#/routing?tab=pricing' }} />)}
                {page('providers', <ProvidersPage onOpenGateway={() => navigate('gateway')} />)}
                {page('groups', <ModelGroupsPage active={route === 'groups'} />)}
                {page(
                  'gateway',
                  <GatewayPage
                    active={route === 'gateway'}
                    onOpenProviders={() => navigate('providers')}
                    onOpenModelGroups={() => navigate('groups')}
                    onOpenKeys={() => navigate('keys')}
                  />
                )}
                {page('keys', <KeysPage onOpenGateway={() => navigate('gateway')} onOpenMcp={() => navigate('mcp')} />)}
                {page('routing', <RoutingPage onOpenUsage={() => navigate('usage')} />)}
                {page('mcp', <McpPage onOpenGateway={() => navigate('keys')} />)}
                {page('knowledge', <KnowledgePage />)}
                {page('memory', <MemoryPage />)}
                {page('prompts', <PromptsPage />)}
                {page('skills', <SkillsPage />)}
                {page('tasks', <TasksPage />)}
                {page('channels', <ChannelsPage active={route === 'channels'} />)}
                {page('apps', <MiniAppsPage />)}
                {page('audit', <AuditPage />)}
                {page('backup', <BackupPage />)}
              </>
            )
          })()}
        </main>
      </div>

      <QuickJumpModal open={searchOpen} currentRoute={route} onClose={() => setSearchOpen(false)} onSelect={navigate} />
    </ToastProvider>
  )
}
