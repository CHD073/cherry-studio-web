/**
 * Cherry Cloud (Cherry Plus) web OAuth login and signed model requests.
 *
 * The protocol mirrors Cherry Studio's desktop CherryCloudService: a browser-based PKCE
 * authorization bound to an Ed25519 device key, a loopback callback receiver (with manual
 * callback URL completion for remote deployments), refresh-token rotation and device-signed
 * `/v1/chat/completions` requests against cloud.cherryai.com.cn.
 *
 * Device private keys, refresh tokens and access tokens stay on the server and are persisted
 * encrypted through store.ts.
 */
import { execFileSync } from 'node:child_process'
import { createHash, createHmac, createPrivateKey, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { CHERRY_CLOUD_PROVIDER_ID } from '../../shared/types'
import type {
  CherryCloudCredentials,
  CherryCloudEdition,
  CherryCloudPlan,
  CherryCloudQuotaPool,
  CherryCloudQuotaWindow,
  CherryCloudSession,
  CherryCloudStatus,
  ModelConfig,
  ProviderConfig
} from '../../shared/types'
import { GatewayError } from '../errors'
import {
  positiveInt,
  sanitizeCapabilities,
  sanitizeInputModalities,
  sanitizeOutputModalities,
  sanitizeReasoning
} from '../modelMeta'
import { getState, persist } from '../store'

export { CHERRY_CLOUD_PROVIDER_ID }

const CLOUD_ORIGINS: Record<CherryCloudEdition, string> = {
  cn: 'https://cloud.cherryai.com.cn',
  global: 'https://cloud.cherryai.com'
}
const MAINLAND_TIME_ZONES = new Set(['Asia/Shanghai', 'Asia/Chongqing', 'Asia/Chungking', 'Asia/Harbin', 'Asia/Kashgar', 'Asia/Urumqi', 'PRC'])
const CLIENT_ID = 'cherry-studio'
const CLIENT_SECRET = '5e09e5bdef86da0e7af95fad56cc16e920fcbf9914eb2b2eb2f8a57afb63f1bf'
const CLIENT_VERSION = process.env.CHERRY_CLOUD_CLIENT_VERSION || '2.2.8'
const MACHINE_CODE_KEY = 'cherry-studio:cloud-machine-code:v1'
const ACCESS_TOKEN_REFRESH_SKEW_MS = 60_000
const CONTROL_TIMEOUT_MS = 30_000
const MODEL_CATALOG_PATH = '/v1/models?limit=1000&catalog=full'
const PLATFORM = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux'

interface PendingLogin {
  id: string
  apiOrigin: string
  region: CherryCloudEdition
  authorizationId: string
  authorizationUrl: string
  state: string
  codeVerifier: string
  expiresAt: string
  webOrigin: string
  callbackPort: number
  server: Server
  timer: NodeJS.Timeout
  handled: boolean
}

let pendingLogin: PendingLogin | null = null
let refreshInFlight: Promise<CherryCloudSession> | null = null

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function timeoutSignal(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function normalizeOrigin(raw: string): string | null {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.origin
  } catch {
    return null
  }
}

function envOrigin(): string | null {
  const raw = process.env.CHERRY_CLOUD_API_ORIGIN
  if (!raw || !raw.trim()) return null
  return normalizeOrigin(raw.trim())
}

function isTrustedOrigin(origin: string): boolean {
  if (!origin) return false
  if (envOrigin() === origin) return true
  return origin === CLOUD_ORIGINS.cn || origin === CLOUD_ORIGINS.global
}

function trustedStoredOrigin(origin: unknown): string | null {
  if (typeof origin !== 'string' || !origin) return null
  return isTrustedOrigin(origin) ? origin : null
}

function inferEdition(): CherryCloudEdition {
  const envEdition = (process.env.CHERRY_CLOUD_REGION || '').trim().toLowerCase()
  if (envEdition === 'cn' || envEdition === 'global') return envEdition
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (MAINLAND_TIME_ZONES.has(tz)) return 'cn'
  } catch {
    // ignore
  }
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale
    const region = new Intl.Locale(locale).region
    if (region === 'CN') return 'cn'
  } catch {
    // ignore
  }
  return 'cn'
}

function currentEdition(): CherryCloudEdition {
  const origin = trustedStoredOrigin(getState().cherryCloud.credentials?.session?.apiOrigin)
  if (origin === CLOUD_ORIGINS.cn) return 'cn'
  if (origin === CLOUD_ORIGINS.global) return 'global'
  return inferEdition()
}

function currentApiOrigin(): string {
  return envOrigin() || trustedStoredOrigin(getState().cherryCloud.credentials?.session?.apiOrigin) || CLOUD_ORIGINS[currentEdition()]
}

async function resolveLoginOrigin(): Promise<{ origin: string; region: CherryCloudEdition }> {
  const override = envOrigin()
  if (override) return { origin: override, region: inferEdition() }
  const editionFromRegion = inferEdition()
  try {
    const configUrl = process.env.CHERRY_CLOUD_CONFIG_URL || 'https://config.cherry-ai.com/v1/resolve'
    const res = await fetch(configUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client: 'community_desktop', platform: PLATFORM, app_version: CLIENT_VERSION }),
      redirect: 'error',
      signal: AbortSignal.timeout(2000)
    })
    if (res.ok) {
      const json: any = await res.json()
      if (json?.region === 'CN') return { origin: CLOUD_ORIGINS.cn, region: 'cn' }
      if (json?.region === 'GLOBAL') return { origin: CLOUD_ORIGINS.global, region: 'global' }
    }
    await res.body?.cancel().catch(() => undefined)
  } catch {
    // fall back to local region inference
  }
  return { origin: CLOUD_ORIGINS[editionFromRegion], region: editionFromRegion }
}

// ---------------------------------------------------------------------------
// Device keys, machine code, signatures
// ---------------------------------------------------------------------------

