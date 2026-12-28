import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  McpPromptInfo,
  McpResourceInfo,
  McpServerConfig,
  McpServerInput,
  McpServerView,
  McpStatus,
  McpTemplate,
  McpToolCallResult,
  McpToolInfo,
  McpTransport
} from '../../shared/types'
import { newId } from '../security'
import { getState, persist } from '../store'
import { GatewayError } from './llm'

/** Locate the project root both from `server/services` (tsx) and from the `dist-server` bundle. */
function findProjectRoot(start: string): string {
  let dir = start
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, 'package.json')) && (existsSync(join(dir, 'server')) || existsSync(join(dir, 'dist')))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return resolve(start, '..', '..')
}
const PROJECT_ROOT = findProjectRoot(dirname(fileURLToPath(import.meta.url)))
const CONNECT_TIMEOUT_MS = Number(process.env.MCP_CONNECT_TIMEOUT_MS || 60000)
const CALL_TIMEOUT_MS = Number(process.env.MCP_CALL_TIMEOUT_MS || 60000)

interface Connection {
  serverId: string
  client?: Client
  transport?: any
  status: McpStatus
  error?: string
  stderrTail: string
  serverInfo?: { name?: string; version?: string; title?: string }
  capabilities?: Record<string, any>
  tools: McpToolInfo[]
  resources: McpResourceInfo[]
  prompts: McpPromptInfo[]
  connectPromise?: Promise<void>
}

const connections = new Map<string, Connection>()

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
}

function emptyConnection(serverId: string): Connection {
  return { serverId, status: 'disconnected', stderrTail: '', tools: [], resources: [], prompts: [] }
}

function appendStderr(conn: Connection, chunk: any): void {
  const text = stripAnsi(String(chunk))
  conn.stderrTail = (conn.stderrTail + text).slice(-4000)
}

export function toView(server: McpServerConfig): McpServerView {
  const conn = connections.get(server.id)
  return {
    ...server,
    status: conn?.status || 'disconnected',
    error: conn?.error,
    stderrTail: conn?.stderrTail || undefined,
    serverInfo: conn?.serverInfo,
    tools: conn?.tools || [],
    resources: conn?.resources || [],
    prompts: conn?.prompts || []
  }
}

export function listMcpServers(): McpServerView[] {
  return getState().mcpServers.map(toView)
}

export function getMcpServer(id: string): McpServerView | undefined {
  const server = getState().mcpServers.find((item) => item.id === id)
  return server ? toView(server) : undefined
}

function requireServer(id: string): McpServerConfig {
  const server = getState().mcpServers.find((item) => item.id === id)
  if (!server) throw new GatewayError('MCP 服务器不存在', 404, 'not_found')
  return server
}

function cleanStringMap(input: unknown): Record<string, string> {
  const result: Record<string, string> = {}
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      const k = key.trim()
      if (!k || value == null) continue
      result[k] = String(value)
    }
  }
  return result
}

export function createMcpServer(input: McpServerInput): McpServerConfig {
  const transport: McpTransport = ['stdio', 'sse', 'http'].includes(input.transport) ? input.transport : 'stdio'
  const command = typeof input.command === 'string' ? input.command.trim() : ''
  const url = typeof input.url === 'string' ? input.url.trim() : ''
  if (transport === 'stdio' && !command) throw new GatewayError('stdio 类型需要填写启动命令（command）', 400, 'invalid_input')
  if (transport !== 'stdio') {
    if (!url) throw new GatewayError('远程 MCP 服务器需要填写 URL', 400, 'invalid_input')
    try {
      const parsed = new URL(url)
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('bad protocol')
    } catch {
      throw new GatewayError('URL 格式无效，需以 http:// 或 https:// 开头', 400, 'invalid_input')
    }
  }
  const args = Array.isArray(input.args) ? input.args.map((arg) => String(arg)).filter((arg) => arg.length > 0) : []
  const now = new Date().toISOString()
  const server: McpServerConfig = {
    id: newId('mcp'),
    name: (input.name || (transport === 'stdio' ? command : url)).trim().slice(0, 80) || 'MCP Server',
    transport,
    command: transport === 'stdio' ? command : undefined,
    args: transport === 'stdio' ? args : [],
    cwd: transport === 'stdio' && input.cwd?.trim() ? input.cwd.trim() : undefined,
    env: transport === 'stdio' ? cleanStringMap(input.env) : {},
    url: transport === 'stdio' ? undefined : url,
    headers: transport === 'stdio' ? {} : cleanStringMap(input.headers),
    enabled: input.enabled !== false,
    createdAt: now,
    updatedAt: now
  }
  getState().mcpServers.push(server)
  persist()
  return server
}

