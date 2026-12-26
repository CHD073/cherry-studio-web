import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import {
  CircleAlert,
  Cloud,
  Download,
  FileClock,
  HardDrive,
  RefreshCw,
  Save,
  ShieldAlert,
  Upload
} from 'lucide-react'
import type { BackupState } from '../../shared/types'
import { api, errorMessage } from '../api'
import { cn, formatTime } from '../utils'
import {
  Badge,
  Button,
  Card,
  ConfirmModal,
  Field,
  Input,
  Notice,
  PageHeader,
  SectionTitle,
  Spinner,
  useToast
} from '../components/ui'

const RESTORE_LABEL: Record<string, string> = {
  providers: '供应商',
  gatewayKeys: '网关密钥',
  mcpServers: 'MCP 服务器',
  knowledgeBases: '知识库',
  memoryRecords: '记忆',
  tasks: '定时任务',
  prompts: '提示词',
  skills: 'Skills',
  aliases: '模型别名',
  channels: 'IM 频道',
  miniApps: 'Mini Apps'
}

function restoreSummary(restored?: Record<string, number>): string {
  if (!restored) return ''
  return Object.entries(restored)
    .filter(([, value]) => Number(value) > 0)
    .map(([key, value]) => `${RESTORE_LABEL[key] || key} ${value}`)
    .join(' · ')
}

function exportFileName(): string {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  return `cherry-studio-web-backup-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.json`
}

/**
 * Backup & sync page: full configuration snapshot export / import (including recently persisted
 * gateway conversation logs) plus manual WebDAV upload and restore.
 */
