import { type FormEvent, useEffect, useId, useRef, useState } from 'react'
import { announce } from '@/components/a11y/announcer'
import { ModalBase } from '@/components/modals/ModalBase'
import { gated, useKeyAccess } from '@/hooks/useKeyAccess'
import type { CalendarChangeReport } from '@/types'

interface CalendarChangeDialogProps {
  graphName: string
  report: CalendarChangeReport
  /** The choice is being saved: the dialog stays until it is done. */
  saving?: boolean
  /** Back to the form, with nothing changed. */
  onCancel: () => void
  onSave: (keep: 'moments' | 'written') => void
}

const dates = (count: number) => (count === 1 ? '1 date' : `${count.toLocaleString()} dates`)

/** A name in a sentence, no longer than the sentence can carry. */
const shortened = (name: string) => (Array.from(name).length > 80 ? `${Array.from(name).slice(0, 79).join('').trimEnd()}…` : name)

/** What an example's date is of: an event has one, an arc two. */
const FIELD = { timestamp: '', start_time: ' (start)', end_time: ' (end)' } as const

/** After this long, saving says more than "Saving…". */
const LONG_SAVE_MS = 3_000
const STILL_WORKING = 'Still working. A large graph can take a minute.'

/** Whether something has gone on for long. */
function useLong(going: boolean): boolean {
  const [long, setLong] = useState(false)
  useEffect(() => {
    if (!going) return
    const timer = setTimeout(() => setLong(true), LONG_SAVE_MS)
    return () => {
      clearTimeout(timer)
      setLong(false)
    }
  }, [going])
  return long
}

/**
 * A new calendar writes the dates of a graph differently: how many, some of
 * them before and after, and what to keep -- the moments, or the dates. Where
 * the dates stay the same dates and are only written another way, nothing
 * moves whichever is kept, and there is nothing to choose.
 */
export function CalendarChangeDialog({ graphName, report, saving = false, onCancel, onSave }: CalendarChangeDialogProps) {
  const [keep, setKeep] = useState<'moments' | 'written'>('moments')
  const formId = useId()
  const access = useKeyAccess('write:graphs')
  const long = useLong(saving)
  // Saving disables the button pressed: what says that it goes on takes the
  // focus, so it stays in the dialog. Read with the focus, it is no live region.
  const progress = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (saving) progress.current?.focus()
  }, [saving])
  useEffect(() => {
    if (long) announce(STILL_WORKING)
  }, [long])
  const { changed, examples, writtenDates } = report
  const unshown = changed - examples.length
  const moreProblems = writtenDates.problemCount - writtenDates.problems.length
  const onlyNotation = writtenDates.possible && writtenDates.moved === 0

  const submit = (event: FormEvent) => {
    event.preventDefault()
    // The form this was opened from is its parent in React: it must not hear this.
    event.stopPropagation()
    if (access.allowed && !saving) onSave(keep)
  }

  return (
    <ModalBase
      isOpen
      onClose={onCancel}
      busy={saving}
      title={onlyNotation ? 'This calendar writes dates in another way' : 'This calendar changes dates'}
      size="lg"
      footer={
        <div className="flex flex-wrap items-center justify-end gap-3">
          <p ref={progress} data-testid="calendar-save-progress" tabIndex={-1} className="min-w-0 flex-1 text-sm text-ink-secondary focus:outline-none">
            {long ? STILL_WORKING : saving && <span className="sr-only">Saving…</span>}
          </p>
          <button
            type="button"
            onClick={onCancel}
            disabled={saving}
            className="rounded px-4 py-2 text-sm text-ink-secondary hover:bg-subtle disabled:opacity-50"
          >
            Keep editing
          </button>
          <button
            type="submit"
            form={formId}
            disabled={saving}
            {...gated(access)}
            className="rounded bg-baseline px-4 py-2 text-sm text-on-accent hover:bg-baseline/90 disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      }
    >
      <form id={formId} onSubmit={submit} className="min-w-0 space-y-4 text-sm text-ink">
        <div>
          <p className="[overflow-wrap:anywhere]">
            {changed.toLocaleString()} of the {dates(report.dates)} in “{shortened(graphName)}” would{' '}
            {onlyNotation ? 'be written in another way' : 'read differently'}:
          </p>
          <ul aria-label="Dates that would change" className="mt-2 divide-y divide-line rounded border border-line">
            {examples.map((example) => (
              <li key={`${example.id} ${example.field}`} className="min-w-0 px-3 py-2">
                <span className="line-clamp-1 break-all text-ink-secondary">
                  {example.name}
                  {FIELD[example.field]}
                </span>
                <span className="font-mono-code [overflow-wrap:anywhere]">
                  {example.before} <span aria-hidden="true">→</span>
                  <span className="sr-only"> becomes </span> {example.after}
                </span>
              </li>
            ))}
          </ul>
          {unshown > 0 && <p className="mt-1 text-ink-muted">and {unshown.toLocaleString()} more</p>}
        </div>

        {onlyNotation ? (
          <p>They stay the same dates, and no event moves on the timeline.</p>
        ) : (
          <fieldset disabled={saving} className="min-w-0 space-y-3">
            <legend className="mb-2 font-medium">What should stay the same?</legend>
            <label className="flex items-start gap-2 max-lg:min-h-11 [@media(pointer:coarse)]:min-h-11">
              <input type="radio" name={`${formId}-keep`} className="mt-1" checked={keep === 'moments'} onChange={() => setKeep('moments')} />
              <span className="min-w-0">
                The place on the timeline
                <span className="block text-ink-secondary">Events do not move. Their dates change as shown above.</span>
              </span>
            </label>
            <div>
              <label className={`flex items-start gap-2 max-lg:min-h-11 [@media(pointer:coarse)]:min-h-11 ${writtenDates.possible ? '' : 'text-ink-muted'}`}>
                <input
                  type="radio"
                  name={`${formId}-keep`}
                  className="mt-1"
                  disabled={!writtenDates.possible}
                  aria-describedby={writtenDates.possible ? undefined : `${formId}-why`}
                  checked={keep === 'written'}
                  onChange={() => setKeep('written')}
                />
                <span className="min-w-0">
                  The dates as written
                  {writtenDates.possible && (
                    <span className="block text-ink-secondary">
                      Dates read as they do now. {dates(writtenDates.moved)} {writtenDates.moved === 1 ? 'moves' : 'move'} on the timeline.
                    </span>
                  )}
                </span>
              </label>
              {!writtenDates.possible && (
                <div id={`${formId}-why`} className="ml-6 mt-1 min-w-0 text-ink-secondary">
                  <p>Not possible with this calendar:</p>
                  <ul className="list-disc pl-5">
                    {writtenDates.problems.map((problem) => (
                      <li key={`${problem.type} ${problem.id} ${problem.message}`} className="[overflow-wrap:anywhere]">
                        {problem.message}
                      </li>
                    ))}
                  </ul>
                  {moreProblems > 0 && <p>and {moreProblems.toLocaleString()} more</p>}
                </div>
              )}
            </div>
          </fieldset>
        )}

        <p className="text-ink-secondary">This is saved as one version. Restoring an earlier version brings the old calendar back.</p>
      </form>
    </ModalBase>
  )
}
