/**
 * Knowledge base: document chunking, embedding, cosine retrieval and admin state.
 *
 * All knowledge bases share one embedding model (global setting, auto-detected from enabled
 * gateway models when not set). Chunks and their vectors are stored in `data/db.json`.
 */
import type {
  EmbeddingModelOption,
  KnowledgeAdminState,
  KnowledgeBase,
  KnowledgeBaseView,
  KnowledgeChunk,
  KnowledgeDocument,
  KnowledgeSearchHit,
  KnowledgeSearchResult
} from '../../shared/types'
import { classifyModelKind } from '../../shared/modelKind'
import { newId } from '../security'
import { getState, persist } from '../store'
import { listGatewayModels, resolveGatewayModel } from './gateway'
import { createEmbeddings, GatewayError } from './llm'
import { chargeProviderQuota, getProviderQuotaBlock } from './providerQuota'

const MAX_DOC_CHARS = 120_000
const CHUNK_SIZE = 800
const CHUNK_OVERLAP = 150
const EMBED_BATCH_SIZE = 32
const MAX_TOP_K = 10

// ---------------------------------------------------------------------------
// Embedding model selection
// ---------------------------------------------------------------------------

function embeddingOptions(): EmbeddingModelOption[] {
  const providers = new Map(getState().providers.map((provider) => [provider.id, provider]))
  return listGatewayModels()
    .filter((model) => model.providerId !== 'model-group' && model.kind !== 'group')
    .filter((model) => {
      const protocol = providers.get(model.providerId)?.protocol || (model.providerId === 'cherryai-subscription' ? 'cherry-cloud' : 'openai')
      if (protocol !== 'openai' && protocol !== 'gemini') return false
      // Only models that can actually serve an embeddings request are selectable.
      return classifyModelKind(model) === 'embedding'
    })
    .map((model) => ({
      id: model.id,
      qualified: model.qualified,
      name: model.name,
      providerId: model.providerId,
      providerName: model.providerName,
      protocol: providers.get(model.providerId)?.protocol || (model.providerId === 'cherryai-subscription' ? ('cherry-cloud' as const) : ('openai' as const))
    }))
}

function autoDetectEmbeddingModel(options: EmbeddingModelOption[]): string {
  // The option list is already filtered to usable embedding models.
  return options[0]?.qualified || ''
}

/** Explicit setting, or the first usable embedding model when unset / stale with no indexed chunks. */
export function effectiveEmbeddingModel(): string {
  const knowledge = getState().knowledge
  const explicit = (knowledge.embeddingModel || '').trim()
  const options = embeddingOptions()
  if (explicit) {
    const usable = options.some((option) => option.qualified === explicit || option.id === explicit)
    if (usable) return explicit
    // A stored selection that is no longer a usable embedding model (e.g. it was a rerank/chat
    // model before filtering) must not block knowledge/memory when nothing has been indexed yet.
    if (knowledge.chunks.length === 0) return autoDetectEmbeddingModel(options)
    return explicit
  }
  return autoDetectEmbeddingModel(options)
}

function resolveEmbeddingModel(modelRef: string): ReturnType<typeof resolveGatewayModel> {
  if (!modelRef) {
    throw new GatewayError(
      '尚未配置 Embedding 模型：请在「知识库」页选择一个可用的 Embedding 模型（OpenAI 兼容 /embeddings 或 Gemini 协议的供应商）。',
      400,
      'embedding_model_not_configured'
    )
  }
  let resolved: ReturnType<typeof resolveGatewayModel>
  try {
    resolved = resolveGatewayModel(modelRef)
  } catch (error) {
    if (error instanceof GatewayError) {
      throw new GatewayError(`Embedding 模型不可用：${error.message}`, 400, 'embedding_model_not_configured')
    }
    throw error
  }
  if (resolved.provider.protocol === 'anthropic') {
    throw new GatewayError('Anthropic 协议不支持 Embeddings，请为 Embedding 模型选择 OpenAI 兼容或 Gemini 协议的供应商。', 400, 'embeddings_unsupported')
  }
  return resolved
}