export function BackupPage() {
  const { toast } = useToast()
  const [backup, setBackup] = useState<BackupState | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [url, setUrl] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [filename, setFilename] = useState('cherry-studio-web-backup.json')
  const [savingConfig, setSavingConfig] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [importing, setImporting] = useState(false)
  const [confirmRestore, setConfirmRestore] = useState(false)
  const [pendingImport, setPendingImport] = useState<{ snapshot: Record<string, unknown>; summary: string } | null>(null)
  const [importError, setImportError] = useState('')
  const fileInputRef = useRef<HTMLInputElement>(null)

  const applyBackup = useCallback((state: BackupState) => {
    setBackup(state)
    setUrl(state.webdav.url || '')
    setUsername(state.webdav.username || '')
    setPassword('')
    setFilename(state.webdav.filename || 'cherry-studio-web-backup.json')
  }, [])

  const load = useCallback(
    async (silent = false) => {
      if (!silent) {
        setLoading(true)
        setLoadError('')
      }
      try {
        applyBackup(await api.getBackup())
      } catch (error) {
        if (!silent) setLoadError(errorMessage(error))
      } finally {
        if (!silent) setLoading(false)
      }
    },
    [applyBackup]
  )

  useEffect(() => {
    void load()
  }, [load])

  const saveConfig = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (savingConfig) return
    setSavingConfig(true)
    try {
      const webdav: { url: string; username: string; filename: string; password?: string } = {
        url: url.trim(),
        username: username.trim(),
        filename: filename.trim()
      }
      if (password) webdav.password = password
      const state = await api.updateBackup({ webdav })
      applyBackup(state)
      toast(state.webdav.configured ? 'WebDAV 配置已保存' : '已清除 WebDAV 地址（自动同步未配置）')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setSavingConfig(false)
    }
  }

  const uploadNow = async () => {
    if (uploading) return
    setUploading(true)
    try {
      const result = await api.uploadBackup()
      await load(true)
      if (result.ok) toast(result.message || '已上传完整备份到 WebDAV')
      else toast(result.message || 'WebDAV 上传失败', 'error')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setUploading(false)
    }
  }

  const downloadNow = async () => {
    setConfirmRestore(false)
    if (downloading) return
    setDownloading(true)
    try {
      const result = await api.downloadBackup()
      await load(true)
      if (result.ok) {
        const summary = restoreSummary(result.restored)
        toast(summary ? `已从 WebDAV 恢复：${summary}` : result.message || '已从 WebDAV 恢复备份')
      } else {
        toast(result.message || 'WebDAV 恢复失败', 'error')
      }
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setDownloading(false)
    }
  }

  const exportSnapshot = async () => {
    if (exporting) return
    setExporting(true)
    try {
      const snapshot = await api.exportBackup()
      const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' })
      const objectUrl = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = objectUrl
      link.download = exportFileName()
      document.body.appendChild(link)
      link.click()
      link.remove()
      URL.revokeObjectURL(objectUrl)
      toast('备份快照已导出（请妥善保管，文件包含明文密钥）')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setExporting(false)
    }
  }

  const pickImportFile = () => {
    setImportError('')
    fileInputRef.current?.click()
  }

  const handleImportFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setImportError('')
    try {
      const text = await file.text()
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new Error('文件不是有效的 JSON')
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('备份快照格式无效')
      const snapshot = parsed as Record<string, unknown>
      if (snapshot.format !== 'cherry-studio-web-backup' || snapshot.version !== 1) {
        throw new Error('备份格式无效：需要 cherry-studio-web-backup v1 快照')
      }
      const data = (snapshot.data || {}) as Record<string, any>
      const parts = [
        `${Array.isArray(data.providers) ? data.providers.length : 0} 个供应商`,
        `${Array.isArray(data.gateway?.keys) ? data.gateway.keys.length : 0} 个网关密钥`,
        `${Array.isArray(data.mcpServers) ? data.mcpServers.length : 0} 个 MCP 服务器`,
        `${Array.isArray(data.knowledge?.bases) ? data.knowledge.bases.length : 0} 个知识库`,
        `${Array.isArray(data.memory?.records) ? data.memory.records.length : 0} 条记忆`,
        `${Array.isArray(data.tasks) ? data.tasks.length : 0} 个任务`,
        `${Array.isArray(data.prompts?.prompts) ? data.prompts.prompts.length : 0} 个提示词`,
        `${Array.isArray(data.skills?.skills) ? data.skills.skills.length : 0} 个 Skill`,
        `${Array.isArray(data.governance?.aliases) ? data.governance.aliases.length : 0} 个别名`,
        `${Array.isArray(data.channels) ? data.channels.length : 0} 个 IM 频道`,
        `${Array.isArray(data.miniApps?.apps) ? data.miniApps.apps.length : 0} 个 Mini App`,
        `${Array.isArray(data.gateway?.logs) ? data.gateway.logs.length : 0} 条网关日志`
      ]
      setPendingImport({ snapshot, summary: parts.join(' · ') })
    } catch (error) {
      const message = errorMessage(error)
      setImportError(message)
      toast(message, 'error')
    }
  }

  const confirmImport = async () => {
    if (!pendingImport || importing) return
    setImporting(true)
    try {
      const result = await api.importBackup(pendingImport.snapshot)
      setPendingImport(null)
      await load(true)
      const summary = restoreSummary(result.restored)
      toast(summary ? `快照已导入：${summary}` : '快照已导入')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setImporting(false)
    }
  }

  const configured = Boolean(backup?.webdav.configured)
  const lastResult = backup?.lastBackupResult

  return (
    <div>
      <PageHeader
        title="备份与同步"
        description="把完整配置导出为 JSON 快照（含最近 500 条网关对话日志），或配置 WebDAV 一键上传 / 恢复，用于迁移、备份与跨设备同步。快照中的密钥与 Token 为明文，请妥善保管。"
        actions={
          <Button
            variant="ghost"
            size="sm"
            icon={<RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />}
            onClick={() => void load()}
            disabled={loading}
          >
            刷新
          </Button>
        }
      />

      {loading && !backup ? (
        <Card className="flex flex-col items-center justify-center gap-3 py-20">
          <Spinner className="h-6 w-6 text-brand" />
          <div className="text-sm text-ink-2">正在载入备份配置…</div>
        </Card>
      ) : !backup && loadError ? (
        <Card className="flex flex-col items-center justify-center gap-3 py-16 text-center">
          <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-err-soft text-err">
            <CircleAlert className="h-6 w-6" />
          </span>
          <div className="text-base font-semibold text-ink">加载失败</div>
          <div className="max-w-md text-[13px] leading-relaxed text-ink-2">{loadError}</div>
          <Button variant="primary" size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => void load()}>
            重试
          </Button>
        </Card>
      ) : backup ? (
        <div className="space-y-5">
          <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,0.55fr)_minmax(0,0.45fr)]">
            {/* WebDAV sync */}
            <Card>
              <SectionTitle
                icon={<Cloud className="h-4 w-4" />}
                title={
                  <span className="inline-flex flex-wrap items-center gap-2">
                    WebDAV 备份与恢复
                    {configured ? <Badge tone="ok">已配置</Badge> : <Badge tone="neutral">未配置</Badge>}
                  </span>
                }
                subtitle="填写 WebDAV 目录地址（例如坚果云、Nextcloud、群晖的 WebDAV 入口）。上传会 PUT 完整备份 JSON 到 <地址>/<文件名>；恢复会 GET 该文件并覆盖本机配置。"
              />

              <form onSubmit={saveConfig} className="mt-4 space-y-3.5">
                <Field label="WebDAV 目录地址" htmlFor="backup-url" hint="http:// 或 https:// 开头；末尾是否带 / 均可，例如 https://dav.example.com/dav/cherry">
                  <Input
                    id="backup-url"
                    value={url}
                    onChange={(event) => setUrl(event.target.value)}
                    placeholder="https://dav.example.com/dav/backup"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </Field>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="用户名（可选）" htmlFor="backup-username">
                    <Input
                      id="backup-username"
                      value={username}
                      onChange={(event) => setUsername(event.target.value)}
                      placeholder="WebDAV 用户名"
                      autoComplete="off"
                    />
                  </Field>
                  <Field
                    label="密码 / 应用密码"
                    htmlFor="backup-password"
                    hint={backup.webdav.hasPassword ? '已保存密码，留空保持不变' : 'AES-256-GCM 加密保存在本机'}
                  >
                    <Input
                      id="backup-password"
                      type="password"
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      placeholder={backup.webdav.hasPassword ? '留空则继续使用已保存密码' : 'WebDAV 密码或应用密码'}
                      autoComplete="new-password"
                    />
                  </Field>
                </div>
                <Field label="备份文件名" htmlFor="backup-filename" hint="不能包含路径分隔符或 ..，最长 120 字符">
                  <Input
                    id="backup-filename"
                    value={filename}
                    onChange={(event) => setFilename(event.target.value)}
                    placeholder="cherry-studio-web-backup.json"
                    spellCheck={false}
                  />
                </Field>

                <div className="flex flex-wrap items-center gap-2">
                  <Button type="submit" variant="primary" size="sm" icon={<Save className="h-3.5 w-3.5" />} loading={savingConfig}>
                    保存 WebDAV 配置
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<Upload className="h-3.5 w-3.5" />}
                    onClick={() => void uploadNow()}
                    loading={uploading}
                    disabled={!configured}
                  >
                    立即上传备份
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<Download className="h-3.5 w-3.5" />}
                    onClick={() => setConfirmRestore(true)}
                    loading={downloading}
                    disabled={!configured}
                  >
                    从 WebDAV 恢复
                  </Button>
                </div>
              </form>

              <div className="mt-4 rounded-xl border border-line bg-surface-2/50 px-3.5 py-3">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px]">
                  <FileClock className="h-3.5 w-3.5 text-ink-3" />
                  <span className="text-ink-2">上次上传：</span>
                  <span className="font-medium text-ink">{backup.lastBackupAt ? formatTime(backup.lastBackupAt) : '尚未上传'}</span>
                  <span className="text-ink-3">·</span>
                  <span className="text-ink-2">上次恢复：</span>
                  <span className="font-medium text-ink">{backup.lastRestoreAt ? formatTime(backup.lastRestoreAt) : '尚未恢复'}</span>
                </div>
                {lastResult && (
                  <div
                    className={cn(
                      'mt-2 flex items-start gap-1.5 rounded-lg px-3 py-2 text-[12px] leading-relaxed',
                      lastResult.ok ? 'bg-ok-soft text-ok' : 'bg-err-soft text-err'
                    )}
                  >
                    <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span className="break-words">
                      {lastResult.ok ? '上传成功' : '上传失败'}（{formatTime(lastResult.at)}）：{lastResult.message}
                    </span>
                  </div>
                )}
                {!configured && (
                  <div className="mt-2 text-[11px] leading-relaxed text-ink-3">
                    保存 WebDAV 目录地址后即可上传与恢复；地址留空保存会清除 WebDAV 配置（已保存的密码也会一并清空）。上传 / 恢复操作不会自动执行，需要手动点击按钮。
                  </div>
                )}
              </div>
            </Card>

            {/* Snapshot export / import */}
            <Card>
              <SectionTitle
                icon={<HardDrive className="h-4 w-4" />}
                title="本地快照导出 / 导入"
                subtitle="导出的 JSON 可直接离线保存或拷贝到另一台机器导入。快照包含供应商、网关密钥、MCP、联网工具、知识库与向量、记忆、定时任务、提示词、Skills、路由策略与别名、IM 频道、Mini Apps 及最近 500 条网关日志；不含管理审计、累计用量计数、任务运行日志与 MCP 日志。"
              />

              <div className="mt-4 space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-line bg-surface-2/50 px-3.5 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] font-semibold text-ink">导出完整快照</div>
                    <p className="mt-1 text-[11.5px] leading-relaxed text-ink-3">
                      下载 <code className="font-mono">cherry-studio-web-backup-*.json</code>。包含 API Key、网关密钥哈希、Bot Token 与 WebDAV 密码等敏感数据（明文），请仅在可信位置保存。
                    </p>
                  </div>
                  <Button
                    variant="primary"
                    size="sm"
                    icon={<Download className="h-3.5 w-3.5" />}
                    onClick={() => void exportSnapshot()}
                    loading={exporting}
                  >
                    导出快照
                  </Button>
                </div>

                <div className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-line bg-surface-2/50 px-3.5 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] font-semibold text-ink">导入快照</div>
                    <p className="mt-1 text-[11.5px] leading-relaxed text-ink-3">
                      选择之前导出的 <code className="font-mono">cherry-studio-web-backup</code> v1 JSON。导入前会展示内容摘要，确认后覆盖本机配置并重启 Telegram 轮询；供应商、密钥等改动立即生效。
                    </p>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<Upload className="h-3.5 w-3.5" />}
                    onClick={pickImportFile}
                    disabled={importing}
                  >
                    选择快照文件
                  </Button>
                  <input ref={fileInputRef} type="file" accept=".json,application/json" className="hidden" onChange={(event) => void handleImportFile(event)} />
                </div>

                {importError && (
                  <Notice tone="err" icon={<CircleAlert className="h-4 w-4" />}>
                    {importError}
                  </Notice>
                )}

                <Notice tone="warn" icon={<ShieldAlert className="h-4 w-4" />}>
                  导入 / 从 WebDAV 恢复会整体替换本机配置：导入后 WebDAV 配置、管理审计、累计用量与各类运行日志不会被快照覆盖（网关日志会随快照替换）。恢复后建议刷新各页面确认数据。
                </Notice>
              </div>
            </Card>
          </div>

          <Card>
            <SectionTitle
              icon={<RefreshCw className="h-4 w-4" />}
              title="备份内容清单"
              subtitle="快照格式固定为 cherry-studio-web-backup v1，所有字段在导入时都会做类型校验与清洗，未知或损坏字段会被丢弃。"
            />
            <div className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {[
                ['模型服务', '供应商、Base URL、API Key、模型列表与启停状态'],
                ['API 网关', '网关开关、密钥（含权限 / 配额）、最近网关对话日志'],
                ['MCP 与联网工具', 'MCP 服务器配置（含环境变量与请求头）、联网搜索配置'],
                ['知识库与记忆', '知识库、文档、切片与向量、记忆记录与命名空间'],
                ['自动化', '定时任务（cron、模型、Webhook）、入站令牌与最近运行结果'],
                ['提示词、Skills 与路由', '提示词模板、Skills、模型别名、重试 / 回退、单价设置'],
                ['扩展能力', 'IM 频道（含 Bot Token / 频道令牌）、Mini Apps 与开关']
              ].map(([title, detail]) => (
                <div key={title} className="rounded-xl border border-line bg-surface-2/40 px-3.5 py-3">
                  <div className="text-[12.5px] font-semibold text-ink">{title}</div>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-ink-3">{detail}</p>
                </div>
              ))}
            </div>
          </Card>
        </div>
      ) : null}

      <ConfirmModal
        open={confirmRestore}
        onClose={() => {
          if (!downloading) setConfirmRestore(false)
        }}
        onConfirm={() => void downloadNow()}
        loading={downloading}
        title="从 WebDAV 恢复备份？"
        message={`将下载 ${backup?.webdav.filename || '备份文件'} 并用它替换本机的供应商、密钥、MCP、知识库、记忆、任务、提示词、Skills、路由策略、IM 频道、Mini Apps 与网关日志。当前配置会被覆盖（WebDAV 配置与审计保持不变）。`}
        confirmLabel="下载并恢复"
      />

      <ConfirmModal
        open={Boolean(pendingImport)}
        onClose={() => {
          if (!importing) setPendingImport(null)
        }}
        onConfirm={() => void confirmImport()}
        loading={importing}
        title="导入快照并覆盖本机配置？"
        message={pendingImport ? `快照包含：${pendingImport.summary}。确认后将整体替换本机对应配置，且无法撤销。` : ''}
        confirmLabel="导入并覆盖"
      />
    </div>
  )
}