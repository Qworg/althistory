import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import { announce } from '@/components/a11y/announcer'
import { shouldIgnoreAppShortcut } from '@/utils/keyboardShortcuts'
import { keyAccess, sayWhyNot, useKeyAccess, type KeyAccess } from '@/hooks/useKeyAccess'
import { useBrowserKeyStore } from '@/stores/browserKeyStore'
import type { Permission } from '@/types'

/**
 * What an undo or a redo came to: applied; refused or failed (the history stays
 * where it was, so the user can see why and retry); or stood aside, because
 * what it would change was changed elsewhere since. Then the entry goes, and
 * the status line says `standAside`.
 */
export type EditStepResult = boolean | { standAside: string }

/**
 * One reversible edit. `undo` and `redo` perform the write (and any guardrail
 * check) themselves and resolve to what it came to.
 */
export interface EditHistoryEntry {
  /**
   * What the edit did, in the past tense: `Moved "Hastings" to 14 Oct 1066`.
   * A function is called each time the line is shown, so a date in it is
   * written in the calendar shown then: a world's viewer may pick another of
   * its calendars after the edit. It is told when it follows "Undone" or
   * "Redone", where how the edit itself was sent is no longer the news.
   */
  description: string | ((takenBack: boolean) => string)
  undo: () => Promise<EditStepResult>
  redo: () => Promise<EditStepResult>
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
   * keeps what can be undone. Components mounted together under one name share
   * the one history (every view of a graph, so that Undo always takes back the
   * latest change, whichever view made it); it goes with the last of them.
   */
  keepAs?: string
}

interface HistoryState {
  key: unknown
  past: EditHistoryEntry[]
  future: EditHistoryEntry[]
  /** The latest edit, undo or redo, written out when it is shown, or a line said as it is. */
  message: { entry: EditHistoryEntry; step: 'Undone' | 'Redone' | null } | { text: string | (() => string | null) } | null
  /** An undo or redo is under way (one at a time, whichever component holds the history). */
  busy: boolean
  /** The undos and redos asked for while one is under way, run after it in turn. */
  waiting: Array<'past' | 'future'>
  /** Moves on when the history is forgotten, so that a step under way then does not write into the new one. */
  epoch: number
  /** The mounted components showing this history, re-rendered when it changes. */
  views: Set<() => void>
}

const kept = new Map<string, HistoryState>()
/** The key presses already acted on: the views that share a history all hear each one. */
const taken = new WeakSet<KeyboardEvent>()
/** How many mounted components hold each name. */
const holders = new Map<string, number>()

const neededBy = (entry: EditHistoryEntry | undefined): Permission[] => (entry?.needs ? [entry.needs] : [])

function describe(entry: EditHistoryEntry, takenBack: boolean): string {
  return typeof entry.description === 'function' ? entry.description(takenBack) : entry.description
}

function messageOf(message: HistoryState['message']): string | null {
  if (!message) return null
  if ('text' in message) return typeof message.text === 'function' ? message.text() : message.text
  const text = describe(message.entry, message.step !== null)
  return message.step ? `${message.step}: ${text}` : text
}

/**
 * Says the latest line, here and not where it is drawn: the status line is
 * mounted anew by each view, and again when it moves into a phone's sheet.
 */
function say(message: HistoryState['message']): void {
  const text = messageOf(message)
  if (text) announce(text.charAt(0).toUpperCase() + text.slice(1))
}

/** The history kept under `name` for `key`, or a new one (kept, when named, in its place). */
function historyFor(name: string | undefined, key: unknown): HistoryState {
  const held = name ? kept.get(name) : undefined
  if (held && Object.is(held.key, key)) return held
  const fresh: HistoryState = { key, past: [], future: [], message: null, busy: false, waiting: [], epoch: 0, views: new Set() }
  if (name) kept.set(name, fresh)
  return fresh
}

/**
 * Takes back (or makes again) the latest entry. Returns whether it was: a
 * step that was refused or stood aside is said, and waits for a further key
 * before the change before it is touched.
 */
async function runStep(held: HistoryState, from: 'past' | 'future'): Promise<boolean> {
  const entry = held[from][held[from].length - 1]
  if (!entry) return false
  // The shortcuts come here too, so it is said here, not by the buttons alone.
  const access = keyAccess(useBrowserKeyStore.getState().info, ...neededBy(entry))
  if (!access.allowed) {
    sayWhyNot(access)
    return false
  }
  const { epoch } = held
  const before = new Set(held.past)
  let result: EditStepResult
  try {
    result = await (from === 'past' ? entry.undo() : entry.redo())
  } catch {
    result = { standAside: `Nothing was ${from === 'past' ? 'undone' : 'redone'}: that change could not be applied.` }
  }
  // Forgotten meanwhile (an import, another graph): there is nothing to move.
  if (held.epoch !== epoch) return false
  if (result === false) return false
  // By entry, not by place: a change made while this ran is on top of it now.
  held[from] = held[from].filter((other) => other !== entry)
  if (typeof result === 'object') {
    held.message = { text: result.standAside }
    return false
  }
  const newer = held.past.filter((other) => !before.has(other))
  if (from === 'future') held.past = [...held.past.filter((other) => before.has(other)), entry, ...newer]
  // A change made since is not to be gone back past: as ever, it ends what can be redone.
  else if (newer.length === 0) held.future = [...held.future, entry]
  held.message = { entry, step: from === 'past' ? 'Undone' : 'Redone' }
  return true
}

