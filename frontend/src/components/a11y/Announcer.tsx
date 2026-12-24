import { useAnnouncements } from './announcer'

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
