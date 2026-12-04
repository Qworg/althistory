import { useEffect } from 'react'
import { BrowserRouter, HashRouter } from 'react-router'
import { DEMO_MODE } from '@/demo/flag'
import { MainLayout } from '@/components/layout/MainLayout'
import { AppRoutes } from '@/components/routing/AppRoutes'
import { preloadViews } from '@/components/routing/viewChunks'
import { ErrorBoundary } from '@/components/notifications/ErrorBoundary'
import { NotificationCenter } from '@/components/notifications/NotificationCenter'
import { useStoreInitialization } from '@/hooks/useStoreInitialization'

// The demo is static files on GitHub Pages, which cannot answer /timeline or
// /causal-graph with the app; hash URLs keep every view on index.html.
const Router = DEMO_MODE ? HashRouter : BrowserRouter

function App() {
  // Load persisted preferences/session data and keep them in sync with storage.
  useStoreInitialization()

  // The views are loaded on demand (#103); fetch the rest once the browser
  // is idle after the first one, so switching stays instant and works offline.
  useEffect(() => {
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(preloadViews, { timeout: 5000 })
      return () => window.cancelIdleCallback(id)
    }
    const id = window.setTimeout(preloadViews, 2000)
    return () => window.clearTimeout(id)
  }, [])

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
    </Router>
  )
}

export default App
