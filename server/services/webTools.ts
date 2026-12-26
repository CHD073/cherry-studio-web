/**
 * Built-in web tools used by the aggregated MCP gateway.
 *
 *  - `runWebSearch`: multi-provider web search (Tavily / Exa / Bocha / Brave / SearXNG)
 *  - `fetchWebPage`: SSRF-guarded page fetcher with readable-text extraction
 *
 * No external dependencies: HTML cleaning is heuristic (main/article preference + tag stripping).
 */
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { WebSearchProvider, WebToolsConfig, WebToolTestResult } from '../../shared/types'
import { GatewayError } from './llm'

export interface WebSearchResultItem {
  title: string
  url: string
  snippet: string
}

export interface WebSearchOutcome {
  provider: WebSearchProvider
  query: string
  results: WebSearchResultItem[]
}

export interface WebFetchOutcome {
  url: string
  finalUrl: string
  title: string
  mimeType: string
  content: string
  truncated: boolean
}

export const WEB_SEARCH_PROVIDERS: WebSearchProvider[] = ['tavily', 'exa', 'bocha', 'brave', 'searxng']

const PROVIDER_DEFAULTS: Record<WebSearchProvider, { baseUrl: string; requiresKey: boolean }> = {
  tavily: { baseUrl: 'https://api.tavily.com', requiresKey: true },
  exa: { baseUrl: 'https://api.exa.ai', requiresKey: true },
  bocha: { baseUrl: 'https://api.bochaai.com/v1', requiresKey: true },
  brave: { baseUrl: 'https://api.search.brave.com/res/v1', requiresKey: true },
  searxng: { baseUrl: '', requiresKey: false }
}

export function normalizeWebSearchProvider(value: unknown): WebSearchProvider {
  const provider = String(value ?? '').trim().toLowerCase()
  if (provider === 'bochaai' || provider === 'bocha-ai') return 'bocha'
  if ((WEB_SEARCH_PROVIDERS as string[]).includes(provider)) return provider as WebSearchProvider
  throw new GatewayError('不支持的搜索服务提供商，可选：tavily、exa、bocha、brave、searxng', 400, 'invalid_input')
}

function providerLabel(provider: WebSearchProvider): string {
  switch (provider) {
    case 'tavily':
        return 'Tavily'
    case 'exa':
      return 'Exa'
    case 'bocha':
      return '博查 Bocha'
    case 'brave':
      return 'Brave Search'
    default:
      return 'SearXNG'
  }
}

function resolveSearchBase(provider: WebSearchProvider, baseUrl: string): string {
  const base = String(baseUrl || PROVIDER_DEFAULTS[provider].baseUrl || '')
    .trim()
    .replace(/\/+$/, '')
  if (!base) {
    throw new GatewayError(
      '尚未配置 SearXNG 地址：请在「MCP 服务器」页的「内置联网工具」卡片中填写自建 SearXNG 实例地址。',
      400,
      'web_search_not_configured'
    )
  }
  return base
}

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function describeFetchError(error: any): string {
  const cause = error?.cause
  const code = cause?.code || error?.code || ''
  if (code === 'ENOTFOUND') return '无法解析域名'
  if (code === 'ECONNREFUSED') return '连接被拒绝'
  if (code === 'ETIMEDOUT' || error?.name === 'TimeoutError') return '请求超时'
  if (code === 'ECONNRESET') return '连接被重置'
  return cause?.message || error?.message || String(error)
}

// ---------------------------------------------------------------------------
// Text helpers shared by search snippets and web_fetch
// ---------------------------------------------------------------------------

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&hellip;/gi, '…')
}

