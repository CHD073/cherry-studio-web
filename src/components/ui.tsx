import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes
} from 'react'
import { createPortal } from 'react-dom'
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Copy,
  Ellipsis,
  Info,
  LoaderCircle,
  RefreshCw,
  TriangleAlert,
  X
} from 'lucide-react'
import { cn, contrastText, copyText, hexToRgba } from '../utils'

// ---------------------------------------------------------------------------
// Button
// ---------------------------------------------------------------------------

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'soft' | 'danger' | 'danger-ghost'
export type ButtonSize = 'xs' | 'sm' | 'md' | 'icon' | 'icon-sm'

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary:
    'bg-brand text-white shadow-xs hover:bg-brand-hover dark:text-[#22090d] dark:font-semibold',
  secondary:
    'border border-line-strong bg-surface text-ink shadow-xs hover:bg-surface-2 active:bg-surface-3',
  ghost: 'text-ink-2 hover:bg-surface-3 hover:text-ink',
  soft: 'bg-brand-soft text-brand hover:brightness-95 dark:hover:brightness-110',
  danger: 'bg-err text-white shadow-xs hover:brightness-95 dark:text-[#2b0808] dark:font-semibold',
  'danger-ghost': 'text-ink-3 hover:bg-err-soft hover:text-err'
}

const BUTTON_SIZES: Record<ButtonSize, string> = {
  xs: 'h-7 gap-1 rounded-md px-2 text-xs',
  sm: 'h-8 gap-1.5 rounded-lg px-3 text-[13px]',
  md: 'h-10 gap-2 rounded-lg px-4 text-sm',
  icon: 'h-9 w-9 rounded-lg',
  'icon-sm': 'h-8 w-8 rounded-lg'
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: ButtonSize
  loading?: boolean
  icon?: ReactNode
}

export function Button({
  variant = 'secondary',
  size = 'md',
  loading = false,
  icon,
  className,
  children,
  disabled,
  type = 'button',
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      className={cn(
        'inline-flex shrink-0 select-none items-center justify-center whitespace-nowrap font-medium transition-all duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:pointer-events-none disabled:opacity-50',
        BUTTON_VARIANTS[variant],
        BUTTON_SIZES[size],
        className
      )}
      {...rest}
    >
      {loading ? <LoaderCircle className="h-4 w-4 animate-spin" /> : icon}
      {children}
    </button>
  )
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

const FIELD_BASE =
  'w-full rounded-lg border border-line-strong bg-surface text-ink shadow-xs transition-[border-color,box-shadow] duration-150 placeholder:text-ink-3 focus:border-brand focus:outline-none focus:ring-2 focus:ring-brand/20 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60'

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> {
  inputSize?: 'sm' | 'md'
  invalid?: boolean
}

export function Input({ className, inputSize = 'md', invalid, ...rest }: InputProps) {
  return (
    <input
      className={cn(
        FIELD_BASE,
        inputSize === 'sm' ? 'h-8 px-2.5 text-[13px]' : 'h-10 px-3 text-sm',
        invalid && 'border-err focus:border-err focus:ring-err/20',
        className
      )}
      {...rest}
    />
  )
}

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  invalid?: boolean
}

export function Textarea({ className, invalid, ...rest }: TextareaProps) {
  return (
    <textarea
      className={cn(FIELD_BASE, 'min-h-[84px] resize-y px-3 py-2.5 text-sm leading-relaxed', invalid && 'border-err focus:border-err focus:ring-err/20', className)}
      {...rest}
    />
  )
}

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  selectSize?: 'sm' | 'md'
  wrapperClassName?: string
}

export function Select({ className, wrapperClassName, selectSize = 'md', children, ...rest }: SelectProps) {
  return (
    <div className={cn('relative', wrapperClassName)}>
      <select
        className={cn(
          FIELD_BASE,
          'cursor-pointer appearance-none pr-8',
          selectSize === 'sm' ? 'h-8 pl-2.5 text-[13px]' : 'h-10 pl-3 text-sm',
          className
        )}
        {...rest}
      >
        {children}
      </select>
      <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-3" />
    </div>
  )
}

