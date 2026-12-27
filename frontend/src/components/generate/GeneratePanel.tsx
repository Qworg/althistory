import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { apiClient } from '@/services/api'
import { describeWriteFailure, failureKind } from '@/services/failureText'
import { useArcs } from '@/hooks/useArcs'
import { queryKeys } from '@/hooks/useAPI'
import { gated, generationAccess, sayWhyNot } from '@/hooks/useKeyAccess'
import { useModelConfigured } from '@/hooks/useModelConfigured'
import { useBrowserKeyStore } from '@/stores/browserKeyStore'
import { useGlobalStore } from '@/stores/globalStore'
import { useWorldCalendar } from '@/stores/worldCalendarStore'
import { DateField } from '@/components/ui/DateField'
import { FIELD, PRIMARY_BUTTON, countNoun } from '@/components/branch/branchUi'
import { formatHistoricalRange } from '@/utils/historicalTime'
import { readDateFieldValue } from '@/utils/dateField'
import { type WorldCalendarSet, bareYearInWorld, calendarSetFromInput, compareInstants, readWorldTimestamp, toInstant, unreadDateReason } from '@althistory/calendar'
import type { GenerationKind, GenerationRequest } from '@/types/generation'
import { EventChoice } from './EventChoice'
import { RunList } from './RunList'
import { findRuns, startRun, watchRuns } from './generationJobs'
import { shortened } from './generationText'
import { clearDraft, editDraft, openDraft, useGenerateDraft, type GenerateDraft } from './generateDraft'

export interface GeneratePanelProps {
  /** The graph the panel was opened on; null with none open, when only a new history can be made. */
  readonly graphId: string | null
  readonly graphName: string
  /** Called once the person has gone to what a run made. */
  readonly onLeave: () => void
}

/** The API's own limits (`routes/generate.ts`, `TimelineGenerator`). */
const MAX_TEXT = 2000
const MAX_NAME = 200
const LIMITS: Record<GenerationKind, { min: number; max: number }> = {
  timeline: { min: 3, max: 30 },
  branch: { min: 3, max: 20 },
  expand: { min: 2, max: 10 },
}

const KINDS: readonly { kind: GenerationKind; label: string; hint: string }[] = [
  { kind: 'timeline', label: 'A new history', hint: 'A graph of its own, from an idea.' },
  { kind: 'branch', label: 'A branch from an event', hint: 'A copy of this graph that turns out differently.' },
  { kind: 'expand', label: 'Fill in a stretch', hint: 'Placeholder events in this graph, to rewrite.' },
]

/**
 * "Generate…" (#186): the generation jobs of the API, as a form. A run is a job
 * on the server; the list at the top follows it, and it goes on when the panel
 * is closed.
 */
