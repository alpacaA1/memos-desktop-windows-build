import { useEffect, useId, useRef, useState } from 'react'
import { ChevronIcon } from './ChevronIcon'

interface DatePickerProps {
  value?: string
  onChange: (value: string | undefined) => void
  label: string
  clearable?: boolean
  placement?: 'above' | 'below'
  format?: 'short' | 'full'
  className?: string
  disabled?: boolean
  iconOnly?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
}

const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const calendarWeekdays = ['一', '二', '三', '四', '五', '六', '日']

function dateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function fromDateKey(key: string): Date {
  const [year, month, day] = key.split('-').map(Number)
  return new Date(year, month - 1, day)
}

function shiftDate(key: string, days: number): string {
  const date = fromDateKey(key)
  date.setDate(date.getDate() + days)
  return dateKey(date)
}

function shiftMonth(key: string, months: number): string {
  const date = fromDateKey(key)
  return dateKey(new Date(date.getFullYear(), date.getMonth() + months, 1))
}

function monthDays(key: string): string[] {
  const first = fromDateKey(key)
  const weekday = (first.getDay() + 6) % 7
  const start = shiftDate(key, -weekday)
  const count = Math.ceil((weekday + new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate()) / 7) * 7
  return Array.from({ length: count }, (_, index) => shiftDate(start, index))
}

export function DatePicker({ value, onChange, label, clearable = false, placement = 'below', format = 'full', className = '', disabled = false, iconOnly = false, open, onOpenChange }: DatePickerProps) {
  const [localOpen, setLocalOpen] = useState(false)
  const [today, setToday] = useState(() => dateKey(new Date()))
  const [month, setMonth] = useState(() => `${(value || today).slice(0, 7)}-01`)
  const wrapRef = useRef<HTMLDivElement>(null)
  const popoverId = useId()
  const isOpen = !disabled && (open ?? localOpen)
  const setOpen = (next: boolean) => {
    if (onOpenChange) onOpenChange(next)
    else setLocalOpen(next)
  }

  useEffect(() => {
    if (!isOpen) return
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOnOutsideClick)
    return () => document.removeEventListener('pointerdown', closeOnOutsideClick)
  }, [isOpen, onOpenChange])

  const selectDate = (next?: string) => {
    onChange(next)
    setOpen(false)
  }
  const display = value ? (format === 'short'
    ? `${fromDateKey(value).getMonth() + 1}月${fromDateKey(value).getDate()}日 ${weekdays[fromDateKey(value).getDay()]}`
    : value.replace(/-/g, '/')) : '选择日期'
  const calendarDate = fromDateKey(month)

  return <div ref={wrapRef} className={`date-picker ${placement === 'above' ? 'is-above' : ''} ${className}`}
    onKeyDown={(event) => {
      if (event.key === 'Escape' && isOpen) { event.preventDefault(); event.stopPropagation(); setOpen(false) }
    }}>
    <button type="button" className={`date-picker-trigger ${isOpen ? 'is-open' : ''} ${iconOnly ? 'is-icon-only' : ''}`} aria-label={label}
      title={iconOnly ? (value ? `${label}（${display}）` : label) : undefined}
      disabled={disabled} aria-expanded={isOpen} aria-controls={isOpen ? popoverId : undefined} onClick={() => {
        if (disabled) return
        const currentToday = dateKey(new Date())
        setToday(currentToday)
        if (!isOpen) setMonth(`${(value || currentToday).slice(0, 7)}-01`)
        setOpen(!isOpen)
      }}>
      <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.5" y="4.5" width="15" height="13" rx="1.5" />
        <path d="M6 2.5v4M14 2.5v4M2.5 8.5h15" />
      </svg>
      {!iconOnly && <span>{display}</span>}
    </button>
    {isOpen && <div id={popoverId} className="date-picker-popover" role="group" aria-label={`${label}选择日期`}>
      <div className="date-picker-heading">
        <strong>{calendarDate.getFullYear()}年{calendarDate.getMonth() + 1}月</strong>
        <div>
          <button type="button" aria-label="上个月" onClick={() => setMonth((current) => shiftMonth(current, -1))}><ChevronIcon direction="left" /></button>
          <button type="button" aria-label="下个月" onClick={() => setMonth((current) => shiftMonth(current, 1))}><ChevronIcon direction="right" /></button>
        </div>
      </div>
      <div className="date-picker-weekdays" aria-hidden="true">{calendarWeekdays.map((day) => <span key={day}>{day}</span>)}</div>
      <div className="date-picker-days">
        {monthDays(month).map((day) => <button key={day} type="button"
          className={`${day.slice(0, 7) !== month.slice(0, 7) ? 'is-outside' : ''} ${day === value ? 'is-selected' : ''}`}
          aria-label={`${fromDateKey(day).getFullYear()}年${fromDateKey(day).getMonth() + 1}月${fromDateKey(day).getDate()}日`}
          aria-pressed={day === value} aria-current={day === today ? 'date' : undefined}
          onClick={() => selectDate(day)}>{fromDateKey(day).getDate()}</button>)}
      </div>
      <div className="date-picker-footer">
        {clearable && value && <button type="button" onClick={() => selectDate(undefined)}>清除</button>}
        <button type="button" onClick={() => selectDate(today)}>今天</button>
      </div>
    </div>}
  </div>
}
