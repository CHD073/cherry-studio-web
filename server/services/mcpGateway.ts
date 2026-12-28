/**
 * Aggregated MCP gateway.
 *
 * Exposes every enabled MCP server as a single stateless Streamable HTTP MCP endpoint (`/mcp`),
 * authenticated with a regular gateway key and filtered by the key's `mcpAccess` scope.
 *
 * Naming rules:
 *  - tool / prompt:  `<serverSlug>__<originalName>`   (names containing `__` are collapsed to `_`)
 *  - resource URI:   `cherry-mcp://<serverSlug>/<base64url(originalUri)>`
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import {
  CallToolRequestSchema,
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema
} from '@modelcontextprotocol/sdk/types.js'
import type {
  McpGatewayLog,
  McpGatewayServerInfo,
  McpGatewayState,
  McpKeyAccess,
  McpPromptInfo,
  McpResourceInfo,
  McpServerConfig,
  McpServerView,
  McpToolCallResult,
  McpToolInfo
} from '../../shared/types'
import { newId, sha256 } from '../security'
import { addMcpGatewayLog, getState, persist, type GatewayKeyRecord } from '../store'
import { toPublicKeyInfo } from './gateway'
import { GatewayError } from './llm'
import { buildKnowledgeState, knowledgeToolsAvailable, searchKnowledge } from './knowledge'
import { addMemory, deleteMemory, listMemory, memoryToolsAvailable, searchMemory } from './memory'
import { callMcpTool, connectMcpServer, getMcpPrompt, listMcpServers, readMcpResource, toView } from './mcp'
import { listExposedLibraryPrompts, promptLibraryAvailable, PROMPTLIB_PREFIX, renderLibraryPrompt } from './promptLibrary'
import { buildMiniAppsState, createMiniApp, deleteMiniApp, miniAppsToolsAvailable, resolveMiniApp, updateMiniApp } from './miniApps'
import { findSkill, skillsAvailable } from './skills'
import { fetchWebPage, runWebSearch } from './webTools'

const GATEWAY_SERVER_NAME = 'cherry-studio-web-mcp'
const GATEWAY_SERVER_VERSION = '0.1.0'
const RESOURCE_SCHEME = 'cherry-mcp'
const SLUG_MAX_LENGTH = 16
/** How long list requests wait for enabled-but-not-yet-connected servers before answering. */
const LIST_WAIT_MS = Number(process.env.MCP_GATEWAY_WAIT_MS || 20000)

/** Built-in tools exposed without any upstream MCP server (names are unprefixed and never collide with `<slug>__<tool>`). */
const BUILTIN_WEB_TOOLS: Array<{ name: 'web_search' | 'web_fetch'; description: string; inputSchema: Record<string, any> }> = [
  {
    name: 'web_search',
    description: '联网搜索网页，返回相关结果的标题、链接与摘要（Cherry Studio Web 内置工具；需在「MCP 服务器」页的「内置联网工具」卡片中配置搜索服务）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词' },
        max_results: { type: 'integer', minimum: 1, maximum: 10, default: 5, description: '返回结果数量（1-10，默认 5）' }
      },
      required: ['query'],
      additionalProperties: false
    }
  },
  {
    name: 'web_fetch',
    description: '抓取指定 http/https 网页并提取可读正文，可用于阅读搜索结果或文档页面（Cherry Studio Web 内置工具）。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要抓取的 http/https 网页地址' },
        max_chars: { type: 'integer', minimum: 500, maximum: 30000, default: 8000, description: '最多返回的正文字符数（500-30000，默认 8000）' }
      },
      required: ['url'],
      additionalProperties: false
    }
  }
]

/** Built-in knowledge tools exposed whenever knowledge bases exist and the feature is enabled. */
const BUILTIN_KNOWLEDGE_TOOLS: Array<{ name: 'knowledge_list' | 'knowledge_search'; description: string; inputSchema: Record<string, any> }> = [
  {
    name: 'knowledge_list',
    description: '列出知识库中可用的知识库（ID、名称、描述、文档与切片数量），用于选择 knowledge_search 的 base_id（Cherry Studio Web 内置工具）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'knowledge_search',
    description: '在知识库中按语义相似度检索相关文档片段，返回最相关的切片及相似度分数（Cherry Studio Web 内置工具）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索问题或关键词' },
        base_id: { type: 'string', description: '可选：只在该知识库 ID 中检索（可从 knowledge_list 获取）' },
        top_k: { type: 'integer', minimum: 1, maximum: 10, default: 5, description: '返回片段数量（1-10，默认 5）' }
      },
      required: ['query'],
      additionalProperties: false
    }
  }
]

/** Built-in long-term memory tools exposed whenever the memory service is enabled. */
const BUILTIN_MEMORY_TOOLS: Array<{
  name: 'memory_add' | 'memory_search' | 'memory_list' | 'memory_delete'
  description: string
  inputSchema: Record<string, any>
}> = [
  {
    name: 'memory_add',
    description: '添加或更新一条长期记忆（会生成向量）；可用 namespace 隔离不同 Agent / 项目，传入 id 时更新已有记忆（Cherry Studio Web 内置工具）。',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: '要记住的内容（上限 4000 字符）' },
        namespace: { type: 'string', description: '命名空间，默认 default' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选标签，最多 10 个' },
        id: { type: 'string', description: '可选：要更新的记忆 ID' }
      },
      required: ['content'],
      additionalProperties: false
    }
  },
  {
    name: 'memory_search',
    description: '按语义相似度检索长期记忆；省略 namespace 时检索全部命名空间（Cherry Studio Web 内置工具）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索问题或关键词' },
        namespace: { type: 'string', description: '可选：只在该命名空间中检索' },
        top_k: { type: 'integer', minimum: 1, maximum: 10, default: 5, description: '返回数量（1-10，默认 5）' }
      },
      required: ['query'],
      additionalProperties: false
    }
  },
  {
    name: 'memory_list',
    description: '列出长期记忆（按更新时间倒序），可按 namespace 过滤（Cherry Studio Web 内置工具）。',
    inputSchema: {
      type: 'object',
      properties: {
        namespace: { type: 'string', description: '可选：只列出该命名空间的记忆' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: '返回数量（1-50，默认 20）' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'memory_delete',
    description: '按 ID 删除一条长期记忆（Cherry Studio Web 内置工具）。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: '要删除的记忆 ID（可从 memory_list / memory_search 获取）' } },
      required: ['id'],
      additionalProperties: false
    }
  }
]

/** Built-in Skills registry tools exposed whenever at least one skill exists and the registry is enabled. */
const BUILTIN_SKILL_TOOLS: Array<{ name: 'skill_list' | 'skill_get'; description: string; inputSchema: Record<string, any> }> = [
  {
    name: 'skill_list',
    description: '列出 Skills 仓库中可用的技能（ID、名称、slug、描述、标签），可按 tag 过滤（Cherry Studio Web 内置工具）。',
    inputSchema: {
      type: 'object',
      properties: { tag: { type: 'string', description: '可选：只列出包含该标签的技能' } },
      additionalProperties: false
    }
  },
  {
    name: 'skill_get',
    description: '按 ID、名称或 slug 获取一个 Skill 的完整内容（SKILL.md 风格的说明与步骤）（Cherry Studio Web 内置工具）。',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Skill 的 ID、名称或 slug' } },
      required: ['name'],
      additionalProperties: false
    }
  }
]

