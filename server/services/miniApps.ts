/**
 * Mini Apps: admin-authored single-file HTML tools served at public `/apps/<slug>` URLs with a
 * CSP sandbox (opaque origin, no cookies / localStorage). Apps call the model gateway directly
 * from the browser via `/v1/*` using a gateway key entered by the user or embedded by the admin.
 */
import type { MiniAppRecord, MiniAppsState } from '../../shared/types'
import { newId } from '../security'
import { getState, persist } from '../store'
import { GatewayError } from './llm'

const MAX_APPS = 50
const MAX_HTML_CHARS = 200_000
const SLUG_MAX_LENGTH = 32

function cleanName(value: unknown): string {
  const name = String(value ?? '').trim().slice(0, 80)
  if (!name) throw new GatewayError('请填写 Mini App 名称', 400, 'invalid_input')
  return name
}

function cleanHtml(value: unknown): string {
  const html = typeof value === 'string' ? value : ''
  if (!html.trim()) throw new GatewayError('Mini App HTML 内容不能为空', 400, 'invalid_input')
  if (html.length > MAX_HTML_CHARS) throw new GatewayError(`HTML 内容过长（${html.length} 字符），上限 ${MAX_HTML_CHARS} 字符`, 400, 'invalid_input')
  return html
}

function cleanDescription(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const description = String(value).trim().slice(0, 500)
  return description || undefined
}

function baseSlug(name: string, id: string): string {
  const ascii = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX_LENGTH)
    .replace(/-+$/g, '')
  if (ascii) return ascii
  const suffix = id.replace(/^app_/, '').replace(/[^a-z0-9]/gi, '').slice(-4).toLowerCase() || 'a'
  return `app-${suffix}`
}

function uniqueSlug(name: string, id: string, selfId?: string): string {
  const existing = getState().miniApps.apps.filter((app) => app.id !== selfId).map((app) => app.slug)
  const base = baseSlug(name, id)
  let slug = base
  let index = 2
  while (existing.includes(slug)) {
    slug = `${base.slice(0, SLUG_MAX_LENGTH - 3)}-${index}`
    index += 1
  }
  return slug
}

export function buildMiniAppsState(): MiniAppsState {
  return { enabled: getState().miniApps.enabled, apps: getState().miniApps.apps }
}

export function updateMiniAppsSettings(input: { enabled?: unknown }): MiniAppsState {
  if (input.enabled !== undefined) getState().miniApps.enabled = Boolean(input.enabled)
  persist()
  return buildMiniAppsState()
}

export function createMiniApp(input: Record<string, unknown>): MiniAppsState {
  const state = getState().miniApps
  if (state.apps.length >= MAX_APPS) throw new GatewayError(`Mini App 数量已达上限（${MAX_APPS} 个）`, 400, 'app_limit_reached')
  const name = cleanName(input.name)
  if (state.apps.some((app) => app.name === name)) throw new GatewayError(`Mini App「${name}」已存在`, 409, 'already_exists')
  const html = cleanHtml(input.html)
  const now = new Date().toISOString()
  const id = newId('app')
  const record: MiniAppRecord = {
    id,
    name,
    slug: uniqueSlug(name, id),
    ...(cleanDescription(input.description) ? { description: cleanDescription(input.description) } : {}),
    html,
    enabled: input.enabled !== false,
    createdAt: now,
    updatedAt: now
  }
  state.apps.push(record)
  persist()
  return buildMiniAppsState()
}

export function updateMiniApp(id: string, input: Record<string, unknown>): MiniAppsState {
  const state = getState().miniApps
  const record = state.apps.find((app) => app.id === id)
  if (!record) throw new GatewayError('Mini App 不存在', 404, 'not_found')
  if (input.name !== undefined) {
    const name = cleanName(input.name)
    if (state.apps.some((app) => app.id !== id && app.name === name)) throw new GatewayError(`Mini App「${name}」已存在`, 409, 'already_exists')
    if (name !== record.name) {
      record.name = name
      record.slug = uniqueSlug(name, id, id)
    }
  }
  if (input.description !== undefined) record.description = cleanDescription(input.description)
  if (input.html !== undefined) record.html = cleanHtml(input.html)
  if (input.enabled !== undefined) record.enabled = Boolean(input.enabled)
  record.updatedAt = new Date().toISOString()
  persist()
  return buildMiniAppsState()
}

export function deleteMiniApp(id: string): MiniAppsState {
  const state = getState().miniApps
  const before = state.apps.length
  state.apps = state.apps.filter((app) => app.id !== id)
  if (state.apps.length === before) throw new GatewayError('Mini App 不存在', 404, 'not_found')
  persist()
  return buildMiniAppsState()
}

export function findPublicMiniApp(slug: string): MiniAppRecord | undefined {
  const state = getState().miniApps
  if (!state.enabled) return undefined
  const wanted = String(slug || '').trim().toLowerCase()
  if (!wanted) return undefined
  return state.apps.find((app) => app.slug === wanted && app.enabled)
}