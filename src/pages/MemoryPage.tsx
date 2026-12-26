import { useCallback, useEffect, useMemo, useState } from 'react'
import { Brain, CircleAlert, Database, Layers, Plus, RefreshCw, Search, Trash2 } from 'lucide-react'
import type { MemoryAdminState, MemorySearchResult } from '../../shared/types'
import { api, errorMessage } from '../api'
import { cn, formatNumber, formatTime } from '../utils'
import {
  Badge,
  Button,
  Card,
  ConfirmModal,
  EmptyState,
  Field,
  Input,
  Notice,
  PageHeader,
  SectionTitle,
  Select,
  Spinner,
  Switch,
  Textarea,
  useToast
} from '../components/ui'

const MAX_CONTENT_CHARS = 4000

type DeleteTarget = { kind: 'record'; id: string; title: string } | { kind: 'namespace'; namespace: string; title: string }

function parseTags(input: string): string[] {
  const tags: string[] = []
  for (const raw of input.split(/[,，]/)) {
    const tag = raw.trim()
    if (tag && !tags.includes(tag)) tags.push(tag)
    if (tags.length >= 10) break
  }
  return tags
}

/**
 * Long-term memory page: enable/disable the memory service, add memories with namespaces and
 * tags, browse/delete records and run retrieval tests. Agents use the built-in `memory_*` MCP
 * tools exposed by the aggregated gateway.
 */
