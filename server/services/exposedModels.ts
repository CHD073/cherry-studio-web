/**
 * Exposed models ("对外模型"): the curated list of single real models that clients may call.
 * Only models added here (plus enabled model groups) appear in GET /v1/models and resolve
 * through the gateway; raw real models are never callable directly unless exposed.
 */
import { PUBLIC_MODEL_NAME_PATTERN, PUBLIC_MODEL_NAME_RULE, type ExposedModel, type ExposedModelView, type ExposedModelsState, type GatewayModel, type RealModelOption } from '../../shared/types'
import { newId } from '../security'
import { getState, persist } from '../store'
import { GatewayError } from './llm'
import { listRealModelOptions, resolveRealModel } from './realModels'

export const MAX_EXPOSED_MODELS = 200

function cleanName(value: unknown): string {
  const name = String(value ?? '').trim()
  if (!name) throw new GatewayError('请填写对外模型名称', 400, 'invalid_input')
  if (!PUBLIC_MODEL_NAME_PATTERN.test(name)) {
    throw new GatewayError(`对外模型名称${PUBLIC_MODEL_NAME_RULE}`, 400, 'invalid_input')
  }
  return name
}

function assertNameAvailable(name: string, selfId?: string): void {
  const state = getState()
  if (state.exposedModels.some((item) => item.id !== selfId && item.name === name)) {
    throw new GatewayError(`对外模型「${name}」已存在，请换一个名称`, 409, 'already_exists')
  }
  // Group names may equal an exposed single model name: the enabled group wins for the plain
  // name and shadows the single model until it is disabled, renamed or deleted.
  if (state.governance.aliases.some((alias) => alias.alias === name)) {
    throw new GatewayError(`名称「${name}」已被模型别名使用，请换一个对外模型名称`, 409, 'already_exists')
  }
}

/** Validate and normalize a real model target (`providerId:modelId`), requiring it to be enabled. */
function normalizeTarget(value: unknown): { target: string; defaultName: string } {
  const raw = String(value ?? '').trim()
  if (!raw) throw new GatewayError('请选择要发布的真实模型', 400, 'invalid_input')
  if (raw.startsWith('group:')) throw new GatewayError('对外模型只能指向真实模型；模型路由组请在「模型路由组」中单独管理', 400, 'invalid_input')
  try {
    const resolved = resolveRealModel(raw)
    return { target: `${resolved.provider.id}:${resolved.model.id}`, defaultName: resolved.model.id }
  } catch (error) {
    throw new GatewayError(`目标模型不可用：${error instanceof Error ? error.message : raw}`, 400, 'model_not_found')
  }
}

function cleanDisplayName(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const text = String(value).trim().slice(0, 80)
  return text || undefined
}

function cleanDescription(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const text = String(value).trim().slice(0, 300)
  return text || undefined
}

// ---------------------------------------------------------------------------
// Lookup helpers (used by gateway / routing)
// ---------------------------------------------------------------------------

export function findExposedModelByName(name: string): ExposedModel | null {
  return getState().exposedModels.find((item) => item.name === name) || null
}

export function findExposedModelByTarget(target: string): ExposedModel | null {
  return getState().exposedModels.find((item) => item.target === target) || null
}

/** Enabled exposed single models that currently resolve to an enabled real model, in gateway shape. */
export function listExposedGatewayModels(): GatewayModel[] {
  const models: GatewayModel[] = []
  for (const entry of getState().exposedModels) {
    if (!entry.enabled) continue
    try {
      const resolved = resolveRealModel(entry.target)
      models.push({
        id: entry.name,
        qualified: entry.name,
        providerId: resolved.provider.id,
        providerName: resolved.provider.name,
        providerColor: resolved.provider.color,
        name: entry.displayName || entry.name,
        capabilities: resolved.model.capabilities,
        contextWindow: resolved.model.contextWindow,
        maxOutputTokens: resolved.model.maxOutputTokens,
        inputModalities: resolved.model.inputModalities,
        outputModalities: resolved.model.outputModalities,
        reasoning: resolved.model.reasoning,
        shared: false,
        kind: 'model'
      })
    } catch {
      // Target provider / model disabled or removed: hidden from the gateway until it recovers.
    }
  }
  return models
}

