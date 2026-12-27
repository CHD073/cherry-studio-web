/**
 * Resolve the public origin used for UI-displayed endpoints (API gateway Base URL, MCP gateway
 * endpoint).
 *
 * By default the origin of the request URL is used (scheme + Host header as seen by Node). When the
 * immediate TCP peer is a trusted reverse proxy — loopback / private / link-local addresses by
 * default, or the entries configured in CHERRY_WEB_TRUSTED_PROXIES — standard forwarded headers
 * are honored: X-Forwarded-Proto (http | https), X-Forwarded-Host and X-Forwarded-Port. Header
 * values are validated strictly; anything unexpected falls back to the request URL origin.
 * Forwarded headers from untrusted peers are ignored entirely.
 */
import { isIP } from 'node:net'

export interface RequestOriginInput {
  /** Request URL as constructed by the server (scheme + Host header + path). */
  requestUrl: string
  /** TCP peer address (socket.remoteAddress) of the incoming request. */
  peerAddress?: string | null
  forwardedProto?: string | null
  forwardedHost?: string | null
  forwardedPort?: string | null
  /** CHERRY_WEB_TRUSTED_PROXIES: comma-separated IPs / IPv4 CIDRs, "*" / "all", or "none". */
  trustedProxies?: string | null
}

function firstValue(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const first = value.split(',')[0]?.trim() ?? ''
  return first || null
}

function normalizeAddress(raw: string | null | undefined): string | null {
  if (!raw) return null
  let address = raw.trim().toLowerCase()
  if (!address) return null
  if (address.startsWith('[') && address.endsWith(']')) address = address.slice(1, -1)
  const zone = address.indexOf('%')
  if (zone >= 0) address = address.slice(0, zone)
  if (address.startsWith('::ffff:')) {
    const mapped = address.slice(7)
    if (isIP(mapped) === 4) return mapped
  }
  return isIP(address) === 0 ? null : address
}

function ipv4ToInt(address: string): number | null {
  const parts = address.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n < 0 || n > 255) return null
    value = value * 256 + n
  }
  return value >>> 0
}

function ipv4InRange(address: number, base: string, bits: number): boolean {
  const baseInt = ipv4ToInt(base)
  if (baseInt === null) return false
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
  return (address & mask) === (baseInt & mask)
}

/** Loopback / private / link-local / CGNAT addresses commonly seen as local proxy peers. */
function isPrivateOrLoopback(address: string): boolean {
  const version = isIP(address)
  if (version === 4) {
    const n = ipv4ToInt(address)
    if (n === null) return false
    return (
      ipv4InRange(n, '127.0.0.0', 8) ||
      ipv4InRange(n, '10.0.0.0', 8) ||
      ipv4InRange(n, '172.16.0.0', 12) ||
      ipv4InRange(n, '192.168.0.0', 16) ||
      ipv4InRange(n, '169.254.0.0', 16) ||
      ipv4InRange(n, '100.64.0.0', 10)
    )
  }
  if (version === 6) {
    if (address === '::1') return true
    if (address === '::') return false
    const first = parseInt(address.split(':')[0] || '0', 16)
    if (!Number.isFinite(first)) return false
    if ((first & 0xfe00) === 0xfc00) return true // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true // fe80::/10 link local
    return false
  }
  return false
}

function matchesTrustedRule(address: string, rule: string): boolean {
  const slash = rule.indexOf('/')
  const base = slash >= 0 ? rule.slice(0, slash) : rule
  if (isIP(address) === 4 && isIP(base) === 4) {
    const bits = slash >= 0 ? Number(rule.slice(slash + 1)) : 32
    if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false
    const a = ipv4ToInt(address)
    if (a === null) return false
    return ipv4InRange(a, base, bits)
  }
  if (slash >= 0) return false
  return address === base
}

