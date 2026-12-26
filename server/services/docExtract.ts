/**
 * Document text extraction: DOCX / XLSX / PPTX (ZIP + XML), HTML, plain text, PDF text layer
 * (pdfjs-dist) and image / scanned-PDF OCR (tesseract.js with bundled English + Simplified Chinese
 * language data, PDF pages rasterized with @napi-rs/canvas).
 */
import { copyFileSync, existsSync, mkdirSync, renameSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { GatewayError } from './llm'
import { htmlToReadableText } from './webTools'

const MAX_INPUT_BYTES = 8 * 1024 * 1024
const MAX_DECOMPRESSED_BYTES = 24 * 1024 * 1024
const MAX_TEXT_CHARS = 500_000
const MAX_OCR_PDF_PAGES = 6
const OCR_LANGUAGE_PACKAGES = ['eng', 'chi_sim'] as const

export type ExtractedFormat = 'docx' | 'xlsx' | 'pptx' | 'pdf' | 'image' | 'html' | 'text'

export interface ExtractedDocument {
  filename?: string
  format: ExtractedFormat
  title?: string
  chars: number
  text: string
  truncated?: boolean
  /** True when the text was produced (or augmented) by OCR. */
  ocr?: boolean
  /** Number of pages processed for PDF inputs (text extraction or OCR). */
  pageCount?: number
}

// ---------------------------------------------------------------------------
// Minimal ZIP reader (central directory + stored / deflate entries)
// ---------------------------------------------------------------------------

interface ZipEntry {
  name: string
  method: number
  compressedSize: number
  localHeaderOffset: number
}

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50

function readZipEntries(buffer: Buffer): Map<string, ZipEntry> {
  const limit = Math.max(0, buffer.length - 22 - 0xffff)
  let eocd = -1
  for (let i = buffer.length - 22; i >= limit; i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new GatewayError('文件不是有效的 ZIP / Office 文档（找不到 ZIP 目录）', 400, 'invalid_document')
  const entryCount = buffer.readUInt16LE(eocd + 10)
  const centralOffset = buffer.readUInt32LE(eocd + 16)
  if (entryCount > 5000) throw new GatewayError('文档内部条目过多，已拒绝解析', 400, 'invalid_document')
  const entries = new Map<string, ZipEntry>()
  let offset = centralOffset
  for (let i = 0; i < entryCount; i++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL_SIGNATURE) break
    const method = buffer.readUInt16LE(offset + 10)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const localHeaderOffset = buffer.readUInt32LE(offset + 42)
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')
    entries.set(name, { name, method, compressedSize, localHeaderOffset })
    offset += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

function readZipEntry(buffer: Buffer, entry: ZipEntry, budget: { remaining: number }): Buffer {
  const offset = entry.localHeaderOffset
  if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== LOCAL_SIGNATURE) {
    throw new GatewayError('文档内部结构损坏（ZIP 本地头无效）', 400, 'invalid_document')
  }
  const nameLength = buffer.readUInt16LE(offset + 26)
  const extraLength = buffer.readUInt16LE(offset + 28)
  const start = offset + 30 + nameLength + extraLength
  const end = start + entry.compressedSize
  if (end > buffer.length) throw new GatewayError('文档内部结构损坏（条目越界）', 400, 'invalid_document')
  const raw = buffer.subarray(start, end)
  let data: Buffer
  if (entry.method === 0) data = raw
  else if (entry.method === 8) {
    try {
      data = inflateRawSync(raw, { maxOutputLength: Math.min(budget.remaining, 8 * 1024 * 1024) })
    } catch {
      throw new GatewayError('文档解压失败（可能文件已损坏或条目过大）', 400, 'invalid_document')
    }
  } else {
    throw new GatewayError(`不支持的 ZIP 压缩方式：${entry.method}`, 400, 'invalid_document')
  }
  budget.remaining -= data.length
  if (budget.remaining < 0) throw new GatewayError('文档解压后体积过大，已拒绝解析', 400, 'document_too_large')
  return data
}

function readZipText(buffer: Buffer, entries: Map<string, ZipEntry>, name: string, budget: { remaining: number }): string | null {
  const entry = entries.get(name)
  if (!entry) return null
  return readZipEntry(buffer, entry, budget).toString('utf8')
}

// ---------------------------------------------------------------------------
// XML helpers
// ---------------------------------------------------------------------------

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function collectTagText(fragment: string, tagPattern: RegExp): string {
  const parts: string[] = []
  let match: RegExpExecArray | null
  tagPattern.lastIndex = 0
  while ((match = tagPattern.exec(fragment)) !== null) parts.push(decodeXmlEntities(match[1]))
  return parts.join('')
}

function normalizeExtracted(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// ---------------------------------------------------------------------------
// DOCX / PPTX / XLSX extractors
// ---------------------------------------------------------------------------

function extractDocx(buffer: Buffer): { text: string; title?: string } {
  const entries = readZipEntries(buffer)
  const xml = readZipText(buffer, entries, 'word/document.xml', { remaining: MAX_DECOMPRESSED_BYTES })
  if (xml === null) throw new GatewayError('不是有效的 DOCX 文档（缺少 word/document.xml）', 400, 'invalid_document')
  // Core properties title is optional; keep it simple and skip docProps.
  const TAB_MARK = '\u0001TAB\u0001'
  const BREAK_MARK = '\u0001BR\u0001'
  const paragraphs: string[] = []
  for (const raw of xml.split(/<\/w:p>/)) {
    const withText = raw
      .replace(/<w:tab\b[^>]*\/>/g, TAB_MARK)
      .replace(/<w:(?:br|cr)\b[^>]*\/>/g, BREAK_MARK)
      .replace(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g, (_, text: string) => decodeXmlEntities(text))
    const piece = withText
      .replace(/<[^>]+>/g, '')
      .replaceAll(TAB_MARK, '\t')
      .replaceAll(BREAK_MARK, '\n')
      .replace(/ {2,}/g, ' ')
      .trim()
    if (piece) paragraphs.push(piece)
  }
  const text = normalizeExtracted(paragraphs.join('\n'))
  if (!text) throw new GatewayError('DOCX 文档中没有可提取的文本', 400, 'empty_document')
  return { text }
}

function extractPptx(buffer: Buffer): { text: string } {
  const entries = readZipEntries(buffer)
  const budget = { remaining: MAX_DECOMPRESSED_BYTES }
  const slides = [...entries.keys()]
    .map((name) => {
      const match = /^ppt\/slides\/slide(\d+)\.xml$/.exec(name)
      return match ? { name, index: Number(match[1]) } : null
    })
    .filter((item): item is { name: string; index: number } => item !== null)
    .sort((a, b) => a.index - b.index)
  if (slides.length === 0) throw new GatewayError('不是有效的 PPTX 文档（没有幻灯片）', 400, 'invalid_document')
  const parts: string[] = []
  for (const slide of slides) {
    const xml = readZipText(buffer, entries, slide.name, budget)
    if (!xml) continue
    const paragraphs: string[] = []
    for (const paragraph of xml.split(/<\/a:p>/)) {
      const piece = collectTagText(paragraph, /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g).trim()
      if (piece) paragraphs.push(piece)
    }
    if (paragraphs.length > 0) parts.push(paragraphs.join('\n'))
  }
  const text = normalizeExtracted(parts.join('\n\n'))
  if (!text) throw new GatewayError('PPTX 文档中没有可提取的文本', 400, 'empty_document')
  return { text }
}

function columnIndexFromRef(ref: string): number {
  const letters = /^([A-Z]+)/.exec(ref.toUpperCase())
  if (!letters) return -1
  let index = 0
  for (const char of letters[1]) index = index * 26 + (char.charCodeAt(0) - 64)
  return index - 1
}

function extractXlsx(buffer: Buffer): { text: string } {
  const entries = readZipEntries(buffer)
  const budget = { remaining: MAX_DECOMPRESSED_BYTES }
  // Shared strings
  const sharedStrings: string[] = []
  const sharedXml = readZipText(buffer, entries, 'xl/sharedStrings.xml', budget)
  if (sharedXml) {
    for (const raw of sharedXml.split(/<\/si>/)) {
      const match = /<si\b[^>]*>([\s\S]*)/.exec(raw)
      if (!match) continue
      sharedStrings.push(collectTagText(match[1], /<t\b[^>]*>([\s\S]*?)<\/t>/g))
    }
  }
  // Workbook sheet names + relationship targets
  const workbookXml = readZipText(buffer, entries, 'xl/workbook.xml', budget)
  if (!workbookXml) throw new GatewayError('不是有效的 XLSX 文档（缺少 xl/workbook.xml）', 400, 'invalid_document')
  const relsXml = readZipText(buffer, entries, 'xl/_rels/workbook.xml.rels', budget) || ''
  const relTargets = new Map<string, string>()
  for (const match of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
    const tag = match[0]
    const id = /\bId="([^"]+)"/.exec(tag)?.[1]
    const target = /\bTarget="([^"]+)"/.exec(tag)?.[1]
    if (id && target) relTargets.set(id, target)
  }
  const sheets: Array<{ name: string; path: string }> = []
  for (const match of workbookXml.matchAll(/<sheet\b[^>]*>/g)) {
    const tag = match[0]
    const name = decodeXmlEntities(/\bname="([^"]*)"/.exec(tag)?.[1] || `Sheet${sheets.length + 1}`)
    const relId = /\br:id="([^"]+)"/.exec(tag)?.[1] || ''
    const target = relTargets.get(relId)
    if (!target) continue
    const path = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`
    sheets.push({ name, path })
  }
  if (sheets.length === 0) {
    // Fallback: scan worksheet files directly.
    for (const name of [...entries.keys()].filter((key) => /^xl\/worksheets\/sheet\d+\.xml$/.test(key)).sort()) {
      sheets.push({ name: name.replace(/^.*sheet(\d+)\.xml$/, 'Sheet$1'), path: name })
    }
  }
  const blocks: string[] = []
  for (const sheet of sheets) {
    const xml = readZipText(buffer, entries, sheet.path, budget)
    if (!xml) continue
    const rows: string[] = []
    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const rowXml = rowMatch[1]
      const cells: string[] = []
      for (const cellMatch of rowXml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cellMatch[1]
        const inner = cellMatch[2] || ''
        const type = /\bt="([^"]+)"/.exec(attrs)?.[1] || ''
        const ref = /\br="([A-Za-z]+\d+)"/.exec(attrs)?.[1] || ''
        const column = ref ? columnIndexFromRef(ref) : cells.length
        let value = ''
        if (type === 's') {
          const index = Number(/<v>\s*(\d+)\s*<\/v>/.exec(inner)?.[1])
          value = Number.isInteger(index) && index >= 0 && index < sharedStrings.length ? sharedStrings[index] : ''
        } else if (type === 'inlineStr') {
          value = collectTagText(inner, /<t\b[^>]*>([\s\S]*?)<\/t>/g)
        } else if (type === 'b') {
          value = /<v>\s*1\s*<\/v>/.test(inner) ? 'TRUE' : 'FALSE'
        } else {
          value = decodeXmlEntities(/<v>([\s\S]*?)<\/v>/.exec(inner)?.[1] || '')
        }
        if (column >= 0 && column < 200) {
          while (cells.length < column) cells.push('')
          cells[column] = value.replace(/\s*\n\s*/g, ' ').trim()
        }
      }
      if (cells.some((cell) => cell !== '')) rows.push(cells.join('\t').replace(/\t+$/g, ''))
    }
    if (rows.length > 0) blocks.push(`## ${sheet.name}\n${rows.join('\n')}`)
  }
  const text = normalizeExtracted(blocks.join('\n\n'))
  if (!text) throw new GatewayError('XLSX 文档中没有可提取的文本', 400, 'empty_document')
  return { text }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

