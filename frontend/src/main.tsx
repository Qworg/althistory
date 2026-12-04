// First: in the demo build this points axios at the in-browser server, and it
// must run before the API client creates its axios instance.
import './demo/install'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryProvider } from './components/providers/QueryProvider'
import { queryClient } from './components/providers/queryClient'
import App from './App.tsx'
import { discardDemoQueue, startOfflineSync } from './offline/offlineSync'
import { registerServiceWorker } from './offline/registerServiceWorker'
import { installChunkReload } from './utils/chunkReload'
import { DEMO_MODE } from './demo/flag'
import { DemoBanner } from './demo/DemoBanner'
import { installDiagnostics } from './components/feedback/diagnostics'
import { FEEDBACK_BUILT_IN } from './components/feedback/availability'
// Self-hosted typefaces (latin subset, font-display: swap). Only the weights
// the type scale in index.css uses; add a weight here before using it.
import '@fontsource/ibm-plex-sans/latin-400.css'
import '@fontsource/ibm-plex-sans/latin-500.css'
import '@fontsource/ibm-plex-sans/latin-600.css'
import '@fontsource/ibm-plex-mono/latin-400.css'
import '@fontsource/ibm-plex-mono/latin-500.css'
import '@fontsource/newsreader/latin-500.css'
import '@fontsource/newsreader/latin-600.css'
import './index.css'

// Mirror connectivity into the store, replay queued writes on reconnect, and
// register the app-shell service worker. See src/offline/README.md for the
// scope and limits of the offline subsystem. The query client is refreshed
// after a pass that sent something, so replayed writes show at once. Not in
// the demo: its API answers in the browser whatever the connection, so there
// is nothing to queue, and a replay would only reach GitHub Pages.
if (DEMO_MODE) discardDemoQueue()
else startOfflineSync({ queryClient })
// The demo is served from a sub-path of GitHub Pages; a worker registered at
// the site root would be out of scope, and there is no app shell to cache.
if (!DEMO_MODE) registerServiceWorker()
// A tab open across a deploy reloads (once) for a chunk the deploy removed.
installChunkReload()

// What went wrong recently, for a feedback report (issue #49), unless this
// build left feedback out.
if (FEEDBACK_BUILT_IN) installDiagnostics()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {DEMO_MODE && <DemoBanner />}
    <QueryProvider>
      <App />
    </QueryProvider>
  </StrictMode>,
)
