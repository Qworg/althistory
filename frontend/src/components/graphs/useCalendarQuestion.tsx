import { type ReactNode, useCallback, useState } from 'react'
import { apiClient } from '@/services/api'
import type { CalendarChangeReport, Graph, UpdateGraphRequest } from '@/types'
import { CalendarChangeDialog } from './CalendarChangeDialog'

/** What the author chose for the dates: fields to send with the calendar. */
type DatesChoice = Pick<UpdateGraphRequest, 'keepDates' | 'confirmDateChanges'>

interface Asked {
  graphName: string
  report: CalendarChangeReport
  answer: (choice: DatesChoice | null) => void
}

/**
 * Asks before a graph's new calendar changes how its dates read (#177). Every
 * form that saves a calendar calls `ask` first and sends what it answers with
 * the calendar; `null` means the author went back to the form. `dialog` goes
 * in the form's render.
 */
export function useCalendarQuestion(): {
  ask: (graph: Graph, calendar: UpdateGraphRequest['calendar']) => Promise<DatesChoice | null>
  dialog: ReactNode
} {
  const [asked, setAsked] = useState<Asked | null>(null)

  const ask = useCallback(async (graph: Graph, calendar: UpdateGraphRequest['calendar']) => {
    if (calendar === undefined) return {}
    const report = await apiClient.graphs.previewCalendar(graph.id, calendar)
    if (report.changed === 0) return {}
    return new Promise<DatesChoice | null>((resolve) => {
      setAsked({
        graphName: graph.name,
        report,
        answer: (choice) => {
          setAsked(null)
          resolve(choice)
        },
      })
    })
  }, [])

  return {
    ask,
    dialog: asked && (
      <CalendarChangeDialog
        graphName={asked.graphName}
        report={asked.report}
        onCancel={() => asked.answer(null)}
        onSave={(keep) => asked.answer(keep === 'written' ? { keepDates: 'written' } : { confirmDateChanges: true })}
      />
    ),
  }
}