export function GeneratePanel({ graphId, graphName, onLeave }: GeneratePanelProps) {
  const draft = useGenerateDraft()
  const calendar = useWorldCalendar()
  const keyInfo = useBrowserKeyStore((state) => state.info)
  const access = generationAccess(keyInfo, draft.kind)
  const modelConfigured = useModelConfigured()
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [startedId, setStartedId] = useState<string | null>(null)
  const kindName = useId()

  useEffect(watchRuns, [])
  useEffect(() => {
    openDraft(graphId, useGlobalStore.getState().selectedEvents[0] ?? null)
    // A key that may only fill in a stretch opens on that.
    const info = useBrowserKeyStore.getState().info
    const offered = KINDS.map(({ kind }) => kind).filter((kind) => (kind === 'timeline' || graphId) && generationAccess(info, kind).allowed)
    if (offered[0] && !offered.includes(useGenerateDraft.getState().kind)) editDraft({ kind: offered[0] })
  }, [graphId])
  // The runs of before a reload. Not being told of them is no reason to hold up the form.
  useEffect(() => {
    void findRuns().catch(() => undefined)
  }, [])

  const branchSource = useQuery({
    queryKey: queryKeys.events.detail(graphId, draft.eventId ?? ''),
    queryFn: () => apiClient.events.getById(draft.eventId!, { graphId }),
    enabled: draft.kind === 'branch' && graphId !== null && draft.eventId !== null,
    retry: false,
  })
  const suggestedBranch = branchSource.data ? suggestName(graphName, branchSource.data.description) : ''
  const branchName = draft.branchName ?? suggestedBranch

  const form = useRef<HTMLFormElement>(null)
  const focusForm = useCallback(() => form.current?.querySelector<HTMLElement>('input:checked')?.focus(), [])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (starting) return
    if (!access.allowed) return sayWhyNot(access)
    const read = readRequest(draft, { graphId, graphName, branchName, calendar })
    if ('problem' in read) return setError(read.problem)
    setStarting(true)
    setError(null)
    try {
      setStartedId(await startRun(read.request, read.name))
      clearDraft(draft.kind)
    } catch (failure) {
      // A 429 here is the generation limit or the key's rate: said in the form, as nothing else tells it.
      const said =
        failureKind(failure) === 'refused' && failure instanceof Error
          ? refusedText(failure)
          : describeWriteFailure(failure)
      setError(`${inFormWords(said)} Nothing was started.`)
    } finally {
      setStarting(false)
    }
  }

  return (
    <div className="space-y-5 text-sm text-ink">
      <RunList focusId={startedId} onLeave={onLeave} onEmpty={focusForm} />

      <form ref={form} onSubmit={(event) => void submit(event)} noValidate className="space-y-4" aria-label="Generate">
        <fieldset>
          <legend className="font-semibold text-ink">What to make</legend>
          <div className="mt-1 divide-y divide-line rounded-md border border-line">
            {KINDS.map(({ kind, label, hint }) => {
              const noGraph = kind !== 'timeline' && graphId === null
              const why = noGraph ? 'Open a graph first.' : generationAccess(keyInfo, kind).reason
              return (
                <Choice
                  key={kind}
                  name={kindName}
                  checked={draft.kind === kind}
                  disabled={noGraph}
                  onChoose={() => {
                    setError(null)
                    editDraft({ kind })
                  }}
                  label={label}
                  hint={why ?? hint}
                />
              )
            })}
          </div>
        </fieldset>

        {draft.kind === 'timeline' && <TimelineFields draft={draft} calendar={calendar} modelConfigured={modelConfigured} />}
        {draft.kind === 'branch' && graphId && <BranchFields draft={draft} graphId={graphId} graphName={graphName} branchName={branchName} />}
        {draft.kind === 'expand' && graphId && <ExpandFields draft={draft} graphName={graphName} />}

        <WhoWrites kind={draft.kind} modelConfigured={modelConfigured} />

        {error && (
          <p role="alert" className="rounded-md border border-red-200 bg-red-50 p-3 text-red-800 dark:border-red-400/40 dark:bg-red-500/10 dark:text-red-200">
            {error}
          </p>
        )}
        {!access.allowed && <p className="text-ink-secondary">{access.reason}</p>}
        <div className="flex justify-end">
          {/* Not `disabled` while it starts: a refusal would find the focus gone. */}
          <button type="submit" aria-disabled={starting || undefined} className={`${PRIMARY_BUTTON} w-full sm:w-auto`} {...gated(access)}>
            {starting ? 'Starting…' : draft.kind === 'timeline' ? 'Generate the history' : draft.kind === 'branch' ? 'Generate the branch' : 'Add the events'}
          </button>
        </div>
      </form>
    </div>
  )
}

/** The API's names for a field, as the form has them. */
const inFormWords = (message: string): string =>
  message.replace(/Give a start date \([^)]*\)/i, 'Put the date in it, or fill in From').replace(/\bstartDate\b/g, 'From').replace(/\bendDate\b/g, 'To')

/** Why the server won't start a run now, and when it will. */
function refusedText(failure: Error & { refusal?: string; retryAfter?: number | null }): string {
  const { message, refusal, retryAfter } = failure
  // The generation limits say their own wait; the key's rate says only "shortly".
  if (!refusal || !retryAfter || !message.startsWith(refusal) || !/shortly\.$/.test(message)) return `${message.replace(/[.\s]+$/, '')}.`
  const wait = retryAfter < 60 ? countNoun(retryAfter, 'second') : countNoun(Math.ceil(retryAfter / 60), 'minute')
  return `${refusal} Try again in ${wait}.`
}

