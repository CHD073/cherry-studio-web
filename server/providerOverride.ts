/**
 * Per-model provider rewrite helpers: validation/sanitization, effective provider resolution,
 * and request-level merging of custom headers / body / endpoint path.
 */
import type { ModelConfig, ModelProviderOverride, ProviderConfig } from '../shared/types'
import { classifyModelKind, type ModelKind } from '../shared/modelKind'
import { GatewayError } from './errors'

export interface RequestProvider extends ProviderConfig {
  /** Non-enumerable override attached by applyModelProviderOverride. */
  __override?: ModelProviderOverride
  __kind?: ModelKind
}

const FORBIDDEN_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'upgrade',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer'
])
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const MAX_HEADERS = 50
const MAX_HEADER_NAME = 100
const MAX_HEADER_VALUE = 4000
const MAX_BODY_BYTES = 32 * 1024
const MAX_BODY_KEYS = 100
const MAX_DEPTH = 6

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function sanitizeBodyValue(value: unknown, depth: number): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (depth >= MAX_DEPTH) return undefined
  if (Array.isArray(value)) {
    const items = value
      .slice(0, 200)
      .map((item) => sanitizeBodyValue(item, depth + 1))
      .filter((item) => item !== undefined)
    return items
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [key, item] of Object.entries(value)) {
      if (count >= MAX_BODY_KEYS) break
      if (!key || key.length > 120 || ['__proto__', 'constructor', 'prototype'].includes(key)) continue
      const cleaned = sanitizeBodyValue(item, depth + 1)
      if (cleaned === undefined) continue
      out[key] = cleaned
      count++
    }
    return out
  }
  return undefined
}

export function sanitizeOverrideBody(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) return undefined
  const cleaned = sanitizeBodyValue(value, 0)
  if (!isPlainObject(cleaned)) return undefined
  if (Object.keys(cleaned).length === 0) return undefined
  let serialized = ''
  try {
    serialized = JSON.stringify(cleaned)
  } catch {
    return undefined
  }
  if (serialized.length > MAX_BODY_BYTES) return undefined
  return cleaned
}

function sanitizeHeaderValue(value: unknown, strict: boolean): { ok: boolean; value: string } {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return { ok: false, value: '' }
  let text = String(value)
  if (/[\r\n]/.test(text)) {
    if (strict) return { ok: false, value: '' }
    text = text.replace(/[\r\n]+/g, ' ')
  }
  text = text.trim()
  if (!text || text.length > MAX_HEADER_VALUE) return { ok: false, value: '' }
  return { ok: true, value: text }
}

