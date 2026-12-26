import { useCallback, useEffect, useState, type FormEvent } from 'react'
import {
  CircleAlert,
  Code,
  ExternalLink,
  Eye,
  LayoutGrid,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2
} from 'lucide-react'
import type { MiniAppRecord, MiniAppsState } from '../../shared/types'
import { api, errorMessage } from '../api'
import { cn, formatNumber, formatTime } from '../utils'
import {
  Badge,
  Button,
  Card,
  ConfirmModal,
  CopyButton,
  EmptyState,
  Field,
  Input,
  Modal,
  Notice,
  PageHeader,
  SectionTitle,
  Spinner,
  Switch,
  Textarea,
  useToast
} from '../components/ui'

/**
 * Build a data: URL for the in-page preview. data: documents get an opaque origin (no access to the
 * admin UI's localStorage / DOM, same as the public CSP-sandboxed page); this avoids a Chromium quirk
 * where nested iframes with a sandbox attribute or CSP sandbox response report a doubled viewport.
 * The public /apps/<slug> page still enforces the full CSP sandbox response header.
 */
function buildPreviewUrl(html: string): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}

const STARTER_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>今日清单</title>
  <style>
    :root { color-scheme: light dark; }
    body { margin: 0; padding: 28px 20px; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background: #faf7f7; color: #2b2224; }
    main { max-width: 520px; margin: 0 auto; background: #fff; border: 1px solid #eadfe1; border-radius: 18px; padding: 24px; box-shadow: 0 8px 28px rgba(60, 20, 30, .08); }
    h1 { margin: 0 0 6px; font-size: 22px; }
    p { margin: 0 0 18px; color: #7b6b6f; font-size: 13px; line-height: 1.6; }
    ul { list-style: none; margin: 0 0 16px; padding: 0; display: grid; gap: 8px; }
    li { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border: 1px solid #eee4e6; border-radius: 10px; background: #fcf9f9; }
    li.done span { color: #9c8c90; text-decoration: line-through; }
    li button { margin-left: auto; border: 0; background: transparent; color: #c73c4e; cursor: pointer; font-size: 12px; }
    form { display: flex; gap: 8px; }
    input { flex: 1; min-width: 0; padding: 10px 12px; border: 1px solid #dccfd2; border-radius: 10px; font-size: 14px; }
    form button { border: 0; border-radius: 10px; padding: 10px 16px; background: #d94b5e; color: #fff; font-weight: 600; cursor: pointer; }
    footer { margin-top: 16px; font-size: 12px; color: #9c8c90; }
  </style>
</head>
<body>
  <main>
    <h1>今日清单</h1>
    <p>一个完全离线运行的 Mini App 示例。数据只保存在当前页面内存中，刷新后重置。</p>
    <ul id="list"></ul>
    <form id="form">
      <input id="input" maxlength="60" placeholder="添加一项任务…" autocomplete="off" />
      <button type="submit">添加</button>
    </form>
    <footer id="summary"></footer>
  </main>
  <script>
    var items = [
      { text: '阅读 15 分钟', done: false },
      { text: '整理今天的待办', done: true }
    ];
    var list = document.getElementById('list');
    var summary = document.getElementById('summary');
    function render() {
      list.innerHTML = '';
      items.forEach(function (item, index) {
        var li = document.createElement('li');
        if (item.done) li.className = 'done';
        var box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = item.done;
        box.addEventListener('change', function () {
          item.done = box.checked;
          render();
        });
        var label = document.createElement('span');
        label.textContent = item.text;
        var remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = '删除';
        remove.addEventListener('click', function () {
          items.splice(index, 1);
          render();
        });
        li.appendChild(box);
        li.appendChild(label);
        li.appendChild(remove);
        list.appendChild(li);
      });
      var done = items.filter(function (item) { return item.done; }).length;
      summary.textContent = '已完成 ' + done + ' / ' + items.length;
    }
    document.getElementById('form').addEventListener('submit', function (event) {
      event.preventDefault();
      var input = document.getElementById('input');
      var text = input.value.trim();
      if (!text) return;
      items.push({ text: text, done: false });
      input.value = '';
      render();
    });
    render();
  </script>
</body>
</html>`

/**
 * Mini Apps page: single-file HTML widgets hosted at public `/apps/<slug>` behind a CSP sandbox
 * (opaque origin, no cookies / localStorage), managed entirely from the admin UI.
 */
export function MiniAppsPage() {
  const { toast } = useToast()
  const [data, setData] = useState<MiniAppsState | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [toggling, setToggling] = useState(false)
  const [modalOpen, setModalOpen] = useState(false)
  const [editing, setEditing] = useState<MiniAppRecord | null>(null)
  const [preview, setPreview] = useState<MiniAppRecord | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<MiniAppRecord | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [togglingId, setTogglingId] = useState('')

  const load = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true)
      setLoadError('')
    }
    try {
      setData(await api.getMiniApps())
    } catch (error) {
      if (!silent) setLoadError(errorMessage(error))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const toggleGlobal = async (next: boolean) => {
    setToggling(true)
    try {
      setData(await api.updateMiniApps({ enabled: next }))
      toast(next ? 'Mini Apps 托管已启用' : 'Mini Apps 托管已停用')
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setToggling(false)
    }
  }

  const toggleApp = async (app: MiniAppRecord, next: boolean) => {
    setTogglingId(app.id)
    try {
      setData(await api.updateMiniApp(app.id, { enabled: next }))
      toast(next ? `Mini App「${app.name}」已启用` : `Mini App「${app.name}」已停用`)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setTogglingId('')
    }
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      setData(await api.deleteMiniApp(deleteTarget.id))
      toast(`已删除 Mini App「${deleteTarget.name}」`)
      setDeleteTarget(null)
    } catch (error) {
      toast(errorMessage(error), 'error')
    } finally {
      setDeleting(false)
    }
  }

  const openCreate = () => {
    setEditing(null)
    setModalOpen(true)
  }

  const openEdit = (app: MiniAppRecord) => {
    setEditing(app)
    setModalOpen(true)
  }

  const handleSaved = (state: MiniAppsState, message: string) => {
    setData(state)
    setModalOpen(false)
    setEditing(null)
    toast(message)
  }

  const apps = data?.apps || []
  const enabledApps = apps.filter((app) => app.enabled).length
  const origin = window.location.origin

  return (
    <div>
      <PageHeader
        title="Mini Apps"
        description="在线创建单文件 HTML 小工具，托管在公开地址 /apps/<slug>。每个应用都带 CSP sandbox 响应头，以不透明源运行，无法读取管理界面的 Cookie 或 localStorage；可直接从浏览器调用本机 /v1 模型接口。"
        actions={
          <>
            <Button
              variant="ghost"
              size="sm"
              icon={<RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />}
              onClick={() => void load()}
              disabled={loading}
            >
              刷新
            </Button>
            <Button variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} onClick={openCreate}>
              新建 Mini App
            </Button>
          </>
        }
      />

      {loading && !data ? (
        <Card className="flex flex-col items-center justify-center gap-3 py-20">
          <Spinner className="h-6 w-6 text-brand" />
          <div className="text-sm text-ink-2">正在载入 Mini Apps…</div>
        </Card>
      ) : !data && loadError ? (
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
      ) : data ? (
        <div className="space-y-5">
          <Card>
            <SectionTitle
              icon={<LayoutGrid className="h-4 w-4" />}
              title={
                <span className="inline-flex flex-wrap items-center gap-2">
                  Mini Apps 托管
                  {data.enabled ? <Badge tone="ok">已启用</Badge> : <Badge tone="neutral">已停用</Badge>}
                </span>
              }
              subtitle="每个应用是一段完整的 HTML（可内联 CSS 与 JavaScript），保存后立即出现在 /apps/<slug>。slug 取自名称的 ASCII 部分（纯中文名称回退为 app-<ID 后 4 位>）并自动去重；上限 50 个，单个 HTML ≤ 200,000 字符。"
              actions={<Switch checked={data.enabled} onChange={(next) => void toggleGlobal(next)} disabled={toggling} size="md" label="启用 Mini Apps 托管" />}
            />
            {!data.enabled && (
              <Notice tone="warn" className="mt-4">
                Mini Apps 托管已停用：所有 {'/apps/<slug>'} 地址都会返回 404，应用定义与开关仍保留。
              </Notice>
            )}
            <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
              <MiniStat label="Mini App 总数" value={formatNumber(apps.length)} hint="最多 50 个" />
              <MiniStat label="已启用" value={formatNumber(enabledApps)} hint="可公开访问" />
              <MiniStat label="公开托管" value={data.enabled ? '运行中' : '已停用'} hint="/apps/<slug>" />
            </div>
            <Notice tone="neutral" className="mt-4">
              <span className="inline-flex items-start gap-1.5">
                <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ok" />
                <span>
                  沙箱策略：<code className="font-mono">Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads</code>
                  （不含 <code className="font-mono">allow-same-origin</code>），因此应用脚本运行在独立的不透明源中，无法访问管理界面存储；如需调用模型，请让用户在应用内填写网关密钥，或由管理员自行写入页面。管理员令牌不会暴露。
                </span>
              </span>
            </Notice>
          </Card>

          {apps.length === 0 ? (
            <Card padded={false} className="overflow-hidden">
              <div className="grid-dots border-b border-line bg-surface-2/50 px-6 py-10 sm:px-10 sm:py-12">
                <EmptyState
                  className="border-0 bg-transparent py-0"
                  icon={<LayoutGrid className="h-6 w-6" />}
                  title="还没有 Mini App"
                  description="把常用的小工具做成单文件 HTML：例如提示词生成器、本地记事清单、调用网关模型的简易聊天页。发布后即可通过公开链接访问或嵌入其他页面。"
                >
                  <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={openCreate}>
                    新建 Mini App
                  </Button>
                </EmptyState>
              </div>
            </Card>
          ) : (
            <div className="grid items-start gap-4 2xl:grid-cols-2">
              {apps.map((app) => {
                const publicUrl = `${origin}/apps/${app.slug}`
                const accessible = data.enabled && app.enabled
                const busy = togglingId === app.id
                return (
                  <Card key={app.id} padded={false} className="flex flex-col overflow-hidden transition-colors hover:border-line-strong">
                    <div className="flex-1 p-4 sm:p-5">
                      <div className="flex items-start gap-3">
                        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-ok-soft text-ok">
                          <Code className="h-5 w-5" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <h2 className="break-words text-[15px] font-semibold leading-6 tracking-tight text-ink">{app.name}</h2>
                            {app.enabled ? <Badge tone="ok">已启用</Badge> : <Badge tone="neutral">已停用</Badge>}
                            {!data.enabled && <Badge tone="warn">托管已停用</Badge>}
                          </div>
                          {app.description && <p className="mt-1 text-[12px] leading-relaxed text-ink-2">{app.description}</p>}
                          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-ink-3">
                            <code className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[10.5px] text-ink-2">/apps/{app.slug}</code>
                            <span>更新于 {formatTime(app.updatedAt)}</span>
                            <span>{formatNumber(app.html.length)} 字符 HTML</span>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Switch checked={app.enabled} onChange={(next) => void toggleApp(app, next)} disabled={busy} label={`启用 Mini App ${app.name}`} />
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            icon={<Pencil className="h-3.5 w-3.5" />}
                            onClick={() => openEdit(app)}
                            title="编辑 Mini App"
                            aria-label={`编辑 Mini App ${app.name}`}
                          />
                          <Button
                            variant="danger-ghost"
                            size="icon-sm"
                            icon={<Trash2 className="h-3.5 w-3.5" />}
                            onClick={() => setDeleteTarget(app)}
                            title="删除 Mini App"
                            aria-label={`删除 Mini App ${app.name}`}
                          />
                        </div>
                      </div>

                      <div className="mt-3 flex items-center gap-2 rounded-xl border border-line bg-surface-2/50 px-3.5 py-2.5">
                        <code className="min-w-0 flex-1 break-all font-mono text-[11px] text-ink-2">{publicUrl}</code>
                        <CopyButton text={publicUrl} size="icon-sm" variant="ghost" title="复制公开地址" />
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-surface-2/40 px-4 py-2.5">
                      <span className={cn('text-[11px]', accessible ? 'text-ink-3' : 'text-warn')}>{accessible ? '公开地址可访问' : '当前不可公开访问'}</span>
                      <div className="flex items-center gap-1.5">
                        <Button variant="ghost" size="xs" icon={<Eye className="h-3 w-3" />} onClick={() => setPreview(app)} disabled={!accessible}>
                          预览
                        </Button>
                        <a
                          href={`/apps/${encodeURIComponent(app.slug)}`}
                          target="_blank"
                          rel="noreferrer noopener"
                          aria-disabled={!accessible}
                          className={cn(
                            'inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors',
                            accessible ? 'text-ink-2 hover:bg-surface-3 hover:text-ink' : 'pointer-events-none text-ink-3 opacity-50'
                          )}
                        >
                          <ExternalLink className="h-3 w-3" />
                          新窗口打开
                        </a>
                      </div>
                    </div>
                  </Card>
                )
              })}
            </div>
          )}

          <div className="flex items-start gap-2 rounded-xl border border-line bg-surface-2/60 px-3.5 py-3 text-xs leading-relaxed text-ink-3">
            <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              Mini App 的 HTML 以明文保存在本机 <code className="font-mono">data/db.json</code>；请勿在页面里硬编码长期有效的网关密钥或敏感信息。公开地址 <code className="font-mono">/apps/*</code> 与{' '}
              <code className="font-mono">/channels/*</code> 不需要管理员令牌。
            </span>
          </div>
        </div>
      ) : null}

      <MiniAppModal open={modalOpen} editing={editing} onClose={() => {
        setModalOpen(false)
        setEditing(null)
      }} onSaved={handleSaved} />

      <Modal
        open={Boolean(preview)}
        onClose={() => setPreview(null)}
        size="2xl"
        title={preview ? `预览「${preview.name}」` : '预览 Mini App'}
        description={preview ? `以不透明源（data: URL）在弹窗内预览；公开地址 /apps/${preview.slug} 仍由 CSP sandbox 响应头强制隔离` : undefined}
        icon={
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-ok-soft text-ok">
            <Eye className="h-4 w-4" />
          </span>
        }
      >
        {preview && (
          <div className="overflow-hidden rounded-xl border border-line bg-surface-2">
            <iframe
              key={preview.id}
              title={`Mini App 预览：${preview.name}`}
              src={buildPreviewUrl(preview.html)}
              className="h-[min(68vh,640px)] w-full bg-white"
            />
          </div>
        )}
      </Modal>

      <ConfirmModal
        open={Boolean(deleteTarget)}
        onClose={() => {
          if (!deleting) setDeleteTarget(null)
        }}
        onConfirm={() => void confirmDelete()}
        loading={deleting}
        title={`删除 Mini App「${deleteTarget?.name || ''}」？`}
        message="删除后公开地址 /apps/<slug> 将立即返回 404，页面内容不可恢复。此操作不可撤销。"
        confirmLabel="删除 Mini App"
      />
    </div>
  )
}

function MiniAppModal({
  open,
  editing,
  onClose,
  onSaved
}: {
  open: boolean
  editing: MiniAppRecord | null
  onClose: () => void
  onSaved: (state: MiniAppsState, message: string) => void
}) {
  const { toast } = useToast()
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [html, setHtml] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    setName(editing?.name || '')
    setDescription(editing?.description || '')
    setHtml(editing?.html || '')
    setEnabled(editing?.enabled !== false)
    setError('')
  }, [open, editing])

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (saving) return
    setError('')
    setSaving(true)
    try {
      const payload = { name: name.trim(), description: description.trim(), html, enabled }
      const res = editing ? await api.updateMiniApp(editing.id, payload) : await api.createMiniApp(payload)
      onSaved(res, editing ? `Mini App「${name.trim()}」已更新` : `Mini App「${name.trim()}」已创建`)
    } catch (err) {
      const message = errorMessage(err)
      setError(message)
      toast(message, 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!saving) onClose()
      }}
      size="2xl"
      title={editing ? '编辑 Mini App' : '新建 Mini App'}
      description="填写完整 HTML 文档（可内联样式与脚本）。修改名称会重新生成 slug 并自动去重；页面在 CSP sandbox 中运行，无法使用 localStorage / Cookie，也不应依赖同源管理接口。"
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-ok-soft text-ok">
          <LayoutGrid className="h-4 w-4" />
        </span>
      }
    >
      <form onSubmit={submit} className="space-y-3.5">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="名称" htmlFor="app-name" required>
            <Input id="app-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：Prompt 生成器" maxLength={80} />
          </Field>
          <Field label="描述（可选）" htmlFor="app-desc" hint="展示在卡片上的简短说明">
            <Input id="app-desc" value={description} onChange={(event) => setDescription(event.target.value)} placeholder="例如：按角色与语气拼装提示词" maxLength={500} />
          </Field>
        </div>

        <Field
          label="HTML 内容"
          htmlFor="app-html"
          required
          hint={`${formatNumber(html.length)} / 200,000 字符；完整 HTML 文档，保存后原样托管`}
          action={
            !editing && !html.trim() ? (
              <Button variant="soft" size="xs" icon={<Code className="h-3 w-3" />} onClick={() => setHtml(STARTER_HTML)}>
                使用示例模板
              </Button>
            ) : undefined
          }
        >
          <Textarea
            id="app-html"
            rows={15}
            value={html}
            onChange={(event) => setHtml(event.target.value)}
            placeholder={'<!doctype html>\n<html lang="zh-CN">\n<head><meta charset="utf-8" /><title>小工具</title></head>\n<body>\n  <h1>Hello Mini App</h1>\n</body>\n</html>'}
            className="font-mono text-[12px] leading-relaxed"
            spellCheck={false}
          />
        </Field>

        <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-surface-2/50 px-3.5 py-2.5">
          <div>
            <div className="text-[13px] font-medium text-ink">启用该 Mini App</div>
            <div className="mt-0.5 text-[11px] text-ink-3">停用后公开地址返回 404，但保留内容以便再次启用。</div>
          </div>
          <Switch checked={enabled} onChange={setEnabled} label="启用 Mini App" />
        </div>

        {error && (
          <Notice tone="err" icon={<CircleAlert className="h-4 w-4" />}>
            {error}
          </Notice>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button variant="secondary" size="sm" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button type="submit" variant="primary" size="sm" loading={saving} disabled={!name.trim() || !html.trim()}>
            {editing ? '保存修改' : '创建 Mini App'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

function MiniStat({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="rounded-xl border border-line bg-surface-2/50 px-3 py-2.5">
      <div className="text-[11px] font-medium text-ink-3">{label}</div>
      <div className="mt-1 flex items-baseline gap-1.5">
        <span className="text-lg font-semibold tracking-tight text-ink">{value}</span>
        <span className="truncate text-[11px] text-ink-3">{hint}</span>
      </div>
    </div>
  )
}