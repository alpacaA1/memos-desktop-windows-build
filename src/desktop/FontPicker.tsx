import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronIcon } from './ChevronIcon'
import { quoteCssFontFamily } from '../shared/fonts'

export interface FontPresetOption {
  value: string
  label: string
  previewFontFamily?: string
}

interface FontPickerProps {
  id?: string
  label: string
  value: string
  presets: readonly FontPresetOption[]
  systemFonts: readonly string[]
  loading?: boolean
  error?: string | null
  disabled?: boolean
  onChange: (value: string) => void
  onOpen?: () => void
  onRefresh?: () => void
}

export function FontPicker({
  id,
  label,
  value,
  presets,
  systemFonts,
  loading = false,
  error = null,
  disabled = false,
  onChange,
  onOpen,
  onRefresh,
}: FontPickerProps) {
  const [open, setOpen] = useState(false)
  const [above, setAbove] = useState(false)
  const [query, setQuery] = useState('')
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const optionsRef = useRef<Array<HTMLButtonElement | null>>([])

  const selectedPreset = presets.find((item) => item.value === value)
  const displayLabel = selectedPreset ? selectedPreset.label : value
  const displayFontFamily = selectedPreset
    ? selectedPreset.previewFontFamily
    : value
      ? `${quoteCssFontFamily(value)}, var(--font-sans)`
      : undefined

  const normalizedQuery = query.trim().toLowerCase()
  const filteredPresets = useMemo(
    () => presets.filter((item) => !normalizedQuery || item.label.toLowerCase().includes(normalizedQuery) || item.value.toLowerCase().includes(normalizedQuery)),
    [presets, normalizedQuery],
  )
  const filteredFonts = useMemo(
    () => systemFonts.filter((font) => !normalizedQuery || font.toLowerCase().includes(normalizedQuery)),
    [systemFonts, normalizedQuery],
  )

  useEffect(() => {
    if (disabled && open) setOpen(false)
  }, [disabled, open])

  useEffect(() => {
    if (!open) return
    onOpen?.()
    if (triggerRef.current) {
      const rect = triggerRef.current.getBoundingClientRect()
      const spaceBelow = window.innerHeight - rect.bottom
      const spaceAbove = rect.top
      setAbove(spaceBelow < 320 && spaceAbove > spaceBelow)
    }
    const timer = window.setTimeout(() => {
      searchRef.current?.focus()
    }, 0)
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOnOutsideClick)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('pointerdown', closeOnOutsideClick)
    }
  }, [open, onOpen])

  const totalOptions = filteredPresets.length + filteredFonts.length
  optionsRef.current.length = totalOptions

  const selectOption = (nextValue: string) => {
    onChange(nextValue)
    setOpen(false)
    setQuery('')
    triggerRef.current?.focus()
  }

  return (
    <div
      ref={wrapRef}
      className={`font-picker ${above ? 'is-above' : ''}`}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.preventDefault()
          event.stopPropagation()
          setOpen(false)
          setQuery('')
          triggerRef.current?.focus()
          return
        }
        if (!open || !['ArrowDown', 'ArrowUp'].includes(event.key) || totalOptions === 0) return
        const activeIndex = optionsRef.current.findIndex((node) => node === document.activeElement)
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          const next = activeIndex < 0 ? 0 : (activeIndex + 1) % totalOptions
          optionsRef.current[next]?.focus()
        } else if (event.key === 'ArrowUp') {
          event.preventDefault()
          if (activeIndex <= 0) {
            searchRef.current?.focus()
          } else {
            optionsRef.current[activeIndex - 1]?.focus()
          }
        }
      }}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) {
          setOpen(false)
        }
      }}
    >
      <button
        id={id}
        ref={triggerRef}
        type="button"
        className="font-picker-trigger"
        disabled={disabled}
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => {
          if (disabled) return
          setOpen((current) => {
            if (current) setQuery('')
            return !current
          })
        }}
      >
        <span className="font-picker-trigger-label" style={displayFontFamily ? { fontFamily: displayFontFamily } : undefined}>
          {displayLabel}
        </span>
        <ChevronIcon />
      </button>

      {open && !disabled && (
        <div className="font-picker-menu">
          <div className="font-picker-toolbar">
            <input
              ref={searchRef}
              type="search"
              className="font-picker-search"
              aria-label={`搜索${label}`}
              placeholder="搜索本机字体…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            {onRefresh && (
              <button
                type="button"
                className="font-picker-refresh"
                disabled={loading}
                onClick={onRefresh}
              >
                {loading ? '读取中…' : '刷新'}
              </button>
            )}
          </div>

          <div className="font-picker-list" role="listbox" aria-label={label}>
            {filteredPresets.length > 0 && (
              <>
                <div className="font-picker-group-label">预设</div>
                {filteredPresets.map((item, idx) => {
                  const selected = item.value === value
                  return (
                    <button
                      key={`preset:${item.value}`}
                      ref={(node) => { optionsRef.current[idx] = node }}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={`font-picker-option ${selected ? 'is-selected' : ''}`}
                      onClick={() => selectOption(item.value)}
                    >
                      <span className="font-picker-check" aria-hidden="true">{selected ? '✓' : ''}</span>
                      <span
                        className="font-picker-name"
                        style={item.previewFontFamily ? { fontFamily: item.previewFontFamily } : undefined}
                      >
                        {item.label}
                      </span>
                      <span
                        className="font-picker-sample"
                        aria-hidden="true"
                        style={item.previewFontFamily ? { fontFamily: item.previewFontFamily } : undefined}
                      >
                        Aa 汉字
                      </span>
                    </button>
                  )
                })}
              </>
            )}

            <div className="font-picker-group-label">
              {loading
                ? '正在读取本机字体…'
                : error
                  ? '本机字体读取失败'
                  : `本机已安装字体（${filteredFonts.length}）`}
            </div>

            {error && <p className="font-picker-empty" role="alert">{error}</p>}

            {!loading && !error && filteredFonts.length === 0 && (
              <p className="font-picker-empty">
                {normalizedQuery ? '未找到匹配的本机字体' : '当前环境暂未读取到本机字体列表'}
              </p>
            )}

            {filteredFonts.map((font, idx) => {
              const optionIndex = filteredPresets.length + idx
              const selected = font === value
              const fontStack = `${quoteCssFontFamily(font)}, var(--font-sans)`
              return (
                <button
                  key={`font:${font}`}
                  ref={(node) => { optionsRef.current[optionIndex] = node }}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`font-picker-option ${selected ? 'is-selected' : ''}`}
                  onClick={() => selectOption(font)}
                >
                  <span className="font-picker-check" aria-hidden="true">{selected ? '✓' : ''}</span>
                  <span className="font-picker-name" style={{ fontFamily: fontStack }} title={font}>
                    {font}
                  </span>
                  <span className="font-picker-sample" aria-hidden="true" style={{ fontFamily: fontStack }}>
                    Aa 汉字
                  </span>
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