// ---------------------------------------------------------------------------
// Views / state
// ---------------------------------------------------------------------------

function toView(entry: ExposedModel): ExposedModelView {
  const colon = entry.target.indexOf(':')
  const fallbackProviderId = colon > 0 ? entry.target.slice(0, colon) : entry.target
  const fallbackModelId = colon > 0 ? entry.target.slice(colon + 1) : entry.target
  const base = {
    ...entry,
    providerId: fallbackProviderId,
    providerName: fallbackProviderId,
    modelId: fallbackModelId,
    modelName: fallbackModelId
  }
  try {
    const resolved = resolveRealModel(entry.target)
    return {
      ...base,
      providerId: resolved.provider.id,
      providerName: resolved.provider.name,
      providerColor: resolved.provider.color,
      modelId: resolved.model.id,
      modelName: resolved.model.name,
      capabilities: resolved.model.capabilities,
      contextWindow: resolved.model.contextWindow,
      maxOutputTokens: resolved.model.maxOutputTokens,
      inputModalities: resolved.model.inputModalities,
      outputModalities: resolved.model.outputModalities,
      reasoning: resolved.model.reasoning,
      available: true
    }
  } catch (error) {
    return {
      ...base,
      available: false,
      unavailableReason: error instanceof Error ? error.message : '目标模型不可用'
    }
  }
}

export function buildExposedModelsState(): ExposedModelsState {
  const state = getState()
  const exposedByTarget = new Map<string, ExposedModel>()
  for (const entry of state.exposedModels) {
    if (!exposedByTarget.has(entry.target)) exposedByTarget.set(entry.target, entry)
  }
  const realModels: RealModelOption[] = listRealModelOptions().map((option) => {
    const existing = exposedByTarget.get(option.target)
    return existing ? { ...option, exposedId: existing.id, exposedName: existing.name } : option
  })
  return {
    models: state.exposedModels.map(toView),
    realModels
  }
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

export interface ExposedModelInput {
  target?: unknown
  name?: unknown
  displayName?: unknown
  description?: unknown
  enabled?: unknown
}

export function createExposedModel(input: ExposedModelInput): ExposedModelsState {
  return createExposedModels([input])
}

/**
 * Publish one or more real models atomically: every item is validated before any is stored.
 * `name` defaults to the real model id; colliding defaults must be renamed explicitly.
 */
export function createExposedModels(inputs: ExposedModelInput[]): ExposedModelsState {
  const state = getState()
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new GatewayError('请至少选择一个要添加的真实模型', 400, 'invalid_input')
  }
  if (state.exposedModels.length + inputs.length > MAX_EXPOSED_MODELS) {
    throw new GatewayError(`对外模型数量已达上限（${MAX_EXPOSED_MODELS} 个）`, 400, 'exposed_model_limit_reached')
  }
  const now = new Date().toISOString()
  const pending: ExposedModel[] = []
  const seenNames = new Set<string>()
  const seenTargets = new Set<string>()
  for (const input of inputs) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new GatewayError('对外模型配置格式无效', 400, 'invalid_input')
    }
    const { target, defaultName } = normalizeTarget(input.target)
    const existingByTarget = state.exposedModels.find((item) => item.target === target)
    if (existingByTarget) {
      throw new GatewayError(`该模型已发布为「${existingByTarget.name}」，如需改名请编辑现有条目`, 409, 'already_exists')
    }
    if (seenTargets.has(target)) {
      throw new GatewayError(`同一个模型「${target}」在一次添加中被重复选择`, 400, 'invalid_input')
    }
    const rawName = input.name === undefined || input.name === null || String(input.name).trim() === '' ? defaultName : input.name
    const name = cleanName(rawName)
    if (seenNames.has(name)) {
      throw new GatewayError(`对外模型名称「${name}」重复，请为每个模型设置不同的名称`, 409, 'already_exists')
    }
    // Validate against persisted entries and previously staged items without persisting partial work.
    if (state.exposedModels.some((item) => item.name === name) || pending.some((item) => item.name === name)) {
      throw new GatewayError(`对外模型名称「${name}」已存在，请为「${defaultName}」换一个名称`, 409, 'already_exists')
    }
    if (state.governance.aliases.some((alias) => alias.alias === name)) {
      throw new GatewayError(`名称「${name}」已被模型别名使用，请换一个对外模型名称`, 409, 'already_exists')
    }
    const displayName = cleanDisplayName(input.displayName)
    const description = cleanDescription(input.description)
    pending.push({
      id: newId('exp'),
      name,
      target,
      ...(displayName ? { displayName } : {}),
      ...(description ? { description } : {}),
      enabled: input.enabled !== false,
      createdAt: now,
      updatedAt: now
    })
    seenNames.add(name)
    seenTargets.add(target)
  }
  state.exposedModels.push(...pending)
  persist()
  return buildExposedModelsState()
}

