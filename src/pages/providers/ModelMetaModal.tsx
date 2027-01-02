import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Brain, CircleAlert, Eye, EyeOff, Pencil, Plus, RotateCcw, SlidersHorizontal, Trash2, Waypoints } from 'lucide-react'
import type { ModelConfig, ModelMetadataInput, ModelProviderOverride, ModelReasoning, Protocol, ProviderConfig } from '../../../shared/types'
import {
  classifyModelKind,
  MODEL_KIND_DEFAULT_PATH,
  MODEL_KIND_ENDPOINTS,
  MODEL_KIND_LABELS
} from '../../../shared/modelKind'
import { api, errorMessage } from '../../api'
import { cn } from '../../utils'
import {
  INPUT_MODALITY_OPTIONS,
  MANUAL_FIELD_LABELS,
  MODEL_CAPABILITY_OPTIONS,
  OUTPUT_MODALITY_OPTIONS,
  REASONING_EFFORT_OPTIONS,
  capabilityLabel,
  inputModalityLabel,
  outputModalityLabel,
  reasoningEffortLabel
} from '../../modelMeta'
import { Button, Disclosure, Field, Input, Modal, Notice, Select, Switch, Tabs, useToast } from '../../components/ui'

export interface ModelMetaSaveResult {
  provider: ProviderConfig | null
  model: ModelConfig | null
}

interface ModelMetaModalProps {
  providerId: string
  /** Model being edited; null keeps the dialog closed. */
  model: ModelConfig | null
  /** Parent provider (used for override inheritance placeholders / default protocol). */
  parentProvider?: ProviderConfig | null
  /** Cherry Cloud models: manual fields survive re-sync and restore triggers a sync. */
  isCloud?: boolean
  onClose: () => void
  onSaved: (result: ModelMetaSaveResult, message: string) => void
}

type MetaTab = 'general' | 'reasoning' | 'override'
type OverrideProtocol = NonNullable<ModelProviderOverride['protocol']>

interface KeyValueRow {
  key: string
  value: string
}

const OVERRIDE_PROTOCOLS: Array<{ value: OverrideProtocol; label: string }> = [
  { value: 'openai', label: 'OpenAI' },
  { value: 'gemini', label: 'Google' },
  { value: 'anthropic', label: 'Claude' }
]

function protocolLabelOf(protocol: OverrideProtocol): string {
  return protocol === 'openai' ? 'OpenAI 兼容' : protocol === 'gemini' ? 'Google Gemini' : 'Anthropic Claude'
}

function bodyValueToText(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}

function parseBodyValue(raw: string): { ok: true; value: unknown } | { ok: false } {
  const text = raw.trim()
  if (!text) return { ok: true, value: '' }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    // Bare text is accepted as a string; users can quote JSON strings explicitly.
    return { ok: true, value: raw }
  }
}

function parseOptionalPositive(raw: string): number | null | 'invalid' {
  const text = raw.trim()
  if (!text) return null
  const n = Number(text)
  if (!Number.isFinite(n) || n <= 0) return 'invalid'
  return Math.floor(n)
}

function parseOptionalNonNegative(raw: string): number | null | 'invalid' {
  const text = raw.trim()
  if (!text) return null
  const n = Number(text)
  if (!Number.isFinite(n) || n < 0) return 'invalid'
  return Math.floor(n)
}

function sameSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  const left = [...a].sort()
  const right = [...b].sort()
  return left.every((item, index) => item === right[index])
}

function reasoningShape(reasoning?: ModelReasoning | null) {
  if (!reasoning) return null
  return {
    supportedEfforts: reasoning.supportedEfforts && reasoning.supportedEfforts.length > 0 ? [...reasoning.supportedEfforts].sort().join(',') : '',
    defaultEffort: reasoning.defaultEffort || '',
    min: reasoning.thinkingTokenLimits?.min ?? null,
    max: reasoning.thinkingTokenLimits?.max ?? null
  }
}

function sameReasoning(a?: ModelReasoning | null, b?: ModelReasoning | null): boolean {
  const left = reasoningShape(a)
  const right = reasoningShape(b)
  if (!left || !right) return left === right
  return left.supportedEfforts === right.supportedEfforts && left.defaultEffort === right.defaultEffort && left.min === right.min && left.max === right.max
}

