import { useEffect, useState, type ReactNode } from 'react'

/** How long a wait is let pass without a further word. */
const PATIENCE_MS = 4000

/** Seconds since this was mounted. */
function useSecondsWaited(): number {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    const started = Date.now()
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000)
    return () => clearInterval(timer)
  }, [])
  return seconds
}

/** Beside a form that is being sent: nothing at first, and after a few seconds that it is still going on. */
export function StillWorking({ late }: { late?: ReactNode }) {
  const isLate = useSecondsWaited() * 1000 >= PATIENCE_MS
  return (
    <p role="status" className="text-sm text-ink-secondary">
      {isLate && <>Still working. {late}</>}
    </p>
  )
}

/**
 * Work on the server that is being waited for. After a few seconds it says
 * that it is still going on and for how long, so that a long wait does not
 * look like a page that is stuck.
 */
export function Waiting({ children, late }: {
  /** What is being done: "Checking what the merge would change…". */
  children: ReactNode
  /** What to say once it takes long, after "Still working.": how long it may take, or what to do meanwhile. */
  late?: ReactNode
}) {
  const seconds = useSecondsWaited()
  const isLate = seconds * 1000 >= PATIENCE_MS

  return (
    <div className="py-12 text-center text-ink-secondary">
      <div role="status">
        <p className="flex items-center justify-center gap-3">
          <svg className="h-5 w-5 shrink-0 animate-spin text-baseline" viewBox="0 0 24 24" aria-hidden="true">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" fill="none" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
          <span>{children}</span>
        </p>
        {isLate && <p className="mt-2">Still working. {late}</p>}
      </div>
      {/* Outside the live region: a screen reader is not read a clock. */}
      {isLate && (
        <p className="mt-1 text-ink-muted" aria-hidden="true">
          <span className="font-mono-code">{seconds}</span> seconds so far
        </p>
      )}
    </div>
  )
}
