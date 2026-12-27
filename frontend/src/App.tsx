import { BrowserRouter, HashRouter } from 'react-router'
import { DEMO_MODE } from '@/demo/flag'
import { MainLayout } from '@/components/layout/MainLayout'
import { AppRoutes } from '@/components/routing/AppRoutes'
import { ErrorBoundary } from '@/components/notifications/ErrorBoundary'
import { Announcer } from '@/components/a11y/AnnouncerRegions'
import { NotificationCenter } from '@/components/notifications/NotificationCenter'
import { useStoreInitialization } from '@/hooks/useStoreInitialization'

// The demo is static files on GitHub Pages, which cannot answer /timeline or
// /causal-graph with the app; hash URLs keep every view on index.html.
const Router = DEMO_MODE ? HashRouter : BrowserRouter

function App() {
  // Load persisted preferences/session data and keep them in sync with storage.
  useStoreInitialization()

  // The views are loaded on demand (#103), each when first opened. None is
  // imported ahead: Chromium keeps a failed import() for the life of the
  // page, so one that failed in the background would fail the view when
  // opened. Offline, the service worker has them all from its install.

  return (
    <Router>
      {/* The last resort: a view that throws is caught inside MainLayout,
          which keeps the shell (header, graph switcher, Feedback) usable. */}
      <ErrorBoundary>
        <MainLayout>
          <AppRoutes />
        </MainLayout>
      </ErrorBoundary>
      <NotificationCenter />
      <Announcer />
    </Router>
  )
}

export default App
