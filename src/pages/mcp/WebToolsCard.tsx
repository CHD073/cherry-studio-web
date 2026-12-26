import { useCallback, useEffect, useState } from 'react'
import { CircleAlert, CircleCheck, Globe, Plug, RefreshCw, Search, Wrench } from 'lucide-react'
import type { WebSearchProvider, WebToolTestResult, WebToolsConfig } from '../../../shared/types'
import { api, errorMessage } from '../../api'
import { SecretInput } from '../../components/SecretInput'
import {
  Badge,
  Button,
  Card,
  Field,
  Input,
  Notice,
  SectionTitle,
  Select,
  Spinner,
  Switch,
  useToast
} from '../../components/ui'
import { cn, formatDuration } from '../../utils'

const PROVIDER_META: Record<
  WebSearchProvider,
  { label: string; keyPlaceholder: string; basePlaceholder: string; hint: string; needsKey: boolean; needsBase: boolean }
> = {
  tavily: {
    label: 'Tavily',
    keyPlaceholder: 'tvly-...',
    basePlaceholder: 'https://api.tavily.com',
    hint: 'Tavily Search API（POST {base}/search）。Base URL 可留空使用官方地址，也可填写代理或兼容服务地址。',
    needsKey: true,
    needsBase: false
  },
  exa: {
    label: 'Exa',
    keyPlaceholder: 'Exa API Key',
    basePlaceholder: 'https://api.exa.ai',
    hint: 'Exa Search API（POST {base}/search）。Base URL 可留空使用官方地址，也可填写代理或兼容服务地址。',
    needsKey: true,
    needsBase: false
  },
  bocha: {
    label: '博查 Bocha',
    keyPlaceholder: 'sk-...',
    basePlaceholder: 'https://api.bochaai.com/v1',
    hint: '博查 Web Search API（POST {base}/web-search）。Base URL 可留空使用官方地址，也可填写代理地址。',
    needsKey: true,
    needsBase: false
  },
  brave: {
    label: 'Brave Search',
    keyPlaceholder: 'Brave Search API Key',
    basePlaceholder: 'https://api.search.brave.com/res/v1',
    hint: 'Brave Web Search API（GET {base}/web/search）。Base URL 可留空使用官方地址，也可填写代理地址。',
    needsKey: true,
    needsBase: false
  },
  searxng: {
    label: 'SearXNG（自建）',
    keyPlaceholder: '无需 API Key',
    basePlaceholder: 'http://localhost:8080',
    hint: '自建 SearXNG 实例地址（需开启 JSON 输出），例如 http://localhost:8080；无需 API Key。',
    needsKey: false,
    needsBase: true
  }
}

/**
 * Configuration card for the built-in web tools (web_search / web_fetch) that the aggregated MCP
 * gateway exposes without installing any upstream MCP server.
 */