/** Embed texts in batches of 32 using the given embedding model reference; throws GatewayError on failure. */
export async function embedTexts(modelRef: string, texts: string[], signal?: AbortSignal): Promise<number[][]> {
  const { provider, model } = resolveEmbeddingModel(modelRef)
  const quotaBlocked = getProviderQuotaBlock(provider.id)
  if (quotaBlocked) throw new GatewayError(quotaBlocked.message, 429, 'provider_quota_exceeded')
  const vectors: number[][] = []
  for (let offset = 0; offset < texts.length; offset += EMBED_BATCH_SIZE) {
    const batch = texts.slice(offset, offset + EMBED_BATCH_SIZE)
    const result = await createEmbeddings(provider, model.id, batch, { signal })
    if (!result.ok) {
      const status = result.status === 429 ? 429 : result.status === 400 || result.status === 422 ? 400 : 502
      throw new GatewayError(`生成向量失败：${result.error || '上游未返回向量'}`, status, 'embedding_failed')
    }
    if (result.usage?.totalTokens) chargeProviderQuota(provider.id, model.id, result.usage.totalTokens)
    for (const item of result.data || []) vectors.push(item.embedding)
  }
  if (vectors.length !== texts.length) {
    throw new GatewayError(`生成向量失败：期望 ${texts.length} 个向量，实际得到 ${vectors.length} 个`, 502, 'embedding_failed')
  }
  const dimension = vectors[0]?.length || 0
  if (dimension === 0 || vectors.some((vector) => vector.length !== dimension)) {
    throw new GatewayError('生成向量失败：上游返回的向量维度不一致或为空', 502, 'embedding_failed')
  }
  return vectors
}

// ---------------------------------------------------------------------------
// Chunking & similarity
// ---------------------------------------------------------------------------

/** Split text into overlapping chunks, preferring paragraph / sentence boundaries when possible. */
export function chunkText(text: string, chunkSize = CHUNK_SIZE, overlap = CHUNK_OVERLAP): string[] {
  const normalized = String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (!normalized) return []
  if (normalized.length <= chunkSize) return [normalized]
  const chunks: string[] = []
  const minEnd = Math.floor(chunkSize * 0.55)
  const separators = ['\n\n', '\n', '。', '！', '？', '；', '. ', '! ', '? ', '; ']
  let start = 0
  while (start < normalized.length) {
    let end = Math.min(normalized.length, start + chunkSize)
    if (end < normalized.length) {
      const searchFrom = start + minEnd
      const windowText = normalized.slice(searchFrom, end)
      let breakOffset = -1
      for (const separator of separators) {
        const index = windowText.lastIndexOf(separator)
        if (index >= 0 && index + separator.length > breakOffset) breakOffset = index + separator.length
      }
      if (breakOffset > 0) end = searchFrom + breakOffset
    }
    const piece = normalized.slice(start, end).trim()
    if (piece) chunks.push(piece)
    if (end >= normalized.length) break
    start = Math.max(end - overlap, start + 1)
  }
  return chunks
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || b.length === 0) return 0
  const length = Math.min(a.length, b.length)
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < length; i++) {
    dot += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  if (normA === 0 || normB === 0) return 0
  return dot / (Math.sqrt(normA) * Math.sqrt(normB))
}

// ---------------------------------------------------------------------------
// Admin state
// ---------------------------------------------------------------------------

export function buildKnowledgeState(): KnowledgeAdminState {
  const state = getState()
  const options = embeddingOptions()
  const docCounts = new Map<string, number>()
  const chunkCounts = new Map<string, number>()
  for (const doc of state.knowledge.documents) docCounts.set(doc.baseId, (docCounts.get(doc.baseId) || 0) + 1)
  for (const chunk of state.knowledge.chunks) chunkCounts.set(chunk.baseId, (chunkCounts.get(chunk.baseId) || 0) + 1)
  const bases: KnowledgeBaseView[] = state.knowledge.bases.map((base) => ({
    ...base,
    documentCount: docCounts.get(base.id) || 0,
    chunkCount: chunkCounts.get(base.id) || 0
  }))
  const effective = effectiveEmbeddingModel()
  return {
    enabled: state.knowledge.enabled,
    embeddingModel: effective,
    embeddingModelAvailable: Boolean(effective) && options.some((option) => option.qualified === effective),
    bases,
    documents: state.knowledge.documents,
    embeddingModels: options,
    totalChunks: state.knowledge.chunks.length
  }
}

/** Whether the knowledge MCP tools should be exposed through the aggregated gateway. */
export function knowledgeToolsAvailable(): boolean {
  const knowledge = getState().knowledge
  return knowledge.enabled && knowledge.bases.length > 0
}

