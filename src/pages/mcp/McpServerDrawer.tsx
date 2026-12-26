import { useMemo, useState } from 'react'
import {
  ChevronDown,
  CircleAlert,
  CircleCheck,
  CircleX,
  Database,
  Info,
  MessageSquare,
  Play,
  RotateCcw,
  Terminal,
  Globe,
  Wrench
} from 'lucide-react'
import type {
  McpPromptInfo,
  McpResourceInfo,
  McpServerView,
  McpToolCallResult,
  McpToolInfo
} from '../../../shared/types'
import { api, errorMessage } from '../../api'
import { cn, formatTime, prettyJson, transportLabel } from '../../utils'
import {
  Badge,
  Button,
  Dot,
  Drawer,
  EmptyState,
  Field,
  Input,
  Notice,
  Segmented,
  Select,
  Spinner,
  Switch,
  Textarea
} from '../../components/ui'

export type McpDrawerTab = 'tools' | 'resources' | 'prompts' | 'info'

const PRE_CLASS =
  'scroll-area max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line bg-surface-2 p-3 font-mono text-[12px] leading-relaxed text-ink'

function statusMeta(status: McpServerView['status']): { title: string; tone: 'ok' | 'err' | 'warn' | 'neutral' | 'brand' } {
  if (status === 'connected') return { title: '已连接', tone: 'ok' }
  if (status === 'connecting') return { title: '连接中', tone: 'brand' }
  if (status === 'error') return { title: '连接失败', tone: 'err' }
  return { title: '未连接', tone: 'neutral' }
}