export async function updateMcpServer(id: string, input: Partial<McpServerInput>): Promise<McpServerConfig> {
  const server = requireServer(id)
  await disconnectMcpServer(id)
  if (input.name !== undefined) server.name = input.name.trim().slice(0, 80) || server.name
  if (input.transport && ['stdio', 'sse', 'http'].includes(input.transport)) server.transport = input.transport
  if (server.transport === 'stdio') {
    if (input.command !== undefined) server.command = input.command.trim()
    if (input.args !== undefined) server.args = input.args.map(String).filter((arg) => arg.length > 0)
    if (input.cwd !== undefined) server.cwd = input.cwd.trim() || undefined
    if (input.env !== undefined) server.env = cleanStringMap(input.env)
    server.url = undefined
    server.headers = {}
  } else {
    if (input.url !== undefined) server.url = input.url.trim()
    if (input.headers !== undefined) server.headers = cleanStringMap(input.headers)
    server.command = undefined
    server.args = []
    server.cwd = undefined
    server.env = {}
  }
  if (input.enabled !== undefined) server.enabled = Boolean(input.enabled)
  server.updatedAt = new Date().toISOString()
  persist()
  return server
}

export async function deleteMcpServer(id: string): Promise<void> {
  requireServer(id)
  await disconnectMcpServer(id)
  const state = getState()
  state.mcpServers = state.mcpServers.filter((item) => item.id !== id)
  persist()
}

function formatConnectionError(error: any): string {
  const message = error?.message || String(error)
  if (/timed out|timeout/i.test(message)) return `连接超时（${Math.round(CONNECT_TIMEOUT_MS / 1000)} 秒）：${message}`
  return message
}

async function createTransport(server: McpServerConfig, conn: Connection, kind: McpTransport): Promise<any> {
  if (kind === 'stdio') {
    const transport = new StdioClientTransport({
      command: server.command!,
      args: server.args,
      env: server.env,
      cwd: server.cwd || PROJECT_ROOT,
      stderr: 'pipe'
    })
    const stderr = (transport as any).stderr
    if (stderr?.on) stderr.on('data', (chunk: any) => appendStderr(conn, chunk))
    return transport
  }
  const url = new URL(server.url!)
  const headers = Object.keys(server.headers).length ? server.headers : undefined
  if (kind === 'sse') {
    return new SSEClientTransport(url, { requestInit: headers ? { headers } : undefined })
  }
  return new StreamableHTTPClientTransport(url, { requestInit: headers ? { headers } : undefined })
}

async function listAllTools(client: Client): Promise<McpToolInfo[]> {
  try {
    const result: any = await client.listTools(undefined, { timeout: 20000 })
    return (result?.tools || []).map((tool: any) => {
      const info: McpToolInfo = {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema
      }
      if (tool.title) info.title = tool.title
      if (tool.outputSchema) info.outputSchema = tool.outputSchema
      if (tool.annotations) info.annotations = tool.annotations
      return info
    })
  } catch {
    return []
  }
}

