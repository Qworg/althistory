import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import { announce } from '@/components/a11y/announcer'
import { shouldIgnoreAppShortcut } from '@/utils/keyboardShortcuts'
import { keyAccess, sayWhyNot, useKeyAccess, type KeyAccess } from '@/hooks/useKeyAccess'
import { useBrowserKeyStore } from '@/stores/browserKeyStore'
import { subscribeMutationQueue } from '@/offline/mutationQueue'
import type { QueuedWrite } from '@/offline/waiting'
import type { Permission } from '@/types'

/**
 * What an undo or a redo came to: applied; refused or failed (the history stays
 * where it was, so the user can see why and retry); or stood aside, because
 * what it would change was changed elsewhere since. Then the entry goes, and
 * the status line says `standAside`. A step whose write waits to be sent is
 * applied, and `queued` says what becomes of it.
 */
export type EditStepResult = boolean | { standAside: string } | { queued: QueuedWrite }

/**
 * One reversible edit. `undo` and `redo` perform the write (and any guardrail
 * check) themselves and resolve to what it came to.
 */
export interface EditHistoryEntry {
  /**
   * What the edit did, in the past tense: `Moved "Hastings" to 14 Oct 1066`.
   * A function is called each time the line is shown, so a date in it is
   * written in the calendar shown then: a world's viewer may pick another of
   * its calendars after the edit.
   */
  description: string | (() => string)
  /** For an edit whose own write waits to be sent: what becomes of it. */
  queued?: QueuedWrite
  /** Whether the edit stands although it was undone: the undo waited to be sent, and was refused or discarded. */
  stands?: () => boolean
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
  /**
   * Changes made but not recorded yet, as they are still being saved. An undo
   * or redo asked for meanwhile is of them, so it waits for `finish`: which is
   * false when they came to nothing, and there is no change to go back past.
   */
  underWay?: { any: () => boolean; finish: () => Promise<boolean> | undefined }
}

interface HistoryState {
  key: unknown
  past: EditHistoryEntry[]
  future: EditHistoryEntry[]
  /** The latest edit, undo or redo, written out when it is shown, or a line said as it is. */
  message: { entry: EditHistoryEntry; step: 'Undone' | 'Redone' | null; queued?: QueuedWrite } | { text: string | (() => string | null) } | null
  /** The line said last: a queued change's line reads otherwise once it is sent, or never will be. */
  said: string | null
  /** An undo or redo is under way (one at a time, whichever component holds the history). */
  busy: boolean
  /** The undos and redos asked for while one is under way, run after it in turn. */
  waiting: Array<'past' | 'future'>
  /** The step being saved: once it is, there is one to take the other way. */
  running: 'past' | 'future' | null
  /** What was made before the step under way is being recorded: it does not end what was asked for after it. */
  finishing: boolean
  /** Moves on when the history is forgotten, so that a step under way then does not write into the new one. */
  epoch: number
  /** The mounted components showing this history, re-rendered when it changes. */
  views: Set<() => void>
}

const kept = new Map<string, HistoryState>()
/** The key presses already acted on: the views that share a history all hear each one. */
const taken = new WeakSet<KeyboardEvent>()
/** The order the entries were made in. */
const madeAs = new WeakMap<EditHistoryEntry, number>()
let made = 0
/** How many mounted components hold each name. */
const holders = new Map<string, number>()

const neededBy = (entry: EditHistoryEntry | undefined): Permission[] => (entry?.needs ? [entry.needs] : [])

function describe(entry: EditHistoryEntry): string {
  return typeof entry.description === 'function' ? entry.description() : entry.description
}

const NOT_SAVED = { Made: 'Not saved', Undone: 'Undo not saved', Redone: 'Redo not saved' }

function messageOf(message: HistoryState['message']): string | null {
  if (!message) return null
  if ('text' in message) return typeof message.text === 'function' ? message.text() : message.text
  const text = describe(message.entry)
  if (message.queued?.dropped()) return `${NOT_SAVED[message.step ?? 'Made']}: ${text}`
  const waits = message.queued?.waits()
  if (!message.step) return waits ? `Queued: ${text}. ${waits}` : text
  return `${message.step}: ${text}${waits ? `. Queued: ${waits.charAt(0).toLowerCase()}${waits.slice(1)}` : ''}`
}

/** Puts edits whose undo was never saved back among those to undo: an older one cannot be taken back from under them. */
function settle(held: HistoryState): void {
  // A step under way moves its own entry; it settles when it is done.
  if (held.busy) return
  const standing = held.future.filter((entry) => entry.stands?.())
  if (standing.length === 0) return
  held.future = held.future.filter((entry) => !standing.includes(entry))
  // In the order they were made: a discard gives up the writes one by one.
  held.past = [...held.past, ...standing].sort((a, b) => (madeAs.get(a) ?? 0) - (madeAs.get(b) ?? 0))
}

/**
 * Says the latest line, here and not where it is drawn: the status line is
 * mounted anew by each view, and again when it moves into a phone's sheet.
 */
function say(held: HistoryState): void {
  held.said = messageOf(held.message)
  if (held.said) announce(held.said.charAt(0).toUpperCase() + held.said.slice(1))
}

/** The history kept under `name` for `key`, or a new one (kept, when named, in its place). */
function historyFor(name: string | undefined, key: unknown): HistoryState {
  const held = name ? kept.get(name) : undefined
  if (held && Object.is(held.key, key)) return held
  const fresh: HistoryState = { key, past: [], future: [], message: null, said: null, busy: false, running: null, waiting: [], finishing: false, epoch: 0, views: new Set() }
  if (name) kept.set(name, fresh)
  return fresh
}

