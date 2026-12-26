import { useEffect, useState } from 'react'
import {
  ArrowLeft,
  Check,
  FileJson,
  Globe,
  Pencil,
  Plus,
  ShieldCheck,
  Sparkles,
  Terminal,
  Upload
} from 'lucide-react'
import type { McpServerInput, McpServerView, McpTemplate, McpTransport } from '../../../shared/types'
import { api, errorMessage } from '../../api'
import { cn, transportLabel } from '../../utils'
import { KeyValueEditor, entriesToRecord, recordToEntries, type KvEntry } from '../../components/KeyValueEditor'
import { Badge, Button, Field, Input, Modal, Notice, Segmented, Textarea } from '../../components/ui'

type Mode = 'templates' | 'form' | 'import'

const IMPORT_PLACEHOLDER = JSON.stringify(
  {
    mcpServers: {
      'local-files': {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', 'D:\\data']
      },
      'remote-example': {
        type: 'http',
        url: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer your-token' }
      }
    }
  },
  null,
  2
)

export interface McpServerModalProps {
  open: boolean
  templates: McpTemplate[]
  editing: McpServerView | null
  onClose: () => void
  onCreated: (server: McpServerView) => void
  onUpdated: (server: McpServerView) => void
  onImported: (created: McpServerView[], errors: string[]) => void
}