/** Built-in Mini Apps management tools exposed whenever Mini Apps hosting is enabled. */
const BUILTIN_MINI_APP_TOOLS: Array<{
  name: 'mini_app_list' | 'mini_app_get' | 'mini_app_create' | 'mini_app_update' | 'mini_app_delete'
  description: string
  inputSchema: Record<string, any>
}> = [
  {
    name: 'mini_app_list',
    description: '列出当前 Mini Apps（ID、名称、slug、描述、启用状态、公开地址、更新时间与 HTML 字符数），用于选择和编辑已有 Mini App（Cherry Studio Web 内置工具）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'mini_app_get',
    description: '按 id 或 slug 获取一个 Mini App 的详情与完整单文件 HTML，用于读取后修改（Cherry Studio Web 内置工具）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Mini App 的 ID（优先使用，改名后仍保持不变）' },
        slug: { type: 'string', description: 'Mini App 的公开地址 slug（可通过 mini_app_list 获取）' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'mini_app_create',
    description: '创建新的单文件 HTML Mini App 并托管到 /apps/<slug>，返回 id、slug 与公开地址。HTML 应为一个完整可运行的单文件页面（内联 CSS/JS，无需构建，最多 200000 字符）；如页面需要调用模型网关，请让用户输入网关密钥而不要在 HTML 中硬编码长期密钥（Cherry Studio Web 内置工具）。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Mini App 名称（唯一，最多 80 字符）' },
        description: { type: 'string', description: '可选：应用说明（最多 500 字符）' },
        html: { type: 'string', description: '完整单文件 HTML 文档内容（最多 200000 字符）' },
        enabled: { type: 'boolean', description: '是否启用公开访问，默认 true' }
      },
      required: ['name', 'html'],
      additionalProperties: false
    }
  },
  {
    name: 'mini_app_update',
    description: '修改已有 Mini App 的名称、描述、HTML 或启用状态（按 id 或 slug 定位，至少提供一个变更字段）。建议先 mini_app_get 读取当前 HTML，再提交修改后的完整 HTML；修改 name 会重新生成 slug 与公开地址，优先使用 id 定位（Cherry Studio Web 内置工具）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Mini App 的 ID（优先使用）' },
        slug: { type: 'string', description: 'Mini App 当前的 slug' },
        name: { type: 'string', description: '新名称（最多 80 字符；改名会重新生成 slug / 公开地址）' },
        description: { type: 'string', description: '新描述（最多 500 字符，传空字符串清除）' },
        html: { type: 'string', description: '新的完整单文件 HTML（最多 200000 字符）' },
        enabled: { type: 'boolean', description: '是否启用公开访问' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'mini_app_delete',
    description: '按 id 或 slug 删除一个 Mini App（公开地址立即失效，此操作不可撤销）（Cherry Studio Web 内置工具）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Mini App 的 ID（优先使用）' },
        slug: { type: 'string', description: 'Mini App 的 slug' }
      },
      additionalProperties: false
    }
  }
]

/** Names of the built-in tools currently exposed through the gateway. */
export function builtinGatewayToolNames(): string[] {
  const names: string[] = []
  if (getState().webTools.enabled) names.push(...BUILTIN_WEB_TOOLS.map((tool) => tool.name))
  if (knowledgeToolsAvailable()) names.push(...BUILTIN_KNOWLEDGE_TOOLS.map((tool) => tool.name))
  if (memoryToolsAvailable()) names.push(...BUILTIN_MEMORY_TOOLS.map((tool) => tool.name))
  if (skillsAvailable()) names.push(...BUILTIN_SKILL_TOOLS.map((tool) => tool.name))
  if (miniAppsToolsAvailable()) names.push(...BUILTIN_MINI_APP_TOOLS.map((tool) => tool.name))
  return names
}

// ---------------------------------------------------------------------------
// Per-key tool allowlist
// ---------------------------------------------------------------------------

/** null = unrestricted; Set = only listed exposed tool names are allowed (an empty set allows nothing). */
function toolAllowlist(key: Pick<GatewayKeyRecord, 'mcpTools'>): Set<string> | null {
  return Array.isArray(key.mcpTools) ? new Set(key.mcpTools) : null
}

function toolAllowed(key: Pick<GatewayKeyRecord, 'mcpTools'>, name: string): boolean {
  const allowlist = toolAllowlist(key)
  return allowlist === null || allowlist.has(name)
}

function builtinToolDefinitions(key: Pick<GatewayKeyRecord, 'mcpTools'>): Array<{ name: string; description: string; inputSchema: Record<string, any> }> {
  const tools: Array<{ name: string; description: string; inputSchema: Record<string, any> }> = []
  const push = (defs: Array<{ name: string; description: string; inputSchema: Record<string, any> }>) => {
    for (const tool of defs) if (toolAllowed(key, tool.name)) tools.push({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })
  }
  if (getState().webTools.enabled) push(BUILTIN_WEB_TOOLS)
  if (knowledgeToolsAvailable()) push(BUILTIN_KNOWLEDGE_TOOLS)
  if (memoryToolsAvailable()) push(BUILTIN_MEMORY_TOOLS)
  if (skillsAvailable()) push(BUILTIN_SKILL_TOOLS)
  if (miniAppsToolsAvailable()) push(BUILTIN_MINI_APP_TOOLS)
  return tools
}

type KeyScope = Pick<GatewayKeyRecord, 'mcpAccess'>

interface ExposedTool {
  exposedName: string
  originalName: string
  serverId: string
  serverName: string
  slug: string
  tool: McpToolInfo
}

interface ExposedPrompt {
  exposedName: string
  originalName: string
  serverId: string
  serverName: string
  slug: string
  prompt: McpPromptInfo
}

interface ExposedResource {
  exposedUri: string
  originalUri: string
  serverId: string
  serverName: string
  slug: string
  resource: McpResourceInfo
}

interface GatewayNamespace {
  servers: Array<{ id: string; name: string; slug: string; view: McpServerView }>
  tools: Map<string, ExposedTool>
  prompts: Map<string, ExposedPrompt>
  resources: Map<string, ExposedResource>
}