/** Empty a history, what waits its turn with it, and say why in the line that tells of the latest edit. */
function forget(history: HistoryState, because?: string | (() => string | null)): void {
  history.past = []
  history.future = []
  history.waiting = []
  history.epoch += 1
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
    if (history.views.size > 0) say(history)
    for (const view of history.views) view()
  }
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
  if (typeof result === 'object' && 'standAside' in result) {
    held.message = { text: result.standAside }
    return false
  }
  const newer = held.past.filter((other) => !before.has(other))
  if (from === 'future') held.past = [...held.past.filter((other) => before.has(other)), entry, ...newer]
  // A change made since is not to be gone back past: as ever, it ends what can be redone.
  else if (newer.length === 0) held.future = [...held.future, entry]
  held.message = { entry, step: from === 'past' ? 'Undone' : 'Redone', ...(typeof result === 'object' ? { queued: result.queued } : {}) }
  return true
}

export interface EditHistory {
  /** `madeIn` is the history (its `resetKey`) an edit belongs to: one that finishes after another graph was opened is not put in that graph's. */
  record: (entry: EditHistoryEntry, madeIn?: unknown) => void
  /** Puts `next` in the place of `entry`, which has gone on since, or takes `entry` out (null: it came to nothing). */
  amend: (entry: EditHistoryEntry, next: EditHistoryEntry | null, madeIn?: unknown) => void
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

/** Whether there is a step to take, now or once those asked for are done. */
function canStep(held: HistoryState, from: 'past' | 'future'): boolean {
  const back = from === 'past' ? 'future' : 'past'
  return held[from].length > 0 || held.running === back || held.waiting.includes(back)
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
  underWay,
}: UseEditHistoryOptions = {}): EditHistory {
  const [initial] = useState(() => historyFor(keepAs, resetKey))
  const history = useRef(initial)
  const underWayRef = useRef(underWay)
  underWayRef.current = underWay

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

  // What waited was sent, or never will be.
  useEffect(
    () =>
      subscribeMutationQueue(() => {
        const held = history.current
        settle(held)
        const { message } = held
        const settled = message && 'entry' in message && message.queued && !message.queued.waits()
        // Said when it was made; that it was sent, the connection's line says for all of them.
        if (settled && message.queued?.dropped() && messageOf(message) !== held.said) say(held)
        rerender()
      }),
    [rerender]
  )

  const clear = useCallback((because?: string | (() => string | null), madeIn?: unknown, options?: { saidElsewhere?: boolean }) => {
    if (madeIn !== undefined && !Object.is(madeIn, history.current.key)) return
    forget(history.current, because)
    if (options?.saidElsewhere) history.current.said = messageOf(history.current.message)
    else say(history.current)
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
    madeAs.set(entry, (made += 1))
    history.current.past = [...history.current.past, entry].slice(-limit)
    history.current.future = []
    // What was asked for before this change was made does not mean this change.
    if (!history.current.finishing) history.current.waiting = []
    history.current.message = { entry, step: null, queued: entry.queued }
    say(history.current)
    rerender()
  }, [limit, rerender])

  const amend = useCallback((entry: EditHistoryEntry, next: EditHistoryEntry | null, madeIn?: unknown) => {
    const held = history.current
    if (madeIn !== undefined && !Object.is(madeIn, held.key)) return
    // Forgotten since, or too old to keep.
    if (!held.past.includes(entry)) return
    if (next) madeAs.set(next, madeAs.get(entry) ?? (made += 1))
    held.past = held.past.flatMap((other) => (other !== entry ? [other] : next ? [next] : []))
    if (held.message && 'entry' in held.message && held.message.entry === entry) {
      held.message = next && { entry: next, step: null, queued: next.queued }
    }
    rerender()
  }, [rerender])

  // An undo or redo finishes in the history it began in, even if another
  // graph's has been shown since; only that history's views redraw.
  const step = useCallback(async (from: 'past' | 'future') => {
    const held = history.current
    // Keys pressed while a step runs wait their turn: three quick presses undo three changes.
    if (held.busy) {
      held.waiting.push(from)
      return
    }
    const redraw = () => {
      if (history.current === held) rerender()
      else for (const view of held.views) view()
    }
    held.busy = true
    held.running = from
    try {
      const finished = underWayRef.current?.finish()
      if (finished) {
        held.finishing = true
        const goOn = await finished.finally(() => (held.finishing = false))
        redraw()
        if (!goOn) {
          held.waiting = []
          return
        }
      }
      for (let next: 'past' | 'future' | undefined = from; next; next = held.waiting.shift()) {
        const shown = held.message
        held.running = next
        redraw()
        if (!(await runStep(held, next))) held.waiting = []
        if (history.current === held && held.message !== shown) say(held)
        redraw()
      }
    } finally {
      held.busy = false
      held.running = null
      settle(held)
      // What it put back is among those to undo now: the buttons say so.
      redraw()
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
      if (isUndo && (canStep(history.current, 'past') || underWayRef.current?.any())) {
        event.preventDefault()
        taken.add(event)
        void undo()
      } else if (isRedo && canStep(history.current, 'future')) {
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
    amend,
    undo,
    redo,
    canUndo: canStep(history.current, 'past') || (underWay?.any() ?? false),
    canRedo: canStep(history.current, 'future'),
    undoAccess,
    redoAccess,
    lastMessage: messageOf(history.current.message),
    clear,
  }
}