/** The calendar of an invented world that is given none: its years counted from 1, as the server makes it. */
const NUMBERED_YEARS = calendarSetFromInput({ epochYear: 1 })

/** A date of an invented world as the server reads it: in its calendar's notation, where the number of a year is enough. */
function worldDate(text: string, calendar: WorldCalendarSet): { text: string } | { problem: string } {
  const written = bareYearInWorld(calendar, text) ?? text
  return readWorldTimestamp(calendar, written) ? { text: written } : { problem: unreadDateReason(calendar, text) }
}

/** "The Engine Age — after: Babbage completes…", short enough to read in a menu. */
function suggestName(graphName: string, description: string): string {
  return `${graphName} — after: ${shortened(description)}`.slice(0, MAX_NAME)
}

/** The request a filled-in form makes and what to call the run, or what is missing from it. */
function readRequest(
  draft: GenerateDraft,
  { graphId, graphName, branchName, calendar }: { graphId: string | null; graphName: string; branchName: string; calendar: ReturnType<typeof useWorldCalendar> }
): { request: GenerationRequest; name: string } | { problem: string } {
  if (draft.kind === 'timeline') {
    const { invented } = draft
    const [premise, divergencePoint, world] = [draft.premise.trim(), draft.divergencePoint.trim(), draft.world.trim()]
    if (invented && !world) return { problem: 'Describe the world first.' }
    if (!invented && !premise) return { problem: 'Say what is different first.' }
    if (!invented && !divergencePoint) return { problem: 'Say when and where history turns first.' }
    let [startDate, endDate] = [draft.start.trim(), draft.end.trim()]
    if (invented) {
      const years = calendar && draft.useOpenCalendar ? calendar : NUMBERED_YEARS
      const [from, to] = [startDate, endDate].map((text) => (text ? worldDate(text, years) : { text }))
      if ('problem' in from!) return { problem: `From: ${from.problem}` }
      if ('problem' in to!) return { problem: `To: ${to.problem}` }
      ;[startDate, endDate] = [from!.text, to!.text]
    }
    return {
      name: draft.graphName.trim() || shortened(invented ? world : premise),
      request: {
        kind: 'timeline',
        body: {
          ...(invented ? { world, ...(calendar && draft.useOpenCalendar ? { calendar } : {}) } : { premise, divergencePoint }),
          ...(startDate ? { startDate } : {}),
          ...(endDate ? { endDate } : {}),
          ...(draft.graphName.trim() ? { graphName: draft.graphName.trim() } : {}),
          eventCount: draft.timelineEvents,
          depth: draft.depth,
          style: draft.style,
        },
      },
    }
  }
  if (!graphId) return { problem: 'Open a graph first.' }
  if (draft.kind === 'branch') {
    if (!draft.eventId) return { problem: 'Choose the event the branch starts from.' }
    if (!draft.whatIf.trim()) return { problem: 'Say what happens instead.' }
    if (!branchName.trim()) return { problem: 'Give the branch a name.' }
    return {
      name: branchName.trim(),
      request: {
        kind: 'branch',
        graphId,
        body: {
          divergeAtEventId: draft.eventId,
          counterfactualPrompt: draft.whatIf.trim(),
          branchName: branchName.trim(),
          eventCount: draft.branchEvents,
          keepLaterEvents: draft.keepLater,
        },
      },
    }
  }
  const body = { eventCount: draft.expandEvents }
  const request = (more: object): GenerationRequest => ({ kind: 'expand', graphId, body: { ...body, ...more } })
  const name = `New events in ${graphName}`
  if (draft.where === 'all') return { name, request: request({}) }
  if (draft.where === 'arc') return draft.arcId ? { name, request: request({ arcId: draft.arcId }) } : { problem: 'Choose an arc.' }
  if (!draft.from.trim() || !draft.to.trim()) return { problem: 'Give both dates.' }
  const [from, to] = [readDateFieldValue(draft.from), readDateFieldValue(draft.to, { edge: 'end' })]
  if (!from.ok) return { problem: `The first date: ${from.error}` }
  if (!to.ok) return { problem: `The last date: ${to.error}` }
  if (compareInstants(toInstant(from.iso), toInstant(to.iso)) >= 0) return { problem: 'The last date must be after the first.' }
  return { name, request: request({ timeWindow: `${from.iso}..${to.iso}` }) }
}

