import { useCallback, useEffect, useState } from 'react'
import { CircleAlert, CircleCheck, Globe, Plug, RefreshCw, Search, Wrench } from 'lucide-react'
import type { WebSearchProvider, WebToolTestResult, WebToolsConfig } from '../../../shared/types'
import { api, errorMessage } from '../../api'
import { SecretInput } from '../../components/SecretInput'
import {
  Badge,
  Button,
  Card,
  Disclosure,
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
    hint: 'Base URL 可留空使用官方地址，或填写代理地址。',
    needsKey: true,
    needsBase: false
  },
  'tavily-proxy': {
    label: 'Tavily Proxy（MCP）',
    keyPlaceholder: 'Bearer Token（无需写 Bearer 前缀）',
    basePlaceholder: 'https://tavily.xlan.xyz/mcp',
    hint: '填写 Streamable HTTP MCP 地址，留空使用默认 https://tavily.xlan.xyz/mcp；web_search 调用其中的 tavily-search 工具。',
    needsKey: true,
    needsBase: false
  },
  exa: {
    label: 'Exa',
    keyPlaceholder: 'Exa API Key',
    basePlaceholder: 'https://api.exa.ai',
    hint: 'Base URL 可留空使用官方地址，或填写代理地址。',
    needsKey: true,
    needsBase: false
  },
  bocha: {
    label: '博查 Bocha',
    keyPlaceholder: 'sk-...',
    basePlaceholder: 'https://api.bochaai.com/v1',
    hint: 'Base URL 可留空使用官方地址，或填写代理地址。',
    needsKey: true,
    needsBase: false
  },
  brave: {
    label: 'Brave Search',
    keyPlaceholder: 'Brave Search API Key',
    basePlaceholder: 'https://api.search.brave.com/res/v1',
    hint: 'Base URL 可留空使用官方地址，或填写代理地址。',
    needsKey: true,
    needsBase: false
  },
  searxng: {
    label: 'SearXNG（自建）',
    keyPlaceholder: '无需 API Key',
    basePlaceholder: 'http://localhost:8080',
    hint: '填写已开启 JSON 输出的自建 SearXNG 地址，无需 API Key。',
    needsKey: false,
    needsBase: true
  }
}

/**
 * Built-in web tools configuration (web_search & web_fetch) exposed directly on `/mcp`.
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
  const savedSearchHint =
    config?.search.provider === 'tavily-proxy'
      ? '通过 Tavily Proxy MCP 的 tavily-search 检索网页'
      : '通过上方搜索服务检索网页'

  return (
    <div className="space-y-5">
      <Card>
        <SectionTitle
          icon={<Wrench className="h-4 w-4" />}
          title={
            <span className="inline-flex flex-wrap items-center gap-2">
              内置联网工具
              {config && <Badge tone={config.enabled ? 'ok' : 'neutral'}>{config.enabled ? '已启用' : '已停用'}</Badge>}
            </span>
          }
          subtitle="聚合网关直接提供 web_search（网页搜索）与 web_fetch（网页抓取），无需安装额外 MCP 服务器。"
          actions={
            <>
              <Button
                variant="ghost"
                size="icon-sm"
                icon={<RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />}
                onClick={() => void load()}
                disabled={loading}
                title="刷新配置"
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

        {loading && !config ? (
          <div className="mt-4 flex items-center gap-2 text-[13px] text-ink-2">
            <Spinner className="h-4 w-4 text-brand" />
            正在载入配置…
          </div>
        ) : !config && loadError ? (
          <Notice tone="err" className="mt-4">
            {loadError}
          </Notice>
        ) : config ? (
          <div className="mt-5 space-y-5">
            {!config.enabled && (
              <Notice tone="warn">内置联网工具已停用，Agent 无法通过 /mcp 调用 web_search 或 web_fetch。</Notice>
            )}

            <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]">
              {/* Search provider configuration */}
              <div className="min-w-0 space-y-4">
                <div className="flex items-center gap-1.5 text-[13.5px] font-semibold text-ink">
                  <Search className="h-4 w-4 text-ink-3" />
                  web_search 搜索服务
                </div>
                <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                  <Field label="搜索服务商" htmlFor="web-search-provider" className="sm:col-span-2">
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
                  <Field label="API Key" htmlFor="web-search-key" hint={meta.needsKey ? undefined : 'SearXNG 无需 API Key'}>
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
                  <Field label={meta.needsBase ? 'SearXNG 地址（必填）' : 'Base URL（可选）'} htmlFor="web-search-base" hint={meta.hint}>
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

                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="primary" size="sm" onClick={() => void save()} loading={saving} disabled={!dirty}>
                    {dirty ? '保存搜索配置' : '已保存'}
                  </Button>
                  <Button variant="secondary" size="sm" icon={<Plug className="h-3.5 w-3.5" />} onClick={() => void test()} loading={testing} disabled={!canTest}>
                    测试搜索
                  </Button>
                  {dirty && <span className="text-xs text-warn">有未保存的修改</span>}
                </div>

                {testResult && (
                  <Notice
                    tone={testResult.ok ? 'ok' : 'err'}
                    icon={testResult.ok ? <CircleCheck className="h-4 w-4" /> : <CircleAlert className="h-4 w-4" />}
                  >
                    <div>
                      {testResult.message}
                      {testResult.latencyMs > 0 ? `（${formatDuration(testResult.latencyMs)}）` : ''}
                    </div>
                    {testResult.sample && testResult.sample.length > 0 && (
                      <ul className="mt-1.5 space-y-1 text-xs">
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

              {/* Clean tool status summary */}
              <div className="min-w-0 space-y-3 rounded-xl border border-line bg-surface-2/50 p-4">
                <div className="flex items-center gap-1.5 text-[13.5px] font-semibold text-ink">
                  <Globe className="h-4 w-4 text-ink-3" />
                  暴露工具状态
                </div>
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-line bg-surface px-3 py-2.5">
                    <div>
                      <code className="font-mono text-xs font-semibold text-ink">web_search</code>
                      <p className="mt-0.5 text-xs text-ink-3">{savedSearchHint}</p>
                    </div>
                    <Badge tone={savedSearchUsable ? 'ok' : 'warn'}>{savedSearchUsable ? '就绪' : '待配置'}</Badge>
                  </div>
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-line bg-surface px-3 py-2.5">
                    <div>
                      <code className="font-mono text-xs font-semibold text-ink">web_fetch</code>
                      <p className="mt-0.5 text-xs text-ink-3">抓取网页正文（内置 SSRF 防护）</p>
                    </div>
                    <Badge tone="ok">开箱可用</Badge>
                  </div>
                </div>
                <Disclosure title="工具入参与调用说明" className="bg-surface">
                  <ul className="list-disc space-y-1.5 pl-4 text-xs">
                    <li>
                      <code className="font-mono">web_search</code>：入参 <code className="font-mono">query</code>、<code className="font-mono">max_results</code>（1–10，默认 5）。
                    </li>
                    <li>
                      <code className="font-mono">web_fetch</code>：入参 <code className="font-mono">url</code>、<code className="font-mono">max_chars</code>（500–30000，默认 8000），自动拦截内网地址。
                    </li>
                    <li>两个工具无需服务器前缀，由所有具备 MCP 权限的密钥共享调用。</li>
                  </ul>
                </Disclosure>
              </div>
            </div>
          </div>
        ) : null}
      </Card>
    </div>
  )
}