import {
  BarChart3,
  BookOpen,
  Boxes,
  Brain,
  CalendarClock,
  Cloud,
  FileClock,
  KeyRound,
  Layers,
  LayoutDashboard,
  LayoutGrid,
  MessageCircle,
  MessageSquareText,
  Plug,
  Route as RouteIcon,
  Router,
  Sparkles
} from 'lucide-react'

export type Route =
  | 'overview'
  | 'usage'
  | 'providers'
  | 'groups'
  | 'gateway'
  | 'keys'
  | 'routing'
  | 'mcp'
  | 'knowledge'
  | 'memory'
  | 'prompts'
  | 'skills'
  | 'tasks'
  | 'channels'
  | 'apps'
  | 'audit'
  | 'backup'

export type NavIcon = typeof LayoutDashboard

export interface NavItem {
  route: Route
  label: string
  /** Short one-line hint shown in tooltips and quick jump search. */
  description: string
  icon: NavIcon
  /** Extra search keywords for quick jump (⌘K). */
  keywords?: string[]
}

export interface NavGroup {
  id: string
  label: string
  items: NavItem[]
}

/**
 * Single source of truth for top-level navigation groups, routes, labels, and icons.
 * Grouped by user mental model so related capabilities live together and every group is balanced.
 */
export const NAV_GROUPS: NavGroup[] = [
  {
    id: 'workbench',
    label: '工作台',
    items: [
      {
        route: 'overview',
        label: '总览',
        description: '服务状态、核心指标与模块入口',
        icon: LayoutDashboard,
        keywords: ['dashboard', 'home', '状态', '首页']
      },
      {
        route: 'usage',
        label: '用量统计',
        description: 'Token 构成、趋势、缓存命中与性能',
        icon: BarChart3,
        keywords: ['tokens', 'cost', '费用', '统计', '缓存']
      }
    ]
  },
  {
    id: 'models',
    label: '模型与网关',
    items: [
      {
        route: 'providers',
        label: '模型服务',
        description: '供应商、Cherry Plus 与模型对外显示开关',
        icon: Boxes,
        keywords: ['provider', 'openai', 'anthropic', 'gemini', 'cherry plus', '提供商', '对外显示']
      },
      {
        route: 'groups',
        label: '模型路由组',
        description: '多供应商负载均衡、故障转移与熔断策略',
        icon: Layers,
        keywords: ['model group', 'failover', '模型路由组', '熔断', '负载均衡', '对外模型']
      },
      {
        route: 'gateway',
        label: 'API 网关',
        description: '统一接口、Playground 调试与调用日志',
        icon: Router,
        keywords: ['playground', 'logs', 'v1', '调试', '日志', '端点']
      },
      {
        route: 'keys',
        label: '密钥与权限',
        description: '网关密钥、请求配额与 MCP 权限',
        icon: KeyRound,
        keywords: ['api key', 'quota', 'token', 'mcp', '配额', '权限', '白名单']
      },
      {
        route: 'routing',
        label: '路由与单价',
        description: '模型别名、重试回退与费用单价',
        icon: RouteIcon,
        keywords: ['alias', 'fallback', 'pricing', '别名', '回退', '重试', '单价']
      }
    ]
  },
  {
    id: 'capabilities',
    label: '能力与工具',
    items: [
      {
        route: 'mcp',
        label: 'MCP 与联网',
        description: 'MCP 服务器、聚合网关与内置联网工具',
        icon: Plug,
        keywords: ['web_search', 'web_fetch', 'stdio', 'sse', '工具']
      },
      {
        route: 'knowledge',
        label: '知识库',
        description: '文档向量化、切片与语义检索',
        icon: BookOpen,
        keywords: ['rag', 'embedding', '向量', '文档']
      },
      {
        route: 'memory',
        label: '长期记忆',
        description: '跨 Agent 长期记忆与命名空间',
        icon: Brain,
        keywords: ['namespace', 'agent', '记忆']
      },
      {
        route: 'prompts',
        label: '提示词库',
        description: '可复用提示词模板与 MCP Prompts',
        icon: MessageSquareText,
        keywords: ['template', 'prompt', '模板']
      },
      {
        route: 'skills',
        label: 'Skills',
        description: '技能包管理与分发',
        icon: Sparkles,
        keywords: ['skill', '技能']
      }
    ]
  },
  {
    id: 'automation',
    label: '自动化与扩展',
    items: [
      {
        route: 'tasks',
        label: '定时任务',
        description: 'Cron 调度与入站 / 出站 Webhook',
        icon: CalendarClock,
        keywords: ['cron', 'webhook', 'schedule', '调度']
      },
      {
        route: 'channels',
        label: 'IM 频道',
        description: 'Telegram Bot 与 Webhook 双向对话',
        icon: MessageCircle,
        keywords: ['telegram', 'bot', 'im', '机器人']
      },
      {
        route: 'apps',
        label: 'Mini Apps',
        description: '沙箱托管的单文件 HTML 小工具',
        icon: LayoutGrid,
        keywords: ['html', 'widget', '沙箱', '小工具']
      }
    ]
  },
  {
    id: 'system',
    label: '系统',
    items: [
      {
        route: 'audit',
        label: '审计日志',
        description: '管理端写操作记录与安全追溯',
        icon: FileClock,
        keywords: ['security', 'log', '审计', '安全']
      },
      {
        route: 'backup',
        label: '备份与同步',
        description: '本地 JSON 快照导出与 WebDAV 同步',
        icon: Cloud,
        keywords: ['webdav', 'export', 'import', '快照', '恢复']
      }
    ]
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
