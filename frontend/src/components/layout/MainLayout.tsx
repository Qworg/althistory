import { ReactNode, useState, useEffect, useCallback, type MouseEvent } from 'react'
import { useLocation } from 'react-router'
import { Header } from './Header'
import { Sidebar } from './Sidebar'
import { MobileBottomBar } from './MobileBottomBar'
import { useViewStateManager } from '@/hooks/useViewStateManager'
import { useFilterAddress } from '@/hooks/useFilterAddress'
import { useKeepGraphEditHistory } from '@/hooks/useGraphEditHistory'
import { useViewShortcuts } from '@/hooks/useViewShortcuts'
import { useGlobalStore } from '@/stores/globalStore'
import { useShallow } from 'zustand/react/shallow'
import { ActiveFiltersBar, FilterPanelContainer } from '@/components/filters/FilterPanelContainer'
import { CopyCompletionNotifier } from '@/components/notifications/CopyCompletionNotifier'
import { LiveChangeNotices } from '@/components/notifications/LiveChangeNotices'
import { useLiveChanges } from '@/hooks/useLiveChanges'
import { HelpDialog } from '@/components/help/HelpDialog'
import { FeedbackHost } from '@/components/feedback/FeedbackHost'
import { FEEDBACK_BUILT_IN } from '@/components/feedback/buildFlag'
import { useHelpShortcut } from '@/components/help/useHelpShortcut'
import { useActiveGraphId, useActiveGraphReconciler } from '@/hooks/useGraphs'
import { ErrorBoundary } from '@/components/notifications/ErrorBoundary'
import { NoActiveGraph } from '@/components/graphs/NoActiveGraph'
import { ApiKeyRequired } from '@/components/graphs/ApiKeyRequired'
import { BrowserKeyDialog } from '@/components/api-keys/BrowserKeyDialog'
import { useBrowserKeySync } from '@/hooks/useBrowserKeySync'
import { useBrowserKeyStore } from '@/stores/browserKeyStore'
import { useSystemAsksForContrast } from '@/hooks/useMediaQuery'
import { useWorldCalendarSync } from '@/hooks/useWorldCalendar'
import { useDocumentTitle, viewNameForPath } from '@/hooks/useDocumentTitle'
import { useKeepPlace } from '@/components/a11y/useKeepPlace'
import { WorldCalendarBoundary } from './WorldCalendarBoundary'

interface MainLayoutProps {
  children: ReactNode
}

/** The main view region: the skip link's target. */
export const MAIN_VIEW_ID = 'main-view'