export function updateExposedModel(id: string, input: ExposedModelInput): ExposedModelsState {
  const state = getState()
  const record = state.exposedModels.find((item) => item.id === id)
  if (!record) throw new GatewayError('对外模型不存在', 404, 'not_found')
  if (input.target !== undefined && String(input.target ?? '').trim() !== record.target) {
    throw new GatewayError('不支持修改目标模型，请删除后重新添加', 400, 'invalid_input')
  }
  if (input.name !== undefined) {
    const name = cleanName(input.name)
    assertNameAvailable(name, id)
    record.name = name
  }
  if (input.displayName !== undefined) {
    const displayName = cleanDisplayName(input.displayName)
    if (displayName) record.displayName = displayName
    else delete record.displayName
  }
  if (input.description !== undefined) {
    const description = cleanDescription(input.description)
    if (description) record.description = description
    else delete record.description
  }
  if (input.enabled !== undefined) record.enabled = Boolean(input.enabled)
  record.updatedAt = new Date().toISOString()
  persist()
  return buildExposedModelsState()
}

export function deleteExposedModel(id: string): ExposedModelsState {
  const state = getState()
  const before = state.exposedModels.length
  state.exposedModels = state.exposedModels.filter((item) => item.id !== id)
  if (state.exposedModels.length === before) throw new GatewayError('对外模型不存在', 404, 'not_found')
  persist()
  return buildExposedModelsState()
}

// ---------------------------------------------------------------------------
// Backup import sanitization
// ---------------------------------------------------------------------------

export function sanitizeExposedModels(value: unknown): ExposedModel[] {
  if (!Array.isArray(value)) return []
  const result: ExposedModel[] = []
  const names = new Set<string>()
  const targets = new Set<string>()
  const now = new Date().toISOString()
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const item = raw as Record<string, unknown>
    const name = String(item.name ?? '').trim()
    const target = String(item.target ?? '').trim()
    if (!PUBLIC_MODEL_NAME_PATTERN.test(name) || !target || target.startsWith('group:')) continue
    if (names.has(name) || targets.has(target)) continue
    names.add(name)
    targets.add(target)
    const displayName = cleanDisplayName(item.displayName)
    const description = cleanDescription(item.description)
    result.push({
      id: typeof item.id === 'string' && item.id ? item.id : newId('exp'),
      name,
      target,
      ...(displayName ? { displayName } : {}),
      ...(description ? { description } : {}),
      enabled: item.enabled !== false,
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : now,
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : now
    })
    if (result.length >= MAX_EXPOSED_MODELS) break
  }
  return result
}