function ChipGroup({
  options,
  labels,
  selected,
  onToggle,
  ariaLabel
}: {
  options: string[]
  labels: (value: string) => string
  selected: string[]
  onToggle: (value: string) => void
  ariaLabel: string
}) {
  return (
    <div className="flex flex-wrap gap-1.5" role="group" aria-label={ariaLabel}>
      {options.map((option) => {
        const active = selected.includes(option)
        return (
          <button
            key={option}
            type="button"
            aria-pressed={active}
            onClick={() => onToggle(option)}
            className={cn(
              'rounded-full border px-2.5 py-1 text-xs leading-4 transition-colors',
              active ? 'border-brand/40 bg-brand-soft font-medium text-brand' : 'border-line bg-surface-2 text-ink-2 hover:border-line-strong hover:text-ink'
            )}
          >
            {labels(option)}
          </button>
        )
      })}
    </div>
  )
}

/**
 * Edit descriptive model metadata shared by normal providers and Cherry Cloud:
 * split cleanly into Basic & Capabilities vs. Thinking/Reasoning tabs.
 */
function defaultOverrideProtocol(
  parentProtocol?: Protocol,
  saved?: ModelProviderOverride['protocol']
): OverrideProtocol {
  if (saved) return saved
  return parentProtocol === 'openai' || parentProtocol === 'anthropic' || parentProtocol === 'gemini' ? parentProtocol : 'openai'
}

