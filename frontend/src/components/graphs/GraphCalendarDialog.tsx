import { useEffect, useRef, type FormEvent } from 'react'
import { ModalBase } from '@/components/modals/ModalBase'
import { useUpdateGraph } from '@/hooks/useGraphs'
import { reportApiError } from '@/services/rateLimitNotice'
import type { Graph } from '@/types'
import { firstPosition } from './firstPosition'
import { useCalendarDraft } from './useCalendarDraft'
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
  const draft = useCalendarDraft(graph.calendar ?? null)
  const update = useUpdateGraph()
  const formId = 'graph-calendar-form'

  // A graph without a calendar opens on one to fill in: that is what was asked for.
  const { setEnabled, hadCalendar } = draft
  useEffect(() => {
    if (!hadCalendar) setEnabled(true)
    // Once, on opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (update.isPending) return
    const read = draft.resolve()
    if (!read.ok) return
    if (read.calendar !== undefined) {
      try {
        await update.mutateAsync({ id: graph.id, data: { calendar: read.calendar } })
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
      onClose={onClose}
      title={`Calendar of “${graph.name}”`}
      size="md"
      footer={
        <div className="flex justify-end gap-3">
          <button type="button" onClick={onClose} disabled={update.isPending} className="rounded px-4 py-2 text-sm text-ink-secondary hover:bg-subtle disabled:opacity-50">
            Cancel
          </button>
          <button
            type="submit"
            form={formId}
            disabled={update.isPending}
            className="rounded bg-baseline px-4 py-2 text-sm text-on-accent hover:bg-baseline/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {update.isPending ? 'Saving…' : 'Save calendar'}
          </button>
        </div>
      }
    >
      <form id={formId} onSubmit={(event) => void save(event)} className="space-y-3">
        <p className="text-sm text-ink-secondary">
          Events stay at the same moments on the timeline; their dates are written in the calendar you set here.
        </p>
        <WorldCalendarFields state={draft} idPrefix="graph-calendar" samplePosition={firstPosition(graph)} />
      </form>
    </ModalBase>
  )
}
