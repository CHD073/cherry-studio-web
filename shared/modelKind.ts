/**
 * Model kind inference shared by the server (metadata, connectivity probes, knowledge/memory
 * embedding model filters) and the web UI (badges, chat Playground filtering, override hints).
 * Kept dependency-free so Vite and the esbuild server bundle can both import it.
 */
import type { InputModality, OutputModality } from './types'

export type ModelKind = 'chat' | 'embedding' | 'rerank' | 'image' | 'transcription' | 'speech'

export interface ModelKindInput {
  id?: string
  name?: string
  capabilities?: string[] | null
  inputModalities?: string[] | null
  outputModalities?: string[] | null
}

export const MODEL_KIND_LABELS: Record<ModelKind, string> = {
  chat: '对话',
  embedding: '向量嵌入',
  rerank: '重排序',
  image: '图像生成',
  transcription: '语音识别',
  speech: '语音合成'
}

/** Canonical capability tag implied by a non-chat model kind. */
export const MODEL_KIND_CAPABILITY: Partial<Record<ModelKind, string>> = {
  embedding: 'embedding',
  rerank: 'rerank',
  image: 'image-generation',
  transcription: 'audio-transcript',
  speech: 'audio-generation'
}

/** Gateway endpoint most commonly used for each model kind. */
export const MODEL_KIND_ENDPOINT: Record<ModelKind, string> = {
  chat: '/chat/completions',
  embedding: '/embeddings',
  rerank: '/rerank',
  image: '/images/generations',
  transcription: '/audio/transcriptions',
  speech: '/audio/speech'
}

export const MODEL_KIND_ENDPOINTS = MODEL_KIND_ENDPOINT

/** Default API path used by provider override hints/placeholders. */
export const MODEL_KIND_DEFAULT_PATH: Record<ModelKind, string> = {
  chat: '/chat/completions',
  embedding: '/embeddings',
  rerank: '/rerank',
  image: '/images/generations',
  transcription: '/audio/transcriptions',
  speech: '/audio/speech'
}

export interface InferredModelMetadata {
  capabilities?: string[]
  inputModalities?: InputModality[]
  outputModalities?: OutputModality[]
}

const KIND_DEFAULT_META: Record<Exclude<ModelKind, 'chat'>, InferredModelMetadata> = {
  embedding: { capabilities: ['embedding'], inputModalities: ['text'], outputModalities: ['vector'] },
  rerank: { capabilities: ['rerank'], inputModalities: ['text'] },
  image: { capabilities: ['image-generation'], inputModalities: ['text'], outputModalities: ['image'] },
  transcription: { capabilities: ['audio-transcript'], inputModalities: ['audio'], outputModalities: ['text'] },
  speech: { capabilities: ['audio-generation'], inputModalities: ['text'], outputModalities: ['audio'] }
}

const RERANK_RE = /rerank|reranker|reranking|重排|重排序/i
const EMBEDDING_RE = /embed|(?:^|[/_.\-\s])bge-|text2vec|m3e|gte-|jina-embeddings|nomic-embed|(?:^|[/_.\-\s])e5-|向量|嵌入/i
const TRANSCRIPTION_RE =
  /sensevoice|whisper|transcrib|transcription|parakeet|canary|vosk|speech[-_ ]?to[-_ ]?text|(?:^|[/_.\-\s])asr(?:$|[/_.\-\s])|语音识别|语音转写|音频转写/i
const SPEECH_RE = /cosyvoice|fish[-_ ]?speech|(?:^|[/_.\-\s])tts(?:$|[/_.\-\s])|text[-_ ]?to[-_ ]?speech|kokoro|sovits|vocoder|语音合成|语音生成|音频生成/i
const IMAGE_RE =
  /kolors|stable[-_ ]?diffusion|sdxl|(?:^|[/_.\-\s])sd3(?:$|[/_.\-\s])|(?:^|[/_.\-\s])flux(?:$|[/_.\-\s])|seedream|seededit|z-image|(?:^|[/_.\-\s])imagen(?:$|[/_.\-\s])|dall[-_ ]?e|cogview|wanx|wan2|jimeng|midjourney|ideogram|recraft|hidream|moss-image|qwen-image|生图|图像生成|文生图/i

const CHAT_CAPABILITIES = new Set(['function-call', 'reasoning', 'structured-output'])

function normalizeList(list: string[] | null | undefined): string[] {
  return Array.isArray(list) ? list.map((item) => String(item || '').trim().toLowerCase()).filter(Boolean) : []
}

function kindFromCapability(cap: string): ModelKind | null {
  switch (cap) {
    case 'embedding':
    case 'embeddings':
    case 'vector':
      return 'embedding'
    case 'rerank':
    case 'reranker':
    case 'reranking':
      return 'rerank'
    case 'audio-transcript':
    case 'audio-transcription':
    case 'transcription':
    case 'asr':
      return 'transcription'
    case 'audio-generation':
    case 'tts':
    case 'speech':
      return 'speech'
    case 'image-generation':
      return 'image'
    default:
      return null
  }
}

/**
 * Infer what an upstream model is used for. Explicit capability tags win, then strong model ID /
 * display-name patterns, then non-text output modalities. Everything else is treated as chat,
 * which preserves the existing behavior for unknown models.
 */
export function classifyModelKind(input: ModelKindInput | null | undefined): ModelKind {
  if (!input) return 'chat'
  const caps = normalizeList(input.capabilities)
  // Explicit non-chat tags, in a deterministic order (rerank before embedding because ids like
  // `bge-reranker` can look embedding-ish to upstream metadata).
  for (const kind of ['rerank', 'embedding', 'transcription', 'speech', 'image'] as const) {
    if (caps.some((cap) => kindFromCapability(cap) === kind)) return kind
  }
  // Explicit chat-oriented capabilities mean the model is a chat model even if its id contains
  // words like "image" or "speech".
  if (caps.some((cap) => CHAT_CAPABILITIES.has(cap))) return 'chat'

  const text = `${input.id || ''} ${input.name || ''}`
  if (text.trim()) {
    if (RERANK_RE.test(text)) return 'rerank'
    if (EMBEDDING_RE.test(text)) return 'embedding'
    if (TRANSCRIPTION_RE.test(text)) return 'transcription'
    if (SPEECH_RE.test(text)) return 'speech'
    if (IMAGE_RE.test(text)) return 'image'
  }

  const outputs = normalizeList(input.outputModalities)
  if (outputs.length > 0 && !outputs.includes('text')) {
    if (outputs.includes('vector')) return 'embedding'
    if (outputs.includes('image')) return 'image'
    if (outputs.includes('audio')) return 'speech'
  }
  return 'chat'
}

/** Inferred capability / modality defaults for non-chat models (empty for chat). */
export function inferredModelKindMetadata(kind: ModelKind): InferredModelMetadata {
  if (kind === 'chat') return {}
  return KIND_DEFAULT_META[kind]
}

/** True when the model can be used for chat endpoints (/v1/chat/completions, /v1/messages...). */
export function isChatKind(kind: ModelKind): boolean {
  return kind === 'chat'
}