export function ModelMetaModal({ providerId, model, parentProvider, isCloud = false, onClose, onSaved }: ModelMetaModalProps) {
  const { toast } = useToast()
  const [tab, setTab] = useState<MetaTab>('general')
  const [name, setName] = useState('')
  const [contextWindow, setContextWindow] = useState('')
  const [maxOutputTokens, setMaxOutputTokens] = useState('')
  const [capabilities, setCapabilities] = useState<string[]>([])
  const [inputModalities, setInputModalities] = useState<string[]>([])
  const [outputModalities, setOutputModalities] = useState<string[]>([])
  const [reasoningOn, setReasoningOn] = useState(false)
  const [efforts, setEfforts] = useState<string[]>([])
  const [defaultEffort, setDefaultEffort] = useState('')
  const [budgetMin, setBudgetMin] = useState('')
  const [budgetMax, setBudgetMax] = useState('')
  const [saving, setSaving] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [error, setError] = useState('')

  // Per-model provider override form state.
  const [overrideOn, setOverrideOn] = useState(false)
  const [overrideProtocol, setOverrideProtocol] = useState<OverrideProtocol>('openai')
  const [overrideName, setOverrideName] = useState('')
  const [overrideApiKey, setOverrideApiKey] = useState('')
  const [showOverrideKey, setShowOverrideKey] = useState(false)
  const [overrideBaseUrl, setOverrideBaseUrl] = useState('')
  const [overrideApiPath, setOverrideApiPath] = useState('')
  const [overrideHeaders, setOverrideHeaders] = useState<KeyValueRow[]>([])
  const [overrideBody, setOverrideBody] = useState<KeyValueRow[]>([])
  const [overrideTouched, setOverrideTouched] = useState(false)
  const [overrideRemoved, setOverrideRemoved] = useState(false)

  useEffect(() => {
    if (!model) return
    const po = model.providerOverride
    setTab('general')
    setName(model.name)
    setContextWindow(model.contextWindow ? String(model.contextWindow) : '')
    setMaxOutputTokens(model.maxOutputTokens ? String(model.maxOutputTokens) : '')
    setCapabilities([...(model.capabilities || [])])
    setInputModalities([...(model.inputModalities || [])])
    setOutputModalities([...(model.outputModalities || [])])
    setReasoningOn(Boolean(model.reasoning))
    setEfforts([...(model.reasoning?.supportedEfforts || [])])
    setDefaultEffort(model.reasoning?.defaultEffort || '')
    setBudgetMin(model.reasoning?.thinkingTokenLimits?.min !== undefined ? String(model.reasoning.thinkingTokenLimits.min) : '')
    setBudgetMax(model.reasoning?.thinkingTokenLimits?.max !== undefined ? String(model.reasoning.thinkingTokenLimits.max) : '')
    setOverrideOn(Boolean(po?.enabled))
    setOverrideProtocol(defaultOverrideProtocol(parentProvider?.protocol, po?.protocol))
    setOverrideName(po?.name || '')
    setOverrideApiKey(po?.apiKey || '')
    setShowOverrideKey(false)
    setOverrideBaseUrl(po?.baseUrl || '')
    setOverrideApiPath(po?.apiPath || '')
    setOverrideHeaders(Object.entries(po?.headers || {}).map(([key, value]) => ({ key, value })))
    setOverrideBody(Object.entries(po?.body || {}).map(([key, value]) => ({ key, value: bodyValueToText(value) })))
    setOverrideTouched(false)
    setOverrideRemoved(false)
    setError('')
    setSaving(false)
    setRestoring(false)
  }, [model, parentProvider?.protocol])

  const modelKind = useMemo(() => classifyModelKind(model || {}), [model])
  const hasOverrideConfig = Boolean(model?.providerOverride)
  const defaultApiPath =
    parentProvider?.protocol === 'anthropic' && modelKind === 'chat' ? '/v1/messages' : MODEL_KIND_DEFAULT_PATH[modelKind]
  const defaultPathPlaceholder =
    overrideProtocol === 'anthropic' && modelKind === 'chat'
      ? '/v1/messages'
      : overrideProtocol === 'gemini'
        ? '/v1beta/models/{model}:{action}'
        : defaultApiPath

  const capabilityOptions = useMemo(
    () => Array.from(new Set([...MODEL_CAPABILITY_OPTIONS, ...(model?.capabilities || [])])),
    [model]
  )
  const effortOptions = useMemo(
    () => Array.from(new Set([...REASONING_EFFORT_OPTIONS, ...(model?.reasoning?.supportedEfforts || [])])),
    [model]
  )
  const orderedEfforts = useMemo(() => effortOptions.filter((effort) => efforts.includes(effort)), [effortOptions, efforts])

  const toggle = (list: string[], value: string, setter: (next: string[]) => void) => {
    setter(list.includes(value) ? list.filter((item) => item !== value) : [...list, value])
  }

  const toggleEffort = (value: string) => {
    const next = efforts.includes(value) ? efforts.filter((item) => item !== value) : [...efforts, value]
    setEfforts(next)
    if (defaultEffort && !next.includes(defaultEffort)) setDefaultEffort('')
  }

  const touchOverride = () => {
    setOverrideTouched(true)
    setOverrideRemoved(false)
  }

  const updateHeaderRow = (index: number, patch: Partial<KeyValueRow>) => {
    setOverrideHeaders((prev) => prev.map((row, i) => (i === index ? { ...row, ...patch } : row)))
    touchOverride()
  }

  const updateBodyRow = (index: number, patch: Partial<KeyValueRow>) => {
    setOverrideBody((prev) => prev.map((row, i) => (i === index ? { ...row, ...patch } : row)))
    touchOverride()
  }

  const clearOverride = () => {
    setOverrideOn(false)
    setOverrideProtocol(defaultOverrideProtocol(parentProvider?.protocol))
    setOverrideName('')
    setOverrideApiKey('')
    setShowOverrideKey(false)
    setOverrideBaseUrl('')
    setOverrideApiPath('')
    setOverrideHeaders([])
    setOverrideBody([])
    setOverrideTouched(true)
    setOverrideRemoved(true)
  }

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (!model || saving || restoring) return
    const trimmedName = name.trim() || model.id
    const nextContext = parseOptionalPositive(contextWindow)
    const nextMaxOutput = parseOptionalPositive(maxOutputTokens)
    if (nextContext === 'invalid') {
      setTab('general')
      setError('上下文窗口需为正整数（Token 数），留空表示未知')
      return
    }
    if (nextMaxOutput === 'invalid') {
      setTab('general')
      setError('最大输出需为正整数（Token 数），留空表示不自动填入')
      return
    }
    const nextMin = reasoningOn ? parseOptionalNonNegative(budgetMin) : null
    const nextMax = reasoningOn ? parseOptionalPositive(budgetMax) : null
    if (nextMin === 'invalid' || nextMax === 'invalid') {
      setTab('reasoning')
      setError('思考预算需为数字：下限可为 0，上限须为正整数，留空表示不限制')
      return
    }
    if (nextMin !== null && nextMax !== null && nextMin > nextMax) {
      setTab('reasoning')
      setError('思考预算下限不能大于上限')
      return
    }
    const nextReasoning: ModelReasoning | null = reasoningOn
      ? {
          ...(orderedEfforts.length > 0 ? { supportedEfforts: orderedEfforts } : {}),
          ...(defaultEffort && orderedEfforts.includes(defaultEffort) ? { defaultEffort } : {}),
          ...(nextMin !== null || nextMax !== null
            ? { thinkingTokenLimits: { ...(nextMin !== null ? { min: nextMin } : {}), ...(nextMax !== null ? { max: nextMax } : {}) } }
            : {})
        }
      : null

    const selectedCapabilities = capabilityOptions.filter((item) => capabilities.includes(item))
    const selectedInputs = INPUT_MODALITY_OPTIONS.filter((item) => inputModalities.includes(item))
    const selectedOutputs = OUTPUT_MODALITY_OPTIONS.filter((item) => outputModalities.includes(item))

    // Per-model provider override validation & payload.
    const headerValues: Record<string, string> = {}
    const seenHeaderNames = new Set<string>()
    for (const row of overrideHeaders) {
      const key = row.key.trim()
      const value = row.value.trim()
      if (!key && !value) continue
      if (!key) {
        setTab('override')
        setError('自定义 Header 的名称不能为空')
        return
      }
      if (!value) {
        setTab('override')
        setError(`自定义 Header「${key}」的值不能为空`)
        return
      }
      const lower = key.toLowerCase()
      if (seenHeaderNames.has(lower)) {
        setTab('override')
        setError(`自定义 Header 名称重复：${key}`)
        return
      }
      seenHeaderNames.add(lower)
      headerValues[key] = value
    }
    const bodyValues: Record<string, unknown> = {}
    for (const row of overrideBody) {
      const key = row.key.trim()
      if (!key && !row.value.trim()) continue
      if (!key) {
        setTab('override')
        setError('自定义 Body 的参数名不能为空')
        return
      }
      if (key in bodyValues) {
        setTab('override')
        setError(`自定义 Body 参数重复：${key}`)
        return
      }
      const parsed = parseBodyValue(row.value)
      if (!parsed.ok) {
        setTab('override')
        setError(`自定义 Body 参数「${key}」的值无效`)
        return
      }
      bodyValues[key] = parsed.value
    }

    const payload: {
      modelId: string
      name?: string
      providerOverride?: ModelProviderOverride | null
    } & ModelMetadataInput = { modelId: model.id }
    if (trimmedName !== model.name) payload.name = trimmedName
    if ((model.contextWindow ?? null) !== nextContext) payload.contextWindow = nextContext
    if ((model.maxOutputTokens ?? null) !== nextMaxOutput) payload.maxOutputTokens = nextMaxOutput
    if (!sameSet(model.capabilities || [], selectedCapabilities)) payload.capabilities = selectedCapabilities.length > 0 ? selectedCapabilities : null
    if (!sameSet(model.inputModalities || [], selectedInputs)) payload.inputModalities = selectedInputs.length > 0 ? selectedInputs : null
    if (!sameSet(model.outputModalities || [], selectedOutputs)) payload.outputModalities = selectedOutputs.length > 0 ? selectedOutputs : null
    if (!sameReasoning(model.reasoning, nextReasoning)) payload.reasoning = nextReasoning

    if (overrideTouched || hasOverrideConfig) {
      if (overrideRemoved) {
        payload.providerOverride = null
      } else if (overrideOn || hasOverrideConfig || overrideName.trim() || overrideApiKey.trim() || overrideBaseUrl.trim() || overrideApiPath.trim() || Object.keys(headerValues).length > 0 || Object.keys(bodyValues).length > 0) {
        const override: ModelProviderOverride = { enabled: overrideOn, protocol: overrideProtocol }
        if (overrideName.trim()) override.name = overrideName.trim()
        if (overrideApiKey.trim()) override.apiKey = overrideApiKey.trim()
        if (overrideBaseUrl.trim()) override.baseUrl = overrideBaseUrl.trim()
        if (overrideApiPath.trim()) override.apiPath = overrideApiPath.trim()
        if (Object.keys(headerValues).length > 0) override.headers = headerValues
        if (Object.keys(bodyValues).length > 0) override.body = bodyValues
        payload.providerOverride = override
      } else {
        payload.providerOverride = null
      }
    }

    if (Object.keys(payload).length === 1) {
      onClose()
      return
    }
    setSaving(true)
    setError('')
    try {
      const res = await api.updateModel(providerId, payload)
      onSaved({ provider: res.provider ?? null, model: res.model ?? null }, `模型「${trimmedName}」信息已更新`)
    } catch (err) {
      const message = errorMessage(err)
      setError(message)
      toast(message, 'error')
    } finally {
      setSaving(false)
    }
  }

  const restore = async () => {
    if (!model || saving || restoring) return
    setRestoring(true)
    setError('')
    try {
      const res = await api.updateModel(providerId, { modelId: model.id, restoreAuto: true })
      onSaved(
        { provider: res.provider ?? null, model: res.model ?? null },
        isCloud ? `模型「${model.id}」已重新同步，恢复为账号返回的值` : `模型「${model.id}」已恢复自动获取的值`
      )
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setRestoring(false)
    }
  }

  const manualFields = model?.manualFields || []

  return (
    <Modal
      open={Boolean(model)}
      onClose={() => {
        if (!saving && !restoring) onClose()
      }}
      size="lg"
      title="编辑模型信息"
      description={model ? `模型 ID：${model.id}` : undefined}
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
          <Pencil className="h-4 w-4" />
        </span>
      }
      footer={
        <>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void restore()}
            loading={restoring}
            disabled={saving || restoring || !model}
            icon={<RotateCcw className="h-3.5 w-3.5" />}
            className="mr-auto"
          >
            {isCloud ? '恢复自动值（重新同步）' : '恢复自动值'}
          </Button>
          <Button variant="secondary" size="sm" onClick={onClose} disabled={saving || restoring}>
            取消
          </Button>
          <Button type="submit" form="model-meta-form" variant="primary" size="sm" loading={saving} disabled={restoring || !model}>
            保存修改
          </Button>
        </>
      }
    >
      {model && (
        <form id="model-meta-form" onSubmit={submit} className="space-y-4">
          {isCloud && manualFields.length > 0 && (
            <Notice tone="warn">
              已手动覆盖：{manualFields.map((field) => MANUAL_FIELD_LABELS[field] || field).join('、')}（同步模型时将恢复为自动值）。
            </Notice>
          )}

          <Tabs<MetaTab>
            value={tab}
            onChange={setTab}
            options={[
              { value: 'general', label: '基础与能力', icon: <SlidersHorizontal className="h-3.5 w-3.5" /> },
              { value: 'reasoning', label: '思考与推理', icon: <Brain className="h-3.5 w-3.5" />, dot: reasoningOn },
              { value: 'override', label: '提供商重写', icon: <Waypoints className="h-3.5 w-3.5" />, dot: overrideOn }
            ]}
            extra={
              tab === 'reasoning'
                ? reasoningOn
                  ? '已启用思考标记'
                  : '未标记思考'
                : tab === 'override'
                  ? overrideOn
                    ? '已启用重写'
                    : '继承父提供商'
                  : `用途：${MODEL_KIND_LABELS[modelKind]}`
            }
          />

          {tab === 'general' && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                <Field label="显示名称" htmlFor="mm-name" className="sm:col-span-2">
                  <Input id="mm-name" value={name} onChange={(event) => setName(event.target.value)} placeholder={model.id} maxLength={200} />
                </Field>
                <Field label="上下文窗口（Token）" htmlFor="mm-context">
                  <Input
                    id="mm-context"
                    inputMode="numeric"
                    value={contextWindow}
                    onChange={(event) => setContextWindow(event.target.value)}
                    placeholder="例如 128000"
                    className="font-mono"
                  />
                </Field>
                <Field label="最大输出（Token）" htmlFor="mm-maxout" hint="客户端未传 max_tokens 时自动补全">
                  <Input
                    id="mm-maxout"
                    inputMode="numeric"
                    value={maxOutputTokens}
                    onChange={(event) => setMaxOutputTokens(event.target.value)}
                    placeholder="例如 64000"
                    className="font-mono"
                  />
                </Field>
              </div>

              <div className="space-y-3.5 rounded-xl border border-line bg-surface-2/40 p-4">
                <Field label="输入模态">
                  <ChipGroup
                    ariaLabel="输入能力"
                    options={INPUT_MODALITY_OPTIONS}
                    labels={inputModalityLabel}
                    selected={inputModalities}
                    onToggle={(value) => toggle(inputModalities, value, setInputModalities)}
                  />
                </Field>
                <Field label="输出模态">
                  <ChipGroup
                    ariaLabel="输出能力"
                    options={OUTPUT_MODALITY_OPTIONS}
                    labels={outputModalityLabel}
                    selected={outputModalities}
                    onToggle={(value) => toggle(outputModalities, value, setOutputModalities)}
                  />
                </Field>
                <Field label="功能标签">
                  <ChipGroup
                    ariaLabel="功能标签"
                    options={capabilityOptions}
                    labels={capabilityLabel}
                    selected={capabilities}
                    onToggle={(value) => toggle(capabilities, value, setCapabilities)}
                  />
                </Field>
              </div>

              <Disclosure title="元数据如何生效？">
                这些字段用于展示、能力识别与用途判断（例如知识库只列出向量嵌入模型、连接测试会按{' '}
                <code className="font-mono">{MODEL_KIND_LABELS[modelKind]}</code> 用途调用对应接口），并随{' '}
                <code className="font-mono">/v1/models</code> 返回给客户端；仅在客户端未传 <code className="font-mono">max_tokens</code>{' '}
                时使用「最大输出」自动补全。测试连接接口：<code className="font-mono">{MODEL_KIND_ENDPOINTS[modelKind]}</code>。
              </Disclosure>
            </div>
          )}

          {tab === 'reasoning' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-surface-2/50 p-4">
                <div>
                  <div className="text-[13.5px] font-medium text-ink">标记支持思考（推理）</div>
                  <div className="mt-0.5 text-xs text-ink-3">向客户端声明思考档位与预算区间，不改写请求参数。</div>
                </div>
                <Switch checked={reasoningOn} onChange={setReasoningOn} size="md" label="支持思考" />
              </div>

              {reasoningOn && (
                <div className="space-y-4 rounded-xl border border-line bg-surface-2/30 p-4">
                  <Field label="可选思考档位" hint="不选则仅标记支持思考、不区分档位。">
                    <ChipGroup
                      ariaLabel="可选思考档位"
                      options={effortOptions}
                      labels={reasoningEffortLabel}
                      selected={efforts}
                      onToggle={toggleEffort}
                    />
                  </Field>
                  <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
                    <Field label="默认档位" htmlFor="mm-default-effort">
                      <Select
                        id="mm-default-effort"
                        value={orderedEfforts.includes(defaultEffort) ? defaultEffort : ''}
                        onChange={(event) => setDefaultEffort(event.target.value)}
                        disabled={orderedEfforts.length === 0}
                      >
                        <option value="">未设置</option>
                        {orderedEfforts.map((effort) => (
                          <option key={effort} value={effort}>
                            {reasoningEffortLabel(effort)}
                          </option>
                        ))}
                      </Select>
                    </Field>
                    <Field label="思考预算下限" htmlFor="mm-budget-min" hint="Token，留空不限">
                      <Input
                        id="mm-budget-min"
                        inputMode="numeric"
                        value={budgetMin}
                        onChange={(event) => setBudgetMin(event.target.value)}
                        placeholder="例如 1024"
                        className="font-mono"
                      />
                    </Field>
                    <Field label="思考预算上限" htmlFor="mm-budget-max" hint="Token，留空不限">
                      <Input
                        id="mm-budget-max"
                        inputMode="numeric"
                        value={budgetMax}
                        onChange={(event) => setBudgetMax(event.target.value)}
                        placeholder="例如 64000"
                        className="font-mono"
                      />
                    </Field>
                  </div>
                </div>
              )}
            </div>
          )}

          {tab === 'override' && (
            <div className="space-y-4">
              <Notice tone="neutral">
                为此特定模型配置自定义提供商设置。未填写的字段将从父提供商
                {parentProvider ? `（${parentProvider.name}）` : ''}继承，仅影响该模型的请求、测试与模型路由组成员调用。
              </Notice>

              <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-surface-2/50 p-4">
                <div>
                  <div className="text-[13.5px] font-medium text-ink">是否启用提供商重写</div>
                  <div className="mt-0.5 text-xs text-ink-3">
                    当前模型用途：{MODEL_KIND_LABELS[modelKind]}（默认接口 {MODEL_KIND_DEFAULT_PATH[modelKind]}）
                  </div>
                </div>
                <Switch
                  checked={overrideOn}
                  onChange={(next) => {
                    setOverrideOn(next)
                    touchOverride()
                  }}
                  size="md"
                  label="启用提供商重写"
                />
              </div>

              {overrideOn ? (
                <>
                  <div>
                    <div className="mb-1.5 text-xs font-medium text-ink-2">协议</div>
                    <div className="flex flex-wrap gap-1.5" role="group" aria-label="重写协议">
                      {OVERRIDE_PROTOCOLS.map((item) => {
                        const active = overrideProtocol === item.value
                        return (
                          <button
                            key={item.value}
                            type="button"
                            aria-pressed={active}
                            onClick={() => {
                              setOverrideProtocol(item.value)
                              touchOverride()
                            }}
                            className={cn(
                              'rounded-full border px-3 py-1.5 text-xs leading-4 transition-colors',
                              active
                                ? 'border-brand/40 bg-brand-soft font-medium text-brand'
                                : 'border-line bg-surface-2 text-ink-2 hover:border-line-strong hover:text-ink'
                            )}
                          >
                            {item.label}
                          </button>
                        )
                      })}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                    <Field label="名称" htmlFor="mm-override-name" hint="仅用于标识；留空继承父提供商名称">
                      <Input
                        id="mm-override-name"
                        value={overrideName}
                        onChange={(event) => {
                          setOverrideName(event.target.value)
                          touchOverride()
                        }}
                        placeholder={parentProvider?.name || '留空继承父提供商'}
                        maxLength={80}
                      />
                    </Field>
                    <Field label="API Key" htmlFor="mm-override-key" hint="留空继承父提供商的 API Key">
                      <div className="relative">
                        <Input
                          id="mm-override-key"
                          type={showOverrideKey ? 'text' : 'password'}
                          value={overrideApiKey}
                          onChange={(event) => {
                            setOverrideApiKey(event.target.value)
                            touchOverride()
                          }}
                          placeholder="留空继承父提供商"
                          autoComplete="off"
                          spellCheck={false}
                          className="pr-10 font-mono text-[13px]"
                        />
                        <button
                          type="button"
                          onClick={() => setShowOverrideKey((prev) => !prev)}
                          className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-ink-3 hover:bg-surface-3 hover:text-ink"
                          title={showOverrideKey ? '隐藏 API Key' : '显示 API Key'}
                          aria-label={showOverrideKey ? '隐藏重写 API Key' : '显示重写 API Key'}
                        >
                          {showOverrideKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                        </button>
                      </div>
                    </Field>
                    <Field label="API Base URL" htmlFor="mm-override-base" hint="留空继承父提供商地址，需以 http:// 或 https:// 开头">
                      <Input
                        id="mm-override-base"
                        value={overrideBaseUrl}
                        onChange={(event) => {
                          setOverrideBaseUrl(event.target.value)
                          touchOverride()
                        }}
                        placeholder={parentProvider?.baseUrl || '留空继承父提供商'}
                        spellCheck={false}
                        className="font-mono text-[13px]"
                      />
                    </Field>
                    <Field
                      label="API 路径"
                      htmlFor="mm-override-path"
                      hint="留空使用默认路径；生效于该模型当前接口（对话 /chat/completions，向量 /embeddings 等）"
                    >
                      <Input
                        id="mm-override-path"
                        value={overrideApiPath}
                        onChange={(event) => {
                          setOverrideApiPath(event.target.value)
                          touchOverride()
                        }}
                        placeholder={defaultPathPlaceholder}
                        spellCheck={false}
                        className="font-mono text-[13px]"
                      />
                    </Field>
                  </div>

                  <div className="space-y-3 rounded-xl border border-line bg-surface-2/40 p-4">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="text-[13px] font-medium text-ink">自定义 Headers</div>
                        <div className="mt-0.5 text-[11.5px] text-ink-3">覆盖或追加到上游请求头（如 Authorization、X-Custom-Header）。</div>
                      </div>
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={<Plus className="h-3.5 w-3.5" />}
                        onClick={() => {
                          setOverrideHeaders((prev) => [...prev, { key: '', value: '' }])
                          touchOverride()
                        }}
                      >
                        添加 Header
                      </Button>
                    </div>
                    {overrideHeaders.length === 0 ? (
                      <div className="rounded-lg border border-dashed border-line-strong px-3 py-2.5 text-xs text-ink-3">暂无自定义 Header</div>
                    ) : (
                      <div className="space-y-2">
                        {overrideHeaders.map((row, index) => (
                          <div key={index} className="flex items-center gap-2">
                            <Input
                              inputSize="sm"
                              value={row.key}
                              onChange={(event) => updateHeaderRow(index, { key: event.target.value })}
                              placeholder="Header 名称"
                              aria-label={`自定义 Header 名称 ${index + 1}`}
                              spellCheck={false}
                              className="min-w-0 flex-1 font-mono text-xs"
                            />
                            <Input
                              inputSize="sm"
                              value={row.value}
                              onChange={(event) => updateHeaderRow(index, { value: event.target.value })}
                              placeholder="Header 值"
                              aria-label={`自定义 Header 值 ${index + 1}`}
                              spellCheck={false}
                              className="min-w-0 flex-[1.4] font-mono text-xs"
                            />
                            <Button
                              variant="danger-ghost"
                              size="icon-sm"
                              icon={<Trash2 className="h-3.5 w-3.5" />}
                              onClick={() => {
                                setOverrideHeaders((prev) => prev.filter((_, i) => i !== index))
                                touchOverride()
                              }}
                              title="删除 Header"
                              aria-label={`删除自定义 Header ${index + 1}`}
                            />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="space-y-3 rounded-xl border border-line bg-surface-2/40 p-4">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="text-[13px] font-medium text-ink">自定义 Body</div>
                        <div className="mt-0.5 text-[11.5px] text-ink-3">
                          合并进上游请求体 JSON；值按 JSON 解析（如 true、0.7、{'{'}"type":"enabled"{'}'}），无法解析时按字符串发送。
                        </div>
                      </div>
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={<Plus className="h-3.5 w-3.5" />}
                        onClick={() => {
                          setOverrideBody((prev) => [...prev, { key: '', value: '' }])
                          touchOverride()
                        }}
                      >
                        添加参数
                      </Button>
                    </div>
                    {overrideBody.length === 0 ? (
                      <div className="rounded-lg border border-dashed border-line-strong px-3 py-2.5 text-xs text-ink-3">暂无自定义 Body 参数</div>
                    ) : (
                      <div className="space-y-2">
                        {overrideBody.map((row, index) => (
                          <div key={index} className="flex items-center gap-2">
                            <Input
                              inputSize="sm"
                              value={row.key}
                              onChange={(event) => updateBodyRow(index, { key: event.target.value })}
                              placeholder="参数名（如 enable_thinking）"
                              aria-label={`自定义 Body 参数名 ${index + 1}`}
                              spellCheck={false}
                              className="min-w-0 flex-1 font-mono text-xs"
                            />
                            <Input
                              inputSize="sm"
                              value={row.value}
                              onChange={(event) => updateBodyRow(index, { value: event.target.value })}
                              placeholder='参数值（如 true、"high"）'
                              aria-label={`自定义 Body 参数值 ${index + 1}`}
                              spellCheck={false}
                              className="min-w-0 flex-[1.4] font-mono text-xs"
                            />
                            <Button
                              variant="danger-ghost"
                              size="icon-sm"
                              icon={<Trash2 className="h-3.5 w-3.5" />}
                              onClick={() => {
                                setOverrideBody((prev) => prev.filter((_, i) => i !== index))
                                touchOverride()
                              }}
                              title="删除参数"
                              aria-label={`删除自定义 Body 参数 ${index + 1}`}
                            />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              ) : hasOverrideConfig && !overrideRemoved ? (
                <Notice tone="info">已保存重写配置，当前未启用并继承父提供商设置；开启上方开关后可编辑。</Notice>
              ) : (
                <div className="rounded-xl border border-dashed border-line-strong px-4 py-5 text-center text-xs text-ink-3">
                  尚未配置提供商重写。开启开关后可覆盖协议、API 地址、API Key、路径与自定义 Headers / Body。
                </div>
              )}

              {(overrideOn || hasOverrideConfig) && !overrideRemoved && (
                <div className="flex justify-end">
                  <Button variant="danger-ghost" size="sm" onClick={clearOverride} icon={<Trash2 className="h-3.5 w-3.5" />}>
                    移除提供商重写
                  </Button>
                </div>
              )}
            </div>
          )}

          {error && (
            <Notice tone="err" icon={<CircleAlert className="h-4 w-4" />}>
              {error}
            </Notice>
          )}
        </form>
      )}
    </Modal>
  )
}
