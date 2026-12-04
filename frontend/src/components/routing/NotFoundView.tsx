import { Link, useLocation } from 'react-router'

/**
 * An address the app has no view for (a mistyped or outdated link). Says so,
 * and offers the way back, instead of leaving the main area empty.
 */
export function NotFoundView() {
  const { pathname } = useLocation()
  return (
    <section
      aria-labelledby="not-found-heading"
      className="mx-auto max-w-xl rounded-lg border border-line bg-card p-6 shadow-sm"
    >
      <h2 id="not-found-heading" className="font-display text-2xl font-semibold text-ink">
        There is no page here
      </h2>
      <p className="mt-1 text-sm text-ink-secondary text-pretty">
        Nothing in althistory lives at <span className="font-mono-code break-all text-ink">{pathname}</span>. The
        link may be mistyped, or from an older version of the app.
      </p>
      <Link
        to="/timeline"
        className="mt-5 inline-flex items-center rounded-md bg-baseline px-4 py-2 text-sm font-medium text-on-accent hover:bg-baseline/90 focus-visible:outline-2 focus-visible:outline-offset-2"
      >
        Go to the timeline
      </Link>
    </section>
  )
}
