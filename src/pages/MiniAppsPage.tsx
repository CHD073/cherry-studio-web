import { useRefreshOnRouteActive } from '../hooks/useRefreshOnRouteActive'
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
  Disclosure,
  EmptyState,
  Field,
  Input,
  Modal,
  Notice,
  PageHeader,
  PageState,
  Switch,
  Textarea,
  useToast
} from '../components/ui'

/**
 * Build a data: URL for the in-page preview. data: documents get an opaque origin (no access to
 * the admin UI's localStorage / DOM, same as the public CSP-sandboxed page).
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
 * Mini Apps page: single-file HTML widgets hosted at public `/apps/<slug>` behind a CSP sandbox.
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

  useRefreshOnRouteActive('apps', () => {
    void load(true)
  })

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
        eyebrow="自动化与扩展"
        title="Mini Apps"
        description="托管单文件 HTML 小工具到公开地址 /apps/<slug>，以 CSP 沙箱隔离运行。"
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
        <PageState kind="loading" message="正在载入 Mini Apps…" />
      ) : !data && loadError ? (
        <PageState kind="error" message={loadError} onRetry={() => void load()} />
      ) : data ? (
        <div className="space-y-5">
          {/* Compact service bar */}
          <Card padded={false} className="overflow-hidden">
            <div className="flex flex-col gap-3 px-4 py-3.5 sm:px-5 lg:flex-row lg:items-center">
              <div className="flex items-center gap-2.5">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-ok-soft text-ok">
                  <LayoutGrid className="h-4.5 w-4.5" />
                </span>
                <div className="flex items-center gap-2">
                  <span className="text-[14.5px] font-semibold text-ink">Mini Apps 托管</span>
                  <Badge tone={data.enabled ? 'ok' : 'neutral'}>{data.enabled ? '运行中' : '已停用'}</Badge>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3 text-xs text-ink-2 tabular-nums lg:ml-auto">
                <span>
                  <strong className="font-semibold text-ink">{formatNumber(apps.length)}</strong> / 50 个应用
                </span>
                <span className="text-ink-3">·</span>
                <span>
                  <strong className="font-semibold text-ink">{formatNumber(enabledApps)}</strong> 个启用
                </span>
                <span className="text-ink-3">·</span>
                <span className="inline-flex items-center gap-1 text-ok">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  CSP 沙箱隔离
                </span>
                <Switch checked={data.enabled} onChange={(next) => void toggleGlobal(next)} disabled={toggling} size="md" label="启用 Mini Apps 托管" />
              </div>
            </div>

            {!data.enabled && (
              <div className="border-t border-line px-4 py-3 sm:px-5">
                <Notice tone="warn">Mini Apps 托管已停用，所有 /apps/&lt;slug&gt; 地址将返回 404。</Notice>
              </div>
            )}
            {data.enabled && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-line px-4 py-2.5 text-xs text-ink-3 sm:px-5">
                <span>MCP 工具已暴露：</span>
                {['mini_app_list', 'mini_app_get', 'mini_app_create', 'mini_app_update', 'mini_app_delete'].map((tool) => (
                  <code key={tool} className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-ink-2">
                    {tool}
                  </code>
                ))}
                <span className="basis-full sm:basis-auto">AI 可通过 /mcp 调用这些工具生成、读取、修改和删除 Mini Apps；受网关密钥的 MCP 权限与 mcpTools 白名单控制。</span>
              </div>
            )}
          </Card>

          {apps.length === 0 ? (
            <Card>
              <EmptyState
                className="border-0 bg-transparent py-8"
                icon={<LayoutGrid className="h-6 w-6" />}
                title="还没有 Mini App"
                description="把提示词生成器、本地记事清单或模型小工具做成单文件 HTML，保存后立即获得公开访问地址。"
              >
                <Button variant="primary" size="sm" icon={<Plus className="h-4 w-4" />} onClick={openCreate}>
                  新建 Mini App
                </Button>
              </EmptyState>
            </Card>
          ) : (
            <div className="grid grid-cols-1 items-start gap-4 2xl:grid-cols-2">
              {apps.map((app) => {
                const publicUrl = `${origin}/apps/${app.slug}`
                const accessible = data.enabled && app.enabled
                const busy = togglingId === app.id
                return (
                  <Card key={app.id} padded={false} className="flex flex-col overflow-hidden transition-colors hover:border-line-strong">
                    <div className="flex-1 p-4 sm:p-5">
                      <div className="flex items-start gap-3">
                        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-ok-soft text-ok">
                          <Code className="h-4.5 w-4.5" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <h2 className="break-words text-[15px] font-semibold leading-6 tracking-tight text-ink">{app.name}</h2>
                            <Badge tone={accessible ? 'ok' : 'neutral'}>{accessible ? '可访问' : '已停用'}</Badge>
                          </div>
                          {app.description && <p className="mt-1 text-xs leading-relaxed text-ink-2">{app.description}</p>}
                          <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-ink-3 tabular-nums">
                            <span>{formatNumber(app.html.length)} 字符</span>
                            <span className="opacity-50">·</span>
                            <span>更新于 {formatTime(app.updatedAt)}</span>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button variant="ghost" size="icon-sm" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => openEdit(app)} title="编辑 Mini App" aria-label={`编辑 Mini App ${app.name}`} />
                          <Button variant="danger-ghost" size="icon-sm" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setDeleteTarget(app)} title="删除 Mini App" aria-label={`删除 Mini App ${app.name}`} />
                          <span className="mx-1 h-4 w-px bg-line" />
                          <Switch checked={app.enabled} onChange={(next) => void toggleApp(app, next)} disabled={busy} label={`启用 Mini App ${app.name}`} />
                        </div>
                      </div>

                      <div className="mt-3 flex items-center gap-2 rounded-xl border border-line bg-surface-2/50 px-3 py-2">
                        <code className="min-w-0 flex-1 truncate font-mono text-xs text-ink-2" title={publicUrl}>
                          {publicUrl}
                        </code>
                        <CopyButton text={publicUrl} size="icon-sm" variant="ghost" title="复制公开地址" />
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-surface-2/40 px-4 py-2.5 sm:px-5">
                      <code className="text-xs text-ink-3">/apps/{app.slug}</code>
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

          <Disclosure title="CSP 沙箱隔离与安全提示">
            <ul className="list-disc space-y-1.5 pl-4 text-xs">
              <li>
                公开地址附带 <code className="font-mono">Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads</code>（不含 <code className="font-mono">allow-same-origin</code>），运行在独立不透明源，无法读取管理界面 Cookie / localStorage。
              </li>
              <li>公开地址无需管理员令牌，单个 HTML 上限 200,000 字符；请勿在页面源码中硬编码敏感密钥。</li>
            </ul>
          </Disclosure>
        </div>
      ) : null}

      <MiniAppModal
        open={modalOpen}
        editing={editing}
        onClose={() => {
          setModalOpen(false)
          setEditing(null)
        }}
        onSaved={handleSaved}
      />

      <Modal
        open={Boolean(preview)}
        onClose={() => setPreview(null)}
        size="2xl"
        title={preview ? `预览「${preview.name}」` : '预览 Mini App'}
        description={preview ? `不透明沙箱预览 · 公开路径 /apps/${preview.slug}` : undefined}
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
        message="删除后公开地址 /apps/<slug> 将立即返回 404，此操作不可撤销。"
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
      description="编写完整单文件 HTML（可内联 CSS 与 JS），页面以 CSP 沙箱方式托管。"
      icon={
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-ok-soft text-ok">
          <LayoutGrid className="h-4 w-4" />
        </span>
      }
      footer={
        <>
          <div className="mr-auto flex items-center gap-3">
            <div className="flex items-center gap-2">
              <Switch checked={enabled} onChange={setEnabled} label="启用 Mini App" />
              <span className="text-xs font-medium text-ink-2">{enabled ? '已启用' : '已停用'}</span>
            </div>
            <span className="hidden text-xs text-ink-3 tabular-nums sm:inline">{formatNumber(html.length)} / 200,000 字符</span>
          </div>
          <Button variant="secondary" size="sm" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button type="submit" form="mini-app-form" variant="primary" size="sm" loading={saving} disabled={!name.trim() || !html.trim()}>
            {editing ? '保存修改' : '创建 Mini App'}
          </Button>
        </>
      }
    >
      <form id="mini-app-form" onSubmit={submit} className="space-y-4">
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
          <Field label="名称" htmlFor="app-name" required>
            <Input id="app-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：Prompt 生成器" maxLength={80} autoFocus />
          </Field>
          <Field label="描述（可选）" htmlFor="app-desc">
            <Input id="app-desc" value={description} onChange={(event) => setDescription(event.target.value)} placeholder="例如：按角色与语气拼装提示词" maxLength={500} />
          </Field>
        </div>

        <Field
          label="HTML 内容"
          htmlFor="app-html"
          required
          action={
            !editing && !html.trim() ? (
              <Button variant="soft" size="xs" icon={<Code className="h-3 w-3" />} onClick={() => setHtml(STARTER_HTML)}>
                填充示例模板
              </Button>
            ) : undefined
          }
        >
          <Textarea
            id="app-html"
            rows={14}
            value={html}
            onChange={(event) => setHtml(event.target.value)}
            placeholder={'<!doctype html>\n<html lang="zh-CN">\n<head><meta charset="utf-8" /><title>小工具</title></head>\n<body>\n  <h1>Hello Mini App</h1>\n</body>\n</html>'}
            className="font-mono text-xs leading-relaxed"
            spellCheck={false}
          />
        </Field>

        {error && (
          <Notice tone="err" icon={<CircleAlert className="h-4 w-4" />}>
            {error}
          </Notice>
        )}
      </form>
    </Modal>
  )
}