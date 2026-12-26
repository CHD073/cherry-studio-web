/**
 * Skills registry: reusable SKILL.md-style instruction bundles distributed to local agents via
 * the aggregated MCP gateway (`skill_list` / `skill_get`) and HTTP (`/v1/skills`).
 */
import type { SkillRecord, SkillsState } from '../../shared/types'
import { newId } from '../security'
import { getState, persist } from '../store'
import { GatewayError } from './llm'

const MAX_SKILLS = 200
const MAX_CONTENT_CHARS = 100_000
const SLUG_MAX_LENGTH = 32

function cleanName(value: unknown): string {
  const name = String(value ?? '').trim().slice(0, 80)
  if (!name) throw new GatewayError('请填写 Skill 名称', 400, 'invalid_input')
  return name
}

function cleanContent(value: unknown): string {
  const content = typeof value === 'string' ? value.trim() : ''
  if (!content) throw new GatewayError('Skill 内容不能为空', 400, 'invalid_input')
  if (content.length > MAX_CONTENT_CHARS) {
    throw new GatewayError(`Skill 内容过长（${content.length} 字符），上限 ${MAX_CONTENT_CHARS} 字符`, 400, 'invalid_input')
  }
  return content
}

function cleanDescription(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const description = String(value).trim().slice(0, 500)
  return description || undefined
}

function normalizeTags(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new GatewayError('tags 必须是字符串数组', 400, 'invalid_input')
  const tags: string[] = []
  for (const raw of value) {
    if (typeof raw !== 'string') continue
    const tag = raw.trim().slice(0, 30)
    if (tag && !tags.includes(tag)) tags.push(tag)
    if (tags.length >= 10) break
  }
  return tags
}

function baseSlug(name: string, id: string): string {
  const ascii = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, SLUG_MAX_LENGTH)
    .replace(/_+$/g, '')
  if (ascii) return ascii
  const suffix = id.replace(/^skl_/, '').replace(/[^a-z0-9]/gi, '').slice(-4).toLowerCase() || 's'
  return `s_${suffix}`
}

function uniqueSlug(name: string, id: string, selfId?: string): string {
  const existing = getState().skills.skills.filter((skill) => skill.id !== selfId).map((skill) => skill.slug)
  const base = baseSlug(name, id)
  let slug = base
  let index = 2
  while (existing.includes(slug)) {
    slug = `${base.slice(0, SLUG_MAX_LENGTH - 3)}_${index}`
    index += 1
  }
  return slug
}

export function buildSkillsState(): SkillsState {
  return { enabled: getState().skills.enabled, skills: getState().skills.skills }
}

export function skillsAvailable(): boolean {
  const skills = getState().skills
  return skills.enabled && skills.skills.length > 0
}

export function updateSkillsSettings(input: { enabled?: unknown }): SkillsState {
  if (input.enabled !== undefined) getState().skills.enabled = Boolean(input.enabled)
  persist()
  return buildSkillsState()
}

export function createSkill(input: Record<string, unknown>): SkillsState {
  const skills = getState().skills
  if (skills.skills.length >= MAX_SKILLS) throw new GatewayError(`Skill 数量已达上限（${MAX_SKILLS} 个）`, 400, 'skill_limit_reached')
  const name = cleanName(input.name)
  if (skills.skills.some((skill) => skill.name === name)) throw new GatewayError(`Skill「${name}」已存在`, 409, 'already_exists')
  const content = cleanContent(input.content)
  const now = new Date().toISOString()
  const id = newId('skl')
  const record: SkillRecord = {
    id,
    name,
    slug: uniqueSlug(name, id),
    ...(cleanDescription(input.description) ? { description: cleanDescription(input.description) } : {}),
    tags: normalizeTags(input.tags),
    content,
    createdAt: now,
    updatedAt: now
  }
  skills.skills.push(record)
  persist()
  return buildSkillsState()
}

export function updateSkill(id: string, input: Record<string, unknown>): SkillsState {
  const skills = getState().skills
  const record = skills.skills.find((skill) => skill.id === id)
  if (!record) throw new GatewayError('Skill 不存在', 404, 'not_found')
  if (input.name !== undefined) {
    const name = cleanName(input.name)
    if (skills.skills.some((skill) => skill.id !== id && skill.name === name)) {
      throw new GatewayError(`Skill「${name}」已存在`, 409, 'already_exists')
    }
    if (name !== record.name) {
      record.name = name
      record.slug = uniqueSlug(name, id, id)
    }
  }
  if (input.description !== undefined) record.description = cleanDescription(input.description)
  if (input.tags !== undefined) record.tags = normalizeTags(input.tags)
  if (input.content !== undefined) record.content = cleanContent(input.content)
  record.updatedAt = new Date().toISOString()
  persist()
  return buildSkillsState()
}

export function deleteSkill(id: string): SkillsState {
  const skills = getState().skills
  const before = skills.skills.length
  skills.skills = skills.skills.filter((skill) => skill.id !== id)
  if (skills.skills.length === before) throw new GatewayError('Skill 不存在', 404, 'not_found')
  persist()
  return buildSkillsState()
}

/** Match a Skill by id, exact name, case-insensitive name, or slug. */
export function findSkill(ref: string): SkillRecord | undefined {
  const wanted = String(ref ?? '').trim()
  if (!wanted) return undefined
  const lower = wanted.toLowerCase()
  return (
    getState().skills.skills.find((skill) => skill.id === wanted) ||
    getState().skills.skills.find((skill) => skill.name === wanted) ||
    getState().skills.skills.find((skill) => skill.slug === lower) ||
    getState().skills.skills.find((skill) => skill.name.toLowerCase() === lower)
  )
}