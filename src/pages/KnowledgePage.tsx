import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import {
  BookOpen,
  CircleAlert,
  Database,
  FileText,
  Layers,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload
} from 'lucide-react'
import type { KnowledgeAdminState, KnowledgeBaseView, KnowledgeSearchResult } from '../../shared/types'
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

/**
 * Knowledge base page: embedding model selection, knowledge base & document management,
 * and a retrieval playground. Documents are chunked and embedded server-side; agents query them
 * through the built-in `knowledge_list` / `knowledge_search` MCP tools.
 */
export function KnowledgePage() {
  const { toast } = useToast()
  const [data, setData] = useState<KnowledgeAdminState | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [selectedBaseId, setSelectedBaseId] = useState<string | null>(null)
  const [toggling, setToggling] = useState(false)
  const [changingModel, setChangingModel] = useState(false)
  const [busyId, setBusyId] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null)
  const [deleting, setDeleting] = useState(false)

  // New knowledge base form
  const [newName, setNewName] = useState('')
  const [newDesc, setNewDesc] = useState('')
  const [creatingBase, setCreatingBase] = useState(false)

  // New document form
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

  // Keep selection valid when the selected base disappears or first base is created.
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

  const createBase = async () => {
    const name = newName.trim()
    if (!name || creatingBase) return
    setCreatingBase(true)
    try {
      const res = await api.createKnowledgeBase({ name, description: newDesc.trim() || undefined })
      setData(res)
      const created = res.bases.find((base) => base.name === name)
      if (created) setSelectedBaseId(created.id)
      setNewName('')
      setNewDesc('')
      toast(`已创建知识库「${name}」`)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setCreatingBase(false)
    }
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
        toast(`已解析 ${file.name}（${formatNumber(text.length)} 字符${extracted.ocr ? '，OCR 识别' : ''}），点击「添加到知识库」完成向量化`)
      } else {
        text = await file.text()
        toast(`已读取 ${file.name}（${formatNumber(text.length)} 字符），点击「添加到知识库」完成向量化`)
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
      toast('请粘贴文本或选择文本文件', 'error')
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
      setDocTitle('')
      setDocSource('')
      setDocContent('')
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
      return [{ id: data.embeddingModel, qualified: data.embeddingModel, name: `${data.embeddingModel}（当前不可用）`, providerId: '', providerName: '', protocol: 'openai' as const }, ...list]
    }
    return list
  }, [data])

  return (
    <div>
      <PageHeader
        title="知识库"
        description="上传或粘贴文档，自动切分为片段并调用 Embedding 模型生成向量；本地 Agent 通过 MCP 聚合网关的 knowledge_list / knowledge_search 工具检索，也可直接调用 OpenAI 兼容的 POST /v1/embeddings。"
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
          <div className="text-sm text-ink-2">正在载入知识库状态…</div>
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
              icon={<BookOpen className="h-4 w-4" />}
              title={
                <span className="inline-flex flex-wrap items-center gap-2">
                  知识库服务
                  {data.enabled ? <Badge tone="ok">已启用</Badge> : <Badge tone="neutral">已停用</Badge>}
                </span>
              }
              subtitle="所有知识库共用一个 Embedding 模型；未显式选择时会自动使用首个已启用且名称含 embed 的模型（OpenAI 兼容 /embeddings 或 Gemini 协议，排除 Anthropic 协议）。"
              actions={
                <Switch
                  checked={data.enabled}
                  onChange={(next) => void toggleEnabled(next)}
                  disabled={toggling}
                  size="md"
                  label="启用知识库服务"
                />
              }
            />

            {!data.enabled && (
              <Notice tone="warn" className="mt-4">
                知识库服务已停用：聚合网关不会暴露 knowledge_list / knowledge_search，管理端仍可继续维护文档。
              </Notice>
            )}

            <div className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)]">
              <div className="rounded-xl border border-line bg-surface-2/40 p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-[13px] font-semibold text-ink">Embedding 模型</div>
                  {data.embeddingModelAvailable ? (
                    <Badge tone="ok">可用</Badge>
                  ) : (
                    <Badge tone="warn">未配置或不可用</Badge>
                  )}
                </div>
                <div className="mt-3 flex items-center gap-2">
                  <Select
                    value={data.embeddingModel}
                    onChange={(event) => void changeEmbeddingModel(event.target.value)}
                    disabled={changingModel || data.embeddingModels.length === 0}
                    aria-label="选择 Embedding 模型"
                    wrapperClassName="flex-1 min-w-0"
                  >
                    {!data.embeddingModel && <option value="">未选择（自动检测）</option>}
                    {modelOptions.map((option) => (
                      <option key={option.qualified} value={option.qualified}>
                        {option.name}（{option.providerName} · {option.protocol === 'gemini' ? 'Gemini' : 'OpenAI 兼容'}）
                      </option>
                    ))}
                  </Select>
                  {changingModel && <Spinner className="h-4 w-4 text-brand" />}
                </div>
                <p className="mt-2 text-[11.5px] leading-relaxed text-ink-3">
                  {data.embeddingModels.length === 0
                    ? '当前没有可用的 Embedding 模型：请先在「模型服务」中添加 OpenAI 兼容或 Gemini 协议的供应商，并启用一个 Embedding 模型（例如 text-embedding-3-small、bge-m3 等）。'
                    : data.totalChunks > 0
                      ? '已有文档切片时不能更换 Embedding 模型；如需更换，请先删除全部文档。'
                      : '仅在添加第一篇文档前可自由切换模型。'}
                </p>
              </div>

              <div className="rounded-xl border border-line bg-surface-2/40 p-4">
                <div className="grid grid-cols-3 gap-2.5">
                  <MiniStat icon={<Database className="h-3.5 w-3.5" />} label="知识库" value={formatNumber(data.bases.length)} />
                  <MiniStat icon={<FileText className="h-3.5 w-3.5" />} label="文档" value={formatNumber(data.documents.length)} />
                  <MiniStat icon={<Layers className="h-3.5 w-3.5" />} label="向量切片" value={formatNumber(data.totalChunks)} />
                </div>
                <div className="mt-3 space-y-1.5 text-[11.5px] leading-relaxed text-ink-2">
                  <div className="flex items-start gap-2">
                    <Badge tone={toolsExposed ? 'ok' : 'neutral'} className="mt-0.5 shrink-0">
                      MCP 工具
                    </Badge>
                    <span>
                      {toolsExposed
                        ? 'knowledge_list / knowledge_search 已通过聚合网关 /mcp 暴露给所有具备 MCP 访问权限的密钥。'
                        : data.bases.length === 0
                          ? '创建第一个知识库后，聚合网关会自动暴露 knowledge_list / knowledge_search。'
                          : '知识库服务已停用，工具未暴露。'}
                    </span>
                  </div>
                  <div className="flex items-start gap-2">
                    <Badge tone="info" className="mt-0.5 shrink-0">
                      HTTP 接口
                    </Badge>
                    <span>
                      网关同时提供 <code className="rounded bg-surface-3 px-1 font-mono text-[11px]">POST /v1/embeddings</code>（OpenAI 兼容，使用网关密钥），可供其他应用直接做向量化。
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </Card>

          {/* Bases + documents */}
          <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,0.42fr)_minmax(0,0.58fr)]">
            <Card>
              <SectionTitle icon={<Database className="h-4 w-4" />} title="知识库" subtitle="选择或新建知识库，删除知识库会同时删除其中全部文档与向量切片。" />
              <div className="mt-4 space-y-2.5 rounded-xl border border-line bg-surface-2/40 p-3.5">
                <div className="grid gap-2.5 sm:grid-cols-2">
                  <Field label="名称" htmlFor="kb-new-name">
                    <Input
                      id="kb-new-name"
                      value={newName}
                      onChange={(event) => setNewName(event.target.value)}
                      placeholder="例如：产品文档"
                      maxLength={80}
                    />
                  </Field>
                  <Field label="描述（可选）" htmlFor="kb-new-desc">
                    <Input
                      id="kb-new-desc"
                      value={newDesc}
                      onChange={(event) => setNewDesc(event.target.value)}
                      placeholder="帮助 Agent 了解知识库内容"
                      maxLength={200}
                    />
                  </Field>
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Plus className="h-4 w-4" />}
                  onClick={() => void createBase()}
                  loading={creatingBase}
                  disabled={!newName.trim()}
                >
                  新建知识库
                </Button>
              </div>

              {data.bases.length === 0 ? (
                <EmptyState
                  compact
                  className="mt-4 border-dashed"
                  icon={<Database className="h-5 w-5" />}
                  title="还没有知识库"
                  description="先新建一个知识库，然后粘贴文本或上传文本文件完成向量化。"
                />
              ) : (
                <ul className="mt-4 space-y-2">
                  {data.bases.map((base) => {
                    const active = base.id === selectedBaseId
                    return (
                      <li key={base.id}>
                        <div
                          className={cn(
                            'group flex items-start gap-2 rounded-xl border px-3.5 py-3 transition-all',
                            active
                              ? 'border-brand/35 bg-brand-soft/60 shadow-xs'
                              : 'border-line bg-surface hover:border-line-strong hover:bg-surface-2/60'
                          )}
                        >
                          <button
                            type="button"
                            onClick={() => setSelectedBaseId(base.id)}
                            className="min-w-0 flex-1 text-left"
                            aria-pressed={active}
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className={cn('truncate text-[13.5px] font-semibold', active ? 'text-brand' : 'text-ink')}>{base.name}</span>
                              {active && <Badge tone="brand">当前选中</Badge>}
                            </div>
                            {base.description && <p className="mt-1 line-clamp-2 text-[11.5px] leading-relaxed text-ink-3">{base.description}</p>}
                            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-ink-3">
                              <span>{base.documentCount} 篇文档</span>
                              <span className="opacity-50">·</span>
                              <span>{base.chunkCount} 个切片</span>
                              <span className="opacity-50">·</span>
                              <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[10.5px]">{base.id}</code>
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

            <Card>
              {selectedBase ? (
                <>
                  <SectionTitle
                    icon={<FileText className="h-4 w-4" />}
                    title={selectedBase.name}
                    subtitle={selectedBase.description || `ID：${selectedBase.id} · ${selectedBase.documentCount} 篇文档 · ${selectedBase.chunkCount} 个切片`}
                  />

                  <div className="mt-4 space-y-3 rounded-xl border border-line bg-surface-2/40 p-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="text-[13px] font-semibold text-ink">添加文档</div>
                      <div className="flex items-center gap-2">
                        <input
                          ref={fileInputRef}
                          type="file"
                          accept=".docx,.xlsx,.pptx,.pdf,.png,.jpg,.jpeg,.webp,.bmp,.txt,.md,.markdown,.json,.csv,.log,.yml,.yaml,.xml,.html,.htm,text/*"
                          className="hidden"
                          onChange={(event) => void handlePickFile(event)}
                        />
                        <Button
                          variant="secondary"
                          size="sm"
                          icon={<Upload className="h-3.5 w-3.5" />}
                          onClick={() => fileInputRef.current?.click()}
                          loading={readingFile}
                        >
                          {readingFile ? '解析中…' : '读取文档 / 图片'}
                        </Button>
                      </div>
                    </div>
                    <div className="grid gap-2.5 sm:grid-cols-2">
                      <Field label="标题" htmlFor="kb-doc-title">
                        <Input
                          id="kb-doc-title"
                          value={docTitle}
                          onChange={(event) => setDocTitle(event.target.value)}
                          placeholder="默认取文件名或「未命名文档」"
                          maxLength={200}
                        />
                      </Field>
                      <Field label="来源文件名（可选）" htmlFor="kb-doc-source">
                        <Input
                          id="kb-doc-source"
                          value={docSource}
                          onChange={(event) => setDocSource(event.target.value)}
                          placeholder="例如 handbook.md"
                          maxLength={200}
                        />
                      </Field>
                    </div>
                    <Field
                      label="正文内容"
                      htmlFor="kb-doc-content"
                      hint={`粘贴文本或点击「读取文档 / 图片」载入 .docx / .xlsx / .pptx / .html（服务端提取正文）、.pdf（文本层或 OCR）与 .png / .jpg / .webp / .bmp（OCR）及 .txt / .md / .json 等文本文件；单篇上限 ${formatNumber(MAX_DOC_CHARS)} 字符，当前 ${formatNumber(docContent.length)} 字符。`}
                    >
                      <Textarea
                        id="kb-doc-content"
                        rows={6}
                        value={docContent}
                        onChange={(event) => setDocContent(event.target.value)}
                        placeholder="把要入库的文本粘贴到这里，例如产品说明、团队规范、常见问题……"
                      />
                    </Field>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="primary"
                        size="sm"
                        icon={<Plus className="h-4 w-4" />}
                        onClick={() => void addDocument()}
                        loading={addingDoc}
                        disabled={!docContent.trim() || docContent.length > MAX_DOC_CHARS || !data.embeddingModelAvailable}
                      >
                        添加到知识库
                      </Button>
                      {!data.embeddingModelAvailable && (
                        <span className="text-[11.5px] text-warn">请先配置可用的 Embedding 模型，才能完成向量化。</span>
                      )}
                      {docContent && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setDocContent('')
                            setDocSource('')
                          }}
                        >
                          清空内容
                        </Button>
                      )}
                    </div>
                  </div>

                  <div className="mt-4">
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-[13px] font-semibold text-ink">已入库文档（{selectedDocs.length}）</div>
                      {selectedDocs.length > 0 && <span className="text-[11px] text-ink-3">删除文档会同时删除其向量切片</span>}
                    </div>
                    {selectedDocs.length === 0 ? (
                      <EmptyState
                        compact
                        className="mt-2 border-dashed"
                        icon={<FileText className="h-5 w-5" />}
                        title="这个知识库还没有文档"
                        description="在上方粘贴文本或读取文档 / 图片，点击「添加到知识库」即可切分并向量化。"
                      />
                    ) : (
                      <ul className="mt-2 divide-y divide-line overflow-hidden rounded-xl border border-line">
                        {selectedDocs.map((doc) => (
                          <li key={doc.id} className="flex items-start gap-2 px-3.5 py-2.5">
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="break-words text-[13px] font-medium text-ink">{doc.title}</span>
                                {doc.sourceName && (
                                  <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[10.5px] text-ink-3">{doc.sourceName}</code>
                                )}
                              </div>
                              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-ink-3">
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
                  </div>
                </>
              ) : (
                <EmptyState
                  className="border-0 bg-transparent py-10"
                  icon={<FileText className="h-6 w-6" />}
                  title="选择或新建一个知识库"
                  description="左侧新建知识库后，即可在这里添加文档、查看切片数量并删除文档。"
                />
              )}
            </Card>
          </div>

          {/* Retrieval playground */}
          <Card>
            <SectionTitle
              icon={<Search className="h-4 w-4" />}
              title="检索测试"
              subtitle="用当前 Embedding 模型把问题向量化，在所选知识库的切片中按余弦相似度返回最相关片段，与 Agent 调用 knowledge_search 的检索结果一致。"
            />
            <div className="mt-4 flex flex-col gap-2.5 lg:flex-row lg:items-end">
              <Field label="检索问题" htmlFor="kb-search-query" className="min-w-0 flex-1">
                <Input
                  id="kb-search-query"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void runSearch()
                  }}
                  placeholder="例如：苹果手机发布了什么新功能？"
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
              <Field label="Top K" htmlFor="kb-search-topk" className="lg:w-28">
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
                className="lg:mb-0"
              >
                检索
              </Button>
            </div>

            {data.totalChunks === 0 && (
              <Notice tone="info" className="mt-4">
                知识库中还没有文档切片，添加文档后即可进行检索测试。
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
                  在「{searchBaseId === 'all' ? '全部知识库' : data.bases.find((base) => base.id === searchBaseId)?.name || '所选知识库'}」中检索「{searchResult.query}」，返回 {searchResult.hits.length} 条结果（Top {searchResult.topK}）
                </div>
                {searchResult.hits.length === 0 ? (
                  <Notice tone="neutral" className="mt-2">
                    没有找到与「{searchResult.query}」相关的片段。
                  </Notice>
                ) : (
                  <ul className="mt-2 space-y-2.5">
                    {searchResult.hits.map((hit, index) => (
                      <li key={`${hit.documentId}-${hit.chunkIndex}-${index}`} className="rounded-xl border border-line bg-surface-2/40 px-3.5 py-3">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-brand-soft text-[11px] font-semibold text-brand">
                            {index + 1}
                          </span>
                          <span className="break-words text-[13px] font-semibold text-ink">{hit.title}</span>
                          <Badge tone={hit.score >= 0.6 ? 'ok' : hit.score >= 0.35 ? 'info' : 'neutral'}>相似度 {hit.score.toFixed(4)}</Badge>
                          <span className="text-[11px] text-ink-3">
                            {hit.baseName} · 切片 #{hit.chunkIndex + 1}
                          </span>
                        </div>
                        <p className="mt-1.5 whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-ink-2">{hit.text}</p>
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
              文档正文、切片与向量以明文保存在本机 data/db.json，请勿放入不希望落盘的敏感内容。支持 .docx / .xlsx / .pptx / .html 自动提取文本与常见文本格式，单篇上限 120,000 字符；PDF 二进制文档需先转换为文本后再入库。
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
        title={deleteTarget?.kind === 'base' ? `删除知识库「${deleteTarget.title}」？` : `删除文档「${deleteTarget?.title || ''}」？`}
        message={
          deleteTarget?.kind === 'base'
            ? '将同时删除该知识库下的全部文档与向量切片，使用该知识库的 Agent 将不再能检索到相关内容。此操作不可撤销。'
            : '将同时删除该文档的向量切片；如果它是知识库中的最后一篇文档，之后即可更换 Embedding 模型。此操作不可撤销。'
        }
        confirmLabel={deleteTarget?.kind === 'base' ? '删除知识库' : '删除文档'}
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