async function listAllResources(client: Client): Promise<McpResourceInfo[]> {
  try {
    const result: any = await client.listResources(undefined, { timeout: 20000 })
    return (result?.resources || []).map((resource: any) => ({
      uri: resource.uri,
      name: resource.name,
      description: resource.description,
      mimeType: resource.mimeType
    }))
  } catch {
    return []
  }
}

async function listAllPrompts(client: Client): Promise<McpPromptInfo[]> {
  try {
    const result: any = await client.listPrompts(undefined, { timeout: 20000 })
    return (result?.prompts || []).map((prompt: any) => ({
      name: prompt.name,
      description: prompt.description,
      arguments: prompt.arguments
    }))
  } catch {
    return []
  }
}

async function connectAttempt(conn: Connection, server: McpServerConfig, kind: McpTransport): Promise<void> {
  const client = new Client({ name: 'cherry-studio-web', version: '0.1.0' }, { capabilities: {} })
  const transport = await createTransport(server, conn, kind)
  conn.client = client
  conn.transport = transport
  client.onerror = (error: any) => {
    if (conn.status === 'connected') conn.error = error?.message || String(error)
  }
  await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS })
  conn.status = 'connected'
  client.onclose = () => {
    if (conn.status === 'connected') {
      conn.status = 'error'
      conn.error = '与 MCP 服务器的连接已断开'
      conn.tools = []
      conn.resources = []
      conn.prompts = []
    }
  }
  const version: any = client.getServerVersion()
  conn.serverInfo = version ? { name: version.name, version: version.version, title: version.title } : undefined
  conn.capabilities = (client.getServerCapabilities() as Record<string, any>) || {}
  conn.tools = await listAllTools(client)
  conn.resources = await listAllResources(client)
  conn.prompts = await listAllPrompts(client)
}

async function closeConnection(conn: Connection): Promise<void> {
  const client = conn.client
  conn.client = undefined
  conn.transport = undefined
  if (client) {
    try {
      await client.close()
    } catch {
      // ignore close errors
    }
  }
}

async function performConnect(server: McpServerConfig, conn: Connection): Promise<void> {
  conn.status = 'connecting'
  conn.error = undefined
  conn.stderrTail = ''
  conn.tools = []
  conn.resources = []
  conn.prompts = []
  conn.serverInfo = undefined
  conn.capabilities = undefined
  try {
    if (server.transport !== 'http') {
      await connectAttempt(conn, server, server.transport)
      return
    }
    try {
      await connectAttempt(conn, server, 'http')
    } catch (firstError: any) {
      await closeConnection(conn)
      const firstMessage = formatConnectionError(firstError)
      try {
        await connectAttempt(conn, server, 'sse')
      } catch (secondError: any) {
        await closeConnection(conn)
        throw new Error(`Streamable HTTP 连接失败：${firstMessage}；SSE 回退也失败：${formatConnectionError(secondError)}`)
      }
    }
  } catch (error: any) {
    await closeConnection(conn)
    conn.status = 'error'
    conn.error = formatConnectionError(error)
    conn.tools = []
    conn.resources = []
    conn.prompts = []
  }
}

export async function connectMcpServer(id: string): Promise<McpServerView> {
  const server = requireServer(id)
  if (server.transport === 'stdio' && !server.command) {
    const conn = connections.get(id) || emptyConnection(id)
    conn.status = 'error'
    conn.error = '未配置启动命令'
    connections.set(id, conn)
    return toView(server)
  }
  if (server.transport !== 'stdio' && !server.url) {
    const conn = connections.get(id) || emptyConnection(id)
    conn.status = 'error'
    conn.error = '未配置服务器 URL'
    connections.set(id, conn)
    return toView(server)
  }
  const existing = connections.get(id)
  if (existing?.status === 'connected') return toView(server)
  if (existing?.connectPromise) {
    await existing.connectPromise.catch(() => undefined)
    return toView(server)
  }
  const conn = existing || emptyConnection(id)
  connections.set(id, conn)
  conn.connectPromise = performConnect(server, conn).finally(() => {
    conn.connectPromise = undefined
  })
  await conn.connectPromise
  return toView(server)
}

