import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const DATA_DIR = process.env.CHERRY_WEB_DATA_DIR
  ? resolve(process.env.CHERRY_WEB_DATA_DIR)
  : resolve(process.cwd(), 'data')

mkdirSync(DATA_DIR, { recursive: true })

let cachedKey: Buffer | null = null

function getKey(): Buffer {
  if (cachedKey) return cachedKey
  if (process.env.CHERRY_WEB_SECRET) {
    cachedKey = createHash('sha256').update(process.env.CHERRY_WEB_SECRET).digest()
    return cachedKey
  }
  const keyFile = join(DATA_DIR, '.secret.key')
  if (existsSync(keyFile)) {
    const hex = readFileSync(keyFile, 'utf8').trim()
    if (/^[0-9a-f]{64}$/i.test(hex)) {
      cachedKey = Buffer.from(hex, 'hex')
      return cachedKey
    }
  }
  const key = randomBytes(32)
  writeFileSync(keyFile, key.toString('hex'), { encoding: 'utf8', mode: 0o600 })
  cachedKey = key
  return cachedKey
}

/** AES-256-GCM encryption. Output format: v1.<iv>.<tag>.<ciphertext> (base64url parts). */
export function encryptSecret(plain: string): string {
  if (!plain) return ''
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', getKey(), iv)
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return ['v1', iv.toString('base64url'), tag.toString('base64url'), encrypted.toString('base64url')].join('.')
}

export function decryptSecret(payload: string | undefined | null): string {
  if (!payload) return ''
  if (!payload.startsWith('v1.')) return payload
  try {
    const [, ivPart, tagPart, dataPart] = payload.split('.')
    const decipher = createDecipheriv('aes-256-gcm', getKey(), Buffer.from(ivPart, 'base64url'))
    decipher.setAuthTag(Buffer.from(tagPart, 'base64url'))
    return Buffer.concat([decipher.update(Buffer.from(dataPart, 'base64url')), decipher.final()]).toString('utf8')
  } catch (error) {
    console.error('[security] Failed to decrypt a stored secret. Was CHERRY_WEB_SECRET changed?')
    return ''
  }
}

export function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

export function newId(prefix = ''): string {
  const raw = randomUUID().replace(/-/g, '')
  return prefix ? `${prefix}_${raw.slice(0, 16)}` : raw.slice(0, 16)
}

export function generateGatewayKey(): string {
  return `csw-${randomBytes(24).toString('base64url')}`
}

// ---------------------------------------------------------------------------
// Admin API access token
// ---------------------------------------------------------------------------

/** Admin API auth is enabled when CHERRY_WEB_ADMIN_TOKEN is set to a non-empty value. */
export function adminAuthEnabled(): boolean {
  return Boolean((process.env.CHERRY_WEB_ADMIN_TOKEN || '').trim())
}

/**
 * Constant-time comparison of a presented admin token against CHERRY_WEB_ADMIN_TOKEN.
 * Returns true when admin auth is disabled (local trusted mode).
 */
export function verifyAdminToken(candidate: string | undefined | null): boolean {
  const expected = (process.env.CHERRY_WEB_ADMIN_TOKEN || '').trim()
  if (!expected) return true
  const presented = (candidate || '').trim()
  if (!presented) return false
  const a = createHash('sha256').update(presented).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}