function cleanText(text: unknown): string {
  return decodeEntities(String(text ?? '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

function extractTitle(html: string): string {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  return match ? cleanText(match[1]).slice(0, 300) : ''
}

/** Heuristic HTML → readable plain text. Prefers <article>/<main> when it holds enough content. */
export function htmlToReadableText(html: string): { title: string; text: string } {
  const title = extractTitle(html)
  let body = html
  const mainMatch = /<(article|main)\b[^>]*>([\s\S]*?)<\/\1>/i.exec(html)
  if (mainMatch && mainMatch[2].trim().length > 100) body = mainMatch[0]
  body = body
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg|canvas|iframe|object|embed|head)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|section|article|main|header|footer|aside|nav|h[1-6]|tr|ul|ol|table|blockquote|pre)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(td|th)>/gi, ' | ')
    .replace(/<[^>]+>/g, ' ')
  const text = decodeEntities(body)
    .replace(/[ \t\f\v\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { title, text }
}

// ---------------------------------------------------------------------------
// Web search
// ---------------------------------------------------------------------------

async function parseJsonResponse(res: Response, label: string): Promise<any> {
  if (!res.ok) {
    const text = (await res.text().catch(() => '')).slice(0, 2000)
    let detail = ''
    try {
      const parsed = JSON.parse(text)
      detail =
        parsed?.error?.message ||
        parsed?.error?.error?.message ||
        (typeof parsed?.error === 'string' ? parsed.error : '') ||
        parsed?.message ||
        ''
    } catch {
      // not JSON
    }
    if (!detail) detail = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240)
    throw new GatewayError(
      `${label} 返回 HTTP ${res.status}${detail ? `：${detail}` : ''}`,
      res.status === 429 ? 429 : 502,
      'web_search_failed'
    )
  }
  try {
    return await res.json()
  } catch {
    throw new GatewayError(`${label} 返回的不是有效 JSON`, 502, 'web_search_failed')
  }
}

function toResult(title: unknown, url: unknown, snippet: unknown): WebSearchResultItem {
  return {
    title: cleanText(title) || String(url || '未命名结果').slice(0, 120),
    url: String(url || '').trim(),
    snippet: cleanText(snippet).slice(0, 800)
  }
}

async function searchTavily(base: string, apiKey: string, query: string, count: number, signal: AbortSignal): Promise<WebSearchResultItem[]> {
  const res = await fetch(`${base}/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ query, max_results: count, search_depth: 'basic', include_answer: false }),
    signal
  })
  const json = await parseJsonResponse(res, 'Tavily')
  return (Array.isArray(json?.results) ? json.results : []).map((item: any) =>
    toResult(item?.title, item?.url, item?.content ?? item?.snippet ?? item?.raw_content)
  )
}

async function searchExa(base: string, apiKey: string, query: string, count: number, signal: AbortSignal): Promise<WebSearchResultItem[]> {
  const res = await fetch(`${base}/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
    body: JSON.stringify({ query, numResults: count, contents: { text: { maxCharacters: 600 } } }),
    signal
  })
  const json = await parseJsonResponse(res, 'Exa')
  return (Array.isArray(json?.results) ? json.results : []).map((item: any) =>
    toResult(item?.title, item?.url, item?.text ?? item?.summary ?? (Array.isArray(item?.highlights) ? item.highlights.join('\n') : ''))
  )
}