export function McpServerModal({ open, templates, editing, onClose, onCreated, onUpdated, onImported }: McpServerModalProps) {
  const [mode, setMode] = useState<Mode>('templates')
  const [sourceTemplate, setSourceTemplate] = useState<McpTemplate | null>(null)

  const [name, setName] = useState('')
  const [transport, setTransport] = useState<McpTransport>('stdio')
  const [command, setCommand] = useState('')
  const [argsText, setArgsText] = useState('')
  const [cwd, setCwd] = useState('')
  const [envEntries, setEnvEntries] = useState<KvEntry[]>([])
  const [url, setUrl] = useState('')
  const [headerEntries, setHeaderEntries] = useState<KvEntry[]>([])
  const [importText, setImportText] = useState('')

  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)

  const resetBlankForm = () => {
    setName('')
    setTransport('stdio')
    setCommand('')
    setArgsText('')
    setCwd('')
    setEnvEntries([])
    setUrl('')
    setHeaderEntries([])
    setSourceTemplate(null)
  }

  useEffect(() => {
    if (!open) return
    setError('')
    setSubmitting(false)
    setImportText('')
    if (editing) {
      setMode('form')
      setSourceTemplate(null)
      setName(editing.name)
      setTransport(editing.transport)
      setCommand(editing.command || '')
      setArgsText((editing.args || []).join('\n'))
      setCwd(editing.cwd || '')
      setEnvEntries(recordToEntries(editing.env))
      setUrl(editing.url || '')
      setHeaderEntries(recordToEntries(editing.headers))
    } else {
      setMode('templates')
      resetBlankForm()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing])

  const switchMode = (next: Mode) => {
    setError('')
    if (next === 'form' && mode !== 'form') {
      resetBlankForm()
      setMode('form')
    } else {
      setMode(next)
    }
  }

  const applyTemplate = (template: McpTemplate) => {
    setError('')
    setSourceTemplate(template)
    setName(template.name)
    setTransport(template.transport)
    setCommand(template.command || '')
    setArgsText((template.args || []).join('\n'))
    setCwd('')
    setEnvEntries(recordToEntries(template.env))
    setUrl(template.url || '')
    setHeaderEntries(recordToEntries(template.headers))
    setMode('form')
  }

  const handleSubmit = async () => {
    setError('')
    if (mode === 'import') {
      if (!importText.trim()) {
        setError('请粘贴包含 mcpServers 的 JSON 配置')
        return
      }
      setSubmitting(true)
      try {
        const res = await api.importMcpJson(importText)
        if (res.created.length === 0) {
          setError(res.errors.length ? res.errors.join('\n') : '没有导入任何服务器')
          return
        }
        onImported(res.created, res.errors)
      } catch (err) {
        setError(errorMessage(err))
      } finally {
        setSubmitting(false)
      }
      return
    }

    if (!name.trim()) {
      setError('请填写服务器名称')
      return
    }
    if (transport === 'stdio') {
      if (!command.trim()) {
        setError('stdio 类型需要填写启动命令（command）')
        return
      }
    } else {
      if (!url.trim()) {
        setError('远程 MCP 服务器需要填写 URL')
        return
      }
      try {
        const parsed = new URL(url.trim())
        if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('bad protocol')
      } catch {
        setError('URL 格式无效，需以 http:// 或 https:// 开头')
        return
      }
    }

    const env = entriesToRecord(envEntries)
    const headers = entriesToRecord(headerEntries)
    const input: McpServerInput = {
      name: name.trim(),
      transport,
      enabled: editing ? editing.enabled : true,
      ...(transport === 'stdio'
        ? {
            command: command.trim(),
            args: argsText
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean),
            cwd: cwd.trim() || undefined,
            env
          }
        : {
            url: url.trim(),
            headers
          })
    }

    setSubmitting(true)
    try {
      if (editing) {
        const res = await api.updateMcpServer(editing.id, input)
        onUpdated(res.server)
      } else {
        const res = await api.createMcpServer(input)
        onCreated(res.server)
      }
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  const isForm = mode === 'form'
  const title = editing
    ? `编辑「${editing.name}」`
    : mode === 'templates'
      ? '添加 MCP 服务器'
      : mode === 'form'
        ? sourceTemplate
          ? `配置模板：${sourceTemplate.name}`
          : '手动配置 MCP 服务器'
        : '导入 MCP 配置'

  const description = editing
    ? '修改配置会断开当前连接，保存后可在卡片上重新连接。'
    : mode === 'templates'
      ? '从内置模板快速开始，支持 stdio 本地进程、SSE 与 Streamable HTTP 远程服务器，也可以导入 mcpServers JSON。'
      : mode === 'form'
        ? '配置服务器启动命令或远程地址。环境变量与请求头会加密保存在本机。'
        : '兼容 Cherry Studio、Claude Desktop 等客户端使用的 mcpServers JSON 格式，可一次导入多个服务器。'

  const modalSize = !editing && mode === 'templates' ? 'xl' : 'lg'

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!submitting) onClose()
      }}
      size={modalSize}
      title={title}
      description={description}
      icon={
        editing ? (
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
            <Pencil className="h-4.5 w-4.5" />
          </span>
        ) : mode === 'import' ? (
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-info-soft text-info">
            <FileJson className="h-4.5 w-4.5" />
          </span>
        ) : (
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
            <Plus className="h-4.5 w-4.5" />
          </span>
        )
      }
      footer={
        !isForm && mode !== 'import' ? (
          <>
            <span className="mr-auto hidden items-center gap-1.5 text-xs text-ink-3 sm:flex">
              <Sparkles className="h-3.5 w-3.5 text-brand" />
              推荐先试用「内置演示服务器」，无需联网与额外安装。
            </span>
            <Button variant="secondary" size="sm" onClick={onClose}>
              取消
            </Button>
          </>
        ) : (
          <>
            {isForm && !editing && (
              <Button
                variant="ghost"
                size="sm"
                icon={<ArrowLeft className="h-4 w-4" />}
                onClick={() => {
                  setError('')
                  if (sourceTemplate) {
                    setSourceTemplate(null)
                    setMode('templates')
                  } else {
                    setMode('templates')
                  }
                }}
                disabled={submitting}
                className="mr-auto"
              >
                返回模板
              </Button>
            )}
            <Button variant="secondary" size="sm" onClick={onClose} disabled={submitting}>
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={handleSubmit}
              loading={submitting}
              icon={mode === 'import' ? <Upload className="h-4 w-4" /> : editing ? <Check className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
            >
              {mode === 'import' ? '导入服务器' : editing ? '保存修改' : '添加并连接'}
            </Button>
          </>
        )
      }
    >
      <div className="space-y-4">
        {!editing && (
          <Segmented<Mode>
            fullWidth
            value={mode}
            onChange={switchMode}
            options={[
              { value: 'templates', label: '从模板添加', icon: <Sparkles className="h-3.5 w-3.5" /> },
              { value: 'form', label: '手动配置', icon: <Terminal className="h-3.5 w-3.5" /> },
              { value: 'import', label: '导入 JSON', icon: <FileJson className="h-3.5 w-3.5" /> }
            ]}
          />
        )}

        {mode === 'templates' && !editing && (
          <div className="scroll-area -mr-1 grid max-h-[min(54vh,500px)] grid-cols-1 gap-2.5 overflow-y-auto pr-1 sm:grid-cols-2">
            {templates.map((template) => {
              const featured = template.key === 'demo'
              return (
                <div
                  key={template.key}
                  className={cn(
                    'flex flex-col rounded-xl border p-3.5 transition-all',
                    featured
                      ? 'border-brand/35 bg-brand-soft/40 shadow-xs'
                      : 'border-line bg-surface hover:border-brand/30 hover:bg-surface-2/70'
                  )}
                >
                  <div className="flex items-start gap-2.5">
                    <span
                      className={cn(
                        'flex h-9 w-9 shrink-0 items-center justify-center rounded-xl',
                        featured ? 'bg-brand text-white dark:text-[#22090d]' : 'bg-surface-3 text-ink-2'
                      )}
                    >
                      {template.transport === 'stdio' ? <Terminal className="h-4 w-4" /> : <Globe className="h-4 w-4" />}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[13.5px] font-semibold leading-5 text-ink">{template.name}</span>
                        {template.badge && <Badge tone={featured ? 'brand' : 'neutral'}>{template.badge}</Badge>}
                      </div>
                      <div className="mt-0.5 text-[11px] text-ink-3">{transportLabel(template.transport)}</div>
                    </div>
                  </div>
                  <p className="mt-2.5 line-clamp-2 flex-1 text-xs leading-relaxed text-ink-2">{template.description}</p>
                  <code
                    className="mt-2.5 truncate rounded-lg bg-surface-3/80 px-2 py-1.5 font-mono text-[11px] text-ink-2"
                    title={template.transport === 'stdio' ? [template.command, ...(template.args || [])].join(' ') : template.url}
                  >
                    {template.transport === 'stdio' ? [template.command, ...(template.args || [])].join(' ') : template.url}
                  </code>
                  <div className="mt-3">
                    <Button
                      variant={featured ? 'primary' : 'secondary'}
                      size="sm"
                      onClick={() => applyTemplate(template)}
                      icon={<Plus className="h-3.5 w-3.5" />}
                      className="w-full"
                    >
                      使用此模板
                    </Button>
                  </div>
                </div>
              )
            })}
            {templates.length === 0 && (
              <div className="col-span-full rounded-xl border border-dashed border-line-strong px-4 py-10 text-center text-sm text-ink-2">
                模板加载中或暂不可用，可以切换到「手动配置」。
              </div>
            )}
          </div>
        )}

        {mode === 'form' && (
          <div className="space-y-4">
            {!editing && sourceTemplate && (
              <div className="flex items-center gap-2 rounded-xl border border-brand/20 bg-brand-soft/50 px-3 py-2.5 text-xs text-ink-2">
                <Sparkles className="h-3.5 w-3.5 shrink-0 text-brand" />
                <span className="min-w-0 flex-1">
                  已填入模板「<span className="font-semibold text-ink">{sourceTemplate.name}</span>」的默认配置，请确认名称与参数后添加。
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setError('')
                    setSourceTemplate(null)
                    setMode('templates')
                  }}
                  className="shrink-0 font-medium text-brand hover:underline"
                >
                  更换模板
                </button>
              </div>
            )}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="服务器名称" required htmlFor="mcp-name">
                <Input
                  id="mcp-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="例如：文件系统、GitHub"
                  maxLength={80}
                  autoFocus={!editing && !sourceTemplate}
                />
              </Field>
              <Field
                label="连接方式"
                hint={
                  transport === 'stdio'
                    ? '在本机以子进程启动服务器，通过标准输入输出通信。'
                    : transport === 'sse'
                      ? '通过 Server-Sent Events 连接远程服务器。'
                      : '优先 Streamable HTTP；若失败会自动回退尝试 SSE。'
                }
              >
                <Segmented<McpTransport>
                  fullWidth
                  value={transport}
                  onChange={(value) => {
                    setTransport(value)
                    setError('')
                  }}
                  options={[
                    { value: 'stdio', label: 'stdio', icon: <Terminal className="h-3.5 w-3.5" /> },
                    { value: 'sse', label: 'SSE', icon: <Globe className="h-3.5 w-3.5" /> },
                    { value: 'http', label: 'HTTP', icon: <Globe className="h-3.5 w-3.5" /> }
                  ]}
                />
              </Field>
            </div>

            {transport === 'stdio' ? (
              <>
                <Field
                  label="启动命令（command）"
                  required
                  htmlFor="mcp-command"
                  hint="可执行文件名或绝对路径，例如 node、npx、uvx。需要能在系统 PATH 中找到，或使用绝对路径。"
                >
                  <Input
                    id="mcp-command"
                    value={command}
                    onChange={(event) => setCommand(event.target.value)}
                    placeholder="例如：npx"
                    spellCheck={false}
                    className="font-mono text-[13px]"
                  />
                </Field>
                <Field
                  label="命令参数（args）"
                  htmlFor="mcp-args"
                  hint="每行作为一个独立参数传递，无需加引号；值中的空格会被保留。"
                >
                  <Textarea
                    id="mcp-args"
                    value={argsText}
                    onChange={(event) => setArgsText(event.target.value)}
                    placeholder={'每行一个参数，例如：\n-y\n@modelcontextprotocol/server-filesystem\nD:\\data'}
                    spellCheck={false}
                    rows={4}
                    className="min-h-[96px] font-mono text-[12.5px]"
                  />
                </Field>
                <Field
                  label="工作目录（可选）"
                  htmlFor="mcp-cwd"
                  hint="留空时默认使用项目根目录。相对路径相对于此目录解析。"
                >
                  <Input
                    id="mcp-cwd"
                    value={cwd}
                    onChange={(event) => setCwd(event.target.value)}
                    placeholder="例如：D:\data\workspace"
                    spellCheck={false}
                    className="font-mono text-[13px]"
                  />
                </Field>
                <div>
                  <div className="mb-1.5 text-[13px] font-medium text-ink">环境变量（可选）</div>
                  <KeyValueEditor
                    entries={envEntries}
                    onChange={setEnvEntries}
                    keyPlaceholder="变量名，如 GITHUB_TOKEN"
                    valuePlaceholder="变量值"
                    addLabel="添加环境变量"
                    emptyHint="如果模板或服务需要 API Token，可在这里以环境变量传入（例如 GITHUB_PERSONAL_ACCESS_TOKEN）。"
                  />
                </div>
              </>
            ) : (
              <>
                <Field
                  label="服务器 URL"
                  required
                  htmlFor="mcp-url"
                  hint={
                    transport === 'sse'
                      ? '填写 SSE 端点地址，例如 https://example.com/sse。'
                      : '填写 Streamable HTTP 端点地址，例如 https://example.com/mcp。'
                  }
                >
                  <Input
                    id="mcp-url"
                    value={url}
                    onChange={(event) => setUrl(event.target.value)}
                    placeholder={transport === 'sse' ? 'https://example.com/sse' : 'https://example.com/mcp'}
                    spellCheck={false}
                    className="font-mono text-[13px]"
                  />
                </Field>
                <div>
                  <div className="mb-1.5 text-[13px] font-medium text-ink">请求头（可选）</div>
                  <KeyValueEditor
                    entries={headerEntries}
                    onChange={setHeaderEntries}
                    keyPlaceholder="Header 名称，如 Authorization"
                    valuePlaceholder="Header 值，如 Bearer token"
                    addLabel="添加请求头"
                    emptyHint="如果远程服务器需要鉴权，可在此添加 Authorization、X-API-Key 等请求头。"
                  />
                </div>
              </>
            )}

            {error && <Notice tone="err">{error}</Notice>}

            <div className="flex items-start gap-2 rounded-xl bg-surface-2 px-3 py-2.5 text-xs leading-relaxed text-ink-3">
              <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ok" />
              <span>
                {transport === 'stdio'
                  ? '启动命令会在本机以子进程运行，请确认来源可信。环境变量会加密保存。'
                  : '请求头会加密保存，仅在与该 MCP 服务器通信时使用。'}
                {editing ? ' 保存修改会自动断开旧连接。' : ' 添加后将自动尝试连接。'}
              </span>
            </div>
          </div>
        )}

        {mode === 'import' && !editing && (
          <div className="space-y-3">
            <Field
              label="mcpServers JSON 配置"
              hint="支持 command/args/env（stdio）与 url/headers/type（SSE 或 HTTP）。同名服务器不会覆盖，会作为新服务器导入。"
            >
              <Textarea
                value={importText}
                onChange={(event) => setImportText(event.target.value)}
                placeholder={IMPORT_PLACEHOLDER}
                spellCheck={false}
                rows={12}
                className="min-h-[260px] font-mono text-[12px] leading-relaxed"
              />
            </Field>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="ghost" size="xs" onClick={() => setImportText(IMPORT_PLACEHOLDER)}>
                填入示例
              </Button>
              <span className="text-[11px] text-ink-3">也可以直接粘贴 Cherry Studio 导出的 mcpServers 配置。</span>
            </div>
            {error && <Notice tone="err">{error}</Notice>}
          </div>
        )}
      </div>
    </Modal>
  )
}
