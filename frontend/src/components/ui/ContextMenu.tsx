import { Fragment, useEffect, useId, useLayoutEffect, useRef, useCallback } from 'react'
import { focusedOpener, restoreFocus } from '@/components/modals/useDialog'

export interface ContextMenuItem {
  id: string
  label: string
  onClick: () => void
  disabled?: boolean
  /** Why it is disabled, shown once at the foot of the menu. */
  reason?: string
  danger?: boolean
}

export interface ContextMenuProps {
  isOpen: boolean
  position: { x: number; y: number }
  items: ContextMenuItem[]
  onClose: () => void
  /**
   * What the menu acts on ("Babbage completes the full design…"), shown at
   * its top: at a cluster of overlapping marks the menu otherwise did not say
   * which one it was for.
   */
  title?: string
}

export function ContextMenu({ isOpen, position, items, onClose, title }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null)
  const reasonsId = useId()

  // Focus moves into the menu when it opens (its first enabled item), so the
  // arrow keys work at once rather than after a click inside it, and goes
  // back to where it was when the menu closes.
  useEffect(() => {
    if (!isOpen) return
    // An SVG mark (Shift+F10 on the timeline) counts: it is what opened it.
    const opener = focusedOpener()
    const first = menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')
    ;(first ?? menuRef.current)?.focus()
    return () => {
      restoreFocus(opener)
    }
  }, [isOpen])

  // Handle click outside
  useEffect(() => {
    if (!isOpen) return

    const handleClickOutside = (e: MouseEvent | TouchEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose()
      }
    }

    // Escape closes the menu and nothing else: marked handled, in the capture
    // phase so it is marked before the view's own Escape (which clears the
    // selection, and stands aside for a handled key) sees it.
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }

    // Use capture to catch events before they bubble
    document.addEventListener('mousedown', handleClickOutside, true)
    document.addEventListener('touchstart', handleClickOutside, true)
    document.addEventListener('keydown', handleEscape, true)

    return () => {
      document.removeEventListener('mousedown', handleClickOutside, true)
      document.removeEventListener('touchstart', handleClickOutside, true)
      document.removeEventListener('keydown', handleEscape, true)
    }
  }, [isOpen, onClose])

  // Keep the menu inside the viewport. The menu has to be in the DOM to be
  // measured, so this runs after it mounts and before the browser paints;
  // measuring during render read a null ref on first open, so the clamp never
  // ran and a menu opened near the right edge spilled off it.
  useLayoutEffect(() => {
    const menu = menuRef.current
    if (!isOpen || !menu) return
    const rect = menu.getBoundingClientRect()
    const x = Math.max(8, Math.min(position.x, window.innerWidth - rect.width - 8))
    const y = Math.max(8, Math.min(position.y, window.innerHeight - rect.height - 8))
    menu.style.left = `${x}px`
    menu.style.top = `${y}px`
  }, [isOpen, position.x, position.y, items.length])

  // Arrow keys move through the enabled items (wrapping), Home and End go to
  // the ends, Enter runs the focused item and Tab closes the menu.
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    const buttons = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])') ?? []
    )
    if (buttons.length === 0) return
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement)

    let next: number | null = null
    switch (e.key) {
      case 'ArrowDown':
        next = current < 0 ? 0 : (current + 1) % buttons.length
        break
      case 'ArrowUp':
        next = current < 0 ? buttons.length - 1 : (current - 1 + buttons.length) % buttons.length
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = buttons.length - 1
        break
      case 'Enter': {
        e.preventDefault()
        const enabledItems = items.filter(item => !item.disabled)
        const item = current >= 0 ? enabledItems[current] : undefined
        if (item) {
          item.onClick()
          onClose()
        }
        return
      }
      case 'Tab':
        e.preventDefault()
        onClose()
        return
      default:
        return
    }
    e.preventDefault()
    buttons[next]?.focus()
  }, [items, onClose])

  if (!isOpen) return null

  const reasons = [...new Set(items.flatMap((item) => (item.disabled && item.reason ? [item.reason] : [])))]

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={title ? `Actions for ${title}` : 'Context menu'}
      data-overlay-open
      className="fixed z-50 w-max min-w-[160px] max-w-[18rem] bg-card rounded-lg shadow-lg border border-line py-1 outline-none"
      style={{ left: position.x, top: position.y }}
      onKeyDown={handleKeyDown}
      tabIndex={-1}
      aria-describedby={reasons.length > 0 ? reasonsId : undefined}
    >
      {title && (
        <div aria-hidden="true" className="mb-1 truncate border-b border-line px-4 pb-1.5 pt-1 text-xs font-medium text-ink-muted" title={title}>
          {title}
        </div>
      )}
      {items.map((item, index) => (
        <Fragment key={item.id}>
          {/* A destructive item sits apart from the rest, so it is not one
              slip below "Branch from this event". */}
          {item.danger && index > 0 && !items[index - 1]?.danger && (
            <div role="separator" className="my-1 border-t border-line" />
          )}
          <button
              role="menuitem"
            disabled={item.disabled}
            onClick={() => {
              if (!item.disabled) {
                item.onClick()
                onClose()
              }
            }}
            className={`
              w-full px-4 py-2 text-left text-sm
              ${item.disabled
                ? 'text-ink-muted opacity-60 cursor-not-allowed'
                : item.danger
                  ? 'text-danger hover:bg-danger/10 focus:bg-danger/10'
                  : 'text-ink hover:bg-subtle focus:bg-subtle'
              }
              focus:outline-none transition-colors
            `}
            tabIndex={item.disabled ? -1 : 0}
            title={item.disabled ? item.reason : undefined}
          >
            {item.label}
          </button>
        </Fragment>
      ))}
      {reasons.length > 0 && (
        <div id={reasonsId} className="mt-1 space-y-1 border-t border-line px-4 pb-1 pt-1.5 text-xs text-ink-secondary">
          {reasons.map((reason) => (
            <p key={reason}>{reason}</p>
          ))}
        </div>
      )}
    </div>
  )
}
