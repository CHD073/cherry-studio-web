/**
 * Helpers for descriptive model metadata (max output tokens, input / output modalities,
 * capabilities and reasoning levels) plus the gateway's default `max_tokens` fill-in.
 * Kept dependency-free so store, backup, catalog, Cherry Cloud sync and routing can share it.
 */
import type {
  InputModality,
  ModelConfig,
  ModelManualField,
  ModelReasoning,
  ModelReasoningControl,
  OutputModality
} from '../shared/types'
import { classifyModelKind, inferredModelKindMetadata } from '../shared/modelKind'

export const INPUT_MODALITIES: readonly InputModality[] = ['text', 'image', 'audio', 'video']
export const OUTPUT_MODALITIES: readonly OutputModality[] = ['text', 'image', 'audio', 'video', 'vector']
export const MANUAL_MODEL_FIELDS: readonly ModelManualField[] = [
  'name',
  'contextWindow',
  'maxOutputTokens',
  'capabilities',
  'inputModalities',
  'outputModalities',
  'reasoning'
]
export const MAX_MODEL_TOKENS = 100_000_000

export function positiveInt(value: unknown, max = MAX_MODEL_TOKENS): number | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return undefined
  return Math.min(max, Math.floor(n))
}

export function nonNegativeInt(value: unknown, max = MAX_MODEL_TOKENS): number | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return undefined
  return Math.min(max, Math.floor(n))
}

export function sanitizeStringList(
  value: unknown,
  options: { allowed?: readonly string[]; maxItems?: number; maxLength?: number; lowercase?: boolean } = {}
): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const result: string[] = []
  for (const raw of value) {
    if (typeof raw !== 'string') continue
    let text = raw.trim().slice(0, options.maxLength ?? 40)
    if (options.lowercase) text = text.toLowerCase()
    if (!text) continue
    if (options.allowed && !options.allowed.includes(text)) continue
    if (!result.includes(text)) result.push(text)
    if (result.length >= (options.maxItems ?? 20)) break
  }
  return result
}

export function sanitizeCapabilities(value: unknown): string[] | undefined {
  const list = sanitizeStringList(value, { maxItems: 20, maxLength: 40 })
  return list && list.length ? list : undefined
}

export function sanitizeInputModalities(value: unknown): string[] | undefined {
  const list = sanitizeStringList(value, { allowed: INPUT_MODALITIES, maxItems: 8, lowercase: true })
  return list && list.length ? list : undefined
}

export function sanitizeOutputModalities(value: unknown): string[] | undefined {
  const list = sanitizeStringList(value, { allowed: OUTPUT_MODALITIES, maxItems: 8, lowercase: true })
  return list && list.length ? list : undefined
}

function sanitizeReasoningControl(value: unknown): ModelReasoningControl | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, any>
  const kind = raw.kind
  if (kind !== 'toggle' && kind !== 'effort' && kind !== 'budget') return null
  const control: ModelReasoningControl = { kind }
  if (kind === 'effort') {
    const values = sanitizeStringList(raw.values, { maxItems: 12, maxLength: 20, lowercase: true })
    if (values && values.length) control.values = values
    if (typeof raw.default === 'string' && raw.default.trim()) control.default = raw.default.trim().toLowerCase().slice(0, 20)
  } else if (kind === 'budget') {
    const min = nonNegativeInt(raw.min)
    const max = positiveInt(raw.max)
    if (min !== undefined) control.min = min
    if (max !== undefined) control.max = max
  } else if (typeof raw.default === 'boolean') {
    control.default = raw.default
  }
  return control
}

/** Leniently normalize a reasoning metadata object from catalogs, storage or API input. */
export function sanitizeReasoning(value: unknown): ModelReasoning | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, any>
  const reasoning: ModelReasoning = {}
  const efforts = sanitizeStringList(raw.supportedEfforts, { maxItems: 12, maxLength: 20, lowercase: true })
  if (efforts && efforts.length) reasoning.supportedEfforts = efforts
  if (typeof raw.defaultEffort === 'string' && raw.defaultEffort.trim()) {
    const def = raw.defaultEffort.trim().toLowerCase().slice(0, 20)
    if (!reasoning.supportedEfforts || reasoning.supportedEfforts.includes(def)) reasoning.defaultEffort = def
  }
  const limitsRaw = raw.thinkingTokenLimits
  if (limitsRaw && typeof limitsRaw === 'object' && !Array.isArray(limitsRaw)) {
    const limits = limitsRaw as Record<string, any>
    let min = nonNegativeInt(limits.min)
    const max = positiveInt(limits.max)
    if (min !== undefined && max !== undefined && min > max) min = undefined
    if (min !== undefined || max !== undefined) {
      reasoning.thinkingTokenLimits = {
        ...(min !== undefined ? { min } : {}),
        ...(max !== undefined ? { max } : {})
      }
    }
  }
  if (Array.isArray(raw.controls)) {
    const controls = raw.controls.map(sanitizeReasoningControl).filter(Boolean) as ModelReasoningControl[]
    if (controls.length) reasoning.controls = controls
  }
  if (typeof raw.wireDialect === 'string' && raw.wireDialect.trim()) reasoning.wireDialect = raw.wireDialect.trim().slice(0, 40)
  return reasoning
}