function createDeviceKeyPair(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicDer = publicKey.export({ format: 'der', type: 'spki' })
  const privateDer = privateKey.export({ format: 'der', type: 'pkcs8' })
  return {
    publicKey: Buffer.from(publicDer as Buffer).subarray(-32).toString('base64url'),
    privateKey: Buffer.from(privateDer as Buffer).toString('base64')
  }
}

function createAuthorizationSecrets(): { state: string; codeVerifier: string; codeChallenge: string } {
  const state = randomBytes(32).toString('base64url')
  const codeVerifier = randomBytes(32).toString('base64url')
  const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url')
  return { state, codeVerifier, codeChallenge }
}

function createIdempotencyKey(): string {
  return randomBytes(32).toString('base64url')
}

function normalizeMachineId(value: string): string | null {
  const hex = String(value || '')
    .trim()
    .toLowerCase()
    .replaceAll('-', '')
  if (!/^[0-9a-f]{32}$/.test(hex) || /^0+$/.test(hex) || /^f+$/.test(hex)) return null
  return hex
}

function readSystemMachineId(): string | null {
  const fromEnv = normalizeMachineId(process.env.CHERRY_CLOUD_MACHINE_ID || '')
  if (fromEnv) return fromEnv
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true
      })
      const match = /MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]+)/.exec(out)
      return match ? normalizeMachineId(match[1]) : null
    }
    if (process.platform === 'linux') {
      for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        if (existsSync(file)) {
          const id = normalizeMachineId(readFileSync(file, 'utf8'))
          if (id) return id
        }
      }
      return null
    }
    if (process.platform === 'darwin') {
      const out = execFileSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8', timeout: 3000 })
      const match = /"IOPlatformUUID"\s*=\s*"([0-9a-fA-F-]+)"/.exec(out)
      return match ? normalizeMachineId(match[1]) : null
    }
  } catch {
    // fall through to a generated stable id
  }
  return null
}

function computeMachineCode(machineId: string): string {
  return createHmac('sha256', MACHINE_CODE_KEY).update(PLATFORM).update('\0').update(machineId).digest('base64url')
}

function ensureCredentials(): CherryCloudCredentials {
  const cloud = getState().cherryCloud
  if (cloud.credentials) {
    if (!cloud.credentials.machineId || !cloud.credentials.machineCode) {
      const machineId = normalizeMachineId(cloud.credentials.machineId) || readSystemMachineId() || randomBytes(16).toString('hex')
      cloud.credentials.machineId = machineId
      cloud.credentials.machineCode = computeMachineCode(machineId)
      persist()
    }
    return cloud.credentials
  }
  const machineId = readSystemMachineId() || randomBytes(16).toString('hex')
  cloud.credentials = {
    version: 1,
    device: createDeviceKeyPair(),
    machineId,
    machineCode: computeMachineCode(machineId),
    session: null
  }
  persist()
  return cloud.credentials
}

function clientSignature(options: { method: string; path: string; query?: string; body?: string }): Record<string, string> {
  const timestamp = Math.floor(Date.now() / 1000).toString()
  const bodyString = options.body ? (typeof options.body === 'object' ? JSON.stringify(options.body) : String(options.body)) : ''
  const canonical = [options.method.toUpperCase(), options.path, options.query || '', CLIENT_ID, timestamp, bodyString].join('\n')
  return {
    'X-Client-ID': CLIENT_ID,
    'X-Timestamp': timestamp,
    'X-Signature': createHmac('sha256', CLIENT_SECRET).update(canonical).digest('hex')
  }
}

function createDeviceSignature(input: {
  privateKey: string
  machineCode: string
  method: string
  requestTarget: string
  body: Buffer
  idempotencyKey?: string
  requestId?: string
  now?: Date
}): Record<string, string> {
  const timestamp = Math.floor((input.now ?? new Date()).getTime() / 1000).toString()
  const requestId = input.requestId ?? randomUUID()
  const bodyHash = createHash('sha256').update(input.body).digest('hex')
  const canonical = [
    'cherry-device-signature-v2',
    input.method.toUpperCase(),
    input.requestTarget,
    timestamp,
    requestId,
    bodyHash,
    input.idempotencyKey ?? '',
    input.machineCode
  ].join('\n')
  const privateKey = createPrivateKey({
    key: Buffer.from(input.privateKey, 'base64'),
    format: 'der',
    type: 'pkcs8'
  })
  return {
    'Cherry-Request-ID': requestId,
    'Cherry-Timestamp': timestamp,
    'Cherry-Body-SHA256': bodyHash,
    'Cherry-Signature-Version': '2',
    'Cherry-Machine-Code': input.machineCode,
    'Cherry-Signature': sign(null, Buffer.from(canonical, 'utf8'), privateKey).toString('base64url')
  }
}

function resolveRequestUrl(path: string, origin: string): URL {
  const base = origin.endsWith('/') ? origin : `${origin}/`
  const url = new URL(path, base)
  if (url.origin !== new URL(base).origin) {
    throw new GatewayError('Cherry Cloud 请求地址必须位于配置的 API 域内', 400, 'cherry_cloud_invalid_origin')
  }
  return url
}

// ---------------------------------------------------------------------------
// Signed HTTP helpers
// ---------------------------------------------------------------------------

