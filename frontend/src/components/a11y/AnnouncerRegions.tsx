import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { announce, useAnnouncements, useAnnouncingDialogs, type Announcement } from './announcer'

function Regions({ lines, testId, role }: { lines: readonly Announcement[]; testId: string; role?: 'status' }) {
  const say = (urgent: boolean) => lines.filter((line) => line.urgent === urgent).map((line) => <p key={line.id}>{line.text}</p>)
  return (
    <>
      <div role={role} aria-live="polite" aria-atomic="false" data-testid={testId} className="sr-only">
        {say(false)}
      </div>
      <div aria-live="assertive" aria-atomic="false" data-testid={`${testId}-urgent`} className="sr-only">
        {say(true)}
      </div>
    </>
  )
}

/**
 * The app's live regions for results and notices (see announcer.ts): a polite
 * and an urgent one on the page, and the same in each open dialog. They are
 * there before there is anything to say, since a region added together with its
 * text is often not read, and each line is its own element, so a new one is
 * read alone.
 */
export function Announcer() {
  const lines = useAnnouncements()
  const dialogs = useAnnouncingDialogs()
  return (
    <>
      <Regions testId="announcer" role="status" lines={lines.filter((line) => line.inside === null)} />
      {dialogs.map((dialog, index) =>
        createPortal(<Regions testId="announcer-dialog" lines={lines.filter((line) => line.inside === dialog)} />, dialog, String(index))
      )}
    </>
  )
}

/**
 * Says a notice when it appears. It is no live region itself: a region put on
 * the page with its text in it is often not read, and one inside another is
 * read twice.
 */
export function SayOnce({ text, urgent = false }: { text: string; urgent?: boolean }) {
  useEffect(() => announce(text, { urgent }), [text, urgent])
  return null
}
