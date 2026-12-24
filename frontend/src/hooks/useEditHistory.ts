import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import { shouldIgnoreAppShortcut } from '@/utils/keyboardShortcuts'
import { keyAccess, sayWhyNot, useKeyAccess, type KeyAccess } from '@/hooks/useKeyAccess'
import { useBrowserKeyStore } from '@/stores/browserKeyStore'
import type { Permission } from '@/types'

/**
 * One reversible edit. `undo` and `redo` perform the write (and any guardrail
 * check) themselves and resolve to whether it was applied; a refused or failed
 * step leaves the history where it was, so the user can see why and retry.
 */
export interface EditHistoryEntry {
  /**
   * What the edit did, in the past tense: `Moved "Hastings" to 14 Oct 1066`.
   * A function is called each time the line is shown, so a date in it is
   * written in the calendar shown then: a world's viewer may pick another of
   * its calendars after the edit.
   */
  description: string | (() => string)
  undo: () => Promise<boolean>
  redo: () => Promise<boolean>
  /** What this browser's key must hold to undo or redo it: it may have lost it, or be another key, since the edit. */
  needs?: Permission
}

export interface UseEditHistoryOptions {
  /** Bind Ctrl/⌘+Z (undo) and Ctrl/⌘+Shift+Z or Ctrl+Y (redo) on the document. */
  enableShortcuts?: boolean
  /** History is discarded whenever this changes (e.g. the active graph id). */
  resetKey?: unknown
  /** Oldest entries are dropped beyond this many. */
  limit?: number
  /**
   * A name under which the history passes to the component that replaces
   * this one in the same render, while `resetKey` stays the same: a view
   * remounted to show another of the world's calendars (WorldCalendarBoundary)
   * keeps what can be undone. A view that is simply unmounted takes its
   * history with it, as before.
   */
  keepAs?: string
}

interface HistoryState {
  key: unknown
  past: EditHistoryEntry[]
  future: EditHistoryEntry[]
  /** The latest edit, undo or redo, written out when it is shown; or why there is none left. */
  message: { entry: EditHistoryEntry; step: 'Undone' | 'Redone' | null } | { text: string } | null
  /** An undo or redo is under way (one at a time, whichever component holds the history). */
  busy: boolean
  /** The mounted components showing this history, re-rendered when it changes. */
  views: Set<() => void>
}

const kept = new Map<string, HistoryState>()

const neededBy = (entry: EditHistoryEntry | undefined): Permission[] => (entry?.needs ? [entry.needs] : [])

function describe(entry: EditHistoryEntry): string {
  return typeof entry.description === 'function' ? entry.description() : entry.description
}

function messageOf(message: HistoryState['message']): string | null {
  if (!message) return null
  if ('text' in message) return message.text
  const text = describe(message.entry)
  return message.step ? `${message.step}: ${text}` : text
}

/** The history kept under `name` for `key`, or a new one (kept, when named, in its place). */
function historyFor(name: string | undefined, key: unknown): HistoryState {
  const held = name ? kept.get(name) : undefined
  if (held && Object.is(held.key, key)) return held
  const fresh: HistoryState = { key, past: [], future: [], message: null, busy: false, views: new Set() }
  if (name) kept.set(name, fresh)
  return fresh
}

/** Empty a history, and say why in the line that tells of the latest edit. */
function forget(history: HistoryState, because?: string): void {
  history.past = []
  history.future = []
  history.message = because ? { text: because } : null
}

/**
 * Forget what can be undone in the kept histories of `key` (a graph), and say
 * why: something changed under those edits that makes writing their old values
 * back wrong. A history with nothing in it has nothing to say.
 */
export function clearEditHistories(key: unknown, because: string): void {
  for (const history of kept.values()) {
    if (!Object.is(history.key, key) || history.past.length + history.future.length === 0) continue
    forget(history, because)
    for (const view of history.views) view()
  }
}

export interface EditHistory {
  record: (entry: EditHistoryEntry) => void
  undo: () => Promise<void>
  redo: () => Promise<void>
  canUndo: boolean
  canRedo: boolean
  /** Whether this browser's key may make the write the next undo or redo is, for its button. */
  undoAccess: KeyAccess
  redoAccess: KeyAccess
  /** A one-line account of the latest edit, undo or redo, for a status line, written as it is read. */
  lastMessage: string | null
  /** Forget everything, and say why when given a line. */
  clear: (because?: string) => void
}

