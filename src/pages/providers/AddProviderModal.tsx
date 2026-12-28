import { useEffect, useMemo, useState } from 'react'
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronRight,
  KeyRound,
  Plus,
  Search,
  ShieldCheck,
  Sparkles,
  Wand2
} from 'lucide-react'
import type { Protocol, ProviderConfig, ProviderPreset } from '../../../shared/types'
import { api, errorMessage } from '../../api'
import { cn, protocolLabel } from '../../utils'
import { SecretInput } from '../../components/SecretInput'
import { Badge, Button, Field, Input, Modal, Notice, ProviderAvatar, Select, Switch, Textarea } from '../../components/ui'

interface AddProviderModalProps {
  open: boolean
  presets: ProviderPreset[]
  existingPresetIds: string[]
  initialPresetId?: string | null
  onClose: () => void
  onCreated: (provider: ProviderConfig) => void
}

const QUICK_HINT = '填写后可点击「测试连接」验证；密钥仅保存在本机，使用 AES-256-GCM 加密。'

export function AddProviderModal({ open, presets, existingPresetIds, initialPresetId, onClose, onCreated }: AddProviderModalProps) {
  const [step, setStep] = useState<'choose' | 'configure'>('choose')
  const [mode, setMode] = useState<'preset' | 'custom'>('preset')
  const [preset, setPreset] = useState<ProviderPreset | null>(null)
  const [search, setSearch] = useState('')

  const [name, setName] = useState('')
  const [protocol, setProtocol] = useState<Protocol>('openai')
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [includePresetModels, setIncludePresetModels] = useState(true)
  const [customModels, setCustomModels] = useState('')

  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  const existing = useMemo(() => new Set(existingPresetIds), [existingPresetIds])

  const configurePreset = (item: ProviderPreset) => {
    setMode('preset')
    setPreset(item)
    setName(item.name)
    setProtocol(item.protocol)
    setBaseUrl(item.baseUrl)
    setApiKey('')
    setIncludePresetModels(item.suggestedModels.length > 0)
    setCustomModels('')
    setError('')
    setStep('configure')
  }

  const configureCustom = () => {
    setMode('custom')
    setPreset(null)
    setName('')
    setProtocol('openai')
    setBaseUrl('')
    setApiKey('')
    setCustomModels('')
    setIncludePresetModels(false)
    setError('')
    setStep('configure')
  }

  useEffect(() => {
    if (!open) return
    setSearch('')
    setError('')
    setSubmitting(false)
    const initial = initialPresetId ? presets.find((item) => item.id === initialPresetId && !existing.has(item.id)) : undefined
    if (initial) {
      configurePreset(initial)
    } else {
      setStep('choose')
      setMode('preset')
      setPreset(null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialPresetId, presets])

  const keyword = search.trim().toLowerCase()
  const filteredPresets = useMemo(() => {
    if (!keyword) return presets
    return presets.filter((item) =>
      [item.name, item.id, item.description || '', item.protocol, protocolLabel(item.protocol)].some((text) =>
        text.toLowerCase().includes(keyword)
      )
    )
  }, [presets, keyword])

  const showCustomCard = !keyword || ['自定义', 'custom'].some((word) => word.includes(keyword) || keyword.includes(word))

  const handleSubmit = async () => {
    setError('')
    if (!name.trim()) {
      setError('请填写提供商名称')
      return
    }
    if (!baseUrl.trim()) {
      setError('请填写 API 地址')
      return
    }
    setSubmitting(true)
    try {
      let provider: ProviderConfig
      if (mode === 'preset' && preset) {
        const payload: Record<string, unknown> = {
          presetId: preset.id,
          name: name.trim(),
          baseUrl: baseUrl.trim(),
          apiKey: apiKey.trim()
        }
        if (!includePresetModels || preset.suggestedModels.length === 0) payload.models = []
        const res = await api.createProvider(payload)
        provider = res.provider
      } else {
        const models = Array.from(
          new Set(
            customModels
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean)
          )
        ).map((id) => ({ id }))
        const res = await api.createProvider({
          name: name.trim(),
          protocol,
          baseUrl: baseUrl.trim(),
          apiKey: apiKey.trim(),
          models
        })
        provider = res.provider
      }
      onCreated(provider)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  const protocolHint =
    mode === 'preset'
      ? preset?.description
      : protocol === 'anthropic'
        ? 'Anthropic Messages 协议，请求 /v1/messages，支持流式转换。'
        : protocol === 'gemini'
          ? 'Google Gemini 协议，请求 /v1beta/models/{model}:generateContent。'
          : 'OpenAI 兼容协议，请求 {API 地址}/chat/completions。'

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!submitting) onClose()
      }}
      size="lg"
      title={step === 'choose' ? '添加模型供应商' : mode === 'preset' ? `配置 ${preset?.name || '供应商'}` : '配置自定义提供商'}
      description={
        step === 'choose'
          ? `选择一个内置供应商（${presets.length} 个，来自 Cherry Studio 模型目录），或接入任意兼容服务。`
          : '填写连接信息。创建后还可以从上游拉取模型列表、控制每个模型是否对外显示，并测试单个模型连接。'
      }
      icon={
        step === 'choose' ? (
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
            <Plus className="h-4.5 w-4.5" />
          </span>
        ) : mode === 'preset' && preset ? (
          <ProviderAvatar name={preset.name} color={preset.color} size="md" />
        ) : (
          <span className="flex h-10 w-10 items-center justify-center rounded-[11px] bg-surface-3 text-ink-2">
            <Wand2 className="h-4.5 w-4.5" />
          </span>
        )
      }
      footer={
        step === 'choose' ? (
          <>
            <span className="mr-auto hidden text-xs text-ink-3 sm:block">找不到需要的服务？选择「自定义提供商」即可手动接入。</span>
            <Button variant="secondary" size="sm" onClick={onClose}>
              取消
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="ghost"
              size="sm"
              icon={<ArrowLeft className="h-4 w-4" />}
              onClick={() => {
                setError('')
                setStep('choose')
              }}
              disabled={submitting}
              className="mr-auto"
            >
              返回重选
            </Button>
            <Button variant="secondary" size="sm" onClick={onClose} disabled={submitting}>
              取消
            </Button>
            <Button variant="primary" size="sm" onClick={handleSubmit} loading={submitting} icon={<Check className="h-4 w-4" />}>
              添加提供商
            </Button>
          </>
        )
      }
    >
      {step === 'choose' ? (
        <div className="space-y-3.5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-3" />
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索供应商，例如 OpenAI、Claude、DeepSeek、硅基流动、Ollama…"
              className="pl-9"
              autoFocus
            />
          </div>
          <div className="scroll-area -mr-1 grid max-h-[min(56vh,520px)] grid-cols-1 gap-2 overflow-y-auto pr-1 sm:grid-cols-2">
            {showCustomCard && (
              <button
                type="button"
                onClick={configureCustom}
                className="group flex items-center gap-3 rounded-xl border border-dashed border-line-strong bg-surface-2/60 p-3 text-left transition-all hover:border-brand/50 hover:bg-brand-soft/50 sm:col-span-2"
              >
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[11px] bg-surface-3 text-ink-2 transition-colors group-hover:bg-brand-soft group-hover:text-brand">
                  <Wand2 className="h-4.5 w-4.5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2 text-sm font-semibold text-ink">
                    自定义提供商
                    <Badge tone="brand">OpenAI / Anthropic / Gemini</Badge>
                  </span>
                  <span className="mt-0.5 block text-xs leading-relaxed text-ink-2">
                    接入任何兼容服务：中转站、自建网关、企业私有部署或本地推理服务。
                  </span>
                </span>
                <ChevronRight className="h-4 w-4 shrink-0 text-ink-3 transition-transform group-hover:translate-x-0.5 group-hover:text-brand" />
              </button>
            )}
            {filteredPresets.map((item) => {
              const added = existing.has(item.id)
              return (
                <button
                  key={item.id}
                  type="button"
                  disabled={added}
                  onClick={() => configurePreset(item)}
                  className={cn(
                    'group flex items-start gap-3 rounded-xl border border-line bg-surface p-3 text-left transition-all',
                    added ? 'cursor-not-allowed opacity-60' : 'hover:border-brand/40 hover:bg-brand-soft/30 hover:shadow-xs'
                  )}
                >
                  <ProviderAvatar name={item.name} color={item.color} size="md" />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-semibold text-ink">{item.name}</span>
                      {added ? (
                        <Badge tone="neutral">已添加</Badge>
                      ) : (
                        item.local && <Badge tone="ok">本地</Badge>
                      )}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-ink-3">
                      {protocolLabel(item.protocol)}
                      {item.suggestedModels.length > 0 ? ` · ${item.suggestedModels.length} 个推荐模型` : ''}
                    </span>
                    {item.description && <span className="mt-1 line-clamp-2 block text-xs leading-relaxed text-ink-2">{item.description}</span>}
                  </span>
                  {!added && (
                    <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-surface-3 text-ink-3 transition-colors group-hover:bg-brand group-hover:text-white dark:group-hover:text-[#22090d]">
                      <Plus className="h-3.5 w-3.5" />
                    </span>
                  )}
                </button>
              )
            })}
            {filteredPresets.length === 0 && !showCustomCard && (
              <div className="col-span-full rounded-xl border border-dashed border-line-strong px-4 py-8 text-center text-sm text-ink-2">
                没有找到匹配「{search}」的供应商。
                <button type="button" onClick={configureCustom} className="ml-1 font-medium text-brand hover:underline">
                  使用自定义提供商
                </button>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {mode === 'preset' && preset && (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface-2/70 px-3.5 py-3">
              <ProviderAvatar name={preset.name} color={preset.color} size="sm" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium text-ink">
                  {preset.name}
                  <Badge tone="outline">{protocolLabel(preset.protocol)}</Badge>
                  {preset.local && <Badge tone="ok">本地服务</Badge>}
                  {preset.suggestedModels.length > 0 && (
                    <Badge tone="brand" icon={<Sparkles className="h-3 w-3" />}>
                      {preset.suggestedModels.length} 个推荐模型
                    </Badge>
                  )}
                </div>
                {preset.description && <p className="mt-0.5 text-xs text-ink-2">{preset.description}</p>}
              </div>
              <div className="flex items-center gap-1">
                {preset.website && (
                  <a
                    href={preset.website}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-ink-2 hover:bg-surface-3 hover:text-ink"
                  >
                    官网 <ArrowUpRight className="h-3 w-3" />
                  </a>
                )}
                {preset.apiKeyUrl && (
                  <a
                    href={preset.apiKeyUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-brand hover:bg-brand-soft"
                  >
                    获取密钥 <ArrowUpRight className="h-3 w-3" />
                  </a>
                )}
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="显示名称" required htmlFor="provider-name">
              <Input
                id="provider-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="例如：我的 OpenAI"
                maxLength={80}
              />
            </Field>
            <Field label="协议类型" hint={mode === 'preset' ? '预设协议已根据该供应商的接口类型确定。' : protocolHint}>
              {mode === 'preset' ? (
                <div className="flex h-10 items-center gap-2 rounded-lg border border-line bg-surface-2 px-3 text-sm text-ink">
                  <Badge tone="outline">{protocolLabel(protocol)}</Badge>
                  <span className="truncate text-xs text-ink-3">创建后可在详情中调整</span>
                </div>
              ) : (
                <Select value={protocol} onChange={(event) => setProtocol(event.target.value as Protocol)}>
                  <option value="openai">OpenAI 兼容（/chat/completions）</option>
                  <option value="anthropic">Anthropic Messages（/v1/messages）</option>
                  <option value="gemini">Google Gemini（generateContent）</option>
                </Select>
              )}
            </Field>

            <Field
              className="sm:col-span-2"
              label="API Key"
              hint={preset?.local ? '本地服务通常无需密钥，可留空。' : '密钥只会保存在本机，并以 AES-256-GCM 加密后写入 data 目录。'}
              action={
                preset?.apiKeyUrl ? (
                  <a
                    href={preset.apiKeyUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-xs font-medium text-brand hover:underline"
                  >
                    前往获取密钥 <ArrowUpRight className="h-3 w-3" />
                  </a>
                ) : undefined
              }
            >
              <SecretInput value={apiKey} onChange={setApiKey} placeholder={preset?.local ? '本地服务可留空' : '粘贴你的 API Key，例如 sk-…'} />
            </Field>

            <Field
              className="sm:col-span-2"
              label="API 地址（Base URL）"
              required
              hint={
                protocol === 'anthropic'
                  ? '填写服务根地址（如 https://api.anthropic.com），请求时会自动拼接 /v1/messages 与 /v1/models。'
                  : protocol === 'gemini'
                    ? '填写服务根地址（如 https://generativelanguage.googleapis.com），请求时会自动拼接 /v1beta/models/…。'
                    : 'OpenAI 兼容地址通常以 /v1 结尾，请求时会拼接 /chat/completions 与 /models。'
              }
            >
              <Input
                value={baseUrl}
                onChange={(event) => setBaseUrl(event.target.value)}
                placeholder="https://api.example.com/v1"
                spellCheck={false}
                className="font-mono text-[13px]"
              />
            </Field>

            {mode === 'preset' && preset && preset.suggestedModels.length > 0 && (
              <div className="rounded-xl border border-line bg-surface-2/60 px-3.5 py-3 sm:col-span-2">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-ink">添加 {preset.suggestedModels.length} 个推荐模型</div>
                    <p className="mt-0.5 text-xs leading-relaxed text-ink-2">
                      这些模型来自 Cherry Studio 内置模型目录，默认全部开启对外显示。你也可以稍后从上游 <code className="rounded bg-surface-3 px-1">/models</code> 接口拉取最新列表。
                    </p>
                  </div>
                  <Switch checked={includePresetModels} onChange={setIncludePresetModels} size="md" label="添加推荐模型" />
                </div>
                {includePresetModels && (
                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {preset.suggestedModels.slice(0, 8).map((model) => (
                      <span key={model.id} className="max-w-full truncate rounded-md bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-ink-2">
                        {model.id}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}

            {mode === 'custom' && (
              <Field
                className="sm:col-span-2"
                label="初始模型（可选）"
                hint="每行一个模型 ID。也可以留空，创建后点击「从上游获取」自动拉取模型列表。"
              >
                <Textarea
                  value={customModels}
                  onChange={(event) => setCustomModels(event.target.value)}
                  placeholder={'每行一个模型 ID，例如：\ngpt-4o-mini\ndeepseek-chat\nqwen3:8b'}
                  className="min-h-[96px] font-mono text-[13px]"
                  spellCheck={false}
                />
              </Field>
            )}
          </div>

          {error && (
            <Notice tone="err" icon={<KeyRound className="mt-0.5 h-4 w-4 shrink-0" />}>
              {error}
            </Notice>
          )}

          <div className="flex items-start gap-2 rounded-xl bg-surface-2 px-3 py-2.5 text-xs leading-relaxed text-ink-3">
            <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ok" />
            <span>{QUICK_HINT}</span>
          </div>
        </div>
      )}
    </Modal>
  )
}
