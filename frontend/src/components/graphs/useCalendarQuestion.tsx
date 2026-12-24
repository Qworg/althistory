import { type ReactNode, useCallback, useState } from 'react'
import { apiClient } from '@/services/api'
import type { CalendarChangeReport, Graph, UpdateGraphRequest } from '@/types'
import { CalendarChangeDialog } from './CalendarChangeDialog'

/** What the author chose for the dates: fields to send with the calendar. */
type DatesChoice = Pick<UpdateGraphRequest, 'keepDates' | 'confirmDateChanges'>

interface Asked {
  graphName: string
  report: CalendarChangeReport
  /** The choice is being saved. */
  saving: boolean
  answer: (choice: DatesChoice | null) => void
}

/**
 * Asks before a graph's new calendar changes how its dates read (#177). Every
 * form that saves a calendar does it through `saveAsked`: it finds out what
 * the calendar would do, asks when dates would read differently, and calls
 * `save` with what to send along. The question stays, saying that it works,
 * until `save` is done: a large graph takes a while. It answers false when the
 * author went back to the form, with nothing changed; a failure is thrown,
 * with the question closed. `dialog` goes in the form's render.
 */
export function useCalendarQuestion(): {
  saveAsked: (
    graph: Graph,
    calendar: UpdateGraphRequest['calendar'],
    save: (choice: DatesChoice) => Promise<unknown>
  ) => Promise<boolean>
  /** What the calendar would do is being found out. */
  isChecking: boolean
  dialog: ReactNode
} {
  const [asked, setAsked] = useState<Asked | null>(null)
  const [isChecking, setIsChecking] = useState(false)

  const saveAsked = useCallback(
    async (graph: Graph, calendar: UpdateGraphRequest['calendar'], save: (choice: DatesChoice) => Promise<unknown>) => {
      if (calendar === undefined) {
        await save({})
        return true
      }
      let report: CalendarChangeReport
      setIsChecking(true)
      try {
        report = await apiClient.graphs.previewCalendar(graph.id, calendar)
      } finally {
        setIsChecking(false)
      }
      if (report.changed === 0) {
        await save({})
        return true
      }
      const choice = await new Promise<DatesChoice | null>((answer) => {
        setAsked({ graphName: graph.name, report, saving: false, answer })
      })
      try {
        if (!choice) return false
        setAsked((question) => question && { ...question, saving: true })
        await save(choice)
        return true
      } finally {
        setAsked(null)
      }
    },
    []
  )

  return {
    saveAsked,
    isChecking,
    dialog: asked && (
      <CalendarChangeDialog
        graphName={asked.graphName}
        report={asked.report}
        saving={asked.saving}
        onCancel={() => asked.answer(null)}
        onSave={(keep) => asked.answer(keep === 'written' ? { keepDates: 'written' } : { confirmDateChanges: true })}
      />
    ),
  }
}
