import { useRefreshOnRouteActive } from '../hooks/useRefreshOnRouteActive'
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { CircleAlert, MessageSquareText, Pencil, Plus, RefreshCw, Search, Trash2, Variable } from 'lucide-react'
import type { PromptLibraryState, PromptTemplate } from '../../shared/types'
import { api, errorMessage } from '../api'
import { cn, formatNumber, formatTime } from '../utils'
import {
  Badge,
  Button,
  Card,
  ConfirmModal,
  CopyButton,
  Disclosure,
  EmptyState,
  Field,
  Input,
  Modal,
  Notice,
  PageHeader,
  PageState,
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
  const [search, setSearch] = useState('')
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

  useRefreshOnRouteActive('prompts', () => {
    void load(true)
  })

  const exposed = useMemo(() => exposedPromptNames(data?.prompts || []), [data])
  const withVariables = useMemo(() => (data?.prompts || []).filter((prompt) => prompt.variables.length > 0).length, [data])
  const filteredPrompts = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    const list = data?.prompts || []
    if (!keyword) return list
    return list.filter((prompt) =>
      [prompt.name, prompt.description || '', prompt.content, prompt.tags.join(' '), exposed.get(prompt.id) || ''].some((text) =>
        text.toLowerCase().includes(keyword)
      )
    )
  }, [data, search, exposed])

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
        eyebrow="能力与工具"
        title="提示词库"
        description="沉淀支持 {{变量}} 占位符的常用提示词模板，以原生 MCP Prompt 暴露给本地 Agent。"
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
        <PageState kind="loading" message="正在载入提示词库…" />
      ) : !data && loadError ? (
        <PageState kind="error" message={loadError} onRetry={() => void load()} />
      ) : data ? (
        <div className="space-y-5">
          {/* Compact service bar */}
          <Card padded={false} className="overflow-hidden">
            <div className="flex flex-col gap-3 px-4 py-3.5 sm:px-5 lg:flex-row lg:items-center">
              <div className="flex items-center gap-2.5">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-brand">
                  <MessageSquareText className="h-4.5 w-4.5" />
                </span>
                <div className="flex items-center gap-2">
                  <span className="text-[14.5px] font-semibold text-ink">提示词库服务</span>
                  <Badge tone={data.enabled ? 'ok' : 'neutral'}>{data.enabled ? '已启用' : '已停用'}</Badge>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3 text-xs text-ink-2 tabular-nums lg:ml-auto">
                <span>
                  <strong className="font-semibold text-ink">{formatNumber(data.prompts.length)}</strong> / 200 模板
                </span>
                <span className="text-ink-3">·</span>
                <span>
                  <strong className="font-semibold text-ink">{formatNumber(withVariables)}</strong> 含变量
                </span>
                <span className="text-ink-3">·</span>
                <span>{data.enabled ? `已暴露 ${data.prompts.length} 个 promptlib__` : '未暴露 MCP Prompt'}</span>
                <Switch checked={data.enabled} onChange={(next) => void toggleEnabled(next)} disabled={toggling} size="md" label="启用提示词库" />
              </div>
            </div>

            {!data.enabled && (
              <div className="border-t border-line px-4 py-3 sm:px-5">
                <Notice tone="warn">提示词库已停用，聚合网关不会在 prompts/list 中返回 promptlib__ 模板。</Notice>
              </div>
            )}
          </Card>

          {data.prompts.length === 0 ? (
            <Card>
              <EmptyState
                className="border-0 bg-transparent py-8"
                icon={<MessageSquareText className="h-6 w-6" />}
                title="还没有提示词模板"
                description="创建周报助手、代码审查、需求拆解等模板，Agent 连接 /mcp 后可自动发现并按变量渲染。"
              >
                <Button variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} onClick={openCreate}>
                  新建提示词
                </Button>
              </EmptyState>
            </Card>
          ) : (
            <>
              <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="relative sm:w-80">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-3" />
                  <Input
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder="搜索名称、标签或正文…"
                    className="pl-9"
                    aria-label="搜索提示词模板"
                  />
                </div>
                <span className="text-xs text-ink-3 tabular-nums">
                  显示 {filteredPrompts.length} / {data.prompts.length} 个模板
                </span>
              </div>

              {filteredPrompts.length === 0 ? (
                <Card>
                  <EmptyState
                    compact
                    className="border-0 bg-transparent py-6"
                    icon={<Search className="h-5 w-5" />}
                    title={`没有匹配「${search}」的模板`}
                  >
                    <Button variant="secondary" size="sm" onClick={() => setSearch('')}>
                      清除搜索
                    </Button>
                  </EmptyState>
                </Card>
              ) : (
                <div className="grid grid-cols-1 items-start gap-4 2xl:grid-cols-2">
                  {filteredPrompts.map((prompt) => (
                    <Card key={prompt.id} padded={false} className="flex flex-col overflow-hidden transition-colors hover:border-line-strong">
                      <div className="flex-1 p-4 sm:p-5">
                        <div className="flex items-start gap-3">
                          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-brand">
                            <MessageSquareText className="h-4.5 w-4.5" />
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <h2 className="break-words text-[15px] font-semibold leading-6 tracking-tight text-ink">{prompt.name}</h2>
                              {prompt.tags.slice(0, 3).map((tag) => (
                                <Badge key={tag} tone="neutral">
                                  {tag}
                                </Badge>
                              ))}
                              {prompt.tags.length > 3 && <Badge tone="neutral">+{prompt.tags.length - 3}</Badge>}
                            </div>
                            {prompt.description && <p className="mt-1 text-xs leading-relaxed text-ink-2">{prompt.description}</p>}
                            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-3">
                              <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-ink-2">{exposed.get(prompt.id)}</code>
                              <span className="opacity-50">·</span>
                              <span className="tabular-nums">更新于 {formatTime(prompt.updatedAt)}</span>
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
                            <span className="inline-flex items-center gap-1 text-xs text-ink-3">
                              <Variable className="h-3.5 w-3.5" />
                              变量
                            </span>
                            {prompt.variables.map((variable) => (
                              <code key={variable} className="rounded-md bg-surface-2 px-1.5 py-0.5 font-mono text-xs text-ink-2">{`{{${variable}}}`}</code>
                            ))}
                          </div>
                        )}

                        <div className="relative mt-3 rounded-xl bg-surface-2/70 px-3.5 py-3">
                          <div className="absolute right-1.5 top-1.5">
                            <CopyButton text={prompt.content} size="icon-sm" variant="ghost" title="复制模板正文" />
                          </div>
                          <pre className="scroll-area max-h-32 overflow-auto whitespace-pre-wrap break-words pr-9 font-sans text-[13px] leading-relaxed text-ink-2">
                            {prompt.content}
                          </pre>
                        </div>
                      </div>
                    </Card>
                  ))}
                </div>
              )}
            </>
          )}

          <Disclosure title="MCP Prompt 调用方式与限制">
            <ul className="list-disc space-y-1.5 pl-4 text-xs">
              <li>
                正文中的 <code className="font-mono">{'{{变量}}'}</code> 会自动成为 MCP Prompt 参数，Agent 可通过{' '}
                <code className="font-mono">prompts/get</code> 传入变量渲染。
              </li>
              <li>模板数量上限 200 条，单条正文 ≤ 20,000 字符；内容保存在本机 data/db.json。</li>
            </ul>
          </Disclosure>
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
        message="删除后 Agent 将无法再通过 prompts/list 发现该模板，此操作不可撤销。"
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
      description="支持 {{变量名}} 占位符，启用提示词库后将自动暴露为 MCP Prompt。"
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
          <MessageSquareText className="h-4 w-4" />
        </span>
      }
      footer={
        <>
          <span className="mr-auto text-xs text-ink-3 tabular-nums">{formatNumber(content.length)} / 20,000 字符</span>
          <Button variant="secondary" size="sm" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button type="submit" form="prompt-form" variant="primary" size="sm" loading={saving} disabled={!name.trim() || !content.trim()}>
            {editing ? '保存修改' : '创建提示词'}
          </Button>
        </>
      }
    >
      <form id="prompt-form" onSubmit={submit} className="space-y-4">
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
          <Field label="名称" htmlFor="prompt-name" required>
            <Input id="prompt-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：周报助手" maxLength={80} autoFocus />
          </Field>
          <Field label="标签（可选）" htmlFor="prompt-tags" hint="逗号分隔，最多 8 个">
            <Input id="prompt-tags" value={tagsInput} onChange={(event) => setTagsInput(event.target.value)} placeholder="work, weekly" maxLength={200} />
          </Field>
        </div>
        <Field label="描述（可选）" htmlFor="prompt-desc">
          <Input id="prompt-desc" value={description} onChange={(event) => setDescription(event.target.value)} placeholder="帮助 Agent 判断何时使用该模板" maxLength={500} />
        </Field>
        <Field label="模板正文" htmlFor="prompt-content" required>
          <Textarea
            id="prompt-content"
            rows={9}
            value={content}
            onChange={(event) => setContent(event.target.value)}
            placeholder={'你是一名周报助手。请为 {{audience}} 撰写 {{period}} 周报，重点突出成果、风险与下周计划。'}
            className="font-mono text-[13px]"
          />
        </Field>
        <div className="flex flex-wrap items-center gap-1.5 rounded-xl bg-surface-2/70 px-3.5 py-2.5 text-xs">
          <span className="inline-flex items-center gap-1 text-ink-3">
            <Variable className="h-3.5 w-3.5" />
            识别到的变量：
          </span>
          {variables.length === 0 ? (
            <span className="text-ink-3">无（无参数模板）</span>
          ) : (
            variables.map((variable) => (
              <code key={variable} className="rounded bg-surface px-1.5 py-0.5 font-mono text-xs text-ink-2">{`{{${variable}}}`}</code>
            ))
          )}
        </div>
        {error && (
          <Notice tone="err" icon={<CircleAlert className="h-4 w-4" />}>
            {error}
          </Notice>
        )}
      </form>
    </Modal>
  )
}