// ---------------------------------------------------------------------------
// Access control
// ---------------------------------------------------------------------------

function accessOf(key: KeyScope): McpKeyAccess {
  return key.mcpAccess || 'all'
}

/**
 * Validate / normalize a `mcpAccess` value coming from an API request.
 * When `serverIds` is provided, unknown server IDs are dropped.
 */
export function normalizeMcpAccess(value: unknown, serverIds?: Set<string>): McpKeyAccess {
  if (value === undefined || value === null) return 'all'
  if (value === 'all') return 'all'
  if (value === 'none') return 'none'
  if (Array.isArray(value)) {
    const ids: string[] = []
    for (const raw of value) {
      if (typeof raw !== 'string') continue
      const id = raw.trim()
      if (!id || ids.includes(id)) continue
      if (serverIds && !serverIds.has(id)) continue
      ids.push(id)
      if (ids.length >= 500) break
    }
    return ids.length > 0 ? ids : 'none'
  }
  throw new GatewayError('mcpAccess 必须是 "all"、"none" 或服务器 ID 数组', 400, 'invalid_input')
}

/** Servers this key is allowed to use through the gateway (enabled only). */
function allowedServers(key: KeyScope): McpServerConfig[] {
  const access = accessOf(key)
  if (access === 'none') return []
  return getState().mcpServers.filter(
    (server) => server.enabled && (access === 'all' || (Array.isArray(access) && access.includes(server.id)))
  )
}

// ---------------------------------------------------------------------------
// Namespacing
// ---------------------------------------------------------------------------

function baseSlug(server: McpServerConfig): string {
  let slug = server.name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  if (/^[0-9]/.test(slug)) slug = `m_${slug}`
  slug = slug.slice(0, SLUG_MAX_LENGTH).replace(/_+$/g, '')
  if (!slug) {
    const suffix =
      server.id
        .replace(/^mcp_/, '')
        .replace(/[^a-z0-9]/gi, '')
        .slice(-4)
        .toLowerCase() || 'srv'
    slug = `mcp_${suffix}`
  }
  return slug
}

/**
 * Deterministic, collision-free namespace prefix for every configured server.
 * Computed across all servers so a key's prefix never depends on its access scope.
 */
export function computeServerSlugs(servers: McpServerConfig[]): Map<string, string> {
  const used = new Set<string>()
  const result = new Map<string, string>()
  for (const server of servers) {
    const base = baseSlug(server)
    let slug = base
    let index = 2
    while (used.has(slug)) {
      const suffix = `_${index}`
      slug = `${base.slice(0, SLUG_MAX_LENGTH - suffix.length).replace(/_+$/g, '')}${suffix}`
      index += 1
    }
    used.add(slug)
    result.set(server.id, slug)
  }
  return result
}

/** Collapse `__` so the `<slug>__<part>` split is unambiguous. */
function sanitizePart(name: string): string {
  return String(name || '').replace(/__+/g, '_') || 'unnamed'
}

function uniqueExposedName(prefix: string, rawName: string, taken: Map<string, unknown>): string {
  const base = `${prefix}__${sanitizePart(rawName)}`
  let name = base
  let index = 2
  while (taken.has(name)) {
    name = `${base}_${index}`
    index += 1
  }
  return name
}

function encodeResourceUri(slug: string, uri: string): string {
  return `${RESOURCE_SCHEME}://${slug}/${Buffer.from(uri, 'utf8').toString('base64url')}`
}

export function buildNamespace(key: KeyScope): GatewayNamespace {
  const slugs = computeServerSlugs(getState().mcpServers)
  const ns: GatewayNamespace = { servers: [], tools: new Map(), prompts: new Map(), resources: new Map() }
  for (const server of allowedServers(key)) {
    const slug = slugs.get(server.id) || baseSlug(server)
    const view = toView(server)
    ns.servers.push({ id: server.id, name: server.name, slug, view })
    if (view.status !== 'connected') continue
    for (const tool of view.tools) {
      const exposedName = uniqueExposedName(slug, tool.name, ns.tools)
      ns.tools.set(exposedName, {
        exposedName,
        originalName: tool.name,
        serverId: server.id,
        serverName: server.name,
        slug,
        tool
      })
    }
    for (const resource of view.resources) {
      let exposedUri = encodeResourceUri(slug, resource.uri)
      let index = 2
      while (ns.resources.has(exposedUri)) {
        exposedUri = encodeResourceUri(slug, `${resource.uri}#${index}`)
        index += 1
      }
      ns.resources.set(exposedUri, {
        exposedUri,
        originalUri: resource.uri,
        serverId: server.id,
        serverName: server.name,
        slug,
        resource
      })
    }
    for (const prompt of view.prompts) {
      const exposedName = uniqueExposedName(slug, prompt.name, ns.prompts)
      ns.prompts.set(exposedName, {
        exposedName,
        originalName: prompt.name,
        serverId: server.id,
        serverName: server.name,
        slug,
        prompt
      })
    }
  }
  return ns
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

export type McpAuthResult = { ok: true; key: GatewayKeyRecord } | { ok: false; status: number; code: string; message: string }

function extractToken(request: Request): string | undefined {
  const authorization = request.headers.get('authorization')
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
    if (match) return match[1].trim()
    return undefined
  }
  const apiKey = request.headers.get('x-api-key')
  return apiKey ? apiKey.trim() : undefined
}

export function authenticateMcpGatewayKey(token: string | undefined | null): McpAuthResult {
  const state = getState()
  if (!state.mcpGateway.enabled) {
    return { ok: false, status: 503, code: 'mcp_gateway_disabled', message: 'MCP 聚合网关当前已停用' }
  }
  if (!token) {
    return { ok: false, status: 401, code: 'invalid_api_key', message: '缺少网关密钥。请在请求头中添加 Authorization: Bearer <网关密钥>' }
  }
  const hash = sha256(token.trim())
  const key = state.gateway.keys.find((item) => item.keyHash === hash)
  if (!key) return { ok: false, status: 401, code: 'invalid_api_key', message: '网关密钥无效' }
  if (!key.enabled) return { ok: false, status: 403, code: 'key_disabled', message: '该网关密钥已被停用' }
  if (accessOf(key) === 'none') {
    return { ok: false, status: 403, code: 'mcp_access_denied', message: '该网关密钥未授权访问 MCP 聚合网关（mcpAccess = none）' }
  }
  return { ok: true, key }
}

// ---------------------------------------------------------------------------
// Connection warm-up
// ---------------------------------------------------------------------------