/** Who writes the events, and what that costs, as far as the server says. */
function WhoWrites({ kind, modelConfigured }: { kind: GenerationKind; modelConfigured: boolean | undefined }) {
  let text: ReactNode
  if (kind === 'expand') {
    text = 'No language model is used for this. The events are placeholders, spread evenly over the stretch and named for what lies around them, for you to rewrite.'
  } else if (modelConfigured === undefined) {
    text = 'The server hasn’t said whether it has a language model. Without one, the text comes from templates; the result says which wrote it.'
  } else if (modelConfigured) {
    text = 'The server’s language model writes the events: usually one request to it for each run, up to three if it fails, paid for by whoever runs the server. The server doesn’t report the price. A run that is cancelled may already have used its request.'
  } else {
    text = 'No language model is set up on this server, so the text comes from templates: placeholder sentences to rewrite, not a written history. Whoever runs the server can set ANTHROPIC_API_KEY or OPENAI_API_KEY.'
  }
  return <p className="rounded-md border border-line bg-subtle p-3 text-ink-secondary">{text}</p>
}

function TimelineFields({ draft, calendar, modelConfigured }: { draft: GenerateDraft; calendar: WorldCalendarSet | null; modelConfigured: boolean | undefined }) {
  const name = useId()
  // As the calendar writes a year; its number alone will do.
  const example = bareYearInWorld(calendar && draft.useOpenCalendar ? calendar : NUMBERED_YEARS, '312')
  return (
    <>
      <fieldset>
        <legend className="font-semibold text-ink">Which kind of history</legend>
        <div className="mt-1 divide-y divide-line rounded-md border border-line">
          <Choice name={name} checked={!draft.invented} onChoose={() => editDraft({ invented: false })} label="Our own, gone another way" hint="Real history up to a point, then not." />
          <Choice name={name} checked={draft.invented} onChoose={() => editDraft({ invented: true })} label="An invented world" hint="People, places and years of its own." />
        </div>
      </fieldset>
      {draft.invented ? (
        <>
          <Field label="The world" hint="Who lives there, and what they want or fight over.">
            {(id, hintId) => (
              <textarea id={id} aria-describedby={hintId} rows={3} maxLength={MAX_TEXT} value={draft.world} onChange={(e) => editDraft({ world: e.target.value })} className={`${FIELD} w-full`} />
            )}
          </Field>
          {calendar ? (
            <label className="flex min-h-11 cursor-pointer items-start gap-2 py-1">
              <input type="checkbox" checked={draft.useOpenCalendar} onChange={(e) => editDraft({ useOpenCalendar: e.target.checked })} className="mt-0.5" />
              <span>
                Use the open graph’s calendar
                <span className="block text-xs text-ink-muted">Otherwise its years are numbered from 1.</span>
              </span>
            </label>
          ) : (
            <p className="text-xs text-ink-muted">Its years are numbered from 1. A calendar of its own can be added afterwards, in the Graph Manager.</p>
          )}
        </>
      ) : (
        <>
          <Field label="What is different" hint="For example: What if Babbage had finished the Analytical Engine?">
            {(id, hintId) => (
              <textarea id={id} aria-describedby={hintId} rows={2} maxLength={MAX_TEXT} value={draft.premise} onChange={(e) => editDraft({ premise: e.target.value })} className={`${FIELD} w-full`} />
            )}
          </Field>
          <Field label="Where history turns" hint="With its date. For example: In 1843 the engine runs its first program.">
            {(id, hintId) => (
              <textarea id={id} aria-describedby={hintId} rows={2} maxLength={MAX_TEXT} value={draft.divergencePoint} onChange={(e) => editDraft({ divergencePoint: e.target.value })} className={`${FIELD} w-full`} />
            )}
          </Field>
        </>
      )}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="From (optional)" hint={draft.invented ? example ? `Such as ${example}, or just 312. Left out: year 1.` : 'Left out: year 1.' : '1843, 1843-11 or 44 BCE. Left out: the date above.'}>
          {(id, hintId) => <input id={id} aria-describedby={hintId} type="text" autoComplete="off" value={draft.start} onChange={(e) => editDraft({ start: e.target.value })} className={`${FIELD} w-full`} />}
        </Field>
        <Field label="To (optional)" hint={draft.invented ? 'Left out: 300 years on.' : 'Left out: 15 years on.'}>
          {(id, hintId) => <input id={id} aria-describedby={hintId} type="text" autoComplete="off" value={draft.end} onChange={(e) => editDraft({ end: e.target.value })} className={`${FIELD} w-full`} />}
        </Field>
        <CountField kind="timeline" value={draft.timelineEvents} onChange={(timelineEvents) => editDraft({ timelineEvents })} />
        <Field label="Levels of arcs" hint="1 is plain periods; more puts periods inside eras.">
          {(id, hintId) => (
            <select id={id} aria-describedby={hintId} value={draft.depth} onChange={(e) => editDraft({ depth: Number(e.target.value) })} className={`${FIELD} w-full`}>
              {[1, 2, 3, 4].map((depth) => <option key={depth} value={depth}>{depth}</option>)}
            </select>
          )}
        </Field>
        {/* Only a model has a style. */}
        {modelConfigured && (
          <Field label="Style">
            {(id) => (
              <select id={id} value={draft.style} onChange={(e) => editDraft({ style: e.target.value as GenerateDraft['style'] })} className={`${FIELD} w-full`}>
                <option value="narrative">Narrative</option>
                <option value="academic">Academic</option>
                <option value="concise">Concise</option>
              </select>
            )}
          </Field>
        )}
      </div>
      <Field label="Name (optional)" hint="Left out: named from what you wrote.">
        {(id, hintId) => <input id={id} aria-describedby={hintId} type="text" maxLength={MAX_NAME} value={draft.graphName} onChange={(e) => editDraft({ graphName: e.target.value })} className={`${FIELD} w-full`} />}
      </Field>
    </>
  )
}