export async function disconnectMcpServer(id: string): Promise<McpServerView> {
  const server = requireServer(id)
  const conn = connections.get(id)
  if (conn) {
    if (conn.connectPromise) await conn.connectPromise.catch(() => undefined)
    await closeConnection(conn)
    connections.delete(id)
  }
  return toView(server)
}

async function ensureConnected(id: string): Promise<{ conn: Connection; client: Client }> {
  const view = await connectMcpServer(id)
  const conn = connections.get(id)
  if (view.status !== 'connected' || !conn?.client) {
    const detail = view.stderrTail ? `\n${view.stderrTail.slice(-800)}` : ''
    throw new GatewayError(`MCP 服务器未连接：${view.error || '未知错误'}${detail}`, 502, 'mcp_not_connected')
  }
  return { conn, client: conn.client }
}

export async function callMcpTool(id: string, name: string, args: Record<string, any> = {}): Promise<McpToolCallResult> {
  if (!name) throw new GatewayError('缺少工具名称', 400, 'invalid_input')
  const { client } = await ensureConnected(id)
  try {
    const result: any = await client.callTool({ name, arguments: args || {} }, undefined, { timeout: CALL_TIMEOUT_MS })
    return {
      content: Array.isArray(result?.content) ? result.content : [],
      isError: Boolean(result?.isError),
      structuredContent: result?.structuredContent,
      raw: result
    }
  } catch (error: any) {
    if (error instanceof GatewayError) throw error
    throw new GatewayError(`工具调用失败：${error?.message || String(error)}`, 502, 'mcp_tool_error')
  }
}

export async function getMcpPrompt(id: string, name: string, args: Record<string, string> = {}): Promise<any> {
  if (!name) throw new GatewayError('缺少 Prompt 名称', 400, 'invalid_input')
  const { client } = await ensureConnected(id)
  try {
    return await client.getPrompt({ name, arguments: args || {} }, { timeout: CALL_TIMEOUT_MS })
  } catch (error: any) {
    throw new GatewayError(`获取 Prompt 失败：${error?.message || String(error)}`, 502, 'mcp_prompt_error')
  }
}

export async function readMcpResource(id: string, uri: string): Promise<any> {
  if (!uri) throw new GatewayError('缺少资源 URI', 400, 'invalid_input')
  const { client } = await ensureConnected(id)
  try {
    return await client.readResource({ uri }, { timeout: CALL_TIMEOUT_MS })
  } catch (error: any) {
    throw new GatewayError(`读取资源失败：${error?.message || String(error)}`, 502, 'mcp_resource_error')
  }
}

export async function importMcpJson(text: string): Promise<{ created: McpServerConfig[]; errors: string[] }> {
  let parsed: any
  try {
    parsed = JSON.parse(text)
  } catch (error: any) {
    throw new GatewayError(`JSON 解析失败：${error?.message || '格式不正确'}`, 400, 'invalid_json')
  }
  const container = parsed?.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : parsed?.servers && typeof parsed.servers === 'object' ? parsed.servers : null
  if (!container || Array.isArray(container)) {
    throw new GatewayError('未找到 mcpServers 对象。格式示例：{"mcpServers":{"服务器名称":{"command":"npx","args":["-y","..."]}}}', 400, 'invalid_format')
  }
  const created: McpServerConfig[] = []
  const errors: string[] = []
  for (const [key, value] of Object.entries<any>(container)) {
    if (!value || typeof value !== 'object') {
      errors.push(`${key}：配置必须是对象`)
      continue
    }
    const rawUrl = typeof value.url === 'string' ? value.url : typeof value.serverUrl === 'string' ? value.serverUrl : ''
    const rawType = String(value.type || value.transport || '').toLowerCase().replace(/[_-]/g, '')
    const isRemote = Boolean(rawUrl) || ['sse', 'http', 'streamablehttp'].includes(rawType)
    const transport: McpTransport = isRemote ? (rawType === 'sse' ? 'sse' : 'http') : 'stdio'
    const input: McpServerInput = {
      name: typeof value.name === 'string' && value.name.trim() ? value.name : key,
      transport,
      command: typeof value.command === 'string' ? value.command : undefined,
      args: Array.isArray(value.args) ? value.args.map(String) : typeof value.args === 'string' ? value.args.split(/\s+/).filter(Boolean) : [],
      cwd: typeof value.cwd === 'string' ? value.cwd : undefined,
      env: value.env && typeof value.env === 'object' ? value.env : undefined,
      url: rawUrl || undefined,
      headers: value.headers && typeof value.headers === 'object' ? value.headers : undefined,
      enabled: value.enabled !== false && value.isActive !== false && value.disabled !== true
    }
    try {
      created.push(createMcpServer(input))
    } catch (error: any) {
      errors.push(`${key}：${error?.message || String(error)}`)
    }
  }
  if (created.length === 0 && errors.length === 0) throw new GatewayError('mcpServers 中没有任何服务器配置', 400, 'invalid_format')
  return { created, errors }
}

