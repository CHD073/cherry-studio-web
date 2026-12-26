#!/usr/bin/env node
/**
 * Built-in demo MCP server used by Cherry Studio Web to verify stdio connections offline.
 * Run manually: node server/demo-mcp.mjs
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema
} from '@modelcontextprotocol/sdk/types.js'

const server = new Server(
  { name: 'cherry-demo-mcp', version: '1.0.0', title: 'Cherry Studio Web 演示服务器' },
  { capabilities: { tools: {}, resources: {}, prompts: {} } }
)

const tools = [
  {
    name: 'roll_dice',
    description: '掷骰子并返回每次点数与总和。适合测试工具调用链路。',
    inputSchema: {
      type: 'object',
      properties: {
        sides: { type: 'integer', minimum: 2, maximum: 1000, default: 6, description: '骰子面数' },
        count: { type: 'integer', minimum: 1, maximum: 10, default: 2, description: '骰子数量（1-10）' }
      }
    }
  },
  {
    name: 'get_time',
    description: '获取当前时间，可指定 IANA 时区（例如 Asia/Shanghai、America/New_York）。',
    inputSchema: {
      type: 'object',
      properties: {
        timezone: { type: 'string', description: 'IANA 时区名称，默认使用服务器本地时区' }
      }
    }
  },
  {
    name: 'echo',
    description: '原样返回输入文本，用于验证参数传递。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要回显的文本' }
      },
      required: ['text']
    }
  },
  {
    name: 'text_stats',
    description: '统计一段文本的字符数、词数、行数与中文字符数。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '需要统计的文本' }
      },
      required: ['text']
    }
  }
]

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params
  try {
    if (name === 'roll_dice') {
      const sides = Math.min(1000, Math.max(2, Number.parseInt(args.sides ?? 6, 10) || 6))
      const count = Math.min(10, Math.max(1, Number.parseInt(args.count ?? 2, 10) || 2))
      const rolls = Array.from({ length: count }, () => 1 + Math.floor(Math.random() * sides))
      const total = rolls.reduce((sum, value) => sum + value, 0)
      return {
        content: [{ type: 'text', text: `🎲 掷出 ${count}d${sides}：${rolls.join(' + ')} = ${total}` }],
        structuredContent: { sides, count, rolls, total }
      }
    }
    if (name === 'get_time') {
      const timezone = typeof args.timezone === 'string' && args.timezone.trim() ? args.timezone.trim() : undefined
      const now = new Date()
      let formatted
      try {
        formatted = new Intl.DateTimeFormat('zh-CN', {
          dateStyle: 'full',
          timeStyle: 'long',
          timeZone: timezone
        }).format(now)
      } catch {
        return { isError: true, content: [{ type: 'text', text: `无效的时区：${timezone}` }] }
      }
      return {
        content: [{ type: 'text', text: `当前时间（${timezone || '服务器本地时区'}）：${formatted}` }],
        structuredContent: { iso: now.toISOString(), timezone: timezone || null, formatted }
      }
    }
    if (name === 'echo') {
      const text = String(args.text ?? '')
      return { content: [{ type: 'text', text: `回声：${text}` }] }
    }
    if (name === 'text_stats') {
      const text = String(args.text ?? '')
      const chinese = (text.match(/[\u4e00-\u9fff]/g) || []).length
      const words = text
        .replace(/[\u4e00-\u9fff]/g, ' ')
        .split(/\s+/)
        .filter(Boolean).length
      const stats = {
        characters: [...text].length,
        chineseCharacters: chinese,
        words,
        lines: text ? text.split(/\r?\n/).length : 0
      }
      return {
        content: [{ type: 'text', text: `字符数 ${stats.characters} · 中文 ${stats.chineseCharacters} · 英文词 ${stats.words} · 行数 ${stats.lines}` }],
        structuredContent: stats
      }
    }
    return { isError: true, content: [{ type: 'text', text: `未知工具：${name}` }] }
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: `工具执行失败：${error?.message || String(error)}` }] }
  }
})

const resources = [
  {
    uri: 'demo://about',
    name: '关于演示服务器',
    description: '内置演示 MCP 服务器的说明文档',
    mimeType: 'text/markdown'
  },
  {
    uri: 'demo://config',
    name: '运行环境信息',
    description: '当前进程的 Node 版本与平台信息（JSON）',
    mimeType: 'application/json'
  }
]

server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources }))

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  const { uri } = request.params
  if (uri === 'demo://about') {
    return {
      contents: [
        {
          uri,
          mimeType: 'text/markdown',
          text: '# Cherry Studio Web 演示 MCP 服务器\n\n这是一个通过 stdio 通信的本地 MCP 服务器，用于验证：\n\n- 工具（Tools）：`roll_dice`、`get_time`、`echo`、`text_stats`\n- 资源（Resources）：`demo://about`、`demo://config`\n- 提示词（Prompts）：`code_review`、`brainstorm`\n\n你可以把它当作接入真实 MCP 服务器前的连通性测试。'
        }
      ]
    }
  }
  if (uri === 'demo://config') {
    return {
      contents: [
        {
          uri,
          mimeType: 'application/json',
          text: JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, pid: process.pid }, null, 2)
        }
      ]
    }
  }
  throw new Error(`资源不存在：${uri}`)
})

const prompts = [
  {
    name: 'code_review',
    description: '生成一份结构化的代码审查提示词',
    arguments: [
      { name: 'language', description: '编程语言', required: true },
      { name: 'code', description: '要审查的代码', required: true }
    ]
  },
  {
    name: 'brainstorm',
    description: '围绕某个主题发起头脑风暴',
    arguments: [
      { name: 'topic', description: '主题', required: true },
      { name: 'count', description: '希望得到的点子数量', required: false }
    ]
  }
]

server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts }))

server.setRequestHandler(GetPromptRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params
  if (name === 'code_review') {
    return {
      description: '代码审查提示词',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `你是一位严谨的资深工程师。请审查下面的 ${args.language || '未知语言'} 代码，从正确性、可读性、性能与安全性四个方面给出改进建议：\n\n\`\`\`${args.language || ''}\n${args.code || ''}\n\`\`\``
          }
        }
      ]
    }
  }
  if (name === 'brainstorm') {
    const count = args.count || '10'
    return {
      description: '头脑风暴提示词',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `请围绕「${args.topic || '未指定主题'}」给出 ${count} 个有创意且可落地的点子，每个点子用一句话说明价值。`
          }
        }
      ]
    }
  }
  throw new Error(`Prompt 不存在：${name}`)
})

const transport = new StdioServerTransport()
await server.connect(transport)
console.error('[demo-mcp] Cherry Studio Web demo MCP server started over stdio')
