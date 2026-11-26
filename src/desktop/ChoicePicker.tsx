import { useEffect, useRef, useState } from 'react'
import { ChevronIcon } from './ChevronIcon'

interface ChoicePickerProps<T extends string> {
  value: T
  onChange: (value: T) => void
  options: ReadonlyArray<{ value: T; label: string }>
  label: string
  disabled?: boolean
  placeholder?: string
}

export function ChoicePicker<T extends string>({ value, onChange, options, label, disabled = false, placeholder }: ChoicePickerProps<T>) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const optionsRef = useRef<Array<HTMLButtonElement | null>>([])
  const triggerRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (disabled && open) setOpen(false)
  }, [disabled, open])

  useEffect(() => {
    if (!open) return
    const selectedIndex = options.findIndex((option) => option.value === value)
    optionsRef.current[selectedIndex >= 0 ? selectedIndex : 0]?.focus()
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOnOutsideClick)
    return () => document.removeEventListener('pointerdown', closeOnOutsideClick)
  }, [open, options, value])

  return <div ref={wrapRef} className="choice-picker" onKeyDown={(event) => {
    if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); setOpen(false); triggerRef.current?.focus() }
    if (!open || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const current = optionsRef.current.findIndex((button) => button === document.activeElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
      : (current + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length
    optionsRef.current[next]?.focus()
  }} onBlur={(event) => {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) setOpen(false)
  }}>
    <button ref={triggerRef} type="button" className="choice-picker-trigger" disabled={disabled} aria-label={label} aria-haspopup="listbox"
      aria-expanded={open} onClick={() => { if (!disabled) setOpen((current) => !current) }}>
      <span>{options.find((option) => option.value === value)?.label ?? placeholder ?? ''}</span><ChevronIcon />
    </button>
    {open && !disabled && <div className="choice-picker-menu" role="listbox" aria-label={label}>
      {options.map((option, index) => <button key={option.value} ref={(node) => { optionsRef.current[index] = node }}
        type="button" role="option" aria-selected={option.value === value} className={option.value === value ? 'is-selected' : ''}
        onClick={() => { onChange(option.value); setOpen(false); triggerRef.current?.focus() }}>
        <span aria-hidden="true">{option.value === value ? '✓' : ''}</span>{option.label}
      </button>)}
    </div>}
  </div>
}