export interface FieldProps {
  label?: ReactNode
  hint?: ReactNode
  error?: ReactNode
  required?: boolean
  htmlFor?: string
  action?: ReactNode
  className?: string
  children: ReactNode
}

export function Field({ label, hint, error, required, htmlFor, action, className, children }: FieldProps) {
  return (
    <div className={cn('space-y-1.5', className)}>
      {(label || action) && (
        <div className="flex items-center justify-between gap-2">
          {label ? (
            <label htmlFor={htmlFor} className="text-[13px] font-medium text-ink">
              {label}
              {required && <span className="ml-0.5 text-brand">*</span>}
            </label>
          ) : (
            <span />
          )}
          {action}
        </div>
      )}
      {children}
      {error ? (
        <p className="flex items-start gap-1 text-xs leading-relaxed text-err">
          <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{error}</span>
        </p>
      ) : hint ? (
        <p className="text-xs leading-relaxed text-ink-3">{hint}</p>
      ) : null}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Switch
// ---------------------------------------------------------------------------

export interface SwitchProps {
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
  size?: 'sm' | 'md'
  label?: string
  className?: string
}

export function Switch({ checked, onChange, disabled, size = 'sm', label, className }: SwitchProps) {
  const isSm = size === 'sm'
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation()
        onChange(!checked)
      }}
      className={cn(
        'relative inline-flex shrink-0 items-center rounded-full transition-colors duration-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:cursor-not-allowed disabled:opacity-50',
        isSm ? 'h-5 w-9' : 'h-6 w-11',
        checked ? 'bg-brand' : 'bg-ink-3/35 dark:bg-ink-3/40',
        className
      )}
    >
      <span
        className={cn(
          'pointer-events-none inline-block transform rounded-full bg-white shadow-sm transition-transform duration-200',
          isSm ? 'h-3.5 w-3.5' : 'h-4.5 w-4.5',
          checked ? (isSm ? 'translate-x-[18px]' : 'translate-x-[24px]') : isSm ? 'translate-x-[3px]' : 'translate-x-[3px]'
        )}
      />
    </button>
  )
}

// ---------------------------------------------------------------------------
// Badge
// ---------------------------------------------------------------------------

export type BadgeTone = 'neutral' | 'brand' | 'ok' | 'err' | 'warn' | 'info' | 'outline'

const BADGE_TONES: Record<BadgeTone, string> = {
  neutral: 'bg-surface-3 text-ink-2',
  brand: 'bg-brand-soft text-brand',
  ok: 'bg-ok-soft text-ok',
  err: 'bg-err-soft text-err',
  warn: 'bg-warn-soft text-warn',
  info: 'bg-info-soft text-info',
  outline: 'border border-line-strong bg-transparent text-ink-2'
}

export function Badge({
  tone = 'neutral',
  children,
  icon,
  className,
  title
}: {
  tone?: BadgeTone
  children: ReactNode
  icon?: ReactNode
  className?: string
  title?: string
}) {
  return (
    <span
      title={title}
      className={cn(
        'inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium leading-4',
        BADGE_TONES[tone],
        className
      )}
    >
      {icon}
      {children}
    </span>
  )
}

export function Dot({ tone = 'ok', pulse = false, className }: { tone?: 'ok' | 'err' | 'warn' | 'neutral' | 'brand'; pulse?: boolean; className?: string }) {
  const color =
    tone === 'ok'
      ? 'bg-ok'
      : tone === 'err'
        ? 'bg-err'
        : tone === 'warn'
          ? 'bg-warn'
          : tone === 'brand'
            ? 'bg-brand'
            : 'bg-ink-3'
  return (
    <span className={cn('relative inline-flex h-2 w-2 shrink-0', className)}>
      {pulse && <span className={cn('absolute inline-flex h-full w-full animate-ping rounded-full opacity-60', color)} />}
      <span className={cn('relative inline-flex h-2 w-2 rounded-full', color)} />
    </span>
  )
}

export function Spinner({ className }: { className?: string }) {
  return <LoaderCircle className={cn('h-4 w-4 animate-spin text-ink-3', className)} />
}

// ---------------------------------------------------------------------------
// Avatar
// ---------------------------------------------------------------------------