function BranchFields({ draft, graphId, graphName, branchName }: { draft: GenerateDraft; graphId: string; graphName: string; branchName: string }) {
  const name = useId()
  return (
    <>
      <EventChoice graphId={graphId} label="The event it starts from" value={draft.eventId} onChange={(eventId) => editDraft({ eventId })} />
      <Field label="What happens instead" hint="For example: The engine works, and the Admiralty buys twelve of them.">
        {(id, hintId) => (
          <textarea id={id} aria-describedby={hintId} rows={3} maxLength={MAX_TEXT} value={draft.whatIf} onChange={(e) => editDraft({ whatIf: e.target.value })} className={`${FIELD} w-full`} />
        )}
      </Field>
      <fieldset>
        <legend className="font-semibold text-ink">What came after that event</legend>
        <div className="mt-1 divide-y divide-line rounded-md border border-line">
          <Choice
            name={name}
            checked={!draft.keepLater}
            onChoose={() => editDraft({ keepLater: false })}
            label="Leave it out of the branch"
            hint="The branch holds the events up to that one, then the new ones."
          />
          <Choice
            name={name}
            checked={draft.keepLater}
            onChoose={() => editDraft({ keepLater: true })}
            label="Keep it beside the new events"
            hint="The branch then tells both, and you take out what no longer fits."
          />
        </div>
        <p className="mt-1 text-xs text-ink-muted">Either way {graphName} itself isn’t changed.</p>
      </fieldset>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_9rem]">
        <Field label="Name of the branch">
          {(id) => <input id={id} type="text" maxLength={MAX_NAME} value={branchName} onChange={(e) => editDraft({ branchName: e.target.value })} className={`${FIELD} w-full`} />}
        </Field>
        <CountField kind="branch" value={draft.branchEvents} onChange={(branchEvents) => editDraft({ branchEvents })} />
      </div>
    </>
  )
}