async function searchBocha(base: string, apiKey: string, query: string, count: number, signal: AbortSignal): Promise<WebSearchResultItem[]> {
  const res = await fetch(`${base}/web-search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ query, summary: true, count }),
    signal
  })
  const json = await parseJsonResponse(res, '博查 Bocha')
  const pages = json?.data?.webPages?.value || json?.data?.webPages || json?.webPages?.value || []
  return (Array.isArray(pages) ? pages : []).map((item: any) =>
    toResult(item?.name ?? item?.title, item?.url, item?.summary ?? item?.snippet)
  )
}

async function searchBrave(base: string, apiKey: string, query: string, count: number, signal: AbortSignal): Promise<WebSearchResultItem[]> {
  const url = new URL(`${base}/web/search`)
  url.searchParams.set('q', query)
  url.searchParams.set('count', String(count))
  const res = await fetch(url, { headers: { Accept: 'application/json', 'X-Subscription-Token': apiKey }, signal })
  const json = await parseJsonResponse(res, 'Brave Search')
  return (Array.isArray(json?.web?.results) ? json.web.results : []).map((item: any) =>
    toResult(item?.title, item?.url, item?.description)
  )
}

async function searchSearxng(base: string, query: string, count: number, signal: AbortSignal): Promise<WebSearchResultItem[]> {
  const url = new URL(`${base}/search`)
  url.searchParams.set('q', query)
  url.searchParams.set('format', 'json')
  const res = await fetch(url, { headers: { Accept: 'application/json' }, signal })
  const json = await parseJsonResponse(res, 'SearXNG')
  return (Array.isArray(json?.results) ? json.results : []).slice(0, count).map((item: any) =>
    toResult(item?.title, item?.url, item?.content ?? item?.snippet)
  )
}

export async function runWebSearch(
  search: WebToolsConfig['search'],
  query: string,
  maxResults = 5,
  signal?: AbortSignal
): Promise<WebSearchOutcome> {
  const provider = normalizeWebSearchProvider(search.provider)
  const defaults = PROVIDER_DEFAULTS[provider]
  const apiKey = String(search.apiKey || '').trim()
  if (defaults.requiresKey && !apiKey) {
    throw new GatewayError(
      `尚未配置网页搜索服务：${providerLabel(provider)} 需要 API Key。请在「MCP 服务器」页的「内置联网工具」卡片中填写并保存。`,
      400,
      'web_search_not_configured'
    )
  }
  const base = resolveSearchBase(provider, search.baseUrl || '')
  const count = Math.max(1, Math.min(10, Math.floor(Number(maxResults) || 5)))
  const requestSignal = withTimeout(signal, 20000)
  let results: WebSearchResultItem[]
  try {
    if (provider === 'tavily') results = await searchTavily(base, apiKey, query, count, requestSignal)
    else if (provider === 'exa') results = await searchExa(base, apiKey, query, count, requestSignal)
    else if (provider === 'bocha') results = await searchBocha(base, apiKey, query, count, requestSignal)
    else if (provider === 'brave') results = await searchBrave(base, apiKey, query, count, requestSignal)
    else results = await searchSearxng(base, query, count, requestSignal)
  } catch (error) {
    if (error instanceof GatewayError) throw error
    throw new GatewayError(`搜索服务请求失败：${describeFetchError(error)}`, 502, 'web_search_failed')
  }
  return { provider, query, results: results.filter((item) => item.url).slice(0, count) }
}

export async function testWebSearch(search: WebToolsConfig['search'], query = 'Cherry Studio'): Promise<WebToolTestResult> {
  const started = Date.now()
  try {
    const outcome = await runWebSearch(search, query, 3)
    return {
      ok: true,
      message: `连接成功：${providerLabel(outcome.provider)} 返回 ${outcome.results.length} 条结果`,
      latencyMs: Date.now() - started,
      resultCount: outcome.results.length,
      sample: outcome.results.slice(0, 3)
    }
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      latencyMs: Date.now() - started
    }
  }
}

// ---------------------------------------------------------------------------
// Web fetch (SSRF-guarded)
// ---------------------------------------------------------------------------

const MAX_FETCH_BYTES = 2_000_000
const FETCH_TIMEOUT_MS = 20000
const MAX_REDIRECTS = 5

function allowPrivateHosts(): boolean {
  return ['1', 'true', 'yes'].includes(String(process.env.WEB_TOOLS_ALLOW_PRIVATE || '').trim().toLowerCase())
}

function ipv4Private(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true
  const [a, b] = parts
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  )
}

function isPrivateAddress(ip: string): boolean {
  const address = ip.toLowerCase().replace(/^\[|\]$/g, '')
  if (isIP(address) === 4) return ipv4Private(address)
  if (isIP(address) === 6) {
    if (address === '::' || address === '::1') return true
    if (address.startsWith('::ffff:')) {
      const v4 = address.slice(7)
      if (isIP(v4) === 4) return ipv4Private(v4)
    }
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(address)
  }
  return true
}

async function assertFetchableUrl(raw: string): Promise<URL> {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new GatewayError('URL 格式无效，需以 http:// 或 https:// 开头', 400, 'invalid_url')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new GatewayError('仅支持抓取 http:// 或 https:// 网页', 400, 'invalid_url')
  }
  if (allowPrivateHosts()) return url
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!hostname) throw new GatewayError('URL 缺少主机名', 400, 'invalid_url')
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw new GatewayError(`出于安全考虑，禁止抓取本机或内网地址：${hostname}`, 400, 'web_fetch_blocked')
  }
  if (isIP(hostname)) {
    if (isPrivateAddress(hostname)) throw new GatewayError(`出于安全考虑，禁止抓取本机或内网地址：${hostname}`, 400, 'web_fetch_blocked')
    return url
  }
  let addresses: Array<{ address: string; family: number }>
  try {
    addresses = await lookup(hostname, { all: true, verbatim: true })
  } catch {
    throw new GatewayError(`无法解析域名：${hostname}`, 502, 'web_fetch_failed')
  }
  if (addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new GatewayError(`域名 ${hostname} 解析到本机或内网地址，已拒绝抓取`, 400, 'web_fetch_blocked')
  }
  return url
}

function decodeBody(buffer: Uint8Array, contentType: string): string {
  const match = /charset=["']?([^;"'\s]+)/i.exec(contentType || '')
  const charset = match?.[1]?.toLowerCase()
  if (charset && charset !== 'utf-8' && charset !== 'utf8') {
    try {
      return new TextDecoder(charset).decode(buffer)
    } catch {
      // unsupported label: fall back to UTF-8
    }
  }
  return new TextDecoder('utf-8').decode(buffer)
}

async function readBodyLimited(res: Response, limit: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length') || 0)
  if (declared > limit) {
    await res.body?.cancel().catch(() => undefined)
    throw new GatewayError(`网页内容过大（${declared} 字节），超出上限 ${limit} 字节`, 413, 'web_fetch_too_large')
  }
  if (!res.body) return new Uint8Array()
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => undefined)
        throw new GatewayError(`网页内容过大，超出上限 ${limit} 字节`, 413, 'web_fetch_too_large')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock?.()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

export async function fetchWebPage(rawUrl: string, options: { maxChars?: number; signal?: AbortSignal } = {}): Promise<WebFetchOutcome> {
  const maxChars = Math.max(500, Math.min(30000, Math.floor(Number(options.maxChars) || 8000)))
  const requestedUrl = String(rawUrl || '').trim()
  if (!requestedUrl) throw new GatewayError('缺少参数 url（网页地址）', 400, 'invalid_input')
  let current = requestedUrl
  const deadline = Date.now() + FETCH_TIMEOUT_MS
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const url = await assertFetchableUrl(current)
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new GatewayError('抓取网页超时', 504, 'web_fetch_timeout')
    const timeout = AbortSignal.timeout(remaining)
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
    let res: Response
    try {
      res = await fetch(url, {
        redirect: 'manual',
        signal,
        headers: {
          'User-Agent': 'CherryStudioWeb/0.1 (+web_fetch)',
          Accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
        }
      })
    } catch (error: any) {
      if (options.signal?.aborted) throw new GatewayError('请求已取消', 408, 'cancelled')
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new GatewayError('抓取网页超时', 504, 'web_fetch_timeout')
      throw new GatewayError(`抓取网页失败：${describeFetchError(error)}`, 502, 'web_fetch_failed')
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get('location')
      await res.body?.cancel().catch(() => undefined)
      if (!location) throw new GatewayError(`网页返回重定向（HTTP ${res.status}）但缺少 Location`, 502, 'web_fetch_failed')
      current = new URL(location, url).toString()
      continue
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      throw new GatewayError(`网页返回 HTTP ${res.status}`, res.status === 404 ? 404 : 502, 'web_fetch_failed')
    }
    const rawType = (res.headers.get('content-type') || '').toLowerCase()
    const mimeType = rawType.split(';')[0].trim() || 'application/octet-stream'
    if (/^(image|audio|video)\//.test(mimeType) || /(pdf|zip|octet-stream|msdownload|msword|officedocument)/.test(mimeType)) {
      await res.body?.cancel().catch(() => undefined)
      throw new GatewayError(`不支持抓取该内容类型：${mimeType}（仅支持 HTML / 文本 / JSON）`, 400, 'web_fetch_unsupported')
    }
    const buffer = await readBodyLimited(res, MAX_FETCH_BYTES)
    const decoded = decodeBody(buffer, rawType)
    const finalUrl = url.toString()
    if (mimeType.includes('html') || /^\s*(<!doctype html|<html[\s>])/i.test(decoded)) {
      const { title, text } = htmlToReadableText(decoded)
      const truncated = text.length > maxChars
      return {
        url: requestedUrl,
        finalUrl,
        title,
        mimeType: 'text/html',
        content: truncated ? text.slice(0, maxChars) : text,
        truncated
      }
    }
    const normalized = decoded.replace(/\r\n/g, '\n').trim()
    const truncated = normalized.length > maxChars
    return {
      url: requestedUrl,
      finalUrl,
      title: '',
      mimeType,
      content: truncated ? normalized.slice(0, maxChars) : normalized,
      truncated
    }
  }
  throw new GatewayError(`重定向次数过多（超过 ${MAX_REDIRECTS} 次）`, 400, 'web_fetch_failed')
}