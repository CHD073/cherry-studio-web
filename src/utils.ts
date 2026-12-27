export function cn(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ')
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  const value = bytes / 1024 ** index
  return `${value >= 100 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`
}

export function formatContextWindow(tokens?: number): string {
  if (!tokens) return ''
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`
  return String(tokens)
}

/**
 * Compact token count with K / M / B units: 950 → "950", 1234 → "1.2K", 12345 → "12.3K",
 * 123456 → "123K", 1234567 → "1.2M", 1234567890 → "1.2B". Rounds up across unit boundaries
 * (999,999 → "1.0M").
 */
export function formatTokens(value?: number | null): string {
  const n = Math.max(0, Number(value) || 0)
  if (n < 1000) return String(Math.round(n))
  const units = ['', 'K', 'M', 'B']
  let unit = 0
  let scaled = n
  while (scaled >= 1000 && unit < units.length - 1) {
    scaled /= 1000
    unit += 1
  }
  let text = scaled.toFixed(scaled >= 100 ? 0 : 1)
  if (Number(text) >= 1000 && unit < units.length - 1) {
    scaled /= 1000
    unit += 1
    text = scaled.toFixed(scaled >= 100 ? 0 : 1)
  }
  return `${text}${units[unit]}`
}

/** Prompt cache hit rate as a percentage string ("31.6%"), or "—" when there are no prompt tokens. */
export function formatCacheHitRate(cachedTokens?: number | null, promptTokens?: number | null): string {
  const prompt = Number(promptTokens) || 0
  if (prompt <= 0) return '—'
  const cached = Math.min(prompt, Math.max(0, Number(cachedTokens) || 0))
  return `${((cached / prompt) * 100).toFixed(1)}%`
}

export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return '0'
  return value.toLocaleString('zh-CN')
}

export function formatDuration(ms?: number): string {
  if (ms === undefined || ms === null || !Number.isFinite(ms)) return '-'
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`
}

export function formatTime(iso?: string | null): string {
  if (!iso) return '-'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '-'
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  if (date.toDateString() === now.toDateString()) return time
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`
}

export function relativeTime(iso?: string | null): string {
  if (!iso) return '从未使用'
  const date = new Date(iso)
  const diff = Date.now() - date.getTime()
  if (!Number.isFinite(diff)) return '-'
  if (diff < 45_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)} 小时前`
  if (diff < 7 * 86_400_000) return `${Math.round(diff / 86_400_000)} 天前`
  return formatTime(iso)
}

export function protocolLabel(protocol: string): string {
  if (protocol === 'anthropic') return 'Anthropic'
  if (protocol === 'gemini') return 'Gemini'
  if (protocol === 'cherry-cloud') return 'Cherry Plus'
  return 'OpenAI 兼容'
}

export function transportLabel(transport: string): string {
  if (transport === 'stdio') return 'stdio'
  if (transport === 'sse') return 'SSE'
  return 'Streamable HTTP'
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}…`
}

/** Convert #rrggbb to an rgba() string with the given alpha. */
export function hexToRgba(hex: string | undefined, alpha: number): string {
  const fallback = '#64748b'
  const value = /^#[0-9a-f]{6}$/i.test(hex || '') ? (hex as string) : fallback
  const r = parseInt(value.slice(1, 3), 16)
  const g = parseInt(value.slice(3, 5), 16)
  const b = parseInt(value.slice(5, 7), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

/** Pick a readable text color (black or white) for a given background hex color. */
export function contrastText(hex: string | undefined): string {
  const value = /^#[0-9a-f]{6}$/i.test(hex || '') ? (hex as string) : '#64748b'
  const r = parseInt(value.slice(1, 3), 16)
  const g = parseInt(value.slice(3, 5), 16)
  const b = parseInt(value.slice(5, 7), 16)
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255
  return luminance > 0.62 ? '#1f1a17' : '#ffffff'
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fall through to the legacy approach
  }
  try {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    textarea.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(textarea)
    return ok
  } catch {
    return false
  }
}

export function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}
