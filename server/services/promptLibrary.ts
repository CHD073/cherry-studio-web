/**
 * Prompt library: reusable prompt templates exposed to agents as native MCP Prompts
 * through the aggregated gateway (names prefixed with `promptlib__`).
 */
import type { PromptLibraryState, PromptTemplate } from '../../shared/types'
import { newId } from '../security'
import { getState, persist } from '../store'
import { GatewayError } from './llm'

const MAX_PROMPTS = 200
const MAX_CONTENT_CHARS = 20000
const MAX_TAGS = 8
const PROMPTLIB_PREFIX = 'promptlib__'

function extractVariables(content: string): string[] {
  const variables: string[] = []
  const pattern = /\{\{\s*([a-zA-Z0-9_\-\u4e00-\u9fff]+)\s*\}\}/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(content)) !== null) {
    const name = match[1]
    if (!variables.includes(name)) variables.push(name)
    if (variables.length >= 30) break
  }
  return variables
}

function normalizeTags(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new GatewayError('tags 必须是字符串数组', 400, 'invalid_input')
  const tags: string[] = []
  for (const raw of value) {
    if (typeof raw !== 'string') continue
    const tag = raw.trim().slice(0, 30)
    if (tag && !tags.includes(tag)) tags.push(tag)
    if (tags.length >= MAX_TAGS) break
  }
  return tags
}

function cleanContent(value: unknown): string {
  const content = typeof value === 'string' ? value.trim() : ''
  if (!content) throw new GatewayError('提示词内容不能为空', 400, 'invalid_input')
  if (content.length > MAX_CONTENT_CHARS) {
    throw new GatewayError(`提示词内容过长（${content.length} 字符），上限 ${MAX_CONTENT_CHARS} 字符`, 400, 'invalid_input')
  }
  return content
}

function requirePrompt(id: string): PromptTemplate {
  const prompt = getState().promptLibrary.prompts.find((item) => item.id === id)
  if (!prompt) throw new GatewayError('提示词模板不存在', 404, 'not_found')
  return prompt
}

export function buildPromptLibraryState(): PromptLibraryState {
  const library = getState().promptLibrary
  return { enabled: library.enabled, prompts: library.prompts }
}

export function promptLibraryAvailable(): boolean {
  const library = getState().promptLibrary
  return library.enabled && library.prompts.length > 0
}

export function updatePromptLibrarySettings(input: { enabled?: unknown }): PromptLibraryState {
  if (input.enabled !== undefined) getState().promptLibrary.enabled = Boolean(input.enabled)
  persist()
  return buildPromptLibraryState()
}

export function createPrompt(input: Record<string, unknown>): PromptLibraryState {
  const library = getState().promptLibrary
  if (library.prompts.length >= MAX_PROMPTS) throw new GatewayError(`提示词数量已达上限（${MAX_PROMPTS} 条）`, 400, 'prompt_limit_reached')
  const name = String(input.name ?? '').trim().slice(0, 80)
  if (!name) throw new GatewayError('请填写提示词名称', 400, 'invalid_input')
  if (library.prompts.some((item) => item.name === name)) throw new GatewayError(`提示词「${name}」已存在`, 409, 'already_exists')
  const content = cleanContent(input.content)
  const description = typeof input.description === 'string' && input.description.trim() ? input.description.trim().slice(0, 500) : undefined
  const tags = normalizeTags(input.tags)
  const now = new Date().toISOString()
  const prompt: PromptTemplate = {
    id: newId('prm'),
    name,
    ...(description ? { description } : {}),
    content,
    tags,
    variables: extractVariables(content),
    createdAt: now,
    updatedAt: now
  }
  library.prompts.push(prompt)
  persist()
  return buildPromptLibraryState()
}

export function updatePrompt(id: string, input: Record<string, unknown>): PromptLibraryState {
  const prompt = requirePrompt(id)
  const library = getState().promptLibrary
  if (input.name !== undefined) {
    const name = String(input.name ?? '').trim().slice(0, 80)
    if (!name) throw new GatewayError('提示词名称不能为空', 400, 'invalid_input')
    if (library.prompts.some((item) => item.id !== id && item.name === name)) {
      throw new GatewayError(`提示词「${name}」已存在`, 409, 'already_exists')
    }
    prompt.name = name
  }
  if (input.description !== undefined) {
    const description = String(input.description ?? '').trim().slice(0, 500)
    prompt.description = description || undefined
  }
  if (input.content !== undefined) {
    prompt.content = cleanContent(input.content)
    prompt.variables = extractVariables(prompt.content)
  }
  if (input.tags !== undefined) prompt.tags = normalizeTags(input.tags)
  prompt.updatedAt = new Date().toISOString()
  persist()
  return buildPromptLibraryState()
}

export function deletePrompt(id: string): PromptLibraryState {
  requirePrompt(id)
  getState().promptLibrary.prompts = getState().promptLibrary.prompts.filter((item) => item.id !== id)
  persist()
  return buildPromptLibraryState()
}

// ---------------------------------------------------------------------------
// MCP Prompt exposure
// ---------------------------------------------------------------------------

function promptSlug(name: string, id: string): string {
  const ascii = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 28)
    .replace(/_+$/g, '')
  if (ascii) return ascii
  const suffix = id.replace(/^prm_/, '').replace(/[^a-z0-9]/gi, '').slice(-4).toLowerCase() || 'p'
  return `p_${suffix}`
}

export interface ExposedLibraryPrompt {
  exposedName: string
  template: PromptTemplate
}

/** Deterministic `promptlib__<slug>` names for all library templates (deduplicated). */
export function listExposedLibraryPrompts(): ExposedLibraryPrompt[] {
  const used = new Set<string>()
  return getState().promptLibrary.prompts.map((template) => {
    const base = promptSlug(template.name, template.id)
    let slug = base
    let index = 2
    while (used.has(slug)) {
      slug = `${base.slice(0, 26)}_${index}`
      index += 1
    }
    used.add(slug)
    return { exposedName: `${PROMPTLIB_PREFIX}${slug}`, template }
  })
}

/** Fill `{{variable}}` placeholders with provided arguments; missing ones are kept as-is. */
export function renderLibraryPrompt(template: PromptTemplate, args: Record<string, string>): string {
  return template.content.replace(/\{\{\s*([a-zA-Z0-9_\-\u4e00-\u9fff]+)\s*\}\}/g, (whole, name: string) => {
    const value = args[name]
    return typeof value === 'string' && value !== '' ? value : whole
  })
}

export { PROMPTLIB_PREFIX }