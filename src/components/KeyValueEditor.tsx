import { Plus, Trash2 } from 'lucide-react'
import { Button, Input } from './ui'

export interface KvEntry {
  key: string
  value: string
}

export function recordToEntries(record: Record<string, string> | undefined | null): KvEntry[] {
  return Object.entries(record || {}).map(([key, value]) => ({ key, value: String(value ?? '') }))
}

export function entriesToRecord(entries: KvEntry[]): Record<string, string> {
  const result: Record<string, string> = {}
  for (const entry of entries) {
    const key = entry.key.trim()
    if (key && !(key in result)) result[key] = entry.value
  }
  return result
}

export function KeyValueEditor({
  entries,
  onChange,
  keyPlaceholder = '键',
  valuePlaceholder = '值',
  addLabel = '添加一项',
  emptyHint
}: {
  entries: KvEntry[]
  onChange: (entries: KvEntry[]) => void
  keyPlaceholder?: string
  valuePlaceholder?: string
  addLabel?: string
  emptyHint?: string
}) {
  const update = (index: number, patch: Partial<KvEntry>) => {
    onChange(entries.map((entry, i) => (i === index ? { ...entry, ...patch } : entry)))
  }
  return (
    <div className="space-y-2">
      {entries.length === 0 && emptyHint && <p className="text-xs leading-relaxed text-ink-3">{emptyHint}</p>}
      {entries.map((entry, index) => (
        <div key={index} className="grid grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)_auto] items-center gap-2">
          <Input
            inputSize="sm"
            value={entry.key}
            onChange={(event) => update(index, { key: event.target.value })}
            placeholder={keyPlaceholder}
            spellCheck={false}
            className="w-full min-w-0 font-mono text-xs"
          />
          <Input
            inputSize="sm"
            value={entry.value}
            onChange={(event) => update(index, { value: event.target.value })}
            placeholder={valuePlaceholder}
            spellCheck={false}
            className="w-full min-w-0 font-mono text-xs"
          />
          <Button
            variant="ghost"
            size="icon-sm"
            icon={<Trash2 className="h-3.5 w-3.5" />}
            onClick={() => onChange(entries.filter((_, i) => i !== index))}
            aria-label="删除这一项"
            title="删除"
            className="justify-self-end text-ink-3 hover:bg-err-soft hover:text-err"
          />
        </div>
      ))}
      <Button variant="secondary" size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => onChange([...entries, { key: '', value: '' }])}>
        {addLabel}
      </Button>
    </div>
  )
}
