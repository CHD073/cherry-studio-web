import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { CircleAlert, Clock, MessageSquareText, Pencil, Plus, RefreshCw, Trash2, Variable } from 'lucide-react'
import type { PromptLibraryState, PromptTemplate } from '../../shared/types'
import { api, errorMessage } from '../api'
import { cn, formatNumber, formatTime } from '../utils'
import {
  Badge,
  Button,
  Card,
  ConfirmModal,
  CopyButton,
  EmptyState,
  Field,
  Input,
  Modal,
  Notice,
  PageHeader,
  SectionTitle,
  Spinner,
  Switch,
  Textarea,
  useToast
} from '../components/ui'

function extractVariables(content: string): string[] {
  const variables: string[] = []
  const pattern = /\{\{\s*([a-zA-Z0-9_\-\u4e00-\u9fff]+)\s*\}\}/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(content)) !== null) {
    if (!variables.includes(match[1])) variables.push(match[1])
    if (variables.length >= 30) break
  }
  return variables
}

/** Mirrors the server's deterministic `promptlib__<slug>` naming so the UI can show MCP Prompt names. */
function exposedPromptNames(prompts: PromptTemplate[]): Map<string, string> {
  const used = new Set<string>()
  const map = new Map<string, string>()
  for (const prompt of prompts) {
    const ascii = prompt.name
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 28)
      .replace(/_+$/g, '')
    const compact = prompt.id.replace(/^prm_/, '').replace(/[^a-z0-9]/gi, '').slice(-4).toLowerCase() || 'p'
    const base = ascii || `p_${compact}`
    let slug = base
    let index = 2
    while (used.has(slug)) {
      slug = `${base.slice(0, 26)}_${index}`
      index += 1
    }
    used.add(slug)
    map.set(prompt.id, `promptlib__${slug}`)
  }
  return map
}

/**
 * Prompt library page: reusable templates with {{variable}} placeholders exposed to agents as
 * native MCP Prompts (`promptlib__<slug>`) through the aggregated gateway.
 */
