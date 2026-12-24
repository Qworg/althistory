/** Said in an edit form that shows an edit made offline, which the server does not have yet. */
export function QueuedEditNotice({ what, waiting }: { what: 'event' | 'arc'; waiting: boolean }) {
  if (!waiting) return null
  return (
    <p
      role="status"
      data-testid="queued-edit-notice"
      className="mb-4 rounded-md border border-line border-l-4 border-l-warning bg-subtle px-3 py-2 text-sm text-ink"
    >
      The form shows your changes to this {what}, which are saved on this device and not sent yet.
    </p>
  )
}
