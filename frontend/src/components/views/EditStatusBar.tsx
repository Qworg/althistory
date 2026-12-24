import { useMemo } from 'react'
import { gated } from '@/hooks/useKeyAccess'
import type { EditHistory } from '@/hooks/useEditHistory'
import { editShortcutLabels } from '@/utils/platform'

const BUTTON =
  'inline-flex items-center gap-1.5 rounded-md border border-line bg-card px-2 py-0.5 font-medium text-ink-secondary hover:bg-subtle hover:text-ink disabled:cursor-not-allowed disabled:opacity-50'
/** A touch screen has no such keys. */
const KEY = 'font-mono-code text-xs text-ink-muted [@media(pointer:coarse)]:hidden'

/**
 * The latest change to the graph, with undo and redo: what says a save was
 * kept. role="status" so the outcome of a drag, a save, an undo or a redo is
 * announced, not only drawn.
 */
export function EditStatusBar({ history, className = '' }: { history: EditHistory; className?: string }) {
  // ⌘Z on Apple platforms, Ctrl+Z elsewhere (the handler accepts both).
  const keys = useMemo(() => editShortcutLabels(), [])
  const message = history.lastMessage
  if (!message) return null
  return (
    <div className={`flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border border-line bg-subtle px-3 py-1.5 text-xs text-ink-secondary ${className}`}>
      {/* On a phone the line takes a row of its own, above the buttons. */}
      <span role="status" aria-live="polite" className="min-w-0 basis-full [overflow-wrap:anywhere] sm:flex-1 sm:basis-0">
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
