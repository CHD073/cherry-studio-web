import { useRefreshOnRouteActive } from '../hooks/useRefreshOnRouteActive'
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
  Disclosure,
  Field,
  Input,
  Notice,
  PageHeader,
  PageState,
  SectionTitle,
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

const BACKUP_MANIFEST: Array<[string, string]> = [
  ['模型服务', '供应商、Base URL、API Key、模型列表与启停状态'],
  ['API 网关', '网关开关、密钥（含权限 / 配额）、最近 500 条网关日志'],
  ['MCP 与联网工具', 'MCP 服务器配置（含环境变量与请求头）、联网搜索配置'],
  ['知识库与记忆', '知识库、文档、切片与向量、长期记忆与命名空间'],
  ['自动化', '定时任务（Cron、模型、Webhook）、入站令牌与运行状态'],
  ['提示词、Skills 与路由', '提示词模板、Skills、模型别名、重试 / 回退与单价'],
  ['扩展能力', 'IM 频道（含 Bot Token）、Mini Apps 与启停状态']
]

/**
 * Backup & sync page: streamlined WebDAV sync + local JSON snapshot export/import,
 * with static manifest tucked neatly into a Disclosure.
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

  useRefreshOnRouteActive('backup', () => {
    void load(true)
  })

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
      toast(state.webdav.configured ? 'WebDAV 配置已保存' : '已清除 WebDAV 配置')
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
      toast('备份快照已导出（文件包含明文密钥，请妥善保管）')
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
        eyebrow="系统"
        title="备份与同步"
        description="导出或导入完整配置 JSON 快照，或通过 WebDAV 手动上传与跨设备恢复。"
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
        <PageState kind="loading" message="正在载入备份配置…" />
      ) : !backup && loadError ? (
        <PageState kind="error" message={loadError} onRetry={() => void load()} />
      ) : backup ? (
        <div className="space-y-5">
          <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,0.56fr)_minmax(0,0.44fr)]">
            {/* WebDAV sync */}
            <Card>
              <SectionTitle
                icon={<Cloud className="h-4 w-4" />}
                title={
                  <span className="inline-flex flex-wrap items-center gap-2">
                    WebDAV 同步
                    {configured ? <Badge tone="ok">已配置</Badge> : <Badge tone="neutral">未配置</Badge>}
                  </span>
                }
                subtitle="支持坚果云、Nextcloud、群晖等标准 WebDAV 目录，手动触发上传或恢复。"
              />

              <form onSubmit={saveConfig} className="mt-4 space-y-3.5">
                <Field label="WebDAV 目录地址" htmlFor="backup-url" hint="留空保存可清除配置与已保存密码">
                  <Input
                    id="backup-url"
                    value={url}
                    onChange={(event) => setUrl(event.target.value)}
                    placeholder="https://dav.example.com/dav/cherry"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </Field>
                <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                  <Field label="用户名（可选）" htmlFor="backup-username">
                    <Input id="backup-username" value={username} onChange={(event) => setUsername(event.target.value)} placeholder="WebDAV 用户名" autoComplete="off" />
                  </Field>
                  <Field
                    label="密码 / 应用密码"
                    htmlFor="backup-password"
                    hint={backup.webdav.hasPassword ? '已加密保存，留空保持不变' : '本机 AES-256-GCM 加密存储'}
                  >
                    <Input
                      id="backup-password"
                      type="password"
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      placeholder={backup.webdav.hasPassword ? '留空继续使用已保存密码' : '输入密码'}
                      autoComplete="new-password"
                    />
                  </Field>
                </div>
                <Field label="备份文件名" htmlFor="backup-filename">
                  <Input id="backup-filename" value={filename} onChange={(event) => setFilename(event.target.value)} placeholder="cherry-studio-web-backup.json" spellCheck={false} />
                </Field>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button type="submit" variant="primary" size="sm" icon={<Save className="h-3.5 w-3.5" />} loading={savingConfig}>
                    保存配置
                  </Button>
                  <Button variant="secondary" size="sm" icon={<Upload className="h-3.5 w-3.5" />} onClick={() => void uploadNow()} loading={uploading} disabled={!configured}>
                    立即上传
                  </Button>
                  <Button variant="secondary" size="sm" icon={<Download className="h-3.5 w-3.5" />} onClick={() => setConfirmRestore(true)} loading={downloading} disabled={!configured}>
                    从 WebDAV 恢复
                  </Button>
                </div>
              </form>

              <div className="mt-4 rounded-xl bg-surface-2/70 px-3.5 py-3 text-xs">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ink-2 tabular-nums">
                  <FileClock className="h-3.5 w-3.5 text-ink-3" />
                  <span>上次上传：<strong className="font-medium text-ink">{backup.lastBackupAt ? formatTime(backup.lastBackupAt) : '尚未上传'}</strong></span>
                  <span className="text-ink-3">·</span>
                  <span>上次恢复：<strong className="font-medium text-ink">{backup.lastRestoreAt ? formatTime(backup.lastRestoreAt) : '尚未恢复'}</strong></span>
                </div>
                {lastResult && (
                  <div
                    className={cn(
                      'mt-2 flex items-start gap-1.5 rounded-lg px-3 py-2 text-xs leading-relaxed',
                      lastResult.ok ? 'bg-ok-soft text-ok' : 'bg-err-soft text-err'
                    )}
                  >
                    <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span className="break-words">
                      {lastResult.ok ? '上传成功' : '上传失败'}（{formatTime(lastResult.at)}）：{lastResult.message}
                    </span>
                  </div>
                )}
              </div>
            </Card>

            {/* Local snapshot */}
            <Card>
              <SectionTitle
                icon={<HardDrive className="h-4 w-4" />}
                title="本地快照"
                subtitle="离线导出或导入 cherry-studio-web-backup v1 JSON 文件。"
              />

              <div className="mt-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-surface-2/50 px-4 py-3.5">
                  <div className="min-w-0 flex-1">
                    <div className="text-[13.5px] font-semibold text-ink">导出完整快照</div>
                    <p className="mt-0.5 text-xs text-ink-3">包含明文 API Key 与 Token，请妥善保存在可信位置。</p>
                  </div>
                  <Button variant="primary" size="sm" icon={<Download className="h-3.5 w-3.5" />} onClick={() => void exportSnapshot()} loading={exporting}>
                    导出 JSON
                  </Button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-surface-2/50 px-4 py-3.5">
                  <div className="min-w-0 flex-1">
                    <div className="text-[13.5px] font-semibold text-ink">导入快照恢复</div>
                    <p className="mt-0.5 text-xs text-ink-3">导入前展示内容摘要，确认后覆盖当前本机配置。</p>
                  </div>
                  <Button variant="secondary" size="sm" icon={<Upload className="h-3.5 w-3.5" />} onClick={pickImportFile} disabled={importing}>
                    选择文件
                  </Button>
                  <input ref={fileInputRef} type="file" accept=".json,application/json" className="hidden" onChange={(event) => void handleImportFile(event)} />
                </div>

                {importError && (
                  <Notice tone="err" icon={<CircleAlert className="h-4 w-4" />}>
                    {importError}
                  </Notice>
                )}

                <Notice tone="warn" icon={<ShieldAlert className="h-4 w-4" />}>
                  恢复会整体覆盖业务配置（WebDAV 配置、管理审计、累计用量与任务/MCP 运行日志不受影响）。
                </Notice>
              </div>
            </Card>
          </div>

          <Disclosure title="查看备份快照包含的 7 类内容清单">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              {BACKUP_MANIFEST.map(([title, detail]) => (
                <div key={title} className="rounded-lg border border-line bg-surface px-3 py-2.5">
                  <div className="text-xs font-semibold text-ink">{title}</div>
                  <p className="mt-0.5 text-xs leading-relaxed text-ink-3">{detail}</p>
                </div>
              ))}
            </div>
          </Disclosure>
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
        message={`将从 ${url || 'WebDAV'} 下载 ${filename || 'cherry-studio-web-backup.json'} 并覆盖当前全部业务配置。此操作不可撤销。`}
        confirmLabel="确认恢复"
      />

      <ConfirmModal
        open={Boolean(pendingImport)}
        onClose={() => {
          if (!importing) setPendingImport(null)
        }}
        onConfirm={() => void confirmImport()}
        loading={importing}
        title="导入快照并覆盖本机配置？"
        message={
          pendingImport ? (
            <div className="space-y-2">
              <p>快照内容：{pendingImport.summary}</p>
              <p>确认后将整体替换本机业务配置并立即生效，此操作不可撤销。</p>
            </div>
          ) : null
        }
        confirmLabel="确认导入"
      />
    </div>
  )
}