export function updateKnowledgeSettings(input: { enabled?: unknown; embeddingModel?: unknown }): KnowledgeAdminState {
  const knowledge = getState().knowledge
  if (input.enabled !== undefined) knowledge.enabled = Boolean(input.enabled)
  if (input.embeddingModel !== undefined) {
    if (typeof input.embeddingModel !== 'string') throw new GatewayError('embeddingModel 必须是字符串', 400, 'invalid_input')
    const wantedRaw = input.embeddingModel.trim()
    let wanted = wantedRaw
    const current = effectiveEmbeddingModel()
    if (wantedRaw !== current) {
      if (knowledge.chunks.length > 0) {
        throw new GatewayError('知识库中已有文档切片：更换 Embedding 模型前请先删除全部文档，避免新旧向量不可比', 409, 'embedding_model_locked')
      }
      if (wantedRaw) {
        const options = embeddingOptions()
        const option = options.find((item) => item.qualified === wantedRaw) || options.find((item) => item.id === wantedRaw)
        if (!option) {
          throw new GatewayError(
            '所选模型不能用于 Embeddings：仅支持已对外显示、OpenAI 兼容或 Gemini 协议的向量嵌入模型',
            400,
            'embedding_model_unavailable'
          )
        }
        wanted = option.qualified
      }
    }
    knowledge.embeddingModel = wanted
  }
  persist()
  return buildKnowledgeState()
}

// ---------------------------------------------------------------------------
// Bases & documents
// ---------------------------------------------------------------------------

export function createKnowledgeBase(input: { name?: unknown; description?: unknown }): KnowledgeAdminState {
  const knowledge = getState().knowledge
  const name = String(input.name ?? '').trim().slice(0, 80)
  if (!name) throw new GatewayError('请填写知识库名称', 400, 'invalid_input')
  if (knowledge.bases.some((base) => base.name === name)) throw new GatewayError(`知识库「${name}」已存在`, 409, 'already_exists')
  const now = new Date().toISOString()
  const base: KnowledgeBase = {
    id: newId('kb'),
    name,
    ...(typeof input.description === 'string' && input.description.trim() ? { description: input.description.trim().slice(0, 500) } : {}),
    createdAt: now,
    updatedAt: now
  }
  knowledge.bases.push(base)
  persist()
  return buildKnowledgeState()
}

function requireBase(id: string): KnowledgeBase {
  const base = getState().knowledge.bases.find((item) => item.id === id)
  if (!base) throw new GatewayError('知识库不存在', 404, 'not_found')
  return base
}

export function updateKnowledgeBase(id: string, input: { name?: unknown; description?: unknown }): KnowledgeAdminState {
  const base = requireBase(id)
  if (input.name !== undefined) {
    const name = String(input.name ?? '').trim().slice(0, 80)
    if (!name) throw new GatewayError('知识库名称不能为空', 400, 'invalid_input')
    if (getState().knowledge.bases.some((item) => item.id !== id && item.name === name)) {
      throw new GatewayError(`知识库「${name}」已存在`, 409, 'already_exists')
    }
    base.name = name
  }
  if (input.description !== undefined) {
    const description = String(input.description ?? '').trim().slice(0, 500)
    base.description = description || undefined
  }
  base.updatedAt = new Date().toISOString()
  persist()
  return buildKnowledgeState()
}

export function deleteKnowledgeBase(id: string): KnowledgeAdminState {
  requireBase(id)
  const knowledge = getState().knowledge
  knowledge.bases = knowledge.bases.filter((base) => base.id !== id)
  knowledge.documents = knowledge.documents.filter((doc) => doc.baseId !== id)
  knowledge.chunks = knowledge.chunks.filter((chunk) => chunk.baseId !== id)
  persist()
  return buildKnowledgeState()
}

