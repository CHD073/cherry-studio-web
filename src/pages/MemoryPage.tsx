import { useRefreshOnRouteActive } from '../hooks/useRefreshOnRouteActive'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Brain, Database, Plus, RefreshCw, Search, Trash2 } from 'lucide-react'
import type { MemoryAdminState, MemorySearchResult } from '../../shared/types'
import { api, errorMessage } from '../api'
import { cn, formatNumber, formatTime } from '../utils'
import {
  Badge,
  Button,
  Card,
  ConfirmModal,
  Disclosure,
  EmptyState,
  Field,
  Input,
  Modal,
  Notice,
  PageHeader,
  PageState,
  SectionTitle,
  Select,
  Spinner,
  Switch,
  Tabs,
  Textarea,
  useToast
} from '../components/ui'

const MAX_CONTENT_CHARS = 4000

type DeleteTarget = { kind: 'record'; id: string; title: string } | { kind: 'namespace'; namespace: string; title: string }
type MemoryTab = 'records' | 'search'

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
 * Decluttered Long-Term Memory page:
 * compact service status bar, two focused tabs (Records list vs Retrieval test),
 * and a dedicated modal for adding new memory records.
 */
export function MemoryPage() {
  const { toast } = useToast()
  const [tab, setTab] = useState<MemoryTab>('records')
  const [data, setData] = useState<MemoryAdminState | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [toggling, setToggling] = useState(false)
  const [changingModel, setChangingModel] = useState(false)
  const [namespaceFilter, setNamespaceFilter] = useState('all')
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null)
  const [deleting, setDeleting] = useState(false)

  // Add memory modal
  const [addOpen, setAddOpen] = useState(false)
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

  useRefreshOnRouteActive('memory', () => {
    void load(true)
  })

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

  const modelOptions = useMemo(() => {
    const list = data?.embeddingModels || []
    if (data?.embeddingModel && !list.some((option) => option.qualified === data.embeddingModel)) {
      return [
        {
          id: data.embeddingModel,
          qualified: data.embeddingModel,
          name: `${data.embeddingModel}（当前不可用）`,
          providerId: '',
          providerName: '',
          protocol: 'openai' as const
        },
        ...list
      ]
    }
    return list
  }, [data])

  const changeEmbeddingModel = async (next: string) => {
    if (!data || changingModel || next === data.embeddingModel) return
    setChangingModel(true)
    try {
      await api.updateKnowledge({ embeddingModel: next })
      const res = await api.getMemory()
      setData(res)
      setSearchResult(null)
      toast('Embedding 模型已更新（与知识库共用）')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setChangingModel(false)
    }
  }

  const openAdd = () => {
    setContent('')
    setNamespace(namespaceFilter === 'all' ? 'default' : namespaceFilter)
    setTagsInput('')
    setAddOpen(true)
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
      setAddOpen(false)
      setSearchResult(null)
      setTab('records')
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
        eyebrow="能力与工具"
        title="长期记忆"
        description="跨 Agent 的语义长期记忆，按 namespace 隔离，通过 MCP 聚合网关的 memory_* 工具读写。"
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
            <Button
              variant="primary"
              size="sm"
              icon={<Plus className="h-4 w-4" />}
              onClick={openAdd}
              disabled={!data?.embeddingModelAvailable}
            >
              添加记忆
            </Button>
          </>
        }
      />

      {loading && !data ? (
        <PageState kind="loading" message="正在载入记忆服务状态…" />
      ) : !data && loadError ? (
        <PageState kind="error" message={loadError} onRetry={() => void load()} />
      ) : data ? (
        <div className="space-y-5">
          {/* Compact service & shared embedding bar */}
          <Card padded={false} className="overflow-hidden">
            <div className="flex flex-col gap-3.5 px-4 py-3.5 sm:px-5 lg:flex-row lg:items-center">
              <div className="flex items-center gap-2.5">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-brand">
                  <Brain className="h-4.5 w-4.5" />
                </span>
                <div className="flex items-center gap-2">
                  <span className="text-[14.5px] font-semibold text-ink">记忆服务</span>
                  <Badge tone={data.enabled ? 'ok' : 'neutral'}>{data.enabled ? '已启用' : '已停用'}</Badge>
                </div>
              </div>

              <div className="flex min-w-0 flex-1 items-center gap-2 lg:ml-4">
                <span className="shrink-0 text-xs font-medium text-ink-3" title="与知识库共用同一个 Embedding 模型">
                  共用 Embedding
                </span>
                <Select
                  selectSize="sm"
                  value={data.embeddingModel}
                  onChange={(event) => void changeEmbeddingModel(event.target.value)}
                  disabled={changingModel || (data.embeddingModels || []).length === 0}
                  aria-label="选择记忆服务使用的 Embedding 模型"
                  wrapperClassName="min-w-0 flex-1"
                >
                  {!data.embeddingModel && <option value="">未选择（自动检测）</option>}
                  {modelOptions.map((option) => (
                    <option key={option.qualified} value={option.qualified}>
                      {option.name}（{option.providerName || '自定义'}）
                    </option>
                  ))}
                </Select>
                {changingModel ? (
                  <Spinner className="h-4 w-4 shrink-0 text-brand" />
                ) : (
                  <Badge tone={data.embeddingModelAvailable ? 'ok' : 'warn'} className="shrink-0">
                    {data.embeddingModelAvailable ? '可用' : '不可用'}
                  </Badge>
                )}
              </div>

              <div className="flex shrink-0 items-center justify-between gap-4 lg:ml-auto">
                <div className="flex items-center gap-3 text-xs text-ink-2 tabular-nums">
                  <span><strong className="font-semibold text-ink">{formatNumber(data.total)}</strong> 条记忆</span>
                  <span className="text-ink-3">·</span>
                  <span><strong className="font-semibold text-ink">{formatNumber(data.namespaces.length)}</strong> 命名空间</span>
                </div>
                <Switch checked={data.enabled} onChange={(next) => void toggleEnabled(next)} disabled={toggling} size="md" label="启用记忆服务" />
              </div>
            </div>

            {(!data.enabled || !data.embeddingModelAvailable) && (
              <div className="space-y-2 border-t border-line px-4 py-3 sm:px-5">
                {!data.enabled && (
                  <Notice tone="warn">记忆服务已停用，聚合网关不会暴露 memory_* 工具。</Notice>
                )}
                {!data.embeddingModelAvailable && (
                  <Notice tone="info">请先在「知识库」页配置可用的 Embedding 模型，记忆与知识库共用同一个向量模型。</Notice>
                )}
              </div>
            )}
          </Card>

          <Tabs<MemoryTab>
            value={tab}
            onChange={setTab}
            options={[
              { value: 'records', label: '记忆列表', icon: <Database className="h-3.5 w-3.5" />, count: data.total },
              { value: 'search', label: '检索测试', icon: <Search className="h-3.5 w-3.5" /> }
            ]}
            extra={data.toolsExposed ? 'MCP 工具已暴露：memory_add / search / list / delete' : '服务停用，未暴露 MCP 工具'}
          />

          {tab === 'records' && (
            <Card>
              <SectionTitle
                icon={<Database className="h-4 w-4" />}
                title={`长期记忆（${filteredRecords.length}）`}
                subtitle="按更新时间倒序排列，支持按命名空间筛选或清空。"
                actions={
                  <div className="flex flex-wrap items-center gap-2">
                    <Select
                      selectSize="sm"
                      wrapperClassName="w-44"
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
                          setDeleteTarget({
                            kind: 'namespace',
                            namespace: namespaceFilter,
                            title: `命名空间「${namespaceFilter}」中的 ${nsCount} 条记忆`
                          })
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
                  className="mt-5"
                  icon={<Brain className="h-5 w-5" />}
                  title={data.total === 0 ? '还没有长期记忆' : '该命名空间下没有记忆'}
                  description="点击右上角手动写入记忆，或让 Agent 通过 MCP 的 memory_add 工具自动记录。"
                >
                  <Button variant="primary" size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={openAdd} disabled={!data.embeddingModelAvailable}>
                    添加记忆
                  </Button>
                </EmptyState>
              ) : (
                <ul className="mt-4 divide-y divide-line overflow-hidden rounded-xl border border-line">
                  {filteredRecords.map((record) => (
                    <li key={record.id} className="flex items-start gap-3 px-4 py-3.5 transition-colors hover:bg-surface-2/40">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone="brand">{record.namespace}</Badge>
                          {record.tags.map((tag) => (
                            <Badge key={tag} tone="neutral">
                              {tag}
                            </Badge>
                          ))}
                          <span className="ml-auto text-xs text-ink-3 tabular-nums">{formatTime(record.updatedAt)}</span>
                        </div>
                        <p className="mt-2 whitespace-pre-wrap break-words text-[13.5px] leading-relaxed text-ink">{record.content}</p>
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
          )}

          {tab === 'search' && (
            <Card>
              <SectionTitle
                icon={<Search className="h-4 w-4" />}
                title="记忆检索测试"
                subtitle="按余弦相似度召回最相关的长期记忆，与 Agent 调用 memory_search 逻辑一致。"
              />
              <div className="mt-4 flex flex-col gap-3 lg:flex-row lg:items-end">
                <Field label="检索问题" htmlFor="mem-search-query" className="min-w-0 flex-1">
                  <Input
                    id="mem-search-query"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') void runSearch()
                    }}
                    placeholder="例如：用户偏好什么样的回复风格？"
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
                <Field label="Top K" htmlFor="mem-search-topk" className="lg:w-24">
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
              {searchError && <Notice tone="err" className="mt-4">{searchError}</Notice>}

              {searchResult && (
                <div className="mt-5">
                  <div className="text-xs text-ink-3">
                    返回 {searchResult.hits.length} 条结果（Top {searchResult.topK}）
                  </div>
                  {searchResult.hits.length === 0 ? (
                    <Notice tone="neutral" className="mt-2">
                      没有找到与「{searchResult.query}」相关的记忆。
                    </Notice>
                  ) : (
                    <ul className="mt-2.5 space-y-2.5">
                      {searchResult.hits.map((hit, index) => (
                        <li key={hit.id} className="rounded-xl border border-line bg-surface-2/40 px-4 py-3">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-brand-soft text-[11px] font-semibold text-brand">
                              {index + 1}
                            </span>
                            <Badge tone="brand">{hit.namespace}</Badge>
                            <Badge tone={hit.score >= 0.6 ? 'ok' : hit.score >= 0.35 ? 'info' : 'neutral'}>
                              相似度 {hit.score.toFixed(4)}
                            </Badge>
                            {hit.tags.map((tag) => (
                              <Badge key={tag} tone="neutral">
                                {tag}
                              </Badge>
                            ))}
                          </div>
                          <p className="mt-2 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-ink-2">{hit.content}</p>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </Card>
          )}

          <Disclosure title="命名空间隔离与存储说明">
            记忆内容与向量保存在本机 <code className="font-mono">data/db.json</code>，总量上限 2,000 条。省略 namespace 的检索会召回全部命名空间，多 Agent 共享实例时建议显式传入 namespace。
          </Disclosure>
        </div>
      ) : null}

      {/* Add Memory Modal */}
      <Modal
        open={addOpen}
        onClose={() => {
          if (!adding) setAddOpen(false)
        }}
        size="md"
        title="添加长期记忆"
        icon={
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
            <Brain className="h-4.5 w-4.5" />
          </span>
        }
        footer={
          <>
            <span className="mr-auto text-xs text-ink-3 tabular-nums">
              {formatNumber(content.length)} / {formatNumber(MAX_CONTENT_CHARS)} 字符
            </span>
            <Button variant="secondary" size="sm" onClick={() => setAddOpen(false)} disabled={adding}>
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={<Plus className="h-4 w-4" />}
              onClick={() => void addRecord()}
              loading={adding}
              disabled={!content.trim() || content.length > MAX_CONTENT_CHARS || !data?.embeddingModelAvailable}
            >
              添加记忆
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <Field label="命名空间" htmlFor="mem-modal-ns" hint="默认 default">
              <Input id="mem-modal-ns" value={namespace} onChange={(event) => setNamespace(event.target.value)} placeholder="default" maxLength={60} />
            </Field>
            <Field label="标签（可选）" htmlFor="mem-modal-tags" hint="逗号分隔，最多 10 个">
              <Input id="mem-modal-tags" value={tagsInput} onChange={(event) => setTagsInput(event.target.value)} placeholder="preference, project" maxLength={200} />
            </Field>
          </div>
          <Field label="记忆内容" htmlFor="mem-modal-content" required>
            <Textarea
              id="mem-modal-content"
              rows={6}
              value={content}
              onChange={(event) => setContent(event.target.value)}
              placeholder="例如：用户偏好简洁的中文回答，先给结论再给理由。"
              autoFocus
            />
          </Field>
        </div>
      </Modal>

      <ConfirmModal
        open={Boolean(deleteTarget)}
        onClose={() => {
          if (!deleting) setDeleteTarget(null)
        }}
        onConfirm={() => void confirmDelete()}
        loading={deleting}
        title={deleteTarget?.kind === 'namespace' ? `清空 ${deleteTarget.title}？` : `删除记忆「${deleteTarget?.title || ''}…」？`}
        message={
          deleteTarget?.kind === 'namespace'
            ? '将删除该命名空间下的全部记忆及其向量，此操作不可撤销。'
            : '将同时删除这条记忆及其向量，此操作不可撤销。'
        }
        confirmLabel={deleteTarget?.kind === 'namespace' ? '清空命名空间' : '删除记忆'}
      />
    </div>
  )
}