export function McpServerDrawer({
  server,
  initialTab,
  onClose,
  onEdit
}: {
  server: McpServerView
  initialTab?: McpDrawerTab
  onClose: () => void
  onEdit: (server: McpServerView) => void
}) {
  const autoTab: McpDrawerTab =
    server.status === 'connected'
      ? server.tools.length > 0
        ? 'tools'
        : server.resources.length > 0
          ? 'resources'
          : server.prompts.length > 0
            ? 'prompts'
            : 'info'
      : 'info'
  const [tab, setTab] = useState<McpDrawerTab>(initialTab || autoTab)
  const meta = statusMeta(server.status)

  return (
    <Drawer
      open
      onClose={onClose}
      widthClass="max-w-2xl"
      title={
        <span className="flex items-center gap-2">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-surface-3 text-ink-2">
            {server.transport === 'stdio' ? <Terminal className="h-3.5 w-3.5" /> : <Globe className="h-3.5 w-3.5" />}
          </span>
          <span className="truncate">{server.name}</span>
        </span>
      }
      subtitle={
        <span className="flex flex-wrap items-center gap-1.5">
          <Badge tone={meta.tone} icon={<Dot tone={meta.tone} pulse={server.status === 'connecting'} />}>
            {meta.title}
          </Badge>
          <Badge tone="outline">{transportLabel(server.transport)}</Badge>
          {server.serverInfo?.name && (
            <span className="truncate text-[11.5px] text-ink-3">
              {server.serverInfo.title || server.serverInfo.name}
              {server.serverInfo.version ? ` v${server.serverInfo.version}` : ''}
            </span>
          )}
        </span>
      }
    >
      <div className="space-y-4">
        {server.status === 'error' && (
          <Notice tone="err">
            <div className="font-semibold">MCP 服务器连接失败</div>
            <div className="mt-0.5 whitespace-pre-wrap break-words">{server.error || '未知错误'}</div>
            {server.stderrTail && (
              <details className="mt-2">
                <summary className="cursor-pointer select-none text-xs font-medium underline-offset-2 hover:underline">查看子进程错误输出</summary>
                <pre className="scroll-area mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-err/20 bg-surface p-2.5 font-mono text-[11px] leading-relaxed text-ink-2">
                  {server.stderrTail}
                </pre>
              </details>
            )}
          </Notice>
        )}
        {server.status === 'disconnected' && (
          <Notice tone="neutral">
            服务器当前未连接。在列表中点击「连接」后，即可查看并调用它的工具、资源与 Prompt。
            {server.error && <div className="mt-1 break-words text-ink">{server.error}</div>}
          </Notice>
        )}
        {server.status === 'connecting' && (
          <Notice tone="info" icon={<Spinner className="h-4 w-4" />}>
            正在连接 MCP 服务器并读取能力列表，请稍候…
          </Notice>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <Segmented<McpDrawerTab>
            size="sm"
            value={tab}
            onChange={setTab}
            options={[
              { value: 'tools', label: '工具', count: server.tools.length },
              { value: 'resources', label: '资源', count: server.resources.length },
              { value: 'prompts', label: 'Prompt', count: server.prompts.length },
              { value: 'info', label: '连接信息' }
            ]}
          />
          <Button variant="ghost" size="xs" icon={<RotateCcw className="h-3.5 w-3.5" />} onClick={() => onEdit(server)}>
            编辑配置
          </Button>
        </div>

        {tab === 'tools' && (
          <div className="space-y-2.5">
            {server.tools.length === 0 ? (
              <EmptyState
                compact
                icon={<Wrench className="h-5 w-5" />}
                title="暂无可用工具"
                description={
                  server.status === 'connected'
                    ? '该服务器没有向客户端公开任何工具。'
                    : '连接成功后，这里会列出服务器公开的工具，并可以直接填入参数在线调用。'
                }
              />
            ) : (
              <>
                <p className="text-xs leading-relaxed text-ink-3">
                  共 {server.tools.length} 个工具。展开工具填入参数即可调用；如果服务器已断开，调用时会自动尝试重新连接。
                </p>
                {server.tools.map((tool) => (
                  <ToolTester key={tool.name} serverId={server.id} tool={tool} />
                ))}
              </>
            )}
          </div>
        )}

        {tab === 'resources' && (
          <div className="space-y-2.5">
            {server.resources.length === 0 ? (
              <EmptyState
                compact
                icon={<Database className="h-5 w-5" />}
                title="暂无可用资源"
                description={
                  server.status === 'connected'
                    ? '该服务器没有公开可读取的资源。'
                    : '连接成功后，这里会列出服务器公开的资源 URI，可直接读取文本或二进制内容。'
                }
              />
            ) : (
              <>
                <p className="text-xs leading-relaxed text-ink-3">共 {server.resources.length} 个资源，点击「读取」获取内容。</p>
                {server.resources.map((resource) => (
                  <ResourceReader key={resource.uri} serverId={server.id} resource={resource} />
                ))}
              </>
            )}
          </div>
        )}

        {tab === 'prompts' && (
          <div className="space-y-2.5">
            {server.prompts.length === 0 ? (
              <EmptyState
                compact
                icon={<MessageSquare className="h-5 w-5" />}
                title="暂无可用 Prompt"
                description={
                  server.status === 'connected'
                    ? '该服务器没有公开任何 Prompt 模板。'
                    : '连接成功后，这里会列出服务器公开的 Prompt 模板，可填写参数并获取渲染后的消息。'
                }
              />
            ) : (
              <>
                <p className="text-xs leading-relaxed text-ink-3">共 {server.prompts.length} 个 Prompt 模板，填写参数后可获取渲染结果。</p>
                {server.prompts.map((prompt) => (
                  <PromptRunner key={prompt.name} serverId={server.id} prompt={prompt} />
                ))}
              </>
            )}
          </div>
        )}

        {tab === 'info' && <ServerInfoPanel server={server} />}
      </div>
    </Drawer>
  )
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

interface JsonSchemaProperty {
  type?: string | string[]
  title?: string
  description?: string
  enum?: unknown[]
  default?: unknown
  items?: unknown
  properties?: unknown
  anyOf?: unknown[]
  oneOf?: unknown[]
  [key: string]: unknown
}

type FieldKind = 'string' | 'number' | 'integer' | 'boolean' | 'enum' | 'json'

function fieldKind(prop: JsonSchemaProperty): FieldKind {
  if (Array.isArray(prop.enum) && prop.enum.length > 0) return 'enum'
  const rawType = Array.isArray(prop.type) ? prop.type.find((item) => item !== 'null') : prop.type
  if (rawType === 'boolean') return 'boolean'
  if (rawType === 'integer') return 'integer'
  if (rawType === 'number') return 'number'
  if (rawType === 'string') return 'string'
  if (rawType === 'object' || rawType === 'array' || prop.properties || prop.items || prop.anyOf || prop.oneOf) return 'json'
  return 'string'
}

function initialFieldValue(prop: JsonSchemaProperty, kind: FieldKind): string | boolean {
  if (kind === 'boolean') return prop.default === true
  if (prop.default !== undefined) {
    if (kind === 'json') {
      try {
        return JSON.stringify(prop.default, null, 2)
      } catch {
        return ''
      }
    }
    return typeof prop.default === 'object' ? JSON.stringify(prop.default) : String(prop.default)
  }
  return ''
}

function ToolTester({ serverId, tool }: { serverId: string; tool: McpToolInfo }) {
  const schema = tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : {}
  const properties = (schema.properties && typeof schema.properties === 'object' ? schema.properties : {}) as Record<string, JsonSchemaProperty>
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : []
  const entries = useMemo(() => Object.entries(properties), [properties])

  const [expanded, setExpanded] = useState(false)
  const [values, setValues] = useState<Record<string, string | boolean>>(() => {
    const initial: Record<string, string | boolean> = {}
    for (const [key, prop] of entries) initial[key] = initialFieldValue(prop, fieldKind(prop))
    return initial
  })
  const [rawJson, setRawJson] = useState(() => {
    try {
      return JSON.stringify(schema.default ?? {}, null, 2)
    } catch {
      return '{}'
    }
  })
  const [calling, setCalling] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<McpToolCallResult | null>(null)

  const buildArgs = (): Record<string, unknown> => {
    if (entries.length === 0) {
      let parsed: unknown
      try {
        parsed = JSON.parse(rawJson.trim() || '{}')
      } catch {
        throw new Error('参数不是有效的 JSON')
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('参数必须是 JSON 对象，例如 {"key": "value"}')
      return parsed as Record<string, unknown>
    }
    const args: Record<string, unknown> = {}
    for (const [key, prop] of entries) {
      const kind = fieldKind(prop)
      const label = prop.title || key
      const isRequired = required.includes(key)
      const value = values[key]
      if (kind === 'boolean') {
        const boolValue = Boolean(value)
        if (isRequired || prop.default !== undefined || boolValue) args[key] = boolValue
        continue
      }
      const text = String(value ?? '')
      if (!text.trim()) {
        if (isRequired) throw new Error(`请填写必填参数「${label}」`)
        continue
      }
      if (kind === 'string') {
        args[key] = text
      } else if (kind === 'number' || kind === 'integer') {
        const numeric = Number(text)
        if (!Number.isFinite(numeric)) throw new Error(`参数「${label}」必须是数字`)
        if (kind === 'integer' && !Number.isInteger(numeric)) throw new Error(`参数「${label}」必须是整数`)
        args[key] = numeric
      } else if (kind === 'enum') {
        const options = prop.enum || []
        const matched = options.find((option) => String(option) === text)
        args[key] = matched !== undefined ? matched : text
      } else {
        try {
          args[key] = JSON.parse(text)
        } catch {
          throw new Error(`参数「${label}」必须是有效的 JSON（对象、数组或字面量）`)
        }
      }
    }
    return args
  }

  const call = async () => {
    setError('')
    let args: Record<string, unknown>
    try {
      args = buildArgs()
    } catch (err) {
      setError(errorMessage(err))
      return
    }
    setCalling(true)
    setResult(null)
    try {
      const res = await api.callMcpTool(serverId, tool.name, args)
      setResult(res.result)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setCalling(false)
    }
  }

  const hasParams = entries.length > 0
  const requiredHint = required.length > 0 ? `必填：${required.join('、')}` : '无必填参数'

  return (
    <div className="overflow-hidden rounded-xl border border-line bg-surface">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        className="flex w-full items-start gap-2.5 px-3.5 py-3 text-left transition-colors hover:bg-surface-2/70"
      >
        <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand">
          <Wrench className="h-3.5 w-3.5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="break-all font-mono text-[13px] font-semibold text-ink">{tool.name}</span>
            {result && (
              <Badge tone={result.isError ? 'err' : 'ok'}>{result.isError ? '调用返回错误' : '已调用'}</Badge>
            )}
          </span>
          {tool.description && <span className="mt-0.5 line-clamp-2 block text-xs leading-relaxed text-ink-2">{tool.description}</span>}
        </span>
        <ChevronDown className={cn('mt-1 h-4 w-4 shrink-0 text-ink-3 transition-transform', expanded && 'rotate-180')} />
      </button>

      {expanded && (
        <div className="space-y-3.5 border-t border-line bg-surface-2/35 px-3.5 py-3.5">
          {hasParams ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-ink-3">
                <span>参数（{entries.length}）</span>
                <span>{requiredHint}</span>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {entries.map(([key, prop]) => {
                  const kind = fieldKind(prop)
                  const label = prop.title || key
                  const isRequired = required.includes(key)
                  const description = prop.description
                  const controlClass = kind === 'json' ? 'sm:col-span-2' : ''
                  const setValue = (next: string | boolean) => setValues((prev) => ({ ...prev, [key]: next }))
                  return (
                    <div key={key} className={controlClass}>
                      <Field
                        label={
                          prop.title && prop.title !== key ? (
                            <span className="inline-flex flex-wrap items-center gap-1.5">
                              <span>{prop.title}</span>
                              <code className="rounded bg-surface-3 px-1 font-mono text-[10.5px] font-normal text-ink-3">{key}</code>
                            </span>
                          ) : (
                            key
                          )
                        }
                        required={isRequired}
                        hint={description}
                        htmlFor={`tool-${tool.name}-${key}`}
                      >
                        {kind === 'boolean' ? (
                          <div className="flex h-9 items-center gap-2.5">
                            <Switch checked={Boolean(values[key])} onChange={setValue} label={label} />
                            <span className="font-mono text-xs text-ink-2">{values[key] ? 'true' : 'false'}</span>
                          </div>
                        ) : kind === 'enum' ? (
                          <Select
                            id={`tool-${tool.name}-${key}`}
                            selectSize="sm"
                            value={String(values[key] ?? '')}
                            onChange={(event) => setValue(event.target.value)}
                          >
                            <option value="">{isRequired ? '请选择…' : '（不传）'}</option>
                            {(prop.enum || []).map((option) => (
                              <option key={String(option)} value={String(option)}>
                                {String(option)}
                              </option>
                            ))}
                          </Select>
                        ) : kind === 'json' ? (
                          <Textarea
                            id={`tool-${tool.name}-${key}`}
                            value={String(values[key] ?? '')}
                            onChange={(event) => setValue(event.target.value)}
                            placeholder='JSON 值，例如 {"a": 1} 或 [1, 2]'
                            spellCheck={false}
                            rows={2}
                            className="min-h-[60px] font-mono text-xs"
                          />
                        ) : (
                          <Input
                            id={`tool-${tool.name}-${key}`}
                            inputSize="sm"
                            type={kind === 'number' || kind === 'integer' ? 'number' : 'text'}
                            step={kind === 'integer' ? 1 : kind === 'number' ? 'any' : undefined}
                            value={String(values[key] ?? '')}
                            onChange={(event) => setValue(event.target.value)}
                            placeholder={isRequired ? '必填' : '可选'}
                            spellCheck={false}
                            className={kind === 'number' || kind === 'integer' ? 'font-mono text-xs' : undefined}
                          />
                        )}
                      </Field>
                    </div>
                  )
                })}
              </div>
            </>
          ) : (
            <Field label="参数（JSON）" hint="该工具没有声明参数结构，可直接传入任意 JSON 对象。">
              <Textarea
                value={rawJson}
                onChange={(event) => setRawJson(event.target.value)}
                spellCheck={false}
                rows={3}
                className="min-h-[76px] font-mono text-xs"
              />
            </Field>
          )}

          {error && <Notice tone="err">{error}</Notice>}

          <div className="flex items-center gap-2">
            <Button variant="primary" size="sm" loading={calling} icon={<Play className="h-3.5 w-3.5" />} onClick={call}>
              调用工具
            </Button>
            {!calling && (
              <span className="text-[11px] text-ink-3">将向服务器发送 tools/call 请求</span>
            )}
          </div>

          {result && <ToolResultView result={result} />}
        </div>
      )}
    </div>
  )
}

function ToolResultView({ result }: { result: McpToolCallResult }) {
  const isError = Boolean(result.isError)
  const content = Array.isArray(result.content) ? result.content : []
  return (
    <div
      className={cn(
        'space-y-2.5 rounded-xl border p-3',
        isError ? 'border-err/30 bg-err-soft/50' : 'border-ok/25 bg-ok-soft/30'
      )}
    >
      <div className="flex items-center gap-2">
        {isError ? <CircleX className="h-4 w-4 text-err" /> : <CircleCheck className="h-4 w-4 text-ok" />}
        <span className={cn('text-xs font-semibold', isError ? 'text-err' : 'text-ok')}>
          {isError ? '工具返回错误' : '调用成功'}
        </span>
        <span className="text-[11px] text-ink-3">返回内容</span>
      </div>

      {content.length === 0 && result.structuredContent === undefined && (
        <div className="text-xs text-ink-2">（工具没有返回任何内容）</div>
      )}

      {content.map((item, index) => {
        if (item.type === 'text') {
          return (
            <pre key={index} className={cn(PRE_CLASS, 'border-line bg-surface text-ink')}>
              {item.text ?? ''}
            </pre>
          )
        }
        if (item.type === 'image' && item.data) {
          return (
            <div key={index} className="overflow-hidden rounded-lg border border-line bg-surface p-2">
              <img
                src={`data:${item.mimeType || 'image/png'};base64,${item.data}`}
                alt={item.mimeType ? `工具返回的图片（${item.mimeType}）` : '工具返回的图片'}
                className="mx-auto max-h-64 rounded object-contain"
              />
            </div>
          )
        }
        if (item.type === 'audio' && item.data) {
          return (
            <audio key={index} controls src={`data:${item.mimeType || 'audio/mpeg'};base64,${item.data}`} className="w-full" />
          )
        }
        return (
          <pre key={index} className={cn(PRE_CLASS, 'border-line bg-surface text-ink')}>
            {prettyJson(item)}
          </pre>
        )
      })}

      {result.structuredContent !== undefined && (
        <div>
          <div className="mb-1 text-[11px] font-medium text-ink-3">结构化内容</div>
          <pre className={cn(PRE_CLASS, 'border-line bg-surface text-ink')}>{prettyJson(result.structuredContent)}</pre>
        </div>
      )}

      {result.raw !== undefined && (
        <details>
          <summary className="cursor-pointer select-none text-[11px] font-medium text-ink-3 hover:text-ink">原始响应 JSON</summary>
          <pre className={cn(PRE_CLASS, 'mt-1.5 border-line bg-surface text-ink-2')}>{prettyJson(result.raw)}</pre>
        </details>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Resources
// ---------------------------------------------------------------------------

function ResourceReader({ serverId, resource }: { serverId: string; resource: McpResourceInfo }) {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<any>(null)

  const read = async () => {
    setLoading(true)
    setError('')
    try {
      const res = await api.readMcpResource(serverId, resource.uri)
      setResult(res.result)
    } catch (err) {
      setError(errorMessage(err))
      setResult(null)
    } finally {
      setLoading(false)
    }
  }

  const contents: any[] = Array.isArray(result?.contents) ? result.contents : []

  return (
    <div className="overflow-hidden rounded-xl border border-line bg-surface">
      <div className="flex flex-col gap-2.5 px-3.5 py-3 sm:flex-row sm:items-start">
        <span className="mt-0.5 hidden h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-info-soft text-info sm:flex">
          <Database className="h-3.5 w-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="break-all text-[13px] font-semibold text-ink">{resource.name || resource.uri}</span>
            {resource.mimeType && <Badge tone="neutral">{resource.mimeType}</Badge>}
          </div>
          <code className="mt-1 block break-all font-mono text-[11px] text-brand">{resource.uri}</code>
          {resource.description && <p className="mt-1 text-xs leading-relaxed text-ink-2">{resource.description}</p>}
        </div>
        <Button
          variant="secondary"
          size="sm"
          loading={loading}
          icon={result ? <RotateCcw className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
          onClick={read}
          className="shrink-0 self-start"
        >
          {result ? '重新读取' : '读取'}
        </Button>
      </div>

      {error && (
        <div className="border-t border-line px-3.5 py-3">
          <Notice tone="err">{error}</Notice>
        </div>
      )}

      {result && !error && (
        <div className="space-y-2 border-t border-line bg-surface-2/40 px-3.5 py-3">
          {contents.length === 0 && <pre className={PRE_CLASS}>{prettyJson(result)}</pre>}
          {contents.map((item: any, index: number) => {
            if (typeof item?.text === 'string') {
              return (
                <div key={index}>
                  {item.uri && <code className="mb-1 block break-all font-mono text-[11px] text-brand">{item.uri}</code>}
                  <pre className={cn(PRE_CLASS, 'bg-surface')}>{item.text}</pre>
                </div>
              )
            }
            if (typeof item?.blob === 'string') {
              if (item.mimeType?.startsWith('image/')) {
                return (
                  <div key={index} className="overflow-hidden rounded-lg border border-line bg-surface p-2">
                    <img
                      src={`data:${item.mimeType};base64,${item.blob}`}
                      alt={item.uri || '资源图片'}
                      className="mx-auto max-h-64 rounded object-contain"
                    />
                  </div>
                )
              }
              return (
                <div key={index} className="rounded-lg border border-line bg-surface px-3 py-2.5 text-xs text-ink-2">
                  <span className="font-medium text-ink">二进制资源</span> · {item.mimeType || '未知类型'} · {item.blob.length} 字符（Base64）
                </div>
              )
            }
            return (
              <pre key={index} className={cn(PRE_CLASS, 'bg-surface')}>
                {prettyJson(item)}
              </pre>
            )
          })}
          <details>
            <summary className="cursor-pointer select-none text-[11px] font-medium text-ink-3 hover:text-ink">原始响应 JSON</summary>
            <pre className={cn(PRE_CLASS, 'mt-1.5 bg-surface text-ink-2')}>{prettyJson(result)}</pre>
          </details>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

function promptMessageText(content: any): string {
  if (typeof content === 'string') return content
  if (!content || typeof content !== 'object') return String(content ?? '')
  if (content.type === 'text') return String(content.text ?? '')
  if (content.type === 'resource' && content.resource) {
    return typeof content.resource.text === 'string' ? content.resource.text : prettyJson(content.resource)
  }
  return prettyJson(content)
}

function PromptRunner({ serverId, prompt }: { serverId: string; prompt: McpPromptInfo }) {
  const argsMeta = prompt.arguments || []
  const [values, setValues] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {}
    for (const arg of argsMeta) initial[arg.name] = ''
    return initial
  })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<any>(null)

  const run = async () => {
    setError('')
    for (const arg of argsMeta) {
      if (arg.required && !(values[arg.name] || '').trim()) {
        setError(`请填写必填参数「${arg.name}」`)
        return
      }
    }
    const args: Record<string, string> = {}
    for (const arg of argsMeta) {
      const value = values[arg.name] ?? ''
      if (value !== '') args[arg.name] = value
    }
    setLoading(true)
    try {
      const res = await api.getMcpPrompt(serverId, prompt.name, args)
      setResult(res.result)
    } catch (err) {
      setError(errorMessage(err))
      setResult(null)
    } finally {
      setLoading(false)
    }
  }

  const messages: any[] = Array.isArray(result?.messages) ? result.messages : []

  return (
    <div className="overflow-hidden rounded-xl border border-line bg-surface">
      <div className="px-3.5 py-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-warn-soft text-warn">
                <MessageSquare className="h-3.5 w-3.5" />
              </span>
              <span className="break-all font-mono text-[13px] font-semibold text-ink">{prompt.name}</span>
            </div>
            {prompt.description && <p className="mt-1.5 text-xs leading-relaxed text-ink-2">{prompt.description}</p>}
          </div>
          {argsMeta.length === 0 && (
            <Badge tone="neutral">无参数</Badge>
          )}
        </div>

        {argsMeta.length > 0 && (
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            {argsMeta.map((arg) => (
              <Field
                key={arg.name}
                label={
                  <span className="inline-flex items-center gap-1.5">
                    <span>{arg.name}</span>
                    {arg.required && <span className="rounded bg-brand-soft px-1 text-[10px] font-medium text-brand">必填</span>}
                  </span>
                }
                hint={arg.description}
                htmlFor={`prompt-${prompt.name}-${arg.name}`}
              >
                <Input
                  id={`prompt-${prompt.name}-${arg.name}`}
                  inputSize="sm"
                  value={values[arg.name] || ''}
                  onChange={(event) => setValues((prev) => ({ ...prev, [arg.name]: event.target.value }))}
                  placeholder={arg.description || `填写 ${arg.name}`}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !loading) void run()
                  }}
                />
              </Field>
            ))}
          </div>
        )}

        {error && <Notice tone="err" className="mt-3">{error}</Notice>}

        <div className="mt-3 flex items-center gap-2">
          <Button variant="primary" size="sm" loading={loading} icon={<Play className="h-3.5 w-3.5" />} onClick={run}>
            {result ? '重新获取 Prompt' : '获取 Prompt'}
          </Button>
          {result && <span className="text-[11px] text-ink-3">返回 {messages.length} 条消息</span>}
        </div>
      </div>

      {result && !error && (
        <div className="space-y-2.5 border-t border-line bg-surface-2/40 px-3.5 py-3">
          {result.description && <p className="text-xs leading-relaxed text-ink-2">{result.description}</p>}
          {messages.length === 0 && <pre className={cn(PRE_CLASS, 'bg-surface')}>{prettyJson(result)}</pre>}
          {messages.map((message: any, index: number) => {
            const role = String(message?.role || 'user')
            const text = promptMessageText(message?.content)
            const isAssistant = role === 'assistant'
            return (
              <div key={index} className="rounded-xl border border-line bg-surface p-3">
                <div className="mb-1.5 flex items-center gap-1.5">
                  <Badge tone={isAssistant ? 'brand' : 'info'}>{role}</Badge>
                  <span className="text-[11px] text-ink-3">消息 {index + 1}</span>
                </div>
                <pre className="whitespace-pre-wrap break-words font-sans text-[13px] leading-relaxed text-ink">{text}</pre>
              </div>
            )
          })}
          <details>
            <summary className="cursor-pointer select-none text-[11px] font-medium text-ink-3 hover:text-ink">原始响应 JSON</summary>
            <pre className={cn(PRE_CLASS, 'mt-1.5 bg-surface text-ink-2')}>{prettyJson(result)}</pre>
          </details>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Connection info
// ---------------------------------------------------------------------------

function InfoRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-1 px-3.5 py-2.5 sm:grid-cols-[120px_minmax(0,1fr)] sm:gap-3">
      <dt className="text-xs font-medium text-ink-3">{label}</dt>
      <dd className="min-w-0 break-words text-[13px] text-ink">{children}</dd>
    </div>
  )
}

function ServerInfoPanel({ server }: { server: McpServerView }) {
  const envEntries = Object.entries(server.env || {})
  const headerEntries = Object.entries(server.headers || {})
  return (
    <div className="space-y-4">
      <div className="overflow-hidden rounded-xl border border-line">
        <dl className="divide-y divide-line bg-surface">
          <InfoRow label="服务器名称">{server.name}</InfoRow>
          <InfoRow label="连接方式">
            <Badge tone="outline">{transportLabel(server.transport)}</Badge>
          </InfoRow>
          {server.serverInfo && (
            <InfoRow label="服务端信息">
              {server.serverInfo.title || server.serverInfo.name || '—'}
              {server.serverInfo.version ? ` · v${server.serverInfo.version}` : ''}
            </InfoRow>
          )}
          {server.transport === 'stdio' ? (
            <>
              <InfoRow label="启动命令">
                <code className="break-all font-mono text-xs">{server.command || '—'}</code>
              </InfoRow>
              <InfoRow label="命令参数">
                {server.args.length === 0 ? (
                  <span className="text-ink-3">无</span>
                ) : (
                  <div className="flex flex-wrap gap-1">
                    {server.args.map((arg, index) => (
                      <code key={index} className="break-all rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-ink-2">
                        {arg}
                      </code>
                    ))}
                  </div>
                )}
              </InfoRow>
              <InfoRow label="工作目录">
                {server.cwd ? <code className="break-all font-mono text-xs">{server.cwd}</code> : <span className="text-ink-3">默认（项目根目录）</span>}
              </InfoRow>
              <InfoRow label="环境变量">
                {envEntries.length === 0 ? (
                  <span className="text-ink-3">未配置</span>
                ) : (
                  <div className="space-y-1">
                    {envEntries.map(([key, value]) => (
                      <div key={key} className="flex flex-wrap items-center gap-1.5">
                        <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-ink-2">{key}</code>
                        <span className="font-mono text-[11px] text-ink-3">••••••••（{String(value).length} 字符）</span>
                      </div>
                    ))}
                  </div>
                )}
              </InfoRow>
            </>
          ) : (
            <>
              <InfoRow label="服务器 URL">
                <code className="break-all font-mono text-xs">{server.url || '—'}</code>
              </InfoRow>
              <InfoRow label="请求头">
                {headerEntries.length === 0 ? (
                  <span className="text-ink-3">未配置</span>
                ) : (
                  <div className="space-y-1">
                    {headerEntries.map(([key, value]) => (
                      <div key={key} className="flex flex-wrap items-center gap-1.5">
                        <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-ink-2">{key}</code>
                        <span className="font-mono text-[11px] text-ink-3">••••••••（{String(value).length} 字符）</span>
                      </div>
                    ))}
                  </div>
                )}
              </InfoRow>
            </>
          )}
          <InfoRow label="创建时间">{formatTime(server.createdAt)}</InfoRow>
          <InfoRow label="更新时间">{formatTime(server.updatedAt)}</InfoRow>
        </dl>
      </div>

      <div className="flex items-start gap-2 rounded-xl bg-surface-2 px-3.5 py-3 text-xs leading-relaxed text-ink-3">
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>出于安全考虑，环境变量与请求头的值在此处隐藏显示。需要查看或修改时，请点击上方的「编辑配置」。</span>
      </div>

      {server.error && (
        <div>
          <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-err">
            <CircleAlert className="h-3.5 w-3.5" />
            最近一次错误
          </div>
          <pre className="scroll-area max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-err/25 bg-err-soft p-3 font-mono text-[12px] leading-relaxed text-err">
            {server.error}
          </pre>
        </div>
      )}

      {server.stderrTail && (
        <div>
          <div className="mb-1.5 text-xs font-semibold text-ink-2">子进程输出（stderr 末尾）</div>
          <pre className="scroll-area max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-line bg-[#17130f] p-3 font-mono text-[11.5px] leading-relaxed text-[#f3ece4] dark:bg-[#0c0a09]">
            {server.stderrTail}
          </pre>
        </div>
      )}
    </div>
  )
}
