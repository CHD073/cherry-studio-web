import { useRefreshOnRouteActive } from '../hooks/useRefreshOnRouteActive'
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { CircleAlert, Layers, Pencil, Plus, RefreshCw, Search, Trash2 } from 'lucide-react'
import type { SkillRecord, SkillsState } from '../../shared/types'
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

/**
 * Skills registry page: reusable SKILL.md-style instruction bundles distributed to local agents
 * through the built-in `skill_list` / `skill_get` MCP tools and `/v1/skills` HTTP endpoints.
 */
export function SkillsPage() {
  const { toast } = useToast()
  const [data, setData] = useState<SkillsState | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [toggling, setToggling] = useState(false)
  const [search, setSearch] = useState('')
  const [modalOpen, setModalOpen] = useState(false)
  const [editing, setEditing] = useState<SkillRecord | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<SkillRecord | null>(null)
  const [deleting, setDeleting] = useState(false)

  const load = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true)
      setLoadError('')
    }
    try {
      setData(await api.getSkills())
    } catch (error) {
      if (!silent) setLoadError(errorMessage(error))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useRefreshOnRouteActive('skills', () => {
    void load(true)
  })

  const filteredSkills = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    const list = data?.skills || []
    if (!keyword) return list
    return list.filter((skill) =>
      [skill.name, skill.slug, skill.description || '', skill.tags.join(' '), skill.content].some((text) =>
        text.toLowerCase().includes(keyword)
      )
    )
  }, [data, search])

  const toggleEnabled = async (next: boolean) => {
    setToggling(true)
    try {
      setData(await api.updateSkills({ enabled: next }))
      toast(next ? 'Skills 仓库已启用' : 'Skills 仓库已停用')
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

  const openEdit = (skill: SkillRecord) => {
    setEditing(skill)
    setModalOpen(true)
  }

  const closeModal = () => {
    setModalOpen(false)
    setEditing(null)
  }

  const handleSaved = (state: SkillsState, message: string) => {
    setData(state)
    closeModal()
    toast(message)
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      setData(await api.deleteSkill(deleteTarget.id))
      toast(`已删除 Skill「${deleteTarget.name}」`)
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
        title="Skills"
        description="管理 SKILL.md 风格的技能包，通过 MCP 的 skill_list / skill_get 与 /v1/skills 分发给 Agent。"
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
              新建 Skill
            </Button>
          </>
        }
      />

      {loading && !data ? (
        <PageState kind="loading" message="正在载入 Skills 仓库…" />
      ) : !data && loadError ? (
        <PageState kind="error" message={loadError} onRetry={() => void load()} />
      ) : data ? (
        <div className="space-y-5">
          {/* Compact service bar */}
          <Card padded={false} className="overflow-hidden">
            <div className="flex flex-col gap-3 px-4 py-3.5 sm:px-5 lg:flex-row lg:items-center">
              <div className="flex items-center gap-2.5">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-info-soft text-info">
                  <Layers className="h-4.5 w-4.5" />
                </span>
                <div className="flex items-center gap-2">
                  <span className="text-[14.5px] font-semibold text-ink">Skills 仓库</span>
                  <Badge tone={data.enabled ? 'ok' : 'neutral'}>{data.enabled ? '已启用' : '已停用'}</Badge>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3 text-xs text-ink-2 tabular-nums lg:ml-auto">
                <span>
                  <strong className="font-semibold text-ink">{formatNumber(data.skills.length)}</strong> / 200 个 Skill
                </span>
                <span className="text-ink-3">·</span>
                <span>{data.enabled ? 'MCP & /v1/skills 分发中' : '未对外分发'}</span>
                <Switch checked={data.enabled} onChange={(next) => void toggleEnabled(next)} disabled={toggling} size="md" label="启用 Skills 仓库" />
              </div>
            </div>

            {!data.enabled && (
              <div className="border-t border-line px-4 py-3 sm:px-5">
                <Notice tone="warn">Skills 仓库已停用，聚合网关不会暴露 skill_list / skill_get，/v1/skills 返回空列表。</Notice>
              </div>
            )}
          </Card>

          {data.skills.length === 0 ? (
            <Card>
              <EmptyState
                className="border-0 bg-transparent py-8"
                icon={<Layers className="h-6 w-6" />}
                title="还没有 Skill"
                description="将代码评审清单、发布检查步骤、写作规范等沉淀为 Skill，供本地 Agent 按需检索执行。"
              >
                <Button variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} onClick={openCreate}>
                  新建 Skill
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
                    placeholder="搜索名称、slug、标签或内容…"
                    className="pl-9"
                    aria-label="搜索 Skill"
                  />
                </div>
                <span className="text-xs text-ink-3 tabular-nums">
                  显示 {filteredSkills.length} / {data.skills.length} 个 Skill
                </span>
              </div>

              {filteredSkills.length === 0 ? (
                <Card>
                  <EmptyState
                    compact
                    className="border-0 bg-transparent py-6"
                    icon={<Search className="h-5 w-5" />}
                    title={`没有匹配「${search}」的 Skill`}
                  >
                    <Button variant="secondary" size="sm" onClick={() => setSearch('')}>
                      清除搜索
                    </Button>
                  </EmptyState>
                </Card>
              ) : (
                <div className="grid grid-cols-1 items-start gap-4 2xl:grid-cols-2">
                  {filteredSkills.map((skill) => (
                    <Card key={skill.id} padded={false} className="flex flex-col overflow-hidden transition-colors hover:border-line-strong">
                      <div className="flex-1 p-4 sm:p-5">
                        <div className="flex items-start gap-3">
                          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-info-soft text-info">
                            <Layers className="h-4.5 w-4.5" />
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <h2 className="break-words text-[15px] font-semibold leading-6 tracking-tight text-ink">{skill.name}</h2>
                              {skill.tags.slice(0, 3).map((tag) => (
                                <Badge key={tag} tone="neutral">
                                  {tag}
                                </Badge>
                              ))}
                              {skill.tags.length > 3 && <Badge tone="neutral">+{skill.tags.length - 3}</Badge>}
                            </div>
                            {skill.description && <p className="mt-1 text-xs leading-relaxed text-ink-2">{skill.description}</p>}
                            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-3">
                              <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-ink-2">/v1/skills/{skill.slug}</code>
                              <span className="opacity-50">·</span>
                              <span className="tabular-nums">更新于 {formatTime(skill.updatedAt)}</span>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              icon={<Pencil className="h-3.5 w-3.5" />}
                              onClick={() => openEdit(skill)}
                              title="编辑 Skill"
                              aria-label={`编辑 Skill ${skill.name}`}
                            />
                            <Button
                              variant="danger-ghost"
                              size="icon-sm"
                              icon={<Trash2 className="h-3.5 w-3.5" />}
                              onClick={() => setDeleteTarget(skill)}
                              title="删除 Skill"
                              aria-label={`删除 Skill ${skill.name}`}
                            />
                          </div>
                        </div>

                        <div className="relative mt-3 rounded-xl bg-surface-2/70 px-3.5 py-3">
                          <div className="absolute right-1.5 top-1.5">
                            <CopyButton text={skill.content} size="icon-sm" variant="ghost" title="复制 Skill 内容" />
                          </div>
                          <pre className="scroll-area max-h-40 overflow-auto whitespace-pre-wrap break-words pr-9 font-sans text-[13px] leading-relaxed text-ink-2">
                            {skill.content}
                          </pre>
                        </div>
                      </div>
                    </Card>
                  ))}
                </div>
              )}
            </>
          )}

          <Disclosure title="Skill 分发接口与权限说明">
            <ul className="list-disc space-y-1.5 pl-4 text-xs">
              <li>
                MCP 工具：<code className="font-mono">skill_list</code>（支持按 tag 过滤）与 <code className="font-mono">skill_get</code>（按 ID / 名称 / slug 拉取正文）。
              </li>
              <li>
                HTTP 接口：<code className="font-mono">GET /v1/skills/:slug</code>（使用网关密钥鉴权）。上限 200 个，单条正文 ≤ 100,000 字符。
              </li>
            </ul>
          </Disclosure>
        </div>
      ) : null}

      <SkillModal open={modalOpen} editing={editing} onClose={closeModal} onSaved={handleSaved} />

      <ConfirmModal
        open={Boolean(deleteTarget)}
        onClose={() => {
          if (!deleting) setDeleteTarget(null)
        }}
        onConfirm={() => void confirmDelete()}
        loading={deleting}
        title={`删除 Skill「${deleteTarget?.name || ''}」？`}
        message="删除后 Agent 将无法再通过 skill_list / skill_get 或 /v1/skills 获取该技能，此操作不可撤销。"
        confirmLabel="删除 Skill"
      />
    </div>
  )
}