export async function addKnowledgeDocument(
  baseId: string,
  input: { title?: unknown; content?: unknown; sourceName?: unknown },
  signal?: AbortSignal
): Promise<{ document: KnowledgeDocument; state: KnowledgeAdminState }> {
  const base = requireBase(baseId)
  const content = typeof input.content === 'string' ? input.content : ''
  if (!content.trim()) throw new GatewayError('文档内容不能为空', 400, 'invalid_input')
  if (content.length > MAX_DOC_CHARS) {
    throw new GatewayError(`文档过大（${content.length} 字符），单篇上限 ${MAX_DOC_CHARS} 字符`, 400, 'document_too_large')
  }
  const sourceName = typeof input.sourceName === 'string' && input.sourceName.trim() ? input.sourceName.trim().slice(0, 200) : undefined
  const title = (typeof input.title === 'string' && input.title.trim() ? input.title.trim() : sourceName || '未命名文档').slice(0, 200)
  const chunks = chunkText(content)
  if (chunks.length === 0) throw new GatewayError('文档内容不能为空', 400, 'invalid_input')
  const vectors = await embedTexts(effectiveEmbeddingModel(), chunks, signal)
  const knowledge = getState().knowledge
  // The base may have been deleted while embeddings were being generated.
  if (!knowledge.bases.some((item) => item.id === baseId)) throw new GatewayError('知识库不存在', 404, 'not_found')
  const now = new Date().toISOString()
  const document: KnowledgeDocument = {
    id: newId('kdoc'),
    baseId,
    title,
    ...(sourceName ? { sourceName } : {}),
    chars: content.length,
    chunkCount: chunks.length,
    createdAt: now
  }
  const records: KnowledgeChunk[] = chunks.map((text, index) => ({
    id: newId('kchk'),
    baseId,
    docId: document.id,
    index,
    text,
    embedding: vectors[index]
  }))
  knowledge.documents.push(document)
  knowledge.chunks.push(...records)
  base.updatedAt = now
  persist()
  return { document, state: buildKnowledgeState() }
}

export function deleteKnowledgeDocument(docId: string): KnowledgeAdminState {
  const knowledge = getState().knowledge
  const doc = knowledge.documents.find((item) => item.id === docId)
  if (!doc) throw new GatewayError('文档不存在', 404, 'not_found')
  knowledge.documents = knowledge.documents.filter((item) => item.id !== docId)
  knowledge.chunks = knowledge.chunks.filter((chunk) => chunk.docId !== docId)
  persist()
  return buildKnowledgeState()
}

// ---------------------------------------------------------------------------
// Retrieval
// ---------------------------------------------------------------------------

export async function searchKnowledge(
  query: unknown,
  options: { baseId?: unknown; topK?: unknown } = {},
  signal?: AbortSignal
): Promise<KnowledgeSearchResult> {
  const q = String(query ?? '').trim()
  if (!q) throw new GatewayError('缺少检索关键词 query', 400, 'invalid_input')
  if (q.length > 2000) throw new GatewayError('检索关键词过长（上限 2000 字符）', 400, 'invalid_input')
  const state = getState()
  const baseId = typeof options.baseId === 'string' && options.baseId.trim() ? options.baseId.trim() : undefined
  if (baseId && !state.knowledge.bases.some((base) => base.id === baseId)) {
    throw new GatewayError('知识库不存在', 404, 'not_found')
  }
  const requested = Number(options.topK)
  const topK = Number.isFinite(requested) ? Math.max(1, Math.min(MAX_TOP_K, Math.floor(requested))) : 5
  const scopedChunks = state.knowledge.chunks.filter((chunk) => !baseId || chunk.baseId === baseId)
  if (scopedChunks.length === 0) return { query: q, ...(baseId ? { baseId } : {}), topK, hits: [] }

  const model = effectiveEmbeddingModel()
  const [queryVector] = await embedTexts(model, [q], signal)
  const storedDimension = scopedChunks[0]?.embedding?.length || 0
  if (storedDimension === 0 || storedDimension !== queryVector.length) {
    throw new GatewayError(
      `查询向量维度（${queryVector.length}）与知识库切片维度（${storedDimension}）不一致：Embedding 模型可能已变化，请清空文档后重新导入`,
      400,
      'embedding_dimension_mismatch'
    )
  }
  const baseNames = new Map(state.knowledge.bases.map((base) => [base.id, base.name]))
  const docTitles = new Map(state.knowledge.documents.map((doc) => [doc.id, doc.title]))
  const scored = scopedChunks
    .map((chunk) => ({ chunk, score: cosineSimilarity(queryVector, chunk.embedding) }))
    .filter((entry) => Number.isFinite(entry.score))
    .sort((a, b) => b.score - a.score)
  const hits: KnowledgeSearchHit[] = scored.slice(0, topK).map(({ chunk, score }) => ({
    baseId: chunk.baseId,
    baseName: baseNames.get(chunk.baseId) || '未知知识库',
    documentId: chunk.docId,
    title: docTitles.get(chunk.docId) || '未知文档',
    chunkIndex: chunk.index,
    score: Math.round(score * 10000) / 10000,
    text: chunk.text
  }))
  return { query: q, ...(baseId ? { baseId } : {}), topK, hits }
}