async function cloudPostJson(path: string, body: unknown, origin: string, signal?: AbortSignal): Promise<any> {
  const bodyString = JSON.stringify(body)
  const signature = clientSignature({ method: 'POST', path, body: bodyString })
  let res: Response
  try {
    res = await fetch(`${origin}${path}`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...signature },
      body: bodyString,
      signal: timeoutSignal(signal, CONTROL_TIMEOUT_MS)
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new GatewayError(`无法连接 Cherry Cloud 登录服务：${errorMessage(error)}`, 503, 'cherry_cloud_unavailable')
  }
  const code = res.headers.get('cherry-error-code') || ''
  if (res.status === 426) {
    await res.body?.cancel().catch(() => undefined)
    throw new GatewayError('Cherry Cloud 要求升级客户端版本，请更新 Cherry Cloud 客户端版本后重试', 426, 'cherry_cloud_upgrade_required')
  }
  let data: any = null
  const text = await res.text().catch(() => '')
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = null
    }
  }
  if (res.status === 404 || res.status >= 500) {
    throw new GatewayError(`Cherry Cloud 登录服务暂时不可用（HTTP ${res.status}）`, 502, 'cherry_cloud_unavailable')
  }
  if (res.status === 400 && code === 'AUTHORIZATION_INVALID') {
    throw new GatewayError('Cherry Cloud 授权已失效，请重新登录', 400, 'cherry_cloud_authorization_invalid')
  }
  if (code === 'ACCOUNT_DISABLED') {
    throw new GatewayError('Cherry Cloud 账号已被禁用', 403, 'cherry_cloud_account_disabled')
  }
  if (!res.ok) {
    const message = data?.error?.message || data?.message || `Cherry Cloud 登录请求失败（HTTP ${res.status}）`
    throw new GatewayError(String(message).slice(0, 500), res.status === 403 ? 403 : 400, 'cherry_cloud_login_failed')
  }
  if (data === null) throw new GatewayError('Cherry Cloud 返回了无法解析的响应', 502, 'cherry_cloud_invalid_response')
  return data
}

async function readResponseError(res: Response, fallback: string): Promise<string> {
  const code = res.headers.get('cherry-error-code')
  let message = ''
  try {
    const text = await res.text()
    if (text) {
      const data = JSON.parse(text)
      message = data?.error?.message || data?.message || text
    }
  } catch {
    // ignore non-JSON body
  }
  if (!message) message = `${fallback}（HTTP ${res.status}${code ? ` · ${code}` : ''}）`
  return String(message).slice(0, 600)
}

async function signedFetch(
  url: URL,
  init: { method?: string; headers?: HeadersInit; body?: string | Buffer; signal?: AbortSignal },
  credentials: CherryCloudCredentials,
  session: CherryCloudSession,
  options: { bearer: boolean; idempotencyKey?: string }
): Promise<Response> {
  init.signal?.throwIfAborted()
  if (url.origin !== new URL(session.apiOrigin).origin) {
    throw new GatewayError('Cherry Cloud 会话域不匹配', 400, 'cherry_cloud_origin_mismatch')
  }
  if (!credentials.device) throw new GatewayError('Cherry Cloud 设备凭据缺失，请重新登录', 401, 'cherry_cloud_device_missing')
  const machineCode = credentials.machineCode || computeMachineCode(credentials.machineId)
  const method = (init.method || 'GET').toUpperCase()
  const rawBody = init.body
  const body = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : Buffer.isBuffer(rawBody) ? Buffer.from(rawBody) : Buffer.alloc(0)
  const headers = new Headers(init.headers)
  for (const name of [
    'Cherry-Device-ID',
    'Cherry-Machine-Code',
    'Cherry-Request-ID',
    'Cherry-Timestamp',
    'Cherry-Body-SHA256',
    'Cherry-Signature-Version',
    'Cherry-Signature'
  ]) {
    headers.delete(name)
  }
  headers.delete('Content-Encoding')
  headers.set('Cherry-Device-ID', session.deviceId)
  if (options.bearer) headers.set('Authorization', `Bearer ${session.accessToken}`)
  else headers.delete('Authorization')
  if (options.idempotencyKey) headers.set('Idempotency-Key', options.idempotencyKey)
  const requestTarget = `${url.pathname}${url.search}`
  const signature = createDeviceSignature({
    privateKey: credentials.device.privateKey,
    machineCode,
    method,
    requestTarget,
    body,
    idempotencyKey: options.idempotencyKey
  })
  for (const [name, value] of Object.entries(signature)) headers.set(name, value)
  return fetch(url.toString(), {
    method,
    redirect: 'error',
    headers,
    body: body.byteLength > 0 ? (new Uint8Array(body) as any) : undefined,
    signal: init.signal
  })
}

function discardResponse(res: Response): void {
  res.body?.cancel().catch(() => undefined)
}

function clearCherryCloudSession(): void {
  const cloud = getState().cherryCloud
  const credentials = cloud.credentials
  if (credentials?.session) credentials.session = null
  cloud.models = []
  cloud.plan = null
  cloud.quotaPools = []
  cloud.quotaUpdatedAt = null
  cloud.lastSyncAt = null
  persist()
}

// ---------------------------------------------------------------------------
// Subscription quota (GET /api/v1/account → quota_pools)
// ---------------------------------------------------------------------------

function parseQuotaWindow(raw: any): CherryCloudQuotaWindow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const limitUnits = Math.max(0, Math.floor(Number(raw.limit_units ?? raw.limitUnits) || 0))
  const usedUnits = Math.max(0, Math.floor(Number(raw.used_units ?? raw.usedUnits) || 0))
  const remainingRaw = Number(raw.remaining_units ?? raw.remainingUnits)
  const remainingUnits = Number.isFinite(remainingRaw) ? Math.max(0, Math.floor(remainingRaw)) : Math.max(0, limitUnits - usedUnits)
  const typeRaw = String(raw.window_type ?? raw.windowType ?? '')
  const windowType: CherryCloudQuotaWindow['windowType'] =
    typeRaw === 'subscription_month' || typeRaw === 'calendar_day' ? typeRaw : 'rolling'
  const fallbackDuration = windowType === 'subscription_month' ? 30 * 86400 : windowType === 'calendar_day' ? 86400 : 3600
  const durationSeconds = Math.max(1, Math.floor(Number(raw.duration_seconds ?? raw.durationSeconds) || fallbackDuration))
  const pickDate = (a: unknown, b: unknown): string | undefined => {
    const value = typeof a === 'string' && a ? a : typeof b === 'string' && b ? b : ''
    return value || undefined
  }
  const nextRecoveryAt = pickDate(raw.next_recovery_at, raw.nextRecoveryAt)
  const periodStart = pickDate(raw.period_start, raw.periodStart)
  const periodEnd = pickDate(raw.period_end, raw.periodEnd)
  return {
    windowType,
    durationSeconds,
    limitUnits,
    usedUnits,
    remainingUnits,
    ...(nextRecoveryAt ? { nextRecoveryAt } : {}),
    ...(periodStart ? { periodStart } : {}),
    ...(periodEnd ? { periodEnd } : {})
  }
}

