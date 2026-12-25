import { useId, useState } from 'react'
import { DEMO_STATE_KEY, REPO_URL } from './flag'

/**
 * The strip above the app in the GitHub Pages demo: what to try first, how
 * long an edit lasts, and how to start over or get the real thing. In normal flow
 * above the sticky header, so it scrolls away and never covers the app. On a
 * narrow screen what it cannot do is folded away, or it would push the
 * timeline's axis below the fold.
 */
export function DemoBanner() {
  const [limitsOpen, setLimitsOpen] = useState(false)
  const limitsId = useId()
  // Back to a fresh visit, as the landing page's link opens it: on the branch.
  const startOver = () => {
    try {
      sessionStorage.removeItem(DEMO_STATE_KEY)
      localStorage.removeItem('active_graph_id')
    } catch {
      // Nothing stored, so there is nothing to clear.
    }
    window.location.assign(`${window.location.pathname}?start=branch`)
  }

  return (
    <div
      role="region"
      aria-label="About this demo"
      className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-line bg-subtle px-4 py-2 text-sm text-ink-secondary sm:px-6"
    >
      <p className="m-0 min-w-0 basis-full sm:basis-0 sm:flex-1">
        <span className="font-semibold text-ink">Demo.</span> Select an event to trace what it caused, open{' '}
        <span className="font-medium text-ink">Compare branches</span>, or fork the history yourself with{' '}
        <span className="font-medium text-ink">Branch or copy</span> in the Graph menu.
        <span id={limitsId} className={limitsOpen ? undefined : 'hidden lg:inline'}>
          {' '}
          It all runs in your browser and lasts until you close the tab. Only in your own copy: bringing in history,
          generating, new graphs, copies, exporting, merging, simulating, checking and restoring versions.
        </span>
      </p>
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={startOver}
          className="rounded-md border border-line bg-card px-3 py-1 font-medium text-ink hover:bg-canvas focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
        >
          Start over
        </button>
        <a
          href={REPO_URL}
          className="inline-flex items-center font-medium text-baseline underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
        >
          Run it yourself
        </a>
        <button
          type="button"
          aria-expanded={limitsOpen}
          aria-controls={limitsId}
          onClick={() => setLimitsOpen((open) => !open)}
          className="py-1 font-medium text-baseline underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-selected lg:hidden"
        >
          What it can’t do
        </button>
      </div>
    </div>
  )
}