export function ProviderAvatar({
  name,
  color,
  size = 'md',
  className
}: {
  name: string
  color?: string
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl'
  className?: string
}) {
  const sizeClass =
    size === 'xs'
      ? 'h-6 w-6 rounded-md text-[11px]'
      : size === 'sm'
        ? 'h-8 w-8 rounded-lg text-xs'
        : size === 'md'
          ? 'h-10 w-10 rounded-[11px] text-sm'
          : size === 'lg'
            ? 'h-12 w-12 rounded-xl text-base'
            : 'h-14 w-14 rounded-2xl text-lg'
  const initial = (name || '?').trim().charAt(0).toUpperCase()
  const hasColor = /^#[0-9a-f]{6}$/i.test(color || '')
  return (
    <span
      className={cn('inline-flex shrink-0 select-none items-center justify-center font-semibold shadow-xs', sizeClass, className)}
      style={
        hasColor
          ? { backgroundColor: color, color: contrastText(color), boxShadow: `inset 0 0 0 1px ${hexToRgba(color, 0.25)}, inset 0 1px 0 rgba(255,255,255,.22)` }
          : { background: 'linear-gradient(135deg, var(--brand), #f59e0b)', color: '#fff' }
      }
      aria-hidden="true"
    >
      {initial}
    </span>
  )
}

// ---------------------------------------------------------------------------
// Modal & Drawer
// ---------------------------------------------------------------------------

function useEscape(open: boolean, onClose: () => void) {
  useEffect(() => {
    if (!open) return
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [open, onClose])
}

function useBodyLock(open: boolean) {
  useEffect(() => {
    if (!open) return
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previous
    }
  }, [open])
}

const MODAL_SIZES = {
  sm: 'max-w-sm',
  md: 'max-w-lg',
  lg: 'max-w-2xl',
  xl: 'max-w-4xl',
  '2xl': 'max-w-5xl'
} as const

export interface ModalProps {
  open: boolean
  onClose: () => void
  title?: ReactNode
  description?: ReactNode
  icon?: ReactNode
  size?: keyof typeof MODAL_SIZES
  children?: ReactNode
  footer?: ReactNode
  bodyClassName?: string
  closable?: boolean
}