export function MainLayout({ children }: MainLayoutProps) {
  const [isMobile, setIsMobile] = useState(false)
  const { userPreferences, uiState } = useGlobalStore(useShallow((state) => ({ userPreferences: state.userPreferences, uiState: state.uiState })))
  const { layoutMode } = userPreferences

  // Initialize view state management
  useViewStateManager()
  // What can be undone outlives a switch between the views.
  useKeepGraphEditHistory()

  // Register global keyboard shortcuts for view switching (Shift+1/2/3, or Alt+1/2/3)
  useViewShortcuts()

  // `?` opens the help and reference dialog (mounted once, below)
  useHelpShortcut()

  // This tab's graph follows the server's active graph, unless the tab opened
  // its own (a key limited to some graphs); see useActiveGraphReconciler
  const { noActiveGraph, accessProblem, opened } = useActiveGraphReconciler()

  // What this browser's key may do. Refused while the app is in use, the key is
  // asked for over whatever is open, which keeps a half-filled form.
  useBrowserKeySync()
  const keyRefused = useBrowserKeyStore((state) => state.refused)
  const setKeyDialogOpen = useBrowserKeyStore((state) => state.setDialogOpen)
  useEffect(() => {
    if (keyRefused && opened) setKeyDialogOpen(true)
  }, [keyRefused, opened, setKeyDialogOpen])

  // A view that throws is caught here, inside the shell, so the header, the
  // graph switcher, the navigation and Feedback stay usable. The boundary is
  // keyed on the route and the graph: opening another view or graph starts
  // it afresh, which is how a user leaves a graph whose data breaks a view.
  const { pathname } = useLocation()
  const activeGraphId = useActiveGraphId()
  const viewBoundaryKey = `${pathname}|${activeGraphId ?? ''}`
  const viewName = viewNameForPath(pathname)
  useDocumentTitle(pathname)
  useKeepPlace(MAIN_VIEW_ID, viewBoundaryKey, viewName)

  // Dates are shown in the open graph's world calendar, when it has one
  useWorldCalendarSync()

  // The filters are in the address, and a link's filters apply as it opens.
  useFilterAddress()

  // Changes other writers make to the open graph (an agent working through MCP,
  // the command line, a generation job) appear as they are made
  useLiveChanges()

  // Sync high contrast to the root document element: the Settings switch, or
  // the system asking for it.
  const systemContrast = useSystemAsksForContrast()
  useEffect(() => {
    const highContrast = systemContrast || Boolean(userPreferences.accessibility?.highContrast)
    document.documentElement.classList.toggle('high-contrast', highContrast)
  }, [systemContrast, userPreferences.accessibility?.highContrast])

  // Sync theme preference ('light' | 'dark' | 'system') to the root document element
  // 'system' follows the OS live, so switching the OS appearance while the
  // app is open re-themes it without a reload.
  useEffect(() => {
    const theme = userPreferences.theme ?? 'system'
    const query =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null
    const apply = () => {
      const isDark = theme === 'dark' || (theme === 'system' && Boolean(query?.matches))
      document.documentElement.classList.toggle('dark', isDark)
    }
    apply()
    if (theme !== 'system' || !query || typeof query.addEventListener !== 'function') return
    query.addEventListener('change', apply)
    return () => query.removeEventListener('change', apply)
  }, [userPreferences.theme])

  // Handle responsive behavior
  useEffect(() => {
    const checkMobile = () => {
      const mobile = window.innerWidth < 1024 // lg breakpoint
      setIsMobile(mobile)
    }

    checkMobile()
    window.addEventListener('resize', checkMobile)
    return () => window.removeEventListener('resize', checkMobile)
  }, [])

  // No touch handler here: one on the document cancelled every horizontal
  // swipe on a phone, so nothing that scrolls sideways could. The page's own
  // sideways overflow is clipped in CSS instead (body, in index.css).

  // Show sidebar only on desktop in sidebar mode
  const showSidebar = !isMobile && layoutMode === 'sidebar'

  // The skip link moves focus itself rather than following the fragment, so
  // the router's URL is left alone and focus lands even where the browser
  // would only scroll.
  const skipToView = useCallback((event: MouseEvent<HTMLAnchorElement>) => {
    const main = document.getElementById(MAIN_VIEW_ID)
    if (!main) return
    event.preventDefault()
    main.focus()
    main.scrollIntoView?.({ block: 'start' })
  }, [])

  return (
    <div className="min-h-screen bg-canvas text-ink flex flex-col">
      {/* First in the tab order: past the header, the toolbar and the
          sidebar to the view. Hidden until it has focus. */}
      <a
        href={`#${MAIN_VIEW_ID}`}
        onClick={skipToView}
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-3 focus:z-[60] focus:rounded-md focus:border focus:border-line focus:bg-card focus:px-4 focus:py-2.5 focus:text-sm focus:font-medium focus:text-ink focus:shadow-lg focus:outline-none focus:ring-2 focus:ring-selected"
      >
        Skip to view
      </a>

      <Header isMobile={isMobile} layoutMode={layoutMode} />

      {/* overflow-clip, not overflow-hidden: a hidden overflow makes this row
          a scroll container, and the sidebar would stick inside it instead
          of under the header. */}
      <div className="flex flex-1 overflow-clip">
        {/* Right after its button in the tab order; drawn at the right (lg:order-last). */}
        {uiState.filterPanelOpen && <FilterPanelContainer />}

        {showSidebar && <Sidebar />}

        <main
          id={MAIN_VIEW_ID}
          className={`flex-1 min-w-0 overflow-x-clip focus:outline-none ${isMobile ? 'pb-[calc(3.5rem+var(--notices-h,0px))]' : ''}`}
          role="main"
          aria-label={viewName}
          tabIndex={-1}
        >
          <div className="h-full">
            <div className={`max-w-full mx-auto px-4 sm:px-6 lg:px-8 h-full ${isMobile ? 'py-4' : 'py-6'}`}>
              {/* A refused key comes first: without access, "no graph" and the
                  unscoped reads underneath would both be wrong. */}
              {accessProblem ? (
                <ApiKeyRequired problem={accessProblem} />
              ) : noActiveGraph ? (
                <NoActiveGraph />
              ) : (
                // Remounted when the world calendar changes, so every date in
                // the views is shown in the new one (WorldCalendarBoundary).
                <WorldCalendarBoundary>
                  <ActiveFiltersBar className="mb-4" />
                  <ErrorBoundary key={viewBoundaryKey} scope="view">
                    {children}
                  </ErrorBoundary>
                </WorldCalendarBoundary>
              )}
            </div>
          </div>
        </main>
      </div>

      {isMobile && <MobileBottomBar />}

      {/* The copy completion notice lives here so it outlives the modal that
          started the copy. */}
      <CopyCompletionNotifier />
      <LiveChangeNotices />

      {/* Help & reference (shortcuts + glossary): opened from the header, the
          user menu or `?`. */}
      <HelpDialog />

      {/* Which key this browser uses: opened from Settings, or when it is refused. */}
      <BrowserKeyDialog />

      {/* Feedback (issue #49): the dialog, Shift+I, and what a report says about the page. */}
      {FEEDBACK_BUILT_IN && <FeedbackHost />}
    </div>
  )
}