function parseQuotaPool(raw: any, index: number): CherryCloudQuotaPool | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const windowsRaw = Array.isArray(raw.windows) ? raw.windows : []
  let windows = windowsRaw.map(parseQuotaWindow).filter(Boolean) as CherryCloudQuotaWindow[]
  if (windows.length === 0) {
    // Some deployments return a flat pool without a `windows` array.
    const flat = parseQuotaWindow(raw)
    if (flat) windows = [flat]
  }
  if (windows.length === 0) return null
  const displayName = String(raw.display_name ?? raw.displayName ?? raw.name ?? '').trim()
  if (!displayName) return null
  const kind = String(raw.measurement_kind ?? raw.measurementKind ?? '')
  const currency = typeof raw.currency === 'string' && raw.currency ? raw.currency.slice(0, 12) : undefined
  const modelIdsRaw = Array.isArray(raw.model_ids) ? raw.model_ids : Array.isArray(raw.modelIds) ? raw.modelIds : []
  return {
    allocationId: String(raw.allocation_id ?? raw.allocationId ?? raw.id ?? `pool-${index}`),
    displayName: displayName.slice(0, 120),
    measurementKind: kind === 'requests' ? 'requests' : 'money',
    ...(currency ? { currency } : {}),
    modelIds: modelIdsRaw.map(String),
    windows
  }
}

/**
 * Extract quota pools from a `/api/v1/account` payload. Tolerates both top-level `quota_pools`
 * and `entitlements[].quota_pools`, snake_case or camelCase, and flat pool objects.
 */
export function parseCherryCloudQuotaPools(account: any): CherryCloudQuotaPool[] {
  const pools: CherryCloudQuotaPool[] = []
  const seen = new Set<string>()
  const push = (raw: any, index: number) => {
    const pool = parseQuotaPool(raw, index)
    if (!pool) return
    const key = `${pool.allocationId}|${pool.displayName}`
    if (seen.has(key)) return
    seen.add(key)
    pools.push(pool)
  }
  const topLevel: any[] = Array.isArray(account?.quota_pools) ? account.quota_pools : Array.isArray(account?.quotaPools) ? account.quotaPools : []
  topLevel.forEach(push)
  const entitlements: any[] = Array.isArray(account?.entitlements) ? account.entitlements : []
  const isActive = (item: any) => item && (item.status === 'active' || item.state === 'active')
  const ordered = [...entitlements.filter(isActive), ...entitlements.filter((item) => !isActive(item))]
  for (const entitlement of ordered) {
    const list: any[] = Array.isArray(entitlement?.quota_pools) ? entitlement.quota_pools : Array.isArray(entitlement?.quotaPools) ? entitlement.quotaPools : []
    list.forEach(push)
  }
  return pools.slice(0, 20)
}

function sessionClearedByResponse(res: Response, session: CherryCloudSession): boolean {
  const code = res.headers.get('cherry-error-code') || ''
  if (code === 'ACCOUNT_DISABLED' || (res.status === 401 && (code === 'SESSION_EXPIRED' || code === 'REAUTH_REQUIRED'))) {
    const current = getState().cherryCloud.credentials?.session
    if (current && current.sessionId === session.sessionId) clearCherryCloudSession()
    return true
  }
  return false
}

async function activeSession(forceRefresh = false): Promise<{ credentials: CherryCloudCredentials; session: CherryCloudSession }> {
  const cloud = getState().cherryCloud
  const credentials = cloud.credentials
  if (!credentials?.device || !credentials.session) {
    throw new GatewayError('尚未登录 Cherry Cloud，请先在「模型服务 → Cherry Plus」中登录', 401, 'cherry_cloud_not_signed_in')
  }
  const session = credentials.session
  if (session.sessionExpiresAt <= Date.now()) {
    clearCherryCloudSession()
    throw new GatewayError('Cherry Cloud 登录已过期，请重新登录', 401, 'cherry_cloud_session_expired')
  }
  if (!forceRefresh && session.accessToken && session.accessExpiresAt - ACCESS_TOKEN_REFRESH_SKEW_MS > Date.now()) {
    return { credentials, session }
  }
  if (refreshInFlight) {
    const refreshed = await refreshInFlight
    return { credentials: getState().cherryCloud.credentials!, session: refreshed }
  }
  const refreshing = refreshSession(credentials, session).finally(() => {
    if (refreshInFlight === refreshing) refreshInFlight = null
  })
  refreshInFlight = refreshing
  const refreshed = await refreshing
  return { credentials: getState().cherryCloud.credentials!, session: refreshed }
}