export function Modal({ open, onClose, title, description, icon, size = 'md', children, footer, bodyClassName, closable = true }: ModalProps) {
  useEscape(open, onClose)
  useBodyLock(open)
  if (!open) return null
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6" role="dialog" aria-modal="true">
      <div className="fixed inset-0 animate-fade-in bg-black/45 backdrop-blur-[2px] dark:bg-black/60" onClick={() => closable && onClose()} />
      <div
        className={cn(
          'relative flex max-h-[calc(100dvh-1.5rem)] w-full animate-pop-in flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-pop sm:max-h-[calc(100dvh-3rem)]',
          MODAL_SIZES[size]
        )}
      >
        {(title || closable) && (
          <div className="flex shrink-0 items-start gap-3 border-b border-line/70 px-5 py-4 sm:px-6">
            {icon && <div className="mt-0.5 shrink-0">{icon}</div>}
            <div className="min-w-0 flex-1">
              {title && <h2 className="text-base font-semibold leading-6 tracking-tight text-ink">{title}</h2>}
              {description && <div className="mt-1 text-[13px] leading-relaxed text-ink-2">{description}</div>}
            </div>
            {closable && (
              <button
                type="button"
                onClick={onClose}
                aria-label="关闭"
                className="-mr-1.5 -mt-1 rounded-lg p-1.5 text-ink-3 transition-colors hover:bg-surface-3 hover:text-ink"
              >
                <X className="h-4.5 w-4.5" />
              </button>
            )}
          </div>
        )}
        <div className={cn('scroll-area min-h-0 flex-1 overflow-y-auto px-5 py-4 sm:px-6 sm:py-5', bodyClassName)}>{children}</div>
        {footer && (
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-line bg-surface-2/80 px-5 py-3.5 sm:px-6">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body
  )
}

export interface DrawerProps {
  open: boolean
  onClose: () => void
  title: ReactNode
  subtitle?: ReactNode
  headerExtra?: ReactNode
  children: ReactNode
  widthClass?: string
}

export function Drawer({ open, onClose, title, subtitle, headerExtra, children, widthClass = 'max-w-2xl' }: DrawerProps) {
  useEscape(open, onClose)
  useBodyLock(open)
  if (!open) return null
  return createPortal(
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true">
      <div className="absolute inset-0 animate-fade-in bg-black/40 backdrop-blur-[2px] dark:bg-black/60" onClick={onClose} />
      <aside
        className={cn(
          'absolute inset-y-0 right-0 flex w-full animate-slide-in-right flex-col border-l border-line bg-surface shadow-pop',
          widthClass
        )}
      >
        <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4 sm:px-6">
          <div className="min-w-0 flex-1">
            <div className="text-base font-semibold leading-6 tracking-tight text-ink">{title}</div>
            {subtitle && <div className="mt-0.5 text-[13px] text-ink-2">{subtitle}</div>}
          </div>
          {headerExtra}
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="-mr-1.5 -mt-0.5 rounded-lg p-1.5 text-ink-3 transition-colors hover:bg-surface-3 hover:text-ink"
          >
            <X className="h-4.5 w-4.5" />
          </button>
        </div>
        <div className="scroll-area flex-1 overflow-y-auto px-5 py-5 sm:px-6">{children}</div>
      </aside>
    </div>,
    document.body
  )
}

// ---------------------------------------------------------------------------
// Confirm modal
// ---------------------------------------------------------------------------

export function ConfirmModal({
  open,
  onClose,
  onConfirm,
  title,
  message,
  confirmLabel = '确认',
  cancelLabel = '取消',
  danger = true,
  loading = false
}: {
  open: boolean
  onClose: () => void
  onConfirm: () => void
  title: ReactNode
  message: ReactNode
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
  loading?: boolean
}) {
  return (
    <Modal
      open={open}
      onClose={() => {
        if (!loading) onClose()
      }}
      title={title}
      size="sm"
      icon={
        <span className={cn('flex h-9 w-9 items-center justify-center rounded-xl', danger ? 'bg-err-soft text-err' : 'bg-brand-soft text-brand')}>
          <TriangleAlert className="h-4.5 w-4.5" />
        </span>
      }
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={onClose} disabled={loading}>
            {cancelLabel}
          </Button>
          <Button variant={danger ? 'danger' : 'primary'} size="sm" onClick={onConfirm} loading={loading}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="text-sm leading-relaxed text-ink-2">{message}</div>
    </Modal>
  )
}

// ---------------------------------------------------------------------------
// Copy button
// ---------------------------------------------------------------------------

export function CopyButton({
  text,
  label,
  size = 'icon-sm',
  variant = 'ghost',
  className,
  title
}: {
  text: string
  label?: string
  size?: ButtonSize
  variant?: ButtonVariant
  className?: string
  title?: string
}) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | null>(null)
  useEffect(() => {
    return () => {
      if (timer.current) window.clearTimeout(timer.current)
    }
  }, [])
  const handleCopy = async () => {
    const ok = await copyText(text)
    if (!ok) return
    setCopied(true)
    if (timer.current) window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied(false), 1600)
  }
  return (
    <Button
      size={size}
      variant={variant}
      onClick={handleCopy}
      icon={copied ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
      title={copied ? '已复制' : title || label || '复制'}
      aria-label={copied ? '已复制' : title || label || '复制'}
      className={className}
    >
      {label ? <span>{copied ? '已复制' : label}</span> : null}
    </Button>
  )
}

// ---------------------------------------------------------------------------
// Toast
// ---------------------------------------------------------------------------

type ToastType = 'success' | 'error' | 'info'
interface ToastItem {
  id: number
  message: string
  type: ToastType
}

interface ToastContextValue {
  toast: (message: string, type?: ToastType) => void
}

