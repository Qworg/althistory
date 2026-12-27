import { useRef, type FormEvent } from 'react'
import { ModalBase } from '@/components/modals/ModalBase'
import { useDiscardGuard } from '@/components/modals/useDiscardGuard'
import { useUpdateGraph } from '@/hooks/useGraphs'
import { reportApiError } from '@/services/rateLimitNotice'
import type { Graph } from '@/types'
import { firstPosition } from './firstPosition'
import { useCalendarDraft } from './useCalendarDraft'
import { useCalendarQuestion } from './useCalendarQuestion'
import { WorldCalendarFields } from './WorldCalendarFields'

interface GraphCalendarDialogProps {
  graph: Graph
  onClose: () => void
}

/**
 * The open graph's world calendars, straight from the Graph menu: the same
 * fields as the Graph Manager's edit form, for this graph alone.
 */
export function GraphCalendarDialog({ graph: opened, onClose }: GraphCalendarDialogProps) {
  // The graph it was opened on, whatever the tab has open by the time it is saved.
  const graph = useRef(opened).current
  // A graph without a calendar opens on one to fill in: that is what was asked for.
  const draft = useCalendarDraft(graph.calendar ?? null, { start: true })
  const update = useUpdateGraph()
  const { saveAsked, isChecking, dialog: calendarQuestion } = useCalendarQuestion()
  const busy = isChecking || update.isPending
  const formId = 'graph-calendar-form'

  const { requestClose, dialog: discardDialog } = useDiscardGuard(draft.dirty, onClose)

  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    const read = draft.resolve()
    if (!read.ok) return
    if (read.calendar !== undefined) {
      try {
        const { calendar } = read
        // False when the author went back to the form from the question about the dates.
        if (!(await saveAsked(graph, calendar, (choice) => update.mutateAsync({ id: graph.id, data: { calendar, ...choice } })))) return
      } catch (error) {
        reportApiError('Failed to save the calendar', error)
        return
      }
    }
    onClose()
  }

  return (
    <ModalBase
      isOpen
      onClose={requestClose}
      title={`Calendar of “${graph.name}”`}
      size="md"
      busy={update.isPending}
      footer={
        <div className="flex justify-end gap-3">
          <button type="button" onClick={requestClose} disabled={update.isPending} className="rounded px-4 py-2 text-sm text-ink-secondary hover:bg-subtle disabled:opacity-50">
            Cancel
          </button>
          <button
            type="submit"
            form={formId}
            // Not `disabled`: it keeps the focus, and the question gives it back to it.
            aria-disabled={busy || undefined}
            className="rounded bg-baseline px-4 py-2 text-sm text-on-accent hover:bg-baseline/90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            {update.isPending ? 'Saving…' : isChecking ? 'Checking dates…' : 'Save calendar'}
          </button>
        </div>
      }
    >
      {calendarQuestion}
      {discardDialog}
      <form id={formId} onSubmit={(event) => void save(event)} className="space-y-3">
        <p className="text-sm text-ink-secondary">
          Dates are written in the calendar you set here. If it would change how the dates already in the graph read, you are asked first.
        </p>
        <WorldCalendarFields state={draft} idPrefix="graph-calendar" samplePosition={firstPosition(graph)} />
      </form>
    </ModalBase>
  )
}
