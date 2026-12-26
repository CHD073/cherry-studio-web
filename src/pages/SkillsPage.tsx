import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { CircleAlert, Layers, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react'
import type { SkillRecord, SkillsState } from '../../shared/types'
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

/**
 * Skills registry page: reusable SKILL.md-style instruction bundles distributed to local agents
 * through the built-in `skill_list` / `skill_get` MCP tools and the `/v1/skills` HTTP endpoints.
 */
export function SkillsPage() {
  const { toast } = useToast()
  const [data, setData] = useState<SkillsState | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [toggling, setToggling] = useState(false)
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

  const exposed = Boolean(data?.enabled && (data?.skills.length || 0) > 0)

  return (
    <div>
      <PageHeader
        title="Skills"
        description="在线管理 SKILL.md 风格的技能包（说明、步骤、检查清单与模板），启用后由聚合网关内置的 skill_list / skill_get 工具分发给本地 Agent，也可通过 HTTP GET /v1/skills/:slug 按需拉取。"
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
        <Card className="flex flex-col items-center justify-center gap-3 py-20">
          <Spinner className="h-6 w-6 text-brand" />
          <div className="text-sm text-ink-2">正在载入 Skills 仓库…</div>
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
              icon={<Layers className="h-4 w-4" />}
              title={
                <span className="inline-flex flex-wrap items-center gap-2">
                  Skills 仓库
                  {data.enabled ? <Badge tone="ok">已启用</Badge> : <Badge tone="neutral">已停用</Badge>}
                </span>
              }
              subtitle="每个 Skill 由名称、slug、描述、标签与正文组成；slug 取自名称的 ASCII 部分（纯中文名称回退为 s_<ID 后 4 位>）并自动去重。数量上限 200 个，单个正文 ≤ 100,000 字符。"
              actions={<Switch checked={data.enabled} onChange={(next) => void toggleEnabled(next)} disabled={toggling} size="md" label="启用 Skills 仓库" />}
            />
            {!data.enabled && (
              <Notice tone="warn" className="mt-4">
                Skills 仓库已停用：聚合网关不会暴露 skill_list / skill_get，`/v1/skills` 返回空列表。已有 Skill 仍保留在仓库中。
              </Notice>
            )}
            <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
              <MiniStat label="Skill 总数" value={formatNumber(data.skills.length)} hint="最多 200 个" />
              <MiniStat label="通过 MCP 暴露" value={formatNumber(data.enabled ? data.skills.length : 0)} hint="skill_list / skill_get" />
              <MiniStat label="HTTP 分发" value={exposed ? '/v1/skills/:slug' : '未暴露'} hint="网关密钥鉴权" />
            </div>
          </Card>

          {data.skills.length === 0 ? (
            <Card padded={false} className="overflow-hidden">
              <div className="grid-dots border-b border-line bg-surface-2/50 px-6 py-10 sm:px-10 sm:py-12">
                <EmptyState
                  className="border-0 bg-transparent py-0"
                  icon={<Layers className="h-6 w-6" />}
                  title="还没有 Skill"
                  description="把常用的工作流程沉淀成 Skill，例如代码评审清单、发布检查步骤、周报写作规范。Agent 通过 skill_list 发现它，再用 skill_get 取回完整说明照做。"
                >
                  <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={openCreate}>
                    新建 Skill
                  </Button>
                </EmptyState>
              </div>
            </Card>
          ) : (
            <div className="grid items-start gap-4 2xl:grid-cols-2">
              {data.skills.map((skill) => (
                <Card key={skill.id} padded={false} className="flex flex-col overflow-hidden transition-colors hover:border-line-strong">
                  <div className="flex-1 p-4 sm:p-5">
                    <div className="flex items-start gap-3">
                      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-info-soft text-info">
                        <Layers className="h-5 w-5" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <h2 className="break-words text-[15px] font-semibold leading-6 tracking-tight text-ink">{skill.name}</h2>
                          {skill.tags.map((tag) => (
                            <Badge key={tag} tone="neutral">
                              {tag}
                            </Badge>
                          ))}
                        </div>
                        {skill.description && <p className="mt-1 text-[12px] leading-relaxed text-ink-2">{skill.description}</p>}
                        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-ink-3">
                          <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[10.5px] text-ink-2">slug: {skill.slug}</code>
                          <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[10.5px] text-ink-2">GET /v1/skills/{skill.slug}</code>
                          <span>更新于 {formatTime(skill.updatedAt)}</span>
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
                    <div className="relative mt-3 rounded-xl border border-line bg-surface-2/60 px-3.5 py-3">
                      <div className="absolute right-1.5 top-1.5">
                        <CopyButton text={skill.content} size="icon-sm" variant="ghost" title="复制 Skill 内容" />
                      </div>
                      <pre className="scroll-area max-h-44 overflow-auto whitespace-pre-wrap break-words pr-8 font-sans text-[12.5px] leading-relaxed text-ink-2">{skill.content}</pre>
                    </div>
                  </div>
                </Card>
              ))}
            </div>
          )}

          <div className="flex items-start gap-2 rounded-xl border border-line bg-surface-2/60 px-3.5 py-3 text-xs leading-relaxed text-ink-3">
            <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              Agent 使用方式：<code className="font-mono">skill_list {'{}'}</code> 发现技能（可按 tag 过滤），<code className="font-mono">skill_get {'{ "name": "<ID / 名称 / slug>" }'}</code> 取回完整说明；工具调用会写入聚合网关日志（来源「内置 Skills」），并可通过密钥工具白名单或 mcpAccess 限制可见范围。
            </span>
          </div>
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
        message="删除后 Agent 将无法再通过 skill_list / skill_get 或 /v1/skills 获取该技能。此操作不可撤销。"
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
      description="正文建议使用 Markdown 编写（类似 SKILL.md）：说明适用场景、步骤、检查清单与输出要求。修改名称会重新生成 slug（并自动去重）。"
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-info-soft text-info">
          <Layers className="h-4 w-4" />
        </span>
      }
    >
      <form onSubmit={submit} className="space-y-3.5">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="名称" htmlFor="skill-name" required>
            <Input id="skill-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：代码评审指南" maxLength={80} />
          </Field>
          <Field label="标签（可选）" htmlFor="skill-tags" hint="用逗号分隔，最多 10 个">
            <Input id="skill-tags" value={tagsInput} onChange={(event) => setTagsInput(event.target.value)} placeholder="dev, review" maxLength={200} />
          </Field>
        </div>
        <Field label="描述（可选）" htmlFor="skill-desc" hint="展示给 Agent 的简短说明，帮助它判断何时取用该 Skill">
          <Input id="skill-desc" value={description} onChange={(event) => setDescription(event.target.value)} placeholder="例如：提交前逐项检查正确性、边界条件、错误处理与测试覆盖" maxLength={500} />
        </Field>
        <Field label="Skill 内容" htmlFor="skill-content" required hint={`${formatNumber(content.length)} / 100,000 字符；支持 Markdown`}>
          <Textarea
            id="skill-content"
            rows={10}
            value={content}
            onChange={(event) => setContent(event.target.value)}
            placeholder={'## 适用场景\n...\n\n## 步骤\n1. ...\n\n## 检查清单\n- [ ] ...'}
            className="font-mono text-[12.5px]"
          />
        </Field>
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
            {editing ? '保存修改' : '创建 Skill'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

function MiniStat({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="rounded-xl border border-line bg-surface-2/50 px-3 py-2.5">
      <div className="text-[11px] font-medium text-ink-3">{label}</div>
      <div className="mt-1 flex items-baseline gap-1.5">
        <span className="text-lg font-semibold tracking-tight text-ink">{value}</span>
        <span className="truncate text-[11px] text-ink-3">{hint}</span>
      </div>
    </div>
  )
}