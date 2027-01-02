import { useEffect, useMemo, useState } from 'react'
import {
  ArrowUpRight,
  BookOpen,
  Boxes,
  CheckCheck,
  CircleSlash,
  Download,
  Gauge,
  Globe,
  Info,
  KeyRound,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Settings2,
  Trash2,
  Zap
} from 'lucide-react'
import type { FetchModelsResult, ModelConfig, ProviderConfig, ProviderPreset, Protocol, TestResult } from '../../../shared/types'
import { classifyModelKind, MODEL_KIND_ENDPOINTS, MODEL_KIND_LABELS } from '../../../shared/modelKind'
import { api, errorMessage } from '../../api'
import { capabilityLabel, modelMetaSummary } from '../../modelMeta'
import { ModelMetaModal } from './ModelMetaModal'
import { ProviderQuotaPanel } from './ProviderQuotaPanel'
import { cn, formatDuration, formatTime, protocolLabel } from '../../utils'
import { SecretInput } from '../../components/SecretInput'
import {
  Badge,
  Button,
  Card,
  ConfirmModal,
  EmptyState,
  Field,
  Input,
  MenuButton,
  Modal,
  Notice,
  ProviderAvatar,
  SectionTitle,
  Segmented,
  Select,
  Spinner,
  Switch,
  Tabs,
  useToast
} from '../../components/ui'

interface ProviderDetailProps {
  provider: ProviderConfig
  preset?: ProviderPreset
  onUpdated: (provider: ProviderConfig) => void
  onDeleted: (id: string) => void
  onOpenGateway: () => void
}

type ModelFilter = 'all' | 'enabled' | 'disabled'
type BulkAction = 'enable-all' | 'disable-all' | 'remove-disabled'

/** True when a model has at least one descriptive parameter (context / output / modality / capability / reasoning). */
function hasAnyModelMeta(model: ModelConfig): boolean {
  return Boolean(
    model.contextWindow ||
      model.maxOutputTokens ||
      model.capabilities?.length ||
      model.inputModalities?.length ||
      model.outputModalities?.length ||
      model.reasoning
  )
}

