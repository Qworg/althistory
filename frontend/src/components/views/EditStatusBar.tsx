import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { gated } from '@/hooks/useKeyAccess'
import type { EditHistory } from '@/hooks/useEditHistory'
import { editShortcutLabels } from '@/utils/platform'

const BUTTON =
  'inline-flex items-center gap-1.5 rounded-md border border-line bg-card px-2 py-0.5 font-medium text-ink-secondary hover:bg-subtle hover:text-ink disabled:cursor-not-allowed disabled:opacity-50'
const PINNED =
  'max-lg:sticky max-lg:z-20 max-lg:shadow-lg max-lg:top-[calc(var(--app-header-h,7rem)+0.5rem)] docked:top-2 max-lg:bottom-[calc(4.25rem+env(safe-area-inset-bottom,0px)+var(--notices-h,0px))]'
/** A touch screen has no such keys. */
const KEY = 'font-mono-code text-xs text-ink-muted [@media(pointer:coarse)]:hidden'

/** How long the line stays pinned on a phone: time to see it and to reach Undo. */
export const PINNED_MS = 10_000

/** True for a while after each new line. */
function useJustSaid(message: string | null): boolean {
  const [said, setSaid] = useState(false)
  useEffect(() => {
    setSaid(message !== null)
    if (message === null) return
    const timer = setTimeout(() => setSaid(false), PINNED_MS)
    return () => clearTimeout(timer)
  }, [message])
  return said
}

/** Focus was in a status bar that has just gone: the one that takes its place in the same render takes it. */
let focusHandedOn = false

/**
 * Keeps the keyboard's place where the bar's own buttons would lose it to the
 * page: an Undo that runs out of changes is disabled, and one that takes back
 * the selected event closes the sheet the bar was in. The status line, which
 * shows what was undone, has focus then. Returns the refs of the bar and its line.
 */
function useFocusKept(shown: boolean) {
  const bar = useRef<HTMLDivElement>(null)
  const line = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    if (!shown) return
    const own = bar.current
    if (focusHandedOn) line.current?.focus()
    focusHandedOn = false
    return () => {
      if (!own?.contains(document.activeElement)) return
      focusHandedOn = true
      // None took its place: a later bar is not to take the focus from elsewhere.
      queueMicrotask(() => (focusHandedOn = false))
    }
  }, [shown])
  useLayoutEffect(() => {
    const at = document.activeElement
    if (at instanceof HTMLButtonElement && at.disabled && bar.current?.contains(at)) line.current?.focus()
  })
  return { bar, line }
}

/**
 * The latest change to the graph, with undo and redo: what says a save was
 * kept. The line is said by the history itself (useEditHistory), so it is no
 * live region of its own: it would be read again each time it is mounted.
 *
 * On a phone its place under the canvas is below the fold or behind the tab
 * bar, and it is the only Undo there. So there each new line is first pinned to
 * the edge of the screen it is nearest to, clear of the bars and the notices.
 * In the inspector's sheet (`inSheet`) it is the first thing instead, and the
 * sheet scrolls to it: pinned there, it lay over the sheet's own buttons.
 */
export function EditStatusBar({ history, className = '', inSheet = false }: { history: EditHistory; className?: string; inSheet?: boolean }) {
  // ⌘Z on Apple platforms, Ctrl+Z elsewhere (the handler accepts both).
  const keys = useMemo(() => editShortcutLabels(), [])
  const message = history.lastMessage
  const { bar, line } = useFocusKept(message !== null)
  const pinned = useJustSaid(message) && !inSheet
  const before = useRef(message)
  useLayoutEffect(() => {
    if (before.current === message) return
    before.current = message
    const sheet = inSheet && message !== null ? bar.current?.parentElement : null
    if (sheet) sheet.scrollTop = 0
  }, [message, inSheet, bar])
  if (!message) return null
  return (
    <div ref={bar} className={`flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border border-line bg-subtle px-3 py-1.5 text-xs text-ink-secondary ${pinned ? PINNED : ''} ${className}`}>
      {/* On a phone the line takes a row of its own, above the buttons. */}
      <span
        ref={line}
        // A name of its own, so that focus landing here does not read the line
        // the history has just said a second time.
        role="group"
        aria-label="Latest change"
        data-testid="edit-status"
        tabIndex={-1}
        className="min-w-0 basis-full rounded-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-selected [overflow-wrap:anywhere] sm:flex-1 sm:basis-0"
      >
        {message.charAt(0).toUpperCase() + message.slice(1)}
      </span>
      <div className="flex items-center gap-1.5">
        <button type="button" onClick={() => void history.undo()} disabled={!history.canUndo} aria-keyshortcuts="Control+Z Meta+Z" {...gated(history.undoAccess)} className={BUTTON}>
          Undo
          <kbd className={KEY}>{keys.undo}</kbd>
        </button>
        <button
          type="button"
          onClick={() => void history.redo()}
          disabled={!history.canRedo}
          aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z Control+Y"
          {...gated(history.redoAccess)}
          className={BUTTON}
        >
          Redo
          <kbd className={KEY}>{keys.redo}</kbd>
        </button>
      </div>
    </div>
  )
}
