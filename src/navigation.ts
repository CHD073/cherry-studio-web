import {
  BookOpen,
  Boxes,
  Brain,
  CalendarClock,
  Cloud,
  Layers,
  LayoutDashboard,
  LayoutGrid,
  MessageCircle,
  MessageSquareText,
  PackageOpen,
  Plug,
  Route,
  Router
} from 'lucide-react'

export type Route =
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
  | 'exposed'
  | 'routing'
  | 'backup'

export type NavIcon = typeof LayoutDashboard

export interface NavItem {
  route: Route
  label: string
  /** Short one-line hint, shown as a tooltip and on the secondary menu row. */
  description: string
  icon: NavIcon
}

export interface NavGroup {
  id: string
  label: string
  /** Small caption shown under the group title in the secondary menu. */
  caption: string
  icon: NavIcon
  items: NavItem[]
}

/**
 * Two-level navigation: the icon rail shows the groups below, and the secondary menu lists the
 * pages of the active group (Cherry Studio style). Keep this as the single source of truth for
 * routes, labels and icons.
 */
export const NAV_GROUPS: NavGroup[] = [
  {
    id: 'overview',
    label: '总览',
    caption: '服务状态与用量',
    icon: LayoutDashboard,
    items: [{ route: 'overview', label: '总览', description: '服务状态、配额与审计', icon: LayoutDashboard }]
  },
  {
    id: 'models',
    label: '模型',
    caption: '模型与接入',
    icon: Boxes,
    items: [
      { route: 'providers', label: '模型服务', description: '供应商、账号与模型列表', icon: Boxes },
      { route: 'exposed', label: '对外模型', description: '发布可被客户端调用的模型与模型组', icon: PackageOpen },
      { route: 'gateway', label: 'API 网关', description: '统一接口与调用日志', icon: Router },
      { route: 'routing', label: '路由与用量', description: '别名、回退、费用看板', icon: Route }
    ]
  },
  {
    id: 'knowledge',
    label: '知识',
    caption: '知识与工具',
    icon: BookOpen,
    items: [
      { route: 'mcp', label: 'MCP 服务器', description: '工具、资源与 Prompt', icon: Plug },
      { route: 'knowledge', label: '知识库', description: '文档向量化与检索', icon: BookOpen },
      { route: 'memory', label: '记忆', description: '跨 Agent 长期记忆', icon: Brain },
      { route: 'prompts', label: '提示词库', description: '模板与 MCP Prompts', icon: MessageSquareText },
      { route: 'skills', label: 'Skills', description: '技能包与分发', icon: Layers }
    ]
  },
  {
    id: 'automation',
    label: '自动化',
    caption: '自动化与分发',
    icon: CalendarClock,
    items: [
      { route: 'tasks', label: '定时任务', description: 'Cron 调度与 Webhook', icon: CalendarClock },
      { route: 'channels', label: 'IM 频道', description: 'Telegram 与 Webhook 双向对话', icon: MessageCircle },
      { route: 'apps', label: 'Mini Apps', description: '沙箱托管的 HTML 小工具', icon: LayoutGrid }
    ]
  },
  {
    id: 'system',
    label: '系统',
    caption: '备份与安全',
    icon: Cloud,
    items: [{ route: 'backup', label: '备份与同步', description: '快照导出与 WebDAV', icon: Cloud }]
  }
]

export const ALL_ITEMS: NavItem[] = NAV_GROUPS.flatMap((group) => group.items)

export const ALL_ROUTES: Route[] = ALL_ITEMS.map((item) => item.route)

export function isRoute(value: string): value is Route {
  return (ALL_ROUTES as string[]).includes(value)
}

export function groupForRoute(route: Route): NavGroup {
  return NAV_GROUPS.find((group) => group.items.some((item) => item.route === route)) || NAV_GROUPS[0]
}

export function itemForRoute(route: Route): NavItem {
  return ALL_ITEMS.find((item) => item.route === route) || ALL_ITEMS[0]
}

const LAST_ROUTE_KEY = 'csw-nav-last:'

/** Remember the last visited page of each group so clicking a rail icon returns there. */
export function rememberGroupRoute(route: Route): void {
  try {
    localStorage.setItem(`${LAST_ROUTE_KEY}${groupForRoute(route).id}`, route)
  } catch {
    // storage may be unavailable in private mode
  }
}

/** Resolve the page to open when a group icon is clicked (falls back to the first page). */
export function lastRouteForGroup(group: NavGroup): Route {
  try {
    const saved = localStorage.getItem(`${LAST_ROUTE_KEY}${group.id}`)
    if (saved && group.items.some((item) => item.route === saved)) return saved as Route
  } catch {
    // ignore storage errors
  }
  return group.items[0].route
}
