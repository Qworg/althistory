import { useId, useState, useRef, useEffect, useLayoutEffect, Suspense } from 'react'
import { useGlobalStore } from '@/stores/globalStore'
import { useShallow } from 'zustand/react/shallow'
import { useBrowserKeyStore } from '@/stores/browserKeyStore'
import { gated, useKeyAccess } from '@/hooks/useKeyAccess'
import { useHelpStore } from '@/components/help/helpStore'
import type { LayoutMode, UserPreferences } from '@/types'
import { useSystemAsksForContrast } from '@/hooks/useMediaQuery'
import { DEMO_MODE, NOT_IN_DEMO_TITLE } from '@/demo/flag'
import { lazyChunk } from '@/utils/lazyChunk'
import { ChunkLoadBoundary } from '@/components/notifications/ChunkLoadBoundary'

// Its own chunk, fetched when the dialog is first opened (#103).
const ApiKeyDashboard = lazyChunk(() => import('@/components/api-keys/ApiKeyDashboard'), (m) => m.ApiKeyDashboard)

interface UserProfileMenuProps {
  variant?: 'header' | 'sidebar'
  /** Sidebar variant only: icon-only trigger for the collapsed icon rail. */
  compact?: boolean
  /** Header variant only: a 44px trigger for the phone layout. */
  touch?: boolean
}

interface SwitchItemProps {
  label: string
  note?: string
  checked: boolean
  /** Shown, and not to be changed here. */
  disabled?: boolean
  onToggle: () => void
}

/** A checkable menu item drawn as a switch: in a menu, an on/off setting is
 * menuitemcheckbox + aria-checked, not a menuitem reading "OFF". */
