import { useCallback, useEffect, useMemo, useState } from 'react'
import { Boxes, ChevronRight, CircleAlert, Plus, RefreshCw, Search, Sparkles } from 'lucide-react'
import type { ProviderConfig, ProviderPreset } from '../../shared/types'
import { api, errorMessage } from '../api'
import { cn, protocolLabel } from '../utils'
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  PageHeader,
  ProviderAvatar,
  Spinner,
  useToast
} from '../components/ui'
import { AddProviderModal } from './providers/AddProviderModal'
import { CherryCloudCard } from './providers/CherryCloudCard'
import { ProviderDetail } from './providers/ProviderDetail'

const QUICK_ADD_IDS = ['openai', 'anthropic', 'gemini', 'deepseek', 'silicon', 'dashscope', 'moonshot', 'ollama']

export function ProvidersPage({ onOpenGateway }: { onOpenGateway: () => void }) {
  const { toast } = useToast()
  const [presets, setPresets] = useState<ProviderPreset[]>([])
  const [catalogModels, setCatalogModels] = useState(0)
  const [providers, setProviders] = useState<ProviderConfig[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [addOpen, setAddOpen] = useState(false)
  const [initialPresetId, setInitialPresetId] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    try {
      const [catalogRes, providersRes] = await Promise.all([api.catalog(), api.listProviders()])
      setPresets(catalogRes.presets)
      setCatalogModels(catalogRes.catalog.models)
      setProviders(providersRes.providers)
    } catch (error) {
      setLoadError(errorMessage(error))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // Keep the selection valid as providers are added or removed.
  useEffect(() => {
    if (providers.length === 0) {
      if (selectedId !== null) setSelectedId(null)
      return
    }
    if (!selectedId || !providers.some((provider) => provider.id === selectedId)) {
      setSelectedId(providers[0].id)
    }
  }, [providers, selectedId])

  const selected = useMemo(() => providers.find((provider) => provider.id === selectedId) || null, [providers, selectedId])
  const selectedPreset = useMemo(
    () => (selected?.presetId ? presets.find((preset) => preset.id === selected.presetId) : undefined),
    [presets, selected]
  )

  const filteredProviders = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    if (!keyword) return providers
    return providers.filter((provider) =>
      [provider.name, provider.id, provider.baseUrl, protocolLabel(provider.protocol), provider.presetId || ''].some((text) =>
        text.toLowerCase().includes(keyword)
      )
    )
  }, [providers, search])

  const quickPresets = useMemo(
    () => QUICK_ADD_IDS.map((id) => presets.find((preset) => preset.id === id)).filter(Boolean) as ProviderPreset[],
    [presets]
  )

  const openAdd = (presetId: string | null = null) => {
    setInitialPresetId(presetId)
    setAddOpen(true)
  }

  const handleUpdated = (next: ProviderConfig) => {
    setProviders((prev) => prev.map((provider) => (provider.id === next.id ? next : provider)))
  }

  const handleCreated = (provider: ProviderConfig) => {
    setProviders((prev) => [...prev, provider])
    setSelectedId(provider.id)
    setAddOpen(false)
    setInitialPresetId(null)
    toast(`已添加 ${provider.name}，可以测试连接或拉取模型`)
  }

  const handleDeleted = (id: string) => {
    setProviders((prev) => prev.filter((provider) => provider.id !== id))
  }

  return (
    <div>
      <PageHeader
        title="模型服务"
        description="管理模型供应商：配置 API 地址与密钥，拉取或添加模型并控制启停。所有已启用的模型都会自动接入 API 网关。"
        actions={
          <>
            <Button variant="ghost" size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => void load()} loading={loading} className="hidden sm:inline-flex">
              刷新
            </Button>
            <Button variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} onClick={() => openAdd(null)}>
              添加提供商
            </Button>
          </>
        }
      />

      <CherryCloudCard onOpenGateway={onOpenGateway} />

      {loading && providers.length === 0 ? (
        <Card className="flex flex-col items-center justify-center gap-3 py-20">
          <Spinner className="h-6 w-6 text-brand" />
          <div className="text-sm text-ink-2">正在加载供应商目录与配置…</div>
        </Card>
      ) : loadError && providers.length === 0 ? (
        <Card className="flex flex-col items-center justify-center gap-3 py-16 text-center">
          <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-err-soft text-err">
            <CircleAlert className="h-6 w-6" />
          </span>
          <div className="text-base font-semibold text-ink">加载失败</div>
          <div className="max-w-md text-[13px] leading-relaxed text-ink-2">{loadError}</div>
          <Button variant="primary" size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => void load()}>
            重试
          </Button>
        </Card>
      ) : providers.length === 0 ? (
        <Card padded={false} className="overflow-hidden">
          <div className="grid-dots border-b border-line bg-surface-2/50 px-6 py-10 sm:px-10 sm:py-12">
            <EmptyState
              className="border-0 bg-transparent py-0"
              icon={<Boxes className="h-6 w-6" />}
              title="还没有模型供应商"
              description={
                <>
                  从内置预设开始，或接入任意 OpenAI / Anthropic / Gemini 兼容服务。添加并启用模型后，即可通过统一的 API 网关调用。
                </>
              }
            >
              <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => openAdd(null)}>
                添加提供商
              </Button>
              <Button variant="secondary" onClick={onOpenGateway}>
                查看 API 网关
              </Button>
            </EmptyState>
          </div>
          {quickPresets.length > 0 && (
            <div className="px-6 py-5 sm:px-10">
              <div className="flex flex-wrap items-center gap-2 text-xs text-ink-3">
                <span className="inline-flex items-center gap-1.5 font-medium text-ink-2">
                  <Sparkles className="h-3.5 w-3.5 text-brand" /> 快速添加常用供应商
                </span>
                <span className="hidden sm:inline">·</span>
                <span>
                  共 {presets.length} 个内置预设，模型目录包含 {catalogModels} 个基础模型
                </span>
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                {quickPresets.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => openAdd(preset.id)}
                    className="group inline-flex items-center gap-2 rounded-xl border border-line bg-surface py-1.5 pl-1.5 pr-3 text-[13px] font-medium text-ink shadow-xs transition-all hover:border-brand/40 hover:bg-brand-soft/40"
                  >
                    <ProviderAvatar name={preset.name} color={preset.color} size="xs" />
                    <span>{preset.name}</span>
                    <Plus className="h-3.5 w-3.5 text-ink-3 transition-colors group-hover:text-brand" />
                  </button>
                ))}
              </div>
            </div>
          )}
        </Card>
      ) : (
        <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[300px_minmax(0,1fr)] xl:grid-cols-[320px_minmax(0,1fr)]">
          <Card
            padded={false}
            className="flex max-h-[340px] flex-col overflow-hidden lg:sticky lg:top-6 lg:max-h-[calc(100vh-3rem)]"
          >
            <div className="border-b border-line px-3 pb-3 pt-3.5">
              <div className="flex items-center justify-between gap-2 px-1">
                <div className="flex items-center gap-1.5">
                  <h2 className="text-[13px] font-semibold text-ink">已添加的提供商</h2>
                  <Badge tone="neutral">{providers.length}</Badge>
                </div>
                <Button
                  variant="soft"
                  size="icon-sm"
                  icon={<Plus className="h-4 w-4" />}
                  onClick={() => openAdd(null)}
                  title="添加提供商"
                  aria-label="添加提供商"
                />
              </div>
              <div className="relative mt-2.5">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-3" />
                <Input
                  inputSize="sm"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="搜索已添加的提供商…"
                  className="pl-8"
                />
              </div>
            </div>
            <div className="scroll-area flex-1 space-y-1 overflow-y-auto p-2">
              {filteredProviders.length === 0 ? (
                <div className="px-3 py-8 text-center text-xs text-ink-2">
                  没有匹配「{search}」的提供商。
                  <button
                    type="button"
                    className="ml-1 font-medium text-brand hover:underline"
                    onClick={() => setSearch('')}
                  >
                    清除搜索
                  </button>
                </div>
              ) : (
                filteredProviders.map((provider) => {
                  const active = provider.id === selectedId
                  const enabledModels = provider.models.filter((model) => model.enabled).length
                  return (
                    <button
                      key={provider.id}
                      type="button"
                      onClick={() => setSelectedId(provider.id)}
                      className={cn(
                        'group flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left transition-colors',
                        active ? 'bg-brand-soft' : 'hover:bg-surface-2'
                      )}
                    >
                      <ProviderAvatar name={provider.name} color={provider.color} size="sm" />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className={cn('truncate text-[13px] font-semibold', active ? 'text-brand' : 'text-ink')}>
                            {provider.name}
                          </span>
                          {!provider.enabled && (
                            <span className="shrink-0 rounded bg-surface-3 px-1 py-px text-[10px] font-medium text-ink-3">停用</span>
                          )}
                        </span>
                        <span className="mt-0.5 flex items-center gap-1.5 text-[11px] text-ink-3">
                          <span>{protocolLabel(provider.protocol)}</span>
                          <span className="opacity-50">·</span>
                          <span className={cn(enabledModels === 0 && 'text-warn')}>{enabledModels} 个已启用模型</span>
                        </span>
                      </span>
                      <ChevronRight
                        className={cn(
                          'h-4 w-4 shrink-0 transition-colors',
                          active ? 'text-brand' : 'text-ink-3/50 group-hover:text-ink-3'
                        )}
                      />
                    </button>
                  )
                })
              )}
            </div>
            <div className="border-t border-line bg-surface-2/50 px-3.5 py-2.5 text-[11px] leading-relaxed text-ink-3">
              配置保存在本机 <code className="font-mono">data/</code> 目录，密钥已加密存储。
            </div>
          </Card>

          <div className="min-w-0">
            {selected ? (
              <ProviderDetail
                key={selected.id}
                provider={selected}
                preset={selectedPreset}
                onUpdated={handleUpdated}
                onDeleted={handleDeleted}
                onOpenGateway={onOpenGateway}
              />
            ) : (
              <Card className="py-10">
                <EmptyState
                  compact
                  className="border-0 bg-transparent py-6"
                  icon={<Boxes className="h-5 w-5" />}
                  title="选择左侧的提供商"
                  description="查看并编辑它的连接配置与模型列表。"
                />
              </Card>
            )}
          </div>
        </div>
      )}

      <AddProviderModal
        open={addOpen}
        presets={presets}
        existingPresetIds={providers.map((provider) => provider.presetId).filter(Boolean) as string[]}
        initialPresetId={initialPresetId}
        onClose={() => {
          setAddOpen(false)
          setInitialPresetId(null)
        }}
        onCreated={handleCreated}
      />
    </div>
  )
}
