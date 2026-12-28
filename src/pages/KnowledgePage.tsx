import { useRefreshOnRouteActive } from '../hooks/useRefreshOnRouteActive'
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import {
  BookOpen,
  Database,
  FileText,
  Layers,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload
} from 'lucide-react'
import type { KnowledgeAdminState, KnowledgeSearchResult } from '../../shared/types'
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

const MAX_DOC_CHARS = 120000
const MAX_UPLOAD_BYTES = 8_000_000
const BINARY_DOC_EXTENSIONS = ['docx', 'xlsx', 'pptx', 'pdf', 'png', 'jpg', 'jpeg', 'webp', 'bmp', 'html', 'htm']

async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
  }
  return btoa(binary)
}

type DeleteTarget = { kind: 'base' | 'doc'; id: string; title: string }
type KnowledgeTab = 'manage' | 'search'

/**
 * Knowledge base page: compact status & embedding bar, tabbed workspace separating
 * Knowledge Base/Document management from Retrieval Testing, and modal creation flows.
 */
export function KnowledgePage() {
  const { toast } = useToast()
  const [tab, setTab] = useState<KnowledgeTab>('manage')
  const [data, setData] = useState<KnowledgeAdminState | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [selectedBaseId, setSelectedBaseId] = useState<string | null>(null)
  const [toggling, setToggling] = useState(false)
  const [changingModel, setChangingModel] = useState(false)
  const [busyId, setBusyId] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null)
  const [deleting, setDeleting] = useState(false)

  // New knowledge base modal
  const [createBaseOpen, setCreateBaseOpen] = useState(false)
  const [newName, setNewName] = useState('')
  const [newDesc, setNewDesc] = useState('')
  const [creatingBase, setCreatingBase] = useState(false)

  // Add document modal
  const [addDocOpen, setAddDocOpen] = useState(false)
  const [docTitle, setDocTitle] = useState('')
  const [docSource, setDocSource] = useState('')
  const [docContent, setDocContent] = useState('')
  const [addingDoc, setAddingDoc] = useState(false)
  const [readingFile, setReadingFile] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  // Retrieval playground
  const [query, setQuery] = useState('')
  const [searchBaseId, setSearchBaseId] = useState('all')
  const [topK, setTopK] = useState('5')
  const [searching, setSearching] = useState(false)
  const [searchResult, setSearchResult] = useState<KnowledgeSearchResult | null>(null)
  const [searchError, setSearchError] = useState('')

  const load = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true)
      setLoadError('')
    }
    try {
      const res = await api.getKnowledge()
      setData(res)
      setSelectedBaseId((prev) => (prev && res.bases.some((base) => base.id === prev) ? prev : res.bases[0]?.id ?? null))
    } catch (error) {
      if (!silent) setLoadError(errorMessage(error))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useRefreshOnRouteActive('knowledge', () => {
    void load(true)
  })

  useEffect(() => {
    if (!data) return
    setSelectedBaseId((prev) => (prev && data.bases.some((base) => base.id === prev) ? prev : data.bases[0]?.id ?? null))
    setSearchBaseId((prev) => (prev === 'all' || data.bases.some((base) => base.id === prev) ? prev : 'all'))
  }, [data])

  const selectedBase = useMemo(() => data?.bases.find((base) => base.id === selectedBaseId) || null, [data, selectedBaseId])
  const selectedDocs = useMemo(
    () =>
      (data?.documents || [])
        .filter((doc) => doc.baseId === selectedBaseId)
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)),
    [data, selectedBaseId]
  )
  const toolsExposed = Boolean(data && data.enabled && data.bases.length > 0)

  const toggleEnabled = async (next: boolean) => {
    setToggling(true)
    try {
      const res = await api.updateKnowledge({ enabled: next })
      setData(res)
      toast(next ? '知识库服务已启用' : '知识库服务已停用')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setToggling(false)
    }
  }

  const changeEmbeddingModel = async (next: string) => {
    if (!data || changingModel || next === data.embeddingModel) return
    setChangingModel(true)
    try {
      const res = await api.updateKnowledge({ embeddingModel: next })
      setData(res)
      toast(next ? 'Embedding 模型已更新' : '已切换为自动检测 Embedding 模型')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setChangingModel(false)
    }
  }

  const openCreateBase = () => {
    setNewName('')
    setNewDesc('')
    setCreateBaseOpen(true)
  }

  const createBase = async () => {
    const name = newName.trim()
    if (!name || creatingBase) return
    setCreatingBase(true)
    try {
      const res = await api.createKnowledgeBase({ name, description: newDesc.trim() || undefined })
      setData(res)
      const created = res.bases.find((base) => base.name === name)
      if (created) setSelectedBaseId(created.id)
      setCreateBaseOpen(false)
      setTab('manage')
      toast(`已创建知识库「${name}」`)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setCreatingBase(false)
    }
  }

  const openAddDoc = () => {
    setDocTitle('')
    setDocSource('')
    setDocContent('')
    setAddDocOpen(true)
  }

  const handlePickFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (file.size > MAX_UPLOAD_BYTES) {
      toast('文件过大：支持读取 8 MB 以内的文档或文本文件', 'error')
      return
    }
    const extension = file.name.includes('.') ? file.name.split('.').pop()!.toLowerCase() : ''
    setReadingFile(true)
    try {
      let text: string
      if (BINARY_DOC_EXTENSIONS.includes(extension)) {
        const base64 = await fileToBase64(file)
        const extracted = await api.extractDocument({ filename: file.name, content_base64: base64 })
        text = extracted.text
        toast(`已解析 ${file.name}（${formatNumber(text.length)} 字符${extracted.ocr ? '，OCR 识别' : ''}）`)
      } else {
        text = await file.text()
        toast(`已读取 ${file.name}（${formatNumber(text.length)} 字符）`)
      }
      setDocContent(text)
      setDocSource(file.name)
      if (!docTitle.trim()) setDocTitle(file.name.replace(/\.[^.]+$/, ''))
    } catch (error) {
      toast(`读取文件失败：${errorMessage(error)}`, 'error')
    } finally {
      setReadingFile(false)
    }
  }

  const addDocument = async () => {
    if (!selectedBaseId || addingDoc) return
    if (!docContent.trim()) {
      toast('请粘贴文本或选择文档文件', 'error')
      return
    }
    if (docContent.length > MAX_DOC_CHARS) {
      toast(`文档过长（${formatNumber(docContent.length)} 字符），单篇上限 ${formatNumber(MAX_DOC_CHARS)} 字符`, 'error')
      return
    }
    setAddingDoc(true)
    try {
      const res = await api.addKnowledgeDocument(selectedBaseId, {
        title: docTitle.trim() || docSource.trim() || undefined,
        content: docContent,
        sourceName: docSource.trim() || undefined
      })
      setData(res.state)
      setAddDocOpen(false)
      setSearchResult(null)
      toast(`已添加文档「${res.document.title}」：${res.document.chunkCount} 个切片`)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setAddingDoc(false)
    }
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    setBusyId(deleteTarget.kind === 'base' ? `base:${deleteTarget.id}` : `doc:${deleteTarget.id}`)
    try {
      const res =
        deleteTarget.kind === 'base'
          ? await api.deleteKnowledgeBase(deleteTarget.id)
          : await api.deleteKnowledgeDocument(deleteTarget.id)
      setData(res)
      if (deleteTarget.kind === 'doc' && searchResult) setSearchResult(null)
      toast(deleteTarget.kind === 'base' ? `已删除知识库「${deleteTarget.title}」` : `已删除文档「${deleteTarget.title}」`)
      setDeleteTarget(null)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setDeleting(false)
      setBusyId('')
    }
  }

  const runSearch = async () => {
    const q = query.trim()
    if (!q || searching) return
    setSearching(true)
    setSearchError('')
    setSearchResult(null)
    try {
      const res = await api.searchKnowledge({
        query: q,
        ...(searchBaseId !== 'all' ? { baseId: searchBaseId } : {}),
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

  return (
    <div>
      <PageHeader
        eyebrow="能力与工具"
        title="知识库"
        description="上传文档自动切片并生成向量，通过 MCP 聚合网关的 knowledge_search 供 Agent 语义检索。"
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
            <Button variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} onClick={openCreateBase}>
              新建知识库
            </Button>
          </>
        }
      />

      {loading && !data ? (
        <PageState kind="loading" message="正在载入知识库状态…" />
      ) : !data && loadError ? (
        <PageState kind="error" message={loadError} onRetry={() => void load()} />
      ) : data ? (
        <div className="space-y-5">
          {/* Compact service & embedding bar */}
          <Card padded={false} className="overflow-hidden">
            <div className="flex flex-col gap-3.5 px-4 py-3.5 sm:px-5 lg:flex-row lg:items-center">
              <div className="flex items-center gap-2.5">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-brand">
                  <BookOpen className="h-4.5 w-4.5" />
                </span>
                <div className="flex items-center gap-2">
                  <span className="text-[14.5px] font-semibold text-ink">知识库服务</span>
                  <Badge tone={data.enabled ? 'ok' : 'neutral'}>{data.enabled ? '已启用' : '已停用'}</Badge>
                </div>
              </div>

              <div className="flex min-w-0 flex-1 items-center gap-2 lg:max-w-md lg:ml-4">
                <span className="shrink-0 text-xs font-medium text-ink-3">Embedding</span>
                <Select
                  selectSize="sm"
                  value={data.embeddingModel}
                  onChange={(event) => void changeEmbeddingModel(event.target.value)}
                  disabled={changingModel || data.embeddingModels.length === 0}
                  aria-label="选择 Embedding 模型"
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
                    {data.embeddingModelAvailable ? '可用' : '未配置'}
                  </Badge>
                )}
              </div>

              <div className="flex shrink-0 items-center justify-between gap-4 lg:ml-auto">
                <div className="flex items-center gap-3 text-xs text-ink-2 tabular-nums">
                  <span><strong className="font-semibold text-ink">{formatNumber(data.bases.length)}</strong> 知识库</span>
                  <span className="text-ink-3">·</span>
                  <span><strong className="font-semibold text-ink">{formatNumber(data.documents.length)}</strong> 文档</span>
                  <span className="text-ink-3">·</span>
                  <span><strong className="font-semibold text-ink">{formatNumber(data.totalChunks)}</strong> 切片</span>
                </div>
                <Switch checked={data.enabled} onChange={(next) => void toggleEnabled(next)} disabled={toggling} size="md" label="启用知识库服务" />
              </div>
            </div>

            {(!data.enabled || data.embeddingModels.length === 0) && (
              <div className="space-y-2 border-t border-line px-4 py-3 sm:px-5">
                {!data.enabled && (
                  <Notice tone="warn">知识库服务已停用，聚合网关不会暴露 knowledge_list / knowledge_search 工具。</Notice>
                )}
                {data.embeddingModels.length === 0 && (
                  <Notice tone="info">
                    请先在「模型服务」中启用一个 OpenAI 兼容或 Gemini 协议的 Embedding 模型（如 text-embedding-3-small、bge-m3）。
                  </Notice>
                )}
              </div>
            )}
          </Card>

          <Tabs<KnowledgeTab>
            value={tab}
            onChange={setTab}
            options={[
              { value: 'manage', label: '知识库与文档', icon: <Database className="h-3.5 w-3.5" />, count: data.bases.length },
              { value: 'search', label: '检索测试', icon: <Search className="h-3.5 w-3.5" /> }
            ]}
            extra={toolsExposed ? 'MCP 工具已暴露：knowledge_list / knowledge_search' : '创建知识库并启用服务后自动暴露 MCP 工具'}
          />

          {tab === 'manage' && (
            <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[300px_minmax(0,1fr)]">
              {/* Left list: Knowledge bases */}
              <Card padded={false} className="overflow-hidden">
                <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-3.5">
                  <div className="flex items-center gap-2">
                    <h2 className="text-[13.5px] font-semibold text-ink">知识库列表</h2>
                    <Badge tone="neutral">{data.bases.length}</Badge>
                  </div>
                  <Button variant="soft" size="icon-sm" icon={<Plus className="h-4 w-4" />} onClick={openCreateBase} title="新建知识库" aria-label="新建知识库" />
                </div>

                {data.bases.length === 0 ? (
                  <div className="p-5">
                    <EmptyState
                      compact
                      icon={<Database className="h-5 w-5" />}
                      title="还没有知识库"
                      description="新建知识库后即可上传文档并自动切分向量化。"
                    >
                      <Button variant="primary" size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={openCreateBase}>
                        新建知识库
                      </Button>
                    </EmptyState>
                  </div>
                ) : (
                  <ul className="space-y-1 p-2">
                    {data.bases.map((base) => {
                      const active = base.id === selectedBaseId
                      return (
                        <li key={base.id}>
                          <div
                            className={cn(
                              'group flex items-start gap-1.5 rounded-xl px-2.5 py-2.5 transition-colors',
                              active ? 'bg-brand-soft' : 'hover:bg-surface-2'
                            )}
                          >
                            <button
                              type="button"
                              onClick={() => setSelectedBaseId(base.id)}
                              className="min-w-0 flex-1 text-left"
                              aria-pressed={active}
                            >
                              <div className={cn('truncate text-[13.5px] font-semibold', active ? 'text-brand' : 'text-ink')}>
                                {base.name}
                              </div>
                              {base.description && (
                                <p className="mt-0.5 line-clamp-1 text-xs text-ink-3">{base.description}</p>
                              )}
                              <div className="mt-1 text-[11.5px] text-ink-3 tabular-nums">
                                {base.documentCount} 篇文档 · {base.chunkCount} 切片
                              </div>
                            </button>
                            <Button
                              variant="danger-ghost"
                              size="icon-sm"
                              icon={<Trash2 className="h-3.5 w-3.5" />}
                              onClick={() => setDeleteTarget({ kind: 'base', id: base.id, title: base.name })}
                              loading={busyId === `base:${base.id}`}
                              title="删除知识库"
                              aria-label={`删除知识库 ${base.name}`}
                            />
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </Card>

              {/* Right pane: Documents */}
              <Card>
                {selectedBase ? (
                  <>
                    <SectionTitle
                      icon={<FileText className="h-4 w-4" />}
                      title={selectedBase.name}
                      subtitle={selectedBase.description || `ID：${selectedBase.id} · ${selectedBase.documentCount} 篇文档 · ${selectedBase.chunkCount} 个切片`}
                      actions={
                        <Button
                          variant="primary"
                          size="sm"
                          icon={<Plus className="h-4 w-4" />}
                          onClick={openAddDoc}
                          disabled={!data.embeddingModelAvailable}
                        >
                          添加文档
                        </Button>
                      }
                    />

                    {selectedDocs.length === 0 ? (
                      <EmptyState
                        compact
                        className="mt-5"
                        icon={<FileText className="h-5 w-5" />}
                        title="这个知识库还没有文档"
                        description="支持直接粘贴文本，或上传 Word / Excel / PPT / PDF / 图片 / Markdown 自动提取正文。"
                      >
                        <Button
                          variant="primary"
                          size="sm"
                          icon={<Plus className="h-3.5 w-3.5" />}
                          onClick={openAddDoc}
                          disabled={!data.embeddingModelAvailable}
                        >
                          添加第一篇文档
                        </Button>
                      </EmptyState>
                    ) : (
                      <ul className="mt-4 divide-y divide-line overflow-hidden rounded-xl border border-line">
                        {selectedDocs.map((doc) => (
                          <li key={doc.id} className="flex items-start gap-3 px-4 py-3 transition-colors hover:bg-surface-2/40">
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="break-words text-[13.5px] font-medium text-ink">{doc.title}</span>
                                {doc.sourceName && (
                                  <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-ink-2">{doc.sourceName}</code>
                                )}
                              </div>
                              <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-ink-3 tabular-nums">
                                <span>{formatNumber(doc.chars)} 字符</span>
                                <span className="opacity-50">·</span>
                                <span>{doc.chunkCount} 个切片</span>
                                <span className="opacity-50">·</span>
                                <span>{formatTime(doc.createdAt)}</span>
                              </div>
                            </div>
                            <Button
                              variant="danger-ghost"
                              size="icon-sm"
                              icon={<Trash2 className="h-3.5 w-3.5" />}
                              onClick={() => setDeleteTarget({ kind: 'doc', id: doc.id, title: doc.title })}
                              loading={busyId === `doc:${doc.id}`}
                              title="删除文档"
                              aria-label={`删除文档 ${doc.title}`}
                            />
                          </li>
                        ))}
                      </ul>
                    )}
                  </>
                ) : (
                  <EmptyState
                    className="border-0 bg-transparent py-10"
                    icon={<FileText className="h-6 w-6" />}
                    title="选择或新建一个知识库"
                    description="在左侧新建知识库后，即可上传或粘贴文档并自动完成向量化。"
                  >
                    <Button variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} onClick={openCreateBase}>
                      新建知识库
                    </Button>
                  </EmptyState>
                )}
              </Card>
            </div>
          )}

          {tab === 'search' && (
            <Card>
              <SectionTitle
                icon={<Search className="h-4 w-4" />}
                title="语义检索测试"
                subtitle="使用当前 Embedding 模型召回最相关切片，结果与 Agent 调用 knowledge_search 一致。"
              />
              <div className="mt-4 flex flex-col gap-3 lg:flex-row lg:items-end">
                <Field label="检索问题" htmlFor="kb-search-query" className="min-w-0 flex-1">
                  <Input
                    id="kb-search-query"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') void runSearch()
                    }}
                    placeholder="输入问题或关键词…"
                  />
                </Field>
                <Field label="检索范围" htmlFor="kb-search-base" className="lg:w-56">
                  <Select id="kb-search-base" value={searchBaseId} onChange={(event) => setSearchBaseId(event.target.value)}>
                    <option value="all">全部知识库</option>
                    {data.bases.map((base) => (
                      <option key={base.id} value={base.id}>
                        {base.name}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Top K" htmlFor="kb-search-topk" className="lg:w-24">
                  <Select id="kb-search-topk" value={topK} onChange={(event) => setTopK(event.target.value)}>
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
                  disabled={!query.trim() || data.totalChunks === 0 || !data.embeddingModelAvailable}
                >
                  检索
                </Button>
              </div>

              {data.totalChunks === 0 && (
                <Notice tone="info" className="mt-4">
                  当前还没有文档切片，请先在「知识库与文档」标签页添加文档。
                </Notice>
              )}
              {searchError && <Notice tone="err" className="mt-4">{searchError}</Notice>}

              {searchResult && (
                <div className="mt-5">
                  <div className="text-xs text-ink-3">
                    共返回 {searchResult.hits.length} 条结果（Top {searchResult.topK}）
                  </div>
                  {searchResult.hits.length === 0 ? (
                    <Notice tone="neutral" className="mt-2">
                      没有找到与「{searchResult.query}」相关的切片。
                    </Notice>
                  ) : (
                    <ul className="mt-2.5 space-y-2.5">
                      {searchResult.hits.map((hit, index) => (
                        <li key={`${hit.documentId}-${hit.chunkIndex}-${index}`} className="rounded-xl border border-line bg-surface-2/40 px-4 py-3">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-brand-soft text-[11px] font-semibold text-brand">
                              {index + 1}
                            </span>
                            <span className="break-words text-[13.5px] font-semibold text-ink">{hit.title}</span>
                            <Badge tone={hit.score >= 0.6 ? 'ok' : hit.score >= 0.35 ? 'info' : 'neutral'}>
                              相似度 {hit.score.toFixed(4)}
                            </Badge>
                            <span className="text-xs text-ink-3">
                              {hit.baseName} · 切片 #{hit.chunkIndex + 1}
                            </span>
                          </div>
                          <p className="mt-2 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-ink-2">{hit.text}</p>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </Card>
          )}

          <Disclosure title="Embedding 切换、HTTP 接口与存储说明">
            <ul className="list-disc space-y-1.5 pl-4 text-xs">
              <li>已有文档切片时不能更换 Embedding 模型；如需更换，请先删除全部文档。</li>
              <li>网关同时提供 OpenAI 兼容的 <code className="font-mono">POST /v1/embeddings</code> 接口。</li>
              <li>文档正文、切片与向量保存在本机 <code className="font-mono">data/db.json</code>，单篇上限 120,000 字符。</li>
            </ul>
          </Disclosure>
        </div>
      ) : null}

      {/* Create Knowledge Base Modal */}
      <Modal
        open={createBaseOpen}
        onClose={() => {
          if (!creatingBase) setCreateBaseOpen(false)
        }}
        size="md"
        title="新建知识库"
        icon={
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
            <Database className="h-4.5 w-4.5" />
          </span>
        }
        footer={
          <>
            <Button variant="secondary" size="sm" onClick={() => setCreateBaseOpen(false)} disabled={creatingBase}>
              取消
            </Button>
            <Button variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} onClick={() => void createBase()} loading={creatingBase} disabled={!newName.trim()}>
              创建知识库
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <Field label="知识库名称" htmlFor="kb-modal-name" required>
            <Input
              id="kb-modal-name"
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
              placeholder="例如：产品文档 / 研发规范"
              maxLength={80}
              autoFocus
              onKeyDown={(event) => {
                if (event.key === 'Enter') void createBase()
              }}
            />
          </Field>
          <Field label="描述（可选）" htmlFor="kb-modal-desc" hint="帮助 Agent 了解该知识库包含什么内容。">
            <Input
              id="kb-modal-desc"
              value={newDesc}
              onChange={(event) => setNewDesc(event.target.value)}
              placeholder="例如：接口文档、常见问题与发布记录"
              maxLength={200}
            />
          </Field>
        </div>
      </Modal>

      {/* Add Document Modal */}
      <Modal
        open={addDocOpen}
        onClose={() => {
          if (!addingDoc && !readingFile) setAddDocOpen(false)
        }}
        size="lg"
        title={`添加文档 · ${selectedBase?.name || ''}`}
        description="支持粘贴文本，或上传 .docx / .xlsx / .pptx / .pdf / 图片 / Markdown 自动提取正文。"
        icon={
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
            <Layers className="h-4.5 w-4.5" />
          </span>
        }
        footer={
          <>
            <span className="mr-auto text-xs text-ink-3 tabular-nums">
              {formatNumber(docContent.length)} / {formatNumber(MAX_DOC_CHARS)} 字符
            </span>
            <Button variant="secondary" size="sm" onClick={() => setAddDocOpen(false)} disabled={addingDoc || readingFile}>
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={<Plus className="h-4 w-4" />}
              onClick={() => void addDocument()}
              loading={addingDoc}
              disabled={!docContent.trim() || docContent.length > MAX_DOC_CHARS || !data?.embeddingModelAvailable}
            >
              添加到知识库
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-surface-2/60 px-3.5 py-2.5">
            <span className="text-xs text-ink-2">从本地文件导入（8 MB 以内，自动解析或 OCR）</span>
            <div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".docx,.xlsx,.pptx,.pdf,.png,.jpg,.jpeg,.webp,.bmp,.txt,.md,.markdown,.json,.csv,.log,.yml,.yaml,.xml,.html,.htm,text/*"
                className="hidden"
                onChange={(event) => void handlePickFile(event)}
              />
              <Button variant="secondary" size="sm" icon={<Upload className="h-3.5 w-3.5" />} onClick={() => fileInputRef.current?.click()} loading={readingFile}>
                {readingFile ? '解析中…' : '选择文件'}
              </Button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <Field label="标题" htmlFor="kb-doc-title">
              <Input id="kb-doc-title" value={docTitle} onChange={(event) => setDocTitle(event.target.value)} placeholder="默认取文件名或未命名文档" maxLength={200} />
            </Field>
            <Field label="来源文件名（可选）" htmlFor="kb-doc-source">
              <Input id="kb-doc-source" value={docSource} onChange={(event) => setDocSource(event.target.value)} placeholder="例如 handbook.md" maxLength={200} />
            </Field>
          </div>

          <Field label="正文内容" htmlFor="kb-doc-content" required>
            <Textarea
              id="kb-doc-content"
              rows={8}
              value={docContent}
              onChange={(event) => setDocContent(event.target.value)}
              placeholder="粘贴要入库的文本内容…"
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
        title={deleteTarget?.kind === 'base' ? `删除知识库「${deleteTarget.title}」？` : `删除文档「${deleteTarget?.title || ''}」？`}
        message={
          deleteTarget?.kind === 'base'
            ? '将同时删除该知识库下的全部文档与向量切片，此操作不可撤销。'
            : '将同时删除该文档的向量切片，此操作不可撤销。'
        }
        confirmLabel={deleteTarget?.kind === 'base' ? '删除知识库' : '删除文档'}
      />
    </div>
  )
}