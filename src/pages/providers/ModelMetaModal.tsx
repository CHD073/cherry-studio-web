import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Brain, CircleAlert, Pencil, RotateCcw, SlidersHorizontal } from 'lucide-react'
import type { ModelConfig, ModelMetadataInput, ModelReasoning, ProviderConfig } from '../../../shared/types'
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
  /** Cherry Cloud models: manual fields survive re-sync and restore triggers a sync. */
  isCloud?: boolean
  onClose: () => void
  onSaved: (result: ModelMetaSaveResult, message: string) => void
}

type MetaTab = 'general' | 'reasoning'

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
export function ModelMetaModal({ providerId, model, isCloud = false, onClose, onSaved }: ModelMetaModalProps) {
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

  useEffect(() => {
    if (!model) return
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
    setError('')
    setSaving(false)
    setRestoring(false)
  }, [model])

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

    const payload: { modelId: string; name?: string } & ModelMetadataInput = { modelId: model.id }
    if (trimmedName !== model.name) payload.name = trimmedName
    if ((model.contextWindow ?? null) !== nextContext) payload.contextWindow = nextContext
    if ((model.maxOutputTokens ?? null) !== nextMaxOutput) payload.maxOutputTokens = nextMaxOutput
    if (!sameSet(model.capabilities || [], selectedCapabilities)) payload.capabilities = selectedCapabilities.length > 0 ? selectedCapabilities : null
    if (!sameSet(model.inputModalities || [], selectedInputs)) payload.inputModalities = selectedInputs.length > 0 ? selectedInputs : null
    if (!sameSet(model.outputModalities || [], selectedOutputs)) payload.outputModalities = selectedOutputs.length > 0 ? selectedOutputs : null
    if (!sameReasoning(model.reasoning, nextReasoning)) payload.reasoning = nextReasoning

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
              { value: 'reasoning', label: '思考与推理', icon: <Brain className="h-3.5 w-3.5" />, dot: reasoningOn }
            ]}
            extra={reasoningOn ? '已启用思考标记' : '普通对话模型'}
          />

          {tab === 'general' && (
            <div className="space-y-4">
              <div className="grid gap-3.5 sm:grid-cols-2">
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
                这些字段会随 <code className="font-mono">/v1/models</code> 返回给客户端用于展示与能力识别；网关不会拦截或改写客户端入参，仅在客户端未传 <code className="font-mono">max_tokens</code> 时使用「最大输出」自动补全。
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
                  <div className="grid gap-3.5 sm:grid-cols-3">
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
