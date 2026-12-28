import { useCallback, useEffect, useMemo, useState } from 'react'
import { Boxes, ChevronRight, CircleAlert, Cloud, Plus, RefreshCw, Search, Sparkles } from 'lucide-react'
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
import { CherryCloudCard, type CherryCloudSummary } from './providers/CherryCloudCard'
import { ProviderDetail } from './providers/ProviderDetail'

const QUICK_ADD_IDS = ['openai', 'anthropic', 'gemini', 'deepseek', 'silicon', 'dashscope', 'moonshot', 'ollama']
/** Virtual selection key for the Cherry Plus account workspace. */
const CLOUD_KEY = '__cherry_cloud__'

function cherrySubtitle(summary: CherryCloudSummary | null): string {
  if (!summary) return 'Cherry Cloud 账号登录'
  if (summary.phase === 'pending') return '等待浏览器授权…'
  if (summary.phase === 'signed-in') {
    const plan = summary.planName || '已登录'
    const models = `${summary.modelCount} 个模型`
    return summary.enabled ? `${plan} · ${models}` : `${plan} · 已停用`
  }
  return '未登录 · 登录后自动接入模型'
}

/**
 * Model services page: a left list with the Cherry Plus account and configured providers, and a
 * right workspace. Providers open on their model list and keep connection settings on a second tab
 * so the page never dumps every form at once.
 */
