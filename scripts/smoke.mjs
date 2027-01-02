#!/usr/bin/env node
/**
 * End-to-end smoke test for Cherry Studio Web.
 *
 * Usage: start the backend first (`pnpm dev:server` or `pnpm start`), then run `pnpm smoke`.
 * The script spins up a tiny local mock upstream that speaks OpenAI, Anthropic and
 * Gemini protocols, creates temporary providers/keys/MCP servers, verifies the whole
 * flow and removes everything it created.
 *
 *   SMOKE_BASE=http://127.0.0.1:8787 pnpm smoke
 */
import { createCanvas, PDFDocument } from '@napi-rs/canvas'
import { spawn } from 'node:child_process'
import { createHash, createHmac, createPublicKey, randomUUID, verify as verifySignature } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(SCRIPT_DIR, '..')

/**
 * By default the script boots its own backend on a random port with an isolated
 * data directory, so it never touches your real providers/keys. Set SMOKE_BASE to
 * test an already running instance instead.
 */
let BASE = (process.env.SMOKE_BASE || '').replace(/\/+$/, '')
const SUFFIX = Date.now().toString(36)
let ADMIN_TOKEN = process.env.SMOKE_ADMIN_TOKEN || ''
const created = { providers: [], keys: [], mcp: [], knowledgeBases: [], knowledge: { prevEmbeddingModel: null }, memory: { ids: [] }, tasks: [], prompts: [], skills: [], aliasIds: [], channels: [], apps: [], modelGroups: [], exposed: [] }
const mockWebhookCalls = []
const mockUpstreamCalls = []
/** Anthropic-protocol upstream calls (kept apart from mockUpstreamCalls so OpenAI call counts stay exact). */
const mockAnthropicCalls = []
/** Gemini-protocol upstream calls (kept apart from mockUpstreamCalls so OpenAI call counts stay exact). */
const mockGeminiCalls = []
const mockTelegram = { updates: [], sent: [] }
let mockWebdavFile = ''

let passed = 0
let failed = 0
const failures = []

function check(name, condition, detail = '') {
  if (condition) {
    passed++
    console.log(`  [PASS] ${name}`)
  } else {
    failed++
    failures.push(name)
    console.log(`  [FAIL] ${name}${detail ? ` -- ${detail}` : ''}`)
  }
}

function section(title) {
  console.log(`\n== ${title} ==`)
}

async function api(method, path, body, headers = {}, opts = {}) {
  const init = { method, headers: { ...headers } }
  // The smoke script's own server always enables admin auth; management calls auto-attach the token.
  if (
    ADMIN_TOKEN &&
    path.startsWith('/api/') &&
    !opts.noAdmin &&
    !init.headers.Authorization &&
    !init.headers.authorization &&
    !init.headers['x-admin-token']
  ) {
    init.headers.Authorization = `Bearer ${ADMIN_TOKEN}`
  }
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json'
    init.body = typeof body === 'string' ? body : JSON.stringify(body)
  }
  // Legacy smoke assertions expect the full snapshot; keep logs included for existing GET tests.
  if (method === 'GET' && (path === '/api/gateway' || path === '/api/mcp/gateway')) {
    path += '?includeLogs=1'
  }
  const res = await fetch(`${BASE}${path}`, init)
  const text = await res.text()
  let json
  try {
    json = text ? JSON.parse(text) : undefined
  } catch {
    json = undefined
  }
  return { status: res.status, json, text, headers: res.headers }
}

// ---------------------------------------------------------------------------
// Mock upstream
// ---------------------------------------------------------------------------

function readBody(req) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => resolve(raw))
  })
}

/** Deterministic toy embedding: hashed bag of (ascii words | single CJK chars), L2-normalized. */
function mockEmbedding(text) {
  const dims = 128
  const vec = new Array(dims).fill(0)
  const tokens = String(text || '').toLowerCase().match(/[a-z0-9]+|[\u4e00-\u9fff]/g) || []
  for (const token of tokens) {
    let hash = 2166136261
    for (let i = 0; i < token.length; i++) {
      hash ^= token.charCodeAt(i)
      hash = Math.imul(hash, 16777619)
    }
    vec[Math.abs(hash) % dims] += 1
  }
  if (tokens.length === 0) vec[0] = 1
  const norm = Math.sqrt(vec.reduce((sum, value) => sum + value * value, 0)) || 1
  return vec.map((value) => Math.round((value / norm) * 10000) / 10000)
}

/** CRC-32 for generated ZIP fixtures. */
function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** Build a minimal uncompressed (stored) ZIP buffer from { name: text } entries. */
function makeZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, data] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, 'utf8')
    const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')
    const crc = crc32(dataBuf)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(dataBuf.length, 18)
    local.writeUInt32LE(dataBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, nameBuf, dataBuf)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(dataBuf.length, 20)
    central.writeUInt32LE(dataBuf.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBuf)
    offset += 30 + nameBuf.length + dataBuf.length
  }
  const centralBuf = Buffer.concat(centrals)
  const localBuf = Buffer.concat(locals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries && Object.keys(entries).length, 8)
  eocd.writeUInt16LE(Object.keys(entries).length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(localBuf.length, 16)
  return Buffer.concat([localBuf, centralBuf, eocd])
}

/** Build a minimal single-page PDF (with a Helvetica text layer) for extraction tests. */
function makePdf(text) {
  const escaped = String(text).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
  const stream = `BT /F1 18 Tf 20 120 Td (${escaped}) Tj ET`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (let i = 0; i < objects.length; i++) {
    offsets.push(pdf.length)
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`
  }
  const xrefPos = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objects.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

/** Render text onto a PNG for OCR tests. */
function makeOcrPng(text, font = '42px sans-serif') {
  const canvas = createCanvas(760, 180)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.fillStyle = '#111111'
  ctx.font = font
  ctx.fillText(text, 24, 110)
  return canvas.toBuffer('image/png')
}

/** Build a one-page image-only PDF (no text layer) so OCR fallback gets exercised. */
function makeScannedPdf(text) {
  const source = createCanvas(760, 180)
  const sourceCtx = source.getContext('2d')
  sourceCtx.fillStyle = '#ffffff'
  sourceCtx.fillRect(0, 0, source.width, source.height)
  sourceCtx.fillStyle = '#111111'
  sourceCtx.font = '42px sans-serif'
  sourceCtx.fillText(text, 24, 110)
  const pdf = new PDFDocument()
  const page = pdf.beginPage(source.width, source.height)
  page.drawImage(source, 0, 0)
  pdf.endPage()
  return pdf.close()
}

function mockUpstream() {
  const groupMode = { flakyFailuresRemaining: 0, healthFail: false }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const raw = await readBody(req)
    let body = {}
    try {
      body = raw ? JSON.parse(raw) : {}
    } catch {
      body = {}
    }
    const json = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(payload))
    }

    // ---- Per-model provider override mock endpoints ----
    if (url.pathname === '/override-root/custom/chat' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer override-key') return json(401, { error: { message: 'invalid override key' } })
      if (req.headers['x-override-test'] !== 'chat-ok') return json(400, { error: { message: 'missing override header' } })
      if (body.enable_thinking !== true || body.nested?.x !== 1 || body.nested?.y !== 'z') {
        return json(400, { error: { message: 'missing custom body parameters' } })
      }
      if (body.model !== 'override-chat') return json(400, { error: { message: `unexpected model ${body.model}` } })
      return json(200, {
        id: 'chatcmpl-override',
        object: 'chat.completion',
        created: 1700000000,
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'override chat ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
      })
    }
    if (url.pathname === '/override-root/embeddings' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer override-key') return json(401, { error: { message: 'invalid override key' } })
      if (req.headers['x-override-test'] !== 'embed-ok') return json(400, { error: { message: 'missing override header' } })
      if (body.custom_dim !== 256) return json(400, { error: { message: 'missing custom embedding body' } })
      const inputs = Array.isArray(body.input) ? body.input : [body.input]
      return json(200, {
        object: 'list',
        data: inputs.map((text, index) => ({ object: 'embedding', index, embedding: mockEmbedding(String(text || '')) })),
        model: body.model,
        usage: { prompt_tokens: 2, total_tokens: 2 }
      })
    }
    if (url.pathname === '/catalog-v2/models' && req.method === 'GET') {
      if (req.headers.authorization !== 'Bearer test-key') return json(401, { error: { message: 'invalid api key' } })
      return json(200, {
        object: 'list',
        data: [
          { id: 'BAAI/bge-m3' },
          { id: 'BAAI/bge-reranker-v2-m3' },
          { id: 'Kwai-Kolors/Kolors' },
          { id: 'FunAudioLLM/SenseVoiceSmall' },
          { id: 'gemini-3.5-flash-lite' },
          { id: 'plain-chat' }
        ]
      })
    }

    // ---- OpenAI-compatible ----
    if (url.pathname === '/v1/models' && req.method === 'GET') {
      if (req.headers['anthropic-version'] || req.headers['x-api-key']) {
        return json(200, { data: [{ id: 'claude-mock', display_name: 'Claude Mock', type: 'model' }], has_more: false })
      }
      if (req.headers.authorization !== 'Bearer test-key') return json(401, { error: { message: 'invalid api key' } })
      return json(200, {
        object: 'list',
        data: [
          { id: 'mock-chat' },
          {
            id: 'mock-chat-2',
            context_length: 64000,
            max_output_tokens: 4096,
            architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
            supported_parameters: ['tools', 'reasoning', 'structured_outputs', 'temperature']
          },
          { id: 'mock-reasoner' }
        ]
      })
    }

    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer test-key') return json(401, { error: { message: 'invalid api key' } })
      // Routing tests: record attempts and allow deterministic upstream 500 failures.
      const failProbe = [...(body.messages || [])].reverse().find((m) => m.role === 'user')
      const failText = failProbe && typeof failProbe.content === 'string' ? failProbe.content : ''
      mockUpstreamCalls.push({ path: '/v1/chat/completions', model: body.model, text: failText.slice(0, 40), maxTokens: body.max_tokens, maxCompletionTokens: body.max_completion_tokens })
      if (failText.includes('trigger-500')) return json(500, { error: { message: 'mock upstream 500' } })
      // Deterministic per-model behaviors used by the model-group failover tests.
      const groupModel = String(body.model || '')
      if (groupModel === 'grp-fail') return json(500, { error: { message: 'mock grp-fail 500' } })
      if (groupModel === 'grp-429') return json(429, { error: { message: 'mock grp-429 rate limited' } })
      if (groupModel === 'grp-auth') return json(401, { error: { message: 'mock grp-auth unauthorized' } })
      if (groupModel === 'grp-404') return json(404, { error: { message: 'mock grp-404 not found' } })
      if (groupModel === 'grp-400') return json(400, { error: { message: 'mock grp-400 invalid request' } })
      if (groupModel === 'grp-flaky' && groupMode.flakyFailuresRemaining > 0) {
        groupMode.flakyFailuresRemaining -= 1
        return json(500, { error: { message: 'mock grp-flaky temporary 500' } })
      }
      if (groupModel === 'grp-health' && groupMode.healthFail && body.max_tokens === 1 && failText === 'ping') {
        return json(503, { error: { message: 'mock grp-health probe failed' } })
      }
      if (groupModel === 'grp-slow') {
        await new Promise((resolveWait) => setTimeout(resolveWait, 1500))
        if (res.destroyed || res.writableEnded) return
      }
      // Deterministic tool-call reply used by the Anthropic Messages compatibility tests.
      const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === 'user')
      const lastUserText = lastUser && typeof lastUser.content === 'string' ? lastUser.content : ''
      const wantsTool = Array.isArray(body.tools) && body.tools.some((t) => t?.function?.name === 'get_weather') && lastUserText === 'use-tool'
      if (wantsTool) {
        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
          const chunk = (delta, finish) =>
            `data: ${JSON.stringify({ id: 'chatcmpl-mock-tool', object: 'chat.completion.chunk', created: 1700000000, model: body.model, choices: [{ index: 0, delta, finish_reason: finish ?? null }] })}\n\n`
          res.write(
            chunk({
              role: 'assistant',
              content: '',
              tool_calls: [{ index: 0, id: 'call_mock_1', type: 'function', function: { name: 'get_weather', arguments: '' } }]
            })
          )
          res.write(chunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }))
          res.write(chunk({ tool_calls: [{ index: 0, function: { arguments: '"上海"}' } }] }))
          res.write(chunk({}, 'tool_calls'))
          res.write(
            `data: ${JSON.stringify({ id: 'chatcmpl-mock-tool', object: 'chat.completion.chunk', created: 1700000000, model: body.model, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`
          )
          res.write('data: [DONE]\n\n')
          return res.end()
        }
        return json(200, {
          id: 'chatcmpl-mock-tool',
          object: 'chat.completion',
          created: 1700000000,
          model: body.model,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'call_mock_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"上海"}' } }]
              },
              finish_reason: 'tool_calls'
            }
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
        })
      }
      const reply = `Mock 回复：${(body.messages || []).map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join(' | ').slice(0, 80)}`
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        const chunk = (delta, finish, usage) =>
          `data: ${JSON.stringify({
            id: 'chatcmpl-mock',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: body.model,
            choices: finish === 'usage' ? [] : [{ index: 0, delta, finish_reason: finish ?? null }],
            ...(usage ? { usage } : {})
          })}\n\n`
        res.write(chunk({ role: 'assistant', content: '' }))
        res.write(chunk({ reasoning_content: '思考中' }))
        await new Promise((resolveWait) => setTimeout(resolveWait, 25))
        res.write(chunk({ content: 'Mock ' }))
        res.write(chunk({ content: '流式回复' }))
        await new Promise((resolveWait) => setTimeout(resolveWait, 55))
        res.write(chunk({}, 'stop'))
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-mock',
            object: 'chat.completion.chunk',
            choices: [],
            usage: { prompt_tokens: 6, completion_tokens: 3, total_tokens: 9, prompt_tokens_details: { cached_tokens: 3 }, completion_tokens_details: { reasoning_tokens: 1 } }
          })}\n\n`
        )
        res.write('data: [DONE]\n\n')
        return res.end()
      }
      return json(200, {
        id: 'chatcmpl-mock',
        object: 'chat.completion',
        created: 1700000000,
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12, prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 1 } }
      })
    }

    // ---- OpenAI-compatible embeddings ----
    if (url.pathname === '/v1/embeddings' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer test-key') return json(401, { error: { message: 'invalid api key' } })
      const inputs = typeof body.input === 'string' ? [body.input] : Array.isArray(body.input) ? body.input : []
      if (inputs.length === 0) return json(400, { error: { message: 'input is required' } })
      if (inputs.some((item) => String(item).includes('embed-fail'))) return json(500, { error: { message: 'mock embedding failure' } })
      const tokens = inputs.reduce((sum, item) => sum + Math.max(1, Math.ceil(String(item).length / 4)), 0)
      return json(200, {
        object: 'list',
        data: inputs.map((text, index) => ({ object: 'embedding', index, embedding: mockEmbedding(text) })),
        model: body.model,
        usage: { prompt_tokens: tokens, total_tokens: tokens }
      })
    }

    // ---- Scheduled task outbound webhook receiver ----
    if ((url.pathname === '/webhook/task' || url.pathname === '/webhook/task-fail' || url.pathname === '/webhook/im') && req.method === 'POST') {
      mockWebhookCalls.push({ path: url.pathname, body, headers: req.headers })
      if (url.pathname === '/webhook/task-fail') return json(500, { error: { message: 'mock webhook failure' } })
      return json(200, { ok: true })
    }

    // ---- OpenAI-compatible images / speech / transcription / rerank mocks ----
    if (url.pathname === '/v1/images/generations' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer test-key') return json(401, { error: { message: 'invalid api key' } })
      if (!body.prompt) return json(400, { error: { message: 'prompt required' } })
      if (String(body.prompt).includes('fail-image')) return json(400, { error: { message: 'mock image failure' } })
      return json(200, {
        created: 1700000000,
        data: Array.from({ length: Number(body.n) || 1 }, (_, index) => ({ url: `https://example.com/mock/image-${index + 1}.png` })),
        model: body.model
      })
    }
    if (url.pathname === '/v1/audio/speech' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer test-key') return json(401, { error: { message: 'invalid api key' } })
      if (!body.input || !body.voice) return json(400, { error: { message: 'input and voice required' } })
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' })
      return res.end(Buffer.from(`ID3-mock-audio:${String(body.input).slice(0, 30)}`))
    }
    if (url.pathname === '/v1/audio/transcriptions' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer test-key') return json(401, { error: { message: 'invalid api key' } })
      if (!raw.includes('name="file"') || !raw.includes('name="model"') || !(raw.includes('whisper-mock') || raw.includes('FunAudioLLM/SenseVoiceSmall'))) {
        return json(400, { error: { message: 'multipart fields missing' } })
      }
      return json(200, { text: 'Mock 转写结果' })
    }
    // ---- Telegram Bot API mock ----
    if (url.pathname.startsWith('/telegram/') && req.method === 'GET' && url.pathname.endsWith('/getUpdates')) {
      if (!url.pathname.includes('test-bot')) return json(401, { ok: false, description: 'Unauthorized' })
      const updates = mockTelegram.updates.splice(0, mockTelegram.updates.length)
      return json(200, { ok: true, result: updates })
    }
    if (url.pathname.startsWith('/telegram/') && req.method === 'POST' && url.pathname.endsWith('/sendMessage')) {
      if (!url.pathname.includes('test-bot')) return json(401, { ok: false, description: 'Unauthorized' })
      mockTelegram.sent.push(body)
      return json(200, { ok: true, result: { message_id: mockTelegram.sent.length, chat: { id: body.chat_id }, text: body.text } })
    }
    // ---- WebDAV mock ----
    if (url.pathname === '/webdav/cherry-studio-web-backup.json') {
      if (req.headers.authorization !== `Basic ${Buffer.from('dav-user:dav-pass').toString('base64')}`) return json(401, { error: 'unauthorized' })
      if (req.method === 'PUT') {
        mockWebdavFile = raw
        res.writeHead(201, { 'Content-Type': 'application/json' })
        return res.end('{"ok":true}')
      }
      if (req.method === 'GET') {
        res.writeHead(mockWebdavFile ? 200 : 404, { 'Content-Type': 'application/json' })
        return res.end(mockWebdavFile || '{}')
      }
    }
    if (url.pathname === '/v1/rerank' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer test-key') return json(401, { error: { message: 'invalid api key' } })
      const docs = Array.isArray(body.documents) ? body.documents : []
      const scores = docs.map((_, index) => ({ index, relevance_score: index === 1 ? 0.93 : 0.31 })).reverse()
      return json(200, { id: 'rerank-mock', results: scores, usage: { prompt_tokens: 12, total_tokens: 12 } })
    }

    // ---- Built-in web tools mock (Tavily-compatible search + fetch pages) ----
    if (url.pathname === '/mcp' || url.pathname === '/tavily-proxy/mcp') {
      if (req.headers.authorization !== 'Bearer proxy-key') return json(401, { error: { message: 'invalid proxy token' } })
      if (req.method === 'DELETE') {
        res.writeHead(204)
        return res.end()
      }
      if (req.method === 'POST') {
        if (body?.method === 'initialize') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'smoke-mcp-session' })
          res.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                protocolVersion: '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'mock-tavily-proxy-mcp', version: '0.1.0' }
              }
            })}\n\n`
          )
          return res.end()
        }
        if (body?.method === 'notifications/initialized') {
          res.writeHead(202)
          return res.end()
        }
        if (body?.method === 'tools/call') {
          if (req.headers['mcp-session-id'] !== 'smoke-mcp-session') return json(400, { error: { message: 'missing mcp session' } })
          if (body?.params?.name !== 'tavily-search') {
            return json(200, {
              jsonrpc: '2.0',
              id: body.id,
              result: { isError: true, content: [{ type: 'text', text: 'unexpected tool' }] }
            })
          }
          const q = String(body?.params?.arguments?.query || '')
          if (q === 'mcp-fail') {
            return json(200, {
              jsonrpc: '2.0',
              id: body.id,
              result: { isError: true, content: [{ type: 'text', text: 'mock proxy search failure' }] }
            })
          }
          const payload = {
            query: q,
            results: [
              { title: `Tavily Proxy 结果 1：${q}`, url: 'https://example.com/proxy-a', content: '代理摘要 A' },
              { title: 'Tavily Proxy 结果 2', url: 'https://example.com/proxy-b', content: '代理摘要 B' }
            ]
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload }
            })}\n\n`
          )
          return res.end()
        }
        return json(400, { error: { message: 'unknown mcp method' } })
      }
    }
    if (url.pathname === '/tavily/search' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer test-search-key') return json(401, { error: { message: 'invalid search api key' } })
      const q = String(body.query || '')
      if (q === 'empty-result') return json(200, { results: [] })
      if (q === 'boom') return json(500, { error: { message: 'mock search failure' } })
      return json(200, {
        results: [
          { title: `Tavily 结果 1：${q}`, url: 'https://example.com/a', content: '第一段摘要 snippet A' },
          { title: 'Tavily 结果 2', url: 'https://example.com/b', content: '第二段摘要 snippet B' }
        ]
      })
    }
    if (url.pathname === '/fetch/page' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      return res.end(
        '<!doctype html><html><head><title>抓取测试页</title><script>alert("ignore-script")</script><style>.a{color:red}</style></head>' +
          '<body><nav>导航栏内容</nav><article><h1>Hello Cherry</h1><p>这是第一段正文 &amp; 内容。</p><p>这是第二段正文，用来验证正文提取与实体解码是否正常工作。</p><p>第三段补充内容，让 article 的长度超过二百个字符，从而触发正文区域优先提取逻辑，而不再使用整页文本。</p></article><footer>页脚内容</footer></body></html>'
      )
    }
    if (url.pathname === '/fetch/redirect' && req.method === 'GET') {
      res.writeHead(302, { Location: '/fetch/page' })
      return res.end()
    }
    if (url.pathname === '/fetch/text' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      return res.end('纯文本内容第一行\n第二行')
    }
    if (url.pathname === '/fetch/json' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ hello: 'cherry', count: 2 }))
    }
    if (url.pathname === '/fetch/binary' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'image/png' })
      return res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    }
    if (url.pathname === '/fetch/notfound' && req.method === 'GET') {
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      return res.end('not found')
    }

    // ---- Anthropic ----
    if (url.pathname === '/v1/messages' && req.method === 'POST') {
      if (req.headers['x-api-key'] !== 'test-key') return json(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } })
      mockAnthropicCalls.push({
        path: '/v1/messages',
        model: body.model,
        maxTokens: body.max_tokens,
        overrideHeader: req.headers['x-override-test'],
        overrideMetadata: body.metadata
      })
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        send('message_start', { type: 'message_start', message: { id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, content: [], usage: { input_tokens: 7, cache_read_input_tokens: 3, cache_creation_input_tokens: 1, output_tokens: 0 } } })
        send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
        send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Claude ' } })
        send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '流式' } })
        send('content_block_stop', { type: 'content_block_stop', index: 0 })
        send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } })
        send('message_stop', { type: 'message_stop' })
        return res.end()
      }
      return json(200, {
        id: 'msg_mock',
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: [{ type: 'text', text: 'Claude 回复：' + (body.messages?.[0]?.content?.[0]?.text || '') }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 1, output_tokens: 6 }
      })
    }

    // ---- Gemini ----
    if (url.pathname === '/v1beta/models' && req.method === 'GET') {
      if (req.headers['x-goog-api-key'] !== 'test-key') return json(403, { error: { message: 'API key not valid' } })
      return json(200, {
        models: [
          { name: 'models/gemini-mock', displayName: 'Gemini Mock', supportedGenerationMethods: ['generateContent', 'streamGenerateContent'], inputTokenLimit: 1048576, outputTokenLimit: 8192, thinking: true },
          { name: 'models/embedding-mock', displayName: 'Embedding Mock', supportedGenerationMethods: ['embedContent'] }
        ]
      })
    }
    const geminiMatch = /^\/v1beta\/models\/([^:]+):(generateContent|streamGenerateContent)$/.exec(url.pathname)
    if (geminiMatch && req.method === 'POST') {
      if (req.headers['x-goog-api-key'] !== 'test-key') return json(403, { error: { message: 'API key not valid' } })
      mockGeminiCalls.push({ path: `/v1beta/models/${geminiMatch[1]}:${geminiMatch[2]}`, model: geminiMatch[1], maxOutputTokens: body?.generationConfig?.maxOutputTokens })
      if (geminiMatch[2] === 'streamGenerateContent') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Gemini ' }] } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: '流式' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6, cachedContentTokenCount: 2 } })}\n\n`)
        return res.end()
      }
      return json(200, {
        candidates: [{ content: { role: 'model', parts: [{ text: 'Gemini 回复' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2, thoughtsTokenCount: 1, totalTokenCount: 10, cachedContentTokenCount: 2 }
      })
    }

    return json(404, { error: { message: `mock upstream: unknown route ${req.method} ${url.pathname}` } })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}`, groupMode }))
  })
}

// ---------------------------------------------------------------------------
// SSE helpers
// ---------------------------------------------------------------------------

function parseSSE(text) {
  const events = []
  for (const block of text.split(/\n\n+/)) {
    const lines = block.split(/\r?\n/).filter((line) => line.startsWith('data:'))
    if (!lines.length) continue
    events.push(lines.map((line) => line.slice(5).trim()).join('\n'))
  }
  return events
}

function collectOpenAIStream(text) {
  let content = ''
  let reasoning = ''
  let finish = null
  let usage = null
  let sawDone = false
  for (const data of parseSSE(text)) {
    if (data === '[DONE]') {
      sawDone = true
      continue
    }
    let chunk
    try {
      chunk = JSON.parse(data)
    } catch {
      continue
    }
    if (chunk.usage) usage = chunk.usage
    const choice = chunk.choices?.[0]
    if (choice?.delta?.content) content += choice.delta.content
    if (choice?.delta?.reasoning_content) reasoning += choice.delta.reasoning_content
    if (choice?.finish_reason) finish = choice.finish_reason
  }
  return { content, reasoning, finish, usage, sawDone }
}

// ---------------------------------------------------------------------------
// Test suites
// ---------------------------------------------------------------------------

async function waitForServer() {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await api('GET', '/api/health')
      if (res.status === 200) return true
    } catch {
      // retry
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return false
}

function waitForClose(server) {
  return new Promise((resolve) => setTimeout(() => server.close(resolve), 50))
}

async function testAdminAuth() {
  section('管理 API 鉴权')
  if (!ADMIN_TOKEN) {
    console.log('  [SKIP] 未配置 SMOKE_ADMIN_TOKEN（针对已运行实例），跳过管理鉴权测试')
    return
  }

  const statusAnon = await api('GET', '/api/auth/status', undefined, {}, { noAdmin: true })
  check(
    'GET /api/auth/status 无需令牌，报告 required=true / authenticated=false',
    statusAnon.status === 200 && statusAnon.json?.required === true && statusAnon.json?.authenticated === false,
    JSON.stringify(statusAnon.json)
  )
  const statusAuthed = await api('GET', '/api/auth/status')
  check(
    '携带管理员令牌访问 /api/auth/status 返回 authenticated=true',
    statusAuthed.status === 200 && statusAuthed.json?.required === true && statusAuthed.json?.authenticated === true,
    JSON.stringify(statusAuthed.json)
  )
  const health = await api('GET', '/api/health', undefined, {}, { noAdmin: true })
  check('GET /api/health 保持公开可访问', health.status === 200 && health.json?.ok === true, JSON.stringify(health.json))

  const noToken = await api('GET', '/api/providers', undefined, {}, { noAdmin: true })
  check(
    '未带令牌访问管理 API 返回 401 admin_auth_required',
    noToken.status === 401 && noToken.json?.error === 'admin_auth_required' && typeof noToken.json?.message === 'string',
    JSON.stringify(noToken.json)
  )
  const badToken = await api('GET', '/api/providers', undefined, { Authorization: 'Bearer wrong-admin-token' }, { noAdmin: true })
  check(
    '错误管理员令牌访问管理 API 返回 401 admin_token_invalid',
    badToken.status === 401 && badToken.json?.error === 'admin_token_invalid',
    JSON.stringify(badToken.json)
  )
  const writeNoToken = await api('POST', '/api/gateway/keys', { name: 'should-not-exist' }, {}, { noAdmin: true })
  check('未带令牌的写操作同样被拒绝（401）', writeNoToken.status === 401 && writeNoToken.json?.error === 'admin_auth_required', JSON.stringify(writeNoToken.json))
  const xAdmin = await api('GET', '/api/providers', undefined, { 'x-admin-token': ADMIN_TOKEN }, { noAdmin: true })
  check('支持 x-admin-token 请求头访问管理 API', xAdmin.status === 200 && Array.isArray(xAdmin.json?.providers), JSON.stringify(xAdmin.json).slice(0, 120))
  const infoNoToken = await api('GET', '/api/info', undefined, {}, { noAdmin: true })
  check('其它 /api/* 路径（如 /api/info）默认受保护', infoNoToken.status === 401 && infoNoToken.json?.error === 'admin_auth_required', JSON.stringify(infoNoToken.json))

  const loginOk = await api('POST', '/api/auth/login', { token: ADMIN_TOKEN }, {}, { noAdmin: true })
  check('POST /api/auth/login 正确令牌返回 ok', loginOk.status === 200 && loginOk.json?.ok === true && loginOk.json?.required === true, JSON.stringify(loginOk.json))
  const loginBad = await api('POST', '/api/auth/login', { token: 'definitely-wrong' }, {}, { noAdmin: true })
  check(
    'POST /api/auth/login 错误令牌返回 401 admin_token_invalid',
    loginBad.status === 401 && loginBad.json?.error === 'admin_token_invalid' && typeof loginBad.json?.message === 'string',
    JSON.stringify(loginBad.json)
  )

  // Gateway endpoints must stay usable with gateway keys only (no admin token involved).
  const v1NoKey = await fetch(`${BASE}/v1/models`)
  check('管理鉴权启用时 /v1/models 仍按网关密钥鉴权（无密钥 401）', v1NoKey.status === 401)
  const mcpNoKey = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  })
  check('管理鉴权启用时 /mcp 仍按网关密钥鉴权（无密钥 401）', mcpNoKey.status === 401)
}

async function testCatalog() {
  section('目录与基础接口')
  const health = await api('GET', '/api/health')
  check('GET /api/health 返回 ok', health.status === 200 && health.json?.ok === true)

  const catalog = await api('GET', '/api/catalog')
  const presets = catalog.json?.presets || []
  check('GET /api/catalog 返回内置供应商预设', catalog.status === 200 && presets.length >= 20, `got ${presets.length}`)
  const openai = presets.find((p) => p.id === 'openai')
  check('OpenAI 预设模型 ID 使用真实 API 形式（带点号）', openai?.suggestedModels?.some((m) => /^gpt-6\.\d/.test(m.id)), JSON.stringify(openai?.suggestedModels?.map((m) => m.id)))
  const gemini = presets.find((p) => p.id === 'gemini')
  check('Gemini 预设以 Gemini 模型为主并带点号版本', gemini?.suggestedModels?.[0]?.id?.startsWith('gemini-') && gemini.suggestedModels.some((m) => /gemini-\d+\.\d+/.test(m.id)), JSON.stringify(gemini?.suggestedModels?.map((m) => m.id)))
  const deepseek = presets.find((p) => p.id === 'deepseek')
  check('DeepSeek 预设模型非空', (deepseek?.suggestedModels?.length || 0) > 0)
  const anthropic = presets.find((p) => p.id === 'anthropic')
  check('Anthropic 预设使用 anthropic 协议', anthropic?.protocol === 'anthropic' && anthropic.baseUrl === 'https://api.anthropic.com')
}

async function testProviders(mockUrl) {
  section('模型服务管理')
  const modelsRes = await api('GET', '/api/providers')
  check('GET /api/providers 返回列表', modelsRes.status === 200 && Array.isArray(modelsRes.json?.providers))

  const catalogRes = await api('GET', '/api/catalog')
  const anthropicPreset = (catalogRes.json?.presets || []).find((p) => p.id === 'anthropic')
  const deepseekPreset = (catalogRes.json?.presets || []).find((p) => p.id === 'deepseek')
  const presetModel = (deepseekPreset?.suggestedModels || []).find((m) => m.id === 'deepseek-v4-pro') || deepseekPreset?.suggestedModels?.[0]
  check(
    '预置模型目录携带最大输出 / 思考档位 / 输入输出能力 / 功能标签',
    catalogRes.status === 200 &&
      Boolean(presetModel?.maxOutputTokens) &&
      presetModel?.inputModalities?.includes('text') &&
      presetModel?.outputModalities?.includes('text') &&
      Boolean(presetModel?.reasoning?.supportedEfforts?.length) &&
      (presetModel?.capabilities || []).length > 0 &&
      Boolean(anthropicPreset?.suggestedModels?.some((m) => m.maxOutputTokens > 0 && m.reasoning?.supportedEfforts?.length)),
    JSON.stringify({ preset: presetModel && { id: presetModel.id, max: presetModel.maxOutputTokens, input: presetModel.inputModalities, efforts: presetModel.reasoning?.supportedEfforts } }).slice(0, 300)
  )

  // --- OpenAI-compatible custom provider ---
  const openaiRes = await api('POST', '/api/providers', {
    name: `Smoke OpenAI ${SUFFIX}`,
    protocol: 'openai',
    baseUrl: `${mockUrl}/v1`,
    apiKey: 'test-key',
    models: [{ id: 'mock-chat', name: 'Mock Chat' }]
  })
  check('POST /api/providers 创建 OpenAI 兼容提供商', openaiRes.status === 201 && openaiRes.json?.provider?.id, openaiRes.text.slice(0, 200))
  const openaiProvider = openaiRes.json?.provider
  if (openaiProvider) created.providers.push(openaiProvider.id)

  const testRes = await api('POST', `/api/providers/${openaiProvider.id}/test`, {})
  check('POST /providers/:id/test 连接测试成功', testRes.status === 200 && testRes.json?.ok === true && testRes.json?.modelCount === 3, JSON.stringify(testRes.json))

  const fetchRes = await api('POST', `/api/providers/${openaiProvider.id}/fetch-models`, {})
  check('POST /providers/:id/fetch-models 拉取上游模型列表', fetchRes.status === 200 && fetchRes.json?.models?.some((m) => m.id === 'mock-reasoner'), JSON.stringify(fetchRes.json).slice(0, 200))
  const fetchedMeta = (fetchRes.json?.models || []).find((m) => m.id === 'mock-chat-2')
  check(
    '从上游 /models 解析模型元数据（上下文 / 最大输出 / 输入输出能力 / 功能标签）',
    fetchedMeta?.contextWindow === 64000 &&
      fetchedMeta?.maxOutputTokens === 4096 &&
      fetchedMeta?.inputModalities?.join(',') === 'text,image' &&
      fetchedMeta?.outputModalities?.join(',') === 'text' &&
      ['function-call', 'reasoning', 'structured-output'].every((cap) => fetchedMeta?.capabilities?.includes(cap)),
    JSON.stringify(fetchedMeta).slice(0, 320)
  )

  const addModels = await api('POST', `/api/providers/${openaiProvider.id}/models`, {
    models: [
      { id: 'mock-reasoner', name: 'Mock Reasoner' },
      { id: 'extra-model', name: 'Extra Model' }
    ]
  })
  const p1 = addModels.json?.provider
  check('POST /providers/:id/models 批量添加模型并去重', addModels.status === 200 && addModels.json?.added === 2 && p1?.models?.some((m) => m.id === 'mock-reasoner'), JSON.stringify(addModels.json).slice(0, 200))

  const addSingle = await api('POST', `/api/providers/${openaiProvider.id}/models`, { id: 'single-model', source: 'manual' })
  check('POST /providers/:id/models 支持单个模型添加', addSingle.status === 200 && addSingle.json?.provider?.models?.some((m) => m.id === 'single-model'))

  const addMeta = await api('POST', `/api/providers/${openaiProvider.id}/models`, {
    id: 'meta-model',
    name: 'Meta Model',
    source: 'manual',
    maxOutputTokens: 8192,
    inputModalities: ['text'],
    outputModalities: ['text'],
    capabilities: ['reasoning'],
    reasoning: { supportedEfforts: ['low', 'high'], defaultEffort: 'low' }
  })
  const addMetaModel = addMeta.json?.provider?.models?.find((m) => m.id === 'meta-model')
  check(
    'POST /providers/:id/models 保留手动添加的模型元数据',
    addMeta.status === 200 &&
      addMetaModel?.maxOutputTokens === 8192 &&
      addMetaModel?.inputModalities?.join(',') === 'text' &&
      addMetaModel?.outputModalities?.join(',') === 'text' &&
      addMetaModel?.capabilities?.join(',') === 'reasoning' &&
      addMetaModel?.reasoning?.defaultEffort === 'low',
    JSON.stringify(addMetaModel).slice(0, 300)
  )
  await api('DELETE', `/api/providers/${openaiProvider.id}/models?modelId=meta-model`)

  const disableModel = await api('PATCH', `/api/providers/${openaiProvider.id}/models`, { modelId: 'extra-model', enabled: false })
  check('PATCH /providers/:id/models 停用模型', disableModel.status === 200 && disableModel.json?.provider?.models?.find((m) => m.id === 'extra-model')?.enabled === false)

  const metaPatch = await api('PATCH', `/api/providers/${openaiProvider.id}/models`, {
    modelId: 'single-model',
    name: '单模型 显示名',
    contextWindow: 128000,
    maxOutputTokens: 32000,
    capabilities: ['function-call', 'reasoning'],
    inputModalities: ['text', 'image'],
    outputModalities: ['text'],
    reasoning: { supportedEfforts: ['low', 'high'], defaultEffort: 'high', thinkingTokenLimits: { min: 1024, max: 32000 } }
  })
  const metaModel = metaPatch.json?.provider?.models?.find((m) => m.id === 'single-model')
  check(
    'PATCH /providers/:id/models 编辑模型元数据（最大输出 / 思考档位 / 输入输出能力 / 功能标签）并标记手动字段',
    metaPatch.status === 200 &&
      metaModel?.name === '单模型 显示名' &&
      metaModel?.contextWindow === 128000 &&
      metaModel?.maxOutputTokens === 32000 &&
      metaModel?.inputModalities?.join(',') === 'text,image' &&
      metaModel?.outputModalities?.join(',') === 'text' &&
      metaModel?.capabilities?.join(',') === 'function-call,reasoning' &&
      metaModel?.reasoning?.supportedEfforts?.join(',') === 'low,high' &&
      metaModel?.reasoning?.defaultEffort === 'high' &&
      metaModel?.reasoning?.thinkingTokenLimits?.min === 1024 &&
      metaModel?.reasoning?.thinkingTokenLimits?.max === 32000 &&
      ['name', 'contextWindow', 'maxOutputTokens', 'capabilities', 'inputModalities', 'outputModalities', 'reasoning'].every((field) => metaModel?.manualFields?.includes(field)),
    JSON.stringify(metaModel).slice(0, 420)
  )
  const metaInvalid = await api('PATCH', `/api/providers/${openaiProvider.id}/models`, { modelId: 'single-model', maxOutputTokens: -5 })
  const metaInvalidModality = await api('PATCH', `/api/providers/${openaiProvider.id}/models`, { modelId: 'single-model', inputModalities: ['hologram'] })
  const metaInvalidEffort = await api('PATCH', `/api/providers/${openaiProvider.id}/models`, {
    modelId: 'single-model',
    reasoning: { supportedEfforts: ['low'], defaultEffort: 'high' }
  })
  check(
    'PATCH /providers/:id/models 拒绝非法元数据（负最大输出 / 未知模态 / 默认档位不在可选档位）',
    metaInvalid.status === 400 &&
      metaInvalid.json?.error === 'invalid_input' &&
      metaInvalidModality.status === 400 &&
      metaInvalidModality.json?.error === 'invalid_input' &&
      metaInvalidEffort.status === 400 &&
      metaInvalidEffort.json?.error === 'invalid_input',
    JSON.stringify({ maxOutput: metaInvalid.status, modality: metaInvalidModality.status, effort: metaInvalidEffort.status }).slice(0, 180)
  )
  const metaRestore = await api('PATCH', `/api/providers/${openaiProvider.id}/models`, { modelId: 'single-model', restoreAuto: true })
  const restoredModel = metaRestore.json?.provider?.models?.find((m) => m.id === 'single-model')
  check(
    '恢复自动值清空手动元数据并还原显示名称',
    metaRestore.status === 200 &&
      restoredModel?.name === 'single-model' &&
      restoredModel?.maxOutputTokens === undefined &&
      restoredModel?.contextWindow === undefined &&
      restoredModel?.reasoning === undefined &&
      restoredModel?.inputModalities === undefined &&
      restoredModel?.outputModalities === undefined &&
      restoredModel?.capabilities === undefined &&
      restoredModel?.manualFields === undefined,
    JSON.stringify(restoredModel).slice(0, 280)
  )

  const syncProviderRes = await api('POST', '/api/providers', {
    name: `Sync Auto ${SUFFIX}`,
    protocol: 'openai',
    baseUrl: 'https://example.com/v1',
    apiKey: 'test-key',
    models: [
      {
        id: 'deepseek-v4-pro',
        name: '手动名称',
        contextWindow: 1000,
        maxOutputTokens: 111,
        capabilities: ['manual-cap'],
        inputModalities: ['audio'],
        outputModalities: ['vector'],
        reasoning: { supportedEfforts: ['low'], defaultEffort: 'low' }
      },
      { id: 'custom-no-catalog-model', name: '自定义模型', contextWindow: 2000, maxOutputTokens: 222, capabilities: ['reasoning'], enabled: false }
    ]
  })
  const syncProviderId = syncProviderRes.json?.provider?.id
  if (syncProviderId) created.providers.push(syncProviderId)
  const syncAutoRes = syncProviderId ? await api('POST', `/api/providers/${syncProviderId}/models/sync-auto`, {}) : { status: 0, json: null }
  const syncedAutoModels = syncAutoRes.json?.provider?.models || []
  const syncedKnown = syncedAutoModels.find((m) => m.id === 'deepseek-v4-pro')
  const syncedUnknown = syncedAutoModels.find((m) => m.id === 'custom-no-catalog-model')
  check(
    'POST /providers/:id/models/sync-auto 一键把全部模型恢复为自动值（目录值 / 未知模型清空元数据并还原名称，启停状态不变）',
    syncAutoRes.status === 200 &&
      syncAutoRes.json?.updated === 2 &&
      syncedKnown?.name === 'DeepSeek V4 Pro' &&
      syncedKnown?.contextWindow === 1048576 &&
      syncedKnown?.maxOutputTokens === 393216 &&
      syncedKnown?.inputModalities?.join(',') === 'text' &&
      syncedKnown?.outputModalities?.join(',') === 'text' &&
      syncedKnown?.capabilities?.join(',') === 'function-call,reasoning,structured-output' &&
      syncedKnown?.reasoning?.supportedEfforts?.join(',') === 'none,low,high,max' &&
      syncedKnown?.manualFields === undefined &&
      syncedKnown?.enabled === true &&
      syncedUnknown?.name === 'custom-no-catalog-model' &&
      syncedUnknown?.contextWindow === undefined &&
      syncedUnknown?.maxOutputTokens === undefined &&
      syncedUnknown?.capabilities === undefined &&
      syncedUnknown?.inputModalities === undefined &&
      syncedUnknown?.outputModalities === undefined &&
      syncedUnknown?.reasoning === undefined &&
      syncedUnknown?.manualFields === undefined &&
      syncedUnknown?.enabled === false,
    JSON.stringify({ status: syncAutoRes.status, updated: syncAutoRes.json?.updated, known: syncedKnown, unknown: syncedUnknown }).slice(0, 460)
  )
  if (syncProviderId) {
    await api('DELETE', `/api/providers/${syncProviderId}`)
    created.providers = created.providers.filter((id) => id !== syncProviderId)
  }

  const removeModel = await api('DELETE', `/api/providers/${openaiProvider.id}/models?modelId=single-model`)
  check('DELETE /providers/:id/models 删除模型', removeModel.status === 200 && !removeModel.json?.provider?.models?.some((m) => m.id === 'single-model'))

  const patchProvider = await api('PATCH', `/api/providers/${openaiProvider.id}`, { name: `Smoke OpenAI ${SUFFIX}（改名）`, apiKey: 'test-key' })
  check('PATCH /providers/:id 更新名称与密钥', patchProvider.status === 200 && patchProvider.json?.provider?.name?.includes('改名'))

  // --- Anthropic custom provider ---
  const anthropicRes = await api('POST', '/api/providers', {
    name: `Smoke Anthropic ${SUFFIX}`,
    protocol: 'anthropic',
    baseUrl: mockUrl,
    apiKey: 'test-key',
    models: [{ id: 'claude-mock' }]
  })
  const anthropicProvider = anthropicRes.json?.provider
  if (anthropicProvider) created.providers.push(anthropicProvider.id)
  check('创建 Anthropic 协议提供商', anthropicRes.status === 201 && anthropicProvider?.protocol === 'anthropic')
  const anthropicFetch = await api('POST', `/api/providers/${anthropicProvider.id}/fetch-models`, {})
  check('Anthropic fetch-models 适配 /v1/models', anthropicFetch.status === 200 && anthropicFetch.json?.models?.[0]?.id === 'claude-mock', JSON.stringify(anthropicFetch.json).slice(0, 200))

  // --- Gemini custom provider ---
  const geminiRes = await api('POST', '/api/providers', {
    name: `Smoke Gemini ${SUFFIX}`,
    protocol: 'gemini',
    baseUrl: mockUrl,
    apiKey: 'test-key',
    models: [{ id: 'gemini-mock' }]
  })
  const geminiProvider = geminiRes.json?.provider
  if (geminiProvider) created.providers.push(geminiProvider.id)
  check('创建 Gemini 协议提供商', geminiRes.status === 201 && geminiProvider?.protocol === 'gemini')
  const geminiFetch = await api('POST', `/api/providers/${geminiProvider.id}/fetch-models`, {})
  check('Gemini fetch-models 适配 /v1beta/models 并过滤非对话模型', geminiFetch.status === 200 && geminiFetch.json?.models?.length === 1 && geminiFetch.json?.models?.[0]?.id === 'gemini-mock', JSON.stringify(geminiFetch.json).slice(0, 200))
  const geminiFetched = geminiFetch.json?.models?.[0]
  check(
    'Gemini fetch-models 解析上下文 / 最大输出与思考标记',
    geminiFetched?.contextWindow === 1048576 &&
      geminiFetched?.maxOutputTokens === 8192 &&
      geminiFetched?.reasoning !== undefined &&
      geminiFetched?.capabilities?.includes('reasoning'),
    JSON.stringify(geminiFetched).slice(0, 240)
  )

  // --- Failure cases ---
  const badKeyRes = await api('POST', '/api/providers', { name: 'Bad', protocol: 'openai', baseUrl: `${mockUrl}/v1`, apiKey: 'wrong-key', models: [{ id: 'mock-chat' }] })
  const badProvider = badKeyRes.json?.provider
  if (badProvider) {
    created.providers.push(badProvider.id)
    const badTest = await api('POST', `/api/providers/${badProvider.id}/test`, {})
    check('错误密钥时连接测试返回可读错误', badTest.status === 200 && badTest.json?.ok === false && /鉴权失败|401|invalid/i.test(badTest.json?.message || ''), JSON.stringify(badTest.json))
    await api('DELETE', `/api/providers/${badProvider.id}`)
    created.providers = created.providers.filter((id) => id !== badProvider.id)
  }
  const badUrl = await api('POST', '/api/providers', { name: 'Bad URL', protocol: 'openai', baseUrl: 'ftp://example.com', apiKey: 'x' })
  check('非法 Base URL 被拒绝（400）', badUrl.status === 400 && typeof badUrl.json?.message === 'string', JSON.stringify(badUrl.json))
  const noName = await api('POST', '/api/providers', { protocol: 'openai', baseUrl: 'https://example.com/v1' })
  check('缺少名称被拒绝（400）', noName.status === 400)

  return { openaiProvider, anthropicProvider, geminiProvider }
}

async function testModelDisplayAndTest(providers) {
  section('模型对外显示开关与单模型连接测速')
  const { openaiProvider, anthropicProvider, geminiProvider } = providers
  const targetOf = (provider, id) => `${provider.id}:${id}`

  // Add a model with enabled=false ("不对外显示"): hidden from standalone /v1, still usable in model groups & tests.
  const addHidden = await api('POST', `/api/providers/${openaiProvider.id}/models`, {
    models: [{ id: 'mock-unexposed', name: 'Mock Unexposed', enabled: false }],
    source: 'manual'
  })
  const hiddenModel = addHidden.json?.provider?.models?.find((m) => m.id === 'mock-unexposed')
  check(
    '添加不对外显示的模型（enabled=false）',
    addHidden.status === 200 && hiddenModel?.enabled === false,
    JSON.stringify(hiddenModel).slice(0, 200)
  )

  // Verify GET /api/model-groups returns realModels including BOTH public and hidden models.
  const mgInit = await api('GET', '/api/model-groups')
  const realModels = mgInit.json?.realModels || []
  check(
    'GET /api/model-groups 返回 realModels（包含对外显示与不对外显示的全部已启用供应商模型）',
    mgInit.status === 200 &&
      realModels.some((m) => m.target === targetOf(openaiProvider, 'mock-chat') && m.publicDisplay === true) &&
      realModels.some((m) => m.target === targetOf(openaiProvider, 'mock-unexposed') && m.publicDisplay === false) &&
      realModels.some((m) => m.target === targetOf(openaiProvider, 'extra-model') && m.publicDisplay === false) &&
      realModels.some((m) => m.target === targetOf(anthropicProvider, 'claude-mock') && m.publicDisplay === true) &&
      realModels.some((m) => m.target === targetOf(geminiProvider, 'gemini-mock') && m.publicDisplay === true),
    JSON.stringify(realModels.map((m) => [m.target, m.publicDisplay])).slice(0, 360)
  )

  // Per-model connectivity test endpoint: POST /api/providers/:id/models/test
  const testMissingId = await api('POST', `/api/providers/${openaiProvider.id}/models/test`, {})
  check('单模型测速缺少 modelId 返回 400 invalid_input', testMissingId.status === 400 && testMissingId.json?.error === 'invalid_input', JSON.stringify(testMissingId.json).slice(0, 160))

  const testPublic = await api('POST', `/api/providers/${openaiProvider.id}/models/test`, { modelId: 'mock-chat' })
  check(
    'POST /api/providers/:id/models/test 测试 OpenAI 对外显示模型并返回耗时',
    testPublic.status === 200 && testPublic.json?.ok === true && testPublic.json?.modelId === 'mock-chat' && typeof testPublic.json?.latencyMs === 'number' && testPublic.json.latencyMs > 0,
    JSON.stringify(testPublic.json).slice(0, 220)
  )

  const testHidden = await api('POST', `/api/providers/${openaiProvider.id}/models/test`, { modelId: 'mock-unexposed' })
  check(
    '关闭对外显示的模型仍可直接测试连接（关闭不是停用）',
    testHidden.status === 200 && testHidden.json?.ok === true && testHidden.json?.modelId === 'mock-unexposed' && testHidden.json?.latencyMs > 0,
    JSON.stringify(testHidden.json).slice(0, 220)
  )

  const testAnthropic = await api('POST', `/api/providers/${anthropicProvider.id}/models/test`, { modelId: 'claude-mock' })
  const testGemini = await api('POST', `/api/providers/${geminiProvider.id}/models/test`, { modelId: 'gemini-mock' })
  check(
    '单模型连接测试兼容 Anthropic 与 Gemini 协议',
    testAnthropic.status === 200 && testAnthropic.json?.ok === true && testGemini.status === 200 && testGemini.json?.ok === true,
    JSON.stringify({ anthropic: testAnthropic.json, gemini: testGemini.json }).slice(0, 300)
  )

  const testDraftBad = await api('POST', `/api/providers/${openaiProvider.id}/models/test`, { modelId: 'mock-chat', apiKey: 'wrong-key' })
  check(
    '单模型测试支持未保存草稿凭据：错误密钥返回 ok=false 与可读错误',
    testDraftBad.status === 200 && testDraftBad.json?.ok === false && /401|鉴权失败|invalid/i.test(testDraftBad.json?.message || ''),
    JSON.stringify(testDraftBad.json).slice(0, 240)
  )

  // Toggling enabled on/off immediately updates /api/gateway models list.
  const showHidden = await api('PATCH', `/api/providers/${openaiProvider.id}/models`, { modelId: 'mock-unexposed', enabled: true })
  const gwShown = (await api('GET', '/api/gateway')).json?.models || []
  const hideAgain = await api('PATCH', `/api/providers/${openaiProvider.id}/models`, { modelId: 'mock-unexposed', enabled: false })
  const gwHidden = (await api('GET', '/api/gateway')).json?.models || []
  check(
    'PATCH /api/providers/:id/models 切换对外显示实时控制网关模型列表',
    showHidden.status === 200 &&
      gwShown.some((m) => m.id === 'mock-unexposed') &&
      hideAgain.status === 200 &&
      !gwHidden.some((m) => m.id === 'mock-unexposed'),
    JSON.stringify({ shown: gwShown.some((m) => m.id === 'mock-unexposed'), hidden: gwHidden.some((m) => m.id === 'mock-unexposed') })
  )

  // Namespace rules: model groups may share their name with a publicly displayed single model;
  // an enabled group wins and shadows the single model under the plain name (no `group:` entries).
  const groupClash = await api('POST', '/api/model-groups', { name: 'mock-chat', strategy: 'priority', members: [{ model: targetOf(openaiProvider, 'mock-chat') }] })
  const clashGroupId = groupClash.json?.groups?.find((g) => g.name === 'mock-chat')?.id
  const gwClash = await api('GET', '/api/gateway')
  const clashModels = gwClash.json?.models || []
  check(
    '模型路由组可以与对外显示单模型同名：启用组优先并覆盖单模型，只列 plain 名称',
    groupClash.status === 201 &&
      Boolean(clashGroupId) &&
      clashModels.filter((m) => m.id === 'mock-chat').length === 1 &&
      clashModels.some((m) => m.qualified === 'mock-chat' && m.kind === 'group' && m.providerId === 'model-group') &&
      !clashModels.some((m) => m.qualified.startsWith('group:')) &&
      !clashModels.some((m) => m.id === 'mock-chat' && m.kind === 'model'),
    JSON.stringify(clashModels.filter((m) => m.id === 'mock-chat')).slice(0, 360)
  )
  if (clashGroupId) {
    const delClash = await api('DELETE', `/api/model-groups/${clashGroupId}`)
    const gwRestored = await api('GET', '/api/gateway')
    check(
      '删除同名模型路由组后同名单模型恢复并重新出现在网关列表',
      delClash.status === 200 &&
        !(delClash.json?.groups || []).some((g) => g.id === clashGroupId) &&
        (gwRestored.json?.models || []).some((m) => m.id === 'mock-chat' && m.qualified === targetOf(openaiProvider, 'mock-chat') && m.kind === 'model' && m.providerId === openaiProvider.id),
      JSON.stringify((gwRestored.json?.models || []).filter((m) => m.id === 'mock-chat')).slice(0, 260)
    )
  }

  // Hidden model can still be used as a model group member AND its plain ID can be used as a group name.
  const groupHiddenMember = await api('POST', '/api/model-groups', {
    name: 'mock-unexposed',
    strategy: 'priority',
    members: [{ model: targetOf(openaiProvider, 'mock-unexposed') }]
  })
  const hiddenGroupId = groupHiddenMember.json?.groups?.find((g) => g.name === 'mock-unexposed')?.id
  const hiddenGroupPlay = hiddenGroupId
    ? await api('POST', '/api/gateway/chat', { model: 'mock-unexposed', messages: [{ role: 'user', content: 'hidden member via group' }] })
    : { status: 0, json: null }
  if (hiddenGroupId) {
    created.modelGroups.push(hiddenGroupId)
    await api('DELETE', `/api/model-groups/${hiddenGroupId}`)
    created.modelGroups = created.modelGroups.filter((id) => id !== hiddenGroupId)
  }
  check(
    '不对外显示的模型仍可作为模型路由组成员并正常通过模型路由组调用（且模型路由组可使用其同名）',
    groupHiddenMember.status === 201 &&
      Boolean(hiddenGroupId) &&
      hiddenGroupPlay.status === 200 &&
      hiddenGroupPlay.json?.choices?.[0]?.message?.content?.includes('Mock 回复'),
    JSON.stringify({ create: groupHiddenMember.status, play: hiddenGroupPlay.status, body: hiddenGroupPlay.json }).slice(0, 320)
  )

  return { targetOf }
}

async function testGateway(mockUrl, providers) {
  section('API 网关 · 密钥与模型')
  const { openaiProvider, anthropicProvider, geminiProvider } = providers

  const unauthorized = await api('GET', '/v1/models')
  check('未带密钥访问 /v1/models 返回 401 OpenAI 风格错误', unauthorized.status === 401 && unauthorized.json?.error?.type === 'authentication_error' && unauthorized.json?.error?.message)

  const keyRes = await api('POST', '/api/gateway/keys', { name: `smoke-key-${SUFFIX}` })
  check('POST /api/gateway/keys 创建密钥并一次性返回明文', keyRes.status === 201 && /^csw-/.test(keyRes.json?.key || '') && keyRes.json?.keyInfo?.prefix?.startsWith('csw-'))
  const key = keyRes.json?.key
  const keyInfo = keyRes.json?.keyInfo
  if (keyInfo) created.keys.push(keyInfo.id)
  const auth = { Authorization: `Bearer ${key}` }

  const badKey = await api('GET', '/v1/models', undefined, { Authorization: 'Bearer csw-not-a-real-key' })
  check('无效密钥返回 401', badKey.status === 401 && badKey.json?.error?.code === 'invalid_api_key')

  const list = await api('GET', '/v1/models', undefined, auth)
  const ids = (list.json?.data || []).map((m) => m.id)
  check(
    'GET /v1/models 只列出开启「对外显示」的模型',
    list.status === 200 &&
      ['mock-chat', 'mock-reasoner', 'claude-mock', 'gemini-mock'].every((id) => ids.includes(id)) &&
      ids.length === 4 &&
      !ids.some((id) => id.includes(':')),
    ids.join(',')
  )
  check('关闭「对外显示」的模型不出现在 /v1/models', !ids.includes('mock-unexposed') && !ids.includes('extra-model'))

  const xApiKey = await api('GET', '/v1/models', undefined, { 'x-api-key': key })
  check('支持 x-api-key 方式鉴权', xApiKey.status === 200)

  const disableKey = await api('PATCH', `/api/gateway/keys/${keyInfo.id}`, { enabled: false, name: 'smoke-renamed' })
  check('PATCH /api/gateway/keys/:id 更新名称与启停', disableKey.status === 200 && disableKey.json?.keyInfo?.enabled === false && disableKey.json?.keyInfo?.name === 'smoke-renamed')
  const disabledKeyReq = await api('GET', '/v1/models', undefined, auth)
  check('停用的密钥返回 403', disabledKeyReq.status === 403 && disabledKeyReq.json?.error?.code === 'key_disabled')
  await api('PATCH', `/api/gateway/keys/${keyInfo.id}`, { enabled: true })

  const off = await api('PATCH', '/api/gateway', { enabled: false })
  const offReq = await api('GET', '/v1/models', undefined, auth)
  check('关闭网关后 /v1 返回 503', off.status === 200 && off.json?.enabled === false && offReq.status === 503 && offReq.json?.error?.code === 'gateway_disabled')
  await api('PATCH', '/api/gateway', { enabled: true })

  // CORS preflight
  const preflight = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'OPTIONS',
    headers: { Origin: 'http://example.com', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' }
  })
  check('OPTIONS /v1/* 返回 CORS 预检头', preflight.status < 300 && Boolean(preflight.headers.get('access-control-allow-origin')), `${preflight.status}`)

  // Compact gateway state: logs are opt-in and available via /api/gateway/logs; JSON is compressed.
  const compactGw = await api('GET', '/api/gateway?includeLogs=0')
  const gwLogsOnly = await api('GET', '/api/gateway/logs')
  check(
    'GET /api/gateway 默认不返回网关日志，日志通过 /api/gateway/logs 单独获取',
    compactGw.status === 200 &&
      Array.isArray(compactGw.json?.logs) &&
      compactGw.json.logs.length === 0 &&
      Array.isArray(gwLogsOnly.json?.logs) &&
      gwLogsOnly.json.logs.length > 0 &&
      typeof compactGw.json?.stats?.totalPromptTokens === 'number',
    JSON.stringify({ compactLogs: compactGw.json?.logs?.length, separateLogs: gwLogsOnly.json?.logs?.length, stats: compactGw.json?.stats }).slice(0, 300)
  )
  const compressed = await fetch(`${BASE}/api/gateway?includeLogs=1`, {
    headers: { ...(ADMIN_TOKEN ? { Authorization: `Bearer ${ADMIN_TOKEN}` } : {}), 'Accept-Encoding': 'gzip' }
  })
  const encoded = compressed.headers.get('content-encoding') || ''
  await compressed.arrayBuffer().catch(() => undefined)
  check(
    '网关 JSON 响应支持 gzip 压缩并带 Vary: Accept-Encoding',
    compressed.status === 200 && encoded.includes('gzip') && /accept-encoding/i.test(compressed.headers.get('vary') || ''),
    JSON.stringify({ encoding: encoded, vary: compressed.headers.get('vary') })
  )
  const indexRes = await fetch(`${BASE}/`)
  const indexHtml = await indexRes.text()
  const assetMatch = /src="(\/assets\/[^"]+\.js)"/.exec(indexHtml)
  const assetRes = assetMatch ? await fetch(`${BASE}${assetMatch[1]}`) : null
  check(
    '静态资源缓存：index.html no-cache，带 hash 的 /assets 长期不可变缓存',
    indexRes.headers.get('cache-control') === 'no-cache' &&
      Boolean(assetRes) &&
      /immutable/.test(assetRes.headers.get('cache-control') || '') &&
      assetRes.status === 200,
    JSON.stringify({ index: indexRes.headers.get('cache-control'), asset: assetRes?.headers.get('cache-control') })
  )
  const miniGwCompact = await api('GET', '/api/mcp/gateway?includeLogs=0')
  check(
    'GET /api/mcp/gateway 默认不返回 MCP 网关日志',
    miniGwCompact.status === 200 && Array.isArray(miniGwCompact.json?.logs) && miniGwCompact.json.logs.length === 0,
    JSON.stringify({ logs: miniGwCompact.json?.logs?.length })
  )

  section('API 网关 · 对话（OpenAI / Anthropic / Gemini 协议）')

  const cn = await api('POST', '/v1/chat/completions', { model: 'mock-chat', messages: [{ role: 'user', content: '你好' }] }, auth)
  check('OpenAI 协议 · 非流式', cn.status === 200 && cn.json?.choices?.[0]?.message?.content?.includes('Mock 回复') && cn.json?.usage?.total_tokens === 12, JSON.stringify(cn.json).slice(0, 240))

  const cs = await api('POST', '/v1/chat/completions', { model: 'mock-reasoner', messages: [{ role: 'user', content: '流式' }], stream: true }, auth)
  const csParsed = collectOpenAIStream(cs.text)
  check('OpenAI 协议 · 流式（SSE + [DONE] + usage）', cs.status === 200 && /text\/event-stream/.test(cs.headers.get('content-type') || '') && csParsed.content === 'Mock 流式回复' && csParsed.finish === 'stop' && csParsed.sawDone && csParsed.usage?.total_tokens === 9, JSON.stringify(csParsed))

  const an = await api('POST', '/v1/chat/completions', { model: 'claude-mock', messages: [{ role: 'system', content: '你是助手' }, { role: 'user', content: '你好' }], max_tokens: 128 }, auth)
  check('Anthropic 协议 → OpenAI 非流式转换', an.status === 200 && an.json?.choices?.[0]?.message?.content?.includes('Claude 回复') && an.json?.usage?.prompt_tokens === 9 && an.json?.usage?.completion_tokens === 6, JSON.stringify(an.json).slice(0, 260))

  const as = await api('POST', '/v1/chat/completions', { model: 'claude-mock', messages: [{ role: 'user', content: '流式' }], stream: true }, auth)
  const asParsed = collectOpenAIStream(as.text)
  check('Anthropic 协议 → OpenAI 流式 SSE 转换', as.status === 200 && asParsed.content === 'Claude 流式' && asParsed.finish === 'stop' && asParsed.sawDone && asParsed.usage?.prompt_tokens === 11 && asParsed.usage?.completion_tokens === 5, JSON.stringify(asParsed))

  const gn = await api('POST', '/v1/chat/completions', { model: 'gemini-mock', messages: [{ role: 'user', content: '你好' }] }, auth)
  check('Gemini 协议 → OpenAI 非流式转换', gn.status === 200 && gn.json?.choices?.[0]?.message?.content === 'Gemini 回复' && gn.json?.usage?.total_tokens === 10, JSON.stringify(gn.json).slice(0, 260))

  const gs = await api('POST', '/v1/chat/completions', { model: 'gemini-mock', messages: [{ role: 'user', content: '流式' }], stream: true }, auth)
  const gsParsed = collectOpenAIStream(gs.text)
  check('Gemini 协议 → OpenAI 流式 SSE 转换', gs.status === 200 && gsParsed.content === 'Gemini 流式' && gsParsed.finish === 'stop' && gsParsed.sawDone && gsParsed.usage?.total_tokens === 6, JSON.stringify(gsParsed))

  const missing = await api('POST', '/v1/chat/completions', { model: 'nope-model', messages: [{ role: 'user', content: 'hi' }] }, auth)
  check('未知模型返回 404 model_not_found', missing.status === 404 && missing.json?.error?.code === 'model_not_found')
  const hiddenPlain = await api('POST', '/v1/chat/completions', { model: 'mock-unexposed', messages: [{ role: 'user', content: 'hi' }] }, auth)
  check(
    '关闭对外显示的模型不能直接调用（404，提示未开启对外显示）',
    hiddenPlain.status === 404 && hiddenPlain.json?.error?.code === 'model_not_found' && /未开启对外显示/.test(hiddenPlain.json?.error?.message || ''),
    JSON.stringify(hiddenPlain.json).slice(0, 220)
  )
  const hiddenQualified = await api('POST', '/v1/chat/completions', { model: `${openaiProvider.id}:mock-unexposed`, messages: [{ role: 'user', content: 'hi' }] }, auth)
  check('providerId:modelId 也不能绕过「对外显示」开关（404）', hiddenQualified.status === 404 && hiddenQualified.json?.error?.code === 'model_not_found', JSON.stringify(hiddenQualified.json).slice(0, 200))
  const publicQualified = await api('POST', '/v1/chat/completions', { model: `${openaiProvider.id}:mock-chat`, messages: [{ role: 'user', content: '限定引用' }] }, auth)
  check('已开启对外显示的模型支持 providerId:modelId 限定引用调用', publicQualified.status === 200 && publicQualified.json?.choices?.[0]?.message?.content?.includes('Mock 回复'), JSON.stringify(publicQualified.json).slice(0, 200))

  const badMessages = await api('POST', '/v1/chat/completions', { model: 'mock-chat', messages: [] }, auth)
  check('空 messages 返回 400 invalid_request', badMessages.status === 400 && badMessages.json?.error?.type === 'invalid_request_error')

  const invalidJson = await api('POST', '/v1/chat/completions', '{not-json', auth)
  check('非法 JSON 返回 400', invalidJson.status === 400 && Boolean(invalidJson.json?.error?.message))

  section('API 网关 · Playground 与日志')
  const play = await api('POST', '/api/gateway/chat', { model: 'mock-chat', messages: [{ role: 'user', content: 'Playground' }] })
  check('POST /api/gateway/chat（管理端免密钥）可用', play.status === 200 && play.json?.choices?.[0]?.message?.content?.includes('Mock 回复'))

  const gw = await api('GET', '/api/gateway')
  const logs = gw.json?.logs || []
  check('GET /api/gateway 返回状态、模型、日志与统计', gw.status === 200 && gw.json?.stats?.totalRequests >= 8 && gw.json?.models?.length >= 4 && Array.isArray(logs))
  check(
    '请求日志记录了密钥名、协议、token 与状态',
    logs.some((l) => l.keyName === 'smoke-renamed' && l.status === 'success' && l.modelResolved === 'claude-mock' && l.promptTokens === 9),
    JSON.stringify(logs.slice(0, 3))
  )
  check(
    '失败请求也写入日志',
    logs.some((l) => l.status === 'error' && l.httpStatus === 404),
    JSON.stringify(logs.slice(0, 3).map((l) => [l.httpStatus, l.status, l.error]))
  )
  const streamLog = logs.find((l) => l.stream && l.status === 'success' && l.modelResolved === 'mock-reasoner')
  check('流式请求日志包含 token 与预览', streamLog && streamLog.totalTokens === 9 && String(streamLog.preview || '').includes('Mock'), JSON.stringify(streamLog))
  check(
    '请求日志记录缓存命中 Token（OpenAI / Anthropic / Gemini 与流式）',
    logs.some((l) => l.modelResolved === 'mock-chat' && !l.stream && l.status === 'success' && l.cachedTokens === 2) &&
      streamLog?.cachedTokens === 3 &&
      logs.some((l) => l.modelResolved === 'claude-mock' && !l.stream && l.promptTokens === 9 && l.cachedTokens === 3) &&
      logs.some((l) => l.modelResolved === 'claude-mock' && l.stream && l.promptTokens === 11 && l.cachedTokens === 3) &&
      logs.some((l) => l.modelResolved === 'gemini-mock' && !l.stream && l.promptTokens === 7 && l.cachedTokens === 2) &&
      logs.some((l) => l.modelResolved === 'gemini-mock' && l.stream && l.promptTokens === 4 && l.cachedTokens === 2),
    JSON.stringify(logs.filter((l) => l.cachedTokens).map((l) => [l.modelResolved, l.stream, l.promptTokens, l.cachedTokens]).slice(0, 8)).slice(0, 360)
  )
  check(
    'GET /api/gateway 统计包含缓存命中 Token 总数',
    gw.json?.stats?.totalCachedTokens >= 15 && gw.json?.stats?.totalCachedTokens <= logs.reduce((sum, l) => sum + (l.promptTokens || 0), 0),
    JSON.stringify({ cached: gw.json?.stats?.totalCachedTokens, prompt: logs.reduce((sum, l) => sum + (l.promptTokens || 0), 0) }).slice(0, 160)
  )
  check(
    '请求日志记录缓存写入、推理 Token 与流式延迟（ttftMs / thinkMs）',
    logs.some((l) => l.modelResolved === 'claude-mock' && !l.stream && l.promptTokens === 9 && l.cacheWriteTokens === 1) &&
      logs.some((l) => l.modelResolved === 'claude-mock' && l.stream && l.promptTokens === 11 && l.cacheWriteTokens === 1) &&
      logs.some((l) => l.modelResolved === 'mock-chat' && !l.stream && l.reasoningTokens === 1) &&
      logs.some((l) => l.modelResolved === 'gemini-mock' && !l.stream && l.reasoningTokens === 1) &&
      streamLog &&
      typeof streamLog.ttftMs === 'number' &&
      streamLog.ttftMs >= 0 &&
      typeof streamLog.thinkMs === 'number' &&
      streamLog.thinkMs >= 10 &&
      !logs.some((l) => l.modelResolved === 'mock-chat' && !l.stream && l.ttftMs !== undefined),
    JSON.stringify(logs.filter((l) => l.stream || l.reasoningTokens || l.cacheWriteTokens).map((l) => [l.modelResolved, l.stream, l.reasoningTokens, l.cacheWriteTokens, l.ttftMs, l.thinkMs]).slice(0, 8)).slice(0, 420)
  )
  const keyAfter = (gw.json?.keys || []).find((k) => k.id === keyInfo.id)
  check('密钥使用统计（requestCount）累加', keyAfter?.requestCount >= 7 && Boolean(keyAfter?.lastUsedAt), JSON.stringify(keyAfter))

  const playStream = await api('POST', '/api/gateway/chat', { model: 'mock-chat', messages: [{ role: 'user', content: 'p' }], stream: true })
  const playParsed = collectOpenAIStream(playStream.text)
  check('Playground 流式可用', playStream.status === 200 && playParsed.content === 'Mock 流式回复' && playParsed.sawDone)

  // ---- Default max_tokens fill-in from model metadata ----
  section('API 网关 · 未传 max_tokens 时自动填入模型最大输出')
  const patchModelMeta = (providerId, modelId, payload) => api('PATCH', `/api/providers/${providerId}/models`, { modelId, ...payload })
  await patchModelMeta(openaiProvider.id, 'mock-chat', { maxOutputTokens: 12345 })
  await patchModelMeta(openaiProvider.id, 'mock-reasoner', { maxOutputTokens: 4321 })
  await patchModelMeta(geminiProvider.id, 'gemini-mock', { maxOutputTokens: 6000 })

  mockUpstreamCalls.length = 0
  const auto1 = await api('POST', '/v1/chat/completions', { model: 'mock-chat', messages: [{ role: 'user', content: '自动补全' }] }, auth)
  const autoCall1 = mockUpstreamCalls[mockUpstreamCalls.length - 1]
  check(
    '客户端未传 max_tokens 时自动填入模型最大输出（OpenAI 兼容上游）',
    auto1.status === 200 && autoCall1?.maxTokens === 12345 && autoCall1?.maxCompletionTokens === undefined,
    JSON.stringify(autoCall1).slice(0, 200)
  )

  const auto2 = await api('POST', '/v1/chat/completions', { model: 'mock-chat', messages: [{ role: 'user', content: '客户端值' }], max_tokens: 77 }, auth)
  const autoCall2 = mockUpstreamCalls[mockUpstreamCalls.length - 1]
  const autoBig = await api('POST', '/v1/chat/completions', { model: 'mock-chat', messages: [{ role: 'user', content: '客户端超大值' }], max_tokens: 999999 }, auth)
  const autoCallBig = mockUpstreamCalls[mockUpstreamCalls.length - 1]
  const autoCompletion = await api('POST', '/v1/chat/completions', { model: 'mock-chat', messages: [{ role: 'user', content: 'max_completion_tokens' }], max_completion_tokens: 55 }, auth)
  const autoCallCompletion = mockUpstreamCalls[mockUpstreamCalls.length - 1]
  check(
    '客户端传入 max_tokens / max_completion_tokens 时原样使用（不截断、不补 max_tokens）',
    auto2.status === 200 &&
      autoCall2?.maxTokens === 77 &&
      autoBig.status === 200 &&
      autoCallBig?.maxTokens === 999999 &&
      autoCompletion.status === 200 &&
      autoCallCompletion?.maxCompletionTokens === 55 &&
      autoCallCompletion?.maxTokens === undefined,
    JSON.stringify({ small: autoCall2?.maxTokens, big: autoCallBig?.maxTokens, completion: autoCallCompletion && { max: autoCallCompletion.maxTokens, maxCompletion: autoCallCompletion.maxCompletionTokens } }).slice(0, 260)
  )

  await patchModelMeta(openaiProvider.id, 'mock-reasoner', { maxOutputTokens: null })
  mockUpstreamCalls.length = 0
  const autoNoMeta = await api('POST', '/v1/chat/completions', { model: 'mock-reasoner', messages: [{ role: 'user', content: '无元数据' }] }, auth)
  const autoCallNoMeta = mockUpstreamCalls[mockUpstreamCalls.length - 1]
  check(
    '模型没有最大输出元数据时 OpenAI 兼容上游不带 max_tokens',
    autoNoMeta.status === 200 && autoCallNoMeta?.maxTokens === undefined && autoCallNoMeta?.maxCompletionTokens === undefined,
    JSON.stringify(autoCallNoMeta).slice(0, 200)
  )
  await patchModelMeta(openaiProvider.id, 'mock-reasoner', { maxOutputTokens: 4321 })

  mockGeminiCalls.length = 0
  const autoGemini = await api('POST', '/v1/chat/completions', { model: 'gemini-mock', messages: [{ role: 'user', content: 'Gemini 自动补全' }] }, auth)
  const autoCallGemini = mockGeminiCalls[mockGeminiCalls.length - 1]
  check(
    'Gemini 上游未传 max_tokens 时填入 generationConfig.maxOutputTokens',
    autoGemini.status === 200 && autoCallGemini?.maxOutputTokens === 6000,
    JSON.stringify(autoCallGemini).slice(0, 200)
  )

  const msgAuth = { ...auth, 'anthropic-version': '2023-06-01' }
  mockAnthropicCalls.length = 0
  const autoMsgDefault = await api('POST', '/v1/messages', { model: 'claude-mock', messages: [{ role: 'user', content: 'Anthropic 默认' }] }, msgAuth)
  const autoMsgCall1 = mockAnthropicCalls[0]
  check(
    '/v1/messages 未传 max_tokens 且模型无最大输出时回退 4096（Anthropic 上游）',
    autoMsgDefault.status === 200 && autoMsgCall1?.maxTokens === 4096,
    JSON.stringify(autoMsgCall1).slice(0, 200)
  )

  await patchModelMeta(anthropicProvider.id, 'claude-mock', { maxOutputTokens: 2048 })
  mockAnthropicCalls.length = 0
  const autoMsg2 = await api('POST', '/v1/messages', { model: 'claude-mock', messages: [{ role: 'user', content: 'Anthropic 元数据' }] }, msgAuth)
  const autoMsgCall2 = mockAnthropicCalls[0]
  const autoMsg3 = await api('POST', '/v1/messages', { model: 'claude-mock', max_tokens: 64, messages: [{ role: 'user', content: 'Anthropic 客户端值' }] }, msgAuth)
  const autoMsgCall3 = mockAnthropicCalls[1]
  check(
    '/v1/messages 未传 max_tokens 时填入模型最大输出，客户端传入时原样使用（含转发到 Anthropic 上游）',
    autoMsg2.status === 200 && autoMsgCall2?.maxTokens === 2048 && autoMsg3.status === 200 && autoMsgCall3?.maxTokens === 64,
    JSON.stringify({ auto: autoMsgCall2?.maxTokens, client: autoMsgCall3?.maxTokens }).slice(0, 160)
  )

  mockUpstreamCalls.length = 0
  const autoResp = await api('POST', '/v1/responses', { model: 'mock-chat', input: 'Responses 自动补全' }, auth)
  const autoCallResp = mockUpstreamCalls[mockUpstreamCalls.length - 1]
  const autoResp2 = await api('POST', '/v1/responses', { model: 'mock-chat', input: 'Responses 客户端值', max_output_tokens: 64 }, auth)
  const autoCallResp2 = mockUpstreamCalls[mockUpstreamCalls.length - 1]
  check(
    '/v1/responses 未传 max_output_tokens 时填入模型最大输出，传入时原样使用',
    autoResp.status === 200 && autoCallResp?.maxTokens === 12345 && autoResp2.status === 200 && autoCallResp2?.maxTokens === 64,
    JSON.stringify({ auto: autoCallResp?.maxTokens, client: autoCallResp2?.maxTokens }).slice(0, 160)
  )
  await patchModelMeta(openaiProvider.id, 'mock-reasoner', { maxOutputTokens: null })
  mockUpstreamCalls.length = 0
  const autoRespFallback = await api('POST', '/v1/responses', { model: 'mock-reasoner', input: 'Responses 回退默认值' }, auth)
  const autoCallRespFallback = mockUpstreamCalls[mockUpstreamCalls.length - 1]
  check(
    '/v1/responses 未传上限且模型无最大输出时回退 4096',
    autoRespFallback.status === 200 && autoCallRespFallback?.maxTokens === 4096,
    JSON.stringify(autoCallRespFallback).slice(0, 200)
  )
  await patchModelMeta(openaiProvider.id, 'mock-reasoner', { maxOutputTokens: 4321 })

  mockUpstreamCalls.length = 0
  const autoPlay = await api('POST', '/api/gateway/chat', { model: 'mock-chat', messages: [{ role: 'user', content: 'Playground 自动补全' }] })
  const autoCallPlay = mockUpstreamCalls[mockUpstreamCalls.length - 1]
  check('Playground（/api/gateway/chat）未传 max_tokens 时同样自动补全', autoPlay.status === 200 && autoCallPlay?.maxTokens === 12345, JSON.stringify(autoCallPlay).slice(0, 200))

  const autoGroupRes = await api('POST', '/api/model-groups', {
    name: 'autofill-group',
    strategy: 'priority',
    circuitBreaker: { enabled: false },
    healthCheck: { enabled: false },
    members: [{ model: `${openaiProvider.id}:mock-reasoner`, priority: 1, weight: 1 }]
  })
  const autoGroupId = autoGroupRes.json?.groups?.find((g) => g.name === 'autofill-group')?.id
  if (autoGroupId) created.modelGroups.push(autoGroupId)
  mockUpstreamCalls.length = 0
  const autoGroupChat = await api('POST', '/v1/chat/completions', { model: 'autofill-group', messages: [{ role: 'user', content: '模型路由组自动补全' }] }, auth)
  const autoCallGroup = mockUpstreamCalls[mockUpstreamCalls.length - 1]
  check(
    '模型路由组按实际命中成员的最大输出自动补全',
    autoGroupRes.status === 201 && Boolean(autoGroupId) && autoGroupChat.status === 200 && autoCallGroup?.model === 'mock-reasoner' && autoCallGroup?.maxTokens === 4321,
    JSON.stringify(autoCallGroup).slice(0, 220)
  )
  if (autoGroupId) {
    await api('DELETE', `/api/model-groups/${autoGroupId}`)
    created.modelGroups = created.modelGroups.filter((id) => id !== autoGroupId)
  }

  await api('PATCH', '/api/routing', { retries: 0, fallbackEnabled: true, fallbackModels: ['gemini-mock'] })
  mockUpstreamCalls.length = 0
  mockGeminiCalls.length = 0
  const autoFallback = await api('POST', '/v1/chat/completions', { model: 'mock-chat', messages: [{ role: 'user', content: 'trigger-500 自动补全回退' }] }, auth)
  const autoFallbackCalls = mockUpstreamCalls.slice(-2)
  const autoFallbackGemini = mockGeminiCalls[mockGeminiCalls.length - 1]
  check(
    '回退时主模型与回退模型各自按自身最大输出补全',
    autoFallback.status === 200 &&
      autoFallbackCalls.length === 1 &&
      autoFallbackCalls[0]?.model === 'mock-chat' &&
      autoFallbackCalls[0]?.maxTokens === 12345 &&
      autoFallbackGemini?.model === 'gemini-mock' &&
      autoFallbackGemini?.maxOutputTokens === 6000,
    JSON.stringify({ openai: autoFallbackCalls, gemini: autoFallbackGemini }).slice(0, 300)
  )
  await api('PATCH', '/api/routing', { retries: 0, fallbackEnabled: false, fallbackModels: [] })

  // ---- Model parameters in /v1/models (from 模型服务 settings; groups from the current member) ----
  section('API 网关 · /v1/models 返回模型参数')
  // Restore the Anthropic / Gemini models from the auto-fill checks so claude-mock has no metadata.
  await patchModelMeta(geminiProvider.id, 'gemini-mock', { maxOutputTokens: null })
  await patchModelMeta(anthropicProvider.id, 'claude-mock', { maxOutputTokens: null })
  await patchModelMeta(openaiProvider.id, 'mock-chat', {
    contextWindow: 111000,
    maxOutputTokens: 12345,
    capabilities: ['function-call', 'reasoning'],
    inputModalities: ['text', 'image'],
    outputModalities: ['text'],
    reasoning: { supportedEfforts: ['low', 'high'], defaultEffort: 'high' }
  })
  await patchModelMeta(openaiProvider.id, 'mock-reasoner', {
    contextWindow: 222000,
    maxOutputTokens: 4321,
    capabilities: ['reasoning'],
    inputModalities: ['text'],
    outputModalities: ['text'],
    reasoning: { supportedEfforts: ['medium'], defaultEffort: 'medium' }
  })
  const v1Meta = await api('GET', '/v1/models', undefined, auth)
  const v1Entries = new Map((v1Meta.json?.data || []).map((item) => [item.id, item]))
  const metaChat = v1Entries.get('mock-chat')
  const metaReasoner = v1Entries.get('mock-reasoner')
  const metaClaude = v1Entries.get('claude-mock')
  check(
    '/v1/models 对外单模型带出模型服务里设置的参数（上下文 / 最大输出 / 输入输出能力 / 思考 / 功能标签）',
    v1Meta.status === 200 &&
      metaChat?.object === 'model' &&
      metaChat?.owned_by === openaiProvider.id &&
      metaChat?.contextWindow === 111000 &&
      metaChat?.maxOutputTokens === 12345 &&
      metaChat?.inputModalities?.join(',') === 'text,image' &&
      metaChat?.outputModalities?.join(',') === 'text' &&
      metaChat?.capabilities?.join(',') === 'function-call,reasoning' &&
      metaChat?.reasoning?.supportedEfforts?.join(',') === 'low,high' &&
      metaChat?.reasoning?.defaultEffort === 'high' &&
      metaReasoner?.maxOutputTokens === 4321,
    JSON.stringify(metaChat).slice(0, 380)
  )
  check(
    '/v1/models 单模型参数为空时不返回对应字段',
    Boolean(metaClaude) &&
      !('contextWindow' in metaClaude) &&
      !('maxOutputTokens' in metaClaude) &&
      !('inputModalities' in metaClaude) &&
      !('outputModalities' in metaClaude) &&
      !('reasoning' in metaClaude) &&
      !('capabilities' in metaClaude),
    JSON.stringify(metaClaude).slice(0, 220)
  )

  const metaGroupRes = await api('POST', '/api/model-groups', {
    name: 'meta-group',
    strategy: 'priority',
    circuitBreaker: { enabled: false },
    healthCheck: { enabled: false },
    members: [
      { model: `${openaiProvider.id}:mock-chat`, priority: 1, weight: 1 },
      { model: `${openaiProvider.id}:mock-reasoner`, priority: 2, weight: 1 }
    ]
  })
  const metaGroupId = metaGroupRes.json?.groups?.find((g) => g.name === 'meta-group')?.id
  if (metaGroupId) created.modelGroups.push(metaGroupId)
  const v1Group = (await api('GET', '/v1/models', undefined, auth)).json?.data?.find((item) => item.id === 'meta-group')
  const gwGroup = (await api('GET', '/api/gateway')).json?.models?.find((item) => item.id === 'meta-group')
  check(
    '/v1/models 模型路由组取当前可用成员（首个成员）的参数，管理端 /api/gateway 一致',
    metaGroupRes.status === 201 &&
      Boolean(metaGroupId) &&
      v1Group?.object === 'model' &&
      v1Group?.owned_by === 'model-group' &&
      v1Group?.provider_name === '模型路由组' &&
      v1Group?.contextWindow === 111000 &&
      v1Group?.maxOutputTokens === 12345 &&
      v1Group?.inputModalities?.join(',') === 'text,image' &&
      v1Group?.capabilities?.join(',') === 'function-call,reasoning' &&
      v1Group?.reasoning?.defaultEffort === 'high' &&
      gwGroup?.contextWindow === 111000 &&
      gwGroup?.maxOutputTokens === 12345,
    JSON.stringify(v1Group).slice(0, 360)
  )

  if (metaGroupId) {
    await api('PATCH', `/api/model-groups/${metaGroupId}`, {
      members: [
        { model: `${openaiProvider.id}:mock-chat`, priority: 1, weight: 1, enabled: false },
        { model: `${openaiProvider.id}:mock-reasoner`, priority: 2, weight: 1, enabled: true }
      ]
    })
  }
  const v1GroupNext = (await api('GET', '/v1/models', undefined, auth)).json?.data?.find((item) => item.id === 'meta-group')
  check(
    '模型路由组首选成员停用后改用下一个可用成员的参数',
    v1GroupNext?.contextWindow === 222000 &&
      v1GroupNext?.maxOutputTokens === 4321 &&
      v1GroupNext?.capabilities?.join(',') === 'reasoning' &&
      v1GroupNext?.reasoning?.defaultEffort === 'medium' &&
      v1GroupNext?.inputModalities?.join(',') === 'text',
    JSON.stringify(v1GroupNext).slice(0, 320)
  )

  const orphanProviderRes = await api('POST', '/api/providers', {
    name: `Meta Orphan ${SUFFIX}`,
    protocol: 'openai',
    baseUrl: `${mockUrl}/v1`,
    apiKey: 'test-key',
    models: [{ id: 'orphan-member', contextWindow: 333000, maxOutputTokens: 777 }]
  })
  const orphanProviderId = orphanProviderRes.json?.provider?.id
  const orphanGroupRes = orphanProviderId
    ? await api('POST', '/api/model-groups', {
        name: 'meta-orphan-group',
        strategy: 'priority',
        circuitBreaker: { enabled: false },
        healthCheck: { enabled: false },
        members: [{ model: `${orphanProviderId}:orphan-member`, priority: 1, weight: 1 }]
      })
    : { status: 0, json: null }
  const orphanGroupId = orphanGroupRes.json?.groups?.find((g) => g.name === 'meta-orphan-group')?.id
  if (orphanGroupId) created.modelGroups.push(orphanGroupId)
  const orphanBefore = (await api('GET', '/v1/models', undefined, auth)).json?.data?.find((item) => item.id === 'meta-orphan-group')
  if (orphanProviderId) await api('DELETE', `/api/providers/${orphanProviderId}`)
  const orphanAfter = (await api('GET', '/v1/models', undefined, auth)).json?.data?.find((item) => item.id === 'meta-orphan-group')
  check(
    '模型路由组没有可用成员（成员模型不可解析）时仅返回基础字段',
    orphanBefore?.contextWindow === 333000 &&
      orphanBefore?.maxOutputTokens === 777 &&
      Boolean(orphanAfter) &&
      !('contextWindow' in orphanAfter) &&
      !('maxOutputTokens' in orphanAfter) &&
      !('capabilities' in orphanAfter) &&
      orphanAfter?.owned_by === 'model-group',
    JSON.stringify({ before: orphanBefore, after: orphanAfter }).slice(0, 360)
  )
  if (orphanGroupId) {
    await api('DELETE', `/api/model-groups/${orphanGroupId}`)
    created.modelGroups = created.modelGroups.filter((id) => id !== orphanGroupId)
  }

  const v1Anthropic = await api('GET', '/v1/models', undefined, { ...auth, 'anthropic-version': '2023-06-01' })
  const anthChat = (v1Anthropic.json?.data || []).find((item) => item.id === 'mock-chat')
  const anthGroup = (v1Anthropic.json?.data || []).find((item) => item.id === 'meta-group')
  check(
    'Anthropic 格式 /v1/models 同样附带模型参数（单模型与模型路由组）',
    v1Anthropic.status === 200 &&
      anthChat?.type === 'model' &&
      anthChat?.contextWindow === 111000 &&
      anthChat?.maxOutputTokens === 12345 &&
      anthChat?.capabilities?.join(',') === 'function-call,reasoning' &&
      anthChat?.reasoning?.defaultEffort === 'high' &&
      anthGroup?.contextWindow === 222000 &&
      anthGroup?.maxOutputTokens === 4321,
    JSON.stringify({ chat: anthChat, group: anthGroup }).slice(0, 360)
  )

  if (metaGroupId) {
    await api('DELETE', `/api/model-groups/${metaGroupId}`)
    created.modelGroups = created.modelGroups.filter((id) => id !== metaGroupId)
  }

  // Clear the temporary metadata overrides so later sections keep their original defaults.
  const clearMeta = { contextWindow: null, maxOutputTokens: null, capabilities: null, inputModalities: null, outputModalities: null, reasoning: null }
  await patchModelMeta(openaiProvider.id, 'mock-chat', clearMeta)
  await patchModelMeta(openaiProvider.id, 'mock-reasoner', clearMeta)
  await patchModelMeta(geminiProvider.id, 'gemini-mock', { maxOutputTokens: null })
  await patchModelMeta(anthropicProvider.id, 'claude-mock', { maxOutputTokens: null })

  // ---- Public origin for UI-displayed endpoints (forwarded headers from trusted proxies) ----
  section('管理接口 · 反向代理 origin 识别')
  const originPlain = await api('GET', '/api/gateway')
  const originProto = await api('GET', '/api/gateway', undefined, { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'gw.example.com' })
  const originMcp = await api('GET', '/api/mcp/gateway', undefined, { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'gw.example.com' })
  check(
    '默认使用请求地址，受信代理转发时 API 网关与 MCP 地址采用 X-Forwarded-Proto / X-Forwarded-Host',
    originPlain.status === 200 &&
      originPlain.json?.endpoint === `${BASE}/v1` &&
      originProto.status === 200 &&
      originProto.json?.endpoint === 'https://gw.example.com/v1' &&
      originMcp.status === 200 &&
      originMcp.json?.endpoint === 'https://gw.example.com/mcp',
    JSON.stringify({ plain: originPlain.json?.endpoint, proto: originProto.json?.endpoint, mcp: originMcp.json?.endpoint }).slice(0, 300)
  )
  const originPort = await api('GET', '/api/gateway', undefined, { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'gw.example.com', 'X-Forwarded-Port': '8443' })
  const originDefaultPort = await api('GET', '/api/gateway', undefined, {
    'X-Forwarded-Proto': 'https, http',
    'X-Forwarded-Host': 'GW.Example.com:443, internal:8787',
    'X-Forwarded-Port': '8443'
  })
  const originHttpPort = await api('GET', '/api/gateway', undefined, { 'X-Forwarded-Proto': 'http', 'X-Forwarded-Host': 'gw.example.com', 'X-Forwarded-Port': '8080' })
  check(
    'X-Forwarded-Port 在主机未带端口且非默认端口时追加，逗号列表取首个值',
    originPort.json?.endpoint === 'https://gw.example.com:8443/v1' &&
      originDefaultPort.json?.endpoint === 'https://gw.example.com/v1' &&
      originHttpPort.json?.endpoint === 'http://gw.example.com:8080/v1',
    JSON.stringify({ port: originPort.json?.endpoint, def: originDefaultPort.json?.endpoint, http: originHttpPort.json?.endpoint }).slice(0, 280)
  )
  const originProtoOnly = await api('GET', '/api/gateway', undefined, { 'X-Forwarded-Proto': 'https' })
  check(
    '只有 X-Forwarded-Proto 时保留 Host 头并使用转发协议',
    originProtoOnly.json?.endpoint === `${BASE.replace(/^http:/, 'https:')}/v1`,
    JSON.stringify({ endpoint: originProtoOnly.json?.endpoint }).slice(0, 160)
  )
  const originInvalid = await api('GET', '/api/gateway', undefined, { 'X-Forwarded-Proto': 'ftp', 'X-Forwarded-Host': 'evil.example/path' })
  const originInvalidHost = await api('GET', '/api/gateway', undefined, { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'user@evil.example' })
  check(
    '非法 X-Forwarded-* 头被忽略并回退到请求地址',
    originInvalid.json?.endpoint === `${BASE}/v1` && originInvalidHost.json?.endpoint === `${BASE.replace(/^http:/, 'https:')}/v1`,
    JSON.stringify({ invalid: originInvalid.json?.endpoint, invalidHost: originInvalidHost.json?.endpoint }).slice(0, 240)
  )

  return { key, keyInfo }
}

// ---------------------------------------------------------------------------
// Aggregated MCP gateway
// ---------------------------------------------------------------------------

let mcpRpcId = 0

function parseMcpBody(text) {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch {
    // Fall back to SSE frames.
  }
  const dataLines = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
  for (let i = dataLines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(dataLines[i])
      if (parsed && ('result' in parsed || 'error' in parsed)) return parsed
    } catch {
      // ignore malformed frame
    }
  }
  return undefined
}

async function mcpRequest(token, method, params, { notification = false } = {}) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
  if (token) headers.Authorization = `Bearer ${token}`
  const payload = { jsonrpc: '2.0', method }
  if (params !== undefined) payload.params = params
  if (!notification) payload.id = ++mcpRpcId
  const res = await fetch(`${BASE}/mcp`, { method: 'POST', headers, body: JSON.stringify(payload) })
  const text = await res.text()
  return { status: res.status, json: parseMcpBody(text), text, headers: res.headers }
}

function decodeExposedUri(uri) {
  const match = /^cherry-mcp:\/\/([^/]+)\/(.+)$/.exec(uri || '')
  if (!match) return null
  return { slug: match[1], original: Buffer.from(match[2], 'base64url').toString('utf8') }
}

async function testMcpGateway(mainKey, mainKeyInfo, mockUrl) {
  section('MCP 聚合网关 · 鉴权与状态')
  const gw0 = await api('GET', '/api/mcp/gateway')
  check(
    'GET /api/mcp/gateway 返回端点、密钥、服务器与统计',
    gw0.status === 200 && /\/mcp$/.test(gw0.json?.endpoint || '') && Array.isArray(gw0.json?.servers) && Array.isArray(gw0.json?.keys) && typeof gw0.json?.stats?.totalRequests === 'number',
    JSON.stringify(gw0.json).slice(0, 200)
  )
  check('密钥信息包含 mcpAccess（历史密钥默认 all）', gw0.json?.keys?.find((k) => k.id === mainKeyInfo.id)?.mcpAccess === 'all')

  const noAuth = await mcpRequest(null, 'tools/list')
  check('未带密钥访问 /mcp 返回 401', noAuth.status === 401 && noAuth.json?.error === 'invalid_api_key', JSON.stringify(noAuth.json))
  const badAuth = await mcpRequest('csw-not-a-real-key', 'tools/list')
  check('无效密钥访问 /mcp 返回 401', badAuth.status === 401 && badAuth.json?.error === 'invalid_api_key', JSON.stringify(badAuth.json))

  const pre = await fetch(`${BASE}/mcp`, {
    method: 'OPTIONS',
    headers: { Origin: 'http://example.com', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' }
  })
  check('OPTIONS /mcp 返回 CORS 预检头', pre.status < 300 && Boolean(pre.headers.get('access-control-allow-origin')), `${pre.status}`)

  // Two isolated demo servers, reachable only through a dedicated gateway key.
  const mkServer = async (name) =>
    (await api('POST', '/api/mcp/servers', { name, transport: 'stdio', command: 'node', args: ['server/demo-mcp.mjs'] })).json?.server
  const s1 = await mkServer(`Smoke Gateway A ${SUFFIX}`)
  const s2 = await mkServer(`Smoke Gateway B ${SUFFIX}`)
  if (s1) created.mcp.push(s1.id)
  if (s2) created.mcp.push(s2.id)
  check('创建两台未连接的演示服务器', Boolean(s1?.id && s2?.id && s1.id !== s2.id))

  const gwKeyName = `smoke-mcp-gateway-${SUFFIX}`
  const gwKeyRes = await api('POST', '/api/gateway/keys', { name: gwKeyName, mcpAccess: [s1.id, s2.id] })
  const gwKey = gwKeyRes.json?.key
  const gwKeyInfo = gwKeyRes.json?.keyInfo
  if (gwKeyInfo?.id) created.keys.push(gwKeyInfo.id)
  check(
    '创建密钥时可直接指定 mcpAccess（限定服务器）',
    gwKeyRes.status === 201 && /^csw-/.test(gwKey || '') && Array.isArray(gwKeyInfo?.mcpAccess) && gwKeyInfo.mcpAccess.length === 2 && gwKeyInfo.mcpAccess.includes(s1.id),
    JSON.stringify(gwKeyRes.json?.keyInfo)
  )

  const init = await mcpRequest(gwKey, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'smoke-agent', version: '0.0.1' }
  })
  check(
    'POST /mcp initialize 返回服务端信息、能力与聚合说明',
    init.status === 200 && init.json?.result?.serverInfo?.name === 'cherry-studio-web-mcp' && Boolean(init.json?.result?.capabilities?.tools) && /前缀/.test(init.json?.result?.instructions || ''),
    JSON.stringify(init.json).slice(0, 300)
  )
  const notified = await mcpRequest(gwKey, 'notifications/initialized', undefined, { notification: true })
  check('notifications/initialized 返回 202', notified.status === 202, `${notified.status}`)

  section('MCP 聚合网关 · 工具 / 资源 / Prompt')
  const toolsRes = await mcpRequest(gwKey, 'tools/list')
  const tools = toolsRes.json?.result?.tools || []
  const stateAfterList = await api('GET', '/api/mcp/gateway')
  const slug1 = stateAfterList.json?.servers?.find((s) => s.id === s1.id)?.slug
  const slug2 = stateAfterList.json?.servers?.find((s) => s.id === s2.id)?.slug
  const BUILTIN_WEB = ['web_search', 'web_fetch']
  const BUILTIN_MEMORY = ['memory_add', 'memory_search', 'memory_list', 'memory_delete']
  const BUILTIN_MINI_APPS = ['mini_app_list', 'mini_app_get', 'mini_app_create', 'mini_app_update', 'mini_app_delete']
  const BUILTIN = [...BUILTIN_WEB, ...BUILTIN_MEMORY, ...BUILTIN_MINI_APPS]
  const serverToolNames = tools.filter((t) => !BUILTIN.includes(t.name)).map((t) => t.name)
  check(
    'tools/list 自动连接服务器并返回带前缀的工具名 + 内置联网 / 记忆工具',
    toolsRes.status === 200 &&
      Boolean(slug1 && slug2) &&
      slug1 !== slug2 &&
      tools.some((t) => t.name === `${slug1}__echo`) &&
      BUILTIN.every((name) => tools.some((t) => t.name === name)),
    JSON.stringify({ slug1, slug2, names: tools.map((t) => t.name) })
  )
  check(
    '聚合 2 台服务器的 8 个工具 + 11 个内置工具（共 19 个），描述带服务器名前缀',
    tools.length === 19 &&
      serverToolNames.filter((n) => n.startsWith(`${slug1}__`)).length === 4 &&
      serverToolNames.filter((n) => n.startsWith(`${slug2}__`)).length === 4 &&
      tools.find((t) => t.name === `${slug1}__echo`)?.description?.includes('[Smoke Gateway A'),
    JSON.stringify(tools.map((t) => t.name))
  )
  check(
    'GET /api/mcp/gateway 统计已暴露的工具（含内置）/ 资源 / Prompt 数量',
    stateAfterList.json?.stats?.totalTools === 19 &&
      stateAfterList.json?.stats?.totalResources === 4 &&
      stateAfterList.json?.stats?.totalPrompts === 4 &&
      stateAfterList.json?.builtinTools?.includes('web_search') &&
      stateAfterList.json?.builtinTools?.includes('web_fetch') &&
      stateAfterList.json?.builtinTools?.includes('memory_add') &&
      stateAfterList.json?.builtinTools?.includes('mini_app_create') &&
      stateAfterList.json?.servers?.find((s) => s.id === s1.id)?.status === 'connected',
    JSON.stringify({ stats: stateAfterList.json?.stats, builtinTools: stateAfterList.json?.builtinTools })
  )
  const searchUnconfigured = await mcpRequest(gwKey, 'tools/call', { name: 'web_search', arguments: { query: 'cherry' } })
  check(
    '未配置搜索服务时 web_search 返回带配置指引的 isError',
    searchUnconfigured.status === 200 && searchUnconfigured.json?.result?.isError === true && /尚未配置网页搜索服务/.test(searchUnconfigured.json?.result?.content?.[0]?.text || ''),
    JSON.stringify(searchUnconfigured.json).slice(0, 280)
  )

  const callEcho = await mcpRequest(gwKey, 'tools/call', { name: `${slug1}__echo`, arguments: { text: '网关你好' } })
  check(
    'tools/call 通过网关调用 echo 返回正确内容',
    callEcho.status === 200 && callEcho.json?.result?.content?.[0]?.text === '回声：网关你好' && !callEcho.json?.result?.isError,
    JSON.stringify(callEcho.json).slice(0, 260)
  )
  const callDice = await mcpRequest(gwKey, 'tools/call', { name: `${slug2}__roll_dice`, arguments: { sides: 6, count: 2 } })
  check(
    'tools/call 通过网关调用 roll_dice 返回 structuredContent',
    callDice.status === 200 && callDice.json?.result?.structuredContent?.rolls?.length === 2 && typeof callDice.json?.result?.structuredContent?.total === 'number',
    JSON.stringify(callDice.json).slice(0, 260)
  )
  const callMissing = await mcpRequest(gwKey, 'tools/call', { name: 'nope__echo', arguments: {} })
  check(
    '调用不存在的工具返回 isError 结果与提示',
    callMissing.status === 200 && callMissing.json?.result?.isError === true && /未找到工具/.test(callMissing.json?.result?.content?.[0]?.text || ''),
    JSON.stringify(callMissing.json).slice(0, 260)
  )

  const resList = await mcpRequest(gwKey, 'resources/list')
  const resources = resList.json?.result?.resources || []
  const about = resources.find((r) => decodeExposedUri(r.uri)?.original === 'demo://about')
  check(
    'resources/list 返回 4 个带 cherry-mcp:// 命名空间的资源',
    resList.status === 200 &&
      resources.length === 4 &&
      resources.every((r) => r.uri.startsWith('cherry-mcp://')) &&
      Boolean(about) &&
      (about.uri.startsWith(`cherry-mcp://${slug1}/`) || about.uri.startsWith(`cherry-mcp://${slug2}/`)),
    JSON.stringify(resources.map((r) => r.uri))
  )
  const resRead = await mcpRequest(gwKey, 'resources/read', { uri: about.uri })
  check(
    'resources/read 通过网关读取 demo://about',
    resRead.status === 200 && resRead.json?.result?.contents?.[0]?.text?.includes('演示 MCP 服务器'),
    JSON.stringify(resRead.json).slice(0, 240)
  )
  const resMissing = await mcpRequest(gwKey, 'resources/read', { uri: 'cherry-mcp://nope/AAAA' })
  check('读取未知资源返回 JSON-RPC 错误', resMissing.status === 200 && Boolean(resMissing.json?.error) && !resMissing.json?.result, JSON.stringify(resMissing.json).slice(0, 200))

  const promptsList = await mcpRequest(gwKey, 'prompts/list')
  const prompts = promptsList.json?.result?.prompts || []
  check(
    'prompts/list 返回 4 个带前缀的 Prompt（code_review / brainstorm）',
    promptsList.status === 200 && prompts.length === 4 && prompts.some((p) => p.name === `${slug1}__code_review`) && prompts.some((p) => p.name === `${slug2}__brainstorm`),
    JSON.stringify(prompts.map((p) => p.name))
  )
  const promptGet = await mcpRequest(gwKey, 'prompts/get', { name: `${slug1}__code_review`, arguments: { language: 'TypeScript', code: 'const a = 1' } })
  check(
    'prompts/get 通过网关获取 code_review',
    promptGet.status === 200 && promptGet.json?.result?.messages?.[0]?.content?.text?.includes('TypeScript'),
    JSON.stringify(promptGet.json).slice(0, 240)
  )
  const promptMissing = await mcpRequest(gwKey, 'prompts/get', { name: 'nope__code_review', arguments: {} })
  check('获取未知 Prompt 返回 JSON-RPC 错误', promptMissing.status === 200 && Boolean(promptMissing.json?.error) && !promptMissing.json?.result, JSON.stringify(promptMissing.json).slice(0, 200))

  section('内置联网工具 · 配置与调用')
  const wt0 = await api('GET', '/api/web-tools')
  check(
    'GET /api/web-tools 返回默认启用与默认搜索配置',
    wt0.status === 200 && wt0.json?.enabled === true && wt0.json?.search?.provider === 'tavily' && wt0.json?.search?.apiKey === '',
    JSON.stringify(wt0.json).slice(0, 200)
  )
  const wtBad = await api('PATCH', '/api/web-tools', { search: { provider: 'nope' } })
  check('非法搜索服务提供商返回 400 invalid_input', wtBad.status === 400 && wtBad.json?.error === 'invalid_input', JSON.stringify(wtBad.json))
  const wtBadUrl = await api('PATCH', '/api/web-tools', { search: { baseUrl: 'ftp://bad' } })
  check('非法搜索服务地址返回 400', wtBadUrl.status === 400, JSON.stringify(wtBadUrl.json))
  const wtSaved = await api('PATCH', '/api/web-tools', { search: { provider: 'tavily', apiKey: 'test-search-key', baseUrl: `${mockUrl}/tavily` } })
  check(
    'PATCH /api/web-tools 保存搜索服务配置（保存后可回读密钥用于编辑）',
    wtSaved.status === 200 && wtSaved.json?.search?.provider === 'tavily' && wtSaved.json?.search?.apiKey === 'test-search-key' && wtSaved.json?.search?.baseUrl === `${mockUrl}/tavily`,
    JSON.stringify(wtSaved.json).slice(0, 220)
  )
  const wtTestOk = await api('POST', '/api/web-tools/test', {})
  check(
    'POST /api/web-tools/test 使用已保存配置测试成功并返回样例',
    wtTestOk.status === 200 && wtTestOk.json?.ok === true && wtTestOk.json?.resultCount === 2 && wtTestOk.json?.sample?.[0]?.url === 'https://example.com/a',
    JSON.stringify(wtTestOk.json).slice(0, 280)
  )
  const wtTestDraft = await api('POST', '/api/web-tools/test', { search: { apiKey: 'wrong-search-key' } })
  check(
    '测试搜索支持草稿覆盖：错误密钥返回 ok=false 与可读失败信息',
    wtTestDraft.status === 200 && wtTestDraft.json?.ok === false && /401/.test(wtTestDraft.json?.message || ''),
    JSON.stringify(wtTestDraft.json).slice(0, 240)
  )

  const searchOk = await mcpRequest(gwKey, 'tools/call', { name: 'web_search', arguments: { query: 'mcp gateway', max_results: 3 } })
  check(
    'web_search 通过网关调用成功（文本列表 + structuredContent）',
    searchOk.status === 200 &&
      !searchOk.json?.result?.isError &&
      searchOk.json?.result?.content?.[0]?.text?.includes('Tavily 结果 1：mcp gateway') &&
      searchOk.json?.result?.content?.[0]?.text?.includes('https://example.com/a') &&
      searchOk.json?.result?.structuredContent?.provider === 'tavily' &&
      searchOk.json?.result?.structuredContent?.results?.length === 2 &&
      searchOk.json?.result?.structuredContent?.results?.[0]?.snippet === '第一段摘要 snippet A',
    JSON.stringify(searchOk.json).slice(0, 460)
  )
  const searchEmpty = await mcpRequest(gwKey, 'tools/call', { name: 'web_search', arguments: { query: 'empty-result' } })
  check(
    'web_search 无结果时返回友好的空结果提示',
    searchEmpty.status === 200 && !searchEmpty.json?.result?.isError && searchEmpty.json?.result?.structuredContent?.results?.length === 0 && /没有找到/.test(searchEmpty.json?.result?.content?.[0]?.text || ''),
    JSON.stringify(searchEmpty.json).slice(0, 260)
  )
  const searchBoom = await mcpRequest(gwKey, 'tools/call', { name: 'web_search', arguments: { query: 'boom' } })
  check(
    'web_search 上游失败返回 isError 与可读信息',
    searchBoom.status === 200 && searchBoom.json?.result?.isError === true && /mock search failure/.test(searchBoom.json?.result?.content?.[0]?.text || ''),
    JSON.stringify(searchBoom.json).slice(0, 300)
  )

  // ---- Tavily Proxy (Streamable HTTP MCP) ----
  const wtProxySaved = await api('PATCH', '/api/web-tools', {
    search: { provider: 'tavily-proxy', apiKey: 'proxy-key', baseUrl: mockUrl }
  })
  check(
    'PATCH /api/web-tools 保存 Tavily Proxy（MCP）搜索配置',
    wtProxySaved.status === 200 &&
      wtProxySaved.json?.search?.provider === 'tavily-proxy' &&
      wtProxySaved.json?.search?.apiKey === 'proxy-key' &&
      wtProxySaved.json?.search?.baseUrl === mockUrl,
    JSON.stringify(wtProxySaved.json).slice(0, 240)
  )
  const wtProxyTest = await api('POST', '/api/web-tools/test', { search: { provider: 'tavily-proxy', apiKey: 'Bearer proxy-key', baseUrl: mockUrl } })
  check(
    'Tavily Proxy MCP 搜索：自动补 /mcp、去掉 Bearer 前缀并完成 initialize → tools/call → DELETE',
    wtProxyTest.status === 200 &&
      wtProxyTest.json?.ok === true &&
      wtProxyTest.json?.resultCount === 2 &&
      wtProxyTest.json?.sample?.[0]?.url === 'https://example.com/proxy-a' &&
      /Tavily Proxy（MCP）/.test(wtProxyTest.json?.message || ''),
    JSON.stringify(wtProxyTest.json).slice(0, 340)
  )
  const wtProxyBad = await api('POST', '/api/web-tools/test', {
    search: { provider: 'tavily-proxy', apiKey: 'wrong-token', baseUrl: `${mockUrl}/tavily-proxy/mcp` }
  })
  check(
    'Tavily Proxy MCP 鉴权失败返回 ok=false 与含 HTTP 401 的可读信息',
    wtProxyBad.status === 200 && wtProxyBad.json?.ok === false && /401/.test(wtProxyBad.json?.message || ''),
    JSON.stringify(wtProxyBad.json).slice(0, 260)
  )
  const wtProxyToolError = await api('POST', '/api/web-tools/test', {
    query: 'mcp-fail',
    search: { provider: 'tavily-proxy', apiKey: 'proxy-key', baseUrl: `${mockUrl}/mcp` }
  })
  check(
    'Tavily Proxy MCP 工具 isError 透传为可读失败信息',
    wtProxyToolError.status === 200 &&
      wtProxyToolError.json?.ok === false &&
      /mock proxy search failure/.test(wtProxyToolError.json?.message || ''),
    JSON.stringify(wtProxyToolError.json).slice(0, 260)
  )
  const proxySearchOk = await mcpRequest(gwKey, 'tools/call', { name: 'web_search', arguments: { query: 'proxy query', max_results: 2 } })
  check(
    'web_search 通过 Tavily Proxy MCP 调用成功（文本列表 + structuredContent）',
    proxySearchOk.status === 200 &&
      !proxySearchOk.json?.result?.isError &&
      proxySearchOk.json?.result?.content?.[0]?.text?.includes('Tavily Proxy 结果 1：proxy query') &&
      proxySearchOk.json?.result?.content?.[0]?.text?.includes('https://example.com/proxy-a') &&
      proxySearchOk.json?.result?.structuredContent?.provider === 'tavily-proxy' &&
      proxySearchOk.json?.result?.structuredContent?.results?.length === 2 &&
      proxySearchOk.json?.result?.structuredContent?.results?.[0]?.snippet === '代理摘要 A',
    JSON.stringify(proxySearchOk.json).slice(0, 460)
  )
  await api('PATCH', '/api/web-tools', {
    search: { provider: 'tavily', apiKey: 'test-search-key', baseUrl: `${mockUrl}/tavily` }
  })

  const fetchPage = await mcpRequest(gwKey, 'tools/call', { name: 'web_fetch', arguments: { url: `${mockUrl}/fetch/page` } })
  const pageText = fetchPage.json?.result?.content?.[0]?.text || ''
  check(
    'web_fetch 抓取 HTML：优先提取 article 正文、解码实体并过滤脚本 / 导航',
    fetchPage.status === 200 &&
      !fetchPage.json?.result?.isError &&
      pageText.includes('Hello Cherry') &&
      pageText.includes('这是第一段正文 & 内容。') &&
      !pageText.includes('ignore-script') &&
      !pageText.includes('导航栏内容') &&
      fetchPage.json?.result?.structuredContent?.title === '抓取测试页' &&
      fetchPage.json?.result?.structuredContent?.mimeType === 'text/html' &&
      fetchPage.json?.result?.structuredContent?.finalUrl === `${mockUrl}/fetch/page` &&
      fetchPage.json?.result?.structuredContent?.truncated === false,
    pageText.slice(0, 320)
  )
  const fetchRedirect = await mcpRequest(gwKey, 'tools/call', { name: 'web_fetch', arguments: { url: `${mockUrl}/fetch/redirect` } })
  check(
    'web_fetch 跟踪 302 重定向并返回最终地址',
    fetchRedirect.status === 200 &&
      !fetchRedirect.json?.result?.isError &&
      fetchRedirect.json?.result?.structuredContent?.finalUrl === `${mockUrl}/fetch/page` &&
      fetchRedirect.json?.result?.content?.[0]?.text?.includes('Hello Cherry'),
    JSON.stringify(fetchRedirect.json).slice(0, 260)
  )
  const fetchText = await mcpRequest(gwKey, 'tools/call', { name: 'web_fetch', arguments: { url: `${mockUrl}/fetch/text` } })
  check(
    'web_fetch 支持纯文本响应',
    fetchText.status === 200 &&
      !fetchText.json?.result?.isError &&
      fetchText.json?.result?.structuredContent?.mimeType === 'text/plain' &&
      fetchText.json?.result?.content?.[0]?.text?.includes('纯文本内容第一行\n第二行'),
    JSON.stringify(fetchText.json).slice(0, 260)
  )
  const fetchBinary = await mcpRequest(gwKey, 'tools/call', { name: 'web_fetch', arguments: { url: `${mockUrl}/fetch/binary` } })
  check(
    'web_fetch 拒绝二进制内容类型（image/png）',
    fetchBinary.status === 200 && fetchBinary.json?.result?.isError === true && /不支持抓取该内容类型/.test(fetchBinary.json?.result?.content?.[0]?.text || ''),
    JSON.stringify(fetchBinary.json).slice(0, 260)
  )
  const fetchFile = await mcpRequest(gwKey, 'tools/call', { name: 'web_fetch', arguments: { url: 'file:///C:/Windows/win.ini' } })
  check(
    'web_fetch 拒绝非 http(s) 协议',
    fetchFile.status === 200 && fetchFile.json?.result?.isError === true && /仅支持抓取 http/.test(fetchFile.json?.result?.content?.[0]?.text || ''),
    JSON.stringify(fetchFile.json).slice(0, 260)
  )
  const fetch404 = await mcpRequest(gwKey, 'tools/call', { name: 'web_fetch', arguments: { url: `${mockUrl}/fetch/notfound` } })
  check(
    'web_fetch 上游 404 返回 isError',
    fetch404.status === 200 && fetch404.json?.result?.isError === true && /HTTP 404/.test(fetch404.json?.result?.content?.[0]?.text || ''),
    JSON.stringify(fetch404.json).slice(0, 260)
  )

  section('MCP 聚合网关 · 授权、日志与开关')
  const gwLogs = await api('GET', '/api/mcp/gateway')
  const ownLogs = (gwLogs.json?.logs || []).filter((log) => log.keyName === gwKeyName)
  check(
    '工具（含内置 web_search / web_fetch）/ 资源 / Prompt 调用成功与失败均写入日志',
    ownLogs.some((l) => l.action === 'tool' && l.target === `${slug1}__echo` && l.status === 'success') &&
      ownLogs.some((l) => l.action === 'tool' && l.target === `${slug2}__roll_dice` && l.status === 'success') &&
      ownLogs.some((l) => l.action === 'tool' && l.status === 'error') &&
      ownLogs.some((l) => l.action === 'resource' && l.status === 'success') &&
      ownLogs.some((l) => l.action === 'prompt' && l.status === 'success') &&
      ownLogs.some((l) => l.serverId === 'builtin:web' && l.serverName === '内置联网工具' && l.target === 'web_search' && l.status === 'success') &&
      ownLogs.some((l) => l.serverId === 'builtin:web' && l.target === 'web_fetch' && l.status === 'success') &&
      ownLogs.some((l) => l.serverId === 'builtin:web' && l.target === 'web_fetch' && l.status === 'error'),
    JSON.stringify(ownLogs.slice(0, 3).map((l) => [l.action, l.target, l.status]))
  )
  const keyStats = gwLogs.json?.keys?.find((k) => k.id === gwKeyInfo.id)
  check(
    'MCP 调用计入密钥的 mcpRequestCount 与最近使用时间',
    ownLogs.length === 16 && keyStats?.mcpRequestCount === 16 && Boolean(keyStats?.mcpLastUsedAt),
    JSON.stringify({ logs: ownLogs.length, key: keyStats })
  )

  const badAccess = await api('PATCH', `/api/gateway/keys/${gwKeyInfo.id}`, { mcpAccess: 123 })
  check('非法 mcpAccess 值返回 400', badAccess.status === 400 && badAccess.json?.error === 'invalid_input', JSON.stringify(badAccess.json))

  const restrict = await api('PATCH', `/api/gateway/keys/${gwKeyInfo.id}`, { mcpAccess: [s2.id] })
  const restrictedTools = await mcpRequest(gwKey, 'tools/list')
  const restrictedNames = (restrictedTools.json?.result?.tools || []).map((t) => t.name)
  const restrictedServerNames = restrictedNames.filter((n) => !BUILTIN.includes(n))
  check(
    '按服务器授权后只暴露所选服务器的工具（内置联网 / 记忆工具仍可用）',
    restrict.status === 200 &&
      restrictedNames.length === 15 &&
      restrictedServerNames.length === 4 &&
      restrictedServerNames.every((n) => n.startsWith(`${slug2}__`)) &&
      BUILTIN.every((name) => restrictedNames.includes(name)),
    JSON.stringify(restrictedNames)
  )
  const deniedTool = await mcpRequest(gwKey, 'tools/call', { name: `${slug1}__echo`, arguments: { text: 'x' } })
  check(
    '越权调用未授权服务器的工具被拒绝',
    deniedTool.status === 200 && deniedTool.json?.result?.isError === true && /未找到工具/.test(deniedTool.json?.result?.content?.[0]?.text || ''),
    JSON.stringify(deniedTool.json).slice(0, 220)
  )
  await api('PATCH', `/api/gateway/keys/${gwKeyInfo.id}`, { mcpAccess: [s1.id, s2.id] })

  await api('PATCH', `/api/gateway/keys/${gwKeyInfo.id}`, { mcpAccess: 'none' })
  const deniedByNone = await mcpRequest(gwKey, 'tools/list')
  check(
    'mcpAccess=none 的密钥访问 /mcp 返回 403 mcp_access_denied',
    deniedByNone.status === 403 && deniedByNone.json?.error === 'mcp_access_denied',
    JSON.stringify({ status: deniedByNone.status, body: deniedByNone.json })
  )
  const stillChat = await api('GET', '/v1/models', undefined, { Authorization: `Bearer ${gwKey}` })
  check('mcpAccess=none 不影响该密钥调用 /v1 模型接口', stillChat.status === 200)
  await api('PATCH', `/api/gateway/keys/${gwKeyInfo.id}`, { mcpAccess: [s1.id, s2.id] })

  await api('PATCH', `/api/mcp/servers/${s1.id}`, { enabled: false, name: `Smoke Gateway A ${SUFFIX}` })
  const disabledTools = await mcpRequest(gwKey, 'tools/list')
  const disabledNames = (disabledTools.json?.result?.tools || []).map((t) => t.name)
  const disabledServerNames = disabledNames.filter((n) => !BUILTIN.includes(n))
  check(
    '停用的 MCP 服务器不再暴露给网关（内置联网 / 记忆工具不受影响）',
    disabledNames.length === 15 && disabledServerNames.length === 4 && disabledServerNames.every((n) => n.startsWith(`${slug2}__`)) && BUILTIN.every((name) => disabledNames.includes(name)),
    JSON.stringify(disabledNames)
  )
  await api('PATCH', `/api/mcp/servers/${s1.id}`, { enabled: true, name: `Smoke Gateway A ${SUFFIX}` })
  const reenabled = await mcpRequest(gwKey, 'tools/list')
  const reenabledNames = (reenabled.json?.result?.tools || []).map((t) => t.name)
  check(
    '重新启用后网关自动重连并恢复全部服务器工具',
    reenabledNames.length === 19 && reenabledNames.filter((n) => n.startsWith(`${slug1}__`)).length === 4 && reenabledNames.filter((n) => n.startsWith(`${slug2}__`)).length === 4,
    JSON.stringify(reenabledNames)
  )

  const webOff = await api('PATCH', '/api/web-tools', { enabled: false })
  const toolsNoWeb = await mcpRequest(gwKey, 'tools/list')
  const namesNoWeb = (toolsNoWeb.json?.result?.tools || []).map((t) => t.name)
  const stateNoWeb = await api('GET', '/api/mcp/gateway')
  const callWebOff = await mcpRequest(gwKey, 'tools/call', { name: 'web_fetch', arguments: { url: `${mockUrl}/fetch/text` } })
  check(
    '停用内置联网工具后不再暴露或调用 web_search / web_fetch（记忆工具仍可用）',
    webOff.status === 200 &&
      webOff.json?.enabled === false &&
      namesNoWeb.length === 17 &&
      !namesNoWeb.some((n) => BUILTIN_WEB.includes(n)) &&
      BUILTIN_MEMORY.every((name) => namesNoWeb.includes(name)) &&
      BUILTIN_MINI_APPS.every((name) => namesNoWeb.includes(name)) &&
      stateNoWeb.json?.stats?.totalTools === 17 &&
      stateNoWeb.json?.builtinTools?.length === 9 &&
      callWebOff.json?.result?.isError === true &&
      /未找到工具/.test(callWebOff.json?.result?.content?.[0]?.text || ''),
    JSON.stringify({ names: namesNoWeb, stats: stateNoWeb.json?.stats, call: callWebOff.json?.result?.content?.[0]?.text }).slice(0, 420)
  )
  await api('PATCH', '/api/web-tools', { enabled: true })
  const toolsWebBack = await mcpRequest(gwKey, 'tools/list')
  check('重新启用内置联网工具后恢复 web_search / web_fetch', (toolsWebBack.json?.result?.tools || []).length === 19)

  const gwOff = await api('PATCH', '/api/mcp/gateway', { enabled: false })
  const offReq = await mcpRequest(gwKey, 'tools/list')
  check(
    '停用 MCP 聚合网关后 /mcp 返回 503 mcp_gateway_disabled',
    gwOff.status === 200 && gwOff.json?.enabled === false && offReq.status === 503 && offReq.json?.error === 'mcp_gateway_disabled',
    JSON.stringify({ status: offReq.status, body: offReq.json })
  )
  await api('PATCH', '/api/mcp/gateway', { enabled: true })

  const cleared = await api('DELETE', '/api/mcp/gateway/logs')
  const afterClear = await api('GET', '/api/mcp/gateway')
  check(
    '清空 MCP 日志并重置密钥统计',
    cleared.status === 200 && afterClear.json?.logs?.length === 0 && afterClear.json?.stats?.totalRequests === 0 && afterClear.json?.keys?.find((k) => k.id === gwKeyInfo.id)?.mcpRequestCount === 0,
    JSON.stringify({ stats: afterClear.json?.stats, key: afterClear.json?.keys?.find((k) => k.id === gwKeyInfo.id) })
  )
}

async function testMcp() {
  section('MCP 服务器')
  const templates = await api('GET', '/api/mcp/templates')
  check('GET /api/mcp/templates 返回模板', templates.status === 200 && templates.json?.templates?.some((t) => t.key === 'demo') && templates.json?.templates?.some((t) => t.key === 'filesystem'))

  const createdRes = await api('POST', '/api/mcp/servers', {
    name: `Smoke Demo MCP ${SUFFIX}`,
    transport: 'stdio',
    command: 'node',
    args: ['server/demo-mcp.mjs']
  })
  check('POST /api/mcp/servers 创建 stdio 服务器', createdRes.status === 201 && createdRes.json?.server?.id && createdRes.json?.server?.status === 'disconnected')
  const server = createdRes.json?.server
  if (server) created.mcp.push(server.id)

  const connectRes = await api('POST', `/api/mcp/servers/${server.id}/connect`)
  const connected = connectRes.json?.server
  check('POST /mcp/servers/:id/connect 启动并连接 stdio 进程', connectRes.status === 200 && connected?.status === 'connected', JSON.stringify(connected || connectRes.json).slice(0, 300))
  check('返回服务器信息与能力列表', connected?.serverInfo?.name === 'cherry-demo-mcp' && connected.tools.length === 4 && connected.resources.length === 2 && connected.prompts.length === 2, JSON.stringify({ info: connected?.serverInfo, tools: connected?.tools?.length, resources: connected?.resources?.length, prompts: connected?.prompts?.length }))

  const callEcho = await api('POST', `/api/mcp/servers/${server.id}/tools/call`, { name: 'echo', arguments: { text: '你好 MCP' } })
  check('调用工具 echo 返回正确内容', callEcho.status === 200 && callEcho.json?.result?.content?.[0]?.text === '回声：你好 MCP' && !callEcho.json?.result?.isError, JSON.stringify(callEcho.json).slice(0, 240))

  const callDice = await api('POST', `/api/mcp/servers/${server.id}/tools/call`, { name: 'roll_dice', arguments: { sides: 6, count: 3 } })
  check('调用工具 roll_dice 返回结构化内容', callDice.status === 200 && callDice.json?.result?.structuredContent?.rolls?.length === 3 && typeof callDice.json?.result?.structuredContent?.total === 'number')

  const badTool = await api('POST', `/api/mcp/servers/${server.id}/tools/call`, { name: 'nope', arguments: {} })
  check('调用不存在的工具返回 isError 或错误响应', (badTool.status === 200 && badTool.json?.result?.isError === true) || (badTool.status >= 400 && Boolean(badTool.json?.message)), JSON.stringify(badTool.json).slice(0, 200))

  const resource = await api('POST', `/api/mcp/servers/${server.id}/resources/read`, { uri: 'demo://about' })
  check('读取资源 demo://about', resource.status === 200 && resource.json?.result?.contents?.[0]?.text?.includes('演示 MCP 服务器'), JSON.stringify(resource.json).slice(0, 200))

  const prompt = await api('POST', `/api/mcp/servers/${server.id}/prompts/get`, { name: 'code_review', arguments: { language: 'TypeScript', code: 'const a = 1' } })
  check('获取 Prompt code_review', prompt.status === 200 && prompt.json?.result?.messages?.[0]?.content?.text?.includes('TypeScript'), JSON.stringify(prompt.json).slice(0, 200))

  const patched = await api('PATCH', `/api/mcp/servers/${server.id}`, { name: `Smoke Demo ${SUFFIX}` })
  check('PATCH /api/mcp/servers/:id 修改配置后断开连接', patched.status === 200 && patched.json?.server?.name === `Smoke Demo ${SUFFIX}` && patched.json?.server?.status === 'disconnected')

  const reconnect = await api('POST', `/api/mcp/servers/${server.id}/connect`)
  check('可重新连接', reconnect.status === 200 && reconnect.json?.server?.status === 'connected')

  const disconnect = await api('POST', `/api/mcp/servers/${server.id}/disconnect`)
  check('POST /mcp/servers/:id/disconnect 断开连接', disconnect.status === 200 && disconnect.json?.server?.status === 'disconnected' && disconnect.json?.server?.tools?.length === 0)

  const badConnect = await api('POST', '/api/mcp/servers', { name: 'Bad MCP', transport: 'stdio', command: 'definitely-not-a-real-command-xyz' })
  const badConn = await api('POST', `/api/mcp/servers/${badConnect.json?.server?.id}/connect`)
  if (badConnect.json?.server?.id) created.mcp.push(badConnect.json.server.id)
  check('启动失败时返回 error 状态与可读错误', badConn.status === 200 && badConn.json?.server?.status === 'error' && Boolean(badConn.json?.server?.error), JSON.stringify(badConn.json?.server?.error))

  const importRes = await api('POST', '/api/mcp/import', {
    json: JSON.stringify({
      mcpServers: {
        [`import-demo-${SUFFIX}`]: { command: 'node', args: ['server/demo-mcp.mjs'] },
        [`import-remote-${SUFFIX}`]: { type: 'sse', url: 'https://example.com/sse', headers: { Authorization: 'Bearer abc' } }
      }
    })
  })
  for (const item of importRes.json?.created || []) created.mcp.push(item.id)
  const imported = importRes.json?.created || []
  check('POST /api/mcp/import 导入 Cherry mcpServers JSON', importRes.status === 200 && imported.length === 2 && imported.find((s) => s.name.startsWith('import-remote'))?.transport === 'sse' && imported.find((s) => s.name.startsWith('import-remote'))?.headers?.Authorization === 'Bearer abc', JSON.stringify(importRes.json).slice(0, 300))

  const invalidImport = await api('POST', '/api/mcp/import', { json: '{bad json' })
  check('非法导入 JSON 返回 400', invalidImport.status === 400 && /JSON/.test(invalidImport.json?.message || ''))

  const list = await api('GET', '/api/mcp/servers')
  check('GET /api/mcp/servers 返回服务器列表', list.status === 200 && Array.isArray(list.json?.servers))
}

// ---------------------------------------------------------------------------
// Anthropic Messages compatibility (/v1/messages)
// ---------------------------------------------------------------------------

function collectAnthropicStream(text) {
  const events = []
  for (const raw of text.split(/\r?\n\r?\n/)) {
    let event = ''
    const dataLines = []
    for (const line of raw.replace(/\r/g, '').split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
    }
    if (!dataLines.length) continue
    try {
      const data = JSON.parse(dataLines.join('\n'))
      events.push({ event: event || data.type, data })
    } catch {
      // ignore malformed frames
    }
  }
  return events
}

function anthropicStreamText(events) {
  return events
    .filter((entry) => entry.event === 'content_block_delta' && entry.data?.delta?.type === 'text_delta')
    .map((entry) => entry.data.delta.text)
    .join('')
}

function summarizeAnthropicStream(events) {
  return {
    messageStart: events.find((entry) => entry.event === 'message_start')?.data?.message,
    blocks: events.filter((entry) => entry.event === 'content_block_start').map((entry) => entry.data),
    deltas: events.filter((entry) => entry.event === 'message_delta').map((entry) => entry.data),
    stops: events.filter((entry) => entry.event === 'message_stop'),
    errors: events.filter((entry) => entry.event === 'error').map((entry) => entry.data)
  }
}

async function testAnthropicMessages(key) {
  section('Anthropic Messages 兼容 · 鉴权与基础对话')
  const auth = { Authorization: `Bearer ${key}` }

  const noAuth = await api('POST', '/v1/messages', { model: 'mock-chat', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] })
  check(
    '未带密钥访问 /v1/messages 返回 Anthropic 风格 401',
    noAuth.status === 401 && noAuth.json?.type === 'error' && noAuth.json?.error?.type === 'authentication_error' && typeof noAuth.json?.error?.message === 'string',
    JSON.stringify(noAuth.json)
  )
  const badKey = await api('POST', '/v1/messages', { model: 'mock-chat', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }, { 'x-api-key': 'csw-not-a-real-key' })
  check('无效 x-api-key 返回 401 authentication_error', badKey.status === 401 && badKey.json?.type === 'error' && badKey.json?.error?.type === 'authentication_error', JSON.stringify(badKey.json))

  const badBody = await api('POST', '/v1/messages', { model: 'mock-chat', max_tokens: 32, messages: [] }, auth)
  check('空 messages 返回 Anthropic 400 invalid_request_error', badBody.status === 400 && badBody.json?.type === 'error' && badBody.json?.error?.type === 'invalid_request_error', JSON.stringify(badBody.json))

  const noModel = await api('POST', '/v1/messages', { max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }, auth)
  check('缺少 model 返回 400 与可读错误', noModel.status === 400 && /model/.test(noModel.json?.error?.message || ''), JSON.stringify(noModel.json))

  const unknown = await api('POST', '/v1/messages', { model: 'nope-model', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }, auth)
  check('未知模型返回 404 not_found_error（Anthropic 格式）', unknown.status === 404 && unknown.json?.error?.type === 'not_found_error', JSON.stringify(unknown.json))

  const anthModels = await api('GET', '/v1/models', undefined, { 'x-api-key': key, 'anthropic-version': '2023-06-01' })
  check(
    '带 anthropic-version 的 GET /v1/models 返回 Anthropic 分页结构',
    anthModels.status === 200 &&
      anthModels.json?.has_more === false &&
      Array.isArray(anthModels.json?.data) &&
      anthModels.json.data.some((m) => m.id === 'mock-chat' && m.type === 'model' && Boolean(m.display_name)) &&
      'first_id' in anthModels.json &&
      'last_id' in anthModels.json,
    JSON.stringify(anthModels.json).slice(0, 220)
  )

  const r1 = await api(
    'POST',
    '/v1/messages',
    {
      model: 'mock-chat',
      max_tokens: 64,
      system: [{ type: 'text', text: '你是助手' }],
      messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }]
    },
    { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
  )
  check(
    'x-api-key 鉴权 · OpenAI 上游 → Anthropic 非流式响应',
    r1.status === 200 &&
      r1.json?.type === 'message' &&
      r1.json?.role === 'assistant' &&
      r1.json?.model === 'mock-chat' &&
      /^msg_/.test(r1.json?.id || '') &&
      r1.json?.content?.[0]?.type === 'text' &&
      r1.json.content[0].text.includes('Mock 回复') &&
      r1.json?.stop_reason === 'end_turn' &&
      r1.json?.stop_sequence === null &&
      r1.json?.usage?.input_tokens === 8 &&
      r1.json?.usage?.output_tokens === 4,
    JSON.stringify(r1.json).slice(0, 420)
  )

  const s1 = await api('POST', '/v1/messages', { model: 'mock-chat', max_tokens: 64, stream: true, messages: [{ role: 'user', content: '流式' }] }, auth)
  const ev1 = collectAnthropicStream(s1.text)
  const sum1 = summarizeAnthropicStream(ev1)
  check(
    'OpenAI 上游 → Anthropic 流式事件序列（message_start / text deltas / message_delta / message_stop）',
    s1.status === 200 &&
      /text\/event-stream/.test(s1.headers.get('content-type') || '') &&
      ev1[0]?.event === 'message_start' &&
      anthropicStreamText(ev1) === 'Mock 流式回复' &&
      sum1.blocks[0]?.content_block?.type === 'text' &&
      sum1.deltas[0]?.delta?.stop_reason === 'end_turn' &&
      sum1.deltas[0]?.usage?.output_tokens === 3 &&
      sum1.deltas[0]?.usage?.input_tokens === 6 &&
      sum1.stops.length === 1 &&
      ev1[ev1.length - 1]?.event === 'message_stop',
    JSON.stringify(ev1).slice(0, 520)
  )

  const a1 = await api('POST', '/v1/messages', { model: 'claude-mock', max_tokens: 128, system: '你是助手', messages: [{ role: 'user', content: '你好' }] }, auth)
  check(
    'Anthropic 上游 → Anthropic 非流式响应（system、usage 与 stop_reason）',
    a1.status === 200 && a1.json?.content?.[0]?.text === 'Claude 回复：你好' && a1.json?.stop_reason === 'end_turn' && a1.json?.usage?.input_tokens === 9 && a1.json?.usage?.output_tokens === 6,
    JSON.stringify(a1.json).slice(0, 320)
  )

  const a2 = await api('POST', '/v1/messages', { model: 'claude-mock', max_tokens: 128, stream: true, messages: [{ role: 'user', content: '流式' }] }, auth)
  const ev3 = collectAnthropicStream(a2.text)
  const sum3 = summarizeAnthropicStream(ev3)
  check(
    'Anthropic 上游 → Anthropic 流式（文本、stop_reason 与 output/input tokens）',
    a2.status === 200 &&
      anthropicStreamText(ev3) === 'Claude 流式' &&
      sum3.messageStart?.model === 'claude-mock' &&
      sum3.deltas[0]?.delta?.stop_reason === 'end_turn' &&
      sum3.deltas[0]?.usage?.output_tokens === 5 &&
      sum3.deltas[0]?.usage?.input_tokens === 11 &&
      sum3.stops.length === 1,
    JSON.stringify(ev3).slice(0, 420)
  )

  const g1 = await api('POST', '/v1/messages', { model: 'gemini-mock', max_tokens: 64, stream: true, messages: [{ role: 'user', content: '流式' }] }, auth)
  const ev4 = collectAnthropicStream(g1.text)
  const sum4 = summarizeAnthropicStream(ev4)
  check(
    'Gemini 上游 → Anthropic 流式',
    g1.status === 200 && anthropicStreamText(ev4) === 'Gemini 流式' && sum4.deltas[0]?.delta?.stop_reason === 'end_turn' && sum4.deltas[0]?.usage?.output_tokens === 2 && sum4.deltas[0]?.usage?.input_tokens === 4 && sum4.stops.length === 1,
    JSON.stringify(ev4).slice(0, 420)
  )

  const img = await api(
    'POST',
    '/v1/messages',
    {
      model: 'gemini-mock',
      max_tokens: 32,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
            { type: 'text', text: '这张图是什么' }
          ]
        }
      ]
    },
    auth
  )
  check(
    '图片 + 文本内容块可转换并通过 Gemini 上游返回 Anthropic 响应',
    img.status === 200 && img.json?.content?.[0]?.text === 'Gemini 回复' && img.json?.usage?.input_tokens === 7 && img.json?.usage?.output_tokens === 3,
    JSON.stringify(img.json).slice(0, 320)
  )

  section('Anthropic Messages 兼容 · 工具调用与 count_tokens')
  const toolBase = {
    model: 'mock-chat',
    max_tokens: 128,
    tools: [{ name: 'get_weather', description: '查询指定城市天气', input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }],
    tool_choice: { type: 'auto' },
    messages: [{ role: 'user', content: 'use-tool' }]
  }
  const t1 = await api('POST', '/v1/messages', toolBase, auth)
  const toolBlock = t1.json?.content?.find((block) => block.type === 'tool_use')
  check(
    '工具调用 · 非流式 OpenAI 上游 → tool_use 内容块与 stop_reason=tool_use',
    t1.status === 200 && toolBlock?.id === 'call_mock_1' && toolBlock?.name === 'get_weather' && toolBlock?.input?.city === '上海' && t1.json?.stop_reason === 'tool_use' && t1.json?.usage?.input_tokens === 10 && t1.json?.usage?.output_tokens === 5,
    JSON.stringify(t1.json).slice(0, 440)
  )

  const t2 = await api('POST', '/v1/messages', { ...toolBase, stream: true }, auth)
  const ev2 = collectAnthropicStream(t2.text)
  const sum2 = summarizeAnthropicStream(ev2)
  const toolStart = sum2.blocks.find((block) => block.content_block?.type === 'tool_use')
  const toolJson = ev2
    .filter((entry) => entry.event === 'content_block_delta' && entry.data?.delta?.type === 'input_json_delta')
    .map((entry) => entry.data.delta.partial_json)
    .join('')
  let toolArgs = null
  try {
    toolArgs = JSON.parse(toolJson)
  } catch {
    toolArgs = null
  }
  check(
    '工具调用 · 流式 OpenAI 上游 → tool_use 块 + input_json_delta + stop_reason=tool_use',
    t2.status === 200 &&
      toolStart?.content_block?.id === 'call_mock_1' &&
      toolStart?.content_block?.name === 'get_weather' &&
      toolArgs?.city === '上海' &&
      sum2.deltas[0]?.delta?.stop_reason === 'tool_use' &&
      sum2.deltas[0]?.usage?.output_tokens === 5 &&
      sum2.deltas[0]?.usage?.input_tokens === 10 &&
      sum2.stops.length === 1 &&
      sum2.blocks.filter((block) => block.content_block?.type === 'text').length === 0,
    JSON.stringify({ ev2, toolJson }).slice(0, 560)
  )

  const t3 = await api(
    'POST',
    '/v1/messages',
    {
      model: 'mock-chat',
      max_tokens: 64,
      messages: [
        { role: 'user', content: 'use-tool' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: '我来查询。' },
            { type: 'tool_use', id: 'call_mock_1', name: 'get_weather', input: { city: '上海' } }
          ]
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_mock_1', content: [{ type: 'text', text: '{"temp":26}' }] },
            { type: 'text', text: '请总结' }
          ]
        }
      ]
    },
    auth
  )
  check(
    'assistant tool_use 与 user tool_result 多轮历史可正常转换',
    t3.status === 200 && t3.json?.type === 'message' && t3.json?.content?.[0]?.type === 'text' && t3.json.content[0].text.includes('Mock 回复'),
    JSON.stringify(t3.json).slice(0, 320)
  )

  const ct = await api(
    'POST',
    '/v1/messages/count_tokens',
    {
      model: 'mock-chat',
      system: '你是助手',
      messages: [{ role: 'user', content: '你好，请介绍一下你自己' }],
      tools: [{ name: 'get_weather', description: '查询天气', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }]
    },
    auth
  )
  check('POST /v1/messages/count_tokens 返回本地估算的 input_tokens', ct.status === 200 && Number.isInteger(ct.json?.input_tokens) && ct.json.input_tokens > 10, JSON.stringify(ct.json))
  const ctNoAuth = await api('POST', '/v1/messages/count_tokens', { messages: [{ role: 'user', content: 'x' }] })
  check('count_tokens 未鉴权返回 401 Anthropic 错误', ctNoAuth.status === 401 && ctNoAuth.json?.error?.type === 'authentication_error', JSON.stringify(ctNoAuth.json))
  const ctBad = await api('POST', '/v1/messages/count_tokens', { messages: [] }, auth)
  check('count_tokens 空 messages 返回 400', ctBad.status === 400 && ctBad.json?.error?.type === 'invalid_request_error', JSON.stringify(ctBad.json))

  section('Anthropic Messages 兼容 · 日志')
  const gw = await api('GET', '/api/gateway')
  const anthropicLogs = (gw.json?.logs || []).filter((log) => log.api === 'anthropic')
  check(
    'Anthropic 请求写入网关日志并标注 api=anthropic',
    anthropicLogs.length >= 9 &&
      anthropicLogs.some((log) => !log.stream && log.status === 'success' && log.modelResolved === 'mock-chat' && log.promptTokens === 8 && log.completionTokens === 4 && log.preview) &&
      anthropicLogs.some((log) => log.stream && log.status === 'success' && log.modelResolved === 'mock-chat' && log.totalTokens === 9) &&
      anthropicLogs.some((log) => log.status === 'error' && log.httpStatus === 404),
    JSON.stringify(anthropicLogs.slice(0, 3).map((log) => [log.modelResolved, log.stream, log.status, log.httpStatus, log.totalTokens]))
  )
}

// ---------------------------------------------------------------------------
// Embeddings API + knowledge base
// ---------------------------------------------------------------------------

async function testKnowledge(key, openaiProvider) {
  section('Embeddings 接口与知识库')
  const auth = { Authorization: `Bearer ${key}` }

  const addModel = await api('POST', `/api/providers/${openaiProvider.id}/models`, { models: [{ id: 'mock-embed', name: 'Mock Embedding' }], source: 'manual' })
  check(
    '为 OpenAI 兼容供应商添加 Embedding 模型',
    addModel.status === 200 && addModel.json?.provider?.models?.some((m) => m.id === 'mock-embed'),
    JSON.stringify(addModel.json).slice(0, 160)
  )

  const expectedEmbedQualified = `${openaiProvider.id}:mock-embed`
  const st0 = await api('GET', '/api/knowledge')
  created.knowledge.prevEmbeddingModel = st0.json?.embeddingModel ?? ''
  check(
    'GET /api/knowledge 返回初始状态并自动发现名称含 embed 的对外显示模型',
    st0.status === 200 &&
      st0.json?.enabled === true &&
      Array.isArray(st0.json?.bases) &&
      st0.json.bases.length === 0 &&
      st0.json?.embeddingModels?.some((m) => m.id === 'mock-embed' && m.qualified === expectedEmbedQualified) &&
      st0.json?.embeddingModel === expectedEmbedQualified &&
      st0.json?.embeddingModelAvailable === true,
    JSON.stringify({ model: st0.json?.embeddingModel, options: st0.json?.embeddingModels?.map((m) => m.qualified) })
  )
  check(
    'Embedding 模型候选排除 Anthropic 协议供应商',
    !(st0.json?.embeddingModels || []).some((m) => m.protocol === 'anthropic'),
    JSON.stringify(st0.json?.embeddingModels?.map((m) => [m.qualified, m.protocol]))
  )

  const embNoAuth = await api('POST', '/v1/embeddings', { model: 'mock-embed', input: 'hello' })
  check('未带网关密钥访问 /v1/embeddings 返回 401', embNoAuth.status === 401 && embNoAuth.json?.error?.code === 'invalid_api_key', JSON.stringify(embNoAuth.json).slice(0, 160))
  const emb = await api('POST', '/v1/embeddings', { model: 'mock-embed', input: ['苹果 手机 发布会', '红烧肉 做法'] }, auth)
  check(
    'POST /v1/embeddings 支持批量输入并返回 OpenAI 兼容结构',
    emb.status === 200 &&
      emb.json?.object === 'list' &&
      emb.json?.model === 'mock-embed' &&
      emb.json?.data?.length === 2 &&
      emb.json.data[0].object === 'embedding' &&
      emb.json.data[0].index === 0 &&
      Array.isArray(emb.json.data[0].embedding) &&
      emb.json.data[0].embedding.length === 128 &&
      emb.json.data[1].index === 1 &&
      emb.json?.usage?.total_tokens > 0,
    JSON.stringify(emb.json).slice(0, 260)
  )
  const embSingle = await api('POST', '/v1/embeddings', { model: 'mock-embed', input: 'single input' }, auth)
  check(
    '嵌入接口支持单个字符串输入',
    embSingle.status === 200 && embSingle.json?.data?.length === 1 && embSingle.json.data[0].embedding.length === 128,
    JSON.stringify(embSingle.json).slice(0, 200)
  )
  const embHidden = await api('POST', '/v1/embeddings', { model: `${openaiProvider.id}:mock-unexposed`, input: 'hidden ref' }, auth)
  check(
    '未开启对外显示的模型不能调用 Embeddings（404）',
    embHidden.status === 404 && embHidden.json?.error?.code === 'model_not_found',
    JSON.stringify(embHidden.json).slice(0, 200)
  )
  const vecA = emb.json?.data?.[0]?.embedding || []
  const vecB = emb.json?.data?.[1]?.embedding || []
  const cross = vecA.reduce((sum, value, index) => sum + value * (vecB[index] || 0), 0)
  check('不同主题文本的向量互不相似（点积接近 0）', Math.abs(cross) < 0.5, `dot=${cross}`)
  const embBad = await api('POST', '/v1/embeddings', { model: 'mock-embed', input: [] }, auth)
  check('空 input 返回 400 invalid_request', embBad.status === 400 && embBad.json?.error?.type === 'invalid_request_error', JSON.stringify(embBad.json).slice(0, 160))
  const embAnthropic = await api('POST', '/v1/embeddings', { model: 'claude-mock', input: ['hello'] }, auth)
  check(
    'Anthropic 协议模型调用 Embeddings 返回 400 与可读错误',
    embAnthropic.status === 400 && /Anthropic 协议不支持 Embeddings/.test(embAnthropic.json?.error?.message || ''),
    JSON.stringify(embAnthropic.json).slice(0, 220)
  )
  const embFail = await api('POST', '/v1/embeddings', { model: 'mock-embed', input: ['embed-fail'] }, auth)
  check('上游 Embedding 失败时返回错误响应', embFail.status >= 500 && Boolean(embFail.json?.error?.message), JSON.stringify(embFail.json).slice(0, 200))

  const kbBad = await api('POST', '/api/knowledge/bases', { name: '   ' })
  check('知识库名称为空返回 400', kbBad.status === 400, JSON.stringify(kbBad.json))
  const kb1 = await api('POST', '/api/knowledge/bases', { name: `水果知识库 ${SUFFIX}`, description: '关于水果与手机发布的内容' })
  const kb2 = await api('POST', '/api/knowledge/bases', { name: `菜谱知识库 ${SUFFIX}` })
  const base1 = kb1.json?.bases?.find((b) => b.name === `水果知识库 ${SUFFIX}`)
  const base2 = kb2.json?.bases?.find((b) => b.name === `菜谱知识库 ${SUFFIX}`)
  if (base1) created.knowledgeBases.push(base1.id)
  if (base2) created.knowledgeBases.push(base2.id)
  check('POST /api/knowledge/bases 创建知识库', kb1.status === 201 && Boolean(base1?.id) && kb2.status === 201 && Boolean(base2?.id), JSON.stringify(kb1.json).slice(0, 200))
  const kbDup = await api('POST', '/api/knowledge/bases', { name: `水果知识库 ${SUFFIX}` })
  check('同名知识库返回 409 already_exists', kbDup.status === 409 && kbDup.json?.error === 'already_exists', JSON.stringify(kbDup.json))
  const kbPatch = await api('PATCH', `/api/knowledge/bases/${base2.id}`, { name: `菜谱知识库 ${SUFFIX}（改名）`, description: '红烧肉与家常菜' })
  check(
    'PATCH /api/knowledge/bases/:id 更新名称与描述',
    kbPatch.status === 200 && kbPatch.json?.bases?.find((b) => b.id === base2.id)?.name === `菜谱知识库 ${SUFFIX}（改名）`,
    JSON.stringify(kbPatch.json).slice(0, 160)
  )

  const addDoc1 = await api('POST', `/api/knowledge/bases/${base1.id}/documents`, {
    title: '苹果手机发布',
    content: '苹果公司今天发布了新一代手机，发布会介绍了手机的新功能与售价。',
    sourceName: 'apple.txt'
  })
  check(
    'POST documents：切分、向量化并保存文档',
    addDoc1.status === 201 &&
      addDoc1.json?.document?.chunkCount === 1 &&
      addDoc1.json?.document?.title === '苹果手机发布' &&
      addDoc1.json?.state?.totalChunks === 1 &&
      addDoc1.json?.state?.bases?.find((b) => b.id === base1.id)?.documentCount === 1,
    JSON.stringify(addDoc1.json).slice(0, 280)
  )

  const longContent = Array.from(
    { length: 24 },
    (_, index) => `第${index + 1}段：红烧肉的做法需要准备五花肉、冰糖、生抽和老抽，并加入姜片与料酒，小火慢炖一小时，使肉质软糯入味。`
  ).join('\n\n')
  const addDoc2 = await api('POST', `/api/knowledge/bases/${base2.id}/documents`, {
    title: '红烧肉长文',
    content: longContent,
    sourceName: 'recipe.md'
  })
  const doc2Info = addDoc2.json?.document
  check(
    '长文档按段落边界滑动切分为多个切片',
    addDoc2.status === 201 &&
      doc2Info?.chunkCount >= 2 &&
      doc2Info?.chunkCount <= 6 &&
      addDoc2.json?.state?.documents?.some((doc) => doc.id === doc2Info.id && doc.sourceName === 'recipe.md') &&
      addDoc2.json?.state?.totalChunks === 1 + doc2Info.chunkCount,
    JSON.stringify({ chunks: doc2Info?.chunkCount, chars: doc2Info?.chars })
  )
  const emptyDoc = await api('POST', `/api/knowledge/bases/${base1.id}/documents`, { title: '空文档', content: '   ' })
  check('空文档内容返回 400 invalid_input', emptyDoc.status === 400 && emptyDoc.json?.error === 'invalid_input', JSON.stringify(emptyDoc.json).slice(0, 160))

  const docFail = await api('POST', `/api/knowledge/bases/${base1.id}/documents`, { title: '失败文档', content: '苹果 embed-fail' })
  check('上游 Embedding 失败时不落库并返回错误', docFail.status >= 500 && (await api('GET', '/api/knowledge')).json?.totalChunks === 1 + doc2Info.chunkCount, JSON.stringify(docFail.json).slice(0, 200))

  const locked = await api('PATCH', '/api/knowledge', { embeddingModel: '' })
  check('已有切片时更换 Embedding 模型返回 409 embedding_model_locked', locked.status === 409 && locked.json?.error === 'embedding_model_locked', JSON.stringify(locked.json).slice(0, 200))

  const search1 = await api('POST', '/api/knowledge/search', { query: '苹果手机发布了什么新功能', baseId: base1.id, topK: 3 })
  const hit1 = search1.json?.hits?.[0]
  check(
    'POST /api/knowledge/search 在指定知识库内语义检索命中相关文档',
    search1.status === 200 &&
      search1.json?.hits?.length === 1 &&
      hit1?.documentId === addDoc1.json?.document?.id &&
      hit1?.title === '苹果手机发布' &&
      hit1?.baseName === `水果知识库 ${SUFFIX}` &&
      hit1?.score > 0.3 &&
      hit1?.text?.includes('苹果公司今天发布了新一代手机'),
    JSON.stringify(search1.json).slice(0, 360)
  )
  const searchAll = await api('POST', '/api/knowledge/search', { query: '红烧肉的做法', topK: 5 })
  const hitsAll = searchAll.json?.hits || []
  const recipeHit = hitsAll.find((h) => h.baseId === base2.id)
  check(
    '跨知识库检索按相似度排序并返回知识库 / 文档来源',
    searchAll.status === 200 && hitsAll.length >= 3 && Boolean(recipeHit) && recipeHit.title === '红烧肉长文' && hitsAll[0]?.baseId === base2.id && hitsAll[0]?.score >= recipeHit.score,
    JSON.stringify(hitsAll.map((h) => [h.title, h.baseId === base2.id, h.score]))
  )
  const searchTop1 = await api('POST', '/api/knowledge/search', { query: '红烧肉', topK: 1 })
  check('topK 限制返回数量', searchTop1.status === 200 && searchTop1.json?.hits?.length === 1, JSON.stringify(searchTop1.json).slice(0, 160))
  const searchBlank = await api('POST', '/api/knowledge/search', { query: '   ' })
  check('空检索词返回 400', searchBlank.status === 400, JSON.stringify(searchBlank.json))
  const searchMissingBase = await api('POST', '/api/knowledge/search', { query: 'x', baseId: 'kb_missing' })
  check('不存在的 baseId 返回 404', searchMissingBase.status === 404, JSON.stringify(searchMissingBase.json))

  const gwAfter = await api('GET', '/api/gateway')
  const embLogs = (gwAfter.json?.logs || []).filter(
    (log) => log.modelResolved === 'mock-embed' && (log.preview === undefined || (typeof log.preview === 'string' && log.preview.startsWith('Embeddings ×')))
  )
  check(
    'Embeddings 调用写入 /v1 网关日志（api=openai、token、预览与失败记录）',
    embLogs.some((log) => log.status === 'success' && log.api === 'openai' && log.modelResolved === 'mock-embed' && log.preview === 'Embeddings × 2' && log.totalTokens > 0) &&
      embLogs.some((log) => log.status === 'error'),
    JSON.stringify(embLogs.slice(0, 2).map((log) => [log.status, log.api, log.modelResolved, log.totalTokens, log.preview]))
  )

  section('内置知识库工具（MCP）')
  const gwTools = await mcpRequest(key, 'tools/list')
  const gwToolNames = (gwTools.json?.result?.tools || []).map((t) => t.name)
  check(
    '存在知识库且启用时，聚合网关暴露 knowledge_list 与 knowledge_search',
    gwTools.status === 200 && gwToolNames.includes('knowledge_list') && gwToolNames.includes('knowledge_search') && gwToolNames.includes('web_search'),
    JSON.stringify(gwToolNames.slice(0, 8))
  )
  const gwState = await api('GET', '/api/mcp/gateway')
  check(
    'MCP 网关状态 builtinTools 包含知识库工具',
    gwState.json?.builtinTools?.includes('knowledge_list') && gwState.json?.builtinTools?.includes('knowledge_search'),
    JSON.stringify(gwState.json?.builtinTools)
  )

  const kList = await mcpRequest(key, 'tools/call', { name: 'knowledge_list', arguments: {} })
  const listedBases = kList.json?.result?.structuredContent?.bases || []
  check(
    'knowledge_list 返回知识库列表、文档 / 切片数量与 Embedding 模型',
    kList.status === 200 &&
      !kList.json?.result?.isError &&
      listedBases.length === 2 &&
      listedBases.some((b) => b.id === base1.id && b.name === `水果知识库 ${SUFFIX}` && b.documentCount === 1 && b.chunkCount === 1) &&
      kList.json?.result?.structuredContent?.embeddingModelAvailable === true &&
      kList.json?.result?.content?.[0]?.text?.includes(`水果知识库 ${SUFFIX}`),
    JSON.stringify(kList.json).slice(0, 360)
  )
  const kSearch = await mcpRequest(key, 'tools/call', { name: 'knowledge_search', arguments: { query: '苹果手机发布了什么新功能', top_k: 3 } })
  const kHits = kSearch.json?.result?.structuredContent?.results || []
  check(
    'knowledge_search 跨知识库检索命中「苹果手机发布」',
    kSearch.status === 200 && !kSearch.json?.result?.isError && kHits.length >= 1 && kHits[0]?.title === '苹果手机发布' && kHits[0]?.score > 0.3 && kSearch.json?.result?.content?.[0]?.text?.includes('苹果手机发布'),
    JSON.stringify(kSearch.json).slice(0, 360)
  )
  const kScoped = await mcpRequest(key, 'tools/call', { name: 'knowledge_search', arguments: { query: '红烧肉的做法', base_id: base2.id, top_k: 2 } })
  const kScopedHits = kScoped.json?.result?.structuredContent?.results || []
  check(
    'knowledge_search 支持 base_id 限定知识库（使用改名后的名称）',
    kScoped.status === 200 && !kScoped.json?.result?.isError && kScopedHits.length >= 1 && kScopedHits.every((hit) => hit.baseId === base2.id) && kScopedHits[0]?.baseName === `菜谱知识库 ${SUFFIX}（改名）`,
    JSON.stringify(kScoped.json).slice(0, 300)
  )
  const kMissing = await mcpRequest(key, 'tools/call', { name: 'knowledge_search', arguments: { query: '   ' } })
  check('knowledge_search 缺少 query 返回 isError', kMissing.status === 200 && kMissing.json?.result?.isError === true && /缺少参数 query/.test(kMissing.json?.result?.content?.[0]?.text || ''), JSON.stringify(kMissing.json).slice(0, 240))

  const gwLogs2 = await api('GET', '/api/mcp/gateway')
  const kLogs = (gwLogs2.json?.logs || []).filter((log) => log.serverId === 'builtin:knowledge')
  check(
    '知识库工具调用写入聚合网关日志（来源「内置知识库」）',
    kLogs.some((log) => log.target === 'knowledge_list' && log.status === 'success' && log.serverName === '内置知识库') &&
      kLogs.some((log) => log.target === 'knowledge_search' && log.status === 'success') &&
      kLogs.some((log) => log.target === 'knowledge_search' && log.status === 'error'),
    JSON.stringify(kLogs.slice(0, 3).map((log) => [log.target, log.status, log.serverId]))
  )

  const delDoc = await api('DELETE', `/api/knowledge/documents/${doc2Info.id}`)
  check(
    'DELETE /api/knowledge/documents/:id 删除文档及其切片',
    delDoc.status === 200 &&
      !delDoc.json?.documents?.some((doc) => doc.id === doc2Info.id) &&
      delDoc.json?.bases?.find((b) => b.id === base2.id)?.chunkCount === 0 &&
      delDoc.json?.bases?.find((b) => b.id === base2.id)?.documentCount === 0 &&
      delDoc.json?.totalChunks === 1,
    JSON.stringify(delDoc.json).slice(0, 240)
  )
  const delBase = await api('DELETE', `/api/knowledge/bases/${base1.id}`)
  created.knowledgeBases = created.knowledgeBases.filter((id) => id !== base1.id)
  check(
    'DELETE /api/knowledge/bases/:id 删除知识库及其文档与切片',
    delBase.status === 200 && !delBase.json?.bases?.some((b) => b.id === base1.id) && !delBase.json?.documents?.some((doc) => doc.baseId === base1.id) && delBase.json?.totalChunks === 0,
    JSON.stringify(delBase.json).slice(0, 240)
  )
  const toolsAfterDelete = await mcpRequest(key, 'tools/list')
  const namesAfterDelete = (toolsAfterDelete.json?.result?.tools || []).map((t) => t.name)
  check(
    '仍有知识库时 knowledge_* 工具继续暴露；全部删除后才消失',
    namesAfterDelete.includes('knowledge_list') && namesAfterDelete.includes('knowledge_search'),
    JSON.stringify(namesAfterDelete.slice(0, 8))
  )
}

// ---------------------------------------------------------------------------
// Long-term memory service
// ---------------------------------------------------------------------------

async function testMemory(key) {
  section('长期记忆服务（内置 memory_* 工具）')
  const st0 = await api('GET', '/api/memory')
  const kState = await api('GET', '/api/knowledge')
  check(
    'GET /api/memory 返回初始状态、共享 Embedding 模型与工具暴露状态',
    st0.status === 200 &&
      st0.json?.enabled === true &&
      st0.json?.total === 0 &&
      Array.isArray(st0.json?.namespaces) &&
      Array.isArray(st0.json?.records) &&
      st0.json?.embeddingModel === kState.json?.embeddingModel &&
      st0.json?.embeddingModelAvailable === true &&
      st0.json?.toolsExposed === true,
    JSON.stringify(st0.json).slice(0, 260)
  )

  const MEMORY_TOOLS = ['memory_add', 'memory_search', 'memory_list', 'memory_delete']
  const toolsRes = await mcpRequest(key, 'tools/list')
  const toolNames = (toolsRes.json?.result?.tools || []).map((t) => t.name)
  check('聚合网关暴露 memory_add / memory_search / memory_list / memory_delete', MEMORY_TOOLS.every((name) => toolNames.includes(name)), JSON.stringify(toolNames.slice(0, 12)))

  const add1 = await mcpRequest(key, 'tools/call', {
    name: 'memory_add',
    arguments: { content: '用户偏好：回答尽量简洁，先给结论再给理由。', namespace: 'agent-a', tags: ['preference', 'style'] }
  })
  const m1 = add1.json?.result?.structuredContent?.record
  if (m1?.id) created.memory.ids.push(m1.id)
  check(
    'memory_add 添加记忆并返回记录（命名空间 / 标签 / ID，不含向量）',
    add1.status === 200 &&
      !add1.json?.result?.isError &&
      /^mem_/.test(m1?.id || '') &&
      m1?.namespace === 'agent-a' &&
      m1?.tags?.join(',') === 'preference,style' &&
      m1?.content?.includes('先给结论') &&
      !('embedding' in (m1 || {})) &&
      /已记住/.test(add1.json?.result?.content?.[0]?.text || ''),
    JSON.stringify(add1.json).slice(0, 340)
  )
  const add2 = await mcpRequest(key, 'tools/call', {
    name: 'memory_add',
    arguments: { content: '项目约定：所有模型接口都使用 /v1 前缀，并使用 Bearer 网关密钥鉴权。', namespace: 'agent-b', tags: ['project'] }
  })
  const m2 = add2.json?.result?.structuredContent?.record
  if (m2?.id) created.memory.ids.push(m2.id)
  const add3 = await mcpRequest(key, 'tools/call', {
    name: 'memory_add',
    arguments: { content: '用户喜欢喝乌龙茶，尤其是铁观音。', namespace: 'agent-a', tags: ['preference'] }
  })
  const m3 = add3.json?.result?.structuredContent?.record
  if (m3?.id) created.memory.ids.push(m3.id)
  check('memory_add 可写入多个命名空间', Boolean(m2?.id) && m2?.namespace === 'agent-b' && Boolean(m3?.id) && m3?.namespace === 'agent-a', JSON.stringify({ m2, m3 }).slice(0, 260))

  const addEmpty = await mcpRequest(key, 'tools/call', { name: 'memory_add', arguments: { content: '   ' } })
  check('memory_add 空内容返回 isError', addEmpty.status === 200 && addEmpty.json?.result?.isError === true && /不能为空/.test(addEmpty.json?.result?.content?.[0]?.text || ''), JSON.stringify(addEmpty.json).slice(0, 220))

  const searchCross = await mcpRequest(key, 'tools/call', { name: 'memory_search', arguments: { query: '接口鉴权和网关密钥是怎么约定的', top_k: 3 } })
  const crossHits = searchCross.json?.result?.structuredContent?.results || []
  check(
    'memory_search 不带 namespace 时跨全部命名空间检索，命中项目约定记忆',
    searchCross.status === 200 && !searchCross.json?.result?.isError && crossHits.length === 3 && crossHits[0]?.id === m2?.id && crossHits[0]?.namespace === 'agent-b' && crossHits[0]?.score > 0.3 && crossHits.some((h) => h.namespace === 'agent-a'),
    JSON.stringify(crossHits.map((h) => [h.id === m2?.id, h.namespace, h.score]))
  )
  const searchScoped = await mcpRequest(key, 'tools/call', { name: 'memory_search', arguments: { query: '用户喜欢喝什么茶', namespace: 'agent-a', top_k: 3 } })
  const scopedHits = searchScoped.json?.result?.structuredContent?.results || []
  check(
    'memory_search 支持 namespace 限定并命中相关记忆',
    searchScoped.status === 200 && scopedHits.length >= 1 && scopedHits.every((h) => h.namespace === 'agent-a') && scopedHits[0]?.id === m3?.id && scopedHits[0]?.score > 0.3,
    JSON.stringify(scopedHits.map((h) => [h.id === m3?.id, h.namespace, h.score]))
  )

  const listA = await mcpRequest(key, 'tools/call', { name: 'memory_list', arguments: { namespace: 'agent-a' } })
  const listResult = listA.json?.result?.structuredContent
  check(
    'memory_list 按命名空间列出记忆（倒序、不含向量、带总数）',
    listA.status === 200 &&
      !listA.json?.result?.isError &&
      listResult?.total === 2 &&
      listResult?.memories?.length === 2 &&
      listResult.memories.every((r) => r.namespace === 'agent-a' && !('embedding' in r)) &&
      listA.json?.result?.content?.[0]?.text?.includes('用户喜欢喝乌龙茶'),
    JSON.stringify(listResult).slice(0, 300)
  )

  const update1 = await mcpRequest(key, 'tools/call', {
    name: 'memory_add',
    arguments: { id: m1?.id, content: '用户偏好：回答简洁，先给结论再给理由，并使用中文。', tags: ['preference'] }
  })
  const m1Updated = update1.json?.result?.structuredContent?.record
  check(
    'memory_add 传入 id 时原地更新内容并重算向量（保留命名空间）',
    update1.status === 200 && !update1.json?.result?.isError && m1Updated?.id === m1?.id && m1Updated?.namespace === 'agent-a' && m1Updated?.content?.includes('使用中文') && m1Updated?.tags?.join(',') === 'preference' && m1Updated?.updatedAt >= m1?.updatedAt,
    JSON.stringify(update1.json).slice(0, 320)
  )
  const searchUpdated = await mcpRequest(key, 'tools/call', { name: 'memory_search', arguments: { query: '回答风格偏好，中文，简洁，先结论', namespace: 'agent-a', top_k: 2 } })
  const updatedHits = searchUpdated.json?.result?.structuredContent?.results || []
  check('更新后的记忆可被语义检索命中', updatedHits[0]?.id === m1?.id && updatedHits[0]?.content?.includes('使用中文'), JSON.stringify(updatedHits.map((h) => [h.id === m1?.id, h.score])))

  const adminState = await api('GET', '/api/memory')
  const nsA = adminState.json?.namespaces?.find((n) => n.namespace === 'agent-a')
  const nsB = adminState.json?.namespaces?.find((n) => n.namespace === 'agent-b')
  check(
    'GET /api/memory 汇总命名空间计数且记录视图不泄露向量',
    adminState.status === 200 && adminState.json?.total === 3 && nsA?.count === 2 && nsB?.count === 1 && (adminState.json?.records || []).every((r) => !('embedding' in r)),
    JSON.stringify({ total: adminState.json?.total, namespaces: adminState.json?.namespaces }).slice(0, 260)
  )

  const adminAdd = await api('POST', '/api/memory/records', { content: '管理员手动添加的记忆：每周五下午三点发布版本。', namespace: 'ops', tags: ['ops'] })
  const opsRecord = adminAdd.json?.record
  if (opsRecord?.id) created.memory.ids.push(opsRecord.id)
  check('POST /api/memory/records 管理端添加记忆', adminAdd.status === 201 && Boolean(opsRecord?.id) && adminAdd.json?.state?.total === 4 && opsRecord?.namespace === 'ops' && !('embedding' in (opsRecord || {})), JSON.stringify(adminAdd.json).slice(0, 260))
  const adminSearch = await api('POST', '/api/memory/search', { query: '什么时候发布新版本', namespace: 'ops', topK: 3 })
  check(
    'POST /api/memory/search 管理端检索命中 ops 记忆',
    adminSearch.status === 200 && adminSearch.json?.hits?.length === 1 && adminSearch.json.hits[0]?.id === opsRecord?.id && adminSearch.json.hits[0]?.score > 0.25,
    JSON.stringify(adminSearch.json).slice(0, 260)
  )

  const del3 = await mcpRequest(key, 'tools/call', { name: 'memory_delete', arguments: { id: m3?.id } })
  const listAfterDelete = await mcpRequest(key, 'tools/call', { name: 'memory_list', arguments: { namespace: 'agent-a' } })
  const searchAfterDelete = await mcpRequest(key, 'tools/call', { name: 'memory_search', arguments: { query: '乌龙茶', namespace: 'agent-a' } })
  check(
    'memory_delete 删除指定记忆（剩余计数与检索结果同步更新）',
    del3.status === 200 && !del3.json?.result?.isError && del3.json?.result?.structuredContent?.deleted === true && del3.json?.result?.structuredContent?.remaining === 3 && listAfterDelete.json?.result?.structuredContent?.total === 1 && !(searchAfterDelete.json?.result?.structuredContent?.results || []).some((h) => h.id === m3?.id),
    JSON.stringify({ del: del3.json?.result?.structuredContent, list: listAfterDelete.json?.result?.structuredContent?.total }).slice(0, 240)
  )
  const delMissing = await mcpRequest(key, 'tools/call', { name: 'memory_delete', arguments: { id: 'mem_does_not_exist' } })
  check('memory_delete 不存在的 ID 返回 isError', delMissing.status === 200 && delMissing.json?.result?.isError === true && /记忆不存在/.test(delMissing.json?.result?.content?.[0]?.text || ''), JSON.stringify(delMissing.json).slice(0, 220))

  const logs = await api('GET', '/api/mcp/gateway')
  const memLogs = (logs.json?.logs || []).filter((log) => log.serverId === 'builtin:memory')
  check(
    '记忆工具调用写入聚合网关日志（来源「内置记忆」，含成功与失败）',
    memLogs.some((l) => l.target === 'memory_add' && l.status === 'success' && l.serverName === '内置记忆') &&
      memLogs.some((l) => l.target === 'memory_search' && l.status === 'success') &&
      memLogs.some((l) => l.target === 'memory_list' && l.status === 'success') &&
      memLogs.some((l) => l.target === 'memory_delete' && l.status === 'success') &&
      memLogs.some((l) => l.target === 'memory_delete' && l.status === 'error'),
    JSON.stringify(memLogs.slice(0, 4).map((l) => [l.target, l.status]))
  )

  const off = await api('PATCH', '/api/memory', { enabled: false })
  const toolsOff = await mcpRequest(key, 'tools/list')
  const namesOff = (toolsOff.json?.result?.tools || []).map((t) => t.name)
  const listOff = await mcpRequest(key, 'tools/call', { name: 'memory_list', arguments: {} })
  check(
    '停用记忆服务后不再暴露 memory_* 工具且调用返回未找到工具',
    off.status === 200 &&
      off.json?.enabled === false &&
      off.json?.toolsExposed === false &&
      !namesOff.some((name) => MEMORY_TOOLS.includes(name)) &&
      namesOff.includes('web_search') &&
      listOff.json?.result?.isError === true &&
      /未找到工具/.test(listOff.json?.result?.content?.[0]?.text || ''),
    JSON.stringify({ off: off.json?.enabled, names: namesOff.slice(0, 8), call: listOff.json?.result?.content?.[0]?.text }).slice(0, 360)
  )
  const on = await api('PATCH', '/api/memory', { enabled: true })
  const toolsOn = await mcpRequest(key, 'tools/list')
  const namesOn = (toolsOn.json?.result?.tools || []).map((t) => t.name)
  check('重新启用记忆服务后恢复 memory_* 工具', on.status === 200 && on.json?.enabled === true && MEMORY_TOOLS.every((name) => namesOn.includes(name)))

  const cleared = await api('DELETE', '/api/memory/namespaces/agent-b')
  check(
    'DELETE /api/memory/namespaces/:namespace 清空命名空间',
    cleared.status === 200 && !cleared.json?.namespaces?.some((n) => n.namespace === 'agent-b') && !cleared.json?.records?.some((r) => r.namespace === 'agent-b') && cleared.json?.total === 2,
    JSON.stringify({ total: cleared.json?.total, namespaces: cleared.json?.namespaces }).slice(0, 220)
  )
}

// ---------------------------------------------------------------------------
// Scheduled tasks & webhooks
// ---------------------------------------------------------------------------

async function testTasks(mockUrl) {
  section('定时任务与 Webhook')
  const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms))
  const pad = (n) => String(n).padStart(2, '0')
  const today = new Date()
  const todayStr = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`

  const st0 = await api('GET', '/api/tasks')
  check(
    'GET /api/tasks 返回空任务列表、日志与调度间隔',
    st0.status === 200 && Array.isArray(st0.json?.tasks) && st0.json.tasks.length === 0 && Array.isArray(st0.json?.logs) && st0.json?.tickMs === 150 && Boolean(st0.json?.now),
    JSON.stringify({ tickMs: st0.json?.tickMs, tasks: st0.json?.tasks?.length }).slice(0, 200)
  )

  const baseTask = { model: 'mock-chat', userPrompt: '测试', enabled: false }
  const badCron = await api('POST', '/api/tasks', { ...baseTask, name: 'bad-cron', schedule: 'not a cron' })
  check('非法 cron 表达式返回 400 invalid_cron', badCron.status === 400 && badCron.json?.error === 'invalid_cron', JSON.stringify(badCron.json))
  const rangeCron = await api('POST', '/api/tasks', { ...baseTask, name: 'range-cron', schedule: '61 * * * *' })
  check('cron 字段越界返回 400 invalid_cron', rangeCron.status === 400 && rangeCron.json?.error === 'invalid_cron', JSON.stringify(rangeCron.json))
  const noName = await api('POST', '/api/tasks', { ...baseTask, schedule: '0 9 * * *' })
  check('缺少任务名称返回 400', noName.status === 400)
  const noPrompt = await api('POST', '/api/tasks', { name: `no-prompt-${SUFFIX}`, schedule: '0 9 * * *', model: 'mock-chat', enabled: false })
  check('缺少 userPrompt 返回 400 invalid_input', noPrompt.status === 400 && noPrompt.json?.error === 'invalid_input', JSON.stringify(noPrompt.json))
  const badModel = await api('POST', '/api/tasks', { ...baseTask, name: `bad-model-${SUFFIX}`, schedule: '0 9 * * *', model: 'nope-model' })
  check('不存在的模型返回 400 model_not_found', badModel.status === 400 && badModel.json?.error === 'model_not_found', JSON.stringify(badModel.json))
  const badWebhook = await api('POST', '/api/tasks', { ...baseTask, name: `bad-hook-${SUFFIX}`, schedule: '0 9 * * *', webhookUrl: 'ftp://bad' })
  check('非法 webhookUrl 返回 400', badWebhook.status === 400, JSON.stringify(badWebhook.json))

  const taskName1 = `每日摘要 ${SUFFIX}`
  const created1 = await api('POST', '/api/tasks', {
    name: taskName1,
    schedule: '0 9 * * *',
    model: 'mock-chat',
    userPrompt: '请生成 {{date}} 的重点摘要，任务：{{taskName}}。',
    maxTokens: 256,
    enabled: false,
    webhookUrl: `${mockUrl}/webhook/task`,
    webhookEnabled: true
  })
  const task1 = created1.json?.tasks?.find((t) => t.id && t.name === taskName1)
  if (task1?.id) created.tasks.push(task1.id)
  check(
    'POST /api/tasks 创建任务（停用、5 位 cron、入站令牌与出站 Webhook）',
    created1.status === 201 &&
      /^task_/.test(task1?.id || '') &&
      task1?.enabled === false &&
      task1?.nextRunAt === null &&
      /^whk_/.test(task1?.hookToken || '') &&
      task1?.webhookEnabled === true &&
      task1?.runCount === 0 &&
      task1?.model === 'mock-chat' &&
      task1?.maxTokens === 256,
    JSON.stringify(created1.json).slice(0, 340)
  )
  const dup = await api('POST', '/api/tasks', { ...baseTask, name: taskName1, schedule: '0 9 * * *' })
  check('同名任务返回 409 already_exists', dup.status === 409 && dup.json?.error === 'already_exists', JSON.stringify(dup.json))

  const enable1 = await api('PATCH', `/api/tasks/${task1.id}`, { schedule: '30 8 * * 1-5', enabled: true })
  const enabled1 = enable1.json?.tasks?.find((t) => t.id === task1.id)
  const next1 = enabled1?.nextRunAt ? new Date(enabled1.nextRunAt) : null
  check(
    'PATCH /api/tasks/:id 启用并重算 nextRunAt（工作日 08:30）',
    enable1.status === 200 &&
      enabled1?.enabled === true &&
      Boolean(next1) &&
      next1.getTime() > Date.now() &&
      next1.getHours() === 8 &&
      next1.getMinutes() === 30 &&
      next1.getSeconds() === 0 &&
      [1, 2, 3, 4, 5].includes(next1.getDay()),
    JSON.stringify({ nextRunAt: enabled1?.nextRunAt })
  )
  const badPatch = await api('PATCH', `/api/tasks/${task1.id}`, { schedule: '99 0 0 0 0' })
  check('PATCH 非法 cron 返回 400 invalid_cron', badPatch.status === 400 && badPatch.json?.error === 'invalid_cron', JSON.stringify(badPatch.json))

  const run1 = await api('POST', `/api/tasks/${task1.id}/run`)
  const r1 = run1.json?.run
  const t1After = run1.json?.state?.tasks?.find((t) => t.id === task1.id)
  const deliveredPayload = mockWebhookCalls.filter((call) => call.path === '/webhook/task' && call.body?.taskId === task1.id).pop()?.body
  check(
    'POST /api/tasks/:id/run 手动执行：调用模型、渲染模板、记录输出与 token',
    run1.status === 200 &&
      Boolean(r1?.id) &&
      r1?.trigger === 'manual' &&
      r1?.status === 'success' &&
      r1?.model === 'mock-chat' &&
      r1?.promptTokens === 8 &&
      r1?.completionTokens === 4 &&
      r1?.output?.includes('Mock 回复') &&
      r1?.output?.includes(todayStr) &&
      r1?.output?.includes(taskName1) &&
      !r1?.output?.includes('{{') &&
      t1After?.lastStatus === 'success' &&
      t1After?.runCount === 1 &&
      t1After?.lastOutput?.includes('Mock 回复') &&
      typeof t1After?.lastDurationMs === 'number' &&
      run1.json?.state?.logs?.[0]?.id === r1?.id,
    JSON.stringify({ run: r1, lastStatus: t1After?.lastStatus }).slice(0, 540)
  )
  check(
    '任务结果通过出站 Webhook 投递（JSON 事件、状态与输出）',
    r1?.delivery?.ok === true &&
      r1?.delivery?.status === 200 &&
      deliveredPayload?.event === 'task.completed' &&
      deliveredPayload?.trigger === 'manual' &&
      deliveredPayload?.status === 'success' &&
      deliveredPayload?.taskId === task1.id &&
      deliveredPayload?.taskName === taskName1 &&
      deliveredPayload?.output?.includes('Mock 回复') &&
      deliveredPayload?.usage?.promptTokens === 8 &&
      mockWebhookCalls.some((call) => call.path === '/webhook/task' && /application\/json/i.test(call.headers?.['content-type'] || '')),
    JSON.stringify({ delivery: r1?.delivery, payload: deliveredPayload }).slice(0, 460)
  )

  const created2 = await api('POST', '/api/tasks', {
    name: `Webhook 失败 ${SUFFIX}`,
    schedule: '0 10 * * *',
    model: 'mock-chat',
    userPrompt: '测试 Webhook 失败：{{datetime}}',
    enabled: false,
    webhookUrl: `${mockUrl}/webhook/task-fail`,
    webhookEnabled: true
  })
  const task2 = created2.json?.tasks?.find((t) => t.name === `Webhook 失败 ${SUFFIX}`)
  if (task2?.id) created.tasks.push(task2.id)
  const run2 = await api('POST', `/api/tasks/${task2.id}/run`)
  const r2 = run2.json?.run
  check(
    '出站 Webhook 返回 500 时记录投递失败但模型运行仍成功',
    run2.status === 200 && r2?.status === 'success' && r2?.delivery?.ok === false && r2?.delivery?.status === 500 && /HTTP 500/.test(r2?.delivery?.error || '') && Boolean(r2?.output?.includes('Mock 回复')),
    JSON.stringify(r2).slice(0, 420)
  )

  const hookResp = await api('POST', `/hooks/${task1.hookToken}`, { prompt: 'Webhook 触发的临时问题：{{date}}' })
  check(
    'POST /hooks/:token 入站 Webhook 触发任务（支持 prompt 覆盖并渲染模板）',
    hookResp.status === 200 &&
      hookResp.json?.ok === true &&
      hookResp.json?.run?.trigger === 'webhook' &&
      hookResp.json?.run?.status === 'success' &&
      hookResp.json?.run?.output?.includes('Webhook 触发的临时问题') &&
      hookResp.json?.run?.output?.includes(todayStr) &&
      hookResp.json?.run?.delivery?.ok === true,
    JSON.stringify(hookResp.json).slice(0, 440)
  )
  const badHook = await api('POST', '/hooks/whk_not-a-real-token', {})
  check('无效 Webhook 令牌返回 404 invalid_hook', badHook.status === 404 && badHook.json?.error === 'invalid_hook', JSON.stringify(badHook.json))
  const disabledHook = await api('POST', `/hooks/${task2.hookToken}`, {})
  check('停用任务的入站 Webhook 返回 403 hook_disabled', disabledHook.status === 403 && disabledHook.json?.error === 'hook_disabled', JSON.stringify(disabledHook.json))

  const taskName4 = `秒级调度 ${SUFFIX}`
  const created4 = await api('POST', '/api/tasks', { name: taskName4, schedule: '*/1 * * * * *', model: 'mock-chat', userPrompt: '定时触发：{{time}}', enabled: true })
  const task4 = created4.json?.tasks?.find((t) => t.name === taskName4)
  if (task4?.id) created.tasks.push(task4.id)
  check(
    '6 位 cron（每秒）创建后立即计算 nextRunAt',
    created4.status === 201 &&
      Boolean(task4?.id) &&
      Boolean(task4?.nextRunAt) &&
      new Date(task4.nextRunAt).getTime() > Date.now() - 1000 &&
      new Date(task4.nextRunAt).getTime() <= Date.now() + 2500,
    JSON.stringify({ nextRunAt: task4?.nextRunAt, now: new Date().toISOString() })
  )
  let scheduledTask = null
  for (let i = 0; i < 40; i++) {
    await wait(150)
    const st = await api('GET', '/api/tasks')
    const found = st.json?.tasks?.find((t) => t.id === task4?.id)
    if (found?.runCount >= 1 && found?.lastStatus) {
      scheduledTask = { task: found, state: st.json }
      break
    }
  }
  const stop4 = await api('PATCH', `/api/tasks/${task4.id}`, { enabled: false })
  const scheduleRun = scheduledTask?.state?.logs?.find((log) => log.taskId === task4.id && log.trigger === 'schedule')
  check(
    '后台调度器按 cron 自动执行任务并写入日志、推进 nextRunAt',
    Boolean(scheduledTask) &&
      scheduledTask.task.lastStatus === 'success' &&
      scheduledTask.task.lastOutput?.includes('Mock 回复') &&
      scheduledTask.task.lastOutput?.includes('定时触发') &&
      scheduledTask.task.runCount >= 1 &&
      Boolean(scheduledTask.task.lastRunAt) &&
      Boolean(scheduleRun) &&
      scheduleRun.status === 'success' &&
      scheduleRun.trigger === 'schedule' &&
      scheduleRun.output?.includes('定时触发') &&
      stop4.status === 200 &&
      stop4.json?.tasks?.find((t) => t.id === task4.id)?.nextRunAt === null &&
      stop4.json?.tasks?.find((t) => t.id === task4.id)?.enabled === false,
    JSON.stringify({ task: scheduledTask?.task, run: scheduleRun }).slice(0, 480)
  )

  const cleared = await api('DELETE', '/api/tasks/logs')
  check('DELETE /api/tasks/logs 清空运行日志（任务保留）', cleared.status === 200 && cleared.json?.logs?.length === 0 && cleared.json?.tasks?.length >= 2, JSON.stringify({ logs: cleared.json?.logs?.length, tasks: cleared.json?.tasks?.length }))

  const deleted = await api('DELETE', `/api/tasks/${task2.id}`)
  created.tasks = created.tasks.filter((id) => id !== task2.id)
  check(
    'DELETE /api/tasks/:id 删除任务（其余任务保留）',
    deleted.status === 200 && !deleted.json?.tasks?.some((t) => t.id === task2.id) && deleted.json?.tasks?.some((t) => t.id === task1.id),
    JSON.stringify({ tasks: deleted.json?.tasks?.map((t) => t.name) })
  )
}

// ---------------------------------------------------------------------------
// P2: media / rerank endpoints, document extraction, prompt library, IM webhook formats
// ---------------------------------------------------------------------------

async function testMediaRerank(key, openaiProvider) {
  section('图像 / 语音 / 转写 / Rerank 接口')
  const auth = { Authorization: `Bearer ${key}` }
  const add = await api('POST', `/api/providers/${openaiProvider.id}/models`, {
    models: [{ id: 'mock-image' }, { id: 'tts-mock' }, { id: 'whisper-mock' }, { id: 'rerank-mock' }],
    source: 'manual'
  })
  check('为供应商添加图像 / 语音 / 转写 / Rerank 模型', add.status === 200 && add.json?.added === 4, JSON.stringify(add.json).slice(0, 180))

  const imgNoAuth = await api('POST', '/v1/images/generations', { model: 'mock-image', prompt: 'x' })
  check('未带密钥访问 /v1/images/generations 返回 401', imgNoAuth.status === 401 && imgNoAuth.json?.error?.code === 'invalid_api_key', JSON.stringify(imgNoAuth.json).slice(0, 160))
  const img = await api('POST', '/v1/images/generations', { model: 'mock-image', prompt: 'a cherry robot on a desk', n: 2, size: '512x512' }, auth)
  check(
    'POST /v1/images/generations 返回 OpenAI 兼容图像结果',
    img.status === 200 && img.json?.data?.length === 2 && img.json.data[0].url === 'https://example.com/mock/image-1.png' && img.json.data[1].url === 'https://example.com/mock/image-2.png',
    JSON.stringify(img.json).slice(0, 240)
  )
  const imgNoPrompt = await api('POST', '/v1/images/generations', { model: 'mock-image' }, auth)
  check('图像接口缺少 prompt 返回 400 invalid_request', imgNoPrompt.status === 400 && imgNoPrompt.json?.error?.type === 'invalid_request_error', JSON.stringify(imgNoPrompt.json).slice(0, 180))
  const imgBadN = await api('POST', '/v1/images/generations', { model: 'mock-image', prompt: 'x', n: 0 }, auth)
  check('图像接口 n 越界返回 400', imgBadN.status === 400, JSON.stringify(imgBadN.json).slice(0, 160))
  const imgAnthropic = await api('POST', '/v1/images/generations', { model: 'claude-mock', prompt: 'x' }, auth)
  check('Anthropic 协议模型调用图像接口返回 400 与可读错误', imgAnthropic.status === 400 && /仅支持 OpenAI 兼容/.test(imgAnthropic.json?.error?.message || ''), JSON.stringify(imgAnthropic.json).slice(0, 220))
  const imgUpstreamErr = await api('POST', '/v1/images/generations', { model: 'mock-image', prompt: 'fail-image' }, auth)
  check('图像接口上游 400 映射为 400 与上游错误信息', imgUpstreamErr.status === 400 && /mock image failure/.test(imgUpstreamErr.json?.error?.message || ''), JSON.stringify(imgUpstreamErr.json).slice(0, 220))

  const speech = await api('POST', '/v1/audio/speech', { model: 'tts-mock', input: '你好，欢迎使用 Cherry Studio Web 网关', voice: 'alloy' }, auth)
  check(
    'POST /v1/audio/speech 转发并返回音频字节与 Content-Type',
    speech.status === 200 && /audio\/mpeg/.test(speech.headers.get('content-type') || '') && speech.text.startsWith('ID3-mock-audio:你好'),
    JSON.stringify({ status: speech.status, type: speech.headers.get('content-type'), body: speech.text.slice(0, 60) })
  )
  const speechNoVoice = await api('POST', '/v1/audio/speech', { model: 'tts-mock', input: 'hi' }, auth)
  check('语音合成缺少 voice 返回 400', speechNoVoice.status === 400 && speechNoVoice.json?.error?.type === 'invalid_request_error', JSON.stringify(speechNoVoice.json).slice(0, 180))
  const speechNoInput = await api('POST', '/v1/audio/speech', { model: 'tts-mock', voice: 'alloy' }, auth)
  check('语音合成缺少 input 返回 400', speechNoInput.status === 400, JSON.stringify(speechNoInput.json).slice(0, 160))

  const form = new FormData()
  form.append('model', 'whisper-mock')
  form.append('language', 'zh')
  form.append('file', new Blob([Buffer.from('fake-audio-bytes')], { type: 'audio/wav' }), 'voice.wav')
  const trRes = await fetch(`${BASE}/v1/audio/transcriptions`, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form })
  const trText = await trRes.text()
  check('POST /v1/audio/transcriptions 解析 multipart 并转发上游（file + model + 可选字段）', trRes.status === 200 && trText.includes('Mock 转写结果'), JSON.stringify({ status: trRes.status, body: trText.slice(0, 200) }))
  const jsonTr = await api('POST', '/v1/audio/transcriptions', { model: 'whisper-mock' }, auth)
  check('转写接口非 multipart 请求返回 400', jsonTr.status === 400 && jsonTr.json?.error?.type === 'invalid_request_error', JSON.stringify(jsonTr.json).slice(0, 200))
  const formNoFile = new FormData()
  formNoFile.append('model', 'whisper-mock')
  const trNoFileRes = await fetch(`${BASE}/v1/audio/transcriptions`, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: formNoFile })
  const trNoFile = await trNoFileRes.text()
  check('转写接口缺少 file 字段返回 400 与可读错误', trNoFileRes.status === 400 && trNoFile.includes('file'), trNoFile.slice(0, 200))

  const rr = await api(
    'POST',
    '/v1/rerank',
    { model: 'rerank-mock', query: '哪个水果是红色的', documents: [{ text: '苹果是红色的水果' }, { text: '天空是蓝色的' }, { text: '草莓也是红色的' }], top_n: 2 },
    auth
  )
  check(
    'POST /v1/rerank 归一化上游结果并按 relevance_score 排序 + top_n 截断',
    rr.status === 200 &&
      rr.json?.object === 'list' &&
      rr.json?.model === 'rerank-mock' &&
      rr.json?.results?.length === 2 &&
      rr.json.results[0]?.index === 1 &&
      rr.json.results[0]?.relevance_score === 0.93 &&
      rr.json.results[0]?.document === '天空是蓝色的' &&
      rr.json.results[1]?.relevance_score === 0.31 &&
      rr.json?.usage?.total_tokens === 12,
    JSON.stringify(rr.json).slice(0, 380)
  )
  const rrNoTop = await api('POST', '/v1/rerank', { model: 'rerank-mock', query: '红', documents: ['苹果', '天空', '草莓'] }, auth)
  check('Rerank 支持字符串数组与省略 top_n（返回全部结果）', rrNoTop.status === 200 && rrNoTop.json?.results?.length === 3 && rrNoTop.json.results[0]?.index === 1 && rrNoTop.json.results[0]?.document === '天空', JSON.stringify(rrNoTop.json).slice(0, 240))
  const rrBad = await api('POST', '/v1/rerank', { model: 'rerank-mock', query: 'x', documents: [] }, auth)
  check('Rerank 空 documents 返回 400', rrBad.status === 400, JSON.stringify(rrBad.json).slice(0, 160))
  const rrBadTop = await api('POST', '/v1/rerank', { model: 'rerank-mock', query: 'x', documents: ['a'], top_n: 0 }, auth)
  check('Rerank 非法 top_n 返回 400', rrBadTop.status === 400, JSON.stringify(rrBadTop.json).slice(0, 160))
  const rrNoQuery = await api('POST', '/v1/rerank', { model: 'rerank-mock', documents: ['a'] }, auth)
  check('Rerank 缺少 query 返回 400', rrNoQuery.status === 400, JSON.stringify(rrNoQuery.json).slice(0, 160))

  const gw = await api('GET', '/api/gateway')
  const logs = gw.json?.logs || []
  check(
    '图像 / 语音 / 转写 / Rerank 调用写入网关日志（token 与预览）',
    logs.some((l) => l.status === 'success' && l.preview === 'Images × 2' && l.modelResolved === 'mock-image') &&
      logs.some((l) => l.status === 'success' && l.modelResolved === 'tts-mock' && String(l.preview || '').startsWith('Speech ×')) &&
      logs.some((l) => l.status === 'success' && l.modelResolved === 'whisper-mock' && String(l.preview || '').startsWith('Transcription × 1')) &&
      logs.some((l) => l.status === 'success' && l.modelResolved === 'rerank-mock' && l.preview === 'Rerank × 3 篇' && l.totalTokens === 12) &&
      logs.some((l) => l.status === 'error' && l.modelResolved === 'mock-image'),
    JSON.stringify(logs.slice(0, 4).map((l) => [l.modelResolved, l.preview, l.status])).slice(0, 400)
  )
}

async function testDocExtract(key) {
  section('文档文本提取（DOCX / XLSX / PPTX / HTML / 文本）')
  const docxZip = makeZip({
    'word/document.xml':
      '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>第一段：季度总结</w:t></w:r></w:p><w:p><w:r><w:t>Hello &amp; 世界</w:t></w:r><w:r><w:tab/><w:t>Tab后的内容</w:t></w:r></w:p></w:body></w:document>'
  })
  const docxRes = await api('POST', '/v1/documents/extract', { filename: 'report.docx', content_base64: docxZip.toString('base64') }, { Authorization: `Bearer ${key}` })
  check(
    'POST /v1/documents/extract 解析 DOCX（多段落、实体解码、制表符）',
    docxRes.status === 200 &&
      docxRes.json?.format === 'docx' &&
      docxRes.json?.filename === 'report.docx' &&
      docxRes.json?.text === '第一段：季度总结\nHello & 世界\tTab后的内容' &&
      docxRes.json?.chars === docxRes.json?.text?.length,
    JSON.stringify(docxRes.json).slice(0, 320)
  )
  const xlsxZip = makeZip({
    'xl/workbook.xml': '<workbook xmlns:r="r"><sheets><sheet name="数据表" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>名称</t></si><si><t>数量</t></si><si><t>苹果</t></si></sst>',
    'xl/worksheets/sheet1.xml':
      '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>12</v></c></row></sheetData></worksheet>'
  })
  const xlsxRes = await api('POST', '/api/documents/extract', { filename: 'data.xlsx', content_base64: xlsxZip.toString('base64') })
  check('POST /api/documents/extract 解析 XLSX（共享字符串、数值列、工作表名）', xlsxRes.status === 200 && xlsxRes.json?.format === 'xlsx' && xlsxRes.json?.text === '## 数据表\n名称\t数量\n苹果\t12', JSON.stringify(xlsxRes.json).slice(0, 280))
  const pptxZip = makeZip({
    'ppt/slides/slide2.xml': '<p:sld><a:p><a:r><a:t>第二张要点</a:t></a:r></a:p></p:sld>',
    'ppt/slides/slide1.xml': '<p:sld><a:p><a:r><a:t>第一张标题</a:t></a:r></a:p><a:p><a:r><a:t>第一张补充</a:t></a:r></a:p></p:sld>'
  })
  const pptxRes = await api('POST', '/v1/documents/extract', { filename: 'deck.pptx', content_base64: pptxZip.toString('base64') }, { Authorization: `Bearer ${key}` })
  check('PPTX 按幻灯片序号提取文本（乱序 ZIP 条目也按页排序）', pptxRes.status === 200 && pptxRes.json?.format === 'pptx' && pptxRes.json?.text === '第一张标题\n第一张补充\n\n第二张要点', JSON.stringify(pptxRes.json).slice(0, 280))
  const htmlRes = await api('POST', '/api/documents/extract', {
    filename: 'page.html',
    content:
      '<html><head><title>页面标题X</title></head><body><article><h1>正文标题</h1><p>Hello <b>HTML</b> 正文，这是一段足够长的内容用来触发 article 优先提取逻辑，避免导航和页脚内容混入正文。第二句话补充更多正文，以确保长度阈值被满足。</p></article><footer>页脚忽略</footer></body></html>'
  })
  check(
    'HTML 文件提取标题与正文（article 优先，忽略页脚）',
    htmlRes.status === 200 && htmlRes.json?.format === 'html' && htmlRes.json?.title === '页面标题X' && htmlRes.json?.text?.includes('正文标题') && htmlRes.json?.text?.includes('Hello HTML 正文') && !htmlRes.json?.text?.includes('页脚忽略'),
    JSON.stringify(htmlRes.json).slice(0, 320)
  )
  const textRes = await api('POST', '/api/documents/extract', { filename: 'note.md', content: '# 标题\n正文内容' })
  check('纯文本文件原样返回', textRes.status === 200 && textRes.json?.format === 'text' && textRes.json?.text === '# 标题\n正文内容' && textRes.json?.chars === 9, JSON.stringify(textRes.json).slice(0, 200))
  const pdfRes = await api('POST', '/v1/documents/extract', { filename: 'paper.pdf', content_base64: Buffer.from('%PDF-1.4 fake').toString('base64') }, { Authorization: `Bearer ${key}` })
  check('损坏的 PDF 返回 400 invalid_document 与可读提示', pdfRes.status === 400 && pdfRes.json?.error?.code === 'invalid_document' && /PDF/.test(pdfRes.json?.error?.message || ''), JSON.stringify(pdfRes.json).slice(0, 260))
  const exeRes = await api('POST', '/api/documents/extract', { filename: 'tool.exe', content_base64: Buffer.from('MZ fake binary').toString('base64') })
  check('不支持的二进制扩展名返回 400 unsupported_format', exeRes.status === 400 && exeRes.json?.error === 'unsupported_format', JSON.stringify(exeRes.json).slice(0, 200))
  const emptyRes = await api('POST', '/api/documents/extract', {})
  check('既无 content 也无 content_base64 返回 400 invalid_input', emptyRes.status === 400 && emptyRes.json?.error === 'invalid_input', JSON.stringify(emptyRes.json).slice(0, 200))
  const v1NoAuth = await api('POST', '/v1/documents/extract', { filename: 'a.txt', content: 'x' })
  check('未带网关密钥访问 /v1/documents/extract 返回 401', v1NoAuth.status === 401 && v1NoAuth.json?.error?.code === 'invalid_api_key', JSON.stringify(v1NoAuth.json).slice(0, 160))
  const apiNoAuth = await api('POST', '/api/documents/extract', { filename: 'a.txt', content: 'x' }, {}, { noAdmin: true })
  check('未带管理员令牌访问 /api/documents/extract 返回 401', apiNoAuth.status === 401 && apiNoAuth.json?.error === 'admin_auth_required', JSON.stringify(apiNoAuth.json).slice(0, 160))
}

async function testPromptLibrary(key) {
  section('提示词库（MCP Prompts）')
  const p0 = await api('GET', '/api/prompts')
  check('GET /api/prompts 初始为空且默认启用', p0.status === 200 && p0.json?.enabled === true && p0.json?.prompts?.length === 0, JSON.stringify(p0.json).slice(0, 160))
  const badCreate = await api('POST', '/api/prompts', { name: '   ', content: 'x' })
  check('提示词名称为空返回 400', badCreate.status === 400, JSON.stringify(badCreate.json).slice(0, 160))
  const noContent = await api('POST', '/api/prompts', { name: `空内容 ${SUFFIX}` })
  check('提示词内容为空返回 400', noContent.status === 400 && noContent.json?.error === 'invalid_input', JSON.stringify(noContent.json).slice(0, 160))

  const weeklyName = `周报助手 ${SUFFIX}`
  const pCreate = await api('POST', '/api/prompts', {
    name: weeklyName,
    description: '按受众生成周报',
    content: '你是一名周报助手。请为 {{audience}} 写一份 {{period}} 周报，使用中文，语气：{{tone}}。',
    tags: ['work', 'weekly']
  })
  const pr1 = pCreate.json?.prompts?.find((p) => p.name === weeklyName)
  if (pr1?.id) created.prompts.push(pr1.id)
  check(
    'POST /api/prompts 创建提示词并自动提取变量与标签',
    pCreate.status === 201 && /^prm_/.test(pr1?.id || '') && pr1?.variables?.join(',') === 'audience,period,tone' && pr1?.tags?.join(',') === 'work,weekly' && pr1?.description === '按受众生成周报',
    JSON.stringify(pCreate.json).slice(0, 320)
  )
  const dupPrompt = await api('POST', '/api/prompts', { name: weeklyName, content: 'x' })
  check('同名提示词返回 409 already_exists', dupPrompt.status === 409 && dupPrompt.json?.error === 'already_exists', JSON.stringify(dupPrompt.json).slice(0, 160))

  const pPatch = await api('PATCH', `/api/prompts/${pr1.id}`, {
    content: '你是一名周报助手。请为 {{audience}} 撰写 {{period}} 周报，参考 {{ref}}，使用中文，语气保持专业。',
    tags: ['work']
  })
  const pr1b = pPatch.json?.prompts?.find((p) => p.id === pr1.id)
  check(
    'PATCH /api/prompts/:id 更新内容并重算变量列表',
    pPatch.status === 200 && pr1b?.variables?.join(',') === 'audience,period,ref' && pr1b?.tags?.join(',') === 'work' && pr1b?.description === '按受众生成周报',
    JSON.stringify(pPatch.json).slice(0, 240)
  )
  const codeName = `Code Review ${SUFFIX}`
  const pCreate2 = await api('POST', '/api/prompts', { name: codeName, description: '代码审查模板', content: '请审查以下 {{language}} 代码：\n{{code}}', tags: ['dev'] })
  const pr2 = pCreate2.json?.prompts?.find((p) => p.name === codeName)
  if (pr2?.id) created.prompts.push(pr2.id)
  check('创建第二个提示词（ASCII 名称）', pCreate2.status === 201 && Boolean(pr2?.id), JSON.stringify(pCreate2.json).slice(0, 160))

  const list = await mcpRequest(key, 'prompts/list')
  const allPrompts = list.json?.result?.prompts || []
  const libPrompts = allPrompts.filter((p) => String(p.name).startsWith('promptlib__'))
  const weeklyEntry = libPrompts.find((p) => Array.isArray(p.arguments) && p.arguments.some((arg) => arg.name === 'audience'))
  const codeEntry = libPrompts.find((p) => Array.isArray(p.arguments) && p.arguments.some((arg) => arg.name === 'language'))
  check(
    'MCP prompts/list 暴露提示词库模板（promptlib__ 前缀、描述与变量参数）',
    list.status === 200 &&
      libPrompts.length === 2 &&
      Boolean(weeklyEntry) &&
      Boolean(codeEntry) &&
      weeklyEntry.name.startsWith('promptlib__') &&
      weeklyEntry.name.length > 'promptlib__'.length &&
      weeklyEntry.description === '[提示词库] 按受众生成周报' &&
      weeklyEntry.arguments.map((arg) => arg.name).join(',') === 'audience,period,ref' &&
      weeklyEntry.arguments.every((arg) => arg.required === false) &&
      codeEntry.name === `promptlib__code_review_${SUFFIX}` &&
      allPrompts.some((p) => String(p.name).includes('__code_review')),
    JSON.stringify({ libPrompts: libPrompts.map((p) => [p.name, p.description]), pr1Id: pr1.id, pr2Id: pr2?.id }).slice(0, 420)
  )

  const get1 = await mcpRequest(key, 'prompts/get', { name: weeklyEntry.name, arguments: { audience: '产品团队', period: '第 48 周', ref: '上周数据' } })
  const rendered1 = get1.json?.result?.messages?.[0]?.content?.text || ''
  check(
    'prompts/get 渲染提示词库模板变量并返回用户消息',
    get1.status === 200 &&
      rendered1.includes('产品团队') &&
      rendered1.includes('第 48 周') &&
      rendered1.includes('上周数据') &&
      !rendered1.includes('{{') &&
      get1.json?.result?.description === '按受众生成周报' &&
      get1.json?.result?.messages?.[0]?.role === 'user',
    JSON.stringify(get1.json).slice(0, 360)
  )
  const get2 = await mcpRequest(key, 'prompts/get', { name: weeklyEntry.name, arguments: { audience: '研发团队' } })
  const rendered2 = get2.json?.result?.messages?.[0]?.content?.text || ''
  check('未提供的模板变量保留原占位符', rendered2.includes('研发团队') && rendered2.includes('{{period}}') && rendered2.includes('{{ref}}'), rendered2.slice(0, 200))
  const getMissing = await mcpRequest(key, 'prompts/get', { name: 'promptlib__does_not_exist', arguments: {} })
  check('获取不存在的提示词库模板返回 JSON-RPC 错误', getMissing.status === 200 && Boolean(getMissing.json?.error) && !getMissing.json?.result, JSON.stringify(getMissing.json).slice(0, 220))

  const gwLogs = await api('GET', '/api/mcp/gateway')
  check(
    '提示词库模板调用写入聚合网关日志（来源「提示词库」）',
    (gwLogs.json?.logs || []).some((l) => l.serverId === 'builtin:promptlib' && l.serverName === '提示词库' && l.target === weeklyEntry.name && l.status === 'success' && l.action === 'prompt'),
    JSON.stringify((gwLogs.json?.logs || []).filter((l) => l.serverId === 'builtin:promptlib').slice(0, 2))
  )

  const off = await api('PATCH', '/api/prompts', { enabled: false })
  const listOff = await mcpRequest(key, 'prompts/list')
  const offNames = (listOff.json?.result?.prompts || []).map((p) => p.name)
  const getOff = await mcpRequest(key, 'prompts/get', { name: weeklyEntry.name, arguments: {} })
  check(
    '停用提示词库后不再通过 MCP 暴露（服务器 Prompt 仍保留）',
    off.status === 200 && off.json?.enabled === false && !offNames.some((name) => name.startsWith('promptlib__')) && offNames.some((name) => name.endsWith('__code_review')) && Boolean(getOff.json?.error),
    JSON.stringify({ off: off.json?.enabled, names: offNames.slice(0, 8) }).slice(0, 320)
  )
  const on = await api('PATCH', '/api/prompts', { enabled: true })
  check('重新启用提示词库', on.status === 200 && on.json?.enabled === true)

  const del = await api('DELETE', `/api/prompts/${pr2.id}`)
  created.prompts = created.prompts.filter((id) => id !== pr2.id)
  const listAfter = await mcpRequest(key, 'prompts/list')
  const libAfter = (listAfter.json?.result?.prompts || []).filter((p) => String(p.name).startsWith('promptlib__'))
  check(
    'DELETE /api/prompts/:id 删除模板后不再暴露该 Prompt',
    del.status === 200 && del.json?.prompts?.length === 1 && libAfter.length === 1 && libAfter[0]?.name === weeklyEntry.name && !libAfter.some((p) => p.name === codeEntry.name),
    JSON.stringify({ prompts: del.json?.prompts?.length, libAfter: libAfter.map((p) => p.name) })
  )
}

async function testWebhookFormats(mockUrl) {
  section('任务出站 Webhook 格式（IM 群机器人）')
  const taskName = `IM 推送 ${SUFFIX}`
  const createdRes = await api('POST', '/api/tasks', {
    name: taskName,
    schedule: '0 9 * * *',
    model: 'mock-chat',
    userPrompt: '写一句简短的问候语',
    enabled: false,
    webhookUrl: `${mockUrl}/webhook/im`,
    webhookFormat: 'dingtalk'
  })
  const task = createdRes.json?.tasks?.find((t) => t.name === taskName)
  if (task?.id) created.tasks.push(task.id)
  check('创建任务时可指定 webhookFormat=dingtalk', createdRes.status === 201 && task?.webhookFormat === 'dingtalk', JSON.stringify(task).slice(0, 200))
  const run1 = await api('POST', `/api/tasks/${task.id}/run`)
  const dingPayload = mockWebhookCalls.filter((call) => call.path === '/webhook/im' && call.body?.msgtype === 'text').pop()?.body
  check(
    'dingtalk / wecom 格式：{ msgtype: "text", text: { content } } 且包含任务名与模型输出',
    run1.status === 200 && run1.json?.run?.delivery?.ok === true && dingPayload?.msgtype === 'text' && String(dingPayload?.text?.content || '').includes(`[${taskName}]`) && String(dingPayload?.text?.content || '').includes('Mock 回复') && String(dingPayload?.text?.content || '').length <= 1900,
    JSON.stringify(dingPayload).slice(0, 360)
  )
  const beforeFeishu = mockWebhookCalls.length
  const patchFeishu = await api('PATCH', `/api/tasks/${task.id}`, { webhookFormat: 'feishu' })
  const run2 = await api('POST', `/api/tasks/${task.id}/run`)
  const feishuCall = mockWebhookCalls.slice(beforeFeishu).find((call) => call.path === '/webhook/im')?.body
  check(
    'feishu 格式：{ msg_type: "text", content: { text } }',
    patchFeishu.status === 200 && patchFeishu.json?.tasks?.find((t) => t.id === task.id)?.webhookFormat === 'feishu' && run2.status === 200 && run2.json?.run?.delivery?.ok === true && feishuCall?.msg_type === 'text' && String(feishuCall?.content?.text || '').includes(`[${taskName}]`),
    JSON.stringify(feishuCall).slice(0, 300)
  )
  const beforeJson = mockWebhookCalls.length
  await api('PATCH', `/api/tasks/${task.id}`, { webhookFormat: 'json' })
  const run3 = await api('POST', `/api/tasks/${task.id}/run`)
  const genericCall = mockWebhookCalls.slice(beforeJson).find((call) => call.path === '/webhook/im')?.body
  check('webhookFormat=json 时保持通用 task.completed 事件载荷', run3.status === 200 && genericCall?.event === 'task.completed' && genericCall?.taskId === task.id && genericCall?.status === 'success', JSON.stringify(genericCall).slice(0, 300))
  const badFormat = await api('PATCH', `/api/tasks/${task.id}`, { webhookFormat: 'slack' })
  check('非法 webhookFormat 返回 400 invalid_input', badFormat.status === 400 && badFormat.json?.error === 'invalid_input', JSON.stringify(badFormat.json).slice(0, 200))
}

// ---------------------------------------------------------------------------
// P3: Responses API, Skills registry, MCP tool allowlist, routing / quotas / audit
// ---------------------------------------------------------------------------

async function testResponses(key) {
  section('OpenAI Responses API 兼容（/v1/responses）')
  const auth = { Authorization: `Bearer ${key}` }
  const noAuth = await api('POST', '/v1/responses', { model: 'mock-chat', input: 'hi' })
  check('未带密钥访问 /v1/responses 返回 401', noAuth.status === 401 && noAuth.json?.error?.code === 'invalid_api_key', JSON.stringify(noAuth.json).slice(0, 160))
  const r1 = await api('POST', '/v1/responses', { model: 'mock-chat', instructions: '你是助手', input: '你好', max_output_tokens: 64 }, auth)
  check(
    '非流式：instructions + 字符串 input → response 对象（message / output_text / usage）',
    r1.status === 200 &&
      r1.json?.object === 'response' &&
      r1.json?.status === 'completed' &&
      /^resp_/.test(r1.json?.id || '') &&
      r1.json?.model === 'mock-chat' &&
      Array.isArray(r1.json?.output) &&
      r1.json.output.length === 1 &&
      r1.json.output[0]?.type === 'message' &&
      r1.json.output[0]?.role === 'assistant' &&
      r1.json.output[0]?.content?.[0]?.type === 'output_text' &&
      r1.json.output[0].content[0].text.includes('Mock 回复') &&
      r1.json.output[0].content[0].text.includes('你是助手') &&
      r1.json?.usage?.input_tokens === 8 &&
      r1.json?.usage?.output_tokens === 4 &&
      r1.json?.usage?.total_tokens === 12,
    JSON.stringify(r1.json).slice(0, 460)
  )
  const s1 = await api('POST', '/v1/responses', { model: 'mock-chat', stream: true, input: '请流式回复' }, auth)
  const ev1 = collectAnthropicStream(s1.text)
  const createdEv = ev1.find((entry) => entry.event === 'response.created')
  const completedEv = ev1[ev1.length - 1]
  const deltas = ev1.filter((entry) => entry.event === 'response.output_text.delta').map((entry) => entry.data?.delta || '').join('')
  const seqs = ev1.map((entry) => entry.data?.sequence_number)
  check(
    '流式：response.created → output_text.delta → output_item.done → response.completed（sequence_number 递增）',
    s1.status === 200 &&
      /text\/event-stream/.test(s1.headers.get('content-type') || '') &&
      ev1[0]?.event === 'response.created' &&
      createdEv?.data?.response?.status === 'in_progress' &&
      deltas === 'Mock 流式回复' &&
      ev1.some((entry) => entry.event === 'response.output_item.added' && entry.data?.item?.type === 'message') &&
      ev1.some((entry) => entry.event === 'response.output_text.done' && entry.data?.text === 'Mock 流式回复') &&
      ev1.some((entry) => entry.event === 'response.output_item.done' && entry.data?.item?.content?.[0]?.text === 'Mock 流式回复') &&
      completedEv?.event === 'response.completed' &&
      completedEv?.data?.response?.status === 'completed' &&
      completedEv?.data?.response?.output?.[0]?.content?.[0]?.text === 'Mock 流式回复' &&
      completedEv?.data?.response?.usage?.output_tokens === 3 &&
      completedEv?.data?.response?.usage?.input_tokens === 6 &&
      seqs.every((value, index) => value === index),
    JSON.stringify(ev1.map((entry) => entry.event)).slice(0, 320)
  )
  const toolParams = {
    model: 'mock-chat',
    max_output_tokens: 128,
    tools: [{ type: 'function', name: 'get_weather', description: '查询指定城市天气', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }],
    tool_choice: 'auto'
  }
  const t1 = await api('POST', '/v1/responses', { ...toolParams, input: 'use-tool' }, auth)
  const fc = t1.json?.output?.find((item) => item.type === 'function_call')
  check(
    '非流式工具调用：function_call 输出项（call_id / name / arguments JSON 字符串）',
    t1.status === 200 && t1.json?.output?.length === 1 && fc?.call_id === 'call_mock_1' && fc?.name === 'get_weather' && JSON.parse(fc?.arguments || '{}')?.city === '上海' && fc?.status === 'completed',
    JSON.stringify(t1.json).slice(0, 440)
  )
  const t2 = await api('POST', '/v1/responses', { ...toolParams, input: 'use-tool', stream: true }, auth)
  const ev2 = collectAnthropicStream(t2.text)
  const fcArgs = ev2.filter((entry) => entry.event === 'response.function_call_arguments.delta').map((entry) => entry.data?.delta || '').join('')
  const done2 = ev2[ev2.length - 1]
  check(
    '流式工具调用：function_call 输出项 + arguments.delta 拼出完整 JSON + response.completed',
    t2.status === 200 &&
      ev2.some((entry) => entry.event === 'response.output_item.added' && entry.data?.item?.type === 'function_call' && entry.data?.item?.name === 'get_weather') &&
      fcArgs === '{"city":"上海"}' &&
      ev2.some((entry) => entry.event === 'response.function_call_arguments.done' && entry.data?.arguments === '{"city":"上海"}') &&
      done2?.event === 'response.completed' &&
      done2?.data?.response?.output?.[0]?.type === 'function_call' &&
      done2?.data?.response?.output?.[0]?.call_id === 'call_mock_1' &&
      done2?.data?.response?.output?.[0]?.arguments === '{"city":"上海"}',
    JSON.stringify({ events: ev2.map((entry) => entry.event), fcArgs }).slice(0, 380)
  )
  const t3 = await api(
    'POST',
    '/v1/responses',
    {
      model: 'mock-chat',
      input: [
        { role: 'user', content: '查完天气后请总结' },
        { type: 'function_call', call_id: 'call_mock_1', name: 'get_weather', arguments: '{"city":"上海"}' },
        { type: 'function_call_output', call_id: 'call_mock_1', output: '{"temp":26}' }
      ]
    },
    auth
  )
  check('function_call 与 function_call_output 输入项可转换为多轮对话', t3.status === 200 && t3.json?.output?.[0]?.type === 'message' && t3.json.output[0].content?.[0]?.text?.includes('Mock 回复'), JSON.stringify(t3.json).slice(0, 340))
  const e1 = await api('POST', '/v1/responses', { model: 'mock-chat' }, auth)
  check('缺少 input 返回 400 invalid_request', e1.status === 400 && e1.json?.error?.type === 'invalid_request_error', JSON.stringify(e1.json).slice(0, 180))
  const e2 = await api('POST', '/v1/responses', { model: 'mock-chat', input: [] }, auth)
  check('空 input 数组返回 400', e2.status === 400, JSON.stringify(e2.json).slice(0, 160))
  const e3 = await api('POST', '/v1/responses', { model: 'nope-model', input: 'hi' }, auth)
  check('未知模型返回 404 model_not_found', e3.status === 404 && e3.json?.error?.code === 'model_not_found', JSON.stringify(e3.json).slice(0, 200))
  const gw = await api('GET', '/api/gateway')
  const rlogs = (gw.json?.logs || []).filter((log) => log.api === 'responses')
  check(
    'Responses 请求写入网关日志并标注 api=responses',
    rlogs.some((log) => log.status === 'success' && !log.stream && log.modelResolved === 'mock-chat' && log.totalTokens === 12) &&
      rlogs.some((log) => log.stream && log.status === 'success' && log.totalTokens === 9) &&
      rlogs.some((log) => log.status === 'error' && log.httpStatus === 404),
    JSON.stringify(rlogs.slice(0, 2).map((log) => [log.stream, log.status, log.totalTokens])).slice(0, 260)
  )
}

async function testSkills(key) {
  section('Skills 仓库')
  const st0 = await api('GET', '/api/skills')
  check('GET /api/skills 初始为空且默认启用', st0.status === 200 && st0.json?.enabled === true && st0.json?.skills?.length === 0, JSON.stringify(st0.json).slice(0, 160))
  const badName = await api('POST', '/api/skills', { name: ' ', content: 'x' })
  check('Skill 名称为空返回 400', badName.status === 400, JSON.stringify(badName.json).slice(0, 160))
  const noContent = await api('POST', '/api/skills', { name: `empty-${SUFFIX}` })
  check('Skill 内容为空返回 400 invalid_input', noContent.status === 400 && noContent.json?.error === 'invalid_input', JSON.stringify(noContent.json).slice(0, 160))
  const name1 = `代码评审指南 ${SUFFIX}`
  const c1 = await api('POST', '/api/skills', {
    name: name1,
    description: '代码评审清单与流程',
    tags: ['dev', 'review'],
    content: '# 代码评审指南\n\n1. 先检查边界条件与空值处理\n2. 再检查错误处理与日志\n3. 最后检查测试覆盖'
  })
  const sk1 = c1.json?.skills?.find((skill) => skill.name === name1)
  if (sk1?.id) created.skills.push(sk1.id)
  check(
    'POST /api/skills 创建 Skill（slug 回退、标签与内容）',
    c1.status === 201 && /^skl_/.test(sk1?.id || '') && sk1?.slug === SUFFIX && sk1?.tags?.join(',') === 'dev,review' && sk1?.content?.includes('边界条件') && sk1?.description === '代码评审清单与流程',
    JSON.stringify(c1.json).slice(0, 320)
  )
  const dup = await api('POST', '/api/skills', { name: name1, content: 'dup' })
  check('同名 Skill 返回 409 already_exists', dup.status === 409 && dup.json?.error === 'already_exists', JSON.stringify(dup.json).slice(0, 160))
  const name2 = `Release Checklist ${SUFFIX}`
  const c2 = await api('POST', '/api/skills', { name: name2, description: '发布前检查', tags: ['ops'], content: '## 发布检查\n- [ ] 运行全部测试\n- [ ] 更新 CHANGELOG\n- [ ] 打标签并发布' })
  const sk2 = c2.json?.skills?.find((skill) => skill.name === name2)
  if (sk2?.id) created.skills.push(sk2.id)
  check('ASCII 名称生成小写 slug', c2.status === 201 && sk2?.slug === `release_checklist_${SUFFIX}`, JSON.stringify({ slug: sk2?.slug }).slice(0, 160))
  const p2 = await api('PATCH', `/api/skills/${sk2.id}`, { description: '发布前检查（更新）', tags: ['ops', 'release'] })
  const sk2b = p2.json?.skills?.find((skill) => skill.id === sk2.id)
  check('PATCH /api/skills/:id 更新描述与标签并保持 slug', p2.status === 200 && sk2b?.description === '发布前检查（更新）' && sk2b?.tags?.join(',') === 'ops,release' && sk2b?.slug === sk2.slug, JSON.stringify(sk2b).slice(0, 260))

  const tools = await mcpRequest(key, 'tools/list')
  const names = (tools.json?.result?.tools || []).map((tool) => tool.name)
  check('存在 Skill 时聚合网关暴露 skill_list 与 skill_get', names.includes('skill_list') && names.includes('skill_get'))
  const listM = await mcpRequest(key, 'tools/call', { name: 'skill_list', arguments: {} })
  const listed = listM.json?.result?.structuredContent?.skills || []
  check(
    'skill_list 返回技能元数据（不含正文）',
    listM.status === 200 && listed.length === 2 && listed.some((skill) => skill.id === sk1.id && skill.slug === SUFFIX) && listed.every((skill) => !('content' in skill)) && listM.json?.result?.content?.[0]?.text?.includes('Release Checklist'),
    JSON.stringify(listed).slice(0, 320)
  )
  const listTag = await mcpRequest(key, 'tools/call', { name: 'skill_list', arguments: { tag: 'ops' } })
  const listedTag = listTag.json?.result?.structuredContent?.skills || []
  check('skill_list 支持按 tag 过滤', listedTag.length === 1 && listedTag[0]?.id === sk2.id, JSON.stringify(listedTag).slice(0, 200))
  const getBySlug = await mcpRequest(key, 'tools/call', { name: 'skill_get', arguments: { name: SUFFIX } })
  check(
    'skill_get 按 slug 获取完整内容（structuredContent.skill.content + 文本）',
    getBySlug.status === 200 &&
      !getBySlug.json?.result?.isError &&
      getBySlug.json?.result?.structuredContent?.skill?.id === sk1.id &&
      getBySlug.json?.result?.structuredContent?.skill?.content?.includes('边界条件') &&
      getBySlug.json?.result?.content?.[0]?.text?.startsWith(`# ${name1}`),
    JSON.stringify(getBySlug.json).slice(0, 340)
  )
  const getById = await mcpRequest(key, 'tools/call', { name: 'skill_get', arguments: { name: sk2.id } })
  check('skill_get 也支持按 ID 或名称查找', getById.status === 200 && getById.json?.result?.structuredContent?.skill?.slug === sk2.slug)
  const getMissing = await mcpRequest(key, 'tools/call', { name: 'skill_get', arguments: { name: 'no-such-skill' } })
  check('获取不存在的 Skill 返回 isError', getMissing.status === 200 && getMissing.json?.result?.isError === true && /未找到 Skill/.test(getMissing.json?.result?.content?.[0]?.text || ''), JSON.stringify(getMissing.json).slice(0, 240))

  const httpList = await api('GET', '/v1/skills', undefined, { Authorization: `Bearer ${key}` })
  check('GET /v1/skills 返回元数据列表（不含 content）', httpList.status === 200 && httpList.json?.object === 'list' && httpList.json?.data?.length === 2 && httpList.json.data.every((skill) => !('content' in skill)), JSON.stringify(httpList.json).slice(0, 240))
  const httpGet = await api('GET', `/v1/skills/${sk2.slug}`, undefined, { Authorization: `Bearer ${key}` })
  check('GET /v1/skills/:ref 返回完整 Skill 内容', httpGet.status === 200 && httpGet.json?.slug === sk2.slug && httpGet.json?.content?.includes('更新 CHANGELOG'), JSON.stringify(httpGet.json).slice(0, 200))
  const httpNoAuth = await api('GET', '/v1/skills')
  check('未带网关密钥访问 /v1/skills 返回 401', httpNoAuth.status === 401 && httpNoAuth.json?.error?.code === 'invalid_api_key')
  const httpMissing = await api('GET', '/v1/skills/no-such', undefined, { Authorization: `Bearer ${key}` })
  check('GET /v1/skills/:ref 不存在返回 404 not_found', httpMissing.status === 404 && httpMissing.json?.error?.code === 'not_found')

  const gwLogs = await api('GET', '/api/mcp/gateway')
  const skillLogs = (gwLogs.json?.logs || []).filter((log) => log.serverId === 'builtin:skills')
  check(
    'Skills 工具调用写入聚合网关日志（来源「内置 Skills」）',
    skillLogs.some((log) => log.target === 'skill_list' && log.status === 'success' && log.serverName === '内置 Skills') && skillLogs.some((log) => log.target === 'skill_get' && log.status === 'success') && skillLogs.some((log) => log.target === 'skill_get' && log.status === 'error'),
    JSON.stringify(skillLogs.slice(0, 3).map((log) => [log.target, log.status])).slice(0, 200)
  )

  const off = await api('PATCH', '/api/skills', { enabled: false })
  const toolsOff = await mcpRequest(key, 'tools/list')
  const namesOff = (toolsOff.json?.result?.tools || []).map((tool) => tool.name)
  const httpOff = await api('GET', '/v1/skills', undefined, { Authorization: `Bearer ${key}` })
  const getOff = await mcpRequest(key, 'tools/call', { name: 'skill_get', arguments: { name: SUFFIX } })
  check(
    '停用 Skills 仓库后不再暴露 skill_list / skill_get 且 /v1/skills 返回空列表',
    off.status === 200 && off.json?.enabled === false && !namesOff.some((name) => name === 'skill_list' || name === 'skill_get') && httpOff.status === 200 && httpOff.json?.data?.length === 0 && getOff.json?.result?.isError === true,
    JSON.stringify({ enabled: off.json?.enabled, names: namesOff.slice(0, 6), get: getOff.json?.result?.content?.[0]?.text }).slice(0, 320)
  )
  const on = await api('PATCH', '/api/skills', { enabled: true })
  check('重新启用 Skills 仓库', on.status === 200 && on.json?.enabled === true)
  const del = await api('DELETE', `/api/skills/${sk2.id}`)
  created.skills = created.skills.filter((id) => id !== sk2.id)
  const listAfter = await api('GET', '/v1/skills', undefined, { Authorization: `Bearer ${key}` })
  check(
    'DELETE /api/skills/:id 删除后不再出现在列表与分发接口',
    del.status === 200 && del.json?.skills?.length === 1 && (listAfter.json?.data || []).length === 1 && listAfter.json.data[0]?.id === sk1.id,
    JSON.stringify({ skills: del.json?.skills?.length, data: listAfter.json?.data?.map((skill) => skill.slug) }).slice(0, 200)
  )
}

async function testToolPermissions(key) {
  section('MCP 网关 · 工具级权限')
  const gwState = await api('GET', '/api/mcp/gateway')
  const slugA = gwState.json?.servers?.find((server) => server.name === `Smoke Gateway A ${SUFFIX}`)?.slug
  const slugB = gwState.json?.servers?.find((server) => server.name === `Smoke Gateway B ${SUFFIX}`)?.slug
  check('前置：Smoke Gateway A/B 服务器 slug 可用', Boolean(slugA && slugB), JSON.stringify({ slugA, slugB }))
  const keyRes = await api('POST', '/api/gateway/keys', { name: `smoke-tool-scope-${SUFFIX}`, mcpAccess: 'all' })
  const scopedKey = keyRes.json?.key
  const scopedInfo = keyRes.json?.keyInfo
  if (scopedInfo?.id) created.keys.push(scopedInfo.id)
  const scopedName = `smoke-tool-scope-${SUFFIX}`
  const allow = ['web_search', `${slugB}__echo`]
  const patch = await api('PATCH', `/api/gateway/keys/${scopedInfo.id}`, { mcpTools: allow })
  check('PATCH /api/gateway/keys/:id 设置 mcpTools 工具白名单', patch.status === 200 && Array.isArray(patch.json?.keyInfo?.mcpTools) && patch.json.keyInfo.mcpTools.join(',') === allow.join(','), JSON.stringify(patch.json?.keyInfo?.mcpTools))
  const badPatch = await api('PATCH', `/api/gateway/keys/${scopedInfo.id}`, { mcpTools: 123 })
  check('非法 mcpTools 值返回 400', badPatch.status === 400 && badPatch.json?.error === 'invalid_input')

  const list = await mcpRequest(scopedKey, 'tools/list')
  const names = (list.json?.result?.tools || []).map((tool) => tool.name).sort()
  check('工具白名单生效：tools/list 只返回被允许的内置与服务器工具', list.status === 200 && names.length === 2 && names.includes('web_search') && names.includes(`${slugB}__echo`), JSON.stringify(names))
  const callAllowedUpstream = await mcpRequest(scopedKey, 'tools/call', { name: `${slugB}__echo`, arguments: { text: '权限测试' } })
  check('白名单内的服务器工具可正常调用', callAllowedUpstream.status === 200 && !callAllowedUpstream.json?.result?.isError && callAllowedUpstream.json?.result?.content?.[0]?.text === '回声：权限测试', JSON.stringify(callAllowedUpstream.json).slice(0, 220))
  const callDeniedUpstream = await mcpRequest(scopedKey, 'tools/call', { name: `${slugB}__roll_dice`, arguments: { sides: 6 } })
  check('同服务器未列出的工具被拒绝（isError 与可读提示）', callDeniedUpstream.status === 200 && callDeniedUpstream.json?.result?.isError === true && /未被授权调用工具/.test(callDeniedUpstream.json?.result?.content?.[0]?.text || ''), JSON.stringify(callDeniedUpstream.json?.result?.content?.[0]?.text).slice(0, 220))
  const callDeniedBuiltin = await mcpRequest(scopedKey, 'tools/call', { name: 'web_fetch', arguments: { url: 'https://example.com' } })
  check('未列出的内置工具同样被拒绝', callDeniedBuiltin.status === 200 && callDeniedBuiltin.json?.result?.isError === true && /未被授权调用工具/.test(callDeniedBuiltin.json?.result?.content?.[0]?.text || ''), JSON.stringify(callDeniedBuiltin.json?.result?.content?.[0]?.text).slice(0, 200))

  await api('PATCH', `/api/gateway/keys/${scopedInfo.id}`, { mcpTools: [] })
  const noneList = await mcpRequest(scopedKey, 'tools/list')
  const noneNames = (noneList.json?.result?.tools || []).map((tool) => tool.name)
  const noneCall = await mcpRequest(scopedKey, 'tools/call', { name: 'web_search', arguments: { query: 'x' } })
  check('mcpTools 为空数组时不允许任何工具', noneList.status === 200 && noneNames.length === 0 && noneCall.json?.result?.isError === true, JSON.stringify({ names: noneNames, call: noneCall.json?.result?.content?.[0]?.text }).slice(0, 220))

  const clear = await api('PATCH', `/api/gateway/keys/${scopedInfo.id}`, { mcpTools: null })
  const allList = await mcpRequest(scopedKey, 'tools/list')
  const allNames = (allList.json?.result?.tools || []).map((tool) => tool.name)
  check(
    'mcpTools=null 清除白名单后恢复全部工具',
    clear.status === 200 && clear.json?.keyInfo?.mcpTools === null && allNames.includes('web_search') && allNames.includes(`${slugA}__echo`) && allNames.length > 5,
    JSON.stringify({ mcpTools: clear.json?.keyInfo?.mcpTools, count: allNames.length })
  )
  const logs = await api('GET', '/api/mcp/gateway')
  const deniedLogs = (logs.json?.logs || []).filter((log) => log.keyName === scopedName && log.status === 'error' && /未被授权调用该工具/.test(log.error || ''))
  check('越权工具调用写入聚合网关日志（错误原因可读）', deniedLogs.length >= 3 && deniedLogs.some((log) => log.target === `${slugB}__roll_dice`), JSON.stringify(deniedLogs.slice(0, 2).map((log) => [log.target, log.error])).slice(0, 320))
}

async function testGovernance(key, keyInfo, openaiProvider) {
  section('模型路由与治理（别名 / 重试 / 回退 / 配额 / 用量费用 / 审计）')
  const auth = { Authorization: `Bearer ${key}` }
  const r0 = await api('GET', '/api/routing')
  check(
    'GET /api/routing 返回默认别名与路由设置',
    r0.status === 200 && Array.isArray(r0.json?.aliases) && r0.json.aliases.length === 0 && r0.json?.settings?.retries === 0 && r0.json?.settings?.fallbackEnabled === false && Array.isArray(r0.json?.settings?.fallbackModels) && Array.isArray(r0.json?.settings?.pricing),
    JSON.stringify(r0.json).slice(0, 260)
  )
  const badAlias = await api('POST', '/api/aliases', { alias: 'bad alias:name', target: 'mock-chat' })
  const badAliasSpace = await api('POST', '/api/aliases', { alias: 'bad  alias', target: 'mock-chat' })
  check(
    '非法别名（冒号 / 连续空格）返回 400',
    badAlias.status === 400 && badAlias.json?.error === 'invalid_input' && badAliasSpace.status === 400 && badAliasSpace.json?.error === 'invalid_input',
    JSON.stringify({ colon: badAlias.status, doubleSpace: badAliasSpace.status }).slice(0, 180)
  )
  const badTarget = await api('POST', '/api/aliases', { alias: `alias-bad-${SUFFIX}`, target: 'nope-model' })
  check('别名目标不存在返回 400 model_not_found', badTarget.status === 400 && badTarget.json?.error === 'model_not_found', JSON.stringify(badTarget.json).slice(0, 200))
  const unexposedTarget = await api('POST', '/api/aliases', { alias: `alias-unexposed-${SUFFIX}`, target: 'mock-unexposed' })
  check('别名不能指向未开启对外显示的模型（400 model_not_found）', unexposedTarget.status === 400 && unexposedTarget.json?.error === 'model_not_found', JSON.stringify(unexposedTarget.json).slice(0, 200))
  const aliasOverExposed = await api('POST', '/api/aliases', { alias: 'mock-chat', target: 'gemini-mock' })
  check('别名不能与对外显示的模型重名（409 already_exists）', aliasOverExposed.status === 409 && aliasOverExposed.json?.error === 'already_exists', JSON.stringify(aliasOverExposed.json).slice(0, 200))
  const aliasName = `claude-sonnet-4-5-${SUFFIX}`
  const createdRes = await api('POST', '/api/aliases', { alias: aliasName, target: 'mock-chat' })
  const aliasRec = createdRes.json?.aliases?.find((item) => item.alias === aliasName)
  if (aliasRec?.id) created.aliasIds.push(aliasRec.id)
  check('POST /api/aliases 创建模型别名', createdRes.status === 201 && /^alias_/.test(aliasRec?.id || '') && aliasRec?.target === 'mock-chat', JSON.stringify(createdRes.json).slice(0, 260))
  const dupAlias = await api('POST', '/api/aliases', { alias: aliasName, target: 'mock-chat' })
  check('重复别名返回 409 already_exists', dupAlias.status === 409 && dupAlias.json?.error === 'already_exists', JSON.stringify(dupAlias.json).slice(0, 160))
  const targetAlias = await api('POST', '/api/aliases', { alias: `alias-chain-${SUFFIX}`, target: aliasName })
  check('别名目标指向另一个别名被拒绝（400 invalid_input）', targetAlias.status === 400 && targetAlias.json?.error === 'invalid_input', JSON.stringify(targetAlias.json).slice(0, 200))

  const viaAlias = await api('POST', '/v1/chat/completions', { model: aliasName, messages: [{ role: 'user', content: '别名测试' }] }, auth)
  check('通过模型别名调用 /v1/chat/completions 成功', viaAlias.status === 200 && viaAlias.json?.choices?.[0]?.message?.content?.includes('Mock 回复'), JSON.stringify(viaAlias.json).slice(0, 240))
  const gwLogsAfterAlias = await api('GET', '/api/gateway')
  const aliasLog = (gwLogsAfterAlias.json?.logs || []).find((log) => log.api !== 'anthropic' && log.api !== 'responses' && log.modelRequested === aliasName && log.status === 'success')
  check('日志记录原始请求模型、别名与实际解析模型', aliasLog?.modelResolved === 'mock-chat' && aliasLog?.alias === aliasName && aliasLog?.providerId === openaiProvider.id, JSON.stringify(aliasLog).slice(0, 320))
  const viaAliasAnthropic = await api('POST', '/v1/messages', { model: aliasName, max_tokens: 64, messages: [{ role: 'user', content: '别名测试' }] }, auth)
  check('通过模型别名调用 /v1/messages 成功', viaAliasAnthropic.status === 200 && viaAliasAnthropic.json?.content?.[0]?.text?.includes('Mock 回复'), JSON.stringify(viaAliasAnthropic.json).slice(0, 240))
  const patchedAlias = await api('PATCH', `/api/aliases/${aliasRec.id}`, { alias: `${aliasName}-v2` })
  check('PATCH /api/aliases/:id 修改别名', patchedAlias.status === 200 && patchedAlias.json?.aliases?.some((item) => item.id === aliasRec.id && item.alias === `${aliasName}-v2` && item.target === 'mock-chat'))
  const oldAliasCall = await api('POST', '/v1/chat/completions', { model: aliasName, messages: [{ role: 'user', content: 'x' }] }, auth)
  check('旧别名失效返回 404 model_not_found', oldAliasCall.status === 404 && oldAliasCall.json?.error?.code === 'model_not_found', JSON.stringify(oldAliasCall.json).slice(0, 200))
  const deletedAlias = await api('DELETE', `/api/aliases/${aliasRec.id}`)
  created.aliasIds = created.aliasIds.filter((id) => id !== aliasRec.id)
  check('DELETE /api/aliases/:id 删除别名', deletedAlias.status === 200 && !deletedAlias.json?.aliases?.some((item) => item.id === aliasRec.id))

  // Chinese + single-space alias: trimmed on save and usable as the client `model` value.
  const cnAlias = `聊天 助手 ${SUFFIX}`
  const cnAliasRes = await api('POST', '/api/aliases', { alias: `  ${cnAlias}  `, target: 'mock-chat' })
  const cnAliasRec = cnAliasRes.json?.aliases?.find((item) => item.alias === cnAlias)
  if (cnAliasRec?.id) created.aliasIds.push(cnAliasRec.id)
  const viaCnAlias = await api('POST', '/v1/chat/completions', { model: cnAlias, messages: [{ role: 'user', content: '中文别名测试' }] }, auth)
  const cnAliasDeleted = cnAliasRec?.id ? await api('DELETE', `/api/aliases/${cnAliasRec.id}`) : { status: 0 }
  if (cnAliasRec?.id) created.aliasIds = created.aliasIds.filter((id) => id !== cnAliasRec.id)
  check(
    '别名支持中文与单个空格：自动去首尾空格、可正常调用并可删除',
    cnAliasRes.status === 201 &&
      Boolean(cnAliasRec?.id) &&
      cnAliasRec?.target === 'mock-chat' &&
      viaCnAlias.status === 200 &&
      viaCnAlias.json?.choices?.[0]?.message?.content?.includes('Mock 回复') &&
      cnAliasDeleted.status === 200,
    JSON.stringify({ status: cnAliasRes.status, alias: cnAliasRec, call: viaCnAlias.status, del: cnAliasDeleted.status }).slice(0, 320)
  )

  // Retry & fallback
  await api('PATCH', '/api/routing', { retries: 0, fallbackEnabled: false, fallbackModels: [] })
  mockUpstreamCalls.length = 0
  const failOnly = await api('POST', '/v1/chat/completions', { model: 'mock-chat', messages: [{ role: 'user', content: 'trigger-500 基础失败' }] }, auth)
  check('未开启重试 / 回退时上游 500 直接失败并返回 502', failOnly.status === 502 && mockUpstreamCalls.length === 1, JSON.stringify({ status: failOnly.status, calls: mockUpstreamCalls.length }))
  const badRetries = await api('PATCH', '/api/routing', { retries: 9 })
  check('非法 retries 返回 400', badRetries.status === 400 && badRetries.json?.error === 'invalid_input', JSON.stringify(badRetries.json).slice(0, 160))
  const badFallback = await api('PATCH', '/api/routing', { fallbackModels: ['nope-model'] })
  check('回退模型不可用返回 400 model_not_found', badFallback.status === 400 && badFallback.json?.error === 'model_not_found', JSON.stringify(badFallback.json).slice(0, 200))

  mockUpstreamCalls.length = 0
  const retryOn = await api('PATCH', '/api/routing', { retries: 1, fallbackEnabled: false, fallbackModels: [] })
  const retryCall = await api('POST', '/v1/chat/completions', { model: 'mock-chat', messages: [{ role: 'user', content: 'trigger-500 重试' }] }, auth)
  const logsAfterRetry = await api('GET', '/api/gateway')
  const retryLog = (logsAfterRetry.json?.logs || []).find((log) => log.modelRequested === 'mock-chat' && log.status === 'error' && log.httpStatus === 502 && log.attempts === 2)
  check('开启 retries=1 后 5xx 重试一次（上游收到 2 次请求并记录 attempts=2）', retryCall.status === 502 && retryOn.status === 200 && mockUpstreamCalls.length === 2 && Boolean(retryLog), JSON.stringify({ status: retryCall.status, calls: mockUpstreamCalls.length }).slice(0, 240))

  mockUpstreamCalls.length = 0
  const fbOn = await api('PATCH', '/api/routing', { retries: 1, fallbackEnabled: true, fallbackModels: ['gemini-mock'] })
  const fbCall = await api('POST', '/v1/chat/completions', { model: 'mock-chat', messages: [{ role: 'user', content: 'trigger-500 回退' }] }, auth)
  const logsAfterFb = await api('GET', '/api/gateway')
  const fbLog = (logsAfterFb.json?.logs || [])[0]
  check(
    '主模型重试后仍失败时回退到 gemini-mock（响应成功、日志 fallbackUsed / attempts / 实际模型）',
    fbOn.status === 200 &&
      fbCall.status === 200 &&
      fbCall.json?.choices?.[0]?.message?.content === 'Gemini 回复' &&
      mockUpstreamCalls.length === 2 &&
      fbLog?.status === 'success' &&
      fbLog?.fallbackUsed === true &&
      fbLog?.attempts === 3 &&
      fbLog?.modelResolved === 'gemini-mock' &&
      String(fbLog?.providerName || '').startsWith('Smoke Gemini') &&
      fbLog?.modelRequested === 'mock-chat',
    JSON.stringify({ status: fbCall.status, calls: mockUpstreamCalls.length, log: fbLog }).slice(0, 460)
  )
  const fbAnthropic = await api('POST', '/v1/messages', { model: 'mock-chat', max_tokens: 64, messages: [{ role: 'user', content: 'trigger-500 回退' }] }, auth)
  check('/v1/messages 同样走重试 + 回退链路', fbAnthropic.status === 200 && fbAnthropic.json?.content?.[0]?.text === 'Gemini 回复', JSON.stringify(fbAnthropic.json).slice(0, 260))
  const unknownWithFb = await api('POST', '/v1/chat/completions', { model: 'nope-model', messages: [{ role: 'user', content: 'hi' }] }, auth)
  check('主模型解析失败（未知模型）不会触发回退，直接返回 404', unknownWithFb.status === 404 && unknownWithFb.json?.error?.code === 'model_not_found', JSON.stringify(unknownWithFb.json).slice(0, 200))
  await api('PATCH', '/api/routing', { retries: 0, fallbackEnabled: false, fallbackModels: [] })

  // Quotas
  const qKeyRes = await api('POST', '/api/gateway/keys', { name: `smoke-quota-${SUFFIX}` })
  const qKey = qKeyRes.json?.key
  const qInfo = qKeyRes.json?.keyInfo
  if (qInfo?.id) created.keys.push(qInfo.id)
  const qAuth = { Authorization: `Bearer ${qKey}` }
  const qPatch = await api('PATCH', `/api/gateway/keys/${qInfo.id}`, { limits: { dailyRequests: 2, monthlyTokens: 1000 } })
  check(
    'PATCH 密钥 limits 设置每日请求与每月 Token 配额',
    qPatch.status === 200 && qPatch.json?.keyInfo?.limits?.dailyRequests === 2 && qPatch.json?.keyInfo?.limits?.monthlyTokens === 1000 && qPatch.json?.keyInfo?.quotaUsage?.dayRequests === 0,
    JSON.stringify(qPatch.json?.keyInfo).slice(0, 260)
  )
  const qBad = await api('PATCH', `/api/gateway/keys/${qInfo.id}`, { limits: { dailyRequests: -5 } })
  check('非法配额返回 400', qBad.status === 400 && qBad.json?.error === 'invalid_input')
  const q1 = await api('POST', '/v1/chat/completions', { model: 'mock-chat', messages: [{ role: 'user', content: '配额 1' }] }, qAuth)
  const q2 = await api('POST', '/v1/chat/completions', { model: 'mock-chat', messages: [{ role: 'user', content: '配额 2' }] }, qAuth)
  const q3 = await api('POST', '/v1/chat/completions', { model: 'mock-chat', messages: [{ role: 'user', content: '配额 3' }] }, qAuth)
  check(
    '超过每日请求配额后返回 429 quota_exceeded',
    q1.status === 200 && q2.status === 200 && q3.status === 429 && q3.json?.error?.code === 'quota_exceeded' && /配额/.test(q3.json?.error?.message || ''),
    JSON.stringify({ s1: q1.status, s2: q2.status, s3: q3.status, err: q3.json?.error }).slice(0, 320)
  )
  const qState = await api('GET', '/api/gateway')
  const qKeyInfo = qState.json?.keys?.find((item) => item.id === qInfo.id)
  check('密钥配额用量实时统计（dayRequests=2、monthTokens=24）且 429 请求不计入', qKeyInfo?.quotaUsage?.dayRequests === 2 && qKeyInfo?.quotaUsage?.monthTokens === 24, JSON.stringify(qKeyInfo?.quotaUsage))
  await api('PATCH', `/api/gateway/keys/${qInfo.id}`, { limits: { dailyRequests: 0, monthlyTokens: 24 } })
  const q4 = await api('POST', '/v1/chat/completions', { model: 'mock-chat', messages: [{ role: 'user', content: '配额 月度' }] }, qAuth)
  check('超过每月 Token 配额返回 429（提示 Token 配额）', q4.status === 429 && q4.json?.error?.code === 'quota_exceeded' && /Token/.test(q4.json?.error?.message || ''), JSON.stringify(q4.json?.error).slice(0, 260))
  const qLimits = await api('PATCH', `/api/gateway/keys/${qInfo.id}`, { limits: { dailyRequests: 0, monthlyTokens: 0 } })
  const q5 = await api('POST', '/v1/chat/completions', { model: 'mock-chat', messages: [{ role: 'user', content: '配额 解除' }] }, qAuth)
  check('清除配额（0 / null）后恢复调用', qLimits.status === 200 && !qLimits.json?.keyInfo?.limits && q5.status === 200, JSON.stringify({ limits: qLimits.json?.keyInfo?.limits, status: q5.status }))

  // Usage dashboard & pricing
  const usage0 = await api('GET', '/api/usage')
  const chatBucket = (usage0.json?.byModel || []).find((item) => item.model === `${openaiProvider.id}:mock-chat`)
  const nowDate = new Date()
  const pad2 = (value) => String(value).padStart(2, '0')
  const todayKey = `${nowDate.getFullYear()}-${pad2(nowDate.getMonth() + 1)}-${pad2(nowDate.getDate())}`
  check(
    'GET /api/usage 返回累计请求 / Token、按模型与按日统计',
    usage0.status === 200 &&
      usage0.json?.totals?.requests > 10 &&
      usage0.json?.totals?.promptTokens > 0 &&
      Boolean(chatBucket) &&
      chatBucket.requests >= 2 &&
      chatBucket.promptTokens > 0 &&
      (usage0.json?.byDay || []).some((item) => item.day === todayKey && item.requests > 0) &&
      typeof usage0.json?.cost === 'number',
    JSON.stringify({ totals: usage0.json?.totals, chat: chatBucket }).slice(0, 340)
  )
  check(
    'GET /api/usage 统计缓存命中 Token（totals / 按模型 / 按日）',
    usage0.json?.totals?.cachedTokens > 0 &&
      usage0.json?.totals?.cachedTokens <= usage0.json?.totals?.promptTokens &&
      chatBucket?.cachedTokens > 0 &&
      chatBucket?.cachedTokens <= chatBucket?.promptTokens &&
      (usage0.json?.byDay || []).some((item) => item.day === todayKey && item.cachedTokens > 0),
    JSON.stringify({ totals: usage0.json?.totals, chat: chatBucket && { prompt: chatBucket.promptTokens, cached: chatBucket.cachedTokens } }).slice(0, 260)
  )
  const usagePerf = await api('GET', '/api/usage?days=30&stat=median')
  const perfOverall = usagePerf.json?.performance?.overall
  check(
    'GET /api/usage?days=30&stat=median 返回范围、Token 构成与性能聚合',
    usagePerf.status === 200 &&
      usagePerf.json?.range?.days === 30 &&
      usagePerf.json?.range?.offset === 0 &&
      usagePerf.json?.totals?.reasoningTokens > 0 &&
      usagePerf.json?.totals?.cacheWriteTokens > 0 &&
      (usagePerf.json?.byProvider || []).length >= 1 &&
      (usagePerf.json?.byDay || []).length === 30 &&
      perfOverall?.ttftMs?.samples >= 1 &&
      perfOverall.ttftMs.value !== null &&
      perfOverall?.speed?.samples >= 1 &&
      perfOverall.speed.value > 0 &&
      perfOverall?.durationMs?.samples >= 1 &&
      perfOverall.durationMs.value > 0 &&
      perfOverall?.thinkMs?.samples >= 1 &&
      perfOverall.thinkMs.value >= 10 &&
      (usagePerf.json?.performance?.byModel || []).length >= 2 &&
      usagePerf.json?.facets?.providers?.length >= 1 &&
      usagePerf.json?.facets?.models?.length >= 1,
    JSON.stringify({ range: usagePerf.json?.range, totals: usagePerf.json?.totals, perf: perfOverall, byDay: usagePerf.json?.byDay?.length }).slice(0, 420)
  )
  const providerUsage = await api('GET', `/api/usage?days=30&providerId=${encodeURIComponent(openaiProvider.id)}&modelKey=${encodeURIComponent(`${openaiProvider.id}:mock-chat`)}&stat=mean`)
  const pPerf = providerUsage.json?.performance
  check(
    'GET /api/usage 支持服务商 / 模型筛选与平均值口径',
    providerUsage.status === 200 &&
      (providerUsage.json?.byModel || []).length === 1 &&
      providerUsage.json.byModel[0]?.model === `${openaiProvider.id}:mock-chat` &&
      providerUsage.json?.totals?.requests > 0 &&
      providerUsage.json.totals.promptTokens > 0 &&
      (providerUsage.json?.byProvider || []).length === 1 &&
      providerUsage.json.byProvider[0]?.providerId === openaiProvider.id &&
      (providerUsage.json?.performance?.byModel || []).length === 1 &&
      pPerf?.stat === 'mean' &&
      pPerf?.overall?.durationMs?.samples > 0,
    JSON.stringify({ byModel: providerUsage.json?.byModel?.map((m) => m.model), providers: providerUsage.json?.byProvider?.map((p) => p.providerId), perf: pPerf?.stat }).slice(0, 300)
  )
  const allFiltered = await api('GET', `/api/usage?providerId=${encodeURIComponent(openaiProvider.id)}&modelKey=${encodeURIComponent(`${openaiProvider.id}:mock-chat`)}`)
  check(
    'GET /api/usage 累计模式按服务商 / 模型筛选不重复计数',
    allFiltered.status === 200 &&
      allFiltered.json?.range === undefined &&
      (allFiltered.json?.byModel || []).length === 1 &&
      allFiltered.json?.totals?.requests === allFiltered.json.byModel[0]?.requests &&
      allFiltered.json?.totals?.promptTokens === allFiltered.json.byModel[0]?.promptTokens &&
      allFiltered.json?.totals?.completionTokens === allFiltered.json.byModel[0]?.completionTokens &&
      Math.abs((allFiltered.json?.cost || 0) - (allFiltered.json?.byModel?.[0]?.cost || 0)) < 1e-9 &&
      (allFiltered.json?.byDay || []).length >= 1 &&
      allFiltered.json?.byDay?.reduce((sum, item) => sum + item.requests, 0) === allFiltered.json?.totals?.requests,
    JSON.stringify({ totals: allFiltered.json?.totals, model: allFiltered.json?.byModel?.[0], cost: allFiltered.json?.cost, dayRequests: allFiltered.json?.byDay?.reduce((sum, item) => sum + item.requests, 0) }).slice(0, 360)
  )
  const todayUsage = await api('GET', '/api/usage?days=1&offset=0')
  const prevUsage = await api('GET', '/api/usage?days=1&offset=1')
  check(
    'GET /api/usage 支持上一周期（offset）与空窗口补零',
    todayUsage.status === 200 &&
      todayUsage.json?.totals?.requests > 0 &&
      todayUsage.json?.byDay?.length === 1 &&
      todayUsage.json?.byDay?.[0]?.day === todayKey &&
      prevUsage.status === 200 &&
      prevUsage.json?.range?.offset === 1 &&
      prevUsage.json?.totals?.requests === 0 &&
      prevUsage.json?.byDay?.length === 1 &&
      prevUsage.json?.byDay?.[0]?.requests === 0 &&
      prevUsage.json?.byDay?.[0]?.day !== todayKey &&
      prevUsage.json?.range?.from < todayKey &&
      prevUsage.json?.range?.to < todayKey,
    JSON.stringify({ today: todayUsage.json?.totals?.requests, prev: prevUsage.json?.totals?.requests, prevRange: prevUsage.json?.range }).slice(0, 260)
  )
  check(
    'GET /api/usage 累计模式返回性能、分布与筛选项',
    usage0.json?.range === undefined &&
      usage0.json?.performance?.overall?.durationMs?.samples > 0 &&
      Array.isArray(usage0.json?.byProvider) &&
      usage0.json?.facets?.models?.length >= 2 &&
      usage0.json?.totals?.cacheWriteTokens > 0 &&
      usage0.json?.totals?.reasoningTokens > 0,
    JSON.stringify({ range: usage0.json?.range, perfSamples: usage0.json?.performance?.overall?.durationMs?.samples, facets: usage0.json?.facets?.models?.length }).slice(0, 260)
  )
  const pricePatch = await api('PATCH', '/api/routing', { pricingCurrency: 'USD', pricing: [{ model: 'mock-chat', inputPer1M: 1000, outputPer1M: 2000 }] })
  const usage1 = await api('GET', '/api/usage')
  const pricedBucket = (usage1.json?.byModel || []).find((item) => item.model === `${openaiProvider.id}:mock-chat`)
  const expectedCost = Math.round((((chatBucket?.promptTokens || 0) / 1e6) * 1000 + ((chatBucket?.completionTokens || 0) / 1e6) * 2000) * 1e5) / 1e5
  check(
    '配置模型单价后用量看板计算费用（输入 / 输出每百万 Token）',
    pricePatch.status === 200 && pricedBucket?.cost > 0 && usage1.json?.cost > 0 && Math.abs(pricedBucket.cost - expectedCost) < 0.0002 && usage1.json?.currency === 'USD',
    JSON.stringify({ cost: pricedBucket?.cost, expectedCost }).slice(0, 220)
  )
  const priceClear = await api('PATCH', '/api/routing', { pricing: [], pricingCurrency: 'USD' })
  check('清空单价配置后费用归零', priceClear.status === 200 && priceClear.json?.settings?.pricing?.length === 0, JSON.stringify(priceClear.json?.settings?.pricing))

  // Overview & audit
  const overview = await api('GET', '/api/overview')
  check(
    'GET /api/overview 汇总各服务计数、用量与最近审计',
    overview.status === 200 &&
      overview.json?.counts?.providers >= 1 &&
      overview.json?.counts?.enabledModels >= 5 &&
      overview.json?.counts?.gatewayEnabled === true &&
      overview.json?.counts?.aliases === 0 &&
      overview.json?.counts?.skills >= 1 &&
      typeof overview.json?.counts?.mcpServers === 'number' &&
      typeof overview.json?.counts?.knowledgeChunks === 'number' &&
      overview.json?.usage?.totals?.requests > 0 &&
      Array.isArray(overview.json?.audit),
    JSON.stringify(overview.json?.counts).slice(0, 320)
  )
  check(
    'GET /api/overview 的用量数据包含 Token 构成、分布与性能概览',
    overview.json?.usage?.totals?.reasoningTokens > 0 &&
      overview.json?.usage?.totals?.cacheWriteTokens > 0 &&
      (overview.json?.usage?.byProvider || []).length >= 1 &&
      overview.json?.usage?.performance?.overall?.ttftMs?.samples > 0 &&
      overview.json?.usage?.performance?.overall?.durationMs?.samples > 0,
    JSON.stringify({ totals: overview.json?.usage?.totals, perf: overview.json?.usage?.performance?.overall }).slice(0, 320)
  )
  const audit = await api('GET', '/api/audit')
  const auditLogs = audit.json?.logs || []
  check(
    '管理写操作写入审计日志（操作者、路径、状态；未授权的写请求也会记录）',
    audit.status === 200 &&
      auditLogs.some((log) => log.method === 'POST' && log.path === '/api/aliases' && log.ok === true && log.actor === 'admin-token') &&
      auditLogs.some((log) => log.method === 'PATCH' && log.path.startsWith('/api/gateway/keys/') && log.ok === true) &&
      auditLogs.some((log) => log.method === 'POST' && log.path === '/api/gateway/keys' && log.ok === false && log.status === 401 && log.actor === 'anonymous'),
    JSON.stringify(auditLogs.slice(0, 3).map((log) => [log.method, log.path, log.status, log.actor])).slice(0, 320)
  )
  const cleared = await api('DELETE', '/api/audit/logs')
  const auditAfter = await api('GET', '/api/audit')
  check(
    'DELETE /api/audit/logs 清空审计日志（仅保留本次清空操作自身）',
    cleared.status === 200 && (auditAfter.json?.logs || []).every((log) => log.method === 'DELETE' && log.path === '/api/audit/logs') && (auditAfter.json?.logs || []).length <= 1,
    JSON.stringify({ cleared: cleared.status, after: auditAfter.json?.logs }).slice(0, 260)
  )
}

// ---------------------------------------------------------------------------
// P3 extras: PDF extraction, IM channels, Mini Apps, backup / WebDAV
// ---------------------------------------------------------------------------

async function testPdfExtract(key) {
  section('PDF 文本层提取')
  const pdf = makePdf('Hello PDF Cherry')
  const ok = await api('POST', '/v1/documents/extract', { filename: 'sample.pdf', content_base64: pdf.toString('base64') }, { Authorization: `Bearer ${key}` })
  check(
    'POST /v1/documents/extract 解析 PDF 文本层（pdfjs-dist）',
    ok.status === 200 && ok.json?.format === 'pdf' && String(ok.json?.text || '').includes('Hello PDF Cherry') && ok.json?.chars === ok.json?.text?.length,
    JSON.stringify(ok.json).slice(0, 280)
  )
  const bad = await api('POST', '/api/documents/extract', { filename: 'broken.pdf', content_base64: Buffer.from('this is not a pdf').toString('base64') })
  check('损坏的 PDF 返回 400 invalid_document', bad.status === 400 && bad.json?.error === 'invalid_document', JSON.stringify(bad.json).slice(0, 240))

  const png = makeOcrPng('Hello OCR 2026')
  const imgOk = await api('POST', '/v1/documents/extract', { filename: 'note.png', content_base64: png.toString('base64'), ocr_lang: 'eng' }, { Authorization: `Bearer ${key}` })
  check(
    'POST /v1/documents/extract 对图片执行 OCR（PNG → 英文文本）',
    imgOk.status === 200 && imgOk.json?.format === 'image' && imgOk.json?.ocr === true && String(imgOk.json?.text || '').includes('Hello OCR 2026') && imgOk.json?.chars === imgOk.json?.text?.length,
    JSON.stringify(imgOk.json).slice(0, 280)
  )
  const multiLang = await api('POST', '/api/documents/extract', { filename: 'note.png', content_base64: png.toString('base64'), ocrLang: 'eng+chi_sim' })
  check(
    '多语言 OCR（eng+chi_sim）可同时加载并识别英文',
    multiLang.status === 200 && multiLang.json?.ocr === true && /Hello\s+OCR\s+2026/i.test(multiLang.json?.text || ''),
    JSON.stringify(multiLang.json).slice(0, 240)
  )
  const scanned = makeScannedPdf('Scanned OCR PDF 2026')
  const scanRes = await api('POST', '/api/documents/extract', { filename: 'scan.pdf', content_base64: scanned.toString('base64'), ocrLang: 'eng' })
  check(
    '扫描版 PDF（无文本层）自动栅格化并 OCR',
    scanRes.status === 200 && scanRes.json?.format === 'pdf' && scanRes.json?.ocr === true && scanRes.json?.pageCount === 1 && /Scanned\s+OCR\s+PDF\s+2026/i.test(scanRes.json?.text || ''),
    JSON.stringify(scanRes.json).slice(0, 280)
  )
  const badLang = await api('POST', '/api/documents/extract', { filename: 'note.png', content_base64: png.toString('base64'), ocrLang: 'klingon' })
  check('不支持的 OCR 语言返回 400 unsupported_ocr_language', badLang.status === 400 && badLang.json?.error === 'unsupported_ocr_language', JSON.stringify(badLang.json).slice(0, 220))
}

async function testChannels(mockUrl) {
  section('IM 双向频道（Webhook / Telegram）')
  const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms))
  const st0 = await api('GET', '/api/channels')
  check('GET /api/channels 初始为空', st0.status === 200 && Array.isArray(st0.json?.channels) && st0.json.channels.length === 0, JSON.stringify(st0.json).slice(0, 160))
  const noName = await api('POST', '/api/channels', { type: 'webhook', model: 'mock-chat' })
  check('频道名称为空返回 400', noName.status === 400, JSON.stringify(noName.json).slice(0, 160))
  const noToken = await api('POST', '/api/channels', { name: `tg-no-token-${SUFFIX}`, type: 'telegram', model: 'mock-chat' })
  check('Telegram 频道缺少 Bot Token 返回 400 invalid_input', noToken.status === 400 && noToken.json?.error === 'invalid_input', JSON.stringify(noToken.json).slice(0, 200))
  const badModel = await api('POST', '/api/channels', { name: `bad-model-${SUFFIX}`, type: 'webhook', model: 'nope-model' })
  check('频道模型不可用返回 400 model_not_found', badModel.status === 400 && badModel.json?.error === 'model_not_found', JSON.stringify(badModel.json).slice(0, 200))

  const hookName = `webhook-${SUFFIX}`
  const hookCreated = await api('POST', '/api/channels', { name: hookName, type: 'webhook', model: 'mock-chat', systemPrompt: '你是 IM 助手。', enabled: true })
  const hookCh = hookCreated.json?.channels?.find((c) => c.name === hookName)
  if (hookCh?.id) created.channels.push(hookCh.id)
  check('POST /api/channels 创建 Webhook 频道（令牌 + 系统提示词）', hookCreated.status === 201 && /^ch_/.test(hookCh?.id || '') && /^cht_/.test(hookCh?.webhookToken || '') && hookCh?.type === 'webhook' && hookCh?.messageCount === 0, JSON.stringify(hookCreated.json).slice(0, 320))

  const m1 = await api('POST', `/channels/${hookCh.webhookToken}/message`, { text: '你好，频道', sessionId: 's1' })
  check('POST /channels/:token/message 调模型并返回回复', m1.status === 200 && m1.json?.ok === true && m1.json?.sessionId === 's1' && m1.json?.reply?.includes('Mock 回复') && m1.json?.reply?.includes('你是 IM 助手') && m1.json?.reply?.includes('你好，频道'), JSON.stringify(m1.json).slice(0, 320))
  const m2 = await api('POST', `/channels/${hookCh.webhookToken}/message`, { text: '第二轮追问', sessionId: 's1' })
  check('同一 sessionId 复用历史上下文', m2.status === 200 && m2.json?.reply?.includes('第二轮追问') && m2.json?.reply?.includes('你好，频道'), String(m2.json?.reply || '').slice(0, 240))
  const m3 = await api('POST', `/channels/${hookCh.webhookToken}/message`, { text: '全新的会话', sessionId: 's2' })
  check('不同 sessionId 之间上下文隔离', m3.status === 200 && m3.json?.reply?.includes('全新的会话') && !m3.json?.reply?.includes('第二轮追问'), String(m3.json?.reply || '').slice(0, 240))
  const stateAfter = await api('GET', '/api/channels')
  const hookView = stateAfter.json?.channels?.find((c) => c.id === hookCh.id)
  check('频道累计消息数、最近回复与时间更新', hookView?.messageCount === 3 && Boolean(hookView?.lastMessageAt) && String(hookView?.lastReply || '').includes('Mock 回复') && !hookView?.lastError, JSON.stringify({ count: hookView?.messageCount, reply: hookView?.lastReply }).slice(0, 240))

  const badToken = await api('POST', '/channels/cht_not-a-real-token/message', { text: 'hi' })
  check('无效频道令牌返回 404 invalid_channel_token', badToken.status === 404 && badToken.json?.error === 'invalid_channel_token', JSON.stringify(badToken.json).slice(0, 200))
  const emptyText = await api('POST', `/channels/${hookCh.webhookToken}/message`, { text: '   ' })
  check('空消息返回 400 invalid_input', emptyText.status === 400 && emptyText.json?.error === 'invalid_input', JSON.stringify(emptyText.json).slice(0, 200))
  await api('PATCH', `/api/channels/${hookCh.id}`, { enabled: false })
  const disabledRes = await api('POST', `/channels/${hookCh.webhookToken}/message`, { text: '停用后' })
  check('停用的频道返回 403 channel_disabled', disabledRes.status === 403 && disabledRes.json?.error === 'channel_disabled', JSON.stringify(disabledRes.json).slice(0, 200))
  await api('PATCH', `/api/channels/${hookCh.id}`, { enabled: true })

  // Telegram polling via mock Bot API
  mockTelegram.updates.push({ update_id: 1001, message: { chat: { id: 42 }, text: '你好 Telegram' } })
  const tgName = `telegram-${SUFFIX}`
  const tgCreated = await api('POST', '/api/channels', { name: tgName, type: 'telegram', botToken: 'test-bot-token', apiBaseUrl: `${mockUrl}/telegram`, model: 'mock-chat', systemPrompt: 'TG 助手', enabled: true })
  const tgCh = tgCreated.json?.channels?.find((c) => c.name === tgName)
  if (tgCh?.id) created.channels.push(tgCh.id)
  check('POST /api/channels 创建 Telegram 频道并开始轮询', tgCreated.status === 201 && tgCh?.type === 'telegram' && tgCh?.telegram?.botToken === 'test-bot-token' && tgCh?.telegram?.apiBaseUrl === `${mockUrl}/telegram` && tgCh?.status === 'polling', JSON.stringify(tgCh).slice(0, 300))
  let sent = null
  let tgView = null
  for (let i = 0; i < 40; i++) {
    await wait(100)
    if (mockTelegram.sent.length === 0) continue
    const st = await api('GET', '/api/channels')
    tgView = st.json?.channels?.find((c) => c.id === tgCh.id)
    if (tgView?.messageCount >= 1) {
      sent = mockTelegram.sent[0]
      break
    }
  }
  check(
    'Telegram 轮询收到消息 → 调模型 → sendMessage 回复并更新频道状态',
    Boolean(sent) && sent.chat_id === 42 && String(sent.text || '').includes('Mock 回复') && String(sent.text || '').includes('你好 Telegram') && String(sent.text || '').includes('TG 助手') && tgView?.messageCount >= 1 && Boolean(tgView?.lastMessageAt) && !tgView?.lastError && tgView?.status === 'polling',
    JSON.stringify({ sent, tgView }).slice(0, 420)
  )
  await api('PATCH', `/api/channels/${tgCh.id}`, { enabled: false, systemPrompt: 'TG 助手（更新）' })
  const tgStopped = (await api('GET', '/api/channels')).json?.channels?.find((c) => c.id === tgCh.id)
  check('停用 Telegram 频道后停止轮询并保存修改', tgStopped?.enabled === false && tgStopped?.status === 'idle' && tgStopped?.systemPrompt === 'TG 助手（更新）', JSON.stringify({ enabled: tgStopped?.enabled, status: tgStopped?.status }).slice(0, 160))

  const gw = await api('GET', '/api/gateway')
  const channelLogs = (gw.json?.logs || []).filter((log) => String(log.keyName || '').includes(hookName))
  check(
    '频道模型调用写入 /v1 网关日志（keyName 含频道名）',
    gw.status === 200 && channelLogs.length >= 3 && channelLogs.every((log) => log.modelRequested === 'mock-chat' && log.status === 'success'),
    JSON.stringify({ total: channelLogs.length, sample: channelLogs[0] }).slice(0, 320)
  )
}

async function testMiniApps(key) {
  section('Mini Apps（沙箱托管）')
  const st0 = await api('GET', '/api/apps')
  check('GET /api/apps 初始为空且默认启用', st0.status === 200 && st0.json?.enabled === true && st0.json?.apps?.length === 0, JSON.stringify(st0.json).slice(0, 160))
  const badHtml = await api('POST', '/api/apps', { name: `no-html-${SUFFIX}`, html: '   ' })
  check('HTML 为空返回 400 invalid_input', badHtml.status === 400 && badHtml.json?.error === 'invalid_input', JSON.stringify(badHtml.json).slice(0, 160))
  const appName = `Chat 小工具 ${SUFFIX}`
  const html1 = '<!doctype html><html><head><title>Mini</title></head><body><h1>Hello Mini App</h1><script>window.__x = 1</script></body></html>'
  const c1 = await api('POST', '/api/apps', { name: appName, description: '简单聊天页面', html: html1 })
  const app1 = c1.json?.apps?.find((a) => a.name === appName)
  if (app1?.id) created.apps.push(app1.id)
  check('POST /api/apps 创建 Mini App（slug 取名称 ASCII 部分）', c1.status === 201 && /^app_/.test(app1?.id || '') && app1?.slug === `chat-${SUFFIX}` && app1?.enabled === true && app1?.description === '简单聊天页面', JSON.stringify(c1.json).slice(0, 280))
  const dup = await api('POST', '/api/apps', { name: appName, html: '<html></html>' })
  check('同名 Mini App 返回 409 already_exists', dup.status === 409 && dup.json?.error === 'already_exists', JSON.stringify(dup.json).slice(0, 160))
  const pub = await api('GET', `/apps/${app1.slug}`)
  check(
    'GET /apps/:slug 公开返回 HTML 并带 CSP sandbox（不含 allow-same-origin）',
    pub.status === 200 && /text\/html/.test(pub.headers.get('content-type') || '') && pub.text.includes('Hello Mini App') && /sandbox/.test(pub.headers.get('content-security-policy') || '') && !/allow-same-origin/.test(pub.headers.get('content-security-policy') || ''),
    JSON.stringify({ status: pub.status, csp: pub.headers.get('content-security-policy') }).slice(0, 240)
  )
  const patch = await api('PATCH', `/api/apps/${app1.id}`, { description: '更新后的描述' })
  const app1b = patch.json?.apps?.find((a) => a.id === app1.id)
  check('PATCH /api/apps/:id 更新描述并保持 slug', patch.status === 200 && app1b?.description === '更新后的描述' && app1b?.slug === app1.slug, JSON.stringify(app1b).slice(0, 220))
  const off = await api('PATCH', '/api/apps', { enabled: false })
  const offPub = await api('GET', `/apps/${app1.slug}`)
  check('停用 Mini Apps 后公开地址返回 404', off.status === 200 && off.json?.enabled === false && offPub.status === 404)
  await api('PATCH', '/api/apps', { enabled: true })
  const name2 = `Release Notes ${SUFFIX}`
  const c2 = await api('POST', '/api/apps', { name: name2, html: '<html><body>v2</body></html>', enabled: false })
  const app2 = c2.json?.apps?.find((a) => a.name === name2)
  if (app2?.id) created.apps.push(app2.id)
  const disabledPub = await api('GET', `/apps/${app2.slug}`)
  const del = await api('DELETE', `/api/apps/${app2.id}`)
  created.apps = created.apps.filter((id) => id !== app2.id)
  check('停用的单个 Mini App 不可公开访问；删除后列表移除', c2.status === 201 && app2?.slug === `release-notes-${SUFFIX}` && disabledPub.status === 404 && del.status === 200 && !del.json?.apps?.some((a) => a.id === app2.id))
  const unknown = await api('GET', '/apps/no-such-app')
  check('不存在的 Mini App 返回 404', unknown.status === 404)
  const noAdmin = await api('POST', '/api/apps', { name: 'x', html: '<html></html>' }, {}, { noAdmin: true })
  check('未带管理员令牌创建 Mini App 返回 401', noAdmin.status === 401 && noAdmin.json?.error === 'admin_auth_required')

  // ---- Mini Apps 通过 MCP 管理（AI 生成 / 读取 / 修改 / 删除） ----
  section('Mini Apps · MCP 管理工具')
  const miniNames = ['mini_app_list', 'mini_app_get', 'mini_app_create', 'mini_app_update', 'mini_app_delete']
  const mcpList = await mcpRequest(key, 'tools/list')
  const mcpToolNames = (mcpList.json?.result?.tools || []).map((t) => t.name)
  check(
    'Mini Apps 启用时 MCP 聚合网关暴露 mini_app_* 工具',
    mcpList.status === 200 && miniNames.every((name) => mcpToolNames.includes(name)),
    JSON.stringify(mcpToolNames).slice(0, 360)
  )

  const mcpCreateName = `MCP 生成应用 ${SUFFIX}`
  const mcpHtml1 = '<!doctype html><html><head><meta charset="utf-8"><title>MCP App</title></head><body><h1>MCP Mini App v1</h1></body></html>'
  const mcpCreate = await mcpRequest(key, 'tools/call', { name: 'mini_app_create', arguments: { name: mcpCreateName, description: '由 AI 通过 MCP 创建', html: mcpHtml1 } })
  const createdApp = mcpCreate.json?.result?.structuredContent?.app
  check(
    'mini_app_create 通过 MCP 创建 Mini App 并返回 id / slug / 公开地址',
    mcpCreate.status === 200 &&
      !mcpCreate.json?.result?.isError &&
      /^app_/.test(createdApp?.id || '') &&
      createdApp?.slug === `mcp-${SUFFIX}` &&
      String(createdApp?.publicUrl || '').endsWith(`/apps/${createdApp?.slug}`) &&
      createdApp?.htmlChars === mcpHtml1.length &&
      mcpCreate.json?.result?.content?.[0]?.text?.includes('已创建 Mini App'),
    JSON.stringify(mcpCreate.json?.result).slice(0, 480)
  )
  const mcpPublic1 = await api('GET', `/apps/${createdApp.slug}`)
  check(
    'MCP 创建的 Mini App 可公开访问并带 CSP 沙箱',
    mcpPublic1.status === 200 && mcpPublic1.text.includes('MCP Mini App v1') && /sandbox/.test(mcpPublic1.headers.get('content-security-policy') || '') && !/allow-same-origin/.test(mcpPublic1.headers.get('content-security-policy') || ''),
    JSON.stringify({ status: mcpPublic1.status }).slice(0, 160)
  )

  const mcpListApps = await mcpRequest(key, 'tools/call', { name: 'mini_app_list', arguments: {} })
  const listedApps = mcpListApps.json?.result?.structuredContent?.apps || []
  check(
    'mini_app_list 返回应用元数据（不含 HTML 正文）',
    mcpListApps.status === 200 &&
      !mcpListApps.json?.result?.isError &&
      listedApps.some((a) => a.id === createdApp.id && a.slug === createdApp.slug && a.htmlChars === mcpHtml1.length) &&
      listedApps.every((a) => !('html' in a)),
    JSON.stringify(listedApps).slice(0, 420)
  )

  const mcpGet = await mcpRequest(key, 'tools/call', { name: 'mini_app_get', arguments: { slug: createdApp.slug } })
  check(
    'mini_app_get 按 slug 返回完整 HTML',
    mcpGet.status === 200 &&
      !mcpGet.json?.result?.isError &&
      mcpGet.json?.result?.structuredContent?.app?.id === createdApp.id &&
      mcpGet.json?.result?.structuredContent?.app?.html === mcpHtml1 &&
      String(mcpGet.json?.result?.content?.[0]?.text || '').includes('MCP Mini App v1'),
    JSON.stringify(mcpGet.json?.result?.structuredContent).slice(0, 320)
  )

  const mcpHtml2 = '<!doctype html><html><head><meta charset="utf-8"><title>MCP App v2</title></head><body><h1>MCP Mini App v2</h1></body></html>'
  const mcpUpdate = await mcpRequest(key, 'tools/call', {
    name: 'mini_app_update',
    arguments: { id: createdApp.id, name: `${mcpCreateName} v2`, description: 'AI 更新后的描述', html: mcpHtml2 }
  })
  const updatedApp = mcpUpdate.json?.result?.structuredContent?.app
  check(
    'mini_app_update 按 id 修改名称 / 描述 / HTML，并在改名后返回新 slug 与公开地址',
    mcpUpdate.status === 200 &&
      !mcpUpdate.json?.result?.isError &&
      updatedApp?.id === createdApp.id &&
      updatedApp?.name === `${mcpCreateName} v2` &&
      updatedApp?.description === 'AI 更新后的描述' &&
      updatedApp?.slug === `mcp-${SUFFIX}-v2` &&
      updatedApp?.htmlChars === mcpHtml2.length &&
      mcpUpdate.json?.result?.structuredContent?.slugChanged === true &&
      String(updatedApp?.publicUrl || '').endsWith(`/apps/${updatedApp?.slug}`),
    JSON.stringify(mcpUpdate.json?.result).slice(0, 520)
  )
  const oldSlugPub = await api('GET', `/apps/${createdApp.slug}`)
  const newSlugPub = await api('GET', `/apps/${updatedApp.slug}`)
  check(
    '改名后旧 slug 失效，新 slug 返回更新后的 HTML',
    oldSlugPub.status === 404 && newSlugPub.status === 200 && newSlugPub.text.includes('MCP Mini App v2'),
    JSON.stringify({ old: oldSlugPub.status, updated: newSlugPub.status }).slice(0, 160)
  )

  const mcpBadUpdate = await mcpRequest(key, 'tools/call', { name: 'mini_app_update', arguments: { id: createdApp.id } })
  const mcpGetMissing = await mcpRequest(key, 'tools/call', { name: 'mini_app_get', arguments: { slug: 'no-such-mini-app' } })
  check(
    'MCP Mini App 工具校验错误返回 isError 与可读提示（无变更字段 / 应用不存在）',
    mcpBadUpdate.status === 200 &&
      mcpBadUpdate.json?.result?.isError === true &&
      /至少提供/.test(mcpBadUpdate.json?.result?.content?.[0]?.text || '') &&
      mcpGetMissing.status === 200 &&
      mcpGetMissing.json?.result?.isError === true &&
      /未找到/.test(mcpGetMissing.json?.result?.content?.[0]?.text || ''),
    JSON.stringify({ badUpdate: mcpBadUpdate.json?.result?.content?.[0]?.text, missing: mcpGetMissing.json?.result?.content?.[0]?.text }).slice(0, 320)
  )

  // Per-key mcpTools allowlist: only mini_app_list is visible/callable for the scoped key.
  const scopedKeyRes = await api('POST', '/api/gateway/keys', { name: `smoke-mini-scope-${SUFFIX}`, mcpAccess: 'all' })
  const scopedKey = scopedKeyRes.json?.key
  const scopedKeyInfo = scopedKeyRes.json?.keyInfo
  if (scopedKeyInfo?.id) {
    created.keys.push(scopedKeyInfo.id)
    await api('PATCH', `/api/gateway/keys/${scopedKeyInfo.id}`, { mcpTools: ['mini_app_list'] })
  }
  const scopedTools = await mcpRequest(scopedKey, 'tools/list')
  const scopedNames = (scopedTools.json?.result?.tools || []).map((t) => t.name)
  const scopedDenied = await mcpRequest(scopedKey, 'tools/call', { name: 'mini_app_create', arguments: { name: 'nope', html: '<html></html>' } })
  check(
    '密钥 mcpTools 白名单可只放开 mini_app_list 并拒绝写入工具',
    scopedTools.status === 200 &&
      scopedNames.length === 1 &&
      scopedNames[0] === 'mini_app_list' &&
      scopedDenied.status === 200 &&
      scopedDenied.json?.result?.isError === true &&
      /未被授权/.test(scopedDenied.json?.result?.content?.[0]?.text || ''),
    JSON.stringify({ scopedNames, denied: scopedDenied.json?.result?.content?.[0]?.text }).slice(0, 320)
  )
  if (scopedKeyInfo?.id) {
    await api('DELETE', `/api/gateway/keys/${scopedKeyInfo.id}`)
    created.keys = created.keys.filter((id) => id !== scopedKeyInfo.id)
  }

  // Global switch off hides Mini App MCP tools.
  await api('PATCH', '/api/apps', { enabled: false })
  const toolsMiniOff = await mcpRequest(key, 'tools/list')
  const namesMiniOff = (toolsMiniOff.json?.result?.tools || []).map((t) => t.name)
  await api('PATCH', '/api/apps', { enabled: true })
  check(
    '全局停用 Mini Apps 后不再暴露 mini_app_* MCP 工具',
    toolsMiniOff.status === 200 && !namesMiniOff.some((name) => name.startsWith('mini_app_')),
    JSON.stringify(namesMiniOff.filter((n) => n.startsWith('mini_app_'))).slice(0, 200)
  )

  const mcpDelete = await mcpRequest(key, 'tools/call', { name: 'mini_app_delete', arguments: { slug: updatedApp.slug } })
  const pubAfterDelete = await api('GET', `/apps/${updatedApp.slug}`)
  check(
    'mini_app_delete 删除 Mini App，公开地址随即返回 404',
    mcpDelete.status === 200 &&
      !mcpDelete.json?.result?.isError &&
      mcpDelete.json?.result?.structuredContent?.deleted === true &&
      mcpDelete.json?.result?.structuredContent?.app?.id === createdApp.id &&
      pubAfterDelete.status === 404,
    JSON.stringify(mcpDelete.json?.result).slice(0, 320)
  )

  const miniLogs = ((await api('GET', '/api/mcp/gateway')).json?.logs || []).filter((log) => log.serverId === 'builtin:mini-apps')
  check(
    'Mini Apps MCP 调用写入聚合网关日志（不记录完整 HTML）',
    miniLogs.some((log) => log.target === 'mini_app_create' && log.status === 'success') &&
      miniLogs.some((log) => log.target === 'mini_app_update' && log.status === 'success') &&
      miniLogs.some((log) => log.target === 'mini_app_delete' && log.status === 'success') &&
      !JSON.stringify(miniLogs).includes('MCP Mini App v1') &&
      !JSON.stringify(miniLogs).includes('MCP Mini App v2'),
    JSON.stringify(miniLogs.slice(0, 3)).slice(0, 400)
  )
}

async function testNewFeatures(key, mockUrl) {
  section('非对话模型兼容 / 模型用途筛选 / 逐模型提供商重写 / 密钥复制与轮转')
  const auth = { Authorization: `Bearer ${key}` }

  // --- Provider with non-chat models: auto metadata + kind-aware connection tests ---
  const pRes = await api('POST', '/api/providers', {
    name: `Smoke Extras ${SUFFIX}`,
    protocol: 'openai',
    baseUrl: `${mockUrl}/v1`,
    apiKey: 'test-key',
    models: [
      { id: 'mock-chat-2', name: 'Chat 2' },
      { id: 'BAAI/bge-m3' },
      { id: 'Pro/BAAI/bge-m3' },
      { id: 'BAAI/bge-reranker-v2-m3' },
      { id: 'Kwai-Kolors/Kolors' },
      { id: 'FunAudioLLM/SenseVoiceSmall' }
    ]
  })
  const pid = pRes.json?.provider?.id
  if (pid) created.providers.push(pid)
  const models0 = pRes.json?.provider?.models || []
  const find0 = (id) => models0.find((m) => m.id === id)
  check(
    '添加非对话模型时按 ID 自动补齐用途元数据（embedding / rerank / image / transcription）',
    pRes.status === 201 &&
      find0('BAAI/bge-m3')?.capabilities?.includes('embedding') &&
      find0('BAAI/bge-m3')?.outputModalities?.includes('vector') &&
      find0('BAAI/bge-reranker-v2-m3')?.capabilities?.includes('rerank') &&
      find0('Kwai-Kolors/Kolors')?.capabilities?.includes('image-generation') &&
      find0('Kwai-Kolors/Kolors')?.outputModalities?.includes('image') &&
      find0('FunAudioLLM/SenseVoiceSmall')?.capabilities?.includes('audio-transcript') &&
      find0('FunAudioLLM/SenseVoiceSmall')?.inputModalities?.includes('audio') &&
      find0('FunAudioLLM/SenseVoiceSmall')?.outputModalities?.includes('text') &&
      !find0('mock-chat-2')?.capabilities,
    JSON.stringify(models0.map((m) => [m.id, m.capabilities, m.outputModalities])).slice(0, 600)
  )

  const kindTests = [
    ['BAAI/bge-m3', 'embedding', '/embeddings', '向量嵌入'],
    ['BAAI/bge-reranker-v2-m3', 'rerank', '/rerank', '重排序'],
    ['Kwai-Kolors/Kolors', 'image', '/images/generations', '图像生成'],
    ['FunAudioLLM/SenseVoiceSmall', 'transcription', '/audio/transcriptions', '语音识别'],
    ['mock-chat-2', 'chat', '/chat/completions', '对话']
  ]
  for (const [id, kind, endpoint, label] of kindTests) {
    const r = await api('POST', `/api/providers/${pid}/models/test`, { modelId: id })
    check(
      `连接测试按模型用途选择接口：${id} → ${endpoint}`,
      r.status === 200 &&
        r.json?.ok === true &&
        r.json?.kind === kind &&
        r.json?.endpoint === endpoint &&
        (r.json?.message || '').includes(label) &&
        (kind !== 'image' || (r.json?.message || '').includes('已生成 1 张测试图')),
      JSON.stringify(r.json).slice(0, 360)
    )
  }

  // --- Fetch-models auto metadata for opaque OpenAI-compatible model lists ---
  const catRes = await api('POST', '/api/providers', {
    name: `Smoke CatalogV2 ${SUFFIX}`,
    protocol: 'openai',
    baseUrl: `${mockUrl}/catalog-v2`,
    apiKey: 'test-key',
    models: []
  })
  const catId = catRes.json?.provider?.id
  if (catId) created.providers.push(catId)
  const fetched = await api('POST', `/api/providers/${catId}/fetch-models`, {})
  const fList = fetched.json?.models || []
  const fFind = (id) => fList.find((m) => m.id === id)
  check(
    '从上游 /models 拉取无元数据模型时自动推断用途元数据，并按内置目录补全已知模型参数',
    fetched.status === 200 &&
      fList.length === 6 &&
      fFind('BAAI/bge-m3')?.capabilities?.includes('embedding') &&
      fFind('BAAI/bge-m3')?.outputModalities?.includes('vector') &&
      fFind('BAAI/bge-reranker-v2-m3')?.capabilities?.includes('rerank') &&
      fFind('Kwai-Kolors/Kolors')?.outputModalities?.includes('image') &&
      fFind('FunAudioLLM/SenseVoiceSmall')?.inputModalities?.includes('audio') &&
      fFind('gemini-3.5-flash-lite')?.contextWindow === 1048576 &&
      fFind('gemini-3.5-flash-lite')?.maxOutputTokens === 65536 &&
      fFind('gemini-3.5-flash-lite')?.capabilities?.includes('reasoning') &&
      fFind('gemini-3.5-flash-lite')?.name === 'Gemini 3.5 Flash Lite' &&
      fFind('plain-chat')?.capabilities === undefined &&
      fFind('plain-chat')?.outputModalities === undefined,
    JSON.stringify(fList.map((m) => [m.id, m.name, m.contextWindow, m.maxOutputTokens, m.capabilities, m.outputModalities])).slice(0, 700)
  )

  // --- Knowledge / memory embedding model list filtering ---
  const kState = await api('GET', '/api/knowledge')
  const kOpts = kState.json?.embeddingModels || []
  const kIds = kOpts.map((m) => m.id)
  const mState = await api('GET', '/api/memory')
  const mIds = (mState.json?.embeddingModels || []).map((m) => m.id)
  check(
    '知识库 Embedding 模型列表只保留可用向量模型（排除对话 / 重排 / 生图 / 语音模型）',
    kState.status === 200 &&
      kIds.includes('BAAI/bge-m3') &&
      kIds.includes('Pro/BAAI/bge-m3') &&
      kIds.includes('mock-embed') &&
      !kIds.includes('BAAI/bge-reranker-v2-m3') &&
      !kIds.includes('Kwai-Kolors/Kolors') &&
      !kIds.includes('FunAudioLLM/SenseVoiceSmall') &&
      !kIds.includes('mock-chat-2') &&
      !kIds.includes('mock-chat') &&
      kOpts.every((m) => m.protocol === 'openai' || m.protocol === 'gemini'),
    JSON.stringify(kIds).slice(0, 360)
  )
  check(
    '记忆页共用同一份过滤后的 Embedding 模型列表',
    mState.status === 200 && mIds.includes('BAAI/bge-m3') && !mIds.includes('BAAI/bge-reranker-v2-m3') && !mIds.includes('mock-chat-2'),
    JSON.stringify(mIds).slice(0, 360)
  )
  const badSelect = await api('PATCH', '/api/knowledge', { embeddingModel: `${pid}:BAAI/bge-reranker-v2-m3` })
  check(
    'PATCH /api/knowledge 拒绝选择非 Embedding 模型',
    badSelect.status === 400 && badSelect.json?.error === 'embedding_model_unavailable',
    JSON.stringify(badSelect.json).slice(0, 240)
  )
  const prevEmbedding = kState.json?.embeddingModel || ''
  const wantedEmbedding = `${pid}:BAAI/bge-m3`
  const goodSelect = await api('PATCH', '/api/knowledge', { embeddingModel: wantedEmbedding })
  const memAfter = await api('GET', '/api/memory')
  await api('PATCH', '/api/knowledge', { embeddingModel: prevEmbedding })
  check(
    '选择可用 Embedding 模型后知识库与记忆页同步生效',
    goodSelect.status === 200 &&
      goodSelect.json?.embeddingModel === wantedEmbedding &&
      goodSelect.json?.embeddingModelAvailable === true &&
      memAfter.json?.embeddingModel === wantedEmbedding &&
      memAfter.json?.embeddingModelAvailable === true,
    JSON.stringify({ sel: goodSelect.json?.embeddingModel, avail: goodSelect.json?.embeddingModelAvailable, mem: memAfter.json?.embeddingModel }).slice(0, 300)
  )

  // Manual add: known models get bundled catalog metadata immediately; unknown IDs stay empty (no fabricated values).
  const addKnownUnknown = await api('POST', `/api/providers/${pid}/models`, {
    models: [{ id: 'gemini-3.5-flash-lite' }, { id: 'gemini-helium' }],
    source: 'manual'
  })
  const knownModel = addKnownUnknown.json?.provider?.models?.find((m) => m.id === 'gemini-3.5-flash-lite')
  const unknownModel = addKnownUnknown.json?.provider?.models?.find((m) => m.id === 'gemini-helium')
  check(
    '手动添加模型立即按内置目录补全已知模型参数，未知模型（如 gemini-helium）保持为空',
    addKnownUnknown.status === 200 &&
      knownModel?.name === 'Gemini 3.5 Flash Lite' &&
      knownModel?.contextWindow === 1048576 &&
      knownModel?.maxOutputTokens === 65536 &&
      knownModel?.capabilities?.includes('reasoning') &&
      knownModel?.inputModalities?.includes('text') &&
      knownModel?.outputModalities?.includes('text') &&
      Boolean(knownModel?.reasoning) &&
      unknownModel &&
      unknownModel.name === 'gemini-helium' &&
      unknownModel.contextWindow === undefined &&
      unknownModel.maxOutputTokens === undefined &&
      unknownModel.capabilities === undefined &&
      unknownModel.outputModalities === undefined &&
      unknownModel.reasoning === undefined,
    JSON.stringify({ known: knownModel, unknown: unknownModel }).slice(0, 620)
  )

  // --- Per-model provider override ---
  const addOverrides = await api('POST', `/api/providers/${pid}/models`, {
    models: [{ id: 'override-chat' }, { id: 'override-anthropic' }, { id: 'override-embed' }],
    source: 'manual'
  })
  check(
    '为测试添加模型：override-chat / override-anthropic / override-embed（override-embed 自动识别为 embedding）',
    addOverrides.status === 200 &&
      addOverrides.json?.provider?.models?.find((m) => m.id === 'override-embed')?.capabilities?.includes('embedding'),
    JSON.stringify(addOverrides.json?.provider?.models?.find((m) => m.id === 'override-embed')).slice(0, 200)
  )
  const savedChatOverride = await api('PATCH', `/api/providers/${pid}/models`, {
    modelId: 'override-chat',
    providerOverride: {
      enabled: true,
      protocol: 'openai',
      apiKey: 'override-key',
      baseUrl: `${mockUrl}/override-root`,
      apiPath: '/custom/chat',
      headers: { 'X-Override-Test': 'chat-ok' },
      body: { enable_thinking: true, nested: { x: 1, y: 'z' } }
    }
  })
  const chatOverrideModel = savedChatOverride.json?.provider?.models?.find((m) => m.id === 'override-chat')
  check(
    'PATCH 模型保存提供商重写（协议 / API Key / Base URL / 路径 / Headers / Body）',
    savedChatOverride.status === 200 &&
      chatOverrideModel?.providerOverride?.enabled === true &&
      chatOverrideModel?.providerOverride?.protocol === 'openai' &&
      chatOverrideModel?.providerOverride?.apiKey === 'override-key' &&
      chatOverrideModel?.providerOverride?.baseUrl === `${mockUrl}/override-root` &&
      chatOverrideModel?.providerOverride?.apiPath === '/custom/chat' &&
      chatOverrideModel?.providerOverride?.headers?.['X-Override-Test'] === 'chat-ok' &&
      chatOverrideModel?.providerOverride?.body?.enable_thinking === true,
    JSON.stringify(chatOverrideModel?.providerOverride).slice(0, 420)
  )
  const overrideChatCall = await api(
    'POST',
    '/v1/chat/completions',
    { model: `${pid}:override-chat`, messages: [{ role: 'user', content: 'hi' }] },
    auth
  )
  check(
    '模型重写生效：对话请求使用重写后的 Base URL / 路径 / API Key / Headers 与自定义 Body',
    overrideChatCall.status === 200 && overrideChatCall.json?.choices?.[0]?.message?.content === 'override chat ok',
    JSON.stringify(overrideChatCall.json).slice(0, 260)
  )
  const overrideChatTest = await api('POST', `/api/providers/${pid}/models/test`, { modelId: 'override-chat' })
  check(
    '模型连接测试同样使用提供商重写并显示重写路径',
    overrideChatTest.status === 200 &&
      overrideChatTest.json?.ok === true &&
      overrideChatTest.json?.endpoint === '/custom/chat' &&
      String(overrideChatTest.json?.message || '').includes('/custom/chat'),
    JSON.stringify(overrideChatTest.json).slice(0, 260)
  )

  // Protocol override: OpenAI parent model rewritten to Anthropic upstream.
  await api('PATCH', `/api/providers/${pid}/models`, {
    modelId: 'override-anthropic',
    providerOverride: {
      enabled: true,
      protocol: 'anthropic',
      apiKey: 'test-key',
      baseUrl: mockUrl,
      apiPath: '/v1/messages',
      headers: { 'X-Override-Test': 'anthropic-ok' },
      body: { metadata: { source: 'override' } }
    }
  })
  const anthCall = await api(
    'POST',
    '/v1/chat/completions',
    { model: `${pid}:override-anthropic`, messages: [{ role: 'user', content: '你好' }] },
    auth
  )
  const anthMockCall = [...mockAnthropicCalls].reverse().find((c) => c.model === 'override-anthropic')
  check(
    '模型重写可切换协议：OpenAI 父提供商下的模型改走 Anthropic /v1/messages，并带入自定义 Header / Body',
    anthCall.status === 200 &&
      String(anthCall.json?.choices?.[0]?.message?.content || '').includes('Claude 回复') &&
      anthMockCall?.overrideHeader === 'anthropic-ok' &&
      anthMockCall?.overrideMetadata?.source === 'override',
    JSON.stringify({ status: anthCall.status, content: anthCall.json?.choices?.[0]?.message?.content, mock: anthMockCall }).slice(0, 360)
  )

  // Non-chat model override (embedding path / headers / body).
  await api('PATCH', `/api/providers/${pid}/models`, {
    modelId: 'override-embed',
    providerOverride: {
      enabled: true,
      apiKey: 'override-key',
      baseUrl: `${mockUrl}/override-root`,
      apiPath: '/embeddings',
      headers: { 'X-Override-Test': 'embed-ok' },
      body: { custom_dim: 256 }
    }
  })
  const overrideEmbedCall = await api('POST', '/v1/embeddings', { model: `${pid}:override-embed`, input: ['hello'] }, auth)
  const overrideEmbedTest = await api('POST', `/api/providers/${pid}/models/test`, { modelId: 'override-embed' })
  check(
    '非对话模型同样应用提供商重写（Embeddings 请求与连接测试）',
    overrideEmbedCall.status === 200 &&
      overrideEmbedCall.json?.data?.[0]?.embedding?.length === 128 &&
      overrideEmbedTest.status === 200 &&
      overrideEmbedTest.json?.ok === true &&
      overrideEmbedTest.json?.kind === 'embedding',
    JSON.stringify({ call: overrideEmbedCall.status, test: overrideEmbedTest.json }).slice(0, 300)
  )

  // Invalid overrides are rejected.
  const badProtocol = await api('PATCH', `/api/providers/${pid}/models`, {
    modelId: 'override-chat',
    providerOverride: { enabled: true, protocol: 'cherry-cloud' }
  })
  const badBaseUrl = await api('PATCH', `/api/providers/${pid}/models`, {
    modelId: 'override-chat',
    providerOverride: { enabled: true, baseUrl: 'ftp://bad' }
  })
  const badHeaderName = await api('PATCH', `/api/providers/${pid}/models`, {
    modelId: 'override-chat',
    providerOverride: { enabled: true, headers: { Host: 'evil' } }
  })
  const badHeaderValue = await api('PATCH', `/api/providers/${pid}/models`, {
    modelId: 'override-chat',
    providerOverride: { enabled: true, headers: { 'X-Test': 'a\r\nb' } }
  })
  check(
    'PATCH 模型拒绝非法提供商重写（协议 / Base URL / 禁止或非法 Header）',
    [badProtocol, badBaseUrl, badHeaderName, badHeaderValue].every((r) => r.status === 400 && r.json?.error === 'invalid_input'),
    JSON.stringify([badProtocol, badBaseUrl, badHeaderName, badHeaderValue].map((r) => [r.status, r.json?.message])).slice(0, 400)
  )

  // Preserve override across restoreAuto / sync-auto; clear with null.
  const restoreChat = await api('PATCH', `/api/providers/${pid}/models`, { modelId: 'override-chat', restoreAuto: true })
  const syncAll = await api('POST', `/api/providers/${pid}/models/sync-auto`, {})
  const afterSyncModels = syncAll.json?.provider?.models || []
  check(
    '恢复自动值与「同步全部」保留提供商重写，同时重新推断非对话模型元数据',
    restoreChat.status === 200 &&
      restoreChat.json?.provider?.models?.find((m) => m.id === 'override-chat')?.providerOverride?.enabled === true &&
      afterSyncModels.find((m) => m.id === 'override-chat')?.providerOverride?.apiKey === 'override-key' &&
      afterSyncModels.find((m) => m.id === 'override-anthropic')?.providerOverride?.protocol === 'anthropic' &&
      afterSyncModels.find((m) => m.id === 'BAAI/bge-m3')?.capabilities?.includes('embedding') &&
      afterSyncModels.find((m) => m.id === 'Kwai-Kolors/Kolors')?.capabilities?.includes('image-generation'),
    JSON.stringify({ restore: restoreChat.status, chat: afterSyncModels.find((m) => m.id === 'override-chat')?.providerOverride }).slice(0, 360)
  )
  const clearOverride = await api('PATCH', `/api/providers/${pid}/models`, { modelId: 'override-embed', providerOverride: null })
  check(
    'providerOverride=null 可清除提供商重写',
    clearOverride.status === 200 && clearOverride.json?.provider?.models?.find((m) => m.id === 'override-embed')?.providerOverride === undefined,
    JSON.stringify(clearOverride.json?.provider?.models?.find((m) => m.id === 'override-embed')).slice(0, 220)
  )

  // /v1/models must not expose override secrets.
  const gwModels = await api('GET', '/v1/models', undefined, auth)
  const overrideEntries = (gwModels.json?.data || []).filter((m) => ['override-chat', 'override-anthropic', 'override-embed'].includes(m.id))
  const publicText = JSON.stringify(overrideEntries)
  check(
    '/v1/models 不泄露提供商重写中的 API Key / Base URL / Headers / Body',
    gwModels.status === 200 &&
      overrideEntries.length === 3 &&
      !publicText.includes('override-key') &&
      !publicText.includes('override-root') &&
      !publicText.includes('x-override-test') &&
      !publicText.includes('enable_thinking') &&
      !publicText.includes('providerOverride'),
    publicText.slice(0, 360)
  )

  // --- Gateway key copy & rotate ---
  const rotateName = `smoke-rotate-${SUFFIX}`
  const kCreate = await api('POST', '/api/gateway/keys', { name: rotateName })
  const k1 = kCreate.json?.key
  const kInfo1 = kCreate.json?.keyInfo
  if (kInfo1?.id) created.keys.push(kInfo1.id)
  check(
    '创建密钥返回明文且标记 copyable=true / rotatedAt=null',
    kCreate.status === 201 && /^csw-/.test(k1 || '') && kInfo1?.copyable === true && kInfo1?.rotatedAt === null,
    JSON.stringify(kInfo1).slice(0, 240)
  )
  const secret1 = await api('GET', `/api/gateway/keys/${kInfo1.id}/secret`)
  check('GET /api/gateway/keys/:id/secret 返回可复制明文', secret1.status === 200 && secret1.json?.key === k1, JSON.stringify(secret1.json).slice(0, 120))
  const secretNoAuth = await api('GET', `/api/gateway/keys/${kInfo1.id}/secret`, undefined, {}, { noAdmin: true })
  check('未带管理员令牌不能读取密钥明文（401）', secretNoAuth.status === 401)
  const gwBeforeRotate = await api('GET', '/api/gateway')
  const kInfoPublic = (gwBeforeRotate.json?.keys || []).find((k) => k.id === kInfo1.id)
  check(
    'GET /api/gateway 密钥列表不包含明文 / 密文 / 哈希',
    kInfoPublic &&
      !('key' in kInfoPublic) &&
      !('keyEnc' in kInfoPublic) &&
      !('keyHash' in kInfoPublic) &&
      kInfoPublic.copyable === true,
    JSON.stringify(kInfoPublic).slice(0, 260)
  )
  await api('PATCH', `/api/gateway/keys/${kInfo1.id}`, { limits: { dailyRequests: 7 }, mcpAccess: 'none' })
  const rotated = await api('POST', `/api/gateway/keys/${kInfo1.id}/rotate`, {})
  const k2 = rotated.json?.key
  const kInfo2 = rotated.json?.keyInfo
  check(
    'POST /api/gateway/keys/:id/rotate 生成新密钥并保留名称 / 配额 / 权限 / 统计字段',
    rotated.status === 200 &&
      /^csw-/.test(k2 || '') &&
      k2 !== k1 &&
      kInfo2?.id === kInfo1.id &&
      kInfo2?.name === rotateName &&
      kInfo2?.prefix === k2.slice(0, 10) &&
      kInfo2?.limits?.dailyRequests === 7 &&
      kInfo2?.mcpAccess === 'none' &&
      kInfo2?.copyable === true &&
      Boolean(kInfo2?.rotatedAt) &&
      kInfo2?.requestCount === kInfo1.requestCount,
    JSON.stringify(kInfo2).slice(0, 360)
  )
  const oldKeyUse = await api('GET', '/v1/models', undefined, { Authorization: `Bearer ${k1}` })
  const newKeyUse = await api('GET', '/v1/models', undefined, { Authorization: `Bearer ${k2}` })
  const secret2 = await api('GET', `/api/gateway/keys/${kInfo1.id}/secret`)
  check(
    '轮转后旧密钥立即失效（401）、新密钥可用且可复制',
    oldKeyUse.status === 401 && oldKeyUse.json?.error?.code === 'invalid_api_key' && newKeyUse.status === 200 && secret2.json?.key === k2,
    JSON.stringify({ old: oldKeyUse.status, new: newKeyUse.status }).slice(0, 160)
  )
  const backupExp = await api('GET', '/api/backup/export')
  const storedKey = (backupExp.json?.data?.gateway?.keys || []).find((k) => k.id === kInfo1.id)
  check(
    '密钥落盘仅保存哈希与加密密文（备份快照中无明文 key）',
    storedKey &&
      storedKey.keyHash !== k2 &&
      typeof storedKey.keyEnc === 'string' &&
      storedKey.keyEnc.startsWith('v1.') &&
      storedKey.keyEnc !== k2 &&
      !('key' in storedKey),
    JSON.stringify({ hash: storedKey?.keyHash?.slice(0, 8), enc: storedKey?.keyEnc?.slice(0, 8) })
  )
}

async function testProviderQuota(key, mockUrl) {
  section('模型提供商自定义额度 / 模型倍率 / 模型路由组额度熔断')
  const auth = { Authorization: `Bearer ${key}` }
  const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms))
  const makeProvider = async (label) => {
    const res = await api('POST', '/api/providers', {
      name: `Quota ${label} ${SUFFIX}`,
      protocol: 'openai',
      baseUrl: `${mockUrl}/v1`,
      apiKey: 'test-key',
      models: [{ id: 'mock-chat', name: 'Mock Chat' }]
    })
    const id = res.json?.provider?.id
    if (id) created.providers.push(id)
    return { res, id }
  }
  const limited = await makeProvider('Limited')
  const fallback = await makeProvider('Fallback')
  const pid = limited.id
  const fbId = fallback.id
  const resetHour = new Date(Date.now() + 3600_000).toISOString()
  const resetWeek = new Date(Date.now() + 7 * 86400_000).toISOString()
  const resetMonth = new Date(Date.now() + 30 * 86400_000).toISOString()

  const q0 = await api('GET', `/api/providers/${pid}/quota`)
  check(
    'GET /api/providers/:id/quota 默认未启用自定义额度',
    q0.status === 200 && q0.json?.quota?.enabled === false && q0.json?.status?.enabled === false && q0.json?.status?.exhausted === false,
    JSON.stringify(q0.json).slice(0, 260)
  )

  const badNested = await api('PUT', `/api/providers/${pid}/quota`, {
    enabled: true,
    hourly: { enabled: true, limitTokens: 500, nextResetAt: resetHour },
    weekly: { enabled: true, limitTokens: 400, nextResetAt: resetWeek },
    monthly: { enabled: false, limitTokens: 0, nextResetAt: resetMonth }
  })
  check(
    '嵌套额度校验：周额度不能小于小时额度',
    badNested.status === 400 && badNested.json?.error === 'invalid_input' && String(badNested.json?.message || '').includes('周额度上限不能小于小时额度上限'),
    JSON.stringify(badNested.json).slice(0, 260)
  )

  const q1 = await api('PUT', `/api/providers/${pid}/quota`, {
    enabled: true,
    hourly: { enabled: true, limitTokens: 100000, nextResetAt: resetHour },
    weekly: { enabled: true, limitTokens: 300000, nextResetAt: resetWeek },
    monthly: { enabled: true, limitTokens: 1000000, nextResetAt: resetMonth }
  })
  check(
    'PUT /api/providers/:id/quota 保存小时 / 周 / 月三层额度与重置时间',
    q1.status === 200 &&
      q1.json?.quota?.enabled === true &&
      q1.json?.quota?.hourly?.limitTokens === 100000 &&
      q1.json?.quota?.weekly?.limitTokens === 300000 &&
      q1.json?.quota?.monthly?.limitTokens === 1000000 &&
      q1.json?.status?.tiers?.hourly?.enabled === true &&
      q1.json?.status?.tiers?.weekly?.enabled === true &&
      q1.json?.status?.tiers?.monthly?.enabled === true,
    JSON.stringify(q1.json).slice(0, 320)
  )

  const mult = await api('PATCH', `/api/providers/${pid}/models`, { modelId: 'mock-chat', quotaMultiplier: 2 })
  const multBad = await api('PATCH', `/api/providers/${pid}/models`, { modelId: 'mock-chat', quotaMultiplier: 0 })
  check(
    '模型倍率可保存（0.01–1000）并拒绝非法值',
    mult.status === 200 && mult.json?.model?.quotaMultiplier === 2 && multBad.status === 400 && multBad.json?.error === 'invalid_input',
    JSON.stringify({ mult: mult.status, value: mult.json?.model?.quotaMultiplier, bad: multBad.status }).slice(0, 260)
  )

  const chat1 = await api('POST', '/v1/chat/completions', { model: `${pid}:mock-chat`, messages: [{ role: 'user', content: 'quota usage test' }] }, auth)
  const total1 = Number(chat1.json?.usage?.total_tokens) || 0
  const qAfter = await api('GET', `/api/providers/${pid}/quota`)
  const usedH = qAfter.json?.status?.tiers?.hourly?.usedTokens
  const usedW = qAfter.json?.status?.tiers?.weekly?.usedTokens
  const usedM = qAfter.json?.status?.tiers?.monthly?.usedTokens
  const expectedWeighted = Math.round(total1 * 2 * 100) / 100
  check(
    '成功调用按「总 Token × 模型倍率」同时计入小时 / 周 / 月嵌套额度',
    chat1.status === 200 && total1 > 0 && usedH === expectedWeighted && usedW === expectedWeighted && usedM === expectedWeighted,
    JSON.stringify({ chat: chat1.status, total1, expectedWeighted, usedH, usedW, usedM }).slice(0, 300)
  )

  const qLow = await api('PUT', `/api/providers/${pid}/quota`, {
    enabled: true,
    hourly: { enabled: true, limitTokens: 1, nextResetAt: resetHour },
    weekly: { enabled: true, limitTokens: 1, nextResetAt: resetWeek },
    monthly: { enabled: true, limitTokens: 1, nextResetAt: resetMonth }
  })
  check(
    '已用额度超过上限时立即标记额度用尽',
    qLow.status === 200 && qLow.json?.status?.exhausted === true && qLow.json?.status?.exhaustedTiers?.length === 3,
    JSON.stringify(qLow.json?.status).slice(0, 300)
  )

  const blocked = await api('POST', '/v1/chat/completions', { model: `${pid}:mock-chat`, messages: [{ role: 'user', content: 'should be blocked' }] }, auth)
  check(
    '额度耗尽时直连模型返回 429 provider_quota_exceeded',
    blocked.status === 429 && blocked.json?.error?.code === 'provider_quota_exceeded' && String(blocked.json?.error?.message || '').includes('额度已用完'),
    JSON.stringify(blocked.json).slice(0, 300)
  )

  const groupName = `quota-group-${SUFFIX}`
  const gRes = await api('POST', '/api/model-groups', {
    name: groupName,
    strategy: 'priority',
    circuitBreaker: { enabled: false },
    healthCheck: { enabled: false },
    members: [
      { model: `${pid}:mock-chat`, priority: 1, weight: 1 },
      { model: `${fbId}:mock-chat`, priority: 2, weight: 1 }
    ]
  })
  const group = gRes.json?.groups?.find((item) => item.name === groupName)
  if (group?.id) created.modelGroups.push(group.id)
  const gChat = await api('POST', '/v1/chat/completions', { model: groupName, messages: [{ role: 'user', content: 'group quota failover' }] }, auth)
  const gwLogs = await api('GET', '/api/gateway')
  const groupLog = (gwLogs.json?.logs || []).find((log) => log.modelRequested === groupName)
  const groupState = (await api('GET', '/api/model-groups')).json?.groups?.find((item) => item.id === group?.id)
  const limitedRuntime = groupState?.runtime?.members?.find((member) => member.model === `${pid}:mock-chat`)
  check(
    '模型路由组中额度耗尽的成员自动熔断并被跳过，故障转移到下一成员',
    gChat.status === 200 &&
      groupLog?.modelGroup?.attempts?.[0]?.status === 'skipped' &&
      groupLog?.modelGroup?.attempts?.[0]?.reason === 'provider_quota_exhausted' &&
      groupLog?.modelGroup?.selectedMember === `${fbId}:mock-chat` &&
      limitedRuntime?.quotaExhausted === true &&
      limitedRuntime?.available === false,
    JSON.stringify({ status: gChat.status, attempts: groupLog?.modelGroup?.attempts?.slice(0, 2), selected: groupLog?.modelGroup?.selectedMember, runtime: limitedRuntime && { quotaExhausted: limitedRuntime.quotaExhausted, available: limitedRuntime.available } }).slice(0, 600)
  )

  const hourlyResetAt = new Date(Date.now() + 1200).toISOString()
  await api('PUT', `/api/providers/${pid}/quota`, {
    enabled: true,
    hourly: { enabled: true, limitTokens: 1, nextResetAt: hourlyResetAt },
    weekly: { enabled: true, limitTokens: 1, nextResetAt: resetWeek },
    monthly: { enabled: true, limitTokens: 1, nextResetAt: resetMonth }
  })
  await wait(1500)
  const qAfterHourly = await api('GET', `/api/providers/${pid}/quota`)
  const stillBlocked = await api('POST', '/v1/chat/completions', { model: `${pid}:mock-chat`, messages: [{ role: 'user', content: 'still weekly monthly blocked' }] }, auth)
  check(
    '小时重置后周 / 月已用量保留且仍因上层额度耗尽被拦截',
    qAfterHourly.json?.status?.tiers?.hourly?.usedTokens === 0 &&
      qAfterHourly.json?.status?.tiers?.hourly?.nextResetAt !== hourlyResetAt &&
      qAfterHourly.json?.status?.tiers?.weekly?.usedTokens === expectedWeighted &&
      qAfterHourly.json?.status?.tiers?.monthly?.usedTokens === expectedWeighted &&
      qAfterHourly.json?.status?.exhausted === true &&
      stillBlocked.status === 429,
    JSON.stringify({ hourly: qAfterHourly.json?.status?.tiers?.hourly, weeklyUsed: qAfterHourly.json?.status?.tiers?.weekly?.usedTokens, blocked: stillBlocked.status }).slice(0, 360)
  )

  const weeklyResetAt = new Date(Date.now() + 900).toISOString()
  const monthlyResetAt = new Date(Date.now() + 900).toISOString()
  await api('PUT', `/api/providers/${pid}/quota`, {
    enabled: true,
    hourly: { enabled: true, limitTokens: 1, nextResetAt: resetHour },
    weekly: { enabled: true, limitTokens: 1, nextResetAt: weeklyResetAt },
    monthly: { enabled: true, limitTokens: 1, nextResetAt: monthlyResetAt }
  })
  await wait(1200)
  const qAfterAllReset = await api('GET', `/api/providers/${pid}/quota`)
  const groupAfterReset = (await api('GET', '/api/model-groups')).json?.groups?.find((item) => item.id === group?.id)
  const limitedAfterReset = groupAfterReset?.runtime?.members?.find((member) => member.model === `${pid}:mock-chat`)
  check(
    '周 / 月额度到点自动清零并推进下次重置时间，模型路由组成员自动恢复可用',
    qAfterAllReset.json?.status?.exhausted === false &&
      qAfterAllReset.json?.status?.tiers?.weekly?.usedTokens === 0 &&
      qAfterAllReset.json?.status?.tiers?.monthly?.usedTokens === 0 &&
      qAfterAllReset.json?.status?.tiers?.weekly?.nextResetAt !== weeklyResetAt &&
      qAfterAllReset.json?.status?.tiers?.monthly?.nextResetAt !== monthlyResetAt &&
      limitedAfterReset?.quotaExhausted !== true &&
      limitedAfterReset?.available === true,
    JSON.stringify({ status: qAfterAllReset.json?.status, runtime: limitedAfterReset && { quotaExhausted: limitedAfterReset.quotaExhausted, available: limitedAfterReset.available } }).slice(0, 450)
  )
}

async function testBackup(mockUrl) {
  section('备份 / 恢复与 WebDAV')
  const b0 = await api('GET', '/api/backup')
  check('GET /api/backup 初始未配置 WebDAV', b0.status === 200 && b0.json?.webdav?.configured === false && b0.json?.lastBackupAt === null, JSON.stringify(b0.json).slice(0, 200))
  const badUrl = await api('PATCH', '/api/backup', { webdav: { url: 'ftp://bad' } })
  check('非法 WebDAV 地址返回 400', badUrl.status === 400 && badUrl.json?.error === 'invalid_input', JSON.stringify(badUrl.json).slice(0, 200))
  const badFile = await api('PATCH', '/api/backup', { webdav: { filename: '../evil.json' } })
  check('非法备份文件名返回 400', badFile.status === 400, JSON.stringify(badFile.json).slice(0, 180))
  const cfg = await api('PATCH', '/api/backup', { webdav: { url: `${mockUrl}/webdav`, username: 'dav-user', password: 'dav-pass', filename: 'cherry-studio-web-backup.json' } })
  check('PATCH /api/backup 保存 WebDAV 配置（不回显密码）', cfg.status === 200 && cfg.json?.webdav?.configured === true && cfg.json?.webdav?.hasPassword === true && cfg.json?.webdav?.url === `${mockUrl}/webdav` && cfg.json?.webdav?.password === undefined, JSON.stringify(cfg.json).slice(0, 260))

  const exported = await api('GET', '/api/backup/export')
  const snapshot = exported.json
  check(
    'GET /api/backup/export 返回完整快照（含明文密钥，供离线保存）',
    exported.status === 200 &&
      snapshot?.format === 'cherry-studio-web-backup' &&
      snapshot?.version === 1 &&
      Array.isArray(snapshot?.data?.providers) &&
      snapshot.data.providers.some((p) => p.apiKey === 'test-key') &&
      Array.isArray(snapshot?.data?.gateway?.keys) &&
      Array.isArray(snapshot?.data?.gateway?.logs) &&
      snapshot.data.gateway.logs.length > 0 &&
      Array.isArray(snapshot?.data?.modelGroups) &&
      snapshot.data.modelGroups.length > 0 &&
      snapshot.data.providers.some((p) => p.models?.some((m) => m.id === 'mock-chat' && m.enabled === true) && p.models?.some((m) => m.id === 'mock-unexposed' && m.enabled === false)) &&
      Array.isArray(snapshot?.data?.tasks) &&
      Array.isArray(snapshot?.data?.channels) &&
      Array.isArray(snapshot?.data?.miniApps?.apps) &&
      Array.isArray(snapshot?.data?.governance?.aliases),
    JSON.stringify({ format: snapshot?.format, providers: snapshot?.data?.providers?.length, keys: snapshot?.data?.gateway?.keys?.length }).slice(0, 260)
  )

  const upload = await api('POST', '/api/backup/webdav/upload')
  const b1 = await api('GET', '/api/backup')
  check('POST /api/backup/webdav/upload 上传到 WebDAV 并记录时间与结果', upload.status === 200 && upload.json?.ok === true && upload.json?.status === 201 && /已上传/.test(upload.json?.message || '') && Boolean(b1.json?.lastBackupAt) && b1.json?.lastBackupResult?.ok === true && mockWebdavFile.includes('cherry-studio-web-backup'), JSON.stringify(upload.json).slice(0, 240))

  // Mutate state after the backup, then restore from WebDAV and verify the mutation is gone.
  const tempAlias = `backup-temp-${SUFFIX}`
  const addTemp = await api('POST', '/api/aliases', { alias: tempAlias, target: 'mock-chat' })
  check('备份后新增临时别名', addTemp.status === 201 && addTemp.json?.aliases?.some((a) => a.alias === tempAlias))
  const restore = await api('POST', '/api/backup/webdav/download')
  const routingAfter = await api('GET', '/api/routing')
  const b2 = await api('GET', '/api/backup')
  check(
    'POST /api/backup/webdav/download 恢复快照（临时别名被移除、其余配置保留、记录恢复时间）',
    restore.status === 200 &&
      restore.json?.ok === true &&
      Boolean(restore.json?.restored) &&
      restore.json.restored.providers >= 1 &&
      restore.json.restored.channels >= 1 &&
      (await api('GET', '/api/gateway')).json?.models?.some((item) => item.id === 'mock-chat') &&
      !(routingAfter.json?.aliases || []).some((a) => a.alias === tempAlias) &&
      Boolean(b2.json?.lastRestoreAt),
    JSON.stringify({ restore: restore.json?.restored, aliases: routingAfter.json?.aliases?.map((a) => a.alias) }).slice(0, 360)
  )

  const badImport = await api('POST', '/api/backup/import', { snapshot: { format: 'other', version: 1, data: {} } })
  check('非法备份快照导入返回 400 invalid_backup', badImport.status === 400 && badImport.json?.error === 'invalid_backup', JSON.stringify(badImport.json).slice(0, 200))
  const snapshot2 = (await api('GET', '/api/backup/export')).json
  const logsBeforeImport = snapshot2?.data?.gateway?.logs?.length || 0
  await api('DELETE', '/api/gateway/logs')
  await api('POST', '/api/aliases', { alias: tempAlias, target: 'mock-chat' })
  const directImport = await api('POST', '/api/backup/import', { snapshot: snapshot2 })
  const routingAfterImport = await api('GET', '/api/routing')
  const gatewayAfterImport = await api('GET', '/api/gateway')
  check(
    'POST /api/backup/import 直接导入快照恢复配置与网关对话日志',
    directImport.status === 200 &&
      directImport.json?.ok === true &&
      directImport.json?.restored?.gatewayKeys >= 1 &&
      !(routingAfterImport.json?.aliases || []).some((a) => a.alias === tempAlias) &&
      logsBeforeImport > 0 &&
      (gatewayAfterImport.json?.logs?.length || 0) === logsBeforeImport,
    JSON.stringify({ restored: directImport.json?.restored, logsBeforeImport, logsAfter: gatewayAfterImport.json?.logs?.length }).slice(0, 300)
  )

  // Legacy `group:` references in older backups are normalized to plain names on import.
  const legacyGroup = `grp-failover-${SUFFIX}`
  const legacySnapshot = JSON.parse(JSON.stringify(snapshot2))
  const legacyAliasName = `legacy-group-alias-${SUFFIX}`
  legacySnapshot.data.governance.aliases = [
    ...(legacySnapshot.data.governance.aliases || []),
    { id: `alias_legacy_${SUFFIX}`, alias: legacyAliasName, target: `group:${legacyGroup}`, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
  ]
  if (Array.isArray(legacySnapshot.data.tasks) && legacySnapshot.data.tasks[0]) legacySnapshot.data.tasks[0].model = `group:${legacyGroup}`
  const legacyImport = await api('POST', '/api/backup/import', { snapshot: legacySnapshot })
  const legacyRouting = await api('GET', '/api/routing')
  const legacyTasks = await api('GET', '/api/tasks')
  const legacyAliasRec = (legacyRouting.json?.aliases || []).find((a) => a.alias === legacyAliasName)
  const legacyTask = (legacyTasks.json?.tasks || []).find((t) => t.name === legacySnapshot.data.tasks?.[0]?.name)
  check(
    '备份导入时旧配置中的 group:<组名> 自动迁移为 plain 组名（别名目标与任务模型）',
    legacyImport.status === 200 && legacyAliasRec?.target === legacyGroup && legacyTask?.model === legacyGroup,
    JSON.stringify({ status: legacyImport.status, aliasTarget: legacyAliasRec?.target, taskModel: legacyTask?.model }).slice(0, 260)
  )
  if (legacyAliasRec?.id) await api('DELETE', `/api/aliases/${legacyAliasRec.id}`)
  await api('PATCH', '/api/routing', { fallbackModels: [] })

  const cleared = await api('PATCH', '/api/backup', { webdav: { url: '' } })
  check('清空 WebDAV 地址后回到未配置状态', cleared.status === 200 && cleared.json?.webdav?.configured === false, JSON.stringify(cleared.json?.webdav).slice(0, 200))
}

async function cleanup() {
  section('清理测试数据')
  for (const id of created.exposed) await api('DELETE', `/api/exposed-models/${id}`)
  for (const id of created.modelGroups) await api('DELETE', `/api/model-groups/${id}`)
  for (const id of created.tasks) await api('DELETE', `/api/tasks/${id}`)
  for (const id of created.prompts) await api('DELETE', `/api/prompts/${id}`)
  for (const id of created.skills) await api('DELETE', `/api/skills/${id}`)
  for (const id of created.channels) await api('DELETE', `/api/channels/${id}`)
  for (const id of created.apps) await api('DELETE', `/api/apps/${id}`)
  for (const id of created.aliasIds) await api('DELETE', `/api/aliases/${id}`)
  for (const id of created.memory.ids) await api('DELETE', `/api/memory/records/${id}`)
  for (const id of created.mcp) await api('DELETE', `/api/mcp/servers/${id}`)
  for (const id of created.knowledgeBases) await api('DELETE', `/api/knowledge/bases/${id}`)
  if (created.knowledge.prevEmbeddingModel !== null) {
    await api('PATCH', '/api/knowledge', { embeddingModel: created.knowledge.prevEmbeddingModel })
  }
  for (const id of created.providers) await api('DELETE', `/api/providers/${id}`)
  for (const id of created.keys) await api('DELETE', `/api/gateway/keys/${id}`)
  const logs = await api('DELETE', '/api/gateway/logs')
  const providers = await api('GET', '/api/providers')
  const servers = await api('GET', '/api/mcp/servers')
  const gw = await api('GET', '/api/gateway')
  check(
    '测试数据已清理',
    logs.status === 200 &&
      !(providers.json?.providers || []).some((p) => created.providers.includes(p.id)) &&
      !(servers.json?.servers || []).some((s) => created.mcp.includes(s.id)) &&
      !(gw.json?.keys || []).some((k) => created.keys.includes(k.id))
  )
}

/**
 * Mock Cherry Cloud API server for the web OAuth + signed request smoke tests.
 * Verifies the client HMAC, PKCE exchange, Ed25519 device signatures, bearer tokens,
 * refresh-token rotation, idempotent replay handling and quota refusal responses.
 */
function mockCherryCloud() {
  const CLIENT_SECRET = '5e09e5bdef86da0e7af95fad56cc16e920fcbf9914eb2b2eb2f8a57afb63f1bf'
  const state = {
    auth: null,
    lastAuthBody: null,
    exchangeCount: 0,
    generation: 0,
    accessToken: '',
    refreshToken: '',
    sessionId: '00000000-0000-4000-8000-000000000011',
    devicePublicKey: '',
    machineCode: '',
    deviceId: '00000000-0000-4000-8000-000000000002',
    accountId: '00000000-0000-4000-8000-000000000001',
    planId: '00000000-0000-4000-8000-000000000003',
    verifyErrors: [],
    counters: { create: 0, exchange: 0, refresh: 0, account: 0, catalog: 0, chat: 0, revoke: 0, replay: 0, authRequired: 0, quota: 0 },
    chatCalls: [],
    refreshCalls: [],
    forceAuthRequired: false,
    forceReplay: false,
    forceQuota: false,
    replayKey: '',
    lastReplayMatched: false
  }
  let cloudUrl = ''
  const entitledIds = ['deepseek-v4.1-flash-1214', 'glm-5.3-flash', 'qwen3.8-flash']

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const raw = await readBody(req)
    let body = {}
    try {
      body = raw ? JSON.parse(raw) : {}
    } catch {
      body = {}
    }
    const send = (status, payload, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
      res.end(JSON.stringify(payload))
    }
    const verifyClient = () => {
      const cid = req.headers['x-client-id']
      const timestamp = String(req.headers['x-timestamp'] || '')
      const provided = String(req.headers['x-signature'] || '')
      const canonical = [req.method.toUpperCase(), url.pathname, url.search.slice(1), 'cherry-studio', timestamp, raw].join('\n')
      const expected = createHmac('sha256', CLIENT_SECRET).update(canonical).digest('hex')
      const ok = cid === 'cherry-studio' && /^\d+$/.test(timestamp) && provided === expected
      if (!ok) state.verifyErrors.push(`client HMAC mismatch ${req.method} ${url.pathname}`)
      return ok
    }
    const verifyDevice = () => {
      if (!state.devicePublicKey) {
        state.verifyErrors.push(`missing device public key for ${url.pathname}`)
        return false
      }
      const bodyHash = createHash('sha256').update(raw).digest('hex')
      const canonical = [
        'cherry-device-signature-v2',
        req.method.toUpperCase(),
        `${url.pathname}${url.search}`,
        String(req.headers['cherry-timestamp'] || ''),
        String(req.headers['cherry-request-id'] || ''),
        bodyHash,
        String(req.headers['idempotency-key'] || ''),
        String(req.headers['cherry-machine-code'] || '')
      ].join('\n')
      let verified = false
      try {
        const rawKey = Buffer.from(state.devicePublicKey, 'base64url')
        const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), rawKey])
        const publicKey = createPublicKey({ key: spki, format: 'der', type: 'spki' })
        verified = verifySignature(null, Buffer.from(canonical, 'utf8'), publicKey, Buffer.from(String(req.headers['cherry-signature'] || ''), 'base64url'))
      } catch {
        verified = false
      }
      const ok =
        verified &&
        req.headers['cherry-signature-version'] === '2' &&
        req.headers['cherry-body-sha256'] === bodyHash &&
        req.headers['cherry-machine-code'] === state.machineCode &&
        req.headers['cherry-device-id'] === state.deviceId
      if (!ok) state.verifyErrors.push(`device signature mismatch ${req.method} ${url.pathname}`)
      return ok
    }
    const bearerOk = () => req.headers.authorization === `Bearer ${state.accessToken}`

    const tokenSet = () => ({
      token_type: 'Bearer',
      access_token: state.accessToken,
      expires_in: 3600,
      refresh_token: state.refreshToken,
      session_id: state.sessionId,
      session_expires_at: new Date(Date.now() + 24 * 3600 * 1000).toISOString()
    })
    const accountSnapshot = () => ({
      account: { id: state.accountId, display_name: 'Smoke Tester' },
      session: { id: state.sessionId, expires_at: new Date(Date.now() + 24 * 3600 * 1000).toISOString() },
      device: { id: state.deviceId },
      entitlements: [
        {
          plan_id: state.planId,
          plan_name: 'Cherry Plus',
          is_free: false,
          status: 'active',
          model_ids: entitledIds
        }
      ],
      quota_pools: [
        {
          allocation_id: '00000000-0000-4000-8000-000000000101',
          display_name: 'Plus 月度共享额度',
          measurement_kind: 'money',
          currency: 'CNY',
          model_ids: entitledIds,
          windows: [
            {
              window_type: 'subscription_month',
              duration_seconds: 2678400,
              limit_units: 160000000,
              used_units: 9600000,
              remaining_units: 150400000,
              active_reserved_units: 0,
              next_recovery_at: '2027-01-27T04:21:00.000Z',
              period_start: '2026-12-27T04:21:00.000Z',
              period_end: '2027-01-27T04:21:00.000Z'
            },
            { window_type: 'calendar_day', duration_seconds: 86400, limit_units: 100, used_units: 30, remaining_units: 70, active_reserved_units: 0 }
          ]
        }
      ]
    })
    const catalogModels = [
      { id: 'deepseek-v4.1-flash-1214', display_name: 'DeepSeek V4.1 Flash 1214', endpoint_type: 'openai-chat-completions', context_window: 1000000, max_output_tokens: 393216, capabilities: ['function-call', 'reasoning', 'image-recognition'], available_features: ['chat', 'translate', 'agent'] },
      { id: 'glm-5.3-flash', display_name: 'GLM 5.3 Flash', endpoint_type: 'openai-chat-completions', context_window: 1000000, max_output_tokens: 128000, capabilities: ['function-call', 'reasoning', 'video-recognition'], available_features: ['chat', 'translate'] },
      { id: 'qwen3.8-flash', display_name: 'Qwen 3.8 Flash', endpoint_type: 'openai-chat-completions', context_window: 1000000, max_output_tokens: 128000, capabilities: ['function-call'], available_features: ['chat', 'translate'] },
      { id: 'deepseek-v4.1-flash(free)', display_name: 'DeepSeek V4.1 Flash 1214 Free', endpoint_type: 'openai-chat-completions', context_window: 1000000, max_output_tokens: 384000, capabilities: ['function-call', 'reasoning'], available_features: ['chat'], standalone: true, requires_login: false },
      { id: 'paid-not-entitled', display_name: 'Locked Paid Model', endpoint_type: 'openai-chat-completions', context_window: 128000, max_output_tokens: 8192, available_features: ['chat'] },
      { id: 'amd-locked', display_name: 'AMD Locked Model', endpoint_type: 'openai-chat-completions', context_window: 128000, max_output_tokens: 8192, provider: 'amd', activation_required: true, available_features: ['chat'] },
      { id: 'claude-anthropic-endpoint', display_name: 'Claude Anthropic Endpoint', endpoint_type: 'anthropic-messages', context_window: 200000, max_output_tokens: 8192, available_features: ['chat'] }
    ]

    // ---- Login: authorize / exchange ----
    if (url.pathname === '/api/v1/desktop/authorizations' && req.method === 'POST') {
      if (!verifyClient()) return send(401, { error: { message: 'invalid client signature' } })
      state.counters.create++
      const authorizationId = randomUUID()
      state.auth = {
        authorization_id: authorizationId,
        state: body.state,
        code_challenge: body.code_challenge,
        code_challenge_method: body.code_challenge_method,
        device_public_key: body.device_public_key,
        machine_code: body.machine_code,
        platform: body.platform,
        client_version: body.client_version,
        callback_port: body.callback_port
      }
      state.lastAuthBody = body
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString()
      return send(200, {
        authorization_id: authorizationId,
        authorization_url: `${cloudUrl}/authorize?authorization_id=${authorizationId}&state=${encodeURIComponent(body.state || '')}`,
        expires_at: expiresAt
      })
    }
    const exchangeMatch = /^\/api\/v1\/desktop\/authorizations\/([^/]+)\/exchange$/.exec(url.pathname)
    if (exchangeMatch && req.method === 'POST') {
      if (!verifyClient()) return send(401, { error: { message: 'invalid client signature' } })
      const auth = state.auth
      if (!auth || auth.authorization_id !== decodeURIComponent(exchangeMatch[1])) {
        return send(400, { error: { message: 'authorization not found' } }, { 'Cherry-Error-Code': 'AUTHORIZATION_INVALID' })
      }
      const expectedChallenge = createHash('sha256').update(String(body.code_verifier || ''), 'ascii').digest('base64url')
      if (body.state !== auth.state || expectedChallenge !== auth.code_challenge || body.handoff_code !== 'handoff-smoke') {
        return send(400, { error: { message: 'authorization rejected' } }, { 'Cherry-Error-Code': 'AUTHORIZATION_INVALID' })
      }
      state.counters.exchange++
      state.exchangeCount = state.counters.exchange
      state.generation += 1
      state.accessToken = `cloud-access-${state.generation}`
      state.refreshToken = `cloud-refresh-${state.generation}`
      state.devicePublicKey = auth.device_public_key
      state.machineCode = auth.machine_code
      return send(200, { token_set: tokenSet(), account: accountSnapshot() })
    }

    // ---- Session refresh (device-signed, no bearer) ----
    if (url.pathname === '/api/v1/product-sessions/refresh' && req.method === 'POST') {
      if (!verifyDevice()) return send(401, { error: { message: 'invalid device signature' } })
      state.refreshCalls.push(body)
      if (body.session_id !== state.sessionId || body.refresh_token !== state.refreshToken) {
        return send(401, { error: { message: 'session expired' } }, { 'Cherry-Error-Code': 'SESSION_EXPIRED' })
      }
      state.counters.refresh++
      state.generation += 1
      state.accessToken = `cloud-access-${state.generation}`
      state.refreshToken = `cloud-refresh-${state.generation}`
      return send(200, { token_set: tokenSet() })
    }

    if (url.pathname === '/api/v1/account' && req.method === 'GET') {
      if (!verifyDevice()) return send(401, { error: { message: 'invalid device signature' } })
      if (!bearerOk()) return send(401, { error: { message: 'invalid access token' } }, { 'Cherry-Error-Code': 'AUTH_REQUIRED' })
      state.counters.account++
      return send(200, accountSnapshot())
    }

    if (url.pathname === '/v1/models' && req.method === 'GET') {
      if (!verifyDevice()) return send(401, { error: { message: 'invalid device signature' } })
      if (!bearerOk()) return send(401, { error: { message: 'invalid access token' } }, { 'Cherry-Error-Code': 'AUTH_REQUIRED' })
      state.counters.catalog++
      return send(200, { data: catalogModels })
    }

    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
      const deviceOk = verifyDevice()
      const authOk = bearerOk()
      if (!deviceOk || !authOk) return send(401, { error: { message: 'invalid device signature or access token' } }, { 'Cherry-Error-Code': 'AUTH_REQUIRED' })
      const idempotencyKey = String(req.headers['idempotency-key'] || '')
      if (state.forceAuthRequired) {
        state.forceAuthRequired = false
        state.counters.authRequired++
        return send(401, { error: { message: 'access token expired' } }, { 'Cherry-Error-Code': 'AUTH_REQUIRED' })
      }
      if (state.forceReplay) {
        state.forceReplay = false
        state.counters.replay++
        state.replayKey = idempotencyKey
        return send(409, { error: { message: 'request replayed' } }, { 'Cherry-Error-Code': 'REQUEST_REPLAYED' })
      }
      if (state.forceQuota) {
        state.forceQuota = false
        state.counters.quota++
        return send(429, { error: { message: 'Cherry Cloud quota exhausted (mock)' } }, { 'Cherry-Error-Code': 'QUOTA_EXHAUSTED' })
      }
      state.counters.chat++
      const replayMatched = Boolean(state.replayKey) && state.replayKey === idempotencyKey
      if (state.replayKey) state.replayKey = ''
      state.lastReplayMatched = replayMatched
      const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === 'user')
      const userText = typeof lastUser?.content === 'string' ? lastUser.content : ''
      state.chatCalls.push({ model: body.model, stream: Boolean(body.stream), idempotencyKey, replayMatched, userText, maxTokens: body.max_tokens })
      if (!idempotencyKey) return send(400, { error: { message: 'Idempotency-Key required' } })
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        const chunk = (delta, finish) =>
          `data: ${JSON.stringify({
            id: 'chatcmpl-cloud',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: body.model,
            choices: finish === 'usage' ? [] : [{ index: 0, delta, finish_reason: finish ?? null }]
          })}\n\n`
        res.write(chunk({ role: 'assistant', content: '' }))
        res.write(chunk({ content: 'Cherry Plus ' }))
        res.write(chunk({ content: '流式回复' }))
        res.write(chunk({}, 'stop'))
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-cloud',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: body.model,
            choices: [],
            usage: { prompt_tokens: 9, completion_tokens: 6, total_tokens: 15, prompt_tokens_details: { cached_tokens: 3 } }
          })}\n\n`
        )
        res.write('data: [DONE]\n\n')
        return res.end()
      }
      return send(200, {
        id: 'chatcmpl-cloud',
        object: 'chat.completion',
        created: 1700000000,
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: `Cherry Plus 回复：${userText}` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18, prompt_tokens_details: { cached_tokens: 3 }, completion_tokens_details: { reasoning_tokens: 2 } }
      })
    }

    if (url.pathname === '/api/v1/product-sessions/current' && req.method === 'DELETE') {
      if (!verifyDevice()) return send(401, { error: { message: 'invalid device signature' } })
      if (!bearerOk()) return send(401, { error: { message: 'invalid access token' } }, { 'Cherry-Error-Code': 'SESSION_EXPIRED' })
      state.counters.revoke++
      return send(200, { ok: true })
    }

    return send(404, { error: { message: `mock cherry cloud: no route ${req.method} ${url.pathname}` } })
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      cloudUrl = `http://127.0.0.1:${address.port}`
      resolve({ server, url: cloudUrl, state })
    })
  })
}

// ---------------------------------------------------------------------------
// Cherry Plus / Cherry Cloud OAuth + signed model calls
// ---------------------------------------------------------------------------

async function testCherryCloud(gatewayKey, cloud) {
  section('Cherry Plus / Cherry Cloud 网页 OAuth 登录')
  const state = cloud.state
  const st0 = await api('GET', '/api/cherry-cloud')
  check('GET /api/cherry-cloud 初始未登录', st0.status === 200 && st0.json?.phase === 'signed-out' && st0.json?.connected === false && Array.isArray(st0.json?.models) && st0.json.models.length === 0, JSON.stringify(st0.json).slice(0, 240))

  const start = await api('POST', '/api/cherry-cloud/login/start', {})
  const auth = state.auth
  check(
    'POST /api/cherry-cloud/login/start 生成授权地址与本地回调端口',
    start.status === 200 &&
      start.json?.phase === 'pending' &&
      typeof start.json?.login?.authorizationUrl === 'string' &&
      start.json.login.authorizationUrl.startsWith(`${cloud.url}/authorize?`) &&
      start.json.login.region === 'cn' &&
      Boolean(auth) &&
      auth.code_challenge_method === 'S256' &&
      typeof auth.callback_port === 'number' &&
      auth.callback_port > 0 &&
      ['windows', 'linux', 'macos'].includes(auth.platform) &&
      typeof auth.client_version === 'string',
    JSON.stringify({ status: start.status, phase: start.json?.phase, auth }).slice(0, 360)
  )
  check(
    '授权请求通过客户端 HMAC 校验并携带设备公钥与机器码',
    state.verifyErrors.length === 0 && state.counters.create === 1 && /^[A-Za-z0-9_-]{43}$/.test(auth?.device_public_key || '') && /^[A-Za-z0-9_-]{43}$/.test(auth?.machine_code || '') && auth?.code_challenge_method === 'S256',
    JSON.stringify({ errors: state.verifyErrors, create: state.counters.create }).slice(0, 300)
  )

  const pendingStatus = await api('GET', '/api/cherry-cloud')
  check('pending 状态只返回脱敏授权信息', pendingStatus.status === 200 && pendingStatus.json?.phase === 'pending' && !JSON.stringify(pendingStatus.json).includes('refreshToken') && !JSON.stringify(pendingStatus.json).includes('devicePrivateKey'), JSON.stringify(pendingStatus.json).slice(0, 280))

  const callbackUrl = `http://127.0.0.1:${auth.callback_port}/cloud-auth/callback?authorization_id=${auth.authorization_id}&state=${encodeURIComponent(auth.state)}&handoff_code=handoff-smoke`
  const callbackRes = await fetch(callbackUrl, { redirect: 'manual' })
  await callbackRes.body?.cancel().catch(() => undefined)
  check(
    '本地回调完成 PKCE 换票并 303 重定向回管理界面',
    callbackRes.status === 303 && String(callbackRes.headers.get('location') || '').includes('/#/providers?cherry=success') && state.counters.exchange === 1,
    JSON.stringify({ status: callbackRes.status, location: callbackRes.headers.get('location'), exchange: state.counters.exchange }).slice(0, 320)
  )

  const st1 = await api('GET', '/api/cherry-cloud')
  const modelIds = (st1.json?.models || []).map((model) => model.id)
  check(
    '登录后状态为 signed-in 并同步 4 个已授权模型',
    st1.status === 200 &&
      st1.json?.phase === 'signed-in' &&
      st1.json?.connected === true &&
      st1.json?.account?.displayName === 'Smoke Tester' &&
      st1.json?.plan?.name === 'Cherry Plus' &&
      modelIds.length === 4 &&
      ['deepseek-v4.1-flash-1214', 'glm-5.3-flash', 'qwen3.8-flash', 'deepseek-v4.1-flash(free)'].every((id) => modelIds.includes(id)) &&
      !modelIds.includes('paid-not-entitled') &&
      !modelIds.includes('amd-locked') &&
      !modelIds.includes('claude-anthropic-endpoint'),
    JSON.stringify({ phase: st1.json?.phase, modelIds, plan: st1.json?.plan, error: st1.json?.lastError }).slice(0, 400)
  )
  const syncedFlash = (st1.json?.models || []).find((m) => m.id === 'deepseek-v4.1-flash-1214')
  check(
    'Cherry Plus 同步保留上下文 / 最大输出 / 功能标签元数据',
    syncedFlash?.contextWindow === 1000000 &&
      syncedFlash?.maxOutputTokens === 393216 &&
      syncedFlash?.capabilities?.includes('reasoning') &&
      syncedFlash?.capabilities?.includes('image-recognition') &&
      syncedFlash?.manualFields === undefined,
    JSON.stringify(syncedFlash).slice(0, 300)
  )
  check(
    '账号与模型目录请求通过 Bearer + Ed25519 设备签名校验',
    state.verifyErrors.length === 0 && state.counters.account >= 1 && state.counters.catalog >= 1,
    JSON.stringify({ errors: state.verifyErrors, counters: state.counters }).slice(0, 300)
  )
  check('状态接口不回传私钥 / refreshToken / accessToken', !JSON.stringify(st1.json).includes('devicePrivateKey') && !JSON.stringify(st1.json).includes('refreshToken') && !JSON.stringify(st1.json).includes('accessToken'), JSON.stringify(st1.json).slice(0, 260))

  const pools = st1.json?.quotaPools || []
  const monthWindow = pools[0]?.windows?.find((win) => win.windowType === 'subscription_month')
  const dayWindow = pools[0]?.windows?.find((win) => win.windowType === 'calendar_day')
  check(
    '登录后解析 Cherry Plus 额度池与窗口（订阅月 / 每日）',
    pools.length === 1 &&
      pools[0]?.displayName === 'Plus 月度共享额度' &&
      pools[0]?.measurementKind === 'money' &&
      pools[0]?.currency === 'CNY' &&
      pools[0]?.windows?.length === 2 &&
      monthWindow?.limitUnits === 160000000 &&
      monthWindow?.usedUnits === 9600000 &&
      monthWindow?.remainingUnits === 150400000 &&
      monthWindow?.periodEnd === '2027-01-27T04:21:00.000Z' &&
      monthWindow?.durationSeconds === 2678400 &&
      dayWindow?.limitUnits === 100 &&
      dayWindow?.usedUnits === 30 &&
      Boolean(st1.json?.quotaUpdatedAt),
    JSON.stringify({ pools, updatedAt: st1.json?.quotaUpdatedAt }).slice(0, 420)
  )

  // Cherry Plus models default to enabled=true ("对外显示") and appear in the gateway immediately.
  const gw = await api('GET', '/api/gateway')
  const cloudModels = (gw.json?.models || []).filter((model) => model.providerId === 'cherryai-subscription')
  check(
    'Cherry Plus 登录后已授权模型默认开启对外显示并出现在网关模型列表',
    cloudModels.length === 4 &&
      cloudModels.some((model) => model.id === 'deepseek-v4.1-flash-1214' && model.qualified === 'cherryai-subscription:deepseek-v4.1-flash-1214') &&
      cloudModels.some((model) => model.id === 'deepseek-v4.1-flash(free)' && model.qualified === 'cherryai-subscription:deepseek-v4.1-flash(free)'),
    JSON.stringify(cloudModels.map((model) => model.qualified)).slice(0, 300)
  )

  // Toggle Cherry Plus model visibility off → hidden from gateway & direct calls, still testable via /models/test.
  const hideCloudModel = await api('PATCH', '/api/providers/cherryai-subscription/models', { modelId: 'qwen3.8-flash', enabled: false })
  const gwAfterHideCloud = (await api('GET', '/api/gateway')).json?.models || []
  const hiddenCloudCall = await api('POST', '/v1/chat/completions', { model: 'qwen3.8-flash', messages: [{ role: 'user', content: 'hidden cloud' }] }, { Authorization: `Bearer ${gatewayKey}` })
  const testHiddenCloud = await api('POST', '/api/providers/cherryai-subscription/models/test', { modelId: 'qwen3.8-flash' })
  const showCloudModel = await api('PATCH', '/api/providers/cherryai-subscription/models', { modelId: 'qwen3.8-flash', enabled: true })
  check(
    'Cherry Plus 模型支持切换对外显示（关闭后隐藏且直调 404，但单模型闪电测速仍可用）',
    hideCloudModel.status === 200 &&
      !gwAfterHideCloud.some((m) => m.id === 'qwen3.8-flash') &&
      hiddenCloudCall.status === 404 &&
      testHiddenCloud.status === 200 &&
      testHiddenCloud.json?.ok === true &&
      testHiddenCloud.json?.latencyMs > 0 &&
      showCloudModel.status === 200,
    JSON.stringify({ hide: hideCloudModel.status, hiddenCall: hiddenCloudCall.status, test: testHiddenCloud.json, show: showCloudModel.status }).slice(0, 340)
  )

  const chat1 = await api('POST', '/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: '你好 Cherry Plus' }] }, { Authorization: `Bearer ${gatewayKey}` })
  const lastCall1 = state.chatCalls[state.chatCalls.length - 1]
  check(
    'POST /v1/chat/completions 通过设备签名调用 Cherry Plus 模型',
    chat1.status === 200 &&
      chat1.json?.choices?.[0]?.message?.content === 'Cherry Plus 回复：你好 Cherry Plus' &&
      chat1.json?.usage?.total_tokens === 18 &&
      lastCall1?.model === 'deepseek-v4.1-flash-1214' &&
      lastCall1?.stream === false &&
      Boolean(lastCall1?.idempotencyKey),
    JSON.stringify({ status: chat1.status, content: chat1.json?.choices?.[0]?.message?.content, call: lastCall1 }).slice(0, 360)
  )
  check(
    'Cherry Plus 上游未传 max_tokens 时自动填入账号目录的最大输出',
    chat1.status === 200 && lastCall1?.maxTokens === 393216,
    JSON.stringify({ maxTokens: lastCall1?.maxTokens }).slice(0, 120)
  )

  const chatStream = await api('POST', '/v1/chat/completions', { model: 'glm-5.3-flash', stream: true, messages: [{ role: 'user', content: '流式测试' }] }, { Authorization: `Bearer ${gatewayKey}` })
  const lastCallStream = state.chatCalls[state.chatCalls.length - 1]
  const chatLogs = (await api('GET', '/api/gateway')).json?.logs || []
  const streamLog = chatLogs.find((log) => log.stream && log.providerId === 'cherryai-subscription' && log.modelResolved === 'glm-5.3-flash')
  check(
    'Cherry Plus 流式对话透传 SSE 并记录 Token / 日志',
    chatStream.status === 200 && chatStream.text.includes('Cherry Plus ') && chatStream.text.includes('流式回复') && lastCallStream?.stream === true && !state.verifyErrors.length && Boolean(streamLog) && streamLog?.totalTokens === 15,
    JSON.stringify({ status: chatStream.status, preview: chatStream.text.slice(0, 120), log: streamLog && { totalTokens: streamLog.totalTokens, provider: streamLog.providerId } }).slice(0, 360)
  )

  const refreshBefore = state.counters.refresh
  state.forceAuthRequired = true
  const chatRetry = await api('POST', '/v1/chat/completions', { model: 'qwen3.8-flash', messages: [{ role: 'user', content: '刷新后重试' }] }, { Authorization: `Bearer ${gatewayKey}` })
  check(
    'Cherry Cloud 返回 401 AUTH_REQUIRED 时自动刷新 accessToken 并重放',
    chatRetry.status === 200 &&
      chatRetry.json?.choices?.[0]?.message?.content === 'Cherry Plus 回复：刷新后重试' &&
      state.counters.authRequired === 1 &&
      state.counters.refresh === refreshBefore + 1 &&
      state.verifyErrors.length === 0,
    JSON.stringify({ status: chatRetry.status, counters: state.counters, errors: state.verifyErrors }).slice(0, 340)
  )

  state.forceReplay = true
  const chatReplay = await api('POST', '/v1/chat/completions', { model: 'deepseek-v4.1-flash(free)', messages: [{ role: 'user', content: '重放测试' }] }, { Authorization: `Bearer ${gatewayKey}` })
  check(
    'Cherry Cloud 返回 409 REQUEST_REPLAYED 时用相同 Idempotency-Key 重放',
    chatReplay.status === 200 &&
      chatReplay.json?.choices?.[0]?.message?.content === 'Cherry Plus 回复：重放测试' &&
      state.counters.replay === 1 &&
      state.lastReplayMatched === true &&
      state.chatCalls[state.chatCalls.length - 1]?.replayMatched === true,
    JSON.stringify({ status: chatReplay.status, replay: state.counters.replay, matched: state.lastReplayMatched }).slice(0, 300)
  )

  state.forceQuota = true
  const chatQuota = await api('POST', '/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: '额度测试' }] }, { Authorization: `Bearer ${gatewayKey}` })
  check(
    'Cherry Cloud 429 QUOTA_EXHAUSTED 返回可读的配额错误',
    chatQuota.status === 429 && state.counters.quota === 1 && JSON.stringify(chatQuota.json).includes('QUOTA_EXHAUSTED') && JSON.stringify(chatQuota.json).includes('quota exhausted'),
    JSON.stringify({ status: chatQuota.status, body: chatQuota.json }).slice(0, 340)
  )

  const cloudMetaPatch = await api('PATCH', '/api/providers/cherryai-subscription/models', {
    modelId: 'deepseek-v4.1-flash-1214',
    name: '手动 名称 Flash',
    maxOutputTokens: 50000,
    inputModalities: ['text', 'image'],
    outputModalities: ['text'],
    capabilities: ['function-call', 'reasoning'],
    reasoning: { supportedEfforts: ['low', 'high'], defaultEffort: 'high' }
  })
  const cloudPatched = cloudMetaPatch.json?.model
  check(
    'PATCH /api/providers/cherryai-subscription/models 编辑 Cherry Plus 模型元数据并标记手动字段',
    cloudMetaPatch.status === 200 &&
      cloudPatched?.name === '手动 名称 Flash' &&
      cloudPatched?.maxOutputTokens === 50000 &&
      cloudPatched?.inputModalities?.join(',') === 'text,image' &&
      cloudPatched?.outputModalities?.join(',') === 'text' &&
      cloudPatched?.capabilities?.join(',') === 'function-call,reasoning' &&
      cloudPatched?.reasoning?.defaultEffort === 'high' &&
      ['name', 'maxOutputTokens', 'capabilities', 'inputModalities', 'outputModalities', 'reasoning'].every((field) => cloudPatched?.manualFields?.includes(field)) &&
      !cloudPatched?.manualFields?.includes('contextWindow'),
    JSON.stringify(cloudPatched).slice(0, 360)
  )

  const manualRefresh = await api('POST', '/api/cherry-cloud/refresh', {})
  check(
    'POST /api/cherry-cloud/refresh 刷新登录并同步模型与额度',
    manualRefresh.status === 200 &&
      manualRefresh.json?.phase === 'signed-in' &&
      manualRefresh.json?.models?.length === 4 &&
      manualRefresh.json?.lastError === null &&
      manualRefresh.json?.quotaPools?.length === 1 &&
      Boolean(manualRefresh.json?.quotaUpdatedAt) &&
      state.verifyErrors.length === 0,
    JSON.stringify({ status: manualRefresh.status, models: manualRefresh.json?.models?.length, pools: manualRefresh.json?.quotaPools?.length, error: manualRefresh.json?.lastError }).slice(0, 280)
  )
  const syncedAfterManual = (manualRefresh.json?.models || []).find((m) => m.id === 'deepseek-v4.1-flash-1214')
  const qwenAfterManual = (manualRefresh.json?.models || []).find((m) => m.id === 'qwen3.8-flash')
  check(
    'Cherry Plus 同步模型后恢复自动值并清除手动覆盖',
    syncedAfterManual?.name === 'DeepSeek V4.1 Flash 1214' &&
      syncedAfterManual?.contextWindow === 1000000 &&
      syncedAfterManual?.maxOutputTokens === 393216 &&
      syncedAfterManual?.capabilities?.join(',') === 'function-call,reasoning,image-recognition' &&
      syncedAfterManual?.inputModalities === undefined &&
      syncedAfterManual?.outputModalities === undefined &&
      syncedAfterManual?.reasoning === undefined &&
      syncedAfterManual?.manualFields === undefined &&
      qwenAfterManual?.maxOutputTokens === 128000 &&
      qwenAfterManual?.manualFields === undefined,
    JSON.stringify({
      flash: syncedAfterManual && { name: syncedAfterManual.name, max: syncedAfterManual.maxOutputTokens, ctx: syncedAfterManual.contextWindow, caps: syncedAfterManual.capabilities, manual: syncedAfterManual.manualFields },
      qwen: qwenAfterManual && { max: qwenAfterManual.maxOutputTokens }
    }).slice(0, 400)
  )
  const cloudRestore = await api('PATCH', '/api/providers/cherryai-subscription/models', { modelId: 'deepseek-v4.1-flash-1214', restoreAuto: true })
  const cloudRestored = cloudRestore.json?.model
  check(
    '恢复自动值重新同步 Cherry Plus 模型并清除手动覆盖',
    cloudRestore.status === 200 &&
      cloudRestored?.name === 'DeepSeek V4.1 Flash 1214' &&
      cloudRestored?.maxOutputTokens === 393216 &&
      cloudRestored?.capabilities?.join(',') === 'function-call,reasoning,image-recognition' &&
      cloudRestored?.inputModalities === undefined &&
      cloudRestored?.reasoning === undefined &&
      cloudRestored?.manualFields === undefined,
    JSON.stringify(cloudRestored).slice(0, 320)
  )

  const disabled = await api('PATCH', '/api/cherry-cloud', { enabled: false })
  const gwDisabled = await api('GET', '/api/gateway')
  const enabled = await api('PATCH', '/api/cherry-cloud', { enabled: true })
  check(
    '停用 Cherry Plus 后模型从网关移除，重新启用后恢复',
    disabled.status === 200 &&
      disabled.json?.enabled === false &&
      !(gwDisabled.json?.models || []).some((model) => model.providerId === 'cherryai-subscription') &&
      enabled.status === 200 &&
      enabled.json?.enabled === true &&
      (await api('GET', '/api/gateway')).json?.models?.some((model) => model.providerId === 'cherryai-subscription'),
    JSON.stringify({ disabled: disabled.json?.enabled, gwModels: (gwDisabled.json?.models || []).length }).slice(0, 260)
  )

  const revokeBefore = state.counters.revoke
  const logout = await api('DELETE', '/api/cherry-cloud')
  const gwAfterLogout = await api('GET', '/api/gateway')
  check(
    'DELETE /api/cherry-cloud 清除本地会话、额度快照并尽力撤销远端会话',
    logout.status === 200 &&
      logout.json?.phase === 'signed-out' &&
      logout.json?.connected === false &&
      Array.isArray(logout.json?.quotaPools) &&
      logout.json.quotaPools.length === 0 &&
      logout.json?.quotaUpdatedAt === null &&
      state.counters.revoke === revokeBefore + 1 &&
      !(gwAfterLogout.json?.models || []).some((model) => model.providerId === 'cherryai-subscription'),
    JSON.stringify({ phase: logout.json?.phase, revoke: state.counters.revoke, gwModels: (gwAfterLogout.json?.models || []).length, pools: logout.json?.quotaPools?.length }).slice(0, 300)
  )

  // Remote deployment fallback: complete login by pasting the callback URL instead of hitting loopback.
  const startRemote = await api('POST', '/api/cherry-cloud/login/start', {})
  const remoteAuth = state.auth
  const badComplete = await api('POST', '/api/cherry-cloud/login/complete', { callbackUrl: 'http://127.0.0.1:1/cloud-auth/callback?authorization_id=bad&state=bad&handoff_code=handoff-smoke' })
  check('手动回调地址不匹配时返回 400 且保持 pending', badComplete.status === 400 && badComplete.json?.error === 'cherry_cloud_callback_mismatch' && (await api('GET', '/api/cherry-cloud')).json?.phase === 'pending', JSON.stringify(badComplete.json).slice(0, 240))
  const manualCallback = `http://127.0.0.1:${remoteAuth.callback_port}/cloud-auth/callback?authorization_id=${remoteAuth.authorization_id}&state=${encodeURIComponent(remoteAuth.state)}&handoff_code=handoff-smoke`
  const manualComplete = await api('POST', '/api/cherry-cloud/login/complete', { callbackUrl: manualCallback })
  check(
    'POST /api/cherry-cloud/login/complete 支持手动粘贴回调地址完成登录',
    startRemote.status === 200 &&
      manualComplete.status === 200 &&
      manualComplete.json?.phase === 'signed-in' &&
      manualComplete.json?.models?.length === 4 &&
      state.verifyErrors.length === 0,
    JSON.stringify({ status: manualComplete.status, phase: manualComplete.json?.phase, models: manualComplete.json?.models?.length }).slice(0, 300)
  )
  await api('DELETE', '/api/cherry-cloud')

  const startCancel = await api('POST', '/api/cherry-cloud/login/start', {})
  const cancel = await api('POST', '/api/cherry-cloud/login/cancel', {})
  check('POST /api/cherry-cloud/login/cancel 取消等待中的登录', startCancel.status === 200 && cancel.status === 200 && cancel.json?.phase === 'signed-out' && !cancel.json?.login, JSON.stringify({ status: cancel.status, phase: cancel.json?.phase }).slice(0, 220))
}

// ---------------------------------------------------------------------------
// Model groups & automatic failover
// ---------------------------------------------------------------------------

async function testModelGroups(key, mockUrl, groupMode) {
  section('模型路由组与自动故障切换')
  const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms))
  const modelIds = ['grp-ok', 'grp-fail', 'grp-slow', 'grp-429', 'grp-auth', 'grp-404', 'grp-400', 'grp-flaky', 'grp-health']
  const makeProvider = async (label) =>
    api('POST', '/api/providers', {
      name: `Model Group ${label} ${SUFFIX}`,
      protocol: 'openai',
      baseUrl: `${mockUrl}/v1`,
      apiKey: 'test-key',
      models: modelIds.map((id) => ({ id, name: `Group ${label} ${id}` }))
    })
  const paRes = await makeProvider('A')
  const pbRes = await makeProvider('B')
  const paId = paRes.json?.provider?.id
  const pbId = pbRes.json?.provider?.id
  if (paId) created.providers.push(paId)
  if (pbId) created.providers.push(pbId)
  const refA = (id) => `${paId}:${id}`
  const refB = (id) => `${pbId}:${id}`

  const createGroup = async (payload) => {
    const res = await api('POST', '/api/model-groups', payload)
    const group = res.json?.groups?.find((item) => item.name === payload.name)
    if (group?.id) created.modelGroups.push(group.id)
    return { res, group }
  }
  const getGroup = async (id) => (await api('GET', '/api/model-groups')).json?.groups?.find((item) => item.id === id)
  const chat = (model, text) =>
    api('POST', '/v1/chat/completions', { model, messages: [{ role: 'user', content: text }] }, { Authorization: `Bearer ${key}` })

  const g0 = await api('GET', '/api/model-groups')
  check('GET /api/model-groups 初始为空并暴露最小健康检查间隔', g0.status === 200 && Array.isArray(g0.json?.groups) && g0.json.groups.length === 0 && g0.json?.minHealthIntervalMs === 200, JSON.stringify(g0.json).slice(0, 240))

  const commonCb = { enabled: true, failureThreshold: 3, failureWindowMs: 60000, cooldownMs: 900, halfOpenMaxAttempts: 1 }
  const badName = await api('POST', '/api/model-groups', { name: 'bad  name', members: [{ model: refA('grp-ok') }] })
  const badNameColon = await api('POST', '/api/model-groups', { name: 'bad:name', members: [{ model: refA('grp-ok') }] })
  check(
    '模型路由组名包含连续空格或冒号返回 400',
    badName.status === 400 && badName.json?.error === 'invalid_input' && badNameColon.status === 400 && badNameColon.json?.error === 'invalid_input',
    JSON.stringify({ doubleSpace: badName.json, colon: badNameColon.json }).slice(0, 260)
  )
  const badMember = await api('POST', '/api/model-groups', { name: `grp-bad-${SUFFIX}`, members: [{ model: 'nope:model' }] })
  check('成员模型不可用返回 400 model_not_found', badMember.status === 400 && badMember.json?.error === 'model_not_found', JSON.stringify(badMember.json).slice(0, 220))
  const dupMember = await api('POST', '/api/model-groups', { name: `grp-dup-${SUFFIX}`, members: [{ model: refA('grp-ok') }, { model: refA('grp-ok') }] })
  check('重复成员返回 400', dupMember.status === 400 && dupMember.json?.error === 'invalid_input', JSON.stringify(dupMember.json).slice(0, 200))

  // Chinese + single-space group name: listed by /v1/models and callable through the gateway.
  const cnGroupName = `备用 模型路由组 ${SUFFIX}`
  const cnGroup = await createGroup({ name: cnGroupName, strategy: 'priority', circuitBreaker: { enabled: false }, healthCheck: { enabled: false }, members: [{ model: refA('grp-ok'), priority: 1, weight: 1 }] })
  const cnGroupModels = ((await api('GET', '/v1/models', undefined, { Authorization: `Bearer ${key}` })).json?.data || []).map((item) => item.id)
  const cnGroupChat = await chat(cnGroupName, '中文组名测试')
  check(
    '模型路由组名支持中文与单个空格：出现在 /v1/models 并可正常调用',
    cnGroup.res.status === 201 && Boolean(cnGroup.group?.id) && cnGroupModels.includes(cnGroupName) && cnGroupChat.status === 200 && cnGroupChat.json?.choices?.[0]?.message?.content?.includes('Mock 回复'),
    JSON.stringify({ status: cnGroup.res.status, id: cnGroup.group?.id, listed: cnGroupModels.includes(cnGroupName), chat: cnGroupChat.status }).slice(0, 280)
  )
  if (cnGroup.group?.id) {
    await api('DELETE', `/api/model-groups/${cnGroup.group.id}`)
    created.modelGroups = created.modelGroups.filter((id) => id !== cnGroup.group.id)
  }

  // ---- Group 1: priority failover across providers ----
  const failoverName = `grp-failover-${SUFFIX}`
  const c1 = await createGroup({
    name: failoverName,
    description: 'priority failover test',
    strategy: 'priority',
    timeoutMs: 1000,
    retries: 0,
    retryBackoffMs: 0,
    circuitBreaker: { enabled: true, failureThreshold: 10, failureWindowMs: 60000, cooldownMs: 900, halfOpenMaxAttempts: 1 },
    healthCheck: { enabled: false },
    members: [
      { model: refA('grp-fail'), priority: 1, weight: 100 },
      { model: refB('grp-ok'), priority: 2, weight: 1 }
    ]
  })
  const g1 = c1.group
  check(
    'POST /api/model-groups 创建优先级模型路由组（跨供应商）',
    c1.res.status === 201 && /^mg_/.test(g1?.id || '') && /^mgm_/.test(g1?.members?.[0]?.id || '') && g1?.members?.length === 2 && g1?.strategy === 'priority' && g1?.members?.[0]?.model === refA('grp-fail') && g1?.runtime?.stats?.requests === 0,
    JSON.stringify({ status: c1.res.status, group: g1 && { id: g1.id, members: g1.members, error: c1.res.json?.message } }).slice(0, 360)
  )

  const gwModels = (await api('GET', '/api/gateway')).json?.models || []
  const v1Models = await api('GET', '/v1/models', undefined, { Authorization: `Bearer ${key}` })
  const v1Ids = (v1Models.json?.data || []).map((item) => item.id)
  check(
    '模型路由组出现在网关模型列表与 /v1/models（只列 plain 组名，不含 group:）',
    gwModels.some((model) => model.qualified === failoverName && model.providerId === 'model-group' && model.id === failoverName) &&
      !gwModels.some((model) => model.qualified.startsWith('group:')) &&
      v1Ids.filter((id) => id === failoverName).length === 1 &&
      !v1Ids.some((id) => id.startsWith('group:')),
    JSON.stringify({ v1Ids: v1Ids.filter((id) => id.includes(failoverName)) }).slice(0, 240)
  )

  // ---- Group name shared with an exposed single model: enabled group wins; no `group:` in lists ----
  const collideName = 'mock-chat'
  const cCollide = await createGroup({ name: collideName, strategy: 'priority', circuitBreaker: { enabled: false }, healthCheck: { enabled: false }, members: [{ model: refA('grp-ok'), priority: 1, weight: 1 }] })
  const collideGroupId = cCollide.group?.id
  const v1Collide = ((await api('GET', '/v1/models', undefined, { Authorization: `Bearer ${key}` })).json?.data || []).map((item) => item.id)
  const plainCollide = await chat(collideName, 'plain name should hit group')
  const plainLog = (await api('GET', '/api/gateway')).json?.logs?.[0]
  const legacyCollide = await chat(`group:${collideName}`, 'legacy prefix should still hit group')
  const legacyLog = (await api('GET', '/api/gateway')).json?.logs?.[0]
  const unknownPrefix = await chat(`group:no-such-${SUFFIX}`, 'unknown legacy prefix')
  check(
    '模型路由组与对外单模型同名：启用组优先，plain 名称调用模型路由组；旧 group:<组名> 静默兼容；列表不含 group:',
    cCollide.res.status === 201 &&
      Boolean(collideGroupId) &&
      v1Collide.filter((id) => id === collideName).length === 1 &&
      !v1Collide.some((id) => id.startsWith('group:')) &&
      plainCollide.status === 200 &&
      plainLog?.modelRequested === collideName &&
      plainLog?.modelGroup?.name === collideName &&
      plainLog?.modelResolved === 'grp-ok' &&
      legacyCollide.status === 200 &&
      legacyLog?.modelRequested === `group:${collideName}` &&
      legacyLog?.modelGroup?.name === collideName &&
      legacyLog?.modelResolved === 'grp-ok' &&
      unknownPrefix.status === 404 &&
      unknownPrefix.json?.error?.code === 'model_not_found',
    JSON.stringify({ v1: v1Collide.filter((id) => id.includes(collideName)), plain: { status: plainCollide.status, resolved: plainLog?.modelResolved, group: plainLog?.modelGroup?.name }, legacy: { status: legacyCollide.status, group: legacyLog?.modelGroup?.name }, unknown: unknownPrefix.status }).slice(0, 460)
  )

  // Disabling the group releases the name back to the same-name exposed single model.
  const disableCollide = await api('PATCH', `/api/model-groups/${collideGroupId}`, { enabled: false })
  const v1Released = ((await api('GET', '/v1/models', undefined, { Authorization: `Bearer ${key}` })).json?.data || []).map((item) => item.id)
  const singleBack = await chat(collideName, 'plain name should hit single after group disabled')
  const singleBackLog = (await api('GET', '/api/gateway')).json?.logs?.[0]
  check(
    '停用同名模型路由组后同名单模型自动恢复（列表只列一次、plain 名称路由到单模型）',
    disableCollide.status === 200 &&
      v1Released.filter((id) => id === collideName).length === 1 &&
      !v1Released.some((id) => id.startsWith('group:')) &&
      singleBack.status === 200 &&
      singleBackLog?.modelRequested === collideName &&
      singleBackLog?.modelResolved === 'mock-chat' &&
      !singleBackLog?.modelGroup,
    JSON.stringify({ v1: v1Released.filter((id) => id.includes(collideName)), back: { status: singleBack.status, resolved: singleBackLog?.modelResolved, group: Boolean(singleBackLog?.modelGroup) } }).slice(0, 360)
  )
  const reenableCollide = await api('PATCH', `/api/model-groups/${collideGroupId}`, { enabled: true })
  check('重新启用同名模型路由组后恢复模型路由组优先', reenableCollide.status === 200 && (reenableCollide.json?.groups || []).find((g) => g.id === collideGroupId)?.enabled === true)

  const collideAlias = `alias-collide-${SUFFIX}`
  const addCollideAlias = await api('POST', '/api/aliases', { alias: collideAlias, target: collideName })
  const collideAliasRec = (addCollideAlias.json?.aliases || []).find((a) => a.alias === collideAlias)
  if (collideAliasRec?.id) created.aliasIds.push(collideAliasRec.id)
  const aliasCall = addCollideAlias.status === 201 ? await chat(collideAlias, 'alias to same-name group') : null
  const aliasLog = (await api('GET', '/api/gateway')).json?.logs?.[0]
  check(
    '别名以普通名称指向同名模型路由组（优先命中模型路由组，目标规范化为 plain 名称）',
    addCollideAlias.status === 201 &&
      collideAliasRec?.target === collideName &&
      aliasCall?.status === 200 &&
      aliasLog?.alias === collideAlias &&
      aliasLog?.modelGroup?.name === collideName &&
      aliasLog?.modelResolved === 'grp-ok',
    JSON.stringify({ status: addCollideAlias.status, target: collideAliasRec?.target, call: aliasCall?.status, log: aliasLog && { alias: aliasLog.alias, group: aliasLog.modelGroup?.name, resolved: aliasLog.modelResolved } }).slice(0, 340)
  )
  // Legacy `group:` alias target is accepted silently and normalized to the plain group name.
  const legacyAlias = `alias-legacy-${SUFFIX}`
  const addLegacyAlias = await api('POST', '/api/aliases', { alias: legacyAlias, target: `group:${collideName}` })
  const legacyAliasRec = (addLegacyAlias.json?.aliases || []).find((a) => a.alias === legacyAlias)
  if (legacyAliasRec?.id) created.aliasIds.push(legacyAliasRec.id)
  check(
    '别名以旧 group:<组名> 作为目标时静默规范化 plain 组名',
    addLegacyAlias.status === 201 && legacyAliasRec?.target === collideName,
    JSON.stringify({ status: addLegacyAlias.status, target: legacyAliasRec?.target, error: addLegacyAlias.json?.message }).slice(0, 220)
  )
  for (const rec of [collideAliasRec, legacyAliasRec]) {
    if (rec?.id) {
      await api('DELETE', `/api/aliases/${rec.id}`)
      created.aliasIds = created.aliasIds.filter((id) => id !== rec.id)
    }
  }
  if (collideGroupId) {
    await api('DELETE', `/api/model-groups/${collideGroupId}`)
    created.modelGroups = created.modelGroups.filter((id) => id !== collideGroupId)
  }

  const r1 = await chat(failoverName, 'group failover test 1')
  const log1 = (await api('GET', '/api/gateway')).json?.logs?.[0]
  const attempt0 = log1?.modelGroup?.attempts?.[0]
  const attempt1 = log1?.modelGroup?.attempts?.[1]
  check(
    'priority 策略：主成员 500 自动切换到次供应商成员成功',
    r1.status === 200 &&
      String(r1.json?.choices?.[0]?.message?.content || '').includes('Mock 回复') &&
      String(r1.json?.choices?.[0]?.message?.content || '').includes('group failover test 1') &&
      log1?.modelRequested === failoverName &&
      log1?.providerId === pbId &&
      log1?.modelResolved === 'grp-ok' &&
      log1?.modelGroup?.name === failoverName &&
      log1?.modelGroup?.selectedMember === refB('grp-ok') &&
      log1?.modelGroup?.failoverUsed === true &&
      log1?.modelGroup?.failoverCount === 1 &&
      log1?.modelGroup?.attempts?.length === 2 &&
      attempt0?.status === 'error' &&
      attempt0?.httpStatus === 500 &&
      attempt0?.reason === 'server_error' &&
      attempt1?.status === 'success' &&
      log1?.attempts === 2,
    JSON.stringify({ status: r1.status, log: log1 && { providerId: log1.providerId, modelGroup: log1.modelGroup } }).slice(0, 500)
  )

  const prefixCall = await chat(`group:${failoverName}`, 'group prefix call')
  const anthropicGroup = await api('POST', '/v1/messages', { model: failoverName, max_tokens: 64, messages: [{ role: 'user', content: 'anthropic group call' }] }, { 'x-api-key': key, 'anthropic-version': '2023-06-01' })
  const responsesGroup = await api('POST', '/v1/responses', { model: failoverName, input: 'responses group call', max_output_tokens: 64 }, { Authorization: `Bearer ${key}` })
  const logsAfterUnified = (await api('GET', '/api/gateway')).json?.logs || []
  const anthropicGroupLog = logsAfterUnified.find((log) => log.api === 'anthropic' && log.modelGroup?.name === failoverName)
  const responsesGroupLog = logsAfterUnified.find((log) => log.api === 'responses' && log.modelGroup?.name === failoverName)
  check(
    '模型路由组统一接口：group: 前缀、/v1/messages 与 /v1/responses 均支持故障转移',
    prefixCall.status === 200 &&
      anthropicGroup.status === 200 &&
      JSON.stringify(anthropicGroup.json).includes('Mock 回复') &&
      responsesGroup.status === 200 &&
      JSON.stringify(responsesGroup.json).includes('Mock 回复') &&
      anthropicGroupLog?.modelGroup?.failoverUsed === true &&
      responsesGroupLog?.modelGroup?.failoverUsed === true,
    JSON.stringify({ prefix: prefixCall.status, anthropic: anthropicGroup.status, responses: responsesGroup.status, aLog: Boolean(anthropicGroupLog), rLog: Boolean(responsesGroupLog) }).slice(0, 320)
  )

  const g1After = await getGroup(g1.id)
  const g1Stats = g1After?.runtime?.stats
  check(
    '模型路由组运行监控：请求 / 成功 / 故障转移 / 尝试次数统计正确',
    g1Stats?.requests === 4 &&
      g1Stats?.successes === 4 &&
      g1Stats?.failures === 0 &&
      g1Stats?.failoverRequests === 4 &&
      g1Stats?.failoverSuccesses === 4 &&
      g1Stats?.totalAttempts === 8 &&
      g1After?.runtime?.events?.some((event) => event.type === 'failover') &&
      g1After?.runtime?.members?.find((member) => member.memberId === g1.members[0].id)?.stats?.failures === 4 &&
      g1After?.runtime?.members?.find((member) => member.memberId === g1.members[1].id)?.stats?.successes === 4,
    JSON.stringify({ stats: g1Stats, events: g1After?.runtime?.events?.length }).slice(0, 300)
  )

  const aliasConflict = await api('POST', '/api/aliases', { alias: failoverName, target: refA('grp-ok') })
  check('模型别名与模型路由组重名返回 409', aliasConflict.status === 409 && aliasConflict.json?.error === 'already_exists', JSON.stringify(aliasConflict.json).slice(0, 180))

  // ---- Retry same member ----
  const retryName = `grp-retry-${SUFFIX}`
  const cRetry = await createGroup({
    name: retryName,
    strategy: 'priority',
    timeoutMs: 1000,
    retries: 1,
    retryBackoffMs: 0,
    failoverOn: ['timeout', 'rate_limit', 'server_error', 'network', 'auth', 'not_found'],
    circuitBreaker: { enabled: true, failureThreshold: 5, failureWindowMs: 60000, cooldownMs: 1000, halfOpenMaxAttempts: 1 },
    healthCheck: { enabled: false },
    members: [{ model: refA('grp-flaky'), priority: 1, weight: 1 }]
  })
  groupMode.flakyFailuresRemaining = 1
  const retryCall = await chat(retryName, 'retry same member')
  const retryLog = (await api('GET', '/api/gateway')).json?.logs?.[0]
  check(
    '同一成员失败后按 retries 重试成功（不切换成员）',
    retryCall.status === 200 &&
      retryLog?.modelGroup?.attempts?.length === 2 &&
      retryLog?.modelGroup?.attempts?.[0]?.status === 'error' &&
      retryLog?.modelGroup?.attempts?.[0]?.attempt === 1 &&
      retryLog?.modelGroup?.attempts?.[1]?.status === 'success' &&
      retryLog?.modelGroup?.attempts?.[1]?.attempt === 2 &&
      retryLog?.modelGroup?.failoverUsed === false &&
      retryLog?.modelGroup?.selectedMember === refA('grp-flaky'),
    JSON.stringify({ status: retryCall.status, attempts: retryLog?.modelGroup?.attempts }).slice(0, 360)
  )

  // ---- Timeout failover ----
  const timeoutName = `grp-timeout-${SUFFIX}`
  await createGroup({
    name: timeoutName,
    strategy: 'priority',
    timeoutMs: 1000,
    retries: 0,
    retryBackoffMs: 0,
    circuitBreaker: { enabled: true, failureThreshold: 5, failureWindowMs: 60000, cooldownMs: 1000, halfOpenMaxAttempts: 1 },
    healthCheck: { enabled: false },
    members: [
      { model: refA('grp-slow'), priority: 1, weight: 1 },
      { model: refB('grp-ok'), priority: 2, weight: 1 }
    ]
  })
  const timeoutStarted = Date.now()
  const timeoutCall = await chat(timeoutName, 'timeout failover')
  const timeoutDuration = Date.now() - timeoutStarted
  const timeoutLog = (await api('GET', '/api/gateway')).json?.logs?.[0]
  check(
    '单次尝试超时后自动切换到下一成员',
    timeoutCall.status === 200 &&
      timeoutDuration < 1400 &&
      timeoutLog?.modelGroup?.attempts?.[0]?.status === 'timeout' &&
      timeoutLog?.modelGroup?.attempts?.[0]?.timedOut === true &&
      timeoutLog?.modelGroup?.attempts?.[0]?.reason === 'timeout' &&
      timeoutLog?.modelGroup?.attempts?.[1]?.status === 'success' &&
      timeoutLog?.modelGroup?.selectedMember === refB('grp-ok'),
    JSON.stringify({ status: timeoutCall.status, duration: timeoutDuration, attempts: timeoutLog?.modelGroup?.attempts }).slice(0, 360)
  )

  // ---- 429 rate limit failover ----
  const rateName = `grp-rate-${SUFFIX}`
  await createGroup({
    name: rateName,
    strategy: 'priority',
    timeoutMs: 1000,
    retries: 0,
    retryBackoffMs: 0,
    circuitBreaker: commonCb,
    healthCheck: { enabled: false },
    members: [
      { model: refA('grp-429'), priority: 1, weight: 1 },
      { model: refB('grp-ok'), priority: 2, weight: 1 }
    ]
  })
  const rateCall = await chat(rateName, 'rate limit failover')
  const rateLog = (await api('GET', '/api/gateway')).json?.logs?.[0]
  check(
    '成员返回 429 限流时自动切换到下一成员',
    rateCall.status === 200 &&
      rateLog?.modelGroup?.attempts?.[0]?.httpStatus === 429 &&
      rateLog?.modelGroup?.attempts?.[0]?.reason === 'rate_limit' &&
      rateLog?.modelGroup?.attempts?.[1]?.status === 'success' &&
      rateLog?.modelGroup?.failoverUsed === true,
    JSON.stringify({ status: rateCall.status, attempts: rateLog?.modelGroup?.attempts }).slice(0, 300)
  )

  // ---- 400 invalid request: no retry / no failover / no circuit failure ----
  const badReqName = `grp-400-${SUFFIX}`
  const cBad = await createGroup({
    name: badReqName,
    strategy: 'priority',
    timeoutMs: 1000,
    retries: 2,
    retryBackoffMs: 0,
    circuitBreaker: { enabled: true, failureThreshold: 1, failureWindowMs: 60000, cooldownMs: 5000, halfOpenMaxAttempts: 1 },
    healthCheck: { enabled: false },
    members: [
      { model: refA('grp-400'), priority: 1, weight: 1 },
      { model: refB('grp-ok'), priority: 2, weight: 1 }
    ]
  })
  const badReqCall = await chat(badReqName, 'bad request no failover')
  const badReqLog = (await api('GET', '/api/gateway')).json?.logs?.[0]
  const badReqRuntime = (await getGroup(cBad.group.id))?.runtime?.members?.find((member) => member.memberId === cBad.group.members[0].id)
  check(
    '400 客户端错误不重试、不切换、不计入熔断',
    badReqCall.status === 400 &&
      badReqLog?.modelGroup?.attempts?.length === 1 &&
      badReqLog?.modelGroup?.attempts?.[0]?.httpStatus === 400 &&
      badReqLog?.modelGroup?.attempts?.[0]?.reason === 'invalid_request' &&
      badReqLog?.modelGroup?.failoverUsed === false &&
      badReqRuntime?.circuit === 'closed' &&
      badReqRuntime?.consecutiveFailures === 0,
    JSON.stringify({ status: badReqCall.status, attempts: badReqLog?.modelGroup?.attempts, runtime: badReqRuntime && { circuit: badReqRuntime.circuit, failures: badReqRuntime.consecutiveFailures } }).slice(0, 420)
  )

  // ---- weighted random strategy ----
  const weightedName = `grp-weighted-${SUFFIX}`
  const cWeighted = await createGroup({
    name: weightedName,
    strategy: 'weighted',
    timeoutMs: 1000,
    retries: 0,
    retryBackoffMs: 0,
    circuitBreaker: { enabled: false },
    healthCheck: { enabled: false },
    members: [
      { model: refA('grp-ok'), priority: 1, weight: 100 },
      { model: refB('grp-ok'), priority: 2, weight: 1 }
    ]
  })
  const weightedPicks = { a: 0, b: 0 }
  let weightedOk = true
  for (let i = 0; i < 25; i++) {
    const res = await chat(weightedName, `weighted call ${i}`)
    if (res.status !== 200) weightedOk = false
    const log = (await api('GET', '/api/gateway')).json?.logs?.[0]
    if (log?.modelGroup?.selectedMemberId === cWeighted.group.members[0].id) weightedPicks.a++
    else if (log?.modelGroup?.selectedMemberId === cWeighted.group.members[1].id) weightedPicks.b++
  }
  check(
    'weighted 策略按权重随机选择成员（高权重明显占优）',
    weightedOk && weightedPicks.a >= 20 && weightedPicks.a + weightedPicks.b === 25,
    JSON.stringify(weightedPicks)
  )

  // ---- round_robin: equal rotation ----
  const rrName = `grp-rr-${SUFFIX}`
  const cRr = await createGroup({
    name: rrName,
    strategy: 'round_robin',
    timeoutMs: 1000,
    retries: 0,
    retryBackoffMs: 0,
    roundRobin: { enabled: true, weighted: false },
    circuitBreaker: { enabled: false },
    healthCheck: { enabled: false },
    members: [
      { model: refA('grp-ok'), priority: 1, weight: 1 },
      { model: refB('grp-ok'), priority: 2, weight: 1 }
    ]
  })
  const rrPicks = []
  for (let i = 0; i < 4; i++) {
    const res = await chat(rrName, `rr call ${i}`)
    const log = (await api('GET', '/api/gateway')).json?.logs?.[0]
    rrPicks.push(res.status === 200 ? log?.modelGroup?.selectedMemberId : 'error')
  }
  check(
    'round_robin 轮询策略在成员间交替选择',
    rrPicks[0] === cRr.group.members[0].id &&
      rrPicks[1] === cRr.group.members[1].id &&
      rrPicks[2] === cRr.group.members[0].id &&
      rrPicks[3] === cRr.group.members[1].id,
    JSON.stringify({ picks: rrPicks.map((id) => (id === cRr.group.members[0].id ? 'A' : id === cRr.group.members[1].id ? 'B' : id)) })
  )

  // ---- round_robin: weighted smooth rotation + enable switch ----
  const rrWeightedName = `grp-rr-weighted-${SUFFIX}`
  const cRrW = await createGroup({
    name: rrWeightedName,
    strategy: 'round_robin',
    timeoutMs: 1000,
    retries: 0,
    retryBackoffMs: 0,
    roundRobin: { enabled: true, weighted: true },
    circuitBreaker: { enabled: false },
    healthCheck: { enabled: false },
    members: [
      { model: refA('grp-ok'), priority: 1, weight: 3 },
      { model: refB('grp-ok'), priority: 2, weight: 1 }
    ]
  })
  const rrWPicks = []
  for (let i = 0; i < 4; i++) {
    await chat(rrWeightedName, `rr weighted call ${i}`)
    const log = (await api('GET', '/api/gateway')).json?.logs?.[0]
    rrWPicks.push(log?.modelGroup?.selectedMemberId === cRrW.group.members[0].id ? 'A' : 'B')
  }
  const rrOff = await api('PATCH', `/api/model-groups/${cRrW.group.id}`, { roundRobin: { enabled: false, weighted: true } })
  const rrOffPicks = []
  for (let i = 0; i < 2; i++) {
    await chat(rrWeightedName, `rr disabled call ${i}`)
    const log = (await api('GET', '/api/gateway')).json?.logs?.[0]
    rrOffPicks.push(log?.modelGroup?.selectedMemberId === cRrW.group.members[0].id ? 'A' : 'B')
  }
  check(
    'round_robin 按权重轮询（3:1 平滑轮询）及关闭轮询开关后回退优先级',
    rrWPicks.join(',') === 'A,A,B,A' && rrOff.status === 200 && rrOffPicks.join(',') === 'A,A',
    JSON.stringify({ weightedPicks: rrWPicks, disabledPicks: rrOffPicks })
  )

  // ---- Circuit breaker open -> skip -> half-open probe -> close ----
  const cbName = `grp-breaker-${SUFFIX}`
  groupMode.flakyFailuresRemaining = 2
  const cCb = await createGroup({
    name: cbName,
    strategy: 'priority',
    timeoutMs: 1000,
    retries: 0,
    retryBackoffMs: 0,
    circuitBreaker: { enabled: true, failureThreshold: 2, failureWindowMs: 60000, cooldownMs: 700, halfOpenMaxAttempts: 1 },
    healthCheck: { enabled: false },
    members: [
      { model: refA('grp-flaky'), priority: 1, weight: 1 },
      { model: refB('grp-ok'), priority: 2, weight: 1 }
    ]
  })
  const cbCall1 = await chat(cbName, 'circuit call 1')
  const cbRt1 = (await getGroup(cCb.group.id))?.runtime?.members?.find((member) => member.memberId === cCb.group.members[0].id)
  const cbCall2 = await chat(cbName, 'circuit call 2')
  const cbRt2 = (await getGroup(cCb.group.id))?.runtime?.members?.find((member) => member.memberId === cCb.group.members[0].id)
  check(
    '熔断器：失败达到阈值后打开（阈值 2）',
    cbCall1.status === 200 && cbCall2.status === 200 && cbRt1?.circuit === 'closed' && cbRt2?.circuit === 'open' && Boolean(cbRt2?.circuitOpenUntil) && cbRt2?.consecutiveFailures === 2,
    JSON.stringify({ call1: cbCall1.status, call2: cbCall2.status, rt1: cbRt1?.circuit, rt2: cbRt2 && { circuit: cbRt2.circuit, failures: cbRt2.consecutiveFailures } }).slice(0, 280)
  )
  const flakyCallsBeforeSkip = mockUpstreamCalls.filter((call) => call.model === 'grp-flaky').length
  const cbCall3 = await chat(cbName, 'circuit call 3 skipped')
  const cbLog3 = (await api('GET', '/api/gateway')).json?.logs?.[0]
  const flakyCallsAfterSkip = mockUpstreamCalls.filter((call) => call.model === 'grp-flaky').length
  check(
    '熔断打开期间跳过该成员并直接切换下一成员',
    cbCall3.status === 200 &&
      flakyCallsAfterSkip === flakyCallsBeforeSkip &&
      cbLog3?.modelGroup?.attempts?.[0]?.status === 'skipped' &&
      cbLog3?.modelGroup?.attempts?.[0]?.reason === 'circuit_open' &&
      cbLog3?.modelGroup?.attempts?.[1]?.status === 'success' &&
      cbLog3?.modelGroup?.selectedMember === refB('grp-ok') &&
      cbLog3?.modelGroup?.failoverUsed === true,
    JSON.stringify({ callsBefore: flakyCallsBeforeSkip, callsAfter: flakyCallsAfterSkip, attempts: cbLog3?.modelGroup?.attempts }).slice(0, 360)
  )
  await wait(900)
  const cbCall4 = await chat(cbName, 'circuit call 4 half-open')
  const cbLog4 = (await api('GET', '/api/gateway')).json?.logs?.[0]
  const cbRt4 = (await getGroup(cCb.group.id))?.runtime?.members?.find((member) => member.memberId === cCb.group.members[0].id)
  check(
    '冷却后半开探测成功并关闭熔断器',
    cbCall4.status === 200 &&
      cbLog4?.modelGroup?.selectedMember === refA('grp-flaky') &&
      cbLog4?.modelGroup?.attempts?.[0]?.status === 'success' &&
      cbRt4?.circuit === 'closed' &&
      cbRt4?.consecutiveFailures === 0 &&
      cbRt4?.lastFailureReason === null,
    JSON.stringify({ status: cbCall4.status, selected: cbLog4?.modelGroup?.selectedMember, rt: cbRt4 && { circuit: cbRt4.circuit, failures: cbRt4.consecutiveFailures } }).slice(0, 300)
  )

  // ---- Manual circuit reset ----
  const resetName = `grp-reset-${SUFFIX}`
  const cReset = await createGroup({
    name: resetName,
    strategy: 'priority',
    timeoutMs: 1000,
    retries: 0,
    retryBackoffMs: 0,
    circuitBreaker: { enabled: true, failureThreshold: 1, failureWindowMs: 60000, cooldownMs: 5000, halfOpenMaxAttempts: 1 },
    healthCheck: { enabled: false },
    members: [
      { model: refA('grp-fail'), priority: 1, weight: 1 },
      { model: refB('grp-ok'), priority: 2, weight: 1 }
    ]
  })
  await chat(resetName, 'reset call 1')
  const resetBefore = await getGroup(cReset.group.id)
  const resetRes = await api('POST', `/api/model-groups/${cReset.group.id}/reset`, {})
  const resetAfter = resetRes.json?.groups?.find((group) => group.id === cReset.group.id)
  const failCallsBeforeResetCall = mockUpstreamCalls.filter((call) => call.model === 'grp-fail').length
  const resetCall2 = await chat(resetName, 'reset call 2')
  const failCallsAfterResetCall = mockUpstreamCalls.filter((call) => call.model === 'grp-fail').length
  check(
    'POST /api/model-groups/:id/reset 手动重置熔断与计数',
    resetBefore?.runtime?.members?.[0]?.circuit === 'open' &&
      resetRes.status === 200 &&
      resetAfter?.runtime?.members?.[0]?.circuit === 'closed' &&
      resetAfter?.runtime?.members?.[0]?.consecutiveFailures === 0 &&
      resetCall2.status === 200 &&
      failCallsAfterResetCall === failCallsBeforeResetCall + 1,
    JSON.stringify({ before: resetBefore?.runtime?.members?.[0]?.circuit, after: resetAfter?.runtime?.members?.[0]?.circuit, calls: [failCallsBeforeResetCall, failCallsAfterResetCall] }).slice(0, 280)
  )

  // ---- Active health checks (manual + scheduled) ----
  const healthName = `grp-health-${SUFFIX}`
  groupMode.healthFail = true
  const cHealth = await createGroup({
    name: healthName,
    strategy: 'priority',
    timeoutMs: 1000,
    retries: 0,
    retryBackoffMs: 0,
    circuitBreaker: { enabled: false },
    healthCheck: { enabled: true, intervalMs: 300, timeoutMs: 1000, failureThreshold: 1, prompt: 'ping' },
    members: [
      { model: refA('grp-health'), priority: 1, weight: 1 },
      { model: refB('grp-ok'), priority: 2, weight: 1 }
    ]
  })
  const healthManual = await api('POST', `/api/model-groups/${cHealth.group.id}/health-check`, {})
  const healthG = healthManual.json?.groups?.find((group) => group.id === cHealth.group.id)
  const healthMemberA = healthG?.runtime?.members?.find((member) => member.memberId === cHealth.group.members[0].id)
  const healthCall1 = await chat(healthName, 'health unhealthy failover')
  const healthLog1 = (await api('GET', '/api/gateway')).json?.logs?.[0]
  check(
    '主动健康检查失败标记 unhealthy，请求跳过该成员',
    healthManual.status === 200 &&
      healthMemberA?.health === 'unhealthy' &&
      healthMemberA?.available === false &&
      healthCall1.status === 200 &&
      healthLog1?.modelGroup?.attempts?.[0]?.status === 'skipped' &&
      healthLog1?.modelGroup?.attempts?.[0]?.reason === 'health_unhealthy' &&
      healthLog1?.modelGroup?.selectedMember === refB('grp-ok'),
    JSON.stringify({ manual: healthManual.status, member: healthMemberA && { health: healthMemberA.health, available: healthMemberA.available }, attempts: healthLog1?.modelGroup?.attempts }).slice(0, 400)
  )
  groupMode.healthFail = false
  let healthRecovered = false
  let healthMemberAfter = null
  for (let i = 0; i < 15; i++) {
    await wait(200)
    const state = (await api('GET', '/api/model-groups')).json?.groups?.find((group) => group.id === cHealth.group.id)
    healthMemberAfter = state?.runtime?.members?.find((member) => member.memberId === cHealth.group.members[0].id)
    if (healthMemberAfter?.health === 'healthy') {
      healthRecovered = true
      break
    }
  }
  const healthCall2 = await chat(healthName, 'health recovered call')
  const healthLog2 = (await api('GET', '/api/gateway')).json?.logs?.[0]
  check(
    '定时主动健康检查恢复成员并重新参与路由',
    healthRecovered &&
      healthMemberAfter?.health === 'healthy' &&
      healthCall2.status === 200 &&
      healthLog2?.modelGroup?.selectedMember === refA('grp-health') &&
      healthLog2?.modelGroup?.attempts?.[0]?.status === 'success',
    JSON.stringify({ recovered: healthRecovered, health: healthMemberAfter?.health, selected: healthLog2?.modelGroup?.selectedMember }).slice(0, 280)
  )

  // ---- All members unavailable -> 503 ----
  const unavailableName = `grp-unavailable-${SUFFIX}`
  await createGroup({
    name: unavailableName,
    strategy: 'priority',
    timeoutMs: 1000,
    retries: 0,
    retryBackoffMs: 0,
    circuitBreaker: { enabled: true, failureThreshold: 1, failureWindowMs: 60000, cooldownMs: 5000, halfOpenMaxAttempts: 1 },
    healthCheck: { enabled: false },
    members: [
      { model: refA('grp-fail'), priority: 1, weight: 1 },
      { model: refB('grp-fail'), priority: 2, weight: 1 }
    ]
  })
  const unavailableCall1 = await chat(unavailableName, 'all members fail 1')
  const unavailableCall2 = await chat(unavailableName, 'all members fail 2')
  const unavailableLog2 = (await api('GET', '/api/gateway')).json?.logs?.[0]
  check(
    '全部成员失败后熔断，后续请求返回 503 model_group_unavailable 并记录跳过明细',
    unavailableCall1.status === 502 &&
      unavailableCall2.status === 503 &&
      JSON.stringify(unavailableCall2.json).includes('model_group_unavailable') &&
      unavailableLog2?.modelRequested === unavailableName &&
      unavailableLog2?.status === 'error' &&
      unavailableLog2?.modelGroup?.attempts?.length === 2 &&
      unavailableLog2?.modelGroup?.attempts?.every((item) => item.status === 'skipped' && item.reason === 'circuit_open'),
    JSON.stringify({ s1: unavailableCall1.status, s2: unavailableCall2.status, body: unavailableCall2.json, attempts: unavailableLog2?.modelGroup?.attempts }).slice(0, 420)
  )

  // ---- Disable / delete hides the group ----
  const toggleName = `grp-toggle-${SUFFIX}`
  const cToggle = await createGroup({ name: toggleName, strategy: 'priority', circuitBreaker: { enabled: false }, healthCheck: { enabled: false }, members: [{ model: refB('grp-ok'), priority: 1, weight: 1 }] })
  const disabledRes = await api('PATCH', `/api/model-groups/${cToggle.group.id}`, { enabled: false })
  const idsDisabled = ((await api('GET', '/v1/models', undefined, { Authorization: `Bearer ${key}` })).json?.data || []).map((item) => item.id)
  const callDisabled = await chat(toggleName, 'disabled group call')
  const enabledRes = await api('PATCH', `/api/model-groups/${cToggle.group.id}`, { enabled: true })
  const idsEnabled = ((await api('GET', '/v1/models', undefined, { Authorization: `Bearer ${key}` })).json?.data || []).map((item) => item.id)
  const deleteRes = await api('DELETE', `/api/model-groups/${cToggle.group.id}`)
  const idsDeleted = ((await api('GET', '/v1/models', undefined, { Authorization: `Bearer ${key}` })).json?.data || []).map((item) => item.id)
  check(
    '停用 / 启用 / 删除模型路由组同步更新 /v1/models 与请求解析',
    disabledRes.status === 200 &&
      !idsDisabled.includes(toggleName) &&
      callDisabled.status === 404 &&
      enabledRes.status === 200 &&
      idsEnabled.includes(toggleName) &&
      deleteRes.status === 200 &&
      !(deleteRes.json?.groups || []).some((group) => group.id === cToggle.group.id) &&
      !idsDeleted.includes(toggleName),
    JSON.stringify({ callDisabled: callDisabled.status, disabledListed: idsDisabled.includes(toggleName), enabledListed: idsEnabled.includes(toggleName), deletedListed: idsDeleted.includes(toggleName) }).slice(0, 280)
  )
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolvePort(port))
    })
  })
}

async function startOwnServer(adminToken, cherryCloudUrl) {
  const port = await getFreePort()
  const dataDir = mkdtempSync(join(tmpdir(), 'csw-smoke-'))
  const child = spawn(process.execPath, [resolve(PROJECT_ROOT, 'node_modules/tsx/dist/cli.mjs'), 'server/index.ts'], {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      CHERRY_WEB_DATA_DIR: dataDir,
      NODE_ENV: 'development',
      WEB_TOOLS_ALLOW_PRIVATE: '1',
      TASK_TICK_MS: '150',
      CHANNEL_POLL_MS: '100',
      MODEL_GROUP_MIN_HEALTH_INTERVAL_MS: '200',
      ...(cherryCloudUrl ? { CHERRY_CLOUD_API_ORIGIN: cherryCloudUrl, CHERRY_CLOUD_REGION: 'cn' } : {}),
      ...(adminToken ? { CHERRY_WEB_ADMIN_TOKEN: adminToken } : {})
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  let output = ''
  child.stdout.on('data', (chunk) => (output = (output + chunk).slice(-4000)))
  child.stderr.on('data', (chunk) => (output = (output + chunk).slice(-4000)))
  return { port, dataDir, child, getOutput: () => output }
}

async function main() {
  let own = null
  let cloudMock = null
  if (!BASE) {
    if (!ADMIN_TOKEN) ADMIN_TOKEN = `smoke-admin-${SUFFIX}`
    cloudMock = await mockCherryCloud()
    own = await startOwnServer(ADMIN_TOKEN, cloudMock.url)
    BASE = `http://127.0.0.1:${own.port}`
  }
  console.log(`\nCherry Studio Web 冒烟测试 → ${BASE}${own ? '（已自动启动独立后端与临时数据目录）' : ''}`)
  const ready = await waitForServer()
  if (!ready) {
    console.error('\n后端启动失败或无法连接。' + (own ? `\n--- server output ---\n${own.getOutput()}` : '请先启动服务（pnpm dev:server 或 pnpm start）。') + '\n')
    if (own) {
      own.child.kill()
      rmSync(own.dataDir, { recursive: true, force: true })
    }
    process.exit(1)
  }
  const { server: mockServer, url: mockUrl, groupMode } = await mockUpstream()
  try {
    await testAdminAuth()
    await testCatalog()
    const providers = await testProviders(mockUrl)
    await testModelDisplayAndTest(providers)
    const gatewayKeys = await testGateway(mockUrl, providers)
    await testAnthropicMessages(gatewayKeys.key)
    await testMcp()
    await testMcpGateway(gatewayKeys.key, gatewayKeys.keyInfo, mockUrl)
    await testKnowledge(gatewayKeys.key, providers.openaiProvider)
    await testMemory(gatewayKeys.key)
    await testTasks(mockUrl)
    await testMediaRerank(gatewayKeys.key, providers.openaiProvider)
    await testDocExtract(gatewayKeys.key)
    await testPromptLibrary(gatewayKeys.key)
    await testWebhookFormats(mockUrl)
    await testResponses(gatewayKeys.key)
    await testSkills(gatewayKeys.key)
    await testToolPermissions(gatewayKeys.key)
    await testGovernance(gatewayKeys.key, gatewayKeys.keyInfo, providers.openaiProvider)
    await testPdfExtract(gatewayKeys.key)
    await testChannels(mockUrl)
    await testMiniApps(gatewayKeys.key)
    await testModelGroups(gatewayKeys.key, mockUrl, groupMode)
    await testBackup(mockUrl)
    await testNewFeatures(gatewayKeys.key, mockUrl)
    await testProviderQuota(gatewayKeys.key, mockUrl)
    if (cloudMock) await testCherryCloud(gatewayKeys.key, cloudMock)
  } catch (error) {
    failed++
    failures.push(`uncaught: ${error?.stack || error}`)
    console.error('\n测试执行异常：', error)
  } finally {
    await cleanup()
    await waitForClose(mockServer)
    if (cloudMock) await waitForClose(cloudMock.server)
    if (own) {
      await new Promise((resolveExit) => {
        own.child.once('exit', resolveExit)
        own.child.kill()
        setTimeout(resolveExit, 3000)
      })
      try {
        rmSync(own.dataDir, { recursive: true, force: true })
      } catch {
        // temp dir cleanup is best-effort
      }
    }
  }
  console.log(`\n结果：${passed} 通过，${failed} 失败`)
  if (failed) {
    if (own) console.log(`\n--- server output (tail) ---\n${own.getOutput()}`)
    console.log('失败项：\n - ' + failures.join('\n - '))
    process.exit(1)
  }
}

main()