export function sanitizeOverrideHeaders(input: unknown, strict = false): Record<string, string> | undefined {
  if (!isPlainObject(input)) return undefined
  const out: Record<string, string> = {}
  const seen = new Set<string>()
  let count = 0
  for (const [rawName, rawValue] of Object.entries(input)) {
    const name = String(rawName || '').trim()
    if (!name || name.length > MAX_HEADER_NAME || !HEADER_NAME_RE.test(name)) {
      if (strict) throw new GatewayError(`自定义 Header 名称无效：${name || '(空)'}`, 400, 'invalid_input')
      continue
    }
    const lower = name.toLowerCase()
    if (FORBIDDEN_HEADERS.has(lower)) {
      if (strict) throw new GatewayError(`自定义 Header 不支持 ${name}`, 400, 'invalid_input')
      continue
    }
    if (seen.has(lower)) {
      if (strict) throw new GatewayError(`自定义 Header 名称重复：${name}`, 400, 'invalid_input')
      continue
    }
    const value = sanitizeHeaderValue(rawValue, strict)
    if (!value.ok) {
      if (strict) throw new GatewayError(`自定义 Header「${name}」的值无效（不能为空或包含换行）`, 400, 'invalid_input')
      continue
    }
    if (count >= MAX_HEADERS) {
      if (strict) throw new GatewayError(`自定义 Header 数量不能超过 ${MAX_HEADERS} 个`, 400, 'invalid_input')
      break
    }
    seen.add(lower)
    out[name] = value.value
    count++
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizeProtocol(value: unknown): ModelProviderOverride['protocol'] | undefined {
  return value === 'openai' || value === 'anthropic' || value === 'gemini' ? value : undefined
}

function sanitizeBaseUrl(value: unknown, strict: boolean): string | undefined {
  const raw = typeof value === 'string' ? value.trim().replace(/\/+$/, '') : ''
  if (!raw) return undefined
  try {
    const parsed = new URL(raw)
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('protocol')
  } catch {
    if (strict) throw new GatewayError('API Base URL 格式无效，需以 http:// 或 https:// 开头', 400, 'invalid_input')
    return undefined
  }
  return raw
}

function sanitizeApiPath(value: unknown, strict: boolean): string | undefined {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return undefined
  if (!raw.startsWith('/') || raw.length > 500 || /[\r\n\s]/.test(raw)) {
    if (strict) throw new GatewayError('API 路径需以 / 开头且不能包含空白或换行', 400, 'invalid_input')
    return undefined
  }
  if (raw === '/') {
    if (strict) throw new GatewayError('API 路径不能只有 /', 400, 'invalid_input')
    return undefined
  }
  return raw
}

/** Lenient sanitizer for stored configs / backups / model payloads. Returns undefined when empty. */
export function sanitizeModelProviderOverride(raw: unknown): ModelProviderOverride | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const input = raw as Record<string, unknown>
  const override: ModelProviderOverride = { enabled: input.enabled !== false }
  const protocol = sanitizeProtocol(input.protocol)
  if (protocol) override.protocol = protocol
  const name = typeof input.name === 'string' ? input.name.trim().slice(0, 80) : ''
  if (name) override.name = name
  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim().slice(0, 500) : ''
  if (apiKey) override.apiKey = apiKey
  const baseUrl = sanitizeBaseUrl(input.baseUrl, false)
  if (baseUrl) override.baseUrl = baseUrl
  const apiPath = sanitizeApiPath(input.apiPath, false)
  if (apiPath) override.apiPath = apiPath
  const headers = sanitizeOverrideHeaders(input.headers, false)
  if (headers) override.headers = headers
  const body = sanitizeOverrideBody(input.body)
  if (body) override.body = body
  return override
}

/** Strict validator for admin API updates. `null` clears the override. */
export function validateModelProviderOverride(raw: unknown): ModelProviderOverride | null {
  if (raw === null) return null
  if (!isPlainObject(raw)) throw new GatewayError('providerOverride 必须是对象或 null', 400, 'invalid_input')
  const input = raw as Record<string, unknown>
  const enabled = input.enabled !== false
  const override: ModelProviderOverride = { enabled }
  if (input.protocol !== undefined && input.protocol !== null && input.protocol !== '') {
    const protocol = sanitizeProtocol(input.protocol)
    if (!protocol) throw new GatewayError('重写协议仅支持 openai / anthropic / gemini', 400, 'invalid_input')
    override.protocol = protocol
  }
  if (input.name !== undefined && input.name !== null) {
    if (typeof input.name !== 'string') throw new GatewayError('重写名称必须是字符串', 400, 'invalid_input')
    const name = input.name.trim()
    if (name.length > 80) throw new GatewayError('重写名称不能超过 80 个字符', 400, 'invalid_input')
    if (name) override.name = name
  }
  if (input.apiKey !== undefined && input.apiKey !== null) {
    if (typeof input.apiKey !== 'string') throw new GatewayError('重写 API Key 必须是字符串', 400, 'invalid_input')
    const apiKey = input.apiKey.trim()
    if (apiKey.length > 500) throw new GatewayError('重写 API Key 过长', 400, 'invalid_input')
    if (apiKey) override.apiKey = apiKey
  }
  if (input.baseUrl !== undefined && input.baseUrl !== null) {
    if (typeof input.baseUrl !== 'string') throw new GatewayError('重写 API Base URL 必须是字符串', 400, 'invalid_input')
    const baseUrl = sanitizeBaseUrl(input.baseUrl, true)
    if (baseUrl) override.baseUrl = baseUrl
  }
  if (input.apiPath !== undefined && input.apiPath !== null) {
    if (typeof input.apiPath !== 'string') throw new GatewayError('重写 API 路径必须是字符串', 400, 'invalid_input')
    const apiPath = sanitizeApiPath(input.apiPath, true)
    if (apiPath) override.apiPath = apiPath
  }
  if (input.headers !== undefined && input.headers !== null) {
    const headers = sanitizeOverrideHeaders(input.headers, true)
    if (headers) override.headers = headers
  }
  if (input.body !== undefined && input.body !== null) {
    if (!isPlainObject(input.body)) throw new GatewayError('自定义 Body 必须是 JSON 对象', 400, 'invalid_input')
    let serialized = ''
    try {
      serialized = JSON.stringify(input.body)
    } catch {
      throw new GatewayError('自定义 Body 无法序列化为 JSON', 400, 'invalid_input')
    }
    if (serialized.length > MAX_BODY_BYTES) throw new GatewayError('自定义 Body 过大（上限 32 KB）', 400, 'invalid_input')
    const body = sanitizeOverrideBody(input.body)
    if (body) override.body = body
  }
  return override
}

// ---------------------------------------------------------------------------
// Runtime application
// ---------------------------------------------------------------------------

export function getProviderOverride(provider: ProviderConfig): ModelProviderOverride | undefined {
  return (provider as RequestProvider).__override
}

export function getProviderModelKind(provider: ProviderConfig): ModelKind {
  return (provider as RequestProvider).__kind || 'chat'
}

/**
 * Return the parent provider with per-model override applied (protocol / baseUrl / apiKey / name).
 * The override and inferred kind are attached as non-enumerable properties for header/body/path
 * merging helpers. Returns the original provider when no enabled override exists.
 */
export function applyModelProviderOverride(provider: ProviderConfig, modelId: string): ProviderConfig {
  if ((provider as RequestProvider).__override !== undefined || (provider as RequestProvider).__kind !== undefined) return provider
  const model: ModelConfig | undefined = (provider.models || []).find((item) => item.id === modelId)
  const override = model?.providerOverride?.enabled ? model.providerOverride : undefined
  if (!override) return provider
  const effective: RequestProvider = {
    ...provider,
    protocol: override.protocol || provider.protocol,
    baseUrl: override.baseUrl || provider.baseUrl,
    apiKey: override.apiKey ? override.apiKey : provider.apiKey,
    name: override.name || provider.name
  }
  Object.defineProperty(effective, '__override', { value: override, enumerable: false, configurable: true })
  Object.defineProperty(effective, '__kind', { value: classifyModelKind(model), enumerable: false, configurable: true })
  return effective
}

function headerTokenPresent(names: Map<string, string>, target: string): boolean {
  return [...names.values()].some((name) => name.toLowerCase() === target.toLowerCase())
}

/** Merge custom headers over base headers (case-insensitive replacement). */
export function mergeOverrideHeaders(base: Record<string, string>, provider: ProviderConfig): Record<string, string> {
  const override = getProviderOverride(provider)
  if (!override?.headers) return base
  const merged: Record<string, string> = { ...base }
  for (const [name, value] of Object.entries(override.headers)) {
    const lower = name.toLowerCase()
    for (const existing of Object.keys(merged)) {
      if (existing.toLowerCase() === lower) delete merged[existing]
    }
    merged[name] = value
  }
  return merged
}

function isPlainRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function deepMergePlain(base: Record<string, any>, extra: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...base }
  for (const [key, value] of Object.entries(extra)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    const current = out[key]
    if (isPlainRecord(current) && isPlainRecord(value)) out[key] = deepMergePlain(current, value)
    else out[key] = value
  }
  return out
}

