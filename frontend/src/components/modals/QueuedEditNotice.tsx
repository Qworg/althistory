/**
 * Said in an edit form that shows edits made offline: that they wait to be
 * sent, or that they never will be (`lost`), so that the form has them unsaved.
 */
export function QueuedEditNotice({ what, waiting, lost }: { what: 'event' | 'arc'; waiting: boolean; lost: boolean }) {
  if (!waiting && !lost) return null
  return (
    <p
      role="status"
      data-testid="queued-edit-notice"
      className="mb-4 rounded-md border border-line border-l-4 border-l-warning bg-subtle px-3 py-2 text-sm text-ink"
    >
      {lost
        ? `Changes you made to this ${what} offline were not saved. The form still shows them: save to send them again.`
        : `The form shows your changes to this ${what}, which are saved on this device and not sent yet.`}
    </p>
  )
}