export function listMcpTemplates(): McpTemplate[] {
  return [
    {
      key: 'demo',
      name: '内置演示服务器',
      description: '随项目自带的本地 MCP 示例，无需联网与安装，含掷骰子、时间、回显工具及资源与 Prompt。',
      transport: 'stdio',
      command: 'node',
      args: ['server/demo-mcp.mjs'],
      badge: '推荐 · 离线可用'
    },
    {
      key: 'filesystem',
      name: 'Filesystem 文件系统',
      description: '读写本地目录中的文件。请把最后一个参数改为允许访问的目录绝对路径。',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
      badge: 'npx'
    },
    {
      key: 'memory',
      name: 'Memory 知识图谱记忆',
      description: '基于知识图谱的持久化记忆服务，适合为模型提供长期记忆。',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-memory'],
      badge: 'npx'
    },
    {
      key: 'sequential-thinking',
      name: 'Sequential Thinking 序列思考',
      description: '提供可反思、可修订的分步推理工具。',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
      badge: 'npx'
    },
    {
      key: 'playwright',
      name: 'Playwright 浏览器自动化',
      description: '让模型操作真实浏览器：导航、点击、填表、截图。',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@playwright/mcp@latest'],
      badge: 'npx'
    },
    {
      key: 'fetch',
      name: 'Fetch 网页抓取',
      description: '抓取网页并转换为 Markdown，需要本机已安装 uv（uvx 命令）。',
      transport: 'stdio',
      command: 'uvx',
      args: ['mcp-server-fetch'],
      badge: 'uvx'
    },
    {
      key: 'github',
      name: 'GitHub',
      description: '操作仓库、Issue 与 Pull Request。请填写 GITHUB_PERSONAL_ACCESS_TOKEN。',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: '' },
      badge: 'npx'
    },
    {
      key: 'deepwiki',
      name: 'DeepWiki（远程 HTTP）',
      description: '查询公开 GitHub 仓库的文档与代码问答，无需 API 密钥。',
      transport: 'http',
      url: 'https://mcp.deepwiki.com/mcp',
      badge: '远程'
    }
  ]
}

/** Best-effort connect every enabled MCP server (used at startup and by the aggregated gateway). */
export async function autoConnectEnabledMcpServers(): Promise<void> {
  const servers = getState().mcpServers.filter((server) => server.enabled)
  if (servers.length === 0) return
  await Promise.allSettled(servers.map((server) => connectMcpServer(server.id)))
}

/** Close every live MCP connection (used on process shutdown). */
export async function shutdownMcp(): Promise<void> {
  const ids = [...connections.keys()]
  for (const id of ids) {
    const conn = connections.get(id)
    if (conn) await closeConnection(conn)
    connections.delete(id)
  }
}
