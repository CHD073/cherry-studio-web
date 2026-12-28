/**
 * Cross-agent long-term memory: namespaced text records with embedding vectors, semantic search,
 * listing and deletion. Reuses the knowledge base embedding model + vector helpers.
 */
import type {
  MemoryAdminState,
  MemoryRecord,
  MemoryRecordView,
  MemorySearchHit,
  MemorySearchResult
} from '../../shared/types'
import { newId } from '../security'
import { getState, persist } from '../store'
import { GatewayError } from './llm'
import { buildKnowledgeState, cosineSimilarity, effectiveEmbeddingModel, embedTexts } from './knowledge'

const MAX_CONTENT_CHARS = 4000
const MAX_TAGS = 10
const MAX_TAG_CHARS = 50
const MAX_NAMESPACE_CHARS = 60
const MAX_RECORDS = 2000
const MAX_TOP_K = 10
const DEFAULT_NAMESPACE = 'default'

/** Memory MCP tools are exposed whenever the memory service is enabled. */
export function memoryToolsAvailable(): boolean {
  return getState().memory.enabled
}

function normalizeNamespace(value: unknown): string {
  const namespace = String(value ?? '').trim()
  if (!namespace) return DEFAULT_NAMESPACE
  if (namespace.length > MAX_NAMESPACE_CHARS) {
    throw new GatewayError(`namespace 过长（上限 ${MAX_NAMESPACE_CHARS} 字符）`, 400, 'invalid_input')
  }
  return namespace
}

function optionalNamespace(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const namespace = value.trim()
  if (!namespace) return undefined
  if (namespace.length > MAX_NAMESPACE_CHARS) {
    throw new GatewayError(`namespace 过长（上限 ${MAX_NAMESPACE_CHARS} 字符）`, 400, 'invalid_input')
  }
  return namespace
}

function normalizeTags(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new GatewayError('tags 必须是字符串数组', 400, 'invalid_input')
  const tags: string[] = []
  for (const raw of value) {
    if (typeof raw !== 'string') continue
    const tag = raw.trim().slice(0, MAX_TAG_CHARS)
    if (tag && !tags.includes(tag)) tags.push(tag)
    if (tags.length >= MAX_TAGS) break
  }
  return tags
}

function toView(record: MemoryRecord): MemoryRecordView {
  return {
    id: record.id,
    namespace: record.namespace,
    content: record.content,
    tags: record.tags,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  }
}

export function buildMemoryState(): MemoryAdminState {
  const memory = getState().memory
  const knowledgeState = buildKnowledgeState()
  const namespaceMap = new Map<string, { namespace: string; count: number; lastUpdatedAt: string }>()
  for (const record of memory.records) {
    const existing = namespaceMap.get(record.namespace)
    if (existing) {
      existing.count += 1
      if (record.updatedAt > existing.lastUpdatedAt) existing.lastUpdatedAt = record.updatedAt
    } else {
      namespaceMap.set(record.namespace, { namespace: record.namespace, count: 1, lastUpdatedAt: record.updatedAt })
    }
  }
  const records = [...memory.records].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)).map(toView)
  return {
    enabled: memory.enabled,
    total: memory.records.length,
    namespaces: [...namespaceMap.values()].sort((a, b) => b.count - a.count || a.namespace.localeCompare(b.namespace)),
    records,
    embeddingModel: knowledgeState.embeddingModel,
    embeddingModelAvailable: knowledgeState.embeddingModelAvailable,
    embeddingModels: knowledgeState.embeddingModels,
    toolsExposed: memoryToolsAvailable()
  }
}

export function updateMemorySettings(input: { enabled?: unknown }): MemoryAdminState {
  if (input.enabled !== undefined) getState().memory.enabled = Boolean(input.enabled)
  persist()
  return buildMemoryState()
}