function SwitchItem({ label, note, checked, disabled = false, onToggle }: SwitchItemProps) {
  const noteId = useId()
  return (
    <button
      type="button"
      onClick={disabled ? undefined : onToggle}
      role="menuitemcheckbox"
      aria-checked={checked}
      aria-disabled={disabled || undefined}
      aria-label={label}
      aria-describedby={note ? noteId : undefined}
      className={`w-full flex items-center justify-between gap-3 px-3 py-2 text-left text-sm rounded-md border border-line bg-card text-ink transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-selected ${disabled ? 'cursor-default' : 'hover:bg-subtle'}`}
    >
      <span>
        {label}
        {note && <span id={noteId} className="block text-xs text-ink-muted">{note}</span>}
      </span>
      <span
        aria-hidden="true"
        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
          checked ? 'border-selected bg-selected' : 'border-ink-muted bg-subtle'
        }`}
      >
        <span
          data-switch-thumb
          className={`absolute h-3.5 w-3.5 rounded-full transition-transform ${
            checked ? 'translate-x-[1.125rem] bg-on-accent' : 'translate-x-0.5 bg-ink-muted'
          }`}
        />
      </span>
    </button>
  )
}

/** The other layout was chosen in a menu that has just gone with its place: the one drawn in the new place takes the focus. */
let focusHandedOn = false

export function UserProfileMenu({ variant = 'header', compact = false, touch = false }: UserProfileMenuProps) {
  const [isOpen, setIsOpen] = useState(false)
  const [showApiKeys, setShowApiKeys] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const labelId = useId()
  const { userPreferences, setUserPreferences } = useGlobalStore(useShallow((state) => ({ userPreferences: state.userPreferences, setUserPreferences: state.setUserPreferences })))
  const openHelp = useHelpStore((state) => state.openHelp)
  const managing = useKeyAccess('admin')
  const setKeyDialogOpen = useBrowserKeyStore((state) => state.setDialogOpen)

  const { layoutMode, theme } = userPreferences

  // Close menu on outside click
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setIsOpen(false)
      }
    }

    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside)
      return () => document.removeEventListener('mousedown', handleClickOutside)
    }
  }, [isOpen])

  // Escape closes the menu, and that alone: in the capture phase and marked
  // handled, so the view's own Escape does not clear the selection as well.
  useEffect(() => {
    if (!isOpen) return
    function handleEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      triggerRef.current?.focus()
      setIsOpen(false)
    }
    document.addEventListener('keydown', handleEscape, true)
    return () => document.removeEventListener('keydown', handleEscape, true)
  }, [isOpen])

  useLayoutEffect(() => {
    if (focusHandedOn) triggerRef.current?.focus()
    focusHandedOn = false
  }, [])

  // An item that opens a dialog goes away with the menu. Its focus goes to the
  // menu's button first, which is then where the dialog gives it back.
  const leaveFor = (open: () => void) => {
    triggerRef.current?.focus()
    setIsOpen(false)
    open()
  }

  const handleLayoutChange = (newLayout: LayoutMode) => {
    if (newLayout === layoutMode) return
    focusHandedOn = true
    setUserPreferences({ layoutMode: newLayout })
    // Where the menu stays (a phone has one layout), it keeps the focus itself.
    setTimeout(() => (focusHandedOn = false), 0)
  }

  const handleThemeChange = (newTheme: 'light' | 'dark' | 'system') => {
    setUserPreferences({ theme: newTheme })
  }

  // The system's own request wins: the app cannot be asked for less than that.
  const systemContrast = useSystemAsksForContrast()
  const { highContrast = false, reducedMotion = false, screenReaderOptimized = false, singleKeyShortcuts = true } = userPreferences.accessibility ?? {}

  const setAccessibility = (change: Partial<UserPreferences['accessibility']>) => {
    setUserPreferences({ accessibility: { highContrast, reducedMotion, screenReaderOptimized, singleKeyShortcuts, ...change } })
  }

  const isSidebarVariant = variant === 'sidebar'
  // The collapsed rail is too narrow for the label, so only the icon shows.
  const isRail = isSidebarVariant && compact

  // Dropdown position classes based on variant
  const dropdownPositionClasses = isSidebarVariant
    ? 'bottom-full left-0 mb-2' // Opens upward for sidebar
    : 'top-full right-0 mt-2' // Opens downward for header

  return (
    <div ref={menuRef} className={`relative ${isSidebarVariant ? 'w-full' : ''}`}>
      {/* Trigger button */}
      <button
        ref={triggerRef}
        onClick={() => setIsOpen(!isOpen)}
        className={`
          ${isRail
            ? 'w-full flex items-center justify-center p-2 rounded-lg text-ink-secondary hover:text-ink hover:bg-subtle transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-selected'
            : isSidebarVariant
            ? 'w-full flex items-center gap-2.5 px-2 py-1.5 rounded-lg text-left text-ink-secondary hover:text-ink hover:bg-subtle transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-selected'
            : `${touch ? 'inline-flex h-11 w-11 items-center justify-center' : 'p-2'} rounded-md text-ink-muted hover:text-ink hover:bg-subtle focus:outline-none focus:ring-2 focus:ring-selected`
          }
        `}
        aria-expanded={isOpen}
        aria-haspopup="true"
        aria-label="Settings"
        title={isRail ? 'Settings' : undefined}
      >
        {/* Sliders: this menu holds preferences, and there is no account to
            show (it was labelled "User" over a person icon, with no user). */}
        <svg className="h-5 w-5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h9m4 0h3M4 12h3m4 0h9M4 18h11m4 0h1" />
          <circle cx="15" cy="6" r="2" />
          <circle cx="9" cy="12" r="2" />
          <circle cx="17" cy="18" r="2" />
        </svg>
        {isSidebarVariant && !isRail && (
          <span className="flex-1 min-w-0 truncate text-sm font-medium">Settings</span>
        )}
        {isSidebarVariant && !isRail && (
          <svg
            className={`h-4 w-4 text-ink-muted transition-transform ${isOpen ? 'rotate-180' : ''}`}
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            aria-hidden="true"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 15l7-7 7 7" />
          </svg>
        )}
      </button>

      {/* Dropdown menu */}
      {isOpen && (
        <div
          data-overlay-open
          className={`
            absolute ${dropdownPositionClasses} z-50
            ${isSidebarVariant && !isRail ? 'w-full' : 'w-64'}
            bg-card rounded-lg shadow-lg border border-line
            overflow-hidden
          `}
          role="menu"
          aria-orientation="vertical"
        >
          {/* User header */}
          <div className="px-4 py-3 border-b border-line bg-subtle">
            <p className="text-sm font-medium text-ink">Settings</p>
            <p className="text-xs text-ink-muted">Theme, layout, contrast and shortcuts, saved in this browser</p>
          </div>

          {/* Settings sections */}
          <div className="p-4 space-y-4">
            {/* Layout toggle */}
            <div>
              <p id={`${labelId}-layout`} className="block text-xs font-medium text-ink-muted uppercase tracking-wider mb-2">
                Layout
              </p>
              <div className="flex gap-2" role="group" aria-labelledby={`${labelId}-layout`}>
                <button
                  onClick={() => handleLayoutChange('sidebar')}
                  className={`
                    flex-1 px-3 py-2 text-sm rounded-md border transition-colors
                    ${layoutMode === 'sidebar'
                      ? 'bg-blue-50 border-selected text-blue-700 dark:bg-blue-500/15 dark:border-blue-400 dark:text-blue-200'
                      : 'bg-card border-line text-ink-secondary hover:bg-subtle'
                    }
                  `}
                  role="menuitemradio"
                  aria-checked={layoutMode === 'sidebar'}
                >
                  Sidebar
                </button>
                <button
                  onClick={() => handleLayoutChange('topbar')}
                  className={`
                    flex-1 px-3 py-2 text-sm rounded-md border transition-colors
                    ${layoutMode === 'topbar'
                      ? 'bg-blue-50 border-selected text-blue-700 dark:bg-blue-500/15 dark:border-blue-400 dark:text-blue-200'
                      : 'bg-card border-line text-ink-secondary hover:bg-subtle'
                    }
                  `}
                  role="menuitemradio"
                  aria-checked={layoutMode === 'topbar'}
                >
                  Top Bar
                </button>
              </div>
            </div>

            {/* Theme toggle */}
            <div>
              <p id={`${labelId}-theme`} className="block text-xs font-medium text-ink-muted uppercase tracking-wider mb-2">
                Theme
              </p>
              <div className="flex gap-2" role="group" aria-labelledby={`${labelId}-theme`}>
                <button
                  onClick={() => handleThemeChange('light')}
                  className={`
                    flex-1 px-2 py-1.5 text-xs rounded-md border transition-colors
                    ${theme === 'light'
                      ? 'bg-blue-50 border-selected text-blue-700 dark:bg-blue-500/15 dark:border-blue-400 dark:text-blue-200'
                      : 'bg-card border-line text-ink-secondary hover:bg-subtle'
                    }
                  `}
                  role="menuitemradio"
                  aria-checked={theme === 'light'}
                >
                  Light
                </button>
                <button
                  onClick={() => handleThemeChange('dark')}
                  className={`
                    flex-1 px-2 py-1.5 text-xs rounded-md border transition-colors
                    ${theme === 'dark'
                      ? 'bg-blue-50 border-selected text-blue-700 dark:bg-blue-500/15 dark:border-blue-400 dark:text-blue-200'
                      : 'bg-card border-line text-ink-secondary hover:bg-subtle'
                    }
                  `}
                  role="menuitemradio"
                  aria-checked={theme === 'dark'}
                >
                  Dark
                </button>
                <button
                  onClick={() => handleThemeChange('system')}
                  className={`
                    flex-1 px-2 py-1.5 text-xs rounded-md border transition-colors
                    ${theme === 'system'
                      ? 'bg-blue-50 border-selected text-blue-700 dark:bg-blue-500/15 dark:border-blue-400 dark:text-blue-200'
                      : 'bg-card border-line text-ink-secondary hover:bg-subtle'
                    }
                  `}
                  role="menuitemradio"
                  aria-checked={theme === 'system'}
                >
                  System
                </button>
              </div>
            </div>

            {/* Accessibility toggle */}
            <div>
              <p id={`${labelId}-accessibility`} className="block text-xs font-medium text-ink-muted uppercase tracking-wider mb-2">
                Accessibility
              </p>
              <div className="space-y-2" role="group" aria-labelledby={`${labelId}-accessibility`}>
                <SwitchItem
                  label="High contrast"
                  note={systemContrast ? 'On: your system asks for it' : undefined}
                  checked={systemContrast || highContrast}
                  disabled={systemContrast}
                  onToggle={() => setAccessibility({ highContrast: !highContrast })}
                />
                <SwitchItem
                  label="Single-key shortcuts"
                  note="E, F, Shift+R, ? and the like"
                  checked={singleKeyShortcuts}
                  onToggle={() => setAccessibility({ singleKeyShortcuts: !singleKeyShortcuts })}
                />
              </div>
            </div>
          </div>

          {/* Footer actions */}
          <div className="px-4 py-3 border-t border-line bg-subtle space-y-1">
            {/* The in-browser demo has no server, so no key. */}
            {!DEMO_MODE && (
              <button
                className="w-full text-left text-sm text-ink-secondary hover:text-ink transition-colors"
                role="menuitem"
                onClick={() => leaveFor(() => setKeyDialogOpen(true))}
              >
                This browser’s key
              </button>
            )}
            {/* Req 20: admin-only key management lives with the other account
                settings rather than in the graph-scoped view chrome. */}
            <button
              className="w-full text-left text-sm text-ink-secondary hover:text-ink transition-colors"
              role="menuitem"
              onClick={() => leaveFor(() => setShowApiKeys(true))}
              {...gated(managing)}
            >
              API Keys
              {!managing.allowed && (
                <span className="block text-xs text-ink-muted">{DEMO_MODE ? NOT_IN_DEMO_TITLE : 'Needs a key with Admin'}</span>
              )}
            </button>
            <button
              className="w-full flex items-center justify-between text-left text-sm text-ink-secondary hover:text-ink transition-colors"
              role="menuitem"
              onClick={() => leaveFor(() => openHelp())}
            >
              <span>Help &amp; keyboard shortcuts</span>
              {singleKeyShortcuts && <kbd className="font-mono-code text-xs text-ink-muted" aria-hidden="true">?</kbd>}
            </button>
          </div>
        </div>
      )}

      {showApiKeys && (
        <ChunkLoadBoundary what="the API keys" placement="floating" onClose={() => setShowApiKeys(false)}>
          <Suspense fallback={null}>
            <ApiKeyDashboard isOpen onClose={() => setShowApiKeys(false)} />
          </Suspense>
        </ChunkLoadBoundary>
      )}
    </div>
  )
}