export function ProviderDetail({ provider, onUpdated, onDeleted, onOpenGateway }: ProviderDetailProps) {
  const { toast } = useToast()
  const [name, setName] = useState(provider.name)
  const [baseUrl, setBaseUrl] = useState(provider.baseUrl)
  const [apiKey, setApiKey] = useState(provider.apiKey)
  const [protocol, setProtocol] = useState<Protocol>(provider.protocol)
  const [tab, setTab] = useState<'models' | 'quota' | 'connection'>(() => (provider.models.length === 0 ? 'connection' : 'models'))

  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<TestResult | null>(null)
  const [togglingEnabled, setTogglingEnabled] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)

  const [modelSearch, setModelSearch] = useState('')
  const [modelFilter, setModelFilter] = useState<ModelFilter>('all')
  const [busyModel, setBusyModel] = useState<string | null>(null)
  const [testingModels, setTestingModels] = useState<Record<string, boolean>>({})
  const [modelTests, setModelTests] = useState<Record<string, TestResult>>({})
  const [bulkBusy, setBulkBusy] = useState(false)
  const [syncingAuto, setSyncingAuto] = useState(false)
  const [fetchOpen, setFetchOpen] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const [editModel, setEditModel] = useState<ModelConfig | null>(null)
  const [pendingImageTest, setPendingImageTest] = useState<ModelConfig | null>(null)

  useEffect(() => {
    setTestingModels({})
    setModelTests({})
  }, [provider.id])

  const total = provider.models.length
  const enabledCount = useMemo(() => provider.models.filter((model) => model.enabled).length, [provider.models])
  const disabledCount = total - enabledCount

  const syncForm = (next: ProviderConfig) => {
    setName(next.name)
    setBaseUrl(next.baseUrl)
    setApiKey(next.apiKey)
    setProtocol(next.protocol)
  }

  const dirty =
    name.trim() !== provider.name ||
    baseUrl.trim() !== provider.baseUrl ||
    apiKey.trim() !== provider.apiKey ||
    (!provider.presetId && protocol !== provider.protocol)

  const handleReset = () => {
    syncForm(provider)
    setTestResult(null)
  }

  const handleSave = async () => {
    if (!name.trim()) {
      toast('提供商名称不能为空', 'error')
      return
    }
    if (!baseUrl.trim()) {
      toast('API 地址不能为空', 'error')
      return
    }
    setSaving(true)
    try {
      const payload: Record<string, unknown> = { name: name.trim(), baseUrl: baseUrl.trim(), apiKey: apiKey.trim() }
      if (!provider.presetId && protocol !== provider.protocol) payload.protocol = protocol
      const res = await api.updateProvider(provider.id, payload)
      onUpdated(res.provider)
      syncForm(res.provider)
      toast('设置已保存')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleTest = async () => {
    setTesting(true)
    setTestResult(null)
    try {
      const result = await api.testProvider(provider.id, { baseUrl: baseUrl.trim(), apiKey: apiKey.trim() })
      setTestResult(result)
    } catch (error) {
      setTestResult({ ok: false, message: errorMessage(error), latencyMs: 0 })
    } finally {
      setTesting(false)
    }
  }

  const handleTestModel = async (modelId: string) => {
    if (testingModels[modelId]) return
    setTestingModels((prev) => ({ ...prev, [modelId]: true }))
    try {
      const result = await api.testProviderModel(provider.id, {
        modelId,
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim()
      })
      setModelTests((prev) => ({ ...prev, [modelId]: result }))
      if (!result.ok) {
        toast(`模型 ${modelId}：${result.message}`, 'error')
      } else if (result.kind && result.kind !== 'chat') {
        toast(result.message)
      }
    } catch (error) {
      const message = errorMessage(error)
      setModelTests((prev) => ({ ...prev, [modelId]: { ok: false, message, latencyMs: 0, modelId } }))
      toast(`模型 ${modelId} 连接失败：${message}`, 'error')
    } finally {
      setTestingModels((prev) => {
        const next = { ...prev }
        delete next[modelId]
        return next
      })
    }
  }

  const handleToggleEnabled = async (next: boolean) => {
    setTogglingEnabled(true)
    try {
      const res = await api.updateProvider(provider.id, { enabled: next })
      onUpdated(res.provider)
      toast(next ? `已启用 ${provider.name}` : `已停用 ${provider.name}，其模型不再出现在网关中`)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setTogglingEnabled(false)
    }
  }

  const handleDelete = async () => {
    setDeleting(true)
    try {
      await api.deleteProvider(provider.id)
      setConfirmDelete(false)
      onDeleted(provider.id)
      toast(`已删除提供商 ${provider.name}`)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setDeleting(false)
    }
  }

  const handleToggleModel = async (modelId: string, enabled: boolean) => {
    setBusyModel(modelId)
    try {
      const res = await api.updateModel(provider.id, { modelId, enabled })
      if (res.provider) onUpdated(res.provider)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setBusyModel(null)
    }
  }

  const handleDeleteModel = async (modelId: string) => {
    setBusyModel(modelId)
    try {
      const res = await api.deleteModel(provider.id, modelId)
      onUpdated(res.provider)
      toast(`已删除模型 ${modelId}`)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setBusyModel(null)
    }
  }

  const handleBulk = async (action: BulkAction) => {
    setBulkBusy(true)
    try {
      const res = await api.bulkModels(provider.id, action)
      onUpdated(res.provider)
      const messages: Record<BulkAction, string> = {
        'enable-all': '已开启全部模型的对外显示',
        'disable-all': '已关闭全部模型的对外显示（仍可用于模型路由组）',
        'remove-disabled': '已移除未对外显示的模型'
      }
      toast(messages[action])
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setBulkBusy(false)
    }
  }

  const handleSyncAuto = async () => {
    if (syncingAuto || bulkBusy) return
    setSyncingAuto(true)
    try {
      const res = await api.syncProviderModelsAuto(provider.id)
      onUpdated(res.provider)
      const missing = (res.provider?.models || []).filter((model) => !hasAnyModelMeta(model)).length
      if (res.updated > 0) {
        toast(
          missing > 0
            ? `已同步 ${res.updated} 个模型的自动值；${missing} 个模型未找到参数，请点击编辑手动补充`
            : `已同步 ${res.updated} 个模型的自动值`
        )
      } else {
        toast('没有可同步的模型')
      }
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setSyncingAuto(false)
    }
  }

  const filteredModels = useMemo(() => {
    const keyword = modelSearch.trim().toLowerCase()
    return provider.models.filter((model) => {
      if (modelFilter === 'enabled' && !model.enabled) return false
      if (modelFilter === 'disabled' && model.enabled) return false
      if (!keyword) return true
      return model.id.toLowerCase().includes(keyword) || model.name.toLowerCase().includes(keyword)
    })
  }, [provider.models, modelSearch, modelFilter])

  const exampleModel = provider.models.find((model) => model.enabled)?.id || provider.models[0]?.id || '模型ID'
  const apiKeyRequired = !provider.local
  const showLinks = Boolean(provider.website || provider.docsUrl || provider.apiKeyUrl)

  return (
    <div className="p-4 sm:p-5">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 items-start gap-3.5">
            <ProviderAvatar name={name || provider.name} color={provider.color} size="xl" />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                <h2 className="truncate text-lg font-semibold tracking-tight text-ink">{provider.name}</h2>
                <Badge tone="brand">{protocolLabel(provider.protocol)}</Badge>
                {provider.presetId && <Badge tone="neutral">内置预设</Badge>}
                {provider.local && <Badge tone="ok">本地</Badge>}
                <Badge tone={provider.enabled ? 'ok' : 'neutral'}>{provider.enabled ? '已启用' : '已停用'}</Badge>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-3">
                <span>
                  ID：<code className="font-mono text-ink-2">{provider.id}</code>
                </span>
                <span>·</span>
                <span>更新于 {formatTime(provider.updatedAt)}</span>
              </div>
              {showLinks && (
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
                  {provider.website && (
                    <a href={provider.website} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-ink-2 transition-colors hover:text-brand">
                      <Globe className="h-3.5 w-3.5" /> 官网 <ArrowUpRight className="h-3 w-3" />
                    </a>
                  )}
                  {provider.docsUrl && (
                    <a href={provider.docsUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-ink-2 transition-colors hover:text-brand">
                      <BookOpen className="h-3.5 w-3.5" /> 文档 <ArrowUpRight className="h-3 w-3" />
                    </a>
                  )}
                  {provider.apiKeyUrl && (
                    <a href={provider.apiKeyUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-brand transition-opacity hover:opacity-80">
                      <KeyRound className="h-3.5 w-3.5" /> 获取密钥 <ArrowUpRight className="h-3 w-3" />
                    </a>
                  )}
                </div>
              )}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-3 self-start rounded-xl border border-line bg-surface-2 px-3.5 py-2.5">
            <div className="text-right">
              <div className="text-xs font-medium text-ink">启用此提供商</div>
              <div className="mt-0.5 text-[11px] text-ink-3">停用后其模型不会出现在网关</div>
            </div>
            <Switch checked={provider.enabled} onChange={handleToggleEnabled} disabled={togglingEnabled} size="md" label="启用提供商" />
          </div>
        </div>

        <Tabs<'models' | 'quota' | 'connection'>
          className="mt-4"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'models', label: '模型管理', icon: <Boxes className="h-3.5 w-3.5" />, count: total },
            { value: 'quota', label: '额度与倍率', icon: <Gauge className="h-3.5 w-3.5" /> },
            { value: 'connection', label: '连接设置', icon: <Settings2 className="h-3.5 w-3.5" />, dot: dirty }
          ]}
          extra={
            tab === 'models'
              ? `${enabledCount} 个对外显示`
              : tab === 'quota'
                ? '自定义小时 / 周 / 月额度与模型倍率'
                : dirty
                  ? '有未保存的修改'
                  : '修改后点击保存生效'
          }
        />

        {tab === 'quota' && (
          <ProviderQuotaPanel providerId={provider.id} models={provider.models} onProviderUpdated={onUpdated} />
        )}

        {tab === 'connection' && (
          <div className="pt-4">
            <div className="mb-4 flex items-center gap-2">
              <h3 className="text-[13px] font-semibold text-ink">连接设置</h3>
              <span className="text-xs text-ink-3">测试连接使用当前填写的地址与密钥，无需先保存</span>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="显示名称" htmlFor="detail-provider-name">
              <Input id="detail-provider-name" value={name} onChange={(event) => setName(event.target.value)} maxLength={80} placeholder="提供商名称" />
            </Field>
            <Field
              label="协议类型"
              hint={
                provider.presetId
                  ? '预设协议由供应商决定；如需改用其他协议，请添加自定义提供商。'
                  : protocol === 'anthropic'
                    ? 'Anthropic Messages：自动请求 /v1/messages 并转换为 OpenAI 格式。'
                    : protocol === 'gemini'
                      ? 'Google Gemini：自动请求 /v1beta/models/{model}:generateContent。'
                      : 'OpenAI 兼容：请求 {API 地址}/chat/completions。'
              }
            >
              {provider.presetId ? (
                <div className="flex h-10 items-center gap-2 rounded-lg border border-line bg-surface-2 px-3">
                  <Badge tone="outline">{protocolLabel(provider.protocol)}</Badge>
                  <span className="truncate text-xs text-ink-3">预设协议</span>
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
              hint={
                apiKeyRequired
                  ? '密钥以 AES-256-GCM 加密后保存在本机 data 目录中。'
                  : '本地服务通常不需要 API Key，可留空。'
              }
              action={
                apiKey ? (
                  <span className="inline-flex items-center gap-1 text-[11px] text-ink-3">
                    <KeyRound className="h-3 w-3" /> 已配置，{apiKey.length} 个字符
                  </span>
                ) : undefined
              }
            >
              <SecretInput value={apiKey} onChange={setApiKey} placeholder={apiKeyRequired ? '粘贴 API Key，例如 sk-…' : '本地服务可留空'} />
            </Field>

            <Field
              className="sm:col-span-2"
              label="API 地址（Base URL）"
              hint={
                protocol === 'anthropic'
                  ? '填写服务根地址，例如 https://api.anthropic.com；请求时自动拼接 /v1/messages 与 /v1/models。'
                  : protocol === 'gemini'
                    ? '填写服务根地址，例如 https://generativelanguage.googleapis.com；请求时自动拼接 /v1beta/models/…。'
                    : 'OpenAI 兼容地址通常以 /v1 结尾；请求时拼接 /chat/completions 与 /models。'
              }
            >
              <Input
                value={baseUrl}
                onChange={(event) => setBaseUrl(event.target.value)}
                spellCheck={false}
                placeholder="https://api.example.com/v1"
                className="font-mono text-[13px]"
              />
            </Field>
          </div>

          {testResult && (
            <Notice tone={testResult.ok ? 'ok' : 'err'} className="mt-4">
              <span className="font-semibold">{testResult.ok ? '连接成功' : '连接失败'}</span>
              <span className="mx-1.5 opacity-40">·</span>
              <span>{testResult.message}</span>
              {testResult.latencyMs > 0 && (
                <span className="ml-2 opacity-75">耗时 {formatDuration(testResult.latencyMs)}</span>
              )}
              {testResult.endpoint && (
                <div className="mt-1 break-all font-mono text-[11px] opacity-70">检测接口：{testResult.endpoint}</div>
              )}
            </Notice>
          )}

          <div className="mt-5 flex flex-wrap items-center gap-2">
            <Button variant="primary" size="sm" onClick={handleSave} loading={saving} disabled={!dirty} icon={<Zap className="h-3.5 w-3.5" />}>
              {dirty ? '保存更改' : '已保存'}
            </Button>
            <Button variant="secondary" size="sm" onClick={handleTest} loading={testing} icon={<Zap className="h-3.5 w-3.5" />}>
              测试连接
            </Button>
            {dirty && (
              <Button variant="ghost" size="sm" onClick={handleReset} disabled={saving || testing} icon={<RotateCcw className="h-3.5 w-3.5" />}>
                还原修改
              </Button>
            )}
            <Button
              variant="danger-ghost"
              size="sm"
              onClick={() => setConfirmDelete(true)}
              icon={<Trash2 className="h-3.5 w-3.5" />}
              className="ml-auto"
            >
              删除提供商
            </Button>
            </div>
          </div>
        )}

        {tab === 'models' && (
          <div className="pt-4">
            <SectionTitle
              icon={<Boxes className="h-4 w-4" />}
              title="模型列表"
              subtitle={`共 ${total} 个模型，${enabledCount} 个对外显示。开启后直接出现在 /v1/models；关闭仅不对外显示（不是停用），仍可用于模型路由组与连接测试。`}
              actions={
            <>
              <Button variant="secondary" size="sm" icon={<Download className="h-3.5 w-3.5" />} onClick={() => setFetchOpen(true)} disabled={bulkBusy}>
                从上游获取
              </Button>
              <Button variant="secondary" size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setAddOpen(true)} disabled={bulkBusy || syncingAuto}>
                手动添加
              </Button>
              <Button
                variant="secondary"
                size="sm"
                icon={<RotateCcw className="h-3.5 w-3.5" />}
                onClick={() => void handleSyncAuto()}
                loading={syncingAuto}
                disabled={total === 0 || bulkBusy || syncingAuto}
                title="按预置 / 内置模型目录恢复该提供商所有模型的自动参数（会覆盖手动修改）"
              >
                同步全部
              </Button>
              <MenuButton
                icon={<Settings2 className="h-3.5 w-3.5" />}
                label="批量"
                items={[
                  {
                    label: '全部对外显示',
                    icon: <CheckCheck className="h-3.5 w-3.5" />,
                    onClick: () => handleBulk('enable-all'),
                    disabled: total === 0 || disabledCount === 0 || bulkBusy
                  },
                  {
                    label: '全部不对外显示',
                    icon: <CircleSlash className="h-3.5 w-3.5" />,
                    onClick: () => handleBulk('disable-all'),
                    disabled: total === 0 || enabledCount === 0 || bulkBusy
                  },
                  {
                    label: `移除未对外显示（${disabledCount}）`,
                    icon: <Trash2 className="h-3.5 w-3.5" />,
                    onClick: () => handleBulk('remove-disabled'),
                    danger: true,
                    disabled: total === 0 || disabledCount === 0 || bulkBusy
                  }
                ]}
              />
            </>
          }
        />

        {total > 0 && (
          <div className="mt-4 flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="relative sm:w-72">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-3" />
              <Input
                inputSize="sm"
                value={modelSearch}
                onChange={(event) => setModelSearch(event.target.value)}
                placeholder="搜索模型 ID 或名称…"
                className="pl-8"
              />
            </div>
            <Segmented<ModelFilter>
              size="sm"
              value={modelFilter}
              onChange={setModelFilter}
              options={[
                { value: 'all', label: '全部', count: total },
                { value: 'enabled', label: '对外显示', count: enabledCount },
                { value: 'disabled', label: '不对外显示', count: disabledCount }
              ]}
            />
          </div>
        )}

        {total === 0 ? (
          <EmptyState
            compact
            className="mt-4"
            icon={<Boxes className="h-5 w-5" />}
            title="还没有模型"
            description="可以从上游的 /models 接口一键获取模型列表，也可以手动添加模型 ID。未添加模型时该提供商不会向网关提供任何模型。"
          >
            <Button variant="primary" size="sm" icon={<Download className="h-3.5 w-3.5" />} onClick={() => setFetchOpen(true)}>
              从上游获取模型
            </Button>
            <Button variant="secondary" size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setAddOpen(true)}>
              手动添加
            </Button>
          </EmptyState>
        ) : filteredModels.length === 0 ? (
          <div className="mt-4 rounded-xl border border-dashed border-line-strong px-4 py-9 text-center text-[13px] text-ink-2">
            没有符合条件的模型。
            <button
              type="button"
              className="ml-1 font-medium text-brand hover:underline"
              onClick={() => {
                setModelSearch('')
                setModelFilter('all')
              }}
            >
              清除筛选
            </button>
          </div>
        ) : (
          <ul className="mt-3 divide-y divide-line overflow-hidden rounded-xl border border-line bg-surface">
            {filteredModels.map((model) => {
              const busy = busyModel === model.id
              const isTesting = Boolean(testingModels[model.id])
              const test = modelTests[model.id]
              const metaSummary = modelMetaSummary(model)
              const kind = classifyModelKind(model)
              const missingMeta = !hasAnyModelMeta(model)
              return (
                <li
                  key={model.id}
                  className="flex flex-col gap-2.5 px-3.5 py-3 transition-colors hover:bg-surface-2/70 sm:flex-row sm:items-start sm:gap-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="break-all font-mono text-[13px] font-medium text-ink">
                        {model.id}
                      </span>
                      {!model.enabled && (
                        <Badge tone="neutral" title="仅不对外显示，仍可作为模型路由组成员使用并测试连接">
                          不对外显示
                        </Badge>
                      )}
                      {missingMeta && (
                        <Badge
                          tone="warn"
                          title="未找到模型参数：内置目录未收录该模型，且上游未返回模型元数据。点击编辑图标可手动补充上下文窗口、最大输出、模态、功能标签与思考档位。"
                        >
                          未找到参数
                        </Badge>
                      )}
                      {model.source === 'manual' && <Badge tone="neutral">手动</Badge>}
                      {model.source === 'fetched' && <Badge tone="info">上游获取</Badge>}
                      {kind !== 'chat' && (
                        <Badge tone="neutral" title={`连接测试接口：${MODEL_KIND_ENDPOINTS[kind]}`}>
                          {MODEL_KIND_LABELS[kind]}
                        </Badge>
                      )}
                      {model.providerOverride?.enabled && (
                        <Badge
                          tone="brand"
                          title={`已启用提供商重写${model.providerOverride.protocol ? ` · ${protocolLabel(model.providerOverride.protocol)}` : ''}${model.providerOverride.baseUrl ? ` · ${model.providerOverride.baseUrl}` : ''}`}
                        >
                          重写
                        </Badge>
                      )}
                    </div>
                    {model.name && model.name !== model.id && (
                      <div className="mt-0.5 truncate text-xs text-ink-2" title={model.name}>
                        {model.name}
                      </div>
                    )}
                    {metaSummary && (
                      <div className="mt-1 break-words text-[11px] leading-relaxed text-ink-3" title={metaSummary}>
                        {metaSummary}
                      </div>
                    )}
                    {model.capabilities && model.capabilities.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {model.capabilities.slice(0, 8).map((cap) => (
                          <span key={cap} className="rounded bg-surface-3 px-1.5 py-0.5 text-[10.5px] leading-4 text-ink-3" title={cap}>
                            {capabilityLabel(cap)}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="flex w-full shrink-0 flex-wrap items-center justify-end gap-1 border-t border-line/60 pt-2.5 sm:w-auto sm:flex-nowrap sm:border-0 sm:pt-0.5">
                    {busy && <Spinner className="mr-0.5 h-3.5 w-3.5" />}
                    {!isTesting && test && (
                      test.ok ? (
                        <span
                          className="inline-flex items-center rounded-md bg-ok-soft px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-ok"
                          title={`${test.message || `连接成功 · 耗时 ${formatDuration(test.latencyMs)}`} · 点击重测`}
                        >
                          {formatDuration(test.latencyMs)}
                        </span>
                      ) : (
                        <span
                          className="inline-flex max-w-[120px] items-center truncate rounded-md bg-err-soft px-1.5 py-0.5 text-[11px] font-medium text-err"
                          title={test.message}
                        >
                          连接失败
                        </span>
                      )
                    )}
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      icon={
                        isTesting ? (
                          <Spinner className="h-3.5 w-3.5 text-brand" />
                        ) : (
                          <Zap
                            className={cn(
                              'h-3.5 w-3.5',
                              test ? (test.ok ? 'text-ok' : 'text-err') : 'text-ink-2'
                            )}
                          />
                        )
                      }
                      onClick={() => {
                        if (kind === 'image') setPendingImageTest(model)
                        else void handleTestModel(model.id)
                      }}
                      disabled={busy || isTesting}
                      title={
                        isTesting
                          ? '正在测试模型连接…'
                          : test
                            ? `${test.message || (test.ok ? '连接成功' : '连接失败')}（点击重测）`
                            : `测试模型连接（${MODEL_KIND_LABELS[kind]} · ${MODEL_KIND_ENDPOINTS[kind]}）`
                      }
                      aria-label={`测试模型 ${model.id} 连接`}
                    />
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      icon={<Pencil className="h-3.5 w-3.5" />}
                      onClick={() => setEditModel(model)}
                      disabled={busy}
                      title="编辑模型信息"
                      aria-label={`编辑模型 ${model.id}`}
                    />
                    <div
                      className="mx-0.5 flex items-center gap-1.5 rounded-lg border border-line/80 bg-surface-2/70 px-2 py-1"
                      title={model.enabled ? '对外显示：已开启（出现在 /v1/models）' : '对外显示：已关闭（不对外显示，仍可用于模型路由组）'}
                    >
                      <span className="hidden text-[11px] text-ink-3 sm:inline">对外</span>
                      <Switch
                        checked={model.enabled}
                        onChange={(next) => handleToggleModel(model.id, next)}
                        disabled={busy}
                        label={`${model.enabled ? '关闭' : '开启'}模型 ${model.id} 对外显示`}
                      />
                    </div>
                    <Button
                      variant="danger-ghost"
                      size="icon-sm"
                      icon={<Trash2 className="h-3.5 w-3.5" />}
                      onClick={() => handleDeleteModel(model.id)}
                      disabled={busy}
                      title="删除模型"
                      aria-label={`删除模型 ${model.id}`}
                    />
                  </div>
                </li>
              )
            })}
          </ul>
        )}

        {total > 0 && filteredModels.length > 0 && (
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-1 text-xs text-ink-3">
            <span>
              显示 {filteredModels.length} / {total} 个模型
            </span>
            <span>点击闪电图标可测试单个模型连通性与响应耗时</span>
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-xl bg-surface-2 px-3.5 py-2.5 text-xs leading-relaxed text-ink-2">
          <Info className="h-3.5 w-3.5 shrink-0 text-ink-3" />
          <span>
            在 API 网关中调用此提供商的模型时，<code className="rounded bg-surface-3 px-1 text-[11px]">model</code> 填写{' '}
            <code className="rounded bg-surface-3 px-1 font-mono text-[11px] text-ink">
              {provider.id}:{exampleModel}
            </code>
            （或全局唯一的模型 ID）。
          </span>
          <button type="button" onClick={onOpenGateway} className="ml-auto inline-flex shrink-0 items-center gap-1 font-medium text-brand hover:underline">
            前往网关测试 <ArrowUpRight className="h-3 w-3" />
          </button>
        </div>
          </div>
        )}

      {fetchOpen && (
        <FetchModelsModal
          open={fetchOpen}
          provider={provider}
          baseUrl={baseUrl.trim()}
          apiKey={apiKey.trim()}
          onClose={() => setFetchOpen(false)}
          onAdded={(next, added) => {
            onUpdated(next)
            const missing = (next.models || []).filter((model) => !hasAnyModelMeta(model)).length
            if (added > 0) {
              toast(
                missing > 0
                  ? `已添加 ${added} 个模型；${missing} 个模型未找到参数，可点击编辑手动补充`
                  : `已添加 ${added} 个模型`
              )
            } else {
              toast('没有新增模型')
            }
          }}
        />
      )}

      {addOpen && (
        <AddModelModal
          open={addOpen}
          provider={provider}
          onClose={() => setAddOpen(false)}
          onAdded={(next, modelId) => {
            onUpdated(next)
            const addedModel = (next.models || []).find((model) => model.id === modelId)
            if (addedModel && !hasAnyModelMeta(addedModel)) {
              toast(`已添加模型 ${modelId}；未找到模型参数，请点击编辑手动补充`)
            } else {
              toast(`已添加模型 ${modelId}`)
            }
          }}
        />
      )}

      <ModelMetaModal
        providerId={provider.id}
        model={editModel}
        parentProvider={provider}
        onClose={() => setEditModel(null)}
        onSaved={(result, message) => {
          if (result.provider) onUpdated(result.provider)
          setEditModel(null)
          toast(message)
        }}
      />

      <ConfirmModal
        open={Boolean(pendingImageTest)}
        onClose={() => setPendingImageTest(null)}
        onConfirm={() => {
          const target = pendingImageTest
          setPendingImageTest(null)
          if (target) void handleTestModel(target.id)
        }}
        title={`测试图像生成模型「${pendingImageTest?.name || pendingImageTest?.id || ''}」？`}
        message="连接测试会真实调用上游生成 1 张最小测试图，可能产生费用。"
        confirmLabel="开始测试"
      />

      <ConfirmModal
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        onConfirm={handleDelete}
        loading={deleting}
        title={`删除提供商「${provider.name}」？`}
        message={
          <>
            将同时移除其下的 <span className="font-semibold text-ink">{total} 个模型配置</span>，API 密钥与地址也会从本机删除。
            使用这些模型的网关请求将立即失败，此操作不可撤销。
          </>
        }
        confirmLabel="删除提供商"
      />
    </div>
  )
}

// ---------------------------------------------------------------------------
// Fetch models from upstream
// ---------------------------------------------------------------------------

function FetchModelsModal({
  open,
  provider,
  baseUrl,
  apiKey,
  onClose,
  onAdded
}: {
  open: boolean
  provider: ProviderConfig
  baseUrl: string
  apiKey: string
  onClose: () => void
  onAdded: (provider: ProviderConfig, added: number) => void
}) {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<FetchModelsResult | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [keyword, setKeyword] = useState('')
  const [hideExisting, setHideExisting] = useState(true)
  const [adding, setAdding] = useState(false)
  const [submitError, setSubmitError] = useState('')

  const existing = useMemo(() => new Set(provider.models.map((model) => model.id)), [provider.models])
  const metaById = useMemo(() => {
    const map = new Map<string, FetchModelsResult['models'][number]>()
    for (const item of result?.models || []) map.set(item.id, item)
    return map
  }, [result])

  const load = async () => {
    setLoading(true)
    setError('')
    setSubmitError('')
    setResult(null)
    try {
      const res = await api.fetchProviderModels(provider.id, { baseUrl, apiKey })
      setResult(res)
      const newOnes = res.models.filter((model) => !existing.has(model.id))
      if (existing.size === 0 && newOnes.length <= 25) {
        setSelected(new Set(newOnes.map((model) => model.id)))
      } else {
        setSelected(new Set())
      }
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!open) return
    setKeyword('')
    setHideExisting(true)
    setSelected(new Set())
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const keywordLower = keyword.trim().toLowerCase()
  const visible = useMemo(() => {
    return (result?.models || []).filter((model) => {
      if (hideExisting && existing.has(model.id)) return false
      if (!keywordLower) return true
      return model.id.toLowerCase().includes(keywordLower) || (model.name || '').toLowerCase().includes(keywordLower)
    })
  }, [result, keywordLower, hideExisting, existing])

  const visibleNewIds = useMemo(() => visible.filter((model) => !existing.has(model.id)).map((model) => model.id), [visible, existing])
  const allVisibleSelected = visibleNewIds.length > 0 && visibleNewIds.every((id) => selected.has(id))
  const newCount = useMemo(() => (result?.models || []).filter((model) => !existing.has(model.id)).length, [result, existing])

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleAllVisible = () => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (allVisibleSelected) {
        for (const id of visibleNewIds) next.delete(id)
      } else {
        for (const id of visibleNewIds) next.add(id)
      }
      return next
    })
  }

  const handleAdd = async () => {
    if (selected.size === 0) return
    setAdding(true)
    setSubmitError('')
    try {
      const payload = Array.from(selected).map((id) => {
        const item = metaById.get(id)
        const display = item?.name && item.name !== id ? item.name : undefined
        return {
          id,
          ...(display ? { name: display } : {}),
          ...(item?.capabilities ? { capabilities: item.capabilities } : {}),
          ...(item?.contextWindow ? { contextWindow: item.contextWindow } : {}),
          ...(item?.maxOutputTokens ? { maxOutputTokens: item.maxOutputTokens } : {}),
          ...(item?.inputModalities ? { inputModalities: item.inputModalities } : {}),
          ...(item?.outputModalities ? { outputModalities: item.outputModalities } : {}),
          ...(item?.reasoning ? { reasoning: item.reasoning } : {})
        }
      })
      const res = await api.addModels(provider.id, payload, 'fetched')
      onAdded(res.provider, res.added)
      onClose()
    } catch (err) {
      setSubmitError(errorMessage(err))
    } finally {
      setAdding(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!adding) onClose()
      }}
      size="lg"
      title="从上游获取模型"
      description={
        <>
          调用上游 <code className="rounded bg-surface-3 px-1 font-mono text-xs">/models</code> 接口发现可用模型。
          {baseUrl ? (
            <>
              {' '}当前地址：<code className="break-all rounded bg-surface-3 px-1 font-mono text-xs">{baseUrl}</code>
            </>
          ) : null}
        </>
      }
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
          <Download className="h-4.5 w-4.5" />
        </span>
      }
      footer={
        <>
          {result && (
            <span className="mr-auto text-xs text-ink-3">
              已选 <span className="font-semibold text-ink">{selected.size}</span> 个模型
            </span>
          )}
          <Button variant="secondary" size="sm" onClick={onClose} disabled={adding}>
            取消
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={handleAdd}
            loading={adding}
            disabled={loading || selected.size === 0}
            icon={<Plus className="h-4 w-4" />}
          >
            添加 {selected.size > 0 ? `${selected.size} ` : ''}个模型
          </Button>
        </>
      }
    >
      {loading ? (
        <div className="flex flex-col items-center justify-center gap-3 py-12 text-center">
          <Spinner className="h-6 w-6 text-brand" />
          <div className="text-sm font-medium text-ink">正在从上游获取模型列表…</div>
          <div className="text-xs text-ink-3">取决于网络与模型数量，可能需要几秒钟</div>
        </div>
      ) : error ? (
        <div className="space-y-3">
          <Notice tone="err">
            <span className="font-semibold">获取失败</span>
            <span className="mx-1.5 opacity-40">·</span>
            <span>{error}</span>
          </Notice>
          <div className="flex items-center justify-between gap-3 rounded-xl bg-surface-2 px-3.5 py-3 text-xs leading-relaxed text-ink-2">
            <span>请确认 API 地址、密钥与网络连接；也可以先保存设置再重试，或改用手动添加模型。</span>
            <Button variant="secondary" size="sm" onClick={load} icon={<RotateCcw className="h-3.5 w-3.5" />}>
              重试
            </Button>
          </div>
        </div>
      ) : result ? (
        <div className="space-y-3">
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="text-[13px] text-ink-2">
              上游共返回 <span className="font-semibold text-ink">{result.total}</span> 个模型，其中{' '}
              <span className="font-semibold text-brand">{newCount}</span> 个尚未添加。
            </div>
            <button
              type="button"
              onClick={toggleAllVisible}
              disabled={visibleNewIds.length === 0}
              className="self-start text-xs font-medium text-brand hover:underline disabled:cursor-not-allowed disabled:text-ink-3 disabled:no-underline sm:self-auto"
            >
              {allVisibleSelected ? '取消全选当前列表' : `全选当前列表（${visibleNewIds.length}）`}
            </button>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-3" />
              <Input
                inputSize="sm"
                value={keyword}
                onChange={(event) => setKeyword(event.target.value)}
                placeholder="筛选模型 ID…"
                className="pl-8"
              />
            </div>
            <label className="inline-flex shrink-0 cursor-pointer select-none items-center gap-2 text-xs text-ink-2">
              <input
                type="checkbox"
                checked={hideExisting}
                onChange={(event) => setHideExisting(event.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--brand)]"
              />
              隐藏已添加的模型
            </label>
          </div>

          {visible.length === 0 ? (
            <div className="rounded-xl border border-dashed border-line-strong px-4 py-10 text-center text-[13px] text-ink-2">
              {result.total === 0 ? '上游返回了空的模型列表。' : '没有可显示的模型，试试关闭「隐藏已添加的模型」或清空搜索关键字。'}
            </div>
          ) : (
            <ul className="scroll-area max-h-[min(46vh,360px)] divide-y divide-line overflow-y-auto rounded-xl border border-line bg-surface-2/40">
              {visible.map((model) => {
                const added = existing.has(model.id)
                const checked = selected.has(model.id)
                return (
                  <li key={model.id}>
                    <label
                      className={cn(
                        'flex items-start gap-2.5 px-3 py-2.5 transition-colors',
                        added ? 'cursor-default opacity-60' : 'cursor-pointer hover:bg-surface-3/60'
                      )}
                    >
                      <input
                        type="checkbox"
                        checked={added || checked}
                        disabled={added}
                        onChange={() => toggle(model.id)}
                        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--brand)]"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="break-all font-mono text-xs font-medium text-ink">{model.id}</span>
                          {added && <Badge tone="neutral">已添加</Badge>}
                        </span>
                        {model.name && model.name !== model.id && (
                          <span className="mt-0.5 block truncate text-[11px] text-ink-3">{model.name}</span>
                        )}
                      </span>
                    </label>
                  </li>
                )
              })}
            </ul>
          )}

          {submitError && <Notice tone="err">{submitError}</Notice>}

          {result.triedEndpoint && (
            <div className="truncate font-mono text-[11px] text-ink-3" title={result.triedEndpoint}>
              请求接口：{result.triedEndpoint}
            </div>
          )}
        </div>
      ) : null}
    </Modal>
  )
}