export async function addMemory(
  input: { content?: unknown; namespace?: unknown; tags?: unknown; id?: unknown },
  signal?: AbortSignal
): Promise<{ record: MemoryRecordView; state: MemoryAdminState }> {
  const content = typeof input.content === 'string' ? input.content.trim() : ''
  if (!content) throw new GatewayError('记忆内容 content 不能为空', 400, 'invalid_input')
  if (content.length > MAX_CONTENT_CHARS) {
    throw new GatewayError(`记忆内容过长（${content.length} 字符），上限 ${MAX_CONTENT_CHARS} 字符`, 400, 'invalid_input')
  }
  const memory = getState().memory
  const id = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : ''
  const existing = id ? memory.records.find((record) => record.id === id) : undefined
  if (id && !existing) throw new GatewayError('要更新的记忆不存在', 404, 'not_found')
  const namespace = input.namespace !== undefined ? normalizeNamespace(input.namespace) : existing?.namespace || DEFAULT_NAMESPACE
  const tags = input.tags !== undefined ? normalizeTags(input.tags) : existing?.tags || []
  if (!existing && memory.records.length >= MAX_RECORDS) {
    throw new GatewayError(`记忆数量已达上限（${MAX_RECORDS} 条），请先删除部分记忆`, 400, 'memory_limit_reached')
  }
  // Embed outside of any mutation so a failed upstream call leaves state untouched.
  const [vector] = await embedTexts(effectiveEmbeddingModel(), [content], signal)
  const now = new Date().toISOString()
  if (existing) {
    // The record may have been deleted while the embedding request was in flight.
    const live = memory.records.find((record) => record.id === existing.id)
    if (!live) throw new GatewayError('要更新的记忆不存在', 404, 'not_found')
    live.namespace = namespace
    live.content = content
    live.tags = tags
    live.embedding = vector
    live.updatedAt = now
    persist()
    return { record: toView(live), state: buildMemoryState() }
  }
  const record: MemoryRecord = {
    id: newId('mem'),
    namespace,
    content,
    tags,
    embedding: vector,
    createdAt: now,
    updatedAt: now
  }
  memory.records.push(record)
  persist()
  return { record: toView(record), state: buildMemoryState() }
}

export async function searchMemory(
  query: unknown,
  options: { namespace?: unknown; topK?: unknown } = {},
  signal?: AbortSignal
): Promise<MemorySearchResult> {
  const q = String(query ?? '').trim()
  if (!q) throw new GatewayError('缺少检索关键词 query', 400, 'invalid_input')
  if (q.length > 2000) throw new GatewayError('检索关键词过长（上限 2000 字符）', 400, 'invalid_input')
  const namespace = optionalNamespace(options.namespace)
  const requested = Number(options.topK)
  const topK = Number.isFinite(requested) ? Math.max(1, Math.min(MAX_TOP_K, Math.floor(requested))) : 5
  const scoped = getState().memory.records.filter((record) => !namespace || record.namespace === namespace)
  if (scoped.length === 0) return { query: q, ...(namespace ? { namespace } : {}), topK, hits: [] }

  const [queryVector] = await embedTexts(effectiveEmbeddingModel(), [q], signal)
  const dimension = scoped[0]?.embedding?.length || 0
  if (dimension === 0 || dimension !== queryVector.length) {
    throw new GatewayError(
      `查询向量维度（${queryVector.length}）与记忆向量维度（${dimension}）不一致：Embedding 模型可能已变化，请清除旧记忆后重新添加`,
      400,
      'embedding_dimension_mismatch'
    )
  }
  const hits: MemorySearchHit[] = scoped
    .map((record) => ({ record, score: cosineSimilarity(queryVector, record.embedding) }))
    .filter((entry) => Number.isFinite(entry.score))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map(({ record, score }) => ({
      id: record.id,
      namespace: record.namespace,
      content: record.content,
      tags: record.tags,
      score: Math.round(score * 10000) / 10000,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt
    }))
  return { query: q, ...(namespace ? { namespace } : {}), topK, hits }
}

export function listMemory(options: { namespace?: unknown; limit?: unknown } = {}): {
  namespace?: string
  total: number
  memories: MemoryRecordView[]
} {
  const namespace = optionalNamespace(options.namespace)
  const requested = Number(options.limit)
  const limit = Number.isFinite(requested) ? Math.max(1, Math.min(50, Math.floor(requested))) : 20
  const scoped = getState().memory.records.filter((record) => !namespace || record.namespace === namespace)
  const memories = [...scoped].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)).slice(0, limit).map(toView)
  return { ...(namespace ? { namespace } : {}), total: scoped.length, memories }
}

export function deleteMemory(id: unknown): { id: string; remaining: number } {
  const target = String(id ?? '').trim()
  if (!target) throw new GatewayError('缺少记忆 id', 400, 'invalid_input')
  const memory = getState().memory
  const before = memory.records.length
  memory.records = memory.records.filter((record) => record.id !== target)
  if (memory.records.length === before) throw new GatewayError('记忆不存在', 404, 'not_found')
  persist()
  return { id: target, remaining: memory.records.length }
}

export function clearMemoryNamespace(rawNamespace: unknown): MemoryAdminState {
  const namespace = String(rawNamespace ?? '').trim()
  if (!namespace) throw new GatewayError('缺少 namespace', 400, 'invalid_input')
  const memory = getState().memory
  memory.records = memory.records.filter((record) => record.namespace !== namespace)
  persist()
  return buildMemoryState()
}