const ToastContext = createContext<ToastContextValue | null>(null)

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext)
  if (!ctx) throw new Error('useToast must be used inside <ToastProvider>')
  return ctx
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([])
  const counter = useRef(0)

  const dismiss = useCallback((id: number) => {
    setItems((prev) => prev.filter((item) => item.id !== id))
  }, [])

  const toast = useCallback(
    (message: string, type: ToastType = 'success') => {
      const id = ++counter.current
      setItems((prev) => [...prev.slice(-3), { id, message, type }])
      window.setTimeout(() => dismiss(id), type === 'error' ? 5200 : 3200)
    },
    [dismiss]
  )

  const value = useMemo(() => ({ toast }), [toast])

  return (
    <ToastContext.Provider value={value}>
      {children}
      {createPortal(
        <div className="pointer-events-none fixed bottom-4 right-4 z-[100] flex w-[min(360px,calc(100vw-2rem))] flex-col gap-2">
          {items.map((item) => (
            <div
              key={item.id}
              role="status"
              className="pointer-events-auto flex animate-toast-in items-start gap-2.5 rounded-xl border border-line bg-surface px-3.5 py-3 text-[13px] leading-5 text-ink shadow-pop"
            >
              {item.type === 'success' ? (
                <CircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-ok" />
              ) : item.type === 'error' ? (
                <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-err" />
              ) : (
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-info" />
              )}
              <div className="min-w-0 flex-1 break-words">{item.message}</div>
              <button
                type="button"
                onClick={() => dismiss(item.id)}
                className="-mr-1 -mt-0.5 rounded-md p-1 text-ink-3 hover:bg-surface-3 hover:text-ink"
                aria-label="关闭提示"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>,
        document.body
      )}
    </ToastContext.Provider>
  )
}

// ---------------------------------------------------------------------------
// Layout helpers
// ---------------------------------------------------------------------------

export function PageHeader({
  eyebrow,
  title,
  description,
  actions
}: {
  eyebrow?: ReactNode
  title: string
  description?: ReactNode
  actions?: ReactNode
}) {
  return (
    <header className="mb-6 flex flex-col gap-3.5 sm:mb-7 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0">
        {eyebrow && (
          <div className="mb-1 text-[11.5px] font-medium tracking-wide text-ink-3">{eyebrow}</div>
        )}
        <h1 className="text-[22px] font-semibold leading-tight tracking-tight text-ink sm:text-2xl">{title}</h1>
        {description && <p className="mt-1.5 max-w-2xl text-[13.5px] leading-relaxed text-ink-2">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </header>
  )
}

export function Card({
  children,
  className,
  padded = true
}: {
  children: ReactNode
  className?: string
  padded?: boolean
}) {
  return (
    <section className={cn('rounded-2xl border border-line bg-surface shadow-card', padded && 'p-5', className)}>{children}</section>
  )
}

export function SectionTitle({
  icon,
  title,
  subtitle,
  actions,
  className
}: {
  icon?: ReactNode
  title: ReactNode
  subtitle?: ReactNode
  actions?: ReactNode
  className?: string
}) {
  return (
    <div className={cn('flex flex-wrap items-start justify-between gap-3', className)}>
      <div className="flex min-w-0 items-start gap-2.5">
        {icon && <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-surface-3 text-ink-2">{icon}</span>}
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold leading-6 tracking-tight text-ink">{title}</h2>
          {subtitle && <p className="mt-0.5 text-[12.5px] leading-relaxed text-ink-2">{subtitle}</p>}
        </div>
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  )
}

export function EmptyState({
  icon,
  title,
  description,
  children,
  className,
  compact = false
}: {
  icon: ReactNode
  title: string
  description?: ReactNode
  children?: ReactNode
  className?: string
  compact?: boolean
}) {
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center rounded-2xl border border-dashed border-line-strong bg-surface-2/60 text-center',
        compact ? 'px-5 py-8' : 'px-6 py-12 sm:py-14',
        className
      )}
    >
      <div className={cn('flex items-center justify-center rounded-2xl bg-surface-3 text-ink-2', compact ? 'h-11 w-11' : 'h-14 w-14')}>
        {icon}
      </div>
      <h3 className={cn('font-semibold text-ink', compact ? 'mt-3 text-sm' : 'mt-4 text-base')}>{title}</h3>
      {description && <div className="mt-1.5 max-w-md text-[13px] leading-relaxed text-ink-2">{description}</div>}
      {children && <div className="mt-4 flex flex-wrap items-center justify-center gap-2">{children}</div>}
    </div>
  )
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  className,
  size = 'md',
  fullWidth = false
}: {
  options: Array<{ value: T; label: ReactNode; icon?: ReactNode; count?: number }>
  value: T
  onChange: (value: T) => void
  className?: string
  size?: 'sm' | 'md'
  fullWidth?: boolean
}) {
  return (
    <div
      className={cn(
        'inline-flex items-center gap-0.5 rounded-xl bg-surface-3 p-1',
        fullWidth && 'flex w-full',
        className
      )}
      role="tablist"
    >
      {options.map((option) => {
        const active = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(option.value)}
            className={cn(
              'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg font-medium transition-all duration-150',
              fullWidth && 'flex-1',
              size === 'sm' ? 'h-7 px-2.5 text-xs' : 'h-8 px-3 text-[13px]',
              active ? 'bg-surface text-ink shadow-xs' : 'text-ink-2 hover:text-ink'
            )}
          >
            {option.icon}
            {option.label}
            {option.count !== undefined && (
              <span className={cn('rounded-full px-1.5 text-[11px] leading-4', active ? 'bg-surface-3 text-ink-2' : 'bg-surface/60 text-ink-3')}>
                {option.count}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Menu (dropdown)
// ---------------------------------------------------------------------------

export interface MenuItem {
  label: string
  icon?: ReactNode
  onClick: () => void
  danger?: boolean
  disabled?: boolean
}

export function MenuButton({
  label,
  icon,
  items,
  align = 'right',
  size = 'sm',
  variant = 'secondary',
  ariaLabel
}: {
  label?: string
  icon?: ReactNode
  items: MenuItem[]
  align?: 'left' | 'right'
  size?: ButtonSize
  variant?: ButtonVariant
  ariaLabel?: string
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const handlePointer = (event: MouseEvent | TouchEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false)
    }
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', handlePointer)
    document.addEventListener('touchstart', handlePointer)
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('mousedown', handlePointer)
      document.removeEventListener('touchstart', handlePointer)
      document.removeEventListener('keydown', handleKey)
    }
  }, [open])
  return (
    <div className="relative" ref={ref}>
      <Button
        variant={variant}
        size={size}
        onClick={() => setOpen((prev) => !prev)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={ariaLabel || label}
        title={ariaLabel || label}
        icon={icon}
        className={cn(!label && 'px-0')}
      >
        {label}
      </Button>
      {open && (
        <div
          role="menu"
          className={cn(
            'absolute z-30 mt-1.5 w-48 animate-pop-in rounded-xl border border-line bg-surface p-1 shadow-pop',
            align === 'right' ? 'right-0' : 'left-0'
          )}
        >
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              onClick={() => {
                setOpen(false)
                item.onClick()
              }}
              className={cn(
                'flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] transition-colors disabled:pointer-events-none disabled:opacity-40',
                item.danger ? 'text-err hover:bg-err-soft' : 'text-ink hover:bg-surface-3'
              )}
            >
              {item.icon}
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export function MenuIconTrigger({ items, ariaLabel }: { items: MenuItem[]; ariaLabel: string }) {
  return <MenuButton icon={<Ellipsis className="h-4 w-4" />} items={items} size="icon-sm" variant="ghost" ariaLabel={ariaLabel} />
}

// ---------------------------------------------------------------------------
// Inline notice
// ---------------------------------------------------------------------------

export function Notice({
  tone = 'info',
  icon,
  children,
  className,
  actions
}: {
  tone?: 'info' | 'ok' | 'warn' | 'err' | 'neutral'
  icon?: ReactNode
  children: ReactNode
  className?: string
  actions?: ReactNode
}) {
  const tones: Record<string, string> = {
    info: 'border-info/25 bg-info-soft text-info',
    ok: 'border-ok/25 bg-ok-soft text-ok',
    warn: 'border-warn/25 bg-warn-soft text-warn',
    err: 'border-err/25 bg-err-soft text-err',
    neutral: 'border-line bg-surface-2 text-ink-2'
  }
  const defaultIcon =
    tone === 'ok' ? (
      <CircleCheck className="h-4 w-4 shrink-0" />
    ) : tone === 'warn' || tone === 'err' ? (
      <CircleAlert className="h-4 w-4 shrink-0" />
    ) : (
      <Info className="h-4 w-4 shrink-0" />
    )
  return (
    <div className={cn('flex items-start gap-2 rounded-xl border px-3 py-2.5 text-[13px] leading-relaxed', tones[tone], className)}>
      <span className="mt-0.5">{icon ?? defaultIcon}</span>
      <div className="min-w-0 flex-1 break-words">{children}</div>
      {actions}
    </div>
  )
}

/** A labelled code block with copy button in a dedicated header bar so it never overlaps code lines. */
export function CodeBlock({ code, className, maxHeight = 'max-h-72' }: { code: string; className?: string; maxHeight?: string }) {
  return (
    <div className={cn('min-w-0 max-w-full overflow-hidden rounded-xl border border-line bg-[#17130f] text-[#f3ece4] dark:bg-[#0c0a09]', className)}>
      <div className="flex items-center justify-between border-b border-white/10 px-3.5 py-1.5">
        <span className="font-mono text-[11px] text-white/50">CODE</span>
        <CopyButton text={code} label="复制" size="xs" variant="ghost" className="text-white/75 hover:bg-white/10 hover:text-white" />
      </div>
      <pre className={cn('scroll-area overflow-auto p-3.5 font-mono text-[12.5px] leading-relaxed', maxHeight)}>
        <code>{code}</code>
      </pre>
    </div>
  )
}

/** Stable id helper for aria wiring. */
export function useDomId(prefix: string): string {
  const id = useId()
  return `${prefix}-${id.replace(/[^a-zA-Z0-9_-]/g, '')}`
}

// ---------------------------------------------------------------------------
// Unified Tabs, StatCard, Disclosure & PageState
// ---------------------------------------------------------------------------

export interface TabOption<T extends string> {
  value: T
  label: ReactNode
  icon?: ReactNode
  count?: number
  dot?: boolean
}

export function Tabs<T extends string>({
  options,
  value,
  onChange,
  extra,
  className
}: {
  options: Array<TabOption<T>>
  value: T
  onChange: (value: T) => void
  extra?: ReactNode
  className?: string
}) {
  const listRef = useRef<HTMLDivElement>(null)
  const activeRef = useRef<HTMLButtonElement>(null)
  const optionKey = options.map((option) => option.value).join('|')
  // Keep the active tab visible inside the horizontally scrollable tab strip without moving the page.
  useEffect(() => {
    const list = listRef.current
    const active = activeRef.current
    if (!list || !active || list.scrollWidth <= list.clientWidth) return
    const listRect = list.getBoundingClientRect()
    const activeRect = active.getBoundingClientRect()
    const deltaLeft = activeRect.left - listRect.left
    if (deltaLeft < 0) {
      list.scrollTo({ left: Math.max(0, list.scrollLeft + deltaLeft - 12), behavior: 'smooth' })
    } else if (deltaLeft + activeRect.width > list.clientWidth) {
      list.scrollTo({ left: list.scrollLeft + deltaLeft + activeRect.width - list.clientWidth + 12, behavior: 'smooth' })
    }
  }, [value, optionKey])
  return (
    <div className={cn('flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-line', className)}>
      <div
        ref={listRef}
        className="no-scrollbar -mb-px flex w-full min-w-0 flex-nowrap items-center gap-1 overflow-x-auto overscroll-x-contain touch-pan-x sm:w-auto"
        role="tablist"
      >
        {options.map((option) => {
          const active = option.value === value
          return (
            <button
              key={option.value}
              ref={active ? activeRef : undefined}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onChange(option.value)}
              className={cn(
                'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2.5 text-[13px] font-medium transition-colors',
                active
                  ? 'border-brand text-brand'
                  : 'border-transparent text-ink-2 hover:border-line-strong hover:text-ink'
              )}
            >
              {option.icon}
              <span>{option.label}</span>
              {option.count !== undefined && (
                <span
                  className={cn(
                    'rounded-full px-1.5 py-px text-[11px] leading-4 tabular-nums',
                    active ? 'bg-brand-soft text-brand' : 'bg-surface-3 text-ink-3'
                  )}
                >
                  {option.count}
                </span>
              )}
              {option.dot && <span className="h-1.5 w-1.5 rounded-full bg-warn" />}
            </button>
          )
        })}
      </div>
      {extra && <div className="hidden pb-1 text-xs text-ink-3 sm:block">{extra}</div>}
    </div>
  )
}

export function StatCard({
  icon,
  label,
  value,
  unit,
  hint,
  tone = 'neutral',
  onClick,
  className
}: {
  icon?: ReactNode
  label: ReactNode
  value: ReactNode
  unit?: ReactNode
  hint?: ReactNode
  tone?: 'neutral' | 'ok' | 'warn' | 'err' | 'brand' | 'info'
  onClick?: () => void
  className?: string
}) {
  const iconTone =
    tone === 'ok'
      ? 'bg-ok-soft text-ok'
      : tone === 'warn'
        ? 'bg-warn-soft text-warn'
        : tone === 'err'
          ? 'bg-err-soft text-err'
          : tone === 'brand'
            ? 'bg-brand-soft text-brand'
            : tone === 'info'
              ? 'bg-info-soft text-info'
              : 'bg-surface-3 text-ink-2'
  const inner = (
    <>
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-xs font-medium text-ink-2">
          {icon && <span className={cn('flex h-7 w-7 shrink-0 items-center justify-center rounded-lg', iconTone)}>{icon}</span>}
          <span className="truncate">{label}</span>
        </div>
        {onClick && <ChevronRight className="h-4 w-4 shrink-0 text-ink-3 transition-transform group-hover:translate-x-0.5 group-hover:text-ink" />}
      </div>
      <div className="mt-3 flex items-baseline gap-1.5">
        <span className="text-[22px] font-semibold leading-none tracking-tight text-ink tabular-nums">{value}</span>
        {unit && <span className="truncate text-xs text-ink-3">{unit}</span>}
      </div>
      {hint && <div className="mt-1.5 truncate text-xs leading-relaxed text-ink-3">{hint}</div>}
    </>
  )
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={cn(
          'group flex w-full flex-col rounded-2xl border border-line bg-surface p-4 text-left shadow-card transition-all hover:border-line-strong hover:bg-surface-2/40',
          className
        )}
      >
        {inner}
      </button>
    )
  }
  return <div className={cn('rounded-2xl border border-line bg-surface p-4 shadow-card', className)}>{inner}</div>
}

export function Disclosure({
  title,
  icon,
  defaultOpen = false,
  children,
  className
}: {
  title: ReactNode
  icon?: ReactNode
  defaultOpen?: boolean
  children: ReactNode
  className?: string
}) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div className={cn('rounded-xl border border-line bg-surface-2/50', className)}>
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left text-[12.5px] font-medium text-ink-2 transition-colors hover:text-ink"
      >
        {icon ?? <Info className="h-3.5 w-3.5 shrink-0 text-ink-3" />}
        <span className="min-w-0 flex-1">{title}</span>
        <ChevronDown className={cn('h-4 w-4 shrink-0 text-ink-3 transition-transform duration-150', open && 'rotate-180')} />
      </button>
      {open && <div className="border-t border-line/70 px-3.5 py-3 text-[12.5px] leading-relaxed text-ink-2">{children}</div>}
    </div>
  )
}

export function PageState({
  kind,
  message,
  onRetry
}: {
  kind: 'loading' | 'error'
  message: string
  onRetry?: () => void
}) {
  if (kind === 'loading') {
    return (
      <Card className="flex flex-col items-center justify-center gap-3 py-20">
        <Spinner className="h-6 w-6 text-brand" />
        <div className="text-sm text-ink-2">{message}</div>
      </Card>
    )
  }
  return (
    <Card className="flex flex-col items-center justify-center gap-3 py-16 text-center">
      <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-err-soft text-err">
        <CircleAlert className="h-6 w-6" />
      </span>
      <div className="text-base font-semibold text-ink">加载失败</div>
      <div className="max-w-md text-[13px] leading-relaxed text-ink-2">{message}</div>
      {onRetry && (
        <Button variant="primary" size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={onRetry}>
          重试
        </Button>
      )}
    </Card>
  )
}
