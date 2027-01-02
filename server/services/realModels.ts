/**
 * Real model resolution helpers: provider models (including the virtual Cherry Plus provider).
 *
 * Semantics:
 * - `provider.enabled === false` disables the provider completely (neither public nor group-usable).
 * - `model.enabled === true` means the model is publicly displayed (`对外显示`) in `/v1/models`
 *   and directly callable through `/v1/*`.
 * - `model.enabled === false` hides the model from standalone `/v1` exposure, while keeping it
 *   active and usable as a model group member and for direct connectivity tests.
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

/**
 * Real models across enabled providers.
 * When `onlyPublic` is true, returns only models with `model.enabled === true` (`对外显示`).
 */
export function listRealGatewayModels(options: { onlyPublic?: boolean } = {}): GatewayModel[] {
  const onlyPublic = options.onlyPublic === true
  const providers = effectiveProviders()
  const counters = new Map<string, number>()
  for (const provider of providers) {
    if (!provider.enabled) continue
    for (const model of provider.models) {
      if (onlyPublic && !model.enabled) continue
      counters.set(model.id, (counters.get(model.id) || 0) + 1)
    }
  }
  const models: GatewayModel[] = []
  for (const provider of providers) {
    if (!provider.enabled) continue
    for (const model of provider.models) {
      if (onlyPublic && !model.enabled) continue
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
        shared: (counters.get(model.id) || 0) > 1,
        kind: 'model'
      })
    }
  }
  return models
}

/** All real models from enabled providers (including hidden-from-public ones) for group member pickers. */
export function listRealModelOptions(): RealModelOption[] {
  const providers = effectiveProviders()
  const options: RealModelOption[] = []
  for (const provider of providers) {
    if (!provider.enabled) continue
    for (const model of provider.models) {
      options.push({
        target: `${provider.id}:${model.id}`,
        providerId: provider.id,
        providerName: provider.name,
        providerColor: provider.color,
        modelId: model.id,
        modelName: model.name,
        publicDisplay: model.enabled,
        capabilities: model.capabilities,
        contextWindow: model.contextWindow,
        maxOutputTokens: model.maxOutputTokens,
        inputModalities: model.inputModalities,
        outputModalities: model.outputModalities,
        reasoning: model.reasoning
      })
    }
  }
  return options
}

/**
 * Resolve a real model reference (`providerId:modelId` or a plain model id) against enabled
 * providers. No aliases or groups are consulted.
 *
 * When `requirePublic` is true (standalone `/v1` calls), the model must also have `model.enabled === true`
 * (`对外显示`). When false (default, used by model groups), hidden models on enabled providers remain usable.
 */
export function resolveRealModel(
  requested: unknown,
  options: { requirePublic?: boolean } = {}
): { provider: ProviderConfig; model: ModelConfig } {
  const requirePublic = options.requirePublic === true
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
      if (requirePublic && !model.enabled) {
        throw new GatewayError(`模型 ${wanted} 未开启对外显示，请在「模型服务」中开启后再直接调用`, 404, 'model_not_found')
      }
      return { provider: maybeProvider, model }
    }
  }

  for (const provider of providers) {
    if (!provider.enabled) continue
    const model = provider.models.find((m) => m.id === wanted && (!requirePublic || m.enabled))
    if (model) return { provider, model }
  }

  if (requirePublic) {
    const hiddenOnEnabledProvider = providers.some((p) => p.enabled && p.models.some((m) => m.id === wanted && !m.enabled))
    if (hiddenOnEnabledProvider) {
      throw new GatewayError(`模型 ${wanted} 未开启对外显示，请在「模型服务」中开启，或通过「模型路由组」调用`, 404, 'model_not_found')
    }
  }
  const knownOnDisabledProvider = providers.some((p) => !p.enabled && p.models.some((m) => m.id === wanted))
  if (knownOnDisabledProvider) {
    throw new GatewayError(`模型 ${wanted} 所属提供商已被停用`, 404, 'model_not_found')
  }
  throw new GatewayError(`未找到模型 ${wanted}。请确认已在「模型服务」中添加该模型并启用对应提供商。`, 404, 'model_not_found')
}
