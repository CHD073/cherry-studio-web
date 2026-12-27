/**
 * Real model resolution helpers: enabled provider models (including the virtual Cherry Plus
 * provider) without alias, model-group or "对外模型" exposure gating. Used internally by the
 * exposure layer, model groups and routing, and by admin pickers that need raw real models.
 */
import type { GatewayModel, ModelConfig, ProviderConfig, RealModelOption } from '../../shared/types'
import { getState } from '../store'
import { getCherryCloudProvider } from './cherryCloud'
import { GatewayError } from './llm'

/** Enabled real providers plus the Cherry Plus virtual provider when signed in and enabled. */
export function effectiveProviders(): ProviderConfig[] {
  const providers = getState().providers
  const cloud = getCherryCloudProvider()
  return cloud ? [...providers, cloud] : providers
}

/** All enabled real models across enabled providers (not filtered by the exposure list). */
export function listRealGatewayModels(): GatewayModel[] {
  const providers = effectiveProviders()
  const counters = new Map<string, number>()
  for (const provider of providers) {
    if (!provider.enabled) continue
    for (const model of provider.models) {
      if (model.enabled) counters.set(model.id, (counters.get(model.id) || 0) + 1)
    }
  }
  const models: GatewayModel[] = []
  for (const provider of providers) {
    if (!provider.enabled) continue
    for (const model of provider.models) {
      if (!model.enabled) continue
      models.push({
        id: model.id,
        qualified: `${provider.id}:${model.id}`,
        providerId: provider.id,
        providerName: provider.name,
        providerColor: provider.color,
        name: model.name,
        capabilities: model.capabilities,
        contextWindow: model.contextWindow,
        maxOutputTokens: model.maxOutputTokens,
        inputModalities: model.inputModalities,
        outputModalities: model.outputModalities,
        reasoning: model.reasoning,
        shared: (counters.get(model.id) || 0) > 1
      })
    }
  }
  return models
}

/** Real models in the shape used by admin pickers (exposed-model modal, group member picker). */
export function listRealModelOptions(): RealModelOption[] {
  return listRealGatewayModels().map((model) => ({
    target: model.qualified,
    providerId: model.providerId,
    providerName: model.providerName,
    providerColor: model.providerColor,
    modelId: model.id,
    modelName: model.name,
    capabilities: model.capabilities,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxOutputTokens,
    inputModalities: model.inputModalities,
    outputModalities: model.outputModalities,
    reasoning: model.reasoning
  }))
}

/**
 * Resolve a real model reference (`providerId:modelId` or a plain model id) against enabled
 * providers. No aliases, groups or exposure list are consulted.
 */
export function resolveRealModel(requested: unknown): { provider: ProviderConfig; model: ModelConfig } {
  if (typeof requested !== 'string' || !requested.trim()) {
    throw new GatewayError('缺少 model 参数', 400, 'invalid_request')
  }
  const wanted = requested.trim()
  const providers = effectiveProviders()

  const colon = wanted.indexOf(':')
  if (colon > 0) {
    const maybeProvider = providers.find((p) => p.id === wanted.slice(0, colon))
    if (maybeProvider) {
      if (!maybeProvider.enabled) throw new GatewayError(`提供商「${maybeProvider.name}」已停用`, 404, 'model_not_found')
      const modelId = wanted.slice(colon + 1)
      const model = maybeProvider.models.find((m) => m.id === modelId)
      if (!model) throw new GatewayError(`提供商「${maybeProvider.name}」未添加模型 ${modelId}`, 404, 'model_not_found')
      if (!model.enabled) throw new GatewayError(`模型 ${wanted} 已停用`, 404, 'model_not_found')
      return { provider: maybeProvider, model }
    }
  }

  for (const provider of providers) {
    if (!provider.enabled) continue
    const model = provider.models.find((m) => m.id === wanted && m.enabled)
    if (model) return { provider, model }
  }

  const knownButDisabled =
    providers.some((p) => p.models.some((m) => m.id === wanted)) || providers.some((p) => !p.enabled && p.models.some((m) => m.id === wanted))
  if (knownButDisabled) {
    throw new GatewayError(`模型 ${wanted} 已停用，或所属提供商已被停用`, 404, 'model_not_found')
  }
  throw new GatewayError(`未找到真实模型 ${wanted}。请确认模型已添加并启用。`, 404, 'model_not_found')
}