const TEXT_EXTENSIONS = new Set(['txt', 'md', 'markdown', 'json', 'csv', 'tsv', 'log', 'yml', 'yaml', 'xml', 'html', 'htm'])

function normalizeOcrLangs(value: unknown): string[] {
  const raw = typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : process.env.CHERRY_WEB_OCR_LANGS || 'eng+chi_sim'
  const list = raw
    .split(/[+,]/)
    .map((item) => item.trim())
    .filter(Boolean)
  const unique = [...new Set(list)]
  if (unique.length === 0) return ['eng', 'chi_sim']
  if (unique.length > 3) throw new GatewayError('OCR 语言数量过多（最多 3 种）', 400, 'invalid_input')
  for (const lang of unique) {
    if (!(OCR_LANGUAGE_PACKAGES as readonly string[]).includes(lang)) {
      throw new GatewayError(`不支持的 OCR 语言「${lang}」，内置支持：${OCR_LANGUAGE_PACKAGES.join(' / ')}`, 400, 'unsupported_ocr_language')
    }
  }
  return unique
}

let ocrLangDirCache: Promise<string> | null = null

/** Copy the bundled Tesseract traineddata files into a shared directory that tesseract.js can read. */
function ensureOcrLangDir(): Promise<string> {
  if (ocrLangDirCache) return ocrLangDirCache
  ocrLangDirCache = (async () => {
    const require = createRequire(import.meta.url)
    const dir = join(tmpdir(), 'csw-ocr-tessdata')
    mkdirSync(dir, { recursive: true })
    for (const lang of OCR_LANGUAGE_PACKAGES) {
      const dest = join(dir, `${lang}.traineddata.gz`)
      if (existsSync(dest) && !existsSync(`${dest}.tmp`)) continue
      let pkgDir = ''
      try {
        pkgDir = dirname(require.resolve(`@tesseract.js-data/${lang}`))
      } catch {
        throw new GatewayError(`缺少 OCR 语言数据包 @tesseract.js-data/${lang}，请重新安装依赖`, 500, 'ocr_unavailable')
      }
      const src = [join(pkgDir, '4.0.0_best_int', `${lang}.traineddata.gz`), join(pkgDir, '4.0.0', `${lang}.traineddata.gz`)].find((file) => existsSync(file))
      if (!src) throw new GatewayError(`OCR 语言数据文件缺失：${lang}.traineddata.gz`, 500, 'ocr_unavailable')
      const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`
      try {
        copyFileSync(src, tmp)
        renameSync(tmp, dest)
      } catch (error) {
        throw new GatewayError(`准备 OCR 语言数据失败：${error instanceof Error ? error.message : String(error)}`, 500, 'ocr_unavailable')
      }
    }
    return dir
  })().catch((error) => {
    ocrLangDirCache = null
    throw error
  })
  return ocrLangDirCache
}

async function createOcrWorker(langs: string[]): Promise<any> {
  const langDir = await ensureOcrLangDir()
  let tesseract: any
  try {
    tesseract = await import('tesseract.js')
  } catch (error) {
    throw new GatewayError(`OCR 引擎加载失败：${error instanceof Error ? error.message : String(error)}`, 500, 'ocr_unavailable')
  }
  try {
    return await tesseract.createWorker(langs.join('+'), 1, {
      langPath: langDir,
      gzip: true,
      cacheMethod: 'none',
      logger: () => undefined
    })
  } catch (error) {
    throw new GatewayError(`OCR 引擎初始化失败：${error instanceof Error ? error.message : String(error)}`, 500, 'ocr_unavailable')
  }
}

async function recognizeWithWorker(worker: any, image: Buffer): Promise<string> {
  try {
    const result = await worker.recognize(image)
    const raw = typeof result?.data?.text === 'string' ? result.data.text : ''
    // Chinese OCR often inserts spaces between adjacent CJK characters / punctuation; remove those
    // while keeping line breaks and spaces between Chinese and Latin text.
    const polished = raw.replace(/([\u3000-\u303f\u4e00-\u9fff\uff00-\uffef])[ \t]+(?=[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef])/g, '$1')
    return normalizeExtracted(polished)
  } catch (error) {
    throw new GatewayError(`OCR 识别失败：${error instanceof Error ? error.message : String(error)}`, 500, 'ocr_failed')
  }
}

async function terminateWorker(worker: any): Promise<void> {
  try {
    await worker?.terminate()
  } catch {
    // ignore cleanup errors
  }
}

async function ocrImageBuffer(buffer: Buffer, langs: string[]): Promise<string> {
  const worker = await createOcrWorker(langs)
  try {
    return await recognizeWithWorker(worker, buffer)
  } finally {
    await terminateWorker(worker)
  }
}

async function ocrPdfPages(doc: any, totalPages: number, langs: string[]): Promise<string> {
  const canvas: any = await import('@napi-rs/canvas')
  // pdfjs-dist rendering expects a few DOM globals in Node; @napi-rs/canvas provides compatible implementations.
  const globals = globalThis as any
  globals.DOMMatrix ??= canvas.DOMMatrix
  globals.ImageData ??= canvas.ImageData
  globals.Path2D ??= canvas.Path2D
  const worker = await createOcrWorker(langs)
  const pages = Math.max(0, Math.min(totalPages, MAX_OCR_PDF_PAGES))
  try {
    const texts: string[] = []
    for (let pageNumber = 1; pageNumber <= pages; pageNumber++) {
      const page = await doc.getPage(pageNumber)
      try {
        const base = page.getViewport({ scale: 1 })
        const scale = Math.min(2.2, Math.max(1.6, 1600 / Math.max(1, base.width)))
        const viewport = page.getViewport({ scale })
        const target = canvas.createCanvas(Math.max(1, Math.ceil(viewport.width)), Math.max(1, Math.ceil(viewport.height)))
        const context = target.getContext('2d')
        context.fillStyle = '#ffffff'
        context.fillRect(0, 0, target.width, target.height)
        await page.render({ canvas: target, canvasContext: context, viewport }).promise
        const image = target.toBuffer('image/png')
        const text = await recognizeWithWorker(worker, image)
        if (text) texts.push(text)
        target.width = 0
        target.height = 0
      } finally {
        try {
          page.cleanup()
        } catch {
          // ignore cleanup errors
        }
      }
    }
    return normalizeExtracted(texts.join('\n\n'))
  } finally {
    await terminateWorker(worker)
  }
}

/** Extract the text layer of a PDF with pdfjs-dist; optionally OCR (or fall back to OCR for scanned pages). */
async function extractPdf(buffer: Buffer, options: { ocr: boolean; langs: string[] }): Promise<{ text: string; ocr: boolean; pageCount: number }> {
  let pdfjs: any
  try {
    pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  } catch (error) {
    throw new GatewayError(`PDF 解析模块加载失败：${error instanceof Error ? error.message : String(error)}`, 500, 'pdf_parser_unavailable')
  }
  let doc: any
  try {
    doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), useSystemFonts: true, disableFontFace: true, isEvalSupported: false, verbosity: 0 }).promise
  } catch (error) {
    throw new GatewayError(`PDF 解析失败（文件可能已加密或损坏）：${error instanceof Error ? error.message : String(error)}`, 400, 'invalid_document')
  }
  try {
    const pages: string[] = []
    const total = Math.min(Number(doc.numPages) || 0, 400)
    if (!options.ocr) {
      for (let pageNumber = 1; pageNumber <= total; pageNumber++) {
        const page = await doc.getPage(pageNumber)
        const content = await page.getTextContent()
        const rows = (content.items || [])
          .map((item: any) => (typeof item?.str === 'string' ? `${item.str}${item.hasEOL ? '\n' : ' '}` : ''))
          .join('')
        const text = rows.replace(/[ \t]+\n/g, '\n').replace(/ {2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
        if (text) pages.push(text)
        try {
          page.cleanup()
        } catch {
          // ignore cleanup errors
        }
      }
    }
    const layerText = normalizeExtracted(pages.join('\n\n'))
    if (layerText && !options.ocr) return { text: layerText, ocr: false, pageCount: total }

    // No text layer (scanned PDF), or OCR explicitly requested: rasterize pages and recognize them.
    let ocrText = ''
    let ocrError: unknown = null
    try {
      ocrText = await ocrPdfPages(doc, total, options.langs)
    } catch (error) {
      ocrError = error
    }
    if (!ocrText && !layerText && ocrError) throw ocrError
    const full = normalizeExtracted(layerText && ocrText ? `${layerText}\n\n${ocrText}` : ocrText || layerText)
    if (!full) throw new GatewayError('PDF 中没有可提取的文本层，OCR 也未能识别出文字（可能是空白页或图片不清晰）', 400, 'empty_document')
    return { text: full, ocr: Boolean(ocrText), pageCount: total }
  } finally {
    try {
      await doc.destroy()
    } catch {
      // ignore cleanup errors
    }
  }
}

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp'])

function looksLikeImage(buffer: Buffer): boolean {
  if (buffer.length < 12) return false
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return true
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return true
  if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') return true
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) return true
  return false
}

function clampText(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_TEXT_CHARS) return { text, truncated: false }
  return { text: text.slice(0, MAX_TEXT_CHARS), truncated: true }
}

/** Extract readable text from an uploaded document (base64 or plain text input). */
export async function extractDocument(input: {
  filename?: unknown
  content?: unknown
  content_base64?: unknown
  ocr?: unknown
  ocrLang?: unknown
  ocr_lang?: unknown
}): Promise<ExtractedDocument> {
  const filename = typeof input.filename === 'string' && input.filename.trim() ? input.filename.trim().slice(0, 255) : undefined
  const extension = filename && filename.includes('.') ? filename.split('.').pop()!.toLowerCase() : ''
  const hasBase64 = typeof input.content_base64 === 'string' && input.content_base64.trim().length > 0
  const hasText = typeof input.content === 'string' && input.content.trim().length > 0
  if (!hasBase64 && !hasText) throw new GatewayError('请提供 content（文本）或 content_base64（Base64 编码的文件内容）', 400, 'invalid_input')
  const forceOcr = input.ocr === true || input.ocr === 'true' || input.ocr === 1
  const requestedLang = input.ocrLang ?? input.ocr_lang
  let ocrLangs: string[] | null = null
  const getOcrLangs = () => {
    if (!ocrLangs) ocrLangs = normalizeOcrLangs(requestedLang)
    return ocrLangs
  }

  let buffer: Buffer | null = null
  if (hasBase64) {
    // Strip an optional data URL prefix: data:...;base64,
    const raw = String(input.content_base64).replace(/^data:[^,]*,/, '').replace(/\s+/g, '')
    if (!/^[A-Za-z0-9+/_-]+=*$/.test(raw)) throw new GatewayError('content_base64 不是有效的 Base64 字符串', 400, 'invalid_input')
    buffer = Buffer.from(raw, raw.includes('-') || raw.includes('_') ? 'base64url' : 'base64')
    if (buffer.length === 0) throw new GatewayError('content_base64 解码后内容为空', 400, 'invalid_input')
    if (buffer.length > MAX_INPUT_BYTES) throw new GatewayError(`文件过大（${buffer.length} 字节），上限 ${MAX_INPUT_BYTES} 字节`, 400, 'document_too_large')
  }

  const decodePlain = (): ExtractedDocument => {
    const text = String(input.content ?? '').replace(/\r\n?/g, '\n')
    const clamped = clampText(text)
    return { ...(filename ? { filename } : {}), format: 'text', chars: clamped.text.length, text: clamped.text, ...(clamped.truncated ? { truncated: true } : {}) }
  }

  // Plain text pasted without a binary payload.
  if (!buffer) {
    if (extension === 'html' || extension === 'htm') {
      const { title, text } = htmlToReadableText(String(input.content ?? ''))
      const normalized = normalizeExtracted(text)
      const clamped = clampText(normalized)
      return { ...(filename ? { filename } : {}), ...(title ? { title } : {}), format: 'html', chars: clamped.text.length, text: clamped.text, ...(clamped.truncated ? { truncated: true } : {}) }
    }
    return decodePlain()
  }

  if (extension === 'pdf') {
    const result = await extractPdf(buffer, { ocr: forceOcr, langs: getOcrLangs() })
    const clamped = clampText(result.text)
    return {
      ...(filename ? { filename } : {}),
      format: 'pdf',
      chars: clamped.text.length,
      text: clamped.text,
      ...(result.ocr ? { ocr: true } : {}),
      pageCount: result.pageCount,
      ...(clamped.truncated ? { truncated: true } : {})
    }
  }
  if (IMAGE_EXTENSIONS.has(extension) || (!extension && looksLikeImage(buffer))) {
    const langs = getOcrLangs()
    const recognized = await ocrImageBuffer(buffer, langs)
    if (!recognized) throw new GatewayError('图片中没有识别出文字（OCR 结果为空）', 400, 'empty_document')
    const clamped = clampText(recognized)
    return {
      ...(filename ? { filename } : {}),
      format: 'image',
      chars: clamped.text.length,
      text: clamped.text,
      ocr: true,
      ...(clamped.truncated ? { truncated: true } : {})
    }
  }
  if (extension && !TEXT_EXTENSIONS.has(extension) && !['docx', 'xlsx', 'pptx'].includes(extension)) {
    throw new GatewayError(`不支持解析 .${extension} 文件（支持 docx / xlsx / pptx / pdf / png / jpg / webp / bmp / html / txt / md / json / csv 等文本格式）`, 400, 'unsupported_format')
  }

  if (extension === 'docx') {
    const { text } = extractDocx(buffer)
    const clamped = clampText(text)
    return { ...(filename ? { filename } : {}), format: 'docx', chars: clamped.text.length, text: clamped.text, ...(clamped.truncated ? { truncated: true } : {}) }
  }
  if (extension === 'pptx') {
    const { text } = extractPptx(buffer)
    const clamped = clampText(text)
    return { ...(filename ? { filename } : {}), format: 'pptx', chars: clamped.text.length, text: clamped.text, ...(clamped.truncated ? { truncated: true } : {}) }
  }
  if (extension === 'xlsx') {
    const { text } = extractXlsx(buffer)
    const clamped = clampText(text)
    return { ...(filename ? { filename } : {}), format: 'xlsx', chars: clamped.text.length, text: clamped.text, ...(clamped.truncated ? { truncated: true } : {}) }
  }

  // Text-like file uploaded as Base64.
  const decoded = new TextDecoder('utf-8').decode(buffer)
  if (decoded.includes('\u0000')) {
    throw new GatewayError('文件包含二进制内容，无法作为文本解析', 400, 'unsupported_format')
  }
  if (extension === 'html' || extension === 'htm') {
    const { title, text } = htmlToReadableText(decoded)
    const normalized = normalizeExtracted(text)
    const clamped = clampText(normalized)
    return { ...(filename ? { filename } : {}), ...(title ? { title } : {}), format: 'html', chars: clamped.text.length, text: clamped.text, ...(clamped.truncated ? { truncated: true } : {}) }
  }
  const trimmed = decoded.replace(/\r\n?/g, '\n').trim()
  const clamped = clampText(trimmed)
  return { ...(filename ? { filename } : {}), format: 'text', chars: clamped.text.length, text: clamped.text, ...(clamped.truncated ? { truncated: true } : {}) }
}