function ExpandFields({ draft, graphName }: { draft: GenerateDraft; graphName: string }) {
  const name = useId()
  const { data: arcs } = useArcs()
  const sorted = useMemo(
    () => [...(arcs ?? [])].sort((a, b) => compareInstants(toInstant(a.start_time), toInstant(b.start_time))),
    [arcs]
  )
  return (
    <>
      <fieldset>
        <legend className="font-semibold text-ink">Which stretch</legend>
        <div className="mt-1 divide-y divide-line rounded-md border border-line">
          <Choice name={name} checked={draft.where === 'all'} onChoose={() => editDraft({ where: 'all' })} label="The whole history" />
          <Choice
            name={name}
            checked={draft.where === 'arc'}
            disabled={sorted.length === 0}
            onChoose={() => editDraft({ where: 'arc' })}
            label="An arc"
            hint={sorted.length === 0 ? 'This graph has no arcs.' : undefined}
          />
          <Choice name={name} checked={draft.where === 'dates'} onChoose={() => editDraft({ where: 'dates' })} label="Between two dates" />
        </div>
      </fieldset>
      {draft.where === 'arc' && (
        <Field label="Arc">
          {(id) => (
            <select id={id} value={draft.arcId} onChange={(e) => editDraft({ arcId: e.target.value })} className={`${FIELD} w-full`}>
              <option value="">Choose an arc</option>
              {sorted.map((arc) => (
                <option key={arc.id} value={arc.id}>{`${arc.name} (${formatHistoricalRange(arc.start_time, arc.end_time)})`}</option>
              ))}
            </select>
          )}
        </Field>
      )}
      {draft.where === 'dates' && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="From">
            {(id) => <DateField id={id} kind="date" value={draft.from} onChange={(from) => editDraft({ from })} className={`${FIELD} w-full`} />}
          </Field>
          <Field label="To">
            {(id) => <DateField id={id} kind="date" edge="end" value={draft.to} onChange={(to) => editDraft({ to })} className={`${FIELD} w-full`} />}
          </Field>
        </div>
      )}
      <div className="sm:w-36">
        <CountField kind="expand" value={draft.expandEvents} onChange={(expandEvents) => editDraft({ expandEvents })} />
      </div>
      <p className="text-ink-secondary">They are added to {graphName} itself, in an arc of their own.</p>
    </>
  )
}

/** One radio with its label and a line under it; the whole row is the target. */
function Choice({ name, checked, disabled, onChoose, label, hint }: { name: string; checked: boolean; disabled?: boolean; onChoose: () => void; label: string; hint?: string }) {
  const hintId = useId()
  return (
    <label className={`flex min-h-11 items-start gap-2 px-3 py-2 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-selected ${disabled ? 'cursor-not-allowed' : 'cursor-pointer hover:bg-subtle'}`}>
      <input type="radio" name={name} checked={checked} disabled={disabled} onChange={onChoose} aria-labelledby={`${hintId}-label`} aria-describedby={hint ? hintId : undefined} className="mt-1 shrink-0" />
      <span className="min-w-0">
        <span id={`${hintId}-label`} className={`block font-medium ${disabled ? 'text-ink-muted' : 'text-ink'}`}>{label}</span>
        {hint && <span id={hintId} className="block text-xs text-ink-muted">{hint}</span>}
      </span>
    </label>
  )
}

function Field({ label, hint, children }: { label: string; hint?: string; children: (id: string, hintId: string | undefined) => ReactNode }) {
  const id = useId()
  const hintId = `${id}-hint`
  return (
    <div className="min-w-0">
      <label htmlFor={id} className="font-semibold text-ink">{label}</label>
      <div className="mt-1">{children(id, hint ? hintId : undefined)}</div>
      {hint && <p id={hintId} className="mt-1 text-xs text-ink-muted">{hint}</p>}
    </div>
  )
}

/** How many events, within what the server takes: a number typed past a bound becomes the bound. */
function CountField({ kind, value, onChange }: { kind: GenerationKind; value: number; onChange: (count: number) => void }) {
  const { min, max } = LIMITS[kind]
  const [text, setText] = useState(String(value))
  /** What a text stands for: the number nearest to it that the server takes. */
  const countOf = (typed: string) => {
    const number = Number(typed)
    return Number.isFinite(number) && typed.trim() !== '' ? Math.min(max, Math.max(min, Math.round(number))) : value
  }
  return (
    <Field label={`Events (${min} to ${max})`}>
      {(id) => (
        <input
          id={id}
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          value={text}
          onChange={(e) => {
            setText(e.target.value)
            onChange(countOf(e.target.value))
          }}
          onBlur={() => setText(String(countOf(text)))}
          className={`${FIELD} w-full`}
        />
      )}
    </Field>
  )
}