async function warmGatewayServers(key: KeyScope, waitMs?: number): Promise<void> {
  const ids = allowedServers(key).map((server) => server.id)
  if (ids.length === 0) return
  // connectMcpServer never throws for upstream failures (they land in conn.status/error),
  // but keep allSettled so one bad server can never block the others.
  const work = Promise.allSettled(ids.map((id) => connectMcpServer(id))).then(() => undefined)
  if (waitMs === undefined) {
    await work
    return
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, waitMs)
    ;(timer as any).unref?.()
  })
  await Promise.race([work, timeout])
  if (timer) clearTimeout(timer)
}

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

function summarize(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    if (!text) return undefined
    return text.length > 300 ? `${text.slice(0, 300)}…` : text
  } catch {
    return undefined
  }
}

function firstText(result: McpToolCallResult): string | undefined {
  const item = result.content?.find((entry) => entry.type === 'text' && typeof entry.text === 'string')
  return item?.text ? summarize(item.text) : undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function recordLog(
  key: GatewayKeyRecord,
  partial: Omit<McpGatewayLog, 'id' | 'ts' | 'keyId' | 'keyName'>
): void {
  const ts = new Date().toISOString()
  addMcpGatewayLog({ id: newId('mlog'), ts, keyId: key.id, keyName: key.name, ...partial })
  key.mcpRequestCount = (key.mcpRequestCount || 0) + 1
  key.mcpLastUsedAt = ts
  persist()
}

// ---------------------------------------------------------------------------
// Stateless MCP server per request
// ---------------------------------------------------------------------------

function instructionsFor(key: KeyScope): string {
  const connected = buildNamespace(key)
    .servers.filter((entry) => entry.view.status === 'connected')
    .map((entry) => `${entry.name}（前缀 ${entry.slug}，${entry.view.tools.length} 个工具）`)
  const webNote = getState().webTools.enabled ? '另提供内置联网工具 web_search（网页搜索）与 web_fetch（抓取网页并提取可读正文）。' : ''
  const knowledgeNote = knowledgeToolsAvailable() ? '另提供内置知识库工具 knowledge_list（列出知识库）与 knowledge_search（语义检索知识库片段）。' : ''
  const memoryNote = memoryToolsAvailable()
    ? '另提供内置记忆工具 memory_add（添加 / 更新记忆）、memory_search（语义检索记忆）、memory_list（列出记忆）与 memory_delete（删除记忆），可用 namespace 隔离不同 Agent 或项目。'
    : ''
  const libraryNote = promptLibraryAvailable() ? `提示词库中的模板以 MCP Prompt 形式暴露，名称以 ${PROMPTLIB_PREFIX} 开头，可通过 prompts/list 与 prompts/get 使用。` : ''
  const skillsNote = skillsAvailable() ? '另提供内置技能工具 skill_list（列出 Skills）与 skill_get（按 ID、名称或 slug 获取完整说明）。' : ''
  const miniAppsNote = miniAppsToolsAvailable()
    ? '另提供内置 Mini Apps 管理工具 mini_app_list / mini_app_get / mini_app_create / mini_app_update / mini_app_delete，可用于生成、读取与编辑单文件 HTML Mini Apps。'
    : ''
  const header = `Cherry Studio Web MCP 聚合网关。工具与 Prompt 的名称格式为「服务器前缀__原名」；资源 URI 以 ${RESOURCE_SCHEME}:// 开头，请原样传给 resources/read。${webNote}${knowledgeNote}${memoryNote}${skillsNote}${miniAppsNote}${libraryNote}`
  if (connected.length === 0) return `${header}当前没有已连接的 MCP 服务器。`
  return `${header}当前已连接：${connected.join('；')}。`
}

interface MiniAppSummary {
  id: string
  name: string
  slug: string
  description: string
  enabled: boolean
  publicPath: string
  publicUrl: string
  htmlChars: number
  createdAt: string
  updatedAt: string
}

function miniAppSummary(app: { id: string; name: string; slug: string; description?: string; enabled: boolean; html: string; createdAt: string; updatedAt: string }, origin: string): MiniAppSummary {
  const base = String(origin || process.env.CHERRY_WEB_PUBLIC_URL || '').trim().replace(/\/+$/, '')
  const publicPath = `/apps/${app.slug}`
  return {
    id: app.id,
    name: app.name,
    slug: app.slug,
    description: app.description || '',
    enabled: app.enabled,
    publicPath,
    publicUrl: base ? `${base}${publicPath}` : publicPath,
    htmlChars: app.html.length,
    createdAt: app.createdAt,
    updatedAt: app.updatedAt
  }
}

/** Execute a built-in Mini Apps management tool on behalf of the gateway key. */
async function callBuiltinMiniAppTool(
  key: GatewayKeyRecord,
  name: 'mini_app_list' | 'mini_app_get' | 'mini_app_create' | 'mini_app_update' | 'mini_app_delete',
  args: Record<string, any>,
  origin: string
): Promise<any> {
  const started = Date.now()
  const logBase = { action: 'tool' as const, serverId: 'builtin:mini-apps', serverName: '内置 Mini Apps', target: name }
  try {
    if (name === 'mini_app_list') {
      const state = buildMiniAppsState()
      const apps = state.apps.map((app) => miniAppSummary(app, origin))
      const text =
        apps.length === 0
          ? '当前还没有 Mini App，可调用 mini_app_create 创建一个单文件 HTML 小工具。'
          : `Mini Apps（${apps.length}）：\n${apps
              .map(
                (app, index) =>
                  `${index + 1}. ${app.name}（ID：${app.id}，slug：${app.slug}，${app.enabled ? '已启用' : '已停用'}）${app.description ? ` — ${app.description}` : ''}\n   地址：${app.publicUrl} · HTML ${app.htmlChars} 字符 · 更新于 ${app.updatedAt}`
              )
              .join('\n')}`
      recordLog(key, { ...logBase, status: 'success', durationMs: Date.now() - started, preview: `列出 ${apps.length} 个 Mini App` })
      return { content: [{ type: 'text', text }], structuredContent: { enabled: state.enabled, total: apps.length, apps } }
    }

    if (name === 'mini_app_get') {
      const app = resolveMiniApp({ id: args.id, slug: args.slug })
      const summary = miniAppSummary(app, origin)
      recordLog(key, {
        ...logBase,
        status: 'success',
        durationMs: Date.now() - started,
        preview: `读取 ${app.name}（${app.slug}，${app.html.length} 字符）`
      })
      return {
        content: [
          {
            type: 'text',
            text: `Mini App「${app.name}」（ID：${app.id}，slug：${app.slug}，${app.enabled ? '已启用' : '已停用'}）\n公开地址：${summary.publicUrl}${app.description ? `\n描述：${app.description}` : ''}\n\n${app.html}`
          }
        ],
        structuredContent: { app: { ...summary, html: app.html } }
      }
    }

    if (name === 'mini_app_create') {
      if (args.enabled !== undefined && typeof args.enabled !== 'boolean') {
        throw new GatewayError('enabled 必须是布尔值', 400, 'invalid_input')
      }
      const createdState = createMiniApp({
        name: args.name,
        description: args.description,
        html: args.html,
        ...(args.enabled !== undefined ? { enabled: args.enabled } : {})
      })
      const wantedName = typeof args.name === 'string' ? args.name.trim().slice(0, 80) : ''
      const created = createdState.apps.find((app) => app.name === wantedName)
      if (!created) throw new GatewayError('Mini App 创建失败：未找到新创建的应用', 500, 'internal_error')
      const summary = miniAppSummary(created, origin)
      const text = `已创建 Mini App「${created.name}」（ID：${created.id}，slug：${created.slug}），公开地址：${summary.publicUrl}（${created.html.length} 字符，${created.enabled ? '已启用' : '已停用'}）。`
      recordLog(key, { ...logBase, status: 'success', durationMs: Date.now() - started, preview: `创建 ${created.name}（${created.slug}，${created.html.length} 字符）` })
      return { content: [{ type: 'text', text }], structuredContent: { app: summary, total: createdState.apps.length } }
    }

    if (name === 'mini_app_update') {
      const app = resolveMiniApp({ id: args.id, slug: args.slug })
      if (args.enabled !== undefined && typeof args.enabled !== 'boolean') {
        throw new GatewayError('enabled 必须是布尔值', 400, 'invalid_input')
      }
      const patch: Record<string, unknown> = {}
      if (args.name !== undefined) patch.name = args.name
      if (args.description !== undefined) patch.description = args.description
      if (args.html !== undefined) patch.html = args.html
      if (args.enabled !== undefined) patch.enabled = args.enabled
      if (Object.keys(patch).length === 0) {
        throw new GatewayError('至少提供 name、description、html 或 enabled 之一', 400, 'invalid_input')
      }
      const previousSlug = app.slug
      const updatedState = updateMiniApp(app.id, patch)
      const updated = updatedState.apps.find((item) => item.id === app.id)
      if (!updated) throw new GatewayError('Mini App 更新失败：未找到更新后的应用', 500, 'internal_error')
      const summary = miniAppSummary(updated, origin)
      const slugChanged = previousSlug !== updated.slug
      const text = `已更新 Mini App「${updated.name}」（ID：${updated.id}，slug：${updated.slug}${slugChanged ? `，原 slug：${previousSlug}` : ''}），公开地址：${summary.publicUrl}（${updated.html.length} 字符，${updated.enabled ? '已启用' : '已停用'}）。`
      recordLog(key, {
        ...logBase,
        status: 'success',
        durationMs: Date.now() - started,
        preview: `更新 ${updated.name}（${previousSlug}${slugChanged ? ` → ${updated.slug}` : ''}，${updated.html.length} 字符）`
      })
      return {
        content: [{ type: 'text', text }],
        structuredContent: { app: summary, slugChanged, previousSlug }
      }
    }

    const app = resolveMiniApp({ id: args.id, slug: args.slug })
    const summary = miniAppSummary(app, origin)
    deleteMiniApp(app.id)
    const text = `已删除 Mini App「${app.name}」（ID：${app.id}，slug：${app.slug}），原公开地址 ${summary.publicUrl} 已失效。`
    recordLog(key, { ...logBase, status: 'success', durationMs: Date.now() - started, preview: `删除 ${app.name}（${app.slug}）` })
    return { content: [{ type: 'text', text }], structuredContent: { deleted: true, app: summary } }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    recordLog(key, { ...logBase, status: 'error', durationMs: Date.now() - started, error: message })
    return { content: [{ type: 'text', text: `${name} 调用失败：${message}` }], isError: true }
  }
}

/**
 * Execute a built-in web tool on behalf of the gateway key. Always returns a CallToolResult;
 * failures become `isError: true` results with a readable message so agents can recover.
 */
async function callBuiltinWebTool(key: GatewayKeyRecord, name: 'web_search' | 'web_fetch', args: Record<string, any>): Promise<any> {
  const started = Date.now()
  const logBase = { action: 'tool' as const, serverId: 'builtin:web', serverName: '内置联网工具', target: name }
  try {
    if (name === 'web_search') {
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      if (!query) throw new GatewayError('缺少参数 query（搜索关键词）', 400, 'invalid_input')
      const requested = Number(args.max_results)
      const maxResults = Number.isFinite(requested) ? Math.max(1, Math.min(10, Math.floor(requested))) : 5
      const outcome = await runWebSearch(getState().webTools.search, query, maxResults)
      const lines = outcome.results.map(
        (item, index) => `${index + 1}. ${item.title}\n   ${item.url}${item.snippet ? `\n   ${item.snippet}` : ''}`
      )
      const text =
        outcome.results.length > 0
          ? `搜索「${query}」（${outcome.provider}）结果：\n${lines.join('\n')}`
          : `没有找到「${query}」的相关结果。`
      recordLog(key, { ...logBase, status: 'success', durationMs: Date.now() - started, preview: text.slice(0, 300) })
      return {
        content: [{ type: 'text', text }],
        structuredContent: { query, provider: outcome.provider, results: outcome.results }
      }
    }

    const url = typeof args.url === 'string' ? args.url.trim() : ''
    if (!url) throw new GatewayError('缺少参数 url（网页地址）', 400, 'invalid_input')
    const requestedChars = Number(args.max_chars)
    const maxChars = Number.isFinite(requestedChars) ? Math.max(500, Math.min(30000, Math.floor(requestedChars))) : 8000
    const page = await fetchWebPage(url, { maxChars })
    const header = `${page.title ? `标题：${page.title}\n` : ''}URL：${page.finalUrl}\n\n`
    const text = `${header}${page.content}${page.truncated ? `\n\n[内容已截断，仅保留前 ${maxChars} 个字符]` : ''}`
    recordLog(key, { ...logBase, status: 'success', durationMs: Date.now() - started, preview: text.slice(0, 300) })
    return {
      content: [{ type: 'text', text }],
      structuredContent: {
        url: page.url,
        finalUrl: page.finalUrl,
        title: page.title,
        mimeType: page.mimeType,
        content: page.content,
        truncated: page.truncated
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    recordLog(key, { ...logBase, status: 'error', durationMs: Date.now() - started, error: message })
    return { content: [{ type: 'text', text: `${name} 调用失败：${message}` }], isError: true }
  }
}

/** Execute a built-in knowledge tool on behalf of the gateway key. */
async function callBuiltinKnowledgeTool(
  key: GatewayKeyRecord,
  name: 'knowledge_list' | 'knowledge_search',
  args: Record<string, any>
): Promise<any> {
  const started = Date.now()
  const logBase = { action: 'tool' as const, serverId: 'builtin:knowledge', serverName: '内置知识库', target: name }
  try {
    if (name === 'knowledge_list') {
      const state = buildKnowledgeState()
      const bases = state.bases.map((base) => ({
        id: base.id,
        name: base.name,
        description: base.description || '',
        documentCount: base.documentCount,
        chunkCount: base.chunkCount
      }))
      const text =
        bases.length === 0
          ? '当前没有知识库。'
          : `可用知识库（${bases.length}）：\n${bases
              .map(
                (base, index) =>
                  `${index + 1}. ${base.name}（ID：${base.id}）${base.description ? ` — ${base.description}` : ''}\n   ${base.documentCount} 篇文档 · ${base.chunkCount} 个切片`
              )
              .join('\n')}`
      recordLog(key, { ...logBase, status: 'success', durationMs: Date.now() - started, preview: text.slice(0, 300) })
      return {
        content: [{ type: 'text', text }],
        structuredContent: { bases, embeddingModel: state.embeddingModel, embeddingModelAvailable: state.embeddingModelAvailable }
      }
    }

    const query = typeof args.query === 'string' ? args.query.trim() : ''
    if (!query) throw new GatewayError('缺少参数 query（检索问题或关键词）', 400, 'invalid_input')
    const result = await searchKnowledge(query, { baseId: args.base_id, topK: args.top_k })
    const lines = result.hits.map(
      (hit, index) =>
        `${index + 1}. [${hit.score.toFixed(4)}] ${hit.title} · ${hit.baseName}\n   ${hit.text.length > 600 ? `${hit.text.slice(0, 600)}…` : hit.text}`
    )
    const text =
      result.hits.length === 0
        ? `知识库中没有找到与「${query}」相关的片段。`
        : `检索「${query}」结果（${result.hits.length} 条，按相似度排序）：\n${lines.join('\n')}`
    recordLog(key, { ...logBase, status: 'success', durationMs: Date.now() - started, preview: text.slice(0, 300) })
    return {
      content: [{ type: 'text', text }],
      structuredContent: {
        query: result.query,
        ...(result.baseId ? { baseId: result.baseId } : {}),
        results: result.hits
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    recordLog(key, { ...logBase, status: 'error', durationMs: Date.now() - started, error: message })
    return { content: [{ type: 'text', text: `${name} 调用失败：${message}` }], isError: true }
  }
}

/** Execute a built-in memory tool on behalf of the gateway key. */
async function callBuiltinMemoryTool(
  key: GatewayKeyRecord,
  name: 'memory_add' | 'memory_search' | 'memory_list' | 'memory_delete',
  args: Record<string, any>
): Promise<any> {
  const started = Date.now()
  const logBase = { action: 'tool' as const, serverId: 'builtin:memory', serverName: '内置记忆', target: name }
  try {
    if (name === 'memory_add') {
      const result = await addMemory({ content: args.content, namespace: args.namespace, tags: args.tags, id: args.id })
      const record = result.record
      const text = `已记住（命名空间 ${record.namespace}，ID ${record.id}）：${record.content}${record.tags.length > 0 ? `\n标签：${record.tags.join(', ')}` : ''}`
      recordLog(key, { ...logBase, status: 'success', durationMs: Date.now() - started, preview: text.slice(0, 300) })
      return { content: [{ type: 'text', text }], structuredContent: { record } }
    }

    if (name === 'memory_search') {
      const result = await searchMemory(args.query, { namespace: args.namespace, topK: args.top_k })
      const lines = result.hits.map(
        (hit, index) =>
          `${index + 1}. [${hit.score.toFixed(4)}] (${hit.namespace}) ${hit.content}${hit.tags.length > 0 ? `\n   标签：${hit.tags.join(', ')}` : ''}`
      )
      const text =
        result.hits.length === 0
          ? `没有找到与「${result.query}」相关的记忆。`
          : `记忆检索「${result.query}」结果（${result.hits.length} 条）：\n${lines.join('\n')}`
      recordLog(key, { ...logBase, status: 'success', durationMs: Date.now() - started, preview: text.slice(0, 300) })
      return {
        content: [{ type: 'text', text }],
        structuredContent: {
          query: result.query,
          ...(result.namespace ? { namespace: result.namespace } : {}),
          results: result.hits
        }
      }
    }

    if (name === 'memory_list') {
      const result = listMemory({ namespace: args.namespace, limit: args.limit })
      const lines = result.memories.map(
        (record, index) =>
          `${index + 1}. (${record.namespace}) ${record.content}${record.tags.length > 0 ? `\n   标签：${record.tags.join(', ')}` : ''}\n   ID：${record.id} · 更新于 ${record.updatedAt}`
      )
      const text =
        result.memories.length === 0
          ? '当前没有长期记忆。'
          : `长期记忆（共 ${result.total} 条${result.namespace ? `，命名空间 ${result.namespace}` : ''}）：\n${lines.join('\n')}`
      recordLog(key, { ...logBase, status: 'success', durationMs: Date.now() - started, preview: text.slice(0, 300) })
      return {
        content: [{ type: 'text', text }],
        structuredContent: {
          ...(result.namespace ? { namespace: result.namespace } : {}),
          total: result.total,
          memories: result.memories
        }
      }
    }

    const deleted = deleteMemory(args.id)
    const text = `已删除记忆 ${deleted.id}（剩余 ${deleted.remaining} 条）。`
    recordLog(key, { ...logBase, status: 'success', durationMs: Date.now() - started, preview: text })
    return { content: [{ type: 'text', text }], structuredContent: { deleted: true, id: deleted.id, remaining: deleted.remaining } }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    recordLog(key, { ...logBase, status: 'error', durationMs: Date.now() - started, error: message })
    return { content: [{ type: 'text', text: `${name} 调用失败：${message}` }], isError: true }
  }
}

/** Execute a built-in Skills registry tool on behalf of the gateway key. */
async function callBuiltinSkillTool(key: GatewayKeyRecord, name: 'skill_list' | 'skill_get', args: Record<string, any>): Promise<any> {
  const started = Date.now()
  const logBase = { action: 'tool' as const, serverId: 'builtin:skills', serverName: '内置 Skills', target: name }
  try {
    if (name === 'skill_list') {
      const tag = typeof args.tag === 'string' ? args.tag.trim() : ''
      const skills = getState().skills.skills
        .filter((skill) => !tag || skill.tags.includes(tag))
        .map((skill) => ({
          id: skill.id,
          name: skill.name,
          slug: skill.slug,
          description: skill.description || '',
          tags: skill.tags,
          updatedAt: skill.updatedAt
        }))
      const text =
        skills.length === 0
          ? tag
            ? `没有找到带标签「${tag}」的 Skill。`
            : '当前没有可用的 Skill。'
          : `可用 Skills（${skills.length}）：\n${skills
              .map((skill, index) => `${index + 1}. ${skill.name}（slug：${skill.slug}，ID：${skill.id}）${skill.description ? ` — ${skill.description}` : ''}${skill.tags.length ? `\n   标签：${skill.tags.join(', ')}` : ''}`)
              .join('\n')}`
      recordLog(key, { ...logBase, status: 'success', durationMs: Date.now() - started, preview: text.slice(0, 300) })
      return { content: [{ type: 'text', text }], structuredContent: { total: skills.length, skills } }
    }

    const ref = typeof args.name === 'string' ? args.name.trim() : ''
    if (!ref) throw new GatewayError('缺少参数 name（Skill 的 ID、名称或 slug）', 400, 'invalid_input')
    const skill = findSkill(ref)
    if (!skill) throw new GatewayError(`未找到 Skill「${ref}」。请先调用 skill_list 查看可用技能。`, 404, 'not_found')
    const text = `# ${skill.name}\n\n${skill.description ? `${skill.description}\n\n` : ''}${skill.content}`
    recordLog(key, { ...logBase, status: 'success', durationMs: Date.now() - started, preview: `${skill.name}: ${skill.content}`.slice(0, 300) })
    return {
      content: [{ type: 'text', text }],
      structuredContent: {
        skill: {
          id: skill.id,
          name: skill.name,
          slug: skill.slug,
          description: skill.description || '',
          tags: skill.tags,
          content: skill.content,
          updatedAt: skill.updatedAt
        }
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    recordLog(key, { ...logBase, status: 'error', durationMs: Date.now() - started, error: message })
    return { content: [{ type: 'text', text: `${name} 调用失败：${message}` }], isError: true }
  }
}

function createGatewayServer(key: GatewayKeyRecord, origin = ''): Server {
  const server = new Server(
    { name: GATEWAY_SERVER_NAME, version: GATEWAY_SERVER_VERSION },
    {
      capabilities: { tools: {}, resources: {}, prompts: {} },
      instructions: instructionsFor(key)
    }
  )

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    await warmGatewayServers(key, LIST_WAIT_MS)
    const ns = buildNamespace(key)
    const builtin = builtinToolDefinitions(key)
    const upstreamTools = [...ns.tools.values()]
      .filter(({ exposedName }) => toolAllowed(key, exposedName))
      .map(({ exposedName, tool, serverName }) => ({
        name: exposedName,
        description: `[${serverName}] ${tool.description || tool.name}`,
        inputSchema: tool.inputSchema || { type: 'object', properties: {} },
        ...(tool.title ? { title: tool.title } : {}),
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        ...(tool.annotations ? { annotations: tool.annotations } : {})
      }))
    return { tools: [...builtin, ...upstreamTools] }
  })

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name
    const args = (request.params.arguments || {}) as Record<string, any>

    if (!toolAllowed(key, name)) {
      recordLog(key, {
        action: 'tool',
        serverId: '-',
        serverName: '-',
        target: name,
        status: 'error',
        durationMs: 0,
        error: '当前网关密钥未被授权调用该工具'
      })
      return {
        content: [{ type: 'text', text: `当前网关密钥未被授权调用工具「${name}」。请联系管理员在 MCP 聚合网关的密钥工具权限中放开该工具。` }],
        isError: true
      }
    }

    if (getState().webTools.enabled && (name === 'web_search' || name === 'web_fetch')) {
      return await callBuiltinWebTool(key, name, args)
    }

    if (knowledgeToolsAvailable() && (name === 'knowledge_list' || name === 'knowledge_search')) {
      return await callBuiltinKnowledgeTool(key, name, args)
    }

    if (
      memoryToolsAvailable() &&
      (name === 'memory_add' || name === 'memory_search' || name === 'memory_list' || name === 'memory_delete')
    ) {
      return await callBuiltinMemoryTool(key, name, args)
    }

    if (skillsAvailable() && (name === 'skill_list' || name === 'skill_get')) {
      return await callBuiltinSkillTool(key, name, args)
    }

    if (
      miniAppsToolsAvailable() &&
      (name === 'mini_app_list' ||
        name === 'mini_app_get' ||
        name === 'mini_app_create' ||
        name === 'mini_app_update' ||
        name === 'mini_app_delete')
    ) {
      return await callBuiltinMiniAppTool(key, name, args, origin)
    }

    let ns = buildNamespace(key)
    let entry = ns.tools.get(name)
    if (!entry) {
      // The server may be enabled but not connected yet: warm fully, then resolve again.
      await warmGatewayServers(key)
      ns = buildNamespace(key)
      entry = ns.tools.get(name)
    }
    if (!entry) {
      recordLog(key, {
        action: 'tool',
        serverId: '-',
        serverName: '-',
        target: name,
        status: 'error',
        durationMs: 0,
        error: '工具不存在，或所属服务器未启用/未连接'
      })
      return {
        content: [
          {
            type: 'text',
            text: `未找到工具「${name}」。工具名格式为「服务器前缀__工具名」，请先调用 tools/list 查看当前可用工具。`
          }
        ],
        isError: true
      }
    }

    const started = Date.now()
    try {
      const result = await callMcpTool(entry.serverId, entry.originalName, args)
      const failed = Boolean(result.isError)
      recordLog(key, {
        action: 'tool',
        serverId: entry.serverId,
        serverName: entry.serverName,
        target: name,
        status: failed ? 'error' : 'success',
        durationMs: Date.now() - started,
        error: failed ? firstText(result) : undefined,
        preview: failed ? undefined : summarize(result.structuredContent ?? result.content)
      })
      return {
        content: result.content,
        ...(result.isError ? { isError: true } : {}),
        ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {})
      }
    } catch (error) {
      const message = errorMessage(error)
      recordLog(key, {
        action: 'tool',
        serverId: entry.serverId,
        serverName: entry.serverName,
        target: name,
        status: 'error',
        durationMs: Date.now() - started,
        error: message
      })
      return {
        content: [{ type: 'text', text: `工具「${name}」调用失败：${message}` }],
        isError: true
      }
    }
  })

  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    await warmGatewayServers(key, LIST_WAIT_MS)
    const ns = buildNamespace(key)
    const resources = [...ns.resources.values()].map(({ exposedUri, resource, serverName, originalUri }) => ({
      uri: exposedUri,
      name: `[${serverName}] ${resource.name || originalUri}`,
      ...(resource.description ? { description: resource.description } : {}),
      ...(resource.mimeType ? { mimeType: resource.mimeType } : {})
    }))
    return { resources }
  })

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri
    let ns = buildNamespace(key)
    let entry = ns.resources.get(uri)
    if (!entry) {
      await warmGatewayServers(key)
      ns = buildNamespace(key)
      entry = ns.resources.get(uri)
    }
    if (!entry) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `未找到资源「${uri}」。请先调用 resources/list，并将网关返回的完整 URI 原样传入。`
      )
    }
    const started = Date.now()
    try {
      const result: any = await readMcpResource(entry.serverId, entry.originalUri)
      const first = result?.contents?.[0]
      recordLog(key, {
        action: 'resource',
        serverId: entry.serverId,
        serverName: entry.serverName,
        target: uri,
        status: 'success',
        durationMs: Date.now() - started,
        preview: first?.text ? summarize(first.text) : summarize(first?.blob ? '[binary]' : first)
      })
      return result
    } catch (error) {
      const message = errorMessage(error)
      recordLog(key, {
        action: 'resource',
        serverId: entry.serverId,
        serverName: entry.serverName,
        target: uri,
        status: 'error',
        durationMs: Date.now() - started,
        error: message
      })
      throw new McpError(ErrorCode.InternalError, `读取资源失败：${message}`)
    }
  })

  server.setRequestHandler(ListPromptsRequestSchema, async () => {
    await warmGatewayServers(key, LIST_WAIT_MS)
    const ns = buildNamespace(key)
    const libraryPrompts = promptLibraryAvailable()
      ? listExposedLibraryPrompts().map(({ exposedName, template }) => ({
          name: exposedName,
          description: `[提示词库] ${template.description || template.name}`,
          ...(template.variables.length > 0
            ? { arguments: template.variables.map((variable) => ({ name: variable, description: `模板变量 ${variable}`, required: false })) }
            : {})
        }))
      : []
    const prompts = [
      ...libraryPrompts,
      ...[...ns.prompts.values()].map(({ exposedName, prompt, serverName }) => ({
        name: exposedName,
        description: `[${serverName}] ${prompt.description || prompt.name}`,
        ...(prompt.arguments ? { arguments: prompt.arguments } : {})
      }))
    ]
    return { prompts }
  })

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const name = request.params.name
    if (promptLibraryAvailable() && name.startsWith(PROMPTLIB_PREFIX)) {
      const started = Date.now()
      const entry = listExposedLibraryPrompts().find((item) => item.exposedName === name)
      if (!entry) {
        throw new McpError(ErrorCode.InvalidParams, `未找到提示词模板「${name}」。请先调用 prompts/list 查看提示词库中可用的模板。`)
      }
      const argsMap: Record<string, string> = {}
      for (const [argName, value] of Object.entries(request.params.arguments || {})) argsMap[argName] = String(value ?? '')
      const rendered = renderLibraryPrompt(entry.template, argsMap)
      recordLog(key, {
        action: 'prompt',
        serverId: 'builtin:promptlib',
        serverName: '提示词库',
        target: name,
        status: 'success',
        durationMs: Date.now() - started,
        preview: rendered.slice(0, 300)
      })
      return {
        description: entry.template.description || entry.template.name,
        messages: [{ role: 'user', content: { type: 'text', text: rendered } }]
      }
    }
    let ns = buildNamespace(key)
    let entry = ns.prompts.get(name)
    if (!entry) {
      await warmGatewayServers(key)
      ns = buildNamespace(key)
      entry = ns.prompts.get(name)
    }
    if (!entry) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `未找到 Prompt「${name}」。Prompt 名称格式为「服务器前缀__原名」，请先调用 prompts/list 查看。`
      )
    }
    const args: Record<string, string> = {}
    for (const [argName, value] of Object.entries(request.params.arguments || {})) {
      args[argName] = String(value ?? '')
    }
    const started = Date.now()
    try {
      const result = await getMcpPrompt(entry.serverId, entry.originalName, args)
      recordLog(key, {
        action: 'prompt',
        serverId: entry.serverId,
        serverName: entry.serverName,
        target: name,
        status: 'success',
        durationMs: Date.now() - started,
        preview: summarize(result)
      })
      return result
    } catch (error) {
      const message = errorMessage(error)
      recordLog(key, {
        action: 'prompt',
        serverId: entry.serverId,
        serverName: entry.serverName,
        target: name,
        status: 'error',
        durationMs: Date.now() - started,
        error: message
      })
      throw new McpError(ErrorCode.InternalError, `获取 Prompt 失败：${message}`)
    }
  })

  return server
}

