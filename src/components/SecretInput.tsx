import { useState } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import { Input, type InputProps } from './ui'
import { cn } from '../utils'

export function SecretInput({
  value,
  onChange,
  placeholder,
  inputSize = 'md',
  className,
  autoComplete = 'off',
  ariaLabel
}: {
  value: string
  onChange: (value: string) => void
  placeholder?: string
  inputSize?: InputProps['inputSize']
  className?: string
  autoComplete?: string
  ariaLabel?: string
}) {
  const [visible, setVisible] = useState(false)
  return (
    <div className={cn('relative', className)}>
      <Input
        type={visible ? 'text' : 'password'}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        inputSize={inputSize}
        autoComplete={autoComplete}
        spellCheck={false}
        aria-label={ariaLabel}
        className={cn('pr-10 font-mono', inputSize === 'sm' ? 'text-xs' : 'text-[13px]')}
      />
      <button
        type="button"
        onClick={() => setVisible((prev) => !prev)}
        className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-ink-3 transition-colors hover:bg-surface-3 hover:text-ink"
        aria-label={visible ? '隐藏密钥' : '显示密钥'}
        title={visible ? '隐藏' : '显示'}
      >
        {visible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
      </button>
    </div>
  )
}