async function refreshSession(credentials: CherryCloudCredentials, session: CherryCloudSession): Promise<CherryCloudSession> {
  const body = JSON.stringify({ session_id: session.sessionId, refresh_token: session.refreshToken })
  const url = resolveRequestUrl('/api/v1/product-sessions/refresh', session.apiOrigin)
  let res: Response
  try {
    res = await signedFetch(
      url,
      { method: 'POST', body, headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS) },
      credentials,
      session,
      { bearer: false }
    )
  } catch (error) {
    if (error instanceof GatewayError) throw error
    throw new GatewayError(`Cherry Cloud 登录刷新失败：${errorMessage(error)}`, 502, 'cherry_cloud_refresh_failed')
  }
  if (!res.ok) {
    const cleared = sessionClearedByResponse(res, session)
    if (!cleared && res.status === 401 && res.headers.get('cherry-error-code') === 'AUTH_REQUIRED') {
      sessionClearedByResponse(new Response(null, { status: 401, headers: { 'Cherry-Error-Code': 'REAUTH_REQUIRED' } }), session)
    }
    const message = await readResponseError(res, 'Cherry Cloud 登录刷新失败')
    throw new GatewayError(`Cherry Cloud 登录刷新失败：${message}`, 401, 'cherry_cloud_refresh_failed')
  }
  const data: any = await res.json().catch(() => null)
  const tokenSet = data?.token_set
  if (
    !tokenSet ||
    typeof tokenSet.access_token !== 'string' ||
    typeof tokenSet.refresh_token !== 'string' ||
    typeof tokenSet.session_id !== 'string' ||
    !Number.isFinite(Number(tokenSet.expires_in)) ||
    typeof tokenSet.session_expires_at !== 'string'
  ) {
    throw new GatewayError('Cherry Cloud 登录刷新返回了无效响应', 502, 'cherry_cloud_invalid_response')
  }
  const cloud = getState().cherryCloud
  if (cloud.credentials !== credentials || credentials.session !== session) {
    throw new GatewayError('Cherry Cloud 会话已变化，请重试', 409, 'cherry_cloud_session_changed')
  }
  const next: CherryCloudSession = {
    ...session,
    accessToken: tokenSet.access_token,
    accessExpiresAt: Date.now() + Number(tokenSet.expires_in) * 1000,
    refreshToken: tokenSet.refresh_token,
    sessionId: tokenSet.session_id,
    sessionExpiresAt: Date.parse(tokenSet.session_expires_at)
  }
  if (!Number.isFinite(next.sessionExpiresAt)) throw new GatewayError('Cherry Cloud 会话过期时间无效', 502, 'cherry_cloud_invalid_response')
  credentials.session = next
  persist()
  return next
}

async function authenticatedFetch(path: string, init: { method?: string; headers?: HeadersInit; body?: string; signal?: AbortSignal } = {}): Promise<Response> {
  init.signal?.throwIfAborted()
  let current = await activeSession()
  const url = resolveRequestUrl(path, current.session.apiOrigin)
  const headers = new Headers(init.headers)
  const idempotencyKey =
    url.pathname === '/v1/messages' || url.pathname === '/v1/chat/completions'
      ? headers.get('Idempotency-Key') ?? createIdempotencyKey()
      : undefined
  if (idempotencyKey) headers.set('Idempotency-Key', idempotencyKey)
  const requestInit = { ...init, headers }
  let response = await signedFetch(url, requestInit, current.credentials, current.session, { bearer: true, idempotencyKey })
  if (sessionClearedByResponse(response, current.session)) return response
  const code = response.headers.get('cherry-error-code') || ''
  const refreshRequired = response.status === 401 && code === 'AUTH_REQUIRED'
  const replayed = response.status === 409 && code === 'REQUEST_REPLAYED'
  if (!refreshRequired && !replayed) return response
  discardResponse(response)
  init.signal?.throwIfAborted()
  current = await activeSession(refreshRequired)
  response = await signedFetch(url, requestInit, current.credentials, current.session, { bearer: true, idempotencyKey })
  if (sessionClearedByResponse(response, current.session)) return response
  return response
}

/** Signed fetch against the Cherry Cloud API origin for OpenAI-compatible chat completions. */
export async function cherryCloudChatFetch(
  path: string,
  init: { method?: string; headers?: HeadersInit; body?: string; signal?: AbortSignal }
): Promise<Response> {
  return authenticatedFetch(path, init)
}

// ---------------------------------------------------------------------------
// Model sync
// ---------------------------------------------------------------------------