function jsonResponse(payload: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers }
  })
}

/** Entry point for `POST /mcp` (Streamable HTTP, stateless, JSON responses). */
export async function handleMcpGatewayRequest(request: Request, origin = ''): Promise<Response> {
  const auth = authenticateMcpGatewayKey(extractToken(request))
  if (!auth.ok) {
    return jsonResponse({ error: auth.code, message: auth.message }, auth.status)
  }
  const server = createGatewayServer(auth.key, origin)
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  })
  await server.connect(transport)
  try {
    return await transport.handleRequest(request)
  } finally {
    await server.close().catch(() => undefined)
  }
}

// ---------------------------------------------------------------------------
// Admin state
// ---------------------------------------------------------------------------

export function buildMcpGatewayState(origin: string, includeLogs = false): McpGatewayState {
  const state = getState()
  const slugs = computeServerSlugs(state.mcpServers)
  const servers: McpGatewayServerInfo[] = listMcpServers().map((view) => ({
    id: view.id,
    name: view.name,
    slug: slugs.get(view.id) || baseSlug(view),
    enabled: view.enabled,
    status: view.status,
    tools: view.tools.length,
    resources: view.resources.length,
    prompts: view.prompts.length,
    ...(view.error ? { error: view.error } : {})
  }))
  const exposed = servers.filter((server) => server.enabled && server.status === 'connected')
  const builtinTools = builtinGatewayToolNames()
  const logs = state.mcpGateway.logs
  return {
    enabled: state.mcpGateway.enabled,
    endpoint: `${origin}/mcp`,
    keys: state.gateway.keys.map(toPublicKeyInfo),
    servers,
    builtinTools,
    logs: includeLogs ? logs : [],
    stats: {
      totalRequests: logs.length,
      successRequests: logs.filter((log) => log.status === 'success').length,
      totalTools: exposed.reduce((sum, server) => sum + server.tools, 0) + builtinTools.length,
      totalResources: exposed.reduce((sum, server) => sum + server.resources, 0),
      totalPrompts: exposed.reduce((sum, server) => sum + server.prompts, 0) + (promptLibraryAvailable() ? getState().promptLibrary.prompts.length : 0)
    }
  }
}

export function clearMcpGatewayLogs(): void {
  const state = getState()
  state.mcpGateway.logs = []
  for (const key of state.gateway.keys) {
    key.mcpRequestCount = 0
    key.mcpLastUsedAt = null
  }
  persist()
}