export function sanitizeManualFields(value: unknown): ModelManualField[] {
  if (!Array.isArray(value)) return []
  const result: ModelManualField[] = []
  for (const raw of value) {
    if (typeof raw === 'string' && (MANUAL_MODEL_FIELDS as readonly string[]).includes(raw) && !result.includes(raw as ModelManualField)) {
      result.push(raw as ModelManualField)
    }
  }
  return result
}

/** Collect sanitized metadata fields from a stored model record (db.json / backup). */
export function storedModelMeta(raw: any): Partial<ModelConfig> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Partial<ModelConfig> = {}
  const capabilities = sanitizeCapabilities(raw.capabilities)
  if (capabilities) out.capabilities = capabilities
  const contextWindow = positiveInt(raw.contextWindow)
  if (contextWindow) out.contextWindow = contextWindow
  const maxOutputTokens = positiveInt(raw.maxOutputTokens)
  if (maxOutputTokens) out.maxOutputTokens = maxOutputTokens
  const inputModalities = sanitizeInputModalities(raw.inputModalities)
  if (inputModalities) out.inputModalities = inputModalities
  const outputModalities = sanitizeOutputModalities(raw.outputModalities)
  if (outputModalities) out.outputModalities = outputModalities
  const reasoning = sanitizeReasoning(raw.reasoning)
  if (reasoning) out.reasoning = reasoning
  const manualFields = sanitizeManualFields(raw.manualFields)
  if (manualFields.length) out.manualFields = manualFields
  return out
}

/**
 * Fill only missing capability / modality fields for models recognized as non-chat
 * (embeddings, rerank, image generation, speech recognition / synthesis). Existing values are
 * never overwritten, so manual edits and upstream/catalog metadata always win.
 */
export function applyInferredModelMetadata<T extends ModelConfig>(model: T): T {
  const kind = classifyModelKind(model)
  const inferred = inferredModelKindMetadata(kind)
  if (kind === 'chat') return model
  if ((!model.capabilities || model.capabilities.length === 0) && inferred.capabilities?.length) {
    model.capabilities = [...inferred.capabilities]
  }
  if ((!model.inputModalities || model.inputModalities.length === 0) && inferred.inputModalities?.length) {
    model.inputModalities = [...inferred.inputModalities]
  }
  if ((!model.outputModalities || model.outputModalities.length === 0) && inferred.outputModalities?.length) {
    model.outputModalities = [...inferred.outputModalities]
  }
  return model
}

/** Display metadata subset shared by model configs, gateway models and admin options. */
export interface ModelMetaSource {
  contextWindow?: number
  maxOutputTokens?: number
  inputModalities?: string[]
  outputModalities?: string[]
  reasoning?: ModelReasoning
  capabilities?: string[]
}

/**
 * Pick the non-empty display metadata fields for API responses (`/v1/models`): sanitized,
 * empty values omitted so clients only receive values configured in "模型服务".
 */
export function modelMetaPayload(source: ModelMetaSource | null | undefined): Partial<ModelMetaSource> {
  if (!source) return {}
  const payload: Partial<ModelMetaSource> = {}
  const contextWindow = positiveInt(source.contextWindow)
  if (contextWindow) payload.contextWindow = contextWindow
  const maxOutputTokens = positiveInt(source.maxOutputTokens)
  if (maxOutputTokens) payload.maxOutputTokens = maxOutputTokens
  const inputModalities = sanitizeInputModalities(source.inputModalities)
  if (inputModalities) payload.inputModalities = inputModalities
  const outputModalities = sanitizeOutputModalities(source.outputModalities)
  if (outputModalities) payload.outputModalities = outputModalities
  const reasoning = sanitizeReasoning(source.reasoning)
  if (reasoning) payload.reasoning = reasoning
  const capabilities = sanitizeCapabilities(source.capabilities)
  if (capabilities) payload.capabilities = capabilities
  return payload
}

/** True when the request already carries a client-provided output limit. */
export function hasExplicitMaxTokens(body: Record<string, any> | null | undefined): boolean {
  if (!body) return false
  for (const key of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
    const raw = body[key]
    if (raw !== undefined && raw !== null && raw !== '') return true
  }
  return false
}

/**
 * Fill `max_tokens` from the resolved model's `maxOutputTokens` when the client did not provide
 * any output limit. Client-provided limits are never modified; when the model has no metadata
 * the optional `fallback` (used by the Anthropic / Responses conversions) applies.
 */
export function withDefaultMaxTokens<T extends Record<string, any>>(
  body: T,
  model: Pick<ModelConfig, 'maxOutputTokens'> | null | undefined,
  fallback?: number
): T {
  if (hasExplicitMaxTokens(body)) return body
  const limit = positiveInt(model?.maxOutputTokens) ?? positiveInt(fallback)
  if (!limit) return body
  return { ...body, max_tokens: limit }
}