export function WebToolsCard({ onChanged }: { onChanged?: () => void }) {
  const { toast } = useToast()
  const [config, setConfig] = useState<WebToolsConfig | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [toggling, setToggling] = useState(false)
  const [testResult, setTestResult] = useState<WebToolTestResult | null>(null)
  const [provider, setProvider] = useState<WebSearchProvider>('tavily')
  const [apiKey, setApiKey] = useState('')
  const [baseUrl, setBaseUrl] = useState('')

  const apply = useCallback((next: WebToolsConfig) => {
    setConfig(next)
    setProvider(next.search.provider)
    setApiKey(next.search.apiKey)
    setBaseUrl(next.search.baseUrl)
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    try {
      apply(await api.getWebTools())
    } catch (error) {
      setLoadError(errorMessage(error))
    } finally {
      setLoading(false)
    }
  }, [apply])

  useEffect(() => {
    void load()
  }, [load])

  const meta = PROVIDER_META[provider]
  const dirty = Boolean(
    config && (provider !== config.search.provider || apiKey.trim() !== config.search.apiKey || baseUrl.trim() !== config.search.baseUrl)
  )
  const savedSearchUsable = Boolean(config && (config.search.provider === 'searxng' ? config.search.baseUrl : config.search.apiKey))

  const toggleEnabled = async (next: boolean) => {
    setToggling(true)
    try {
      const res = await api.updateWebTools({ enabled: next })
      setConfig(res)
      onChanged?.()
      toast(next ? '内置联网工具已启用' : '内置联网工具已停用')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setToggling(false)
    }
  }

  const save = async () => {
    setSaving(true)
    try {
      const res = await api.updateWebTools({ search: { provider, apiKey: apiKey.trim(), baseUrl: baseUrl.trim() } })
      apply(res)
      setTestResult(null)
      onChanged?.()
      toast('搜索服务配置已保存')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setSaving(false)
    }
  }

  const test = async () => {
    setTesting(true)
    setTestResult(null)
    try {
      const res = await api.testWebTools({ search: { provider, apiKey: apiKey.trim(), baseUrl: baseUrl.trim() } })
      setTestResult(res)
    } catch (error) {
      setTestResult({ ok: false, message: errorMessage(error), latencyMs: 0 })
    } finally {
      setTesting(false)
    }
  }

  const canTest = meta.needsKey ? Boolean(apiKey.trim()) : Boolean(baseUrl.trim())

  return (
    <Card>
      <SectionTitle
        icon={<Wrench className="h-4 w-4" />}
        title={
          <span className="inline-flex flex-wrap items-center gap-2">
            内置联网工具
            {config &&
              (config.enabled ? (
                <Badge tone="ok">已启用</Badge>
              ) : (
                <Badge tone="neutral">已停用</Badge>
              ))}
          </span>
        }
        subtitle="无需安装 MCP 服务器：聚合网关直接向 Agent 提供 web_search（网页搜索）与 web_fetch（网页抓取与正文提取）。web_fetch 开箱可用，web_search 需要配置一个搜索服务。"
        actions={
          <>
            <Button
              variant="ghost"
              size="icon-sm"
              icon={<RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />}
              onClick={() => void load()}
              disabled={loading}
              title="刷新内置联网工具配置"
              aria-label="刷新内置联网工具配置"
            />
            <Switch
              checked={config?.enabled ?? false}
              onChange={(next) => void toggleEnabled(next)}
              disabled={!config || toggling}
              size="md"
              label="启用内置联网工具"
            />
          </>
        }
      />

      {loading && !config && (
        <div className="mt-4 flex items-center gap-2 text-[13px] text-ink-2">
          <Spinner className="h-4 w-4 text-brand" />
          正在载入内置联网工具配置…
        </div>
      )}

      {!config && loadError && (
        <Notice tone="err" className="mt-4">
          {loadError}
        </Notice>
      )}

      {config && (
        <div className="mt-4 space-y-4">
          {!config.enabled && (
            <Notice tone="warn">内置联网工具已停用，聚合网关不会向 Agent 暴露 web_search 与 web_fetch，调用也会返回「未找到工具」。</Notice>
          )}

          <div className="grid gap-4 xl:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)]">
            {/* Search provider form */}
            <div className="rounded-xl border border-line bg-surface-2/40 p-4">
              <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
                <Search className="h-3.5 w-3.5 text-ink-3" />
                web_search 搜索服务
              </div>
              <div className="mt-3 space-y-3">
                <Field label="搜索服务" htmlFor="web-search-provider">
                  <Select
                    id="web-search-provider"
                    value={provider}
                    onChange={(event) => {
                      setProvider(event.target.value as WebSearchProvider)
                      setTestResult(null)
                    }}
                  >
                    {(Object.keys(PROVIDER_META) as WebSearchProvider[]).map((key) => (
                      <option key={key} value={key}>
                        {PROVIDER_META[key].label}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="API Key" htmlFor="web-search-key" hint={meta.needsKey ? meta.hint : 'SearXNG 无需 API Key。'}>
                  <SecretInput
                    value={apiKey}
                    onChange={(value) => {
                      setApiKey(value)
                      setTestResult(null)
                    }}
                    placeholder={meta.needsKey ? meta.keyPlaceholder : '无需 API Key'}
                    ariaLabel="搜索服务 API Key"
                  />
                </Field>
                <Field
                  label={meta.needsBase ? 'SearXNG 地址（必填）' : 'Base URL（可选）'}
                  htmlFor="web-search-base"
                  hint={meta.needsBase ? meta.hint : undefined}
                >
                  <Input
                    id="web-search-base"
                    value={baseUrl}
                    onChange={(event) => {
                      setBaseUrl(event.target.value)
                      setTestResult(null)
                    }}
                    placeholder={meta.basePlaceholder}
                    spellCheck={false}
                  />
                </Field>
              </div>
              <div className="mt-4 flex flex-wrap items-center gap-2">
                <Button variant="primary" size="sm" onClick={() => void save()} loading={saving} disabled={!dirty}>
                  {dirty ? '保存搜索配置' : '已保存'}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Plug className="h-3.5 w-3.5" />}
                  onClick={() => void test()}
                  loading={testing}
                  disabled={!canTest}
                >
                  测试搜索
                </Button>
                {dirty && <span className="text-[11px] text-ink-3">有未保存的修改；测试会使用当前表单中的值。</span>}
              </div>

              {testResult && (
                <Notice
                  tone={testResult.ok ? 'ok' : 'err'}
                  className="mt-3"
                  icon={testResult.ok ? <CircleCheck className="h-4 w-4" /> : <CircleAlert className="h-4 w-4" />}
                >
                  <div>
                    {testResult.message}
                    {testResult.latencyMs > 0 ? `（${formatDuration(testResult.latencyMs)}）` : ''}
                  </div>
                  {testResult.sample && testResult.sample.length > 0 && (
                    <ul className="mt-1.5 space-y-1 text-[11.5px]">
                      {testResult.sample.map((item, index) => (
                        <li key={index} className="truncate">
                          · {item.title} — {item.url}
                        </li>
                      ))}
                    </ul>
                  )}
                </Notice>
              )}
            </div>

            {/* Tool descriptions */}
            <div className="rounded-xl border border-line bg-surface-2/40 p-4">
              <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
                <Globe className="h-3.5 w-3.5 text-ink-3" />
                通过聚合网关暴露的工具
              </div>
              <div className="mt-3 space-y-2.5 text-xs leading-relaxed text-ink-2">
                <div className="flex items-start gap-2">
                  <Badge tone={savedSearchUsable ? 'ok' : 'warn'} className="mt-0.5 shrink-0">
                    web_search
                  </Badge>
                  <span>
                    入参 <code className="rounded bg-surface-3 px-1 font-mono text-[11px]">query</code>、
                    <code className="rounded bg-surface-3 px-1 font-mono text-[11px]">max_results</code>（1-10，默认 5）；返回编号结果列表与{' '}
                    <code className="rounded bg-surface-3 px-1 font-mono text-[11px]">structuredContent.results</code>。
                    {savedSearchUsable ? '' : '当前尚未配置搜索服务，调用时会返回配置提示。'}
                  </span>
                </div>
                <div className="flex items-start gap-2">
                  <Badge tone="ok" className="mt-0.5 shrink-0">
                    web_fetch
                  </Badge>
                  <span>
                    入参 <code className="rounded bg-surface-3 px-1 font-mono text-[11px]">url</code>、
                    <code className="rounded bg-surface-3 px-1 font-mono text-[11px]">max_chars</code>（500-30000，默认 8000）；抓取 http/https 网页并提取标题与正文，自动阻止本机 / 内网地址（SSRF 防护），支持重定向跟踪与 GBK 等常见编码。
                  </span>
                </div>
              </div>
              <p className="mt-3 text-[11.5px] leading-relaxed text-ink-3">
                两个工具无需服务器前缀，任何具备 MCP 访问权限的网关密钥都可以在 /mcp 上看到并调用；调用会写入聚合网关日志（来源显示为「内置联网工具」）。
              </p>
            </div>
          </div>
        </div>
      )}
    </Card>
  )
}