function SkillModal({
  open,
  editing,
  onClose,
  onSaved
}: {
  open: boolean
  editing: SkillRecord | null
  onClose: () => void
  onSaved: (state: SkillsState, message: string) => void
}) {
  const { toast } = useToast()
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [tagsInput, setTagsInput] = useState('')
  const [content, setContent] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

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
        .slice(0, 10)
      const payload = { name: name.trim(), description: description.trim(), tags, content: content.trim() }
      const res = editing ? await api.updateSkill(editing.id, payload) : await api.createSkill(payload)
      onSaved(res, editing ? `Skill「${name.trim()}」已更新` : `Skill「${name.trim()}」已创建`)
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
      title={editing ? '编辑 Skill' : '新建 Skill'}
      description="推荐使用 Markdown 编写适用场景、操作步骤与检查清单。"
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-info-soft text-info">
          <Layers className="h-4 w-4" />
        </span>
      }
      footer={
        <>
          <span className="mr-auto text-xs text-ink-3 tabular-nums">{formatNumber(content.length)} / 100,000 字符</span>
          <Button variant="secondary" size="sm" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button type="submit" form="skill-form" variant="primary" size="sm" loading={saving} disabled={!name.trim() || !content.trim()}>
            {editing ? '保存修改' : '创建 Skill'}
          </Button>
        </>
      }
    >
      <form id="skill-form" onSubmit={submit} className="space-y-4">
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
          <Field label="名称" htmlFor="skill-name" required>
            <Input id="skill-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：代码评审指南" maxLength={80} autoFocus />
          </Field>
          <Field label="标签（可选）" htmlFor="skill-tags" hint="逗号分隔，最多 10 个">
            <Input id="skill-tags" value={tagsInput} onChange={(event) => setTagsInput(event.target.value)} placeholder="dev, review" maxLength={200} />
          </Field>
        </div>
        <Field label="描述（可选）" htmlFor="skill-desc">
          <Input id="skill-desc" value={description} onChange={(event) => setDescription(event.target.value)} placeholder="简短说明，帮助 Agent 判断何时取用该 Skill" maxLength={500} />
        </Field>
        <Field label="Skill 内容（Markdown）" htmlFor="skill-content" required>
          <Textarea
            id="skill-content"
            rows={10}
            value={content}
            onChange={(event) => setContent(event.target.value)}
            placeholder={'## 适用场景\n...\n\n## 步骤\n1. ...\n\n## 检查清单\n- [ ] ...'}
            className="font-mono text-[13px]"
          />
        </Field>
        {error && (
          <Notice tone="err" icon={<CircleAlert className="h-4 w-4" />}>
            {error}
          </Notice>
        )}
      </form>
    </Modal>
  )
}