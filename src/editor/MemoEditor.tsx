import { useState, useEffect, useRef, useLayoutEffect } from 'react'
import { consumeCapturedSelection } from '../shared/settings'
import { handleEditorKey, scrollTextareaCaretIntoView } from './editor-shortcuts'
import { generateMemoFilename } from '../shared/memo-format'
import type {
  CaptureMode,
  SavedMemoEntry,
  TodoItem,
} from '../shared/types'
import {
  addSavedMemo,
  addTodoItem,
  getMemoFolders,
  saveMemoFolders,
} from '../shared/settings'

interface MemoEditorProps {
  mode: CaptureMode
  onSaved: (entry: SavedMemoEntry) => void
  onTodoSaved: (entry: TodoItem) => void
  onError: (error: string) => void
  persistDraft?: boolean
}

type SaveState = 'idle' | 'saving' | 'saved'
interface EditorSnapshot {
  value: string
  start: number
  end: number
}

interface EditorHistory {
  undo: EditorSnapshot[]
  redo: EditorSnapshot[]
  lastInputType: string
  lastEditAt: number
}

function createEditorHistory(): EditorHistory {
  return { undo: [], redo: [], lastInputType: '', lastEditAt: 0 }
}

const ACTIVE_MEMO_DRAFT_KEY = 'memos_active_memo_draft'
const ACTIVE_TODO_DRAFT_KEY = 'memos_active_todo_draft'

interface ActiveMemoDraft {
  id: string
  path: string
  body: string
  pageTitle: string
  pageUrl: string
}

function readActiveMemoDraft(): ActiveMemoDraft | null {
  try {
    const raw = localStorage.getItem(ACTIVE_MEMO_DRAFT_KEY)
    if (!raw) return null
    const draft: unknown = JSON.parse(raw)
    if (typeof draft !== 'object' || draft === null) return null
    const value = draft as Partial<ActiveMemoDraft>
    if (typeof value.id !== 'string' || typeof value.path !== 'string' || typeof value.body !== 'string') return null
    return {
      id: value.id,
      path: value.path,
      body: value.body,
      pageTitle: typeof value.pageTitle === 'string' ? value.pageTitle : '',
      pageUrl: typeof value.pageUrl === 'string' ? value.pageUrl : '',
    }
  } catch {
    return null
  }
}

const isFloatingEmbed =
  typeof window !== 'undefined' &&
  window.self !== window.top &&
  new URLSearchParams(window.location.search).get('embed') === 'floating'

function createId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

export function MemoEditor({ mode, onSaved, onTodoSaved, onError, persistDraft = false }: MemoEditorProps) {
  const [initialDraft] = useState(() => persistDraft ? readActiveMemoDraft() : null)
  const [memoBody, setMemoBody] = useState(initialDraft?.body || '')
  const [todoBody, setTodoBody] = useState(() => {
    try { return persistDraft ? localStorage.getItem(ACTIVE_TODO_DRAFT_KEY) || '' : '' } catch { return '' }
  })
  const body = mode === 'memo' ? memoBody : todoBody
  const setBody = mode === 'memo' ? setMemoBody : setTodoBody
  const [pageTitle, setPageTitle] = useState(initialDraft?.pageTitle || '')
  const [pageUrl, setPageUrl] = useState(initialDraft?.pageUrl || '')
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const pendingSelectionRef = useRef<{ start: number; end: number } | null>(null)
  const beforeInputSelectionRef = useRef<{ start: number; end: number } | null>(null)
  const historyRef = useRef<Record<CaptureMode, EditorHistory>>({
    memo: createEditorHistory(),
    todo: createEditorHistory(),
  })

  const currentMemoIdRef = useRef<string | null>(initialDraft?.id || null)
  const currentMemoPathRef = useRef<string | null>(initialDraft?.path || null)
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const isComposingRef = useRef(false)

  const memoBodyRef = useRef(memoBody)
  memoBodyRef.current = memoBody
  const pageTitleRef = useRef(pageTitle)
  pageTitleRef.current = pageTitle
  const pageUrlRef = useRef(pageUrl)
  pageUrlRef.current = pageUrl

  const recordEdit = (previous: EditorSnapshot, inputType = '') => {
    const history = historyRef.current[mode]
    const now = Date.now()
    const isTyping = inputType === 'insertText' || inputType === 'deleteContentBackward' || inputType === 'insertCompositionText'
    const continuesComposition = history.lastInputType === 'insertCompositionText'
      && (inputType === 'insertFromComposition' || inputType === 'insertText')
    const canGroup = (isTyping && history.lastInputType === inputType || continuesComposition)
      && now - history.lastEditAt < 700 && history.redo.length === 0
    if (!canGroup) {
      history.undo.push(previous)
      if (history.undo.length > 100) history.undo.shift()
    }
    history.redo = []
    history.lastInputType = inputType
    history.lastEditAt = now
  }

  const applyHistory = (direction: 'undo' | 'redo') => {
    const history = historyRef.current[mode]
    const source = direction === 'undo' ? history.undo : history.redo
    const target = direction === 'undo' ? history.redo : history.undo
    const snapshot = source.pop()
    if (!snapshot) return
    const textarea = textareaRef.current
    target.push({
      value: body,
      start: textarea?.selectionStart ?? body.length,
      end: textarea?.selectionEnd ?? body.length,
    })
    history.lastInputType = ''
    history.lastEditAt = 0
    pendingSelectionRef.current = { start: snapshot.start, end: snapshot.end }
    setBody(snapshot.value)
    setSaveState('idle')
  }

  useEffect(() => {
    if (!persistDraft || mode !== 'memo') return
    try {
      if (!memoBody.trim()) {
        localStorage.removeItem(ACTIVE_MEMO_DRAFT_KEY)
        return
      }
      if (!currentMemoIdRef.current || !currentMemoPathRef.current) {
        currentMemoIdRef.current ||= createId()
        currentMemoPathRef.current = generateMemoFilename(new Date())
      }
      localStorage.setItem(ACTIVE_MEMO_DRAFT_KEY, JSON.stringify({
        id: currentMemoIdRef.current,
        path: currentMemoPathRef.current,
        body: memoBody,
        pageTitle,
        pageUrl,
      } satisfies ActiveMemoDraft))
    } catch {
      onError('草稿暂时无法保留，请及时完成记录')
    }
  }, [memoBody, pageTitle, pageUrl, mode, persistDraft])

  useEffect(() => {
    if (!persistDraft) return
    try {
      if (todoBody) localStorage.setItem(ACTIVE_TODO_DRAFT_KEY, todoBody)
      else localStorage.removeItem(ACTIVE_TODO_DRAFT_KEY)
    } catch { onError('Todo 草稿暂时无法保留，请及时完成记录') }
  }, [todoBody, persistDraft])

  useEffect(() => {
    setSaveState('idle')
  }, [mode])

  useLayoutEffect(() => {
    if (pendingSelectionRef.current && textareaRef.current) {
      textareaRef.current.setSelectionRange(
        pendingSelectionRef.current.start,
        pendingSelectionRef.current.end,
      )
      scrollTextareaCaretIntoView(textareaRef.current)
      pendingSelectionRef.current = null
    }
  })

  useEffect(() => {
    if (!isFloatingEmbed) {
      const loadCaptureContext = async () => {
        const selection = await consumeCapturedSelection()
        if (selection) {
          setBody(selection.text)
          setPageTitle(selection.pageTitle)
          setPageUrl(selection.pageUrl)
          return
        }

        if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
          try {
            const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
            if (tab) {
              setPageTitle(tab.title || '')
              setPageUrl(tab.url || '')
            }
          } catch {
            // ignore
          }
        }
      }

      void loadCaptureContext()
    }

    textareaRef.current?.focus()

    const handleParentMessage = (event: MessageEvent) => {
      if (event.source === window.parent && event.data?.type === 'memos-ready') {
        if (typeof event.data.pageTitle === 'string') setPageTitle(event.data.pageTitle)
        if (typeof event.data.pageUrl === 'string') setPageUrl(event.data.pageUrl)
        textareaRef.current?.focus()
      }
    }

    window.addEventListener('message', handleParentMessage)
    return () => window.removeEventListener('message', handleParentMessage)
  }, [])

  // 纯本地保存 Memo（支持自动保存与更新）
  const saveMemoLocally = async (textToSave: string): Promise<SavedMemoEntry | null> => {
    const trimmed = textToSave.trim()
    if (!trimmed) return null

    setSaveState('saving')
    const now = new Date()
    const nowIso = now.toISOString()

    let memoId = currentMemoIdRef.current
    let memoPath = currentMemoPathRef.current

    if (!memoId) {
      memoId = createId()
      memoPath = generateMemoFilename(now)
      currentMemoIdRef.current = memoId
      currentMemoPathRef.current = memoPath
    }

    const defaultFolder = '其他'
    const entry: SavedMemoEntry = {
      id: memoId,
      path: memoPath || generateMemoFilename(now),
      body: trimmed,
      tags: [],
      folder: defaultFolder,
      ...(pageTitleRef.current ? { sourceTitle: pageTitleRef.current } : {}),
      ...(pageUrlRef.current ? { sourceUrl: pageUrlRef.current } : {}),
      savedAt: nowIso,
      updatedAt: nowIso,
    }

    try {
      const saved = await addSavedMemo(entry)
      const currentFolders = await getMemoFolders().catch((): string[] => [])
      if (!currentFolders.includes(defaultFolder)) {
        await saveMemoFolders([...currentFolders, defaultFolder]).catch(() => {})
      }
      setSaveState('saved')
      setTimeout(() => setSaveState((prev) => prev === 'saved' ? 'idle' : prev), 2000)
      return saved
    } catch (err) {
      setSaveState('idle')
      onError(err instanceof Error ? err.message : '保存失败')
      return null
    }
  }

  // 3 秒无操作自动保存到本地
  useEffect(() => {
    if (mode !== 'memo' || !body.trim()) return

    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current)
    autoSaveTimerRef.current = setTimeout(() => {
      autoSaveTimerRef.current = null
      if (isComposingRef.current) return
      void saveMemoLocally(memoBodyRef.current)
    }, 3000)

    return () => {
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current)
        autoSaveTimerRef.current = null
      }
    }
  }, [body, mode])

  const handleSave = async () => {
    const trimmedBody = body.trim()
    if (!trimmedBody) return

    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current)
      autoSaveTimerRef.current = null
    }

    if (mode === 'todo') {
      setSaveState('saving')
      const nowDate = new Date()
      const now = nowDate.toISOString()
      const item: TodoItem = {
        id: createId(),
        text: trimmedBody,
        date: `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, '0')}-${String(nowDate.getDate()).padStart(2, '0')}`,
        completed: false,
        createdAt: now,
        updatedAt: now,
        sourceTitle: pageTitle || undefined,
        sourceUrl: pageUrl || undefined,
      }

      try {
        const savedItem = await addTodoItem(item)
        onTodoSaved(savedItem)
        setBody('')
        historyRef.current.todo = createEditorHistory()
        setSaveState('saved')
        setTimeout(() => setSaveState('idle'), 1500)
      } catch (err) {
        setSaveState('idle')
        onError(err instanceof Error ? err.message : '保存待办失败')
      }
      return
    }

    // Memo 模式下手动点击完成/保存：立即落盘并重置编辑器以备下一条
    const saved = await saveMemoLocally(trimmedBody)
    if (saved) {
      currentMemoIdRef.current = null
      currentMemoPathRef.current = null
      setBody('')
      historyRef.current.memo = createEditorHistory()
      if (persistDraft) localStorage.removeItem(ACTIVE_MEMO_DRAFT_KEY)
      onSaved(saved)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || isComposingRef.current) {
      return
    }

    if (e.metaKey || e.ctrlKey) {
      const key = e.key.toLowerCase()
      if (key === 'z' || key === 'y') {
        e.preventDefault()
        applyHistory(key === 'y' || e.shiftKey ? 'redo' : 'undo')
        return
      }
    }

    // Cmd/Ctrl + Enter 保存
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault()
      void handleSave()
      return
    }

    const textarea = textareaRef.current
    if (!textarea) return

    const result = handleEditorKey(
      e.key,
      e.shiftKey,
      e.metaKey,
      e.ctrlKey,
      body,
      textarea.selectionStart,
      textarea.selectionEnd,
    )

    if (result.handled) {
      e.preventDefault()
      if (result.nextValue !== body) {
        recordEdit({ value: body, start: textarea.selectionStart, end: textarea.selectionEnd })
      }
      pendingSelectionRef.current = { start: result.nextStart, end: result.nextEnd }
      setBody(result.nextValue)
      textarea.value = result.nextValue
      textarea.setSelectionRange(result.nextStart, result.nextEnd)
      scrollTextareaCaretIntoView(textarea)
    }
  }

  const buttonText = persistDraft && mode === 'memo'
    ? (saveState === 'saving' ? '保存中…' : '完成并新建')
    : ({
      idle: mode === 'todo' ? '新增 Todo' : (persistDraft ? '完成并新建' : (currentMemoIdRef.current ? '完成' : '保存')),
      saving: '保存中…',
      saved: mode === 'todo' ? '已添加' : '✓ 已保存',
    }[saveState])

  return (
    <div className={`memo-editor is-${mode}`}>
      <div className={mode === 'todo' ? 'todo-composer' : 'memo-composer'}>
        <textarea
          ref={textareaRef}
          className={`memo-textarea ${mode === 'todo' ? 'is-todo' : ''}`}
          rows={mode === 'todo' ? 1 : undefined}
          placeholder={mode === 'todo' ? '记录新的 Todo…' : '写点什么…'}
          aria-label={mode === 'todo' ? '待办内容' : 'Memo 内容'}
          value={body}
          onCompositionStart={() => {
            isComposingRef.current = true
          }}
          onCompositionEnd={(e) => {
            isComposingRef.current = false
            const nextVal = e.currentTarget.value
            if (nextVal !== body) {
              setBody(nextVal)
            }
          }}
          onBeforeInput={(e) => {
            const textarea = e.currentTarget
            beforeInputSelectionRef.current = { start: textarea.selectionStart, end: textarea.selectionEnd }
          }}
          onChange={(e) => {
            if (e.target.value !== body) {
              const selection = beforeInputSelectionRef.current
              recordEdit({
                value: body,
                start: selection?.start ?? Math.min(e.target.selectionStart, body.length),
                end: selection?.end ?? Math.min(e.target.selectionEnd, body.length),
              }, (e.nativeEvent as InputEvent).inputType)
            }
            beforeInputSelectionRef.current = null
            setBody(e.target.value)
            if (mode === 'memo' && saveState !== 'idle') {
              setSaveState('idle')
            }
          }}
          onKeyDown={handleKeyDown}
        />

        {mode === 'memo' && persistDraft && pageTitle && pageUrl && (
          <span className="memo-source-context" title={pageTitle}>来源：{pageTitle}</span>
        )}

        <div className="memo-actions">
          {(mode === 'todo' || !persistDraft) && <span className="memo-shortcut-hint">
            {mode === 'todo'
              ? '↵ 快速添加'
              : `${typeof navigator !== 'undefined' && /Mac/.test(navigator.platform || '') ? '⌘' : 'Ctrl'} ↵ 保存`}
          </span>}
          <button
            className={`btn-primary ${saveState === 'saved' && (!persistDraft || mode === 'todo') ? 'is-success' : ''}`}
            disabled={saveState === 'saving' || !body.trim()}
            onClick={handleSave}
            title={mode === 'todo' ? buttonText : undefined}
          >
            {buttonText}
          </button>
        </div>
      </div>
    </div>
  )
}