/** Deep-merge custom body over a JSON payload. `model` (when present in base) is always preserved. */
export function mergeOverrideBody<T extends Record<string, any>>(payload: T, provider: ProviderConfig, keepModel = true): T {
  const override = getProviderOverride(provider)
  if (!override?.body) return payload
  const merged = deepMergePlain(payload || {}, override.body as Record<string, any>)
  if (keepModel && payload && 'model' in payload) merged.model = payload.model
  return merged as T
}

function stripEndpointSuffix(baseUrl: string): string {
  let base = String(baseUrl || '').trim().replace(/\/+$/, '')
  const suffixes = [
    '/chat/completions',
    '/v1/messages',
    '/messages',
    '/embeddings',
    '/images/generations',
    '/audio/speech',
    '/audio/transcriptions',
    '/rerank',
    '/models'
  ]
  for (const suffix of suffixes) {
    if (base.endsWith(suffix)) {
      base = base.slice(0, -suffix.length)
      break
    }
  }
  return base.replace(/\/+$/, '')
}

/**
 * Resolve the endpoint URL for an upstream call, honoring the per-model `apiPath` override.
 * `{model}` and `{action}` placeholders in the custom path are substituted when supplied.
 */
export function resolveOverrideUrl(
  defaultUrl: string,
  provider: ProviderConfig,
  context: { modelId?: string; action?: string } = {}
): string {
  const override = getProviderOverride(provider)
  const apiPath = override?.apiPath?.trim()
  if (!apiPath) return defaultUrl
  const base = stripEndpointSuffix(provider.baseUrl || '')
  let path = apiPath
  if (context.modelId !== undefined) path = path.replace(/\{model\}/g, context.modelId.replace(/^models\//, ''))
  if (context.action !== undefined) path = path.replace(/\{action\}/g, context.action)
  return `${base}${path.startsWith('/') ? path : `/${path}`}`
}

/** Append custom body scalar fields to multipart form data (nested values are JSON-encoded). */
export function appendOverrideFormFields(form: FormData, provider: ProviderConfig): void {
  const override = getProviderOverride(provider)
  if (!override?.body) return
  for (const [key, value] of Object.entries(override.body)) {
    if (value === null || value === undefined) continue
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') form.append(key, String(value))
    else {
      try {
        form.append(key, JSON.stringify(value))
      } catch {
        // ignore non-serializable values (already sanitized on input)
      }
    }
  }
}