export interface EditHistory {
  /** `madeIn` is the history (its `resetKey`) an edit belongs to: one that finishes after another graph was opened is not put in that graph's. */
  record: (entry: EditHistoryEntry, madeIn?: unknown) => void
  undo: () => Promise<void>
  redo: () => Promise<void>
  canUndo: boolean
  canRedo: boolean
  /** Whether this browser's key may make the write the next undo or redo is, for its button. */
  undoAccess: KeyAccess
  redoAccess: KeyAccess
  /** A one-line account of the latest edit, undo or redo, for a status line, written as it is read. */
  lastMessage: string | null
  /** Forget everything, and say why when given a line (a function is read each time it is shown; null for none left to say): a change that cannot be undone here was made after it. `madeIn` as for {@link record}. */
  clear: (because?: string | (() => string | null), madeIn?: unknown, options?: { saidElsewhere?: boolean }) => void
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

  // Held under its name while any component shows it. The component that
  // replaces this one took it while rendering, before this cleanup; its own
  // effect holds it again.
  useEffect(() => {
    if (!keepAs) return
    kept.set(keepAs, history.current)
    holders.set(keepAs, (holders.get(keepAs) ?? 0) + 1)
    return () => {
      const left = (holders.get(keepAs) ?? 1) - 1
      if (left > 0) {
        holders.set(keepAs, left)
        return
      }
      holders.delete(keepAs)
      kept.delete(keepAs)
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

  const clear = useCallback((because?: string | (() => string | null), madeIn?: unknown, options?: { saidElsewhere?: boolean }) => {
    if (madeIn !== undefined && !Object.is(madeIn, history.current.key)) return
    history.current.past = []
    history.current.future = []
    history.current.waiting = []
    history.current.epoch += 1
    history.current.message = because ? { text: because } : null
    if (!options?.saidElsewhere) say(history.current.message)
    rerender()
  }, [rerender])

  // A different graph has different entities: its history does not apply.
  useEffect(() => {
    if (Object.is(history.current.key, resetKey)) return
    // What waits its turn there is not run once another graph is open.
    history.current.waiting = []
    history.current = historyFor(keepAs, resetKey)
    if (keepAs) kept.set(keepAs, history.current)
    rerender()
  }, [resetKey, keepAs, rerender])

  const record = useCallback((entry: EditHistoryEntry, madeIn?: unknown) => {
    if (madeIn !== undefined && !Object.is(madeIn, history.current.key)) return
    history.current.past = [...history.current.past, entry].slice(-limit)
    history.current.future = []
    // What was asked for before this change was made does not mean this change.
    history.current.waiting = []
    history.current.message = { entry, step: null }
    say(history.current.message)
    rerender()
  }, [limit, rerender])

  // An undo or redo finishes in the history it began in, even if another
  // graph's has been shown since; only that history's views redraw.
  const step = useCallback(async (from: 'past' | 'future') => {
    const held = history.current
    // Keys pressed while a step runs wait their turn: three quick presses undo three changes.
    if (held.busy) {
      held.waiting.push(from)
      return
    }
    held.busy = true
    try {
      for (let next: 'past' | 'future' | undefined = from; next; next = held.waiting.shift()) {
        const shown = held.message
        if (!(await runStep(held, next))) held.waiting = []
        if (history.current === held) {
          if (held.message !== shown) say(held.message)
          rerender()
        } else for (const view of held.views) view()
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
      // Another view of the same history took it.
      if (event.defaultPrevented || taken.has(event)) return
      // Text fields have their own undo; a modal dialog owns the keyboard.
      if (shouldIgnoreAppShortcut(event)) return
      const key = event.key.toLowerCase()
      const isUndo = key === 'z' && !event.shiftKey
      const isRedo = (key === 'z' && event.shiftKey) || (key === 'y' && event.ctrlKey && !event.shiftKey)
      if (isUndo && history.current.past.length > 0) {
        event.preventDefault()
        taken.add(event)
        void undo()
      } else if (isRedo && history.current.future.length > 0) {
        event.preventDefault()
        taken.add(event)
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