/** Whether forwarded headers from this peer address may be trusted. */
export function isTrustedProxyAddress(peerAddress: string | null | undefined, trustedProxies?: string | null): boolean {
  const address = normalizeAddress(peerAddress)
  if (!address) return false
  const config = (trustedProxies ?? '').trim().toLowerCase()
  if (config) {
    if (config === '*' || config === 'all') return true
    if (config === 'none') return false
    return config
      .split(',')
      .map((rule) => rule.trim())
      .filter(Boolean)
      .some((rule) => matchesTrustedRule(address, rule))
  }
  return isPrivateOrLoopback(address)
}

function cleanProto(value: string | null | undefined): 'http' | 'https' | null {
  const first = firstValue(value)?.toLowerCase()
  return first === 'http' || first === 'https' ? first : null
}

function isValidHostnameOrIpv4(host: string): boolean {
  if (!host || host.length > 253) return false
  if (isIP(host) === 4) return true
  if (isIP(host) !== 0) return false
  if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) return false
  return host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
}

/** Parse and validate `host[:port]` (IPv6 must be bracketed). Returns lowercase host + optional port. */
function parseHostPort(value: string): { host: string; port: number | null } | null {
  if (value.startsWith('[')) {
    const close = value.indexOf(']')
    if (close < 0) return null
    const inner = value.slice(1, close)
    if (isIP(inner) !== 6) return null
    const host = `[${inner.toLowerCase()}]`
    const rest = value.slice(close + 1)
    if (!rest) return { host, port: null }
    if (!/^:\d{1,5}$/.test(rest)) return null
    const port = Number(rest.slice(1))
    return port >= 1 && port <= 65535 ? { host: `${host}:${port}`, port } : null
  }
  const colon = value.indexOf(':')
  if (colon >= 0) {
    if (value.indexOf(':', colon + 1) >= 0) return null
    const hostPart = value.slice(0, colon)
    const portPart = value.slice(colon + 1)
    if (!/^\d{1,5}$/.test(portPart) || !isValidHostnameOrIpv4(hostPart)) return null
    const port = Number(portPart)
    return port >= 1 && port <= 65535 ? { host: `${hostPart.toLowerCase()}:${port}`, port } : null
  }
  if (!isValidHostnameOrIpv4(value)) return null
  return { host: value.toLowerCase(), port: null }
}

function cleanForwardedHost(value: string | null | undefined): { host: string; port: number | null } | null {
  const first = firstValue(value)
  if (!first) return null
  return parseHostPort(first)
}

function cleanForwardedPort(value: string | null | undefined): number | null {
  const first = firstValue(value)
  if (!first || !/^\d{1,5}$/.test(first)) return null
  const port = Number(first)
  return port >= 1 && port <= 65535 ? port : null
}

export function resolveRequestOrigin(input: RequestOriginInput): string {
  let base: URL
  try {
    base = new URL(input.requestUrl)
  } catch {
    return 'http://127.0.0.1'
  }
  const fallback = base.origin
  if (!isTrustedProxyAddress(input.peerAddress, input.trustedProxies)) return fallback

  const proto = cleanProto(input.forwardedProto) ?? (base.protocol === 'https:' ? 'https' : 'http')
  const forwardedHost = cleanForwardedHost(input.forwardedHost)
  let host: string
  let hostPort: number | null
  if (forwardedHost) {
    host = forwardedHost.host
    hostPort = forwardedHost.port
  } else {
    const baseHost = parseHostPort(base.host)
    if (!baseHost) return fallback
    host = baseHost.host
    hostPort = baseHost.port
  }
  const forwardedPort = cleanForwardedPort(input.forwardedPort)
  if (forwardedPort !== null && hostPort === null) {
    const isDefaultPort = (proto === 'https' && forwardedPort === 443) || (proto === 'http' && forwardedPort === 80)
    if (!isDefaultPort) host = `${host}:${forwardedPort}`
  }
  try {
    return new URL(`${proto}://${host}`).origin
  } catch {
    return fallback
  }
}