export async function syncCherryCloudModels(): Promise<ModelConfig[]> {
  const cloud = getState().cherryCloud
  if (!cloud.credentials?.session) {
    throw new GatewayError('尚未登录 Cherry Cloud', 401, 'cherry_cloud_not_signed_in')
  }
  try {
    await activeSession()
    const [accountRes, catalogRes] = await Promise.all([
      authenticatedFetch('/api/v1/account', { method: 'GET' }),
      authenticatedFetch(MODEL_CATALOG_PATH, { method: 'GET', headers: { 'anthropic-version': '2023-06-01' } })
    ])
    if (!accountRes.ok) throw new GatewayError(await readResponseError(accountRes, '获取 Cherry Cloud 账号权益失败'), accountRes.status === 401 ? 401 : 502, 'cherry_cloud_sync_failed')
    if (!catalogRes.ok) throw new GatewayError(await readResponseError(catalogRes, '获取 Cherry Cloud 模型目录失败'), catalogRes.status === 401 ? 401 : 502, 'cherry_cloud_sync_failed')
    const account: any = await accountRes.json().catch(() => null)
    const catalog: any = await catalogRes.json().catch(() => null)
    if (!account || !catalog || !Array.isArray(catalog.data)) {
      throw new GatewayError('Cherry Cloud 账号或模型目录响应格式无效', 502, 'cherry_cloud_invalid_response')
    }
    const entitlements: any[] = Array.isArray(account.entitlements) ? account.entitlements : []
    const activeEntitlements = entitlements.filter((item) => item && item.status === 'active' && Array.isArray(item.model_ids))
    const entitledIds = new Set<string>(activeEntitlements.flatMap((item) => item.model_ids.map(String)))
    const catalogEntries: any[] = catalog.data
    const existing = new Map(cloud.models.map((model) => [model.id, model]))
    const models: ModelConfig[] = []
    for (const entry of catalogEntries) {
      if (!entry || typeof entry.id !== 'string' || !entry.id.trim()) continue
      if (entry.endpoint_type !== 'openai-chat-completions') continue
      const isAmd = entry.provider === 'amd'
      const standalone = entry.standalone === true
      const usable = isAmd ? entry.activation_required !== true : standalone ? true : entitledIds.has(entry.id)
      if (!usable) continue
      const id = entry.id.trim()
      const previous = existing.get(id)
      const capabilities = sanitizeCapabilities(entry.capabilities)
      const contextWindow = positiveInt(entry.context_window)
      const maxOutputTokens = positiveInt(entry.max_output_tokens)
      const inputModalities = sanitizeInputModalities(entry.input_modalities ?? entry.inputModalities)
      const outputModalities = sanitizeOutputModalities(entry.output_modalities ?? entry.outputModalities)
      const reasoning = sanitizeReasoning(entry.reasoning)
      const displayName = typeof entry.display_name === 'string' && entry.display_name.trim() ? entry.display_name.trim() : id
      const auto: ModelConfig = {
        id,
        name: displayName,
        enabled: previous?.enabled ?? true,
        ...(capabilities ? { capabilities } : {}),
        ...(contextWindow ? { contextWindow } : {}),
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        ...(inputModalities ? { inputModalities } : {}),
        ...(outputModalities ? { outputModalities } : {}),
        ...(reasoning ? { reasoning } : {}),
        ...(previous?.providerOverride ? { providerOverride: previous.providerOverride } : {}),
        ...(previous?.quotaMultiplier && previous.quotaMultiplier !== 1 ? { quotaMultiplier: previous.quotaMultiplier } : {}),
        source: 'fetched'
      }
      // Every sync restores the catalog's automatic values (manual edits only last until the next sync).
      // The enabled flag, per-model provider override and quota multiplier are kept across sync.
      models.push(auto)
    }
    const planSource = activeEntitlements.find((item) => item.is_free === false) || activeEntitlements[0]
    const plan: CherryCloudPlan | null = planSource
      ? {
          name: String(planSource.plan_name || (planSource.is_free ? '免费套餐' : 'Cherry Plus')),
          isFree: planSource.is_free === true,
          status: 'active'
        }
      : null
    const nextCloud = getState().cherryCloud
    const now = new Date().toISOString()
    nextCloud.models = models
    nextCloud.plan = plan
    nextCloud.quotaPools = parseCherryCloudQuotaPools(account)
    nextCloud.quotaUpdatedAt = now
    nextCloud.lastSyncAt = now
    nextCloud.lastError = models.length > 0 ? null : 'Cherry Cloud 当前没有可用的已授权模型'
    persist()
    return models
  } catch (error) {
    const message = errorMessage(error)
    const nextCloud = getState().cherryCloud
    nextCloud.lastError = message.slice(0, 500)
    persist()
    if (error instanceof GatewayError) throw error
    throw new GatewayError(`同步 Cherry Cloud 模型失败：${message}`, 502, 'cherry_cloud_sync_failed')
  }
}

// ---------------------------------------------------------------------------
// OAuth login lifecycle
// ---------------------------------------------------------------------------

function closePending(pending: PendingLogin): void {
  if (pendingLogin === pending) pendingLogin = null
  clearTimeout(pending.timer)
  try {
    pending.server.close()
  } catch {
    // ignore
  }
}

function createCompletionRedirect(webOrigin: string, result: 'success' | 'error', reason?: string): string {
  const hashQuery = new URLSearchParams({ cherry: result })
  if (reason) hashQuery.set('reason', reason.slice(0, 200))
  let origin = webOrigin
  try {
    origin = new URL(webOrigin).origin
  } catch {
    origin = `http://127.0.0.1:${process.env.PORT || 8787}`
  }
  return `${origin}/#/providers?${hashQuery.toString()}`
}

function redirectCompletion(res: ServerResponse, webOrigin: string, result: 'success' | 'error', reason?: string): void {
  res.writeHead(303, {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    Location: createCompletionRedirect(webOrigin, result, reason)
  })
  res.end()
}

function validatePendingCallback(pending: PendingLogin, callbackUrl: URL): string {
  if (callbackUrl.pathname !== '/cloud-auth/callback') {
    throw new GatewayError('回调地址路径必须是 /cloud-auth/callback', 400, 'cherry_cloud_invalid_callback')
  }
  const error = callbackUrl.searchParams.get('error')
  if (error) throw new GatewayError(`Cherry Cloud 拒绝了登录授权：${error}`, 400, 'cherry_cloud_authorization_denied')
  const authorizationId = callbackUrl.searchParams.get('authorization_id')
  const state = callbackUrl.searchParams.get('state')
  if (!authorizationId || !state || authorizationId !== pending.authorizationId || state !== pending.state) {
    throw new GatewayError('回调地址与当前登录请求不匹配（authorization_id / state 不一致）', 400, 'cherry_cloud_callback_mismatch')
  }
  if (Date.parse(pending.expiresAt) <= Date.now()) {
    throw new GatewayError('Cherry Cloud 授权已过期，请重新发起登录', 400, 'cherry_cloud_authorization_expired')
  }
  const handoffCode = callbackUrl.searchParams.get('handoff_code')
  if (!handoffCode) throw new GatewayError('回调地址缺少 handoff_code', 400, 'cherry_cloud_invalid_callback')
  return handoffCode
}

