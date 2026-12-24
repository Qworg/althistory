import { useEffect } from 'react'
import { announce, useAnnouncements } from './announcer'

/**
 * The app's one polite live region for results (see announcer.ts). It is always
 * in the page, since a region added together with its text is often not read,
 * and each line is its own element, so a new one is read alone.
 */
export function Announcer() {
  const lines = useAnnouncements()
  return (
    <div role="status" aria-live="polite" aria-atomic="false" data-testid="announcer" className="sr-only">
      {lines.map((line) => (
        <p key={line.id}>{line.text}</p>
      ))}
    </div>
  )
}

/**
 * Says a notice when it appears. It is no live region itself: a region put on
 * the page with its text in it is often not read, and one inside another is
 * read twice.
 */
export function SayOnce({ text }: { text: string }) {
  useEffect(() => announce(text), [text])
  return null
}