export function MemoryPage() {
  const { toast } = useToast()
  const [data, setData] = useState<MemoryAdminState | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [toggling, setToggling] = useState(false)
  const [namespaceFilter, setNamespaceFilter] = useState('all')
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null)
  const [deleting, setDeleting] = useState(false)

  // Add form
  const [content, setContent] = useState('')
  const [namespace, setNamespace] = useState('default')
  const [tagsInput, setTagsInput] = useState('')
  const [adding, setAdding] = useState(false)

  // Search test
  const [query, setQuery] = useState('')
  const [searchNamespace, setSearchNamespace] = useState('all')
  const [topK, setTopK] = useState('5')
  const [searching, setSearching] = useState(false)
  const [searchResult, setSearchResult] = useState<MemorySearchResult | null>(null)
  const [searchError, setSearchError] = useState('')

  const load = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true)
      setLoadError('')
    }
    try {
      const res = await api.getMemory()
      setData(res)
    } catch (error) {
      if (!silent) setLoadError(errorMessage(error))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // Keep filter selections valid when namespaces disappear.
  useEffect(() => {
    if (!data) return
    setNamespaceFilter((prev) => (prev === 'all' || data.namespaces.some((item) => item.namespace === prev) ? prev : 'all'))
    setSearchNamespace((prev) => (prev === 'all' || data.namespaces.some((item) => item.namespace === prev) ? prev : 'all'))
  }, [data])

  const filteredRecords = useMemo(
    () => (data?.records || []).filter((record) => namespaceFilter === 'all' || record.namespace === namespaceFilter),
    [data, namespaceFilter]
  )

  const toggleEnabled = async (next: boolean) => {
    setToggling(true)
    try {
      const res = await api.updateMemory({ enabled: next })
      setData(res)
      toast(next ? '记忆服务已启用' : '记忆服务已停用')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setToggling(false)
    }
  }

  const addRecord = async () => {
    const text = content.trim()
    if (!text || adding) return
    if (text.length > MAX_CONTENT_CHARS) {
      toast(`记忆内容过长（上限 ${formatNumber(MAX_CONTENT_CHARS)} 字符）`, 'error')
      return
    }
    setAdding(true)
    try {
      const res = await api.addMemoryRecord({
        content: text,
        namespace: namespace.trim() || undefined,
        tags: parseTags(tagsInput)
      })
      setData(res.state)
      setContent('')
      setTagsInput('')
      setSearchResult(null)
      if (namespaceFilter !== 'all' && namespaceFilter !== res.record.namespace) setNamespaceFilter(res.record.namespace)
      toast(`已添加记忆（命名空间 ${res.record.namespace}）`)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setAdding(false)
    }
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      const res =
        deleteTarget.kind === 'record'
          ? await api.deleteMemoryRecord(deleteTarget.id)
          : await api.clearMemoryNamespace(deleteTarget.namespace)
      setData(res)
      setSearchResult(null)
      toast(deleteTarget.kind === 'record' ? '已删除记忆' : `已清空命名空间「${deleteTarget.namespace}」`)
      setDeleteTarget(null)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setDeleting(false)
    }
  }

  const runSearch = async () => {
    const q = query.trim()
    if (!q || searching) return
    setSearching(true)
    setSearchError('')
    setSearchResult(null)
    try {
      const res = await api.searchMemory({
        query: q,
        ...(searchNamespace !== 'all' ? { namespace: searchNamespace } : {}),
        topK: Number(topK) || 5
      })
      setSearchResult(res)
    } catch (error) {
      const message = errorMessage(error)
      setSearchError(message)
      toast(message, 'error')
    } finally {
      setSearching(false)
    }
  }

  const nsCount = namespaceFilter === 'all' ? 0 : data?.namespaces.find((item) => item.namespace === namespaceFilter)?.count || 0

  return (
    <div>
      <PageHeader
        title="记忆"
        description="跨 Agent 的长期记忆服务：Agent 通过 MCP 聚合网关的 memory_add / memory_search / memory_list / memory_delete 工具写入与检索记忆，可按 namespace 隔离不同 Agent 或项目；向量化与检索复用知识库的 Embedding 模型。"
        actions={
          <Button
            variant="ghost"
            size="sm"
            icon={<RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />}
            onClick={() => void load()}
            disabled={loading}
          >
            刷新
          </Button>
        }
      />

      {loading && !data ? (
        <Card className="flex flex-col items-center justify-center gap-3 py-20">
          <Spinner className="h-6 w-6 text-brand" />
          <div className="text-sm text-ink-2">正在载入记忆服务状态…</div>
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
          {/* Settings & status */}
          <Card>
            <SectionTitle
              icon={<Brain className="h-4 w-4" />}
              title={
                <span className="inline-flex flex-wrap items-center gap-2">
                  记忆服务
                  {data.enabled ? <Badge tone="ok">已启用</Badge> : <Badge tone="neutral">已停用</Badge>}
                </span>
              }
              subtitle="记忆服务使用与知识库相同的 Embedding 模型（在「知识库」页配置）；新增 / 更新记忆时会生成向量，检索时按余弦相似度返回最相关的记忆。"
              actions={<Switch checked={data.enabled} onChange={(next) => void toggleEnabled(next)} disabled={toggling} size="md" label="启用记忆服务" />}
            />

            {!data.enabled && (
              <Notice tone="warn" className="mt-4">
                记忆服务已停用：聚合网关不会暴露 memory_* 工具，管理端仍可查看与删除已有记忆。
              </Notice>
            )}

            <div className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)]">
              <div className="rounded-xl border border-line bg-surface-2/40 p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-[13px] font-semibold text-ink">Embedding 模型（与知识库共用）</div>
                  {data.embeddingModelAvailable ? <Badge tone="ok">可用</Badge> : <Badge tone="warn">未配置或不可用</Badge>}
                </div>
                <code className="mt-2 block break-all rounded-lg border border-line bg-surface px-2.5 py-2 font-mono text-[12px] text-ink-2">
                  {data.embeddingModel || '未配置（请在「知识库」页选择 Embedding 模型）'}
                </code>
                <p className="mt-2 text-[11.5px] leading-relaxed text-ink-3">
                  如需更换 Embedding 模型，请先在「知识库」页清空全部文档切片；更换后旧记忆的向量维度或语义空间可能不再匹配，需要清空旧记忆后重新添加。
                </p>
              </div>

              <div className="rounded-xl border border-line bg-surface-2/40 p-4">
                <div className="grid grid-cols-3 gap-2.5">
                  <MiniStat icon={<Brain className="h-3.5 w-3.5" />} label="记忆总数" value={formatNumber(data.total)} />
                  <MiniStat icon={<Layers className="h-3.5 w-3.5" />} label="命名空间" value={formatNumber(data.namespaces.length)} />
                  <MiniStat icon={<Database className="h-3.5 w-3.5" />} label="MCP 工具" value={data.toolsExposed ? '4 个' : '未暴露'} />
                </div>
                <p className="mt-3 text-[11.5px] leading-relaxed text-ink-2">
                  {data.toolsExposed
                    ? 'memory_add / memory_search / memory_list / memory_delete 已通过聚合网关 /mcp 暴露给所有具备 MCP 访问权限的密钥。'
                    : '记忆服务已停用，工具未暴露。'}
                </p>
              </div>
            </div>
          </Card>

          {/* Add + list */}
          <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,0.44fr)_minmax(0,0.56fr)]">
            <Card>
              <SectionTitle icon={<Plus className="h-4 w-4" />} title="添加记忆" subtitle="手动写入一条长期记忆；Agent 同样可以调用 memory_add。内容上限 4,000 字符。" />
              <div className="mt-4 space-y-3">
                <div className="grid gap-2.5 sm:grid-cols-2">
                  <Field label="命名空间" htmlFor="mem-namespace" hint="用于隔离不同 Agent / 项目，默认 default">
                    <Input id="mem-namespace" value={namespace} onChange={(event) => setNamespace(event.target.value)} placeholder="default" maxLength={60} />
                  </Field>
                  <Field label="标签（可选）" htmlFor="mem-tags" hint="用逗号分隔，最多 10 个">
                    <Input id="mem-tags" value={tagsInput} onChange={(event) => setTagsInput(event.target.value)} placeholder="preference, project" maxLength={200} />
                  </Field>
                </div>
                <Field
                  label="记忆内容"
                  htmlFor="mem-content"
                  hint={`当前 ${formatNumber(content.length)} / ${formatNumber(MAX_CONTENT_CHARS)} 字符`}
                >
                  <Textarea
                    id="mem-content"
                    rows={5}
                    value={content}
                    onChange={(event) => setContent(event.target.value)}
                    placeholder="例如：用户偏好简洁的中文回答，先给结论再给理由。"
                  />
                </Field>
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Plus className="h-4 w-4" />}
                  onClick={() => void addRecord()}
                  loading={adding}
                  disabled={!content.trim() || content.length > MAX_CONTENT_CHARS || !data.embeddingModelAvailable}
                >
                  添加记忆
                </Button>
                {!data.embeddingModelAvailable && <p className="text-[11.5px] text-warn">请先在「知识库」页配置可用的 Embedding 模型，才能生成记忆向量。</p>}
              </div>
            </Card>

            <Card>
              <SectionTitle
                icon={<Database className="h-4 w-4" />}
                title={`长期记忆（${filteredRecords.length}）`}
                subtitle="按更新时间倒序显示；向量不会在界面或管理 API 中返回。"
                actions={
                  <div className="flex flex-wrap items-center gap-2">
                    <Select
                      selectSize="sm"
                      wrapperClassName="w-40"
                      value={namespaceFilter}
                      onChange={(event) => setNamespaceFilter(event.target.value)}
                      aria-label="按命名空间筛选记忆"
                    >
                      <option value="all">全部命名空间</option>
                      {data.namespaces.map((item) => (
                        <option key={item.namespace} value={item.namespace}>
                          {item.namespace}（{item.count}）
                        </option>
                      ))}
                    </Select>
                    {namespaceFilter !== 'all' && nsCount > 0 && (
                      <Button
                        variant="danger-ghost"
                        size="sm"
                        icon={<Trash2 className="h-3.5 w-3.5" />}
                        onClick={() =>
                          setDeleteTarget({ kind: 'namespace', namespace: namespaceFilter, title: `命名空间「${namespaceFilter}」中的 ${nsCount} 条记忆` })
                        }
                      >
                        清空此命名空间
                      </Button>
                    )}
                  </div>
                }
              />

              {filteredRecords.length === 0 ? (
                <EmptyState
                  compact
                  className="mt-4 border-dashed"
                  icon={<Brain className="h-5 w-5" />}
                  title={data.total === 0 ? '还没有任何长期记忆' : '该命名空间下没有记忆'}
                  description="在左侧手动添加一条记忆，或让 Agent 通过 memory_add 工具写入；同一命名空间可以在检索时一起召回。"
                />
              ) : (
                <ul className="mt-4 space-y-2">
                  {filteredRecords.map((record) => (
                    <li key={record.id} className="flex items-start gap-2 rounded-xl border border-line bg-surface-2/40 px-3.5 py-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone="brand">命名空间：{record.namespace}</Badge>
                          {record.tags.map((tag) => (
                            <Badge key={tag} tone="neutral">
                              {tag}
                            </Badge>
                          ))}
                        </div>
                        <p className="mt-1.5 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-ink">{record.content}</p>
                        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-ink-3">
                          <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[10.5px]">{record.id}</code>
                          <span className="opacity-50">·</span>
                          <span>更新于 {formatTime(record.updatedAt)}</span>
                        </div>
                      </div>
                      <Button
                        variant="danger-ghost"
                        size="icon-sm"
                        icon={<Trash2 className="h-3.5 w-3.5" />}
                        onClick={() => setDeleteTarget({ kind: 'record', id: record.id, title: record.content.slice(0, 40) })}
                        title="删除这条记忆"
                        aria-label={`删除记忆 ${record.id}`}
                      />
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>

          {/* Search playground */}
          <Card>
            <SectionTitle
              icon={<Search className="h-4 w-4" />}
              title="记忆检索测试"
              subtitle="与 Agent 调用 memory_search 的检索逻辑一致：省略命名空间时检索全部命名空间，否则只检索指定命名空间。"
            />
            <div className="mt-4 flex flex-col gap-2.5 lg:flex-row lg:items-end">
              <Field label="检索问题" htmlFor="mem-search-query" className="min-w-0 flex-1">
                <Input
                  id="mem-search-query"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void runSearch()
                  }}
                  placeholder="例如：用户喜欢喝什么茶？"
                />
              </Field>
              <Field label="命名空间" htmlFor="mem-search-namespace" className="lg:w-48">
                <Select id="mem-search-namespace" value={searchNamespace} onChange={(event) => setSearchNamespace(event.target.value)}>
                  <option value="all">全部命名空间</option>
                  {data.namespaces.map((item) => (
                    <option key={item.namespace} value={item.namespace}>
                      {item.namespace}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Top K" htmlFor="mem-search-topk" className="lg:w-28">
                <Select id="mem-search-topk" value={topK} onChange={(event) => setTopK(event.target.value)}>
                  <option value="3">3</option>
                  <option value="5">5</option>
                  <option value="8">8</option>
                  <option value="10">10</option>
                </Select>
              </Field>
              <Button
                variant="primary"
                size="md"
                icon={<Search className="h-4 w-4" />}
                onClick={() => void runSearch()}
                loading={searching}
                disabled={!query.trim() || data.total === 0 || !data.embeddingModelAvailable}
              >
                检索
              </Button>
            </div>

            {data.total === 0 && (
              <Notice tone="info" className="mt-4">
                还没有长期记忆，添加记忆后即可进行检索测试。
              </Notice>
            )}
            {searchError && (
              <Notice tone="err" className="mt-4">
                {searchError}
              </Notice>
            )}
            {searchResult && (
              <div className="mt-4">
                <div className="text-xs text-ink-3">
                  在「{searchNamespace === 'all' ? '全部命名空间' : searchNamespace}」中检索「{searchResult.query}」，返回 {searchResult.hits.length} 条结果（Top {searchResult.topK}）
                </div>
                {searchResult.hits.length === 0 ? (
                  <Notice tone="neutral" className="mt-2">
                    没有找到与「{searchResult.query}」相关的记忆。
                  </Notice>
                ) : (
                  <ul className="mt-2 space-y-2.5">
                    {searchResult.hits.map((hit, index) => (
                      <li key={hit.id} className="rounded-xl border border-line bg-surface-2/40 px-3.5 py-3">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-brand-soft text-[11px] font-semibold text-brand">{index + 1}</span>
                          <Badge tone="brand">命名空间：{hit.namespace}</Badge>
                          <Badge tone={hit.score >= 0.6 ? 'ok' : hit.score >= 0.35 ? 'info' : 'neutral'}>相似度 {hit.score.toFixed(4)}</Badge>
                          {hit.tags.map((tag) => (
                            <Badge key={tag} tone="neutral">
                              {tag}
                            </Badge>
                          ))}
                          <span className="ml-auto font-mono text-[10.5px] text-ink-3">{hit.id}</span>
                        </div>
                        <p className="mt-1.5 whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-ink-2">{hit.content}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </Card>

          <div className="flex items-start gap-2 rounded-xl border border-line bg-surface-2/60 px-3.5 py-3 text-xs leading-relaxed text-ink-3">
            <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              记忆内容与向量以明文保存在本机 data/db.json，总量上限 2,000 条；省略 namespace 的检索会召回全部命名空间的记忆，多 Agent 共享同一实例时请让 Agent 显式传入 namespace，或使用不同网关密钥配合 MCP 权限控制。
            </span>
          </div>
        </div>
      ) : null}

      <ConfirmModal
        open={Boolean(deleteTarget)}
        onClose={() => {
          if (!deleting) setDeleteTarget(null)
        }}
        onConfirm={() => void confirmDelete()}
        loading={deleting}
        title={
          deleteTarget?.kind === 'namespace'
            ? `清空 ${deleteTarget.title}？`
            : `删除记忆「${deleteTarget?.title || ''}…」？`
        }
        message={
          deleteTarget?.kind === 'namespace'
            ? '将删除该命名空间下的全部记忆及其向量，Agent 之后将无法检索到这些内容。此操作不可撤销。'
            : '将同时删除这条记忆及其向量，Agent 之后将无法检索到它。此操作不可撤销。'
        }
        confirmLabel={deleteTarget?.kind === 'namespace' ? '清空命名空间' : '删除记忆'}
      />
    </div>
  )
}

function MiniStat({ icon, label, value }: { icon: React.ReactNode; label: string; value: string }) {
  return (
    <div className="rounded-xl border border-line bg-surface px-3 py-2.5">
      <div className="flex items-center gap-1.5 text-[11px] font-medium text-ink-3">
        {icon}
        {label}
      </div>
      <div className="mt-1 text-lg font-semibold tracking-tight text-ink">{value}</div>
    </div>
  )
}