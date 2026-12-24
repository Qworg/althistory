import { type FormEvent, useId, useState } from 'react'
import { ModalBase } from '@/components/modals/ModalBase'
import type { CalendarChangeReport } from '@/types'

interface CalendarChangeDialogProps {
  graphName: string
  report: CalendarChangeReport
  /** Back to the form, with nothing changed. */
  onCancel: () => void
  onSave: (keep: 'moments' | 'written') => void
}

const dates = (count: number) => (count === 1 ? '1 date' : `${count.toLocaleString()} dates`)

/** What an example's date is of: an event has one, an arc two. */
const FIELD = { timestamp: '', start_time: ' (start)', end_time: ' (end)' } as const

/**
 * A new calendar writes the dates of a graph differently: how many, some of
 * them before and after, and what to keep -- the moments, or the dates.
 */
export function CalendarChangeDialog({ graphName, report, onCancel, onSave }: CalendarChangeDialogProps) {
  const [keep, setKeep] = useState<'moments' | 'written'>('moments')
  const formId = useId()
  const { changed, examples, writtenDates } = report
  const unshown = changed - examples.length
  const moreProblems = writtenDates.problemCount - writtenDates.problems.length

  const submit = (event: FormEvent) => {
    event.preventDefault()
    // The form this was opened from is its parent in React: it must not hear this.
    event.stopPropagation()
    onSave(keep)
  }

  return (
    <ModalBase
      isOpen
      onClose={onCancel}
      title="This calendar changes dates"
      size="lg"
      footer={
        <div className="flex justify-end gap-3">
          <button type="button" onClick={onCancel} className="rounded px-4 py-2 text-sm text-ink-secondary hover:bg-subtle">
            Keep editing
          </button>
          <button type="submit" form={formId} className="rounded bg-baseline px-4 py-2 text-sm text-on-accent hover:bg-baseline/90">
            Save
          </button>
        </div>
      }
    >
      <form id={formId} onSubmit={submit} className="space-y-4 text-sm text-ink">
        <div>
          <p>
            {changed.toLocaleString()} of the {dates(report.dates)} in “{graphName}” would read differently:
          </p>
          <ul aria-label="Dates that would change" className="mt-2 divide-y divide-line rounded border border-line">
            {examples.map((example) => (
              <li key={`${example.id} ${example.field}`} className="px-3 py-2">
                <span className="line-clamp-1 text-ink-secondary">
                  {example.name}
                  {FIELD[example.field]}
                </span>
                <span className="font-mono-code break-words">
                  {example.before} <span aria-hidden="true">→</span>
                  <span className="sr-only"> becomes </span> {example.after}
                </span>
              </li>
            ))}
          </ul>
          {unshown > 0 && <p className="mt-1 text-ink-muted">and {unshown.toLocaleString()} more</p>}
        </div>

        <fieldset className="space-y-3">
          <legend className="mb-2 font-medium">What should stay the same?</legend>
          <label className="flex items-start gap-2">
            <input type="radio" name={`${formId}-keep`} className="mt-1" checked={keep === 'moments'} onChange={() => setKeep('moments')} />
            <span>
              The place on the timeline
              <span className="block text-ink-secondary">Events do not move. Their dates change as shown above.</span>
            </span>
          </label>
          <div>
            <label className={`flex items-start gap-2 ${writtenDates.possible ? '' : 'text-ink-muted'}`}>
              <input
                type="radio"
                name={`${formId}-keep`}
                className="mt-1"
                disabled={!writtenDates.possible}
                aria-describedby={writtenDates.possible ? undefined : `${formId}-why`}
                checked={keep === 'written'}
                onChange={() => setKeep('written')}
              />
              <span>
                The dates as written
                {writtenDates.possible && (
                  <span className="block text-ink-secondary">
                    Dates read as they do now. {dates(writtenDates.moved)} {writtenDates.moved === 1 ? 'moves' : 'move'} on the timeline.
                  </span>
                )}
              </span>
            </label>
            {!writtenDates.possible && (
              <div id={`${formId}-why`} className="ml-6 mt-1 text-ink-secondary">
                <p>Not possible with this calendar:</p>
                <ul className="list-disc pl-5">
                  {writtenDates.problems.map((problem) => (
                    <li key={`${problem.type} ${problem.id} ${problem.message}`} className="break-words">
                      {problem.message}
                    </li>
                  ))}
                </ul>
                {moreProblems > 0 && <p>and {moreProblems.toLocaleString()} more</p>}
              </div>
            )}
          </div>
        </fieldset>

        <p className="text-ink-secondary">This is saved as one version. Restoring an earlier version brings the old calendar back.</p>
      </form>
    </ModalBase>
  )
}