/**
 * An undo/redo stack for direct-manipulation edits (dragging an event,
 * resizing an arc). Entries describe how to reverse themselves, so the hook
 * knows nothing about events or arcs.
 */
export function useEditHistory({
  enableShortcuts = true,
  resetKey,
  limit = 50,
  keepAs,
}: UseEditHistoryOptions = {}): EditHistory {
  const [initial] = useState(() => historyFor(keepAs, resetKey))
  const history = useRef(initial)

  // Held under its name while mounted. The component that replaces this one
  // took it while rendering, before this cleanup; its own effect holds it again.
  useEffect(() => {
    if (!keepAs) return
    const held = history.current
    kept.set(keepAs, held)
    return () => {
      if (kept.get(keepAs) === held) kept.delete(keepAs)
    }
  }, [keepAs])
  const [, rerenderThis] = useReducer((n: number) => n + 1, 0)
  // Every view of the history re-renders when it changes: an undo begun
  // before a remount finishes in the view that replaced the one it began in.
  useEffect(() => {
    const views = history.current.views
    views.add(rerenderThis)
    return () => {
      views.delete(rerenderThis)
    }
  })
  const rerender = useCallback(() => {
    rerenderThis()
    for (const view of history.current.views) view()
  }, [])

  const clear = useCallback((because?: string) => {
    forget(history.current, because)
    rerender()
  }, [rerender])

  // A different graph has different entities: its history does not apply.
  useEffect(() => {
    if (Object.is(history.current.key, resetKey)) return
    history.current = historyFor(keepAs, resetKey)
    if (keepAs) kept.set(keepAs, history.current)
    rerender()
  }, [resetKey, keepAs, rerender])

  const record = useCallback((entry: EditHistoryEntry) => {
    history.current.past = [...history.current.past, entry].slice(-limit)
    history.current.future = []
    history.current.message = { entry, step: null }
    rerender()
  }, [limit, rerender])

  // An undo or redo finishes in the history it began in, even if another
  // graph's has been shown since; only that history's views redraw.
  const step = useCallback(async (from: 'past' | 'future') => {
    const held = history.current
    const entry = held[from][held[from].length - 1]
    if (!entry || held.busy) return
    // The shortcuts come here too, so it is said here, not by the buttons alone.
    const access = keyAccess(useBrowserKeyStore.getState().info, ...neededBy(entry))
    if (!access.allowed) {
      sayWhyNot(access)
      return
    }
    held.busy = true
    try {
      // Forgotten meanwhile: there is nothing to move, and the reason stays.
      if ((await (from === 'past' ? entry.undo() : entry.redo())) && held[from].includes(entry)) {
        const to = from === 'past' ? 'future' : 'past'
        held[from] = held[from].slice(0, -1)
        held[to] = [...held[to], entry]
        held.message = { entry, step: from === 'past' ? 'Undone' : 'Redone' }
        if (history.current === held) rerender()
        else for (const view of held.views) view()
      }
    } finally {
      held.busy = false
    }
  }, [rerender])
  const undo = useCallback(() => step('past'), [step])
  const redo = useCallback(() => step('future'), [step])

  useEffect(() => {
    if (!enableShortcuts) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return
      // Text fields have their own undo; a modal dialog owns the keyboard.
      if (shouldIgnoreAppShortcut(event)) return
      const key = event.key.toLowerCase()
      const isUndo = key === 'z' && !event.shiftKey
      const isRedo = (key === 'z' && event.shiftKey) || (key === 'y' && event.ctrlKey && !event.shiftKey)
      if (isUndo && history.current.past.length > 0) {
        event.preventDefault()
        void undo()
      } else if (isRedo && history.current.future.length > 0) {
        event.preventDefault()
        void redo()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [enableShortcuts, undo, redo])

  const undoAccess = useKeyAccess(...neededBy(history.current.past[history.current.past.length - 1]))
  const redoAccess = useKeyAccess(...neededBy(history.current.future[history.current.future.length - 1]))

  return {
    record,
    undo,
    redo,
    canUndo: history.current.past.length > 0,
    canRedo: history.current.future.length > 0,
    undoAccess,
    redoAccess,
    lastMessage: messageOf(history.current.message),
    clear,
  }
}