// ---------------------------------------------------------------------------
// Manually add a model
// ---------------------------------------------------------------------------

function AddModelModal({
  open,
  provider,
  onClose,
  onAdded
}: {
  open: boolean
  provider: ProviderConfig
  onClose: () => void
  onAdded: (provider: ProviderConfig, modelId: string) => void
}) {
  const [modelId, setModelId] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    setModelId('')
    setDisplayName('')
    setError('')
    setSaving(false)
  }, [open])

  const submit = async () => {
    const id = modelId.trim()
    if (!id) {
      setError('请填写模型 ID')
      return
    }
    if (provider.models.some((model) => model.id === id)) {
      setError(`模型「${id}」已经存在于该提供商中`)
      return
    }
    setSaving(true)
    setError('')
    try {
      const res = await api.addModels(provider.id, [{ id, name: displayName.trim() || undefined }], 'manual')
      onAdded(res.provider, id)
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  const previewKind = modelId.trim() ? classifyModelKind({ id: modelId.trim() }) : null

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!saving) onClose()
      }}
      size="md"
      title="手动添加模型"
      description={
        <>
          填写上游服务实际接受的模型 ID。创建后默认开启对外显示，可在列表中点击编辑图标填写显示名称、最大输出、思考档位与输入 / 输出能力。对话、向量嵌入、重排序、图像生成与语音模型均可添加，系统会按 ID 与能力标签自动识别用途。
        </>
      }
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
          <Plus className="h-4.5 w-4.5" />
        </span>
      }
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button variant="primary" size="sm" onClick={submit} loading={saving} icon={<Plus className="h-4 w-4" />}>
            添加模型
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="模型 ID" required hint="将作为 API 请求中的 model 字段发送给上游，例如 gpt-4o-mini、deepseek-chat。">
          <Input
            value={modelId}
            onChange={(event) => setModelId(event.target.value)}
            placeholder="例如：deepseek-chat"
            className="font-mono text-[13px]"
            spellCheck={false}
            autoFocus
            onKeyDown={(event) => {
              if (event.key === 'Enter') void submit()
            }}
          />
          {previewKind && (
            <div className="mt-1.5 text-[11.5px] text-ink-3">
              识别为：<span className="font-medium text-ink-2">{MODEL_KIND_LABELS[previewKind]}</span>
              {previewKind !== 'chat' && (
                <>
                  {' '}· 连接测试接口 <code className="rounded bg-surface-3 px-1 font-mono text-[11px]">{MODEL_KIND_ENDPOINTS[previewKind]}</code>
                </>
              )}
            </div>
          )}
        </Field>
        <Field label="显示名称" hint="仅用于在界面中展示，留空则与模型 ID 相同。">
          <Input
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
            placeholder="例如：DeepSeek Chat（可选）"
            maxLength={200}
          />
        </Field>
        {error && <Notice tone="err">{error}</Notice>}
      </div>
    </Modal>
  )
}