async function exchangePendingLogin(pending: PendingLogin, callbackUrl: URL): Promise<CherryCloudStatus> {
  const handoffCode = validatePendingCallback(pending, callbackUrl)
  const exchanged = await cloudPostJson(
    `/api/v1/desktop/authorizations/${encodeURIComponent(pending.authorizationId)}/exchange`,
    { state: pending.state, handoff_code: handoffCode, code_verifier: pending.codeVerifier },
    pending.apiOrigin
  )
  const tokenSet = exchanged?.token_set
  const account = exchanged?.account
  if (
    !tokenSet ||
    typeof tokenSet.access_token !== 'string' ||
    typeof tokenSet.refresh_token !== 'string' ||
    typeof tokenSet.session_id !== 'string' ||
    !Number.isFinite(Number(tokenSet.expires_in)) ||
    typeof tokenSet.session_expires_at !== 'string' ||
    !account?.device?.id ||
    !account?.account?.id
  ) {
    throw new GatewayError('Cherry Cloud 登录响应格式无效', 502, 'cherry_cloud_invalid_response')
  }
  const sessionExpiresAt = Date.parse(tokenSet.session_expires_at)
  if (!Number.isFinite(sessionExpiresAt)) throw new GatewayError('Cherry Cloud 会话过期时间无效', 502, 'cherry_cloud_invalid_response')
  const cloud = getState().cherryCloud
  const credentials = cloud.credentials || ensureCredentials()
  const session: CherryCloudSession = {
    apiOrigin: pending.apiOrigin,
    accessToken: tokenSet.access_token,
    accessExpiresAt: Date.now() + Number(tokenSet.expires_in) * 1000,
    refreshToken: tokenSet.refresh_token,
    sessionId: tokenSet.session_id,
    sessionExpiresAt,
    deviceId: String(account.device.id),
    accountId: String(account.account.id),
    displayName: typeof account.account.display_name === 'string' ? account.account.display_name : null
  }
  credentials.session = session
  cloud.enabled = true
  cloud.lastError = null
  persist()
  closePending(pending)
  try {
    await syncCherryCloudModels()
  } catch (error) {
    cloud.lastError = errorMessage(error).slice(0, 500)
    persist()
  }
  return getCherryCloudStatus()
}

function handleLoopbackRequest(req: IncomingMessage, res: ServerResponse): void {
  const pending = pendingLogin
  const port = pending?.callbackPort || 0
  const target = new URL(req.url || '/', `http://127.0.0.1:${port}`)
  if (req.method !== 'GET' || target.pathname !== '/cloud-auth/callback') {
    res.writeHead(404, { 'Cache-Control': 'no-store' }).end('Not found')
    return
  }
  if (!pending || pending.handled || pending.callbackPort !== port) {
    res.writeHead(410, { 'Cache-Control': 'no-store' }).end('Cherry Cloud authorization callback is no longer active')
    return
  }
  pending.handled = true
  exchangePendingLogin(pending, target)
    .then(() => {
      redirectCompletion(res, pending.webOrigin, 'success')
    })
    .catch((error) => {
      if (pendingLogin === pending) closePending(pending)
      redirectCompletion(res, pending.webOrigin, 'error', errorMessage(error))
    })
}

async function openLoopbackServer(): Promise<{ server: Server; port: number }> {
  return await new Promise((resolve, reject) => {
    const server = createServer((req, res) => handleLoopbackRequest(req, res))
    const onError = (error: Error) => reject(error)
    server.once('error', onError)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onError)
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('无法分配 Cherry Cloud 回调端口'))
        return
      }
      resolve({ server, port: address.port })
    })
  })
}

export async function startCherryCloudLogin(webOriginInput?: string): Promise<CherryCloudStatus> {
  const initial = getCherryCloudStatus()
  if (initial.connected) return initial
  if (pendingLogin) closePending(pendingLogin)
  const { origin, region } = await resolveLoginOrigin()
  const credentials = ensureCredentials()
  const secrets = createAuthorizationSecrets()
  const { server, port } = await openLoopbackServer()
  let created: any
  try {
    created = await cloudPostJson(
      '/api/v1/desktop/authorizations',
      {
        state: secrets.state,
        code_challenge: secrets.codeChallenge,
        code_challenge_method: 'S256',
        device_public_key: credentials.device.publicKey,
        machine_code: credentials.machineCode,
        platform: PLATFORM,
        client_version: CLIENT_VERSION,
        callback_port: port
      },
      origin
    )
  } catch (error) {
    server.close()
    throw error
  }
  const authorizationUrl = typeof created?.authorization_url === 'string' ? created.authorization_url : ''
  let parsedAuthUrl: URL | null = null
  try {
    parsedAuthUrl = new URL(authorizationUrl)
  } catch {
    parsedAuthUrl = null
  }
  const validAuthUrl =
    parsedAuthUrl &&
    !parsedAuthUrl.username &&
    !parsedAuthUrl.password &&
    (parsedAuthUrl.protocol === 'https:' ||
      (parsedAuthUrl.protocol === 'http:' && (parsedAuthUrl.hostname === 'localhost' || parsedAuthUrl.hostname === '127.0.0.1' || parsedAuthUrl.hostname === '[::1]')))
  if (typeof created?.authorization_id !== 'string' || !validAuthUrl || typeof created?.expires_at !== 'string' || !Number.isFinite(Date.parse(created.expires_at))) {
    server.close()
    throw new GatewayError('Cherry Cloud 返回了无效的授权响应', 502, 'cherry_cloud_invalid_response')
  }
  let webOrigin = `http://127.0.0.1:${process.env.PORT || 8787}`
  if (webOriginInput) {
    const normalized = normalizeOrigin(webOriginInput)
    if (normalized) webOrigin = normalized
  } else if (process.env.CHERRY_WEB_PUBLIC_URL) {
    const normalized = normalizeOrigin(process.env.CHERRY_WEB_PUBLIC_URL)
    if (normalized) webOrigin = normalized
  }
  const expiresAt = created.expires_at
  const timer = setTimeout(() => {
    const current = pendingLogin
    if (current && current.authorizationId === created.authorization_id) closePending(current)
  }, Math.max(0, Date.parse(expiresAt) - Date.now()) + 1000)
  timer.unref?.()
  pendingLogin = {
    id: randomUUID(),
    apiOrigin: origin,
    region,
    authorizationId: created.authorization_id,
    authorizationUrl: parsedAuthUrl!.toString(),
    state: secrets.state,
    codeVerifier: secrets.codeVerifier,
    expiresAt,
    webOrigin,
    callbackPort: port,
    server,
    timer,
    handled: false
  }
  return getCherryCloudStatus()
}

