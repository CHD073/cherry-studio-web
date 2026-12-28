import type { ModelReasoning } from '../shared/types'
import { formatContextWindow } from './utils'

/** Chinese labels for model capability tags (catalog / Cherry Plus values). */
export const MODEL_CAPABILITY_LABELS: Record<string, string> = {
  'function-call': '工具调用',
  reasoning: '推理',
  'structured-output': '结构化输出',
  'file-input': '文件输入',
  'image-recognition': '图像理解',
  'video-recognition': '视频理解',
  'audio-recognition': '音频理解',
  'audio-transcript': '音频转写',
  'computer-use': '电脑操作',
  'file-search': '文件检索',
  'image-generation': '图像生成',
  'video-generation': '视频生成',
  'audio-generation': '音频生成',
  embedding: '向量嵌入',
  rerank: '重排序'
}

/** Capability tags offered in the edit dialog (unknown existing tags stay editable too). */
export const MODEL_CAPABILITY_OPTIONS = [
  'function-call',
  'reasoning',
  'structured-output',
  'file-input',
  'image-recognition',
  'video-recognition',
  'audio-recognition',
  'audio-transcript',
  'image-generation',
  'video-generation',
  'audio-generation',
  'embedding',
  'rerank',
  'computer-use',
  'file-search'
]

export const INPUT_MODALITY_LABELS: Record<string, string> = {
  text: '文本',
  image: '图片',
  audio: '音频',
  video: '视频',
  file: '文件'
}

export const OUTPUT_MODALITY_LABELS: Record<string, string> = {
  text: '文本',
  image: '图片',
  audio: '音频',
  video: '视频',
  vector: '向量'
}

export const INPUT_MODALITY_OPTIONS = ['text', 'image', 'audio', 'video']
export const OUTPUT_MODALITY_OPTIONS = ['text', 'image', 'audio', 'video', 'vector']

export const REASONING_EFFORT_OPTIONS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'auto']
export const REASONING_EFFORT_LABELS: Record<string, string> = {
  none: '关闭',
  minimal: '极简',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高',
  auto: '自动'
}

export function capabilityLabel(value: string): string {
  return MODEL_CAPABILITY_LABELS[value] || value
}

export function inputModalityLabel(value: string): string {
  return INPUT_MODALITY_LABELS[value] || value
}

export function outputModalityLabel(value: string): string {
  return OUTPUT_MODALITY_LABELS[value] || value
}

export function reasoningEffortLabel(value: string): string {
  return REASONING_EFFORT_LABELS[value] || value
}

export interface ModelMetaLike {
  capabilities?: string[]
  contextWindow?: number
  maxOutputTokens?: number
  inputModalities?: string[]
  outputModalities?: string[]
  reasoning?: ModelReasoning | null
}

/** Token limit formatting that keeps 0 visible (unlike context windows). */
export function formatTokenLimit(value?: number | null): string {
  if (value === undefined || value === null) return ''
  return value <= 0 ? '0' : formatContextWindow(value)
}

/** Human summary of reasoning metadata, e.g. "档位 低 / 中 / 高 · 默认 高 · 预算 1K–64K". */
export function reasoningSummary(reasoning?: ModelReasoning | null): string {
  if (!reasoning) return ''
  const parts: string[] = []
  if (reasoning.supportedEfforts && reasoning.supportedEfforts.length > 0) {
    parts.push(`档位 ${reasoning.supportedEfforts.map(reasoningEffortLabel).join(' / ')}`)
  } else {
    parts.push('支持')
  }
  if (reasoning.defaultEffort) parts.push(`默认 ${reasoningEffortLabel(reasoning.defaultEffort)}`)
  const limits = reasoning.thinkingTokenLimits
  if (limits && (limits.min !== undefined || limits.max !== undefined)) {
    const min = limits.min !== undefined ? formatTokenLimit(limits.min) : '0'
    const max = limits.max !== undefined ? formatTokenLimit(limits.max) : '∞'
    parts.push(`预算 ${min}–${max}`)
  }
  return parts.join(' · ')
}

/** Compact one-line model metadata summary used in model lists and cards. */
export function modelMetaSummary(meta: ModelMetaLike): string {
  const parts: string[] = []
  if (meta.contextWindow) parts.push(`上下文 ${formatContextWindow(meta.contextWindow)}`)
  if (meta.maxOutputTokens) parts.push(`最大输出 ${formatContextWindow(meta.maxOutputTokens)}`)
  if (meta.inputModalities && meta.inputModalities.length > 0) {
    parts.push(`输入 ${meta.inputModalities.map(inputModalityLabel).join('/')}`)
  }
  if (meta.outputModalities && meta.outputModalities.length > 0) {
    parts.push(`输出 ${meta.outputModalities.map(outputModalityLabel).join('/')}`)
  }
  const reasoning = reasoningSummary(meta.reasoning)
  if (reasoning) parts.push(`思考 ${reasoning}`)
  return parts.join(' · ')
}

export const MANUAL_FIELD_LABELS: Record<string, string> = {
  name: '显示名称',
  contextWindow: '上下文窗口',
  maxOutputTokens: '最大输出',
  capabilities: '功能标签',
  inputModalities: '输入能力',
  outputModalities: '输出能力',
  reasoning: '思考能力'
}