export function PromptsPage() {
  const { toast } = useToast()
  const [data, setData] = useState<PromptLibraryState | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [toggling, setToggling] = useState(false)
  const [modalOpen, setModalOpen] = useState(false)
  const [editing, setEditing] = useState<PromptTemplate | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<PromptTemplate | null>(null)
  const [deleting, setDeleting] = useState(false)

  const load = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true)
      setLoadError('')
    }
    try {
      setData(await api.getPrompts())
    } catch (error) {
      if (!silent) setLoadError(errorMessage(error))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const exposed = useMemo(() => exposedPromptNames(data?.prompts || []), [data])
  const withVariables = useMemo(() => (data?.prompts || []).filter((prompt) => prompt.variables.length > 0).length, [data])
  const exposedCount = data?.enabled ? data.prompts.length : 0

  const toggleEnabled = async (next: boolean) => {
    setToggling(true)
    try {
      const res = await api.updatePromptLibrary({ enabled: next })
      setData(res)
      toast(next ? '提示词库已启用' : '提示词库已停用')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setToggling(false)
    }
  }

  const openCreate = () => {
    setEditing(null)
    setModalOpen(true)
  }

  const openEdit = (prompt: PromptTemplate) => {
    setEditing(prompt)
    setModalOpen(true)
  }

  const closeModal = () => {
    setModalOpen(false)
    setEditing(null)
  }

  const handleSaved = (state: PromptLibraryState, message: string) => {
    setData(state)
    closeModal()
    toast(message)
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      const res = await api.deletePrompt(deleteTarget.id)
      setData(res)
      toast(`已删除提示词「${deleteTarget.name}」`)
      setDeleteTarget(null)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div>
      <PageHeader
        title="提示词库"
        description="沉淀常用提示词模板（支持 {{变量}} 占位符）；启用后所有模板以原生 MCP Prompt 通过聚合网关暴露给本地 Agent，名称前缀 promptlib__，Agent 可在 prompts/list 发现并按变量渲染取用。"
        actions={
          <>
            <Button
              variant="ghost"
              size="sm"
              icon={<RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />}
              onClick={() => void load()}
              disabled={loading}
            >
              刷新
            </Button>
            <Button variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} onClick={openCreate}>
              新建提示词
            </Button>
          </>
        }
      />

      {loading && !data ? (
        <Card className="flex flex-col items-center justify-center gap-3 py-20">
          <Spinner className="h-6 w-6 text-brand" />
          <div className="text-sm text-ink-2">正在载入提示词库…</div>
        </Card>
      ) : !data && loadError ? (
        <Card className="flex flex-col items-center justify-center gap-3 py-16 text-center">
          <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-err-soft text-err">
            <CircleAlert className="h-6 w-6" />
          </span>
          <div className="text-base font-semibold text-ink">加载失败</div>
          <div className="max-w-md text-[13px] leading-relaxed text-ink-2">{loadError}</div>
          <Button variant="primary" size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => void load()}>
            重试
          </Button>
        </Card>
      ) : data ? (
        <div className="space-y-5">
          <Card>
            <SectionTitle
              icon={<MessageSquareText className="h-4 w-4" />}
              title={
                <span className="inline-flex flex-wrap items-center gap-2">
                  提示词库服务
                  {data.enabled ? <Badge tone="ok">已启用</Badge> : <Badge tone="neutral">已停用</Badge>}
                </span>
              }
              subtitle="模板正文中的 {{变量}} 会自动成为 MCP Prompt 的可选参数（prompts/get 时替换为传入值，未传的变量保留原占位符）；模板数量上限 200 条，单条正文 ≤ 20,000 字符。"
              actions={<Switch checked={data.enabled} onChange={(next) => void toggleEnabled(next)} disabled={toggling} size="md" label="启用提示词库" />}
            />
            {!data.enabled && (
              <Notice tone="warn" className="mt-4">
                提示词库已停用：聚合网关不会在 prompts/list 中返回 promptlib__ 模板，Agent 无法通过 MCP 取用这些提示词。
              </Notice>
            )}
            <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
              <MiniStat icon={<MessageSquareText className="h-3.5 w-3.5" />} label="提示词模板" value={formatNumber(data.prompts.length)} hint="最多 200 条" />
              <MiniStat icon={<Variable className="h-3.5 w-3.5" />} label="含变量模板" value={formatNumber(withVariables)} hint="支持 {{变量}} 渲染" />
              <MiniStat icon={<Clock className="h-3.5 w-3.5" />} label="通过 MCP 暴露" value={formatNumber(exposedCount)} hint={data.enabled ? '名称以 promptlib__ 开头' : '服务已停用'} />
            </div>
          </Card>

          {data.prompts.length === 0 ? (
            <Card padded={false} className="overflow-hidden">
              <div className="grid-dots border-b border-line bg-surface-2/50 px-6 py-10 sm:px-10 sm:py-12">
                <EmptyState
                  className="border-0 bg-transparent py-0"
                  icon={<MessageSquareText className="h-6 w-6" />}
                  title="还没有提示词模板"
                  description="创建可复用的提示词，例如周报助手、代码审查、需求拆解。Agent 连接 /mcp 后可在 prompts/list 中发现它们，并带上变量参数调用 prompts/get。"
                >
                  <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={openCreate}>
                    新建提示词
                  </Button>
                </EmptyState>
              </div>
            </Card>
          ) : (
            <div className="grid items-start gap-4 2xl:grid-cols-2">
              {data.prompts.map((prompt) => (
                <Card key={prompt.id} padded={false} className="flex flex-col overflow-hidden transition-colors hover:border-line-strong">
                  <div className="flex-1 p-4 sm:p-5">
                    <div className="flex items-start gap-3">
                      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-brand">
                        <MessageSquareText className="h-5 w-5" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <h2 className="break-words text-[15px] font-semibold leading-6 tracking-tight text-ink">{prompt.name}</h2>
                          {prompt.tags.map((tag) => (
                            <Badge key={tag} tone="neutral">
                              {tag}
                            </Badge>
                          ))}
                        </div>
                        {prompt.description && <p className="mt-1 text-[12px] leading-relaxed text-ink-2">{prompt.description}</p>}
                        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-ink-3">
                          <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[10.5px] text-ink-2">{exposed.get(prompt.id)}</code>
                          <span className="opacity-50">·</span>
                          <span>更新于 {formatTime(prompt.updatedAt)}</span>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          icon={<Pencil className="h-3.5 w-3.5" />}
                          onClick={() => openEdit(prompt)}
                          title="编辑提示词"
                          aria-label={`编辑提示词 ${prompt.name}`}
                        />
                        <Button
                          variant="danger-ghost"
                          size="icon-sm"
                          icon={<Trash2 className="h-3.5 w-3.5" />}
                          onClick={() => setDeleteTarget(prompt)}
                          title="删除提示词"
                          aria-label={`删除提示词 ${prompt.name}`}
                        />
                      </div>
                    </div>

                    {prompt.variables.length > 0 && (
                      <div className="mt-3 flex flex-wrap items-center gap-1.5">
                        <span className="inline-flex items-center gap-1 text-[11px] text-ink-3">
                          <Variable className="h-3 w-3" />
                          变量
                        </span>
                        {prompt.variables.map((variable) => (
                          <code key={variable} className="rounded-lg border border-line bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-ink-2">{`{{${variable}}}`}</code>
                        ))}
                      </div>
                    )}

                    <div className="relative mt-3 rounded-xl border border-line bg-surface-2/60 px-3.5 py-3">
                      <div className="absolute right-1.5 top-1.5">
                        <CopyButton text={prompt.content} size="icon-sm" variant="ghost" title="复制模板正文" />
                      </div>
                      <pre className="scroll-area max-h-32 overflow-auto whitespace-pre-wrap break-words pr-8 font-sans text-[12.5px] leading-relaxed text-ink-2">{prompt.content}</pre>
                    </div>
                  </div>
                </Card>
              ))}
            </div>
          )}

          <div className="flex items-start gap-2 rounded-xl border border-line bg-surface-2/60 px-3.5 py-3 text-xs leading-relaxed text-ink-3">
            <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              Agent 调用示例：<code className="font-mono">prompts/get {'{ "name": "promptlib__…", "arguments": { "变量名": "值" } }'}</code>；模板调用会写入聚合网关日志（来源「提示词库」）。提示词正文以明文保存在 data/db.json。
            </span>
          </div>
        </div>
      ) : null}

      <PromptModal open={modalOpen} editing={editing} onClose={closeModal} onSaved={handleSaved} />

      <ConfirmModal
        open={Boolean(deleteTarget)}
        onClose={() => {
          if (!deleting) setDeleteTarget(null)
        }}
        onConfirm={() => void confirmDelete()}
        loading={deleting}
        title={`删除提示词「${deleteTarget?.name || ''}」？`}
        message="删除后 Agent 将无法再通过 prompts/list 发现或通过 prompts/get 取用该模板。此操作不可撤销。"
        confirmLabel="删除提示词"
      />
    </div>
  )
}

function PromptModal({
  open,
  editing,
  onClose,
  onSaved
}: {
  open: boolean
  editing: PromptTemplate | null
  onClose: () => void
  onSaved: (state: PromptLibraryState, message: string) => void
}) {
  const { toast } = useToast()
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [tagsInput, setTagsInput] = useState('')
  const [content, setContent] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const variables = useMemo(() => extractVariables(content), [content])

  useEffect(() => {
    if (!open) return
    setName(editing?.name || '')
    setDescription(editing?.description || '')
    setTagsInput((editing?.tags || []).join(', '))
    setContent(editing?.content || '')
    setError('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing])

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (saving) return
    setError('')
    setSaving(true)
    try {
      const tags = tagsInput
        .split(/[,，]/)
        .map((tag) => tag.trim())
        .filter((tag, index, list) => Boolean(tag) && list.indexOf(tag) === index)
        .slice(0, 8)
      const payload = { name: name.trim(), description: description.trim(), content: content.trim(), tags }
      const res = editing ? await api.updatePrompt(editing.id, payload) : await api.createPrompt(payload)
      onSaved(res, editing ? `提示词「${name.trim()}」已更新` : `提示词「${name.trim()}」已创建`)
    } catch (err) {
      const message = errorMessage(err)
      setError(message)
      toast(message, 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!saving) onClose()
      }}
      size="lg"
      title={editing ? '编辑提示词' : '新建提示词'}
      description="模板正文可使用 {{变量名}} 占位符；启用提示词库后，Agent 可通过 MCP prompts/list 发现该模板并在 prompts/get 时传入变量值。"
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
          <MessageSquareText className="h-4 w-4" />
        </span>
      }
    >
      <form onSubmit={submit} className="space-y-3.5">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="名称" htmlFor="prompt-name" required>
            <Input id="prompt-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：周报助手" maxLength={80} />
          </Field>
          <Field label="标签（可选）" htmlFor="prompt-tags" hint="用逗号分隔，最多 8 个">
            <Input id="prompt-tags" value={tagsInput} onChange={(event) => setTagsInput(event.target.value)} placeholder="work, weekly" maxLength={200} />
          </Field>
        </div>
        <Field label="描述（可选）" htmlFor="prompt-desc" hint="展示给 Agent 的提示词说明，帮助它判断何时使用该模板">
          <Input id="prompt-desc" value={description} onChange={(event) => setDescription(event.target.value)} placeholder="例如：按受众与周期生成结构化周报" maxLength={500} />
        </Field>
        <Field
          label="模板正文"
          htmlFor="prompt-content"
          required
          hint={`${formatNumber(content.length)} / 20,000 字符；支持 {{变量名}} 占位符，变量名可含中文、字母、数字、下划线与连字符`}
        >
          <Textarea
            id="prompt-content"
            rows={9}
            value={content}
            onChange={(event) => setContent(event.target.value)}
            placeholder={'例如：\n你是一名周报助手。请为 {{audience}} 撰写 {{period}} 周报，重点突出成果、风险与下周计划，使用中文。'}
            className="font-mono text-[12.5px]"
          />
        </Field>
        <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-line bg-surface-2/50 px-3.5 py-2.5">
          <span className="inline-flex items-center gap-1 text-[11.5px] text-ink-3">
            <Variable className="h-3.5 w-3.5" />
            识别到的变量
          </span>
          {variables.length === 0 ? (
            <span className="text-[11.5px] text-ink-3">（无，将作为无参数模板暴露）</span>
          ) : (
            variables.map((variable) => (
              <code key={variable} className="rounded-lg border border-line bg-surface px-1.5 py-0.5 font-mono text-[11px] text-ink-2">{`{{${variable}}}`}</code>
            ))
          )}
        </div>
        {error && (
          <Notice tone="err" icon={<CircleAlert className="h-4 w-4" />}>
            {error}
          </Notice>
        )}
        <div className="flex items-center justify-end gap-2 pt-1">
          <Button variant="secondary" size="sm" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button type="submit" variant="primary" size="sm" loading={saving} disabled={!name.trim() || !content.trim()}>
            {editing ? '保存修改' : '创建提示词'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

function MiniStat({ icon, label, value, hint }: { icon: React.ReactNode; label: string; value: string; hint: string }) {
  return (
    <div className="rounded-xl border border-line bg-surface-2/50 px-3 py-2.5">
      <div className="flex items-center gap-1.5 text-[11px] font-medium text-ink-3">
        {icon}
        {label}
      </div>
      <div className="mt-1 flex items-baseline gap-1.5">
        <span className="text-lg font-semibold tracking-tight text-ink">{value}</span>
        <span className="truncate text-[11px] text-ink-3">{hint}</span>
      </div>
    </div>
  )
}