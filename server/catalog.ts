import { createRegistry } from '@cherrystudio/provider-registry'
import { bundledCatalog } from '@cherrystudio/provider-registry/data'
import type { Protocol, ProviderPreset, SuggestedModel } from '../shared/types'
import { positiveInt, sanitizeCapabilities, sanitizeInputModalities, sanitizeOutputModalities, sanitizeReasoning } from './modelMeta'

const registry = createRegistry(bundledCatalog as any)

interface PresetDef {
  id: string
  name: string
  protocol: Protocol
  baseUrl: string
  color: string
  description: string
  local?: boolean
  /** Catalog owner keys used to pick suggested models when the provider has no overrides. */
  ownedBy?: string[]
}

/**
 * Curated provider list. Names, docs and model lists come from Cherry Studio's
 * official `@cherrystudio/provider-registry` (the same catalog the desktop app ships),
 * while base URLs are normalized to the endpoint each protocol adapter expects.
 */
const PRESET_DEFS: PresetDef[] = [
  { id: 'openai', name: 'OpenAI', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', color: '#10a37f', description: 'GPT 系列、o 系列与推理模型', ownedBy: ['openai'] },
  { id: 'anthropic', name: 'Anthropic Claude', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', color: '#d97757', description: 'Claude 系列模型', ownedBy: ['anthropic'] },
  { id: 'gemini', name: 'Google Gemini', protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', color: '#4285f4', description: 'Gemini 系列多模态模型', ownedBy: ['google'] },
  { id: 'deepseek', name: 'DeepSeek 深度求索', protocol: 'openai', baseUrl: 'https://api.deepseek.com/v1', color: '#4d6bfe', description: 'DeepSeek 官方 API' },
  { id: 'silicon', name: '硅基流动 SiliconFlow', protocol: 'openai', baseUrl: 'https://api.siliconflow.cn/v1', color: '#7c5cff', description: '一站式开源模型推理平台' },
  { id: 'dashscope', name: '阿里云百炼（通义千问）', protocol: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', color: '#615ced', description: '通义千问 Qwen 及第三方模型' },
  { id: 'zhipu', name: '智谱 AI（GLM）', protocol: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', color: '#3859ff', description: 'GLM 系列模型' },
  { id: 'moonshot', name: '月之暗面 Kimi', protocol: 'openai', baseUrl: 'https://api.moonshot.cn/v1', color: '#1f2937', description: 'Kimi 系列模型' },
  { id: 'minimax', name: 'MiniMax', protocol: 'openai', baseUrl: 'https://api.minimaxi.com/v1', color: '#e2167e', description: 'MiniMax 大模型' },
  { id: 'doubao', name: '火山引擎（豆包）', protocol: 'openai', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', color: '#1664ff', description: '豆包大模型与火山方舟' },
  { id: 'baidu-cloud', name: '百度智能云千帆', protocol: 'openai', baseUrl: 'https://qianfan.baidubce.com/v2', color: '#2932e1', description: '文心 ERNIE 系列模型', ownedBy: ['baidu'] },
  { id: 'stepfun', name: '阶跃星辰 StepFun', protocol: 'openai', baseUrl: 'https://api.stepfun.com/v1', color: '#0ea5a4', description: 'Step 系列模型' },
  { id: 'baichuan', name: '百川智能', protocol: 'openai', baseUrl: 'https://api.baichuan-ai.com/v1', color: '#f97316', description: 'Baichuan 系列模型' },
  { id: 'groq', name: 'Groq', protocol: 'openai', baseUrl: 'https://api.groq.com/openai/v1', color: '#f55036', description: '超高速 LPU 推理' },
  { id: 'mistral', name: 'Mistral AI', protocol: 'openai', baseUrl: 'https://api.mistral.ai/v1', color: '#fa520f', description: 'Mistral 系列模型', ownedBy: ['mistral'] },
  { id: 'openrouter', name: 'OpenRouter', protocol: 'openai', baseUrl: 'https://openrouter.ai/api/v1', color: '#6366f1', description: '一个密钥访问数百个模型' },
  { id: 'grok', name: 'xAI Grok', protocol: 'openai', baseUrl: 'https://api.x.ai/v1', color: '#111827', description: 'Grok 系列模型', ownedBy: ['xai'] },
  { id: 'together', name: 'Together AI', protocol: 'openai', baseUrl: 'https://api.together.xyz/v1', color: '#0f6fff', description: '开源模型托管与推理' },
  { id: 'fireworks', name: 'Fireworks AI', protocol: 'openai', baseUrl: 'https://api.fireworks.ai/inference/v1', color: '#e11d48', description: '高性能开源模型推理' },
  { id: 'perplexity', name: 'Perplexity', protocol: 'openai', baseUrl: 'https://api.perplexity.ai', color: '#20808d', description: '联网搜索增强模型 Sonar', ownedBy: ['perplexity'] },
  { id: 'cerebras', name: 'Cerebras', protocol: 'openai', baseUrl: 'https://api.cerebras.ai/v1', color: '#f26522', description: '晶圆级芯片高速推理' },
  { id: 'nvidia', name: 'NVIDIA NIM', protocol: 'openai', baseUrl: 'https://integrate.api.nvidia.com/v1', color: '#76b900', description: 'NVIDIA 托管推理微服务' },
  { id: 'modelscope', name: '魔搭 ModelScope', protocol: 'openai', baseUrl: 'https://api-inference.modelscope.cn/v1', color: '#624aff', description: '魔搭社区模型推理 API' },
  { id: 'huggingface', name: 'Hugging Face', protocol: 'openai', baseUrl: 'https://router.huggingface.co/v1', color: '#f59e0b', description: 'HF Inference Providers 路由' },
  { id: 'zai', name: 'Z.ai（GLM 国际）', protocol: 'openai', baseUrl: 'https://api.z.ai/api/paas/v4', color: '#2563eb', description: 'Z.ai 开放平台' },
  { id: 'cherryin', name: 'CherryIN', protocol: 'openai', baseUrl: 'https://open.cherryin.net/v1', color: '#e5485b', description: 'Cherry Studio 官方聚合服务' },
  { id: 'aihubmix', name: 'AiHubMix', protocol: 'openai', baseUrl: 'https://aihubmix.com/v1', color: '#4f46e5', description: '聚合模型中转服务' },
  { id: '302ai', name: '302.AI', protocol: 'openai', baseUrl: 'https://api.302.ai/v1', color: '#06b6d4', description: '按量付费的 AI 聚合平台' },
  { id: 'ppio', name: 'PPIO 派欧云', protocol: 'openai', baseUrl: 'https://api.ppinfra.com/v3/openai', color: '#10b981', description: '派欧云模型推理服务' },
  { id: 'ollama', name: 'Ollama（本地）', protocol: 'openai', baseUrl: 'http://localhost:11434/v1', color: '#111827', description: '在本机运行开源模型', local: true },
  { id: 'lmstudio', name: 'LM Studio（本地）', protocol: 'openai', baseUrl: 'http://localhost:1234/v1', color: '#6d28d9', description: 'LM Studio 本地推理服务', local: true },
  { id: 'new-api', name: 'New API（自建网关）', protocol: 'openai', baseUrl: 'http://localhost:3000/v1', color: '#64748b', description: 'New API 中转网关', local: true },
  { id: 'litellm', name: 'LiteLLM（自建网关）', protocol: 'openai', baseUrl: 'http://localhost:4000/v1', color: '#0ea5e9', description: 'LiteLLM Proxy 网关', local: true }
]

const NON_CHAT_CAPABILITIES = new Set([
  'embedding',
  'rerank',
  'image-generation',
  'video-generation',
  'audio-generation',
  'audio-transcript'
])

const BASE_MODEL_EXCLUDE = /(image|audio|realtime|tts|whisper|embed|moderation|transcribe|sora|dall-e|guard|rerank|diffusion|speaker|bevformer|detection|segmentation|parakeet|deplot)/i

/**
 * Catalog records use canonical, dash-normalized ids (e.g. `gpt-5-2`). For a few
 * providers the registry ships no API-id overrides, so restore the dots the real
 * upstream APIs expect (`gpt-5.2`). Providers whose API ids genuinely keep dashes
 * (Anthropic, xAI, Mistral…) are intentionally absent from this table.
 */
const API_ID_RULES: Record<string, Array<[RegExp, string]>> = {
  openai: [[/^(gpt|chatgpt)-(\d+)-(\d+)(?=$|-)/i, '$1-$2.$3']],
  gemini: [[/^gemini-(\d+)-(\d+)(?=$|-)/i, 'gemini-$1.$2']],
  'baidu-cloud': [[/^ernie-(\d+)-(\d+)(?=$|-)/i, 'ernie-$1.$2']]
}

function toApiModelId(presetId: string, modelId: string): string {
  let apiId = modelId
  for (const [pattern, replacement] of API_ID_RULES[presetId] || []) apiId = apiId.replace(pattern, replacement)
  return apiId
}

/** Hand-picked suggestions for providers the bundled catalog has no chat models for. */
const MANUAL_SUGGESTIONS: Record<string, string[]> = {
  baichuan: ['Baichuan4-Turbo', 'Baichuan4-Air', 'Baichuan4', 'Baichuan3-Turbo', 'Baichuan3-Turbo-128k', 'Baichuan2-Turbo-192k'],
  aihubmix: ['gpt-5.2', 'gpt-5.2-mini', 'claude-sonnet-4-5', 'claude-opus-4-5', 'gemini-2.5-pro', 'deepseek-v3.2', 'qwen3-max', 'grok-4'],
  ollama: ['qwen3:8b', 'deepseek-r1:8b', 'llama3.2:3b'],
  lmstudio: []
}

const NON_CHAT_NAME = /(active-speaker|speaker|bevformer|diffusion|deplot|parakeet|canary|whisper|tts|embed|rerank|segmentation|detection|ocr|transcribe|speech|diarization|imagen|flux|recraft|muse-|seedream|jimeng|wanx|wan2)/i

const FLAGSHIP_PATTERNS = [
  /deepseek-(v4|v3[.-]2|r1)/i,
  /gpt-(5|6)/i,
  /claude-(opus|sonnet|fable|mythos)/i,
  /gemini-(3|4)/i,
  /glm-5/i,
  /kimi-(k3|k2)/i,
  /qwen3/i,
  /minimax-m[2-9]/i,
  /grok-[34]/i,
  /llama-[45]/i,
  /mistral-(large|medium)/i,
  /doubao/i,
  /ernie-(5|4[.-]5)/i,
  /step-[345]/i,
  /hunyuan/i,
  /seed/i,
  /sonar/i,
  /codestral|devstral|magistral/i,
  /command-a/i,
  /nova-(pro|premier|sonic)/i,
  /phi-[45]/i,
  /gpt-oss/i
]

const TIER_PENALTY = /(?:^|[/\-_.:])(mini|nano|lite|flash|air|tiny|small|haiku|distill|instant|fast|highspeed|turbo|oss)(?:$|[/\-_.:\d])/i

function versionScore(short: string): number {
  // Only treat a single-digit segment after the major version as a minor version,
  // so size suffixes (`qwen3-235b`, `gemma-4-31b`) never inflate the score.
  const match = /(\d+)(?:[.\-](\d)(?![0-9A-Za-z]))?/.exec(short.replace(/^[^\d]*/, ''))
  if (!match) return 0
  const major = Number(match[1])
  if (!Number.isFinite(major) || major > 9) return 0
  const minor = match[2] ? Number(match[2]) : 0
  return major * 4 + minor * 0.6
}

function rankSuggestion(id: string): number {
  const slash = Math.max(id.lastIndexOf('/'), id.lastIndexOf(':'))
  const short = slash >= 0 ? id.slice(slash + 1) : id
  let score = FLAGSHIP_PATTERNS.some((pattern) => pattern.test(short)) ? 100 : 40
  score += versionScore(short)
  if (NON_CHAT_NAME.test(short)) score -= 80
  if (/preview|exp\b|experimental|beta/i.test(short)) score -= 25
  if (/latest/i.test(short)) score -= 18
  if (/codex|cyber|healthcare/i.test(short)) score -= 16
  if (/thinking|reasoning/i.test(short)) score -= 7
  if (TIER_PENALTY.test(short)) score -= 20
  return score
}

function isChatModel(model: any): boolean {
  if (!model) return false
  const caps: string[] = Array.isArray(model.capabilities) ? model.capabilities : []
  if (caps.some((cap) => NON_CHAT_CAPABILITIES.has(cap))) return false
  const outputs: string[] = Array.isArray(model.outputModalities) ? model.outputModalities : []
  if (outputs.length > 0 && !outputs.includes('text')) return false
  return true
}

function toSuggested(model: any, apiId: string): SuggestedModel {
  const capabilities = sanitizeCapabilities(model?.capabilities)
  const contextWindow = positiveInt(model?.contextWindow)
  const maxOutputTokens = positiveInt(model?.maxOutputTokens)
  const inputModalities = sanitizeInputModalities(model?.inputModalities)
  const outputModalities = sanitizeOutputModalities(model?.outputModalities)
  const reasoning = sanitizeReasoning(model?.reasoning)
  return {
    id: apiId,
    name: model?.name || apiId,
    ...(capabilities ? { capabilities } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
    ...(inputModalities ? { inputModalities } : {}),
    ...(outputModalities ? { outputModalities } : {}),
    ...(reasoning ? { reasoning } : {})
  }
}

/** Look up catalog metadata for a model ID that is not in a preset's suggested list (best effort). */
export function findCatalogModelMeta(modelId: string): SuggestedModel | null {
  const id = String(modelId || '').trim()
  if (!id) return null
  const candidates = new Set<string>([id, id.toLowerCase()])
  const slash = Math.max(id.lastIndexOf('/'), id.lastIndexOf(':'))
  const short = slash >= 0 ? id.slice(slash + 1) : id
  for (const base of [id, short]) {
    candidates.add(base)
    candidates.add(base.toLowerCase())
    candidates.add(base.replace(/\./g, '-').toLowerCase())
  }
  for (const candidate of candidates) {
    try {
      const meta = registry.findModel(candidate) as any
      if (meta) return toSuggested(meta, id)
    } catch {
      // ignore lookup failures and try the next variant
    }
  }
  return null
}

export interface AutoMetadataTarget {
  id: string
  name?: string
  capabilities?: string[]
  contextWindow?: number
  maxOutputTokens?: number
  inputModalities?: string[]
  outputModalities?: string[]
  reasoning?: SuggestedModel['reasoning']
}

/**
 * Fill missing descriptive metadata from the bundled catalog (best effort, never overwrites
 * existing fields). Used when adding/fetching models so known models get parameters immediately
 * without waiting for 「同步全部」. Unknown models (e.g. private/new IDs) are left untouched.
 */
export function fillModelAutoMetadata<T extends AutoMetadataTarget>(target: T, options: { fillName?: boolean } = {}): T {
  const auto = findCatalogModelMeta(target.id)
  if (!auto) return target
  if ((!target.capabilities || target.capabilities.length === 0) && auto.capabilities?.length) {
    target.capabilities = [...auto.capabilities]
  }
  if (!positiveInt(target.contextWindow) && positiveInt(auto.contextWindow)) {
    target.contextWindow = positiveInt(auto.contextWindow)
  }
  if (!positiveInt(target.maxOutputTokens) && positiveInt(auto.maxOutputTokens)) {
    target.maxOutputTokens = positiveInt(auto.maxOutputTokens)
  }
  if ((!target.inputModalities || target.inputModalities.length === 0) && auto.inputModalities?.length) {
    target.inputModalities = [...auto.inputModalities]
  }
  if ((!target.outputModalities || target.outputModalities.length === 0) && auto.outputModalities?.length) {
    target.outputModalities = [...auto.outputModalities]
  }
  if (!target.reasoning && auto.reasoning) {
    target.reasoning = JSON.parse(JSON.stringify(auto.reasoning))
  }
  if (options.fillName && (!target.name || target.name === target.id) && auto.name && auto.name !== target.id) {
    target.name = auto.name
  }
  return target
}

function pickTop(candidates: Array<{ id: string; apiId: string; name: string; rank: number }>, limit: number): Array<{ apiId: string; modelId: string }> {
  const seen = new Set<string>()
  const unique = candidates.filter((item) => {
    if (!item.apiId || seen.has(item.apiId)) return false
    seen.add(item.apiId)
    return true
  })
  unique.sort((a, b) => b.rank - a.rank || a.apiId.length - b.apiId.length || a.apiId.localeCompare(b.apiId))
  return unique.slice(0, limit).map((item) => ({ apiId: item.apiId, modelId: item.id }))
}

function buildSuggestedModels(def: PresetDef): SuggestedModel[] {
  const result: SuggestedModel[] = []

  try {
    const overrides = registry.getOverridesForProvider(def.id) as any[]
    const candidates: Array<{ id: string; apiId: string; name: string; rank: number }> = []
    for (const override of overrides) {
      const meta = registry.findModel(override.modelId) as any
      if (!isChatModel(meta)) continue
      const apiId: string = override.apiModelId || override.modelId
      if (!apiId || NON_CHAT_NAME.test(apiId)) continue
      if (meta && NON_CHAT_NAME.test(String(meta.id || ''))) continue
      candidates.push({ id: override.modelId, apiId, name: meta?.name || apiId, rank: rankSuggestion(apiId) })
    }
    for (const picked of pickTop(candidates, 10)) {
      const meta = registry.findModel(picked.modelId) as any
      result.push(toSuggested(meta, picked.apiId))
    }
  } catch {
    // ignore catalog lookup failures
  }

  if (result.length === 0 && def.ownedBy?.length) {
    try {
      const candidates: Array<{ id: string; apiId: string; name: string; rank: number }> = []
      for (const model of registry.listModels() as any[]) {
        if (!def.ownedBy.includes(model.ownedBy)) continue
        if (!isChatModel(model)) continue
        if (BASE_MODEL_EXCLUDE.test(model.id) || NON_CHAT_NAME.test(model.id)) continue
        const apiId = toApiModelId(def.id, model.id)
        candidates.push({ id: model.id, apiId, name: model.name || apiId, rank: rankSuggestion(apiId) })
      }
      for (const picked of pickTop(candidates, 8)) {
        const meta = registry.findModel(picked.modelId) as any
        result.push(toSuggested(meta, picked.apiId))
      }
    } catch {
      // ignore catalog lookup failures
    }
  }

  if (result.length === 0) {
    for (const rawId of MANUAL_SUGGESTIONS[def.id] || []) {
      const apiId = toApiModelId(def.id, rawId)
      if (!result.some((item) => item.id === apiId)) result.push({ id: apiId, name: apiId })
    }
  }

  return result
}

let presetCache: ProviderPreset[] | null = null

export function listPresets(): ProviderPreset[] {
  if (presetCache) return presetCache
  const catalogProviders = new Map<string, any>()
  for (const provider of registry.listProviders() as any[]) catalogProviders.set(provider.id, provider)

  presetCache = PRESET_DEFS.map((def) => {
    const catalogProvider = catalogProviders.get(def.id)
    const site = catalogProvider?.metadata?.website || {}
    return {
      id: def.id,
      name: def.name,
      protocol: def.protocol,
      baseUrl: def.baseUrl,
      color: def.color,
      description: def.description,
      local: def.local,
      website: site.official || site.models || undefined,
      docsUrl: site.docs || undefined,
      apiKeyUrl: site.apiKey || undefined,
      suggestedModels: buildSuggestedModels(def)
    } satisfies ProviderPreset
  })

  return presetCache
}

export function getPreset(id: string | undefined | null): ProviderPreset | undefined {
  if (!id) return undefined
  return listPresets().find((preset) => preset.id === id)
}

export function getCatalogStats() {
  return {
    providers: registry.listProviders().length,
    models: registry.listModels().length
  }
}
