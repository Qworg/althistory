import { useEffect, useRef } from 'react'
import { announce } from '@/components/a11y/announcer'
import type { LiveNotice } from '@/stores/liveChangesStore'

/** While changes keep coming, they are said together this often. */
export const GATHER_MS = 10_000

/**
 * Says the notices of other writers' changes: the first at once, and what
 * comes within a while after it together, as how many there were and the
 * latest. An agent at work changes something every second, and each line said
 * on its own left no room to hear anything else. A warning is said at once.
 */
export function useSayGathered(notices: readonly LiveNotice[]): void {
  const said = useRef(new Map<string, string>())
  const waiting = useRef<string[]>([])
  const lastAt = useRef(-Infinity)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    const say = () => {
      timer.current = undefined
      const lines = waiting.current
      waiting.current = []
      const latest = lines[lines.length - 1]
      if (latest === undefined) return
      lastAt.current = Date.now()
      announce(lines.length === 1 ? latest : `${lines.length} more changes. The latest: ${latest}`)
    }
    const present = new Map(notices.map((notice) => [notice.id, notice.message]))
    for (const notice of notices) {
      if (said.current.get(notice.id) === notice.message) continue
      if (notice.warning) announce(notice.message)
      else waiting.current.push(notice.message)
    }
    said.current = present
    if (waiting.current.length === 0 || timer.current !== undefined) return
    const wait = lastAt.current + GATHER_MS - Date.now()
    if (wait > 0) timer.current = setTimeout(say, wait)
    else {
      // What came together after a pause is one thing told in a line or two.
      for (const line of waiting.current.splice(0)) announce(line)
      lastAt.current = Date.now()
    }
  }, [notices])

  useEffect(() => () => clearTimeout(timer.current), [])
}