export function cancelCherryCloudLogin(): CherryCloudStatus {
  if (pendingLogin) closePending(pendingLogin)
  return getCherryCloudStatus()
}

/** Complete a pending login using a callback URL pasted manually (for remote deployments). */
export async function completeCherryCloudLogin(callbackUrlInput: unknown): Promise<CherryCloudStatus> {
  const pending = pendingLogin
  if (!pending) {
    throw new GatewayError('当前没有等待完成的 Cherry Cloud 登录，请先点击「登录 Cherry Cloud」', 400, 'cherry_cloud_no_pending_login')
  }
  const raw = typeof callbackUrlInput === 'string' ? callbackUrlInput.trim() : ''
  if (!raw) throw new GatewayError('请粘贴 Cherry Cloud 回调地址', 400, 'invalid_input')
  let callbackUrl: URL
  try {
    callbackUrl = new URL(raw)
  } catch {
    throw new GatewayError('回调地址格式无效，请粘贴完整的 http://127.0.0.1:.../cloud-auth/callback?... 地址', 400, 'invalid_input')
  }
  return await exchangePendingLogin(pending, callbackUrl)
}

export async function refreshCherryCloud(): Promise<CherryCloudStatus> {
  const cloud = getState().cherryCloud
  if (!cloud.credentials?.session) throw new GatewayError('尚未登录 Cherry Cloud', 401, 'cherry_cloud_not_signed_in')
  await activeSession(true)
  await syncCherryCloudModels()
  return getCherryCloudStatus()
}

export function setCherryCloudEnabled(enabled: boolean): CherryCloudStatus {
  getState().cherryCloud.enabled = Boolean(enabled)
  persist()
  return getCherryCloudStatus()
}

export async function logoutCherryCloud(): Promise<CherryCloudStatus> {
  if (pendingLogin) closePending(pendingLogin)
  const credentials = getState().cherryCloud.credentials
  const session = credentials?.session || null
  clearCherryCloudSession()
  if (credentials && session) {
    try {
      const res = await signedFetch(
        resolveRequestUrl('/api/v1/product-sessions/current', session.apiOrigin),
        { method: 'DELETE', signal: AbortSignal.timeout(10_000) },
        credentials,
        session,
        { bearer: true }
      )
      discardResponse(res)
    } catch {
      // Local logout already succeeded; remote revocation is best-effort.
    }
  }
  return getCherryCloudStatus()
}

export function getCherryCloudStatus(): CherryCloudStatus {
  const cloud = getState().cherryCloud
  const credentials = cloud.credentials
  let session = credentials?.session || null
  if (session && session.sessionExpiresAt <= Date.now()) {
    clearCherryCloudSession()
    session = null
  }
  const edition = session ? trustedStoredOrigin(session.apiOrigin) === CLOUD_ORIGINS.global ? 'global' : 'cn' : currentEdition()
  const apiOrigin = session?.apiOrigin || envOrigin() || CLOUD_ORIGINS[edition]
  const phase = session ? 'signed-in' : pendingLogin ? 'pending' : 'signed-out'
  return {
    phase,
    connected: Boolean(session && credentials?.device),
    enabled: cloud.enabled,
    edition,
    apiOrigin,
    ...(session
      ? {
          account: {
            displayName: session.displayName,
            accountId: session.accountId,
            deviceId: session.deviceId,
            sessionExpiresAt: session.sessionExpiresAt
          }
        }
      : {}),
    ...(cloud.plan ? { plan: cloud.plan } : {}),
    ...(pendingLogin
      ? {
          login: {
            authorizationUrl: pendingLogin.authorizationUrl,
            expiresAt: pendingLogin.expiresAt,
            region: pendingLogin.region
          }
        }
      : {}),
    models: cloud.models,
    lastSyncAt: cloud.lastSyncAt,
    lastError: cloud.lastError,
    quotaPools: cloud.quotaPools || [],
    quotaUpdatedAt: cloud.quotaUpdatedAt || null
  }
}

export function getCherryCloudProvider(): ProviderConfig | null {
  const cloud = getState().cherryCloud
  const credentials = cloud.credentials
  const session = credentials?.session
  if (!cloud.enabled || !session || !credentials?.device || cloud.models.length === 0) return null
  if (session.sessionExpiresAt <= Date.now()) return null
  return {
    id: CHERRY_CLOUD_PROVIDER_ID,
    presetId: 'cherry-cloud',
    name: 'Cherry Plus',
    protocol: 'cherry-cloud',
    baseUrl: session.apiOrigin,
    apiKey: '',
    enabled: true,
    website: editionWebsite(session.apiOrigin),
    color: '#dc4a5c',
    models: cloud.models,
    createdAt: cloud.lastSyncAt || new Date(0).toISOString(),
    updatedAt: cloud.lastSyncAt || new Date(0).toISOString()
  }
}

function editionWebsite(origin: string): string {
  return origin === CLOUD_ORIGINS.global ? 'https://cloud.cherryai.com' : 'https://cloud.cherryai.com.cn'
}

/** On startup, refresh the persisted session in the background and sync entitled models. */
export function initCherryCloudOnStartup(): void {
  const credentials = getState().cherryCloud.credentials
  if (!credentials?.session) return
  if (credentials.session.sessionExpiresAt <= Date.now()) {
    clearCherryCloudSession()
    return
  }
  void syncCherryCloudModels().catch(() => undefined)
}

export function shutdownCherryCloud(): void {
  if (pendingLogin) closePending(pendingLogin)
}