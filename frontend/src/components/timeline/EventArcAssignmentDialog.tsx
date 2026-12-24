import { Portal } from '@/components/ui/Portal'
import { useDialog } from '@/components/modals/useDialog'
import { GraphChangedNotice } from '@/components/modals/GraphChangedNotice'
import { DialogNotices } from '@/components/modals/DialogNotices'
import { EventArcAssignment, type EventArcAssignmentProps } from './EventArcAssignment'

/**
 * Arc assignment for one event, as a modal dialog: focus moves in and back to
 * the opener, Tab stays inside, and Escape closes it. EventArcAssignment draws
 * its own surface; this is only the dialog around it. Rendered only while
 * open (an `aria-modal` element left mounted would mute the app's shortcuts).
 */
export function EventArcAssignmentDialog({
  graphId,
  ...props
}: Omit<EventArcAssignmentProps, 'className'> & { graphId?: string | null }) {
  const dialogRef = useDialog(true, props.onCancel)
  return (
    <Portal>
      <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/50 p-4">
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-label="Assign Event to Arc"
          tabIndex={-1}
          className="w-full max-w-md outline-none"
        >
          <GraphChangedNotice graphId={graphId} className="mb-2" />
          <DialogNotices className="mb-2 rounded-lg bg-card p-2" />
          <EventArcAssignment {...props} className="w-full shadow-xl" />
        </div>
      </div>
    </Portal>
  )
}

export default EventArcAssignmentDialog