export function ProvidersPage({ onOpenGateway }: { onOpenGateway: () => void }) {
  const { toast } = useToast()
  const [presets, setPresets] = useState<ProviderPreset[]>([])
  const [catalogModels, setCatalogModels] = useState(0)
  const [providers, setProviders] = useState<ProviderConfig[]>([])
  const [cherry, setCherry] = useState<CherryCloudSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(() =>
    typeof window !== 'undefined' && window.location.hash.includes('cherry=') ? CLOUD_KEY : null
  )
  const [search, setSearch] = useState('')
  const [addOpen, setAddOpen] = useState(false)
  const [initialPresetId, setInitialPresetId] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    try {
      const [catalogRes, providersRes, cherryRes] = await Promise.all([
        api.catalog(),
        api.listProviders(),
        api.getCherryCloud().catch(() => null)
      ])
      setPresets(catalogRes.presets)
      setCatalogModels(catalogRes.catalog.models)
      setProviders(providersRes.providers)
      if (cherryRes) {
        setCherry({
          phase: cherryRes.phase,
          connected: Boolean(cherryRes.connected),
          enabled: cherryRes.enabled !== false,
          planName: cherryRes.plan?.name,
          modelCount: cherryRes.models.length
        })
      }
    } catch (error) {
      setLoadError(errorMessage(error))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // Keep the selection valid as providers are added or removed. The Cherry Plus account stays valid.
  useEffect(() => {
    if (selectedId === CLOUD_KEY) return
    if (providers.length === 0) {
      if (selectedId !== null) setSelectedId(null)
      return
    }
    if (!selectedId || !providers.some((provider) => provider.id === selectedId)) {
      setSelectedId(providers[0].id)
    }
  }, [providers, selectedId])

  const selected = useMemo(() => providers.find((provider) => provider.id === selectedId) || null, [providers, selectedId])
  const cloudSelected = selectedId === CLOUD_KEY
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

  const handleCherrySummary = useCallback((summary: CherryCloudSummary) => setCherry(summary), [])

  const cherryPhase = cherry?.phase || 'signed-out'
  const cherryBadge =
    cherryPhase === 'signed-in' ? (
      <Badge tone="ok">已登录</Badge>
    ) : cherryPhase === 'pending' ? (
      <Badge tone="warn">授权中</Badge>
    ) : (
      <Badge tone="neutral">未登录</Badge>
    )

  return (
    <div>
      <PageHeader
        eyebrow="模型与网关"
        title="模型服务"
        description="左侧选择账号或供应商，右侧管理模型列表与连接设置。"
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
      ) : (
        <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[280px_minmax(0,1fr)] 2xl:grid-cols-[300px_minmax(0,1fr)]">
          {/* Left list: account + providers */}
          <Card
            padded={false}
            className="flex max-h-[360px] flex-col overflow-hidden xl:sticky xl:top-6 xl:max-h-[calc(100vh-3rem)]"
          >
            <div className="border-b border-line px-3 pb-3 pt-3.5">
              <div className="px-1 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-ink-3">账号</div>
              <button
                type="button"
                onClick={() => setSelectedId(CLOUD_KEY)}
                aria-current={cloudSelected ? 'true' : undefined}
                className={cn(
                  'group mt-1.5 flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2.5 text-left transition-colors',
                  cloudSelected ? 'bg-brand-soft' : 'hover:bg-surface-2'
                )}
              >
                <span
                  className={cn(
                    'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors',
                    cloudSelected ? 'bg-brand text-white dark:text-[#22090d]' : 'bg-brand-soft text-brand'
                  )}
                >
                  <Cloud className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className={cn('truncate text-[13px] font-semibold', cloudSelected ? 'text-brand' : 'text-ink')}>Cherry Plus</span>
                    {cherryBadge}
                  </span>
                  <span className="mt-0.5 block truncate text-[11px] text-ink-3">{cherrySubtitle(cherry)}</span>
                </span>
                <ChevronRight className={cn('h-4 w-4 shrink-0 transition-colors', cloudSelected ? 'text-brand' : 'text-ink-3/50 group-hover:text-ink-3')} />
              </button>
            </div>

            <div className="border-b border-line px-3 pb-3 pt-3">
              <div className="flex items-center justify-between gap-2 px-1">
                <div className="flex items-center gap-1.5">
                  <h2 className="text-[13px] font-semibold text-ink">模型提供商</h2>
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
                  aria-label="搜索已添加的提供商"
                />
              </div>
            </div>

            <div className="scroll-area flex-1 space-y-1 overflow-y-auto p-2">
              {providers.length === 0 ? (
                <div className="px-3 py-6 text-center text-xs leading-relaxed text-ink-2">
                  还没有模型提供商。
                  <button type="button" className="ml-1 font-medium text-brand hover:underline" onClick={() => openAdd(null)}>
                    添加提供商
                  </button>
                </div>
              ) : filteredProviders.length === 0 ? (
                <div className="px-3 py-6 text-center text-xs text-ink-2">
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
                  const totalModels = provider.models.length
                  const publicModels = provider.models.filter((model) => model.enabled).length
                  return (
                    <button
                      key={provider.id}
                      type="button"
                      onClick={() => setSelectedId(provider.id)}
                      aria-current={active ? 'true' : undefined}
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
                          <span className={cn(totalModels === 0 && 'text-warn')}>
                            {totalModels === 0 ? '0 个模型' : `${publicModels}/${totalModels} 对外`}
                          </span>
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

          {/* Right workspace */}
          <div className="min-w-0">
            {cloudSelected ? (
              <Card padded={false} className="overflow-hidden">
                <CherryCloudCard embedded onOpenGateway={onOpenGateway} onStatusChange={handleCherrySummary} />
              </Card>
            ) : selected ? (
              <Card padded={false} className="overflow-hidden">
                <ProviderDetail
                  key={selected.id}
                  provider={selected}
                  preset={selectedPreset}
                  onUpdated={handleUpdated}
                  onDeleted={handleDeleted}
                  onOpenGateway={onOpenGateway}
                />
              </Card>
            ) : (
              <Card padded={false} className="overflow-hidden">
                <div className="grid-dots border-b border-line bg-surface-2/50 px-6 py-10 sm:px-10 sm:py-12">
                  <EmptyState
                    className="border-0 bg-transparent py-0"
                    icon={<Boxes className="h-6 w-6" />}
                    title="还没有模型供应商"
                    description="从内置预设开始，或接入任意 OpenAI / Anthropic / Gemini 兼容服务。也可以先登录 Cherry Plus 账号，直接使用已授权的模型。"
                  >
                    <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => openAdd(null)}>
                      添加提供商
                    </Button>
                    <Button variant="secondary" icon={<Cloud className="h-4 w-4" />} onClick={() => setSelectedId(CLOUD_KEY)}>
                      查看 Cherry Plus 账号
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
