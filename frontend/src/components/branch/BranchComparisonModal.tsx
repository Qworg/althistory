import { gated, useKeyAccess } from '@/hooks/useKeyAccess'
import React, { useState, useEffect, useMemo, useCallback, useId, useRef } from 'react'
import { Event, Arc, CausalRelationship } from '@/types'
import { useGraphs, useActiveGraphId, useSwitchGraph } from '@/hooks/useGraphs'
import { apiClient } from '@/services/api'
import {
  analyzeArcDivergence,
  analyzeEventDivergence,
  analyzeRelationshipDivergence,
  comparisonCalendar,
  calendarOfItem,
  formatDivergenceDate,
  type ComparisonCalendars,
  type EventComparisonItem,
  type FieldChange,
} from '@/utils/divergenceAnalysis'
import { useViewOfCalendars, useWorldCalendar } from '@/stores/worldCalendarStore'
import { sameCalendarSet, storedCalendarSet } from '@althistory/calendar'
import { ModalBase } from '@/components/modals/ModalBase'
import { branchLabel } from '@/components/graphs/graphTree'
import { CounterfactualTimelineCanvas } from './CounterfactualTimelineCanvas'
import { BranchMergeModal } from './BranchMergeModal'
import {
  SECONDARY_BUTTON,
  FIELD,
  FOOTER_ROW,
  FOOTER_ACTIONS,
  countNoun,
  joinList,
  quoted,
} from './branchUi'
import { fieldOf, showField, type MergeRecord } from './mergeFields'
import { comparableGraphs, defaultPair, relationOf } from './comparePair'
import { CausalGraphComponent } from '@/components/causal-graph/CausalGraphComponent'
import { formatEventDate } from '@/utils/historicalTime'

export interface BranchComparisonModalProps {
  readonly isOpen: boolean
  readonly onClose: () => void
  readonly initialBaselineGraphId?: string
  readonly initialCounterfactualGraphId?: string
  readonly originalGraphName?: string
  readonly copiedGraphName?: string
  readonly originalData?: {
    events: Event[]
    arcs: Arc[]
    relationships: CausalRelationship[]
  }
  readonly copiedData?: {
    events: Event[]
    arcs: Arc[]
    relationships: CausalRelationship[]
  }
}

// Read-only views. Simulating forward writes, so it lives in the Graph menu
// with the branch, not in a dialog opened to compare.
type ActiveTab = 'timeline' | 'causal' | 'diff' | 'summary'
type DiffFilter = 'changes' | 'all' | 'divergent' | 'shared' | 'baseline_only' | 'modified'
type DiffStatus = 'shared' | 'divergent_added' | 'baseline_only' | 'modified'

interface GraphContents {
  events: Event[]
  arcs: Arc[]
  relationships: CausalRelationship[]
}

/**
 * One side of the comparison. `contents` is there only once all of that graph
 * has been read: with none, or part, nothing can be said about what is the
 * same, so the comparison shows no figures and offers no merge (#155).
 */
type SideState =
  | { status: 'none' | 'loading'; contents: null }
  | { status: 'failed'; contents: null; error: string }
  | { status: 'ready'; contents: GraphContents }

const NOTHING: GraphContents = { events: [], arcs: [], relationships: [] }

const ICON_PROPS = {
  className: 'w-4 h-4 shrink-0',
  fill: 'none',
  viewBox: '0 0 24 24',
  stroke: 'currentColor',
  strokeWidth: 1.75,
  'aria-hidden': true,
} as const

const TABS: ReadonlyArray<{ id: ActiveTab; label: string; icon: React.ReactNode }> = [
  {
    id: 'timeline',
    label: 'Timeline',
    icon: (
      <svg {...ICON_PROPS}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M3 7h18M3 17h18M8 7v10m8-10v10" />
      </svg>
    ),
  },
  {
    id: 'causal',
    label: 'Causal graph',
    icon: (
      <svg {...ICON_PROPS}>
        <circle cx="6" cy="6" r="2.5" />
        <circle cx="18" cy="6" r="2.5" />
        <circle cx="12" cy="18" r="2.5" />
        <path strokeLinecap="round" strokeLinejoin="round" d="M8.5 6h7M7.5 8l3.5 7.5M16.5 8L13 15.5" />
      </svg>
    ),
  },
  {
    id: 'diff',
    label: 'Differences',
    icon: (
      <svg {...ICON_PROPS}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
      </svg>
    ),
  },
  {
    id: 'summary',
    label: 'Summary',
    icon: (
      <svg {...ICON_PROPS}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
      </svg>
    ),
  },
]

const STATUS_BADGES: Record<DiffStatus, { label: string; className: string }> = {
  shared: { label: 'Shared', className: 'border-baseline/40 bg-baseline/10 text-ink' },
  divergent_added: { label: 'Added in branch', className: 'border-divergence/60 bg-divergence/15 text-ink' },
  modified: { label: 'Changed', className: 'border-divergence/60 bg-card text-ink' },
  baseline_only: { label: 'Only in baseline', className: 'border-line bg-subtle text-ink-secondary' },
}

/**
 * "Date: Mar 2, 1838 → Jun 1, 1840 · Actor: Peel → Wellington": what differs
 * between two copies of a record, each side as its own graph shows it.
 */
function describeChanges(
  changes: readonly FieldChange[],
  baseline: object | undefined,
  branch: object | undefined,
  names: ReadonlyMap<string, string>,
  calendars: ComparisonCalendars
): string {
  return changes
    .map(({ field: id }) => {
      if (id === 'description') return 'Reworded'
      const field = fieldOf(id)
      const show = (record: object | undefined, side: 'baseline' | 'counterfactual') =>
        showField((record ?? {}) as MergeRecord, field, names, comparisonCalendar(side, calendars))
      const label = field.label.charAt(0).toUpperCase() + field.label.slice(1)
      return `${label}: ${show(baseline, 'baseline')} → ${show(branch, 'counterfactual')}`
    })
    .join(' · ')
}

/**
 * What differs, without repeating the event (the Event column already names
 * it).
 */
function describeDifference(
  item: EventComparisonItem,
  names: ReadonlyMap<string, string>,
  calendars: ComparisonCalendars
): string {
  switch (item.status) {
    case 'divergent_added':
      return 'Happens only in the branch'
    case 'baseline_only':
      return 'Not in the branch'
    case 'shared':
      return 'Same in both'
    case 'modified':
      return describeChanges(item.changes ?? [], item.baselineEvent, item.counterfactualEvent, names, calendars) || 'Changed'
    default:
      return item.diffSummary ?? ''
  }
}

/** An arc or a causal link that is not the same in both graphs. */
interface OtherDifference {
  key: string
  kind: 'Arc' | 'Causal link'
  status: Exclude<DiffStatus, 'shared'>
  label: string
  what: string
}

/** One figure in the at-a-glance strip; rules between them from md. */
const STAT = 'min-w-0 md:px-4 md:first:pl-0 md:last:pr-0'

/** The point-of-divergence glyph: an amber diamond, drawn rather than typed. */
function DivergenceDiamond() {
  return (
    <svg className="w-3 h-3 shrink-0" viewBox="0 0 12 12" aria-hidden="true">
      <polygon points="6,0.5 11.5,6 6,11.5 0.5,6" style={{ fill: 'var(--accent-divergence)' }} />
    </svg>
  )
}

/** Read the whole of one graph, unless its contents were handed in. */
function useGraphData(
  isOpen: boolean,
  graphId: string,
  provided: BranchComparisonModalProps['originalData'],
  reloadToken: number
): SideState {
  // What was read, and for which graph: another graph's is never shown as this one's.
  const [read, setRead] = useState<{ graphId: string; token: number; contents?: GraphContents; error?: string } | null>(null)

  useEffect(() => {
    if (!isOpen || provided || !graphId) return
    let cancelled = false
    const keep = (result: { contents?: GraphContents; error?: string }) => {
      if (!cancelled) setRead({ graphId, token: reloadToken, ...result })
    }
    Promise.all([
      apiClient.events.getEvery({ graphId }),
      apiClient.arcs.getAll(undefined, { graphId }),
      apiClient.causal.getRelationships({ graphId }),
    ])
      .then(([events, arcs, relationships]) => keep({ contents: { events, arcs, relationships } }))
      .catch(err => keep({ error: err instanceof Error ? err.message : 'The request failed' }))

    return () => {
      cancelled = true
    }
  }, [isOpen, graphId, provided, reloadToken])

  return useMemo((): SideState => {
    if (provided) return { status: 'ready', contents: provided }
    if (!graphId) return { status: 'none', contents: null }
    if (read?.graphId !== graphId || read.token !== reloadToken) return { status: 'loading', contents: null }
    return read.contents
      ? { status: 'ready', contents: read.contents }
      : { status: 'failed', contents: null, error: read.error ?? '' }
  }, [provided, graphId, read, reloadToken])
}

/**
 * "Compare branches": a baseline graph and a counterfactual branch side by
 * side, aligned at the point of divergence, with the merge and forward
 * simulation reachable from the same place.
 */
export const BranchComparisonModal: React.FC<BranchComparisonModalProps> = ({
  isOpen,
  onClose,
  initialBaselineGraphId,
  initialCounterfactualGraphId,
  originalGraphName,
  copiedGraphName,
  originalData,
  copiedData,
}) => {
  const activeGraphId = useActiveGraphId()
  const { data: graphsData } = useGraphs()
  const graphList = useMemo(() => comparableGraphs(graphsData?.graphs ?? []), [graphsData])
  const switchGraphMutation = useSwitchGraph()

  const baseId = useId()
  const tabRefs = useRef<Partial<Record<ActiveTab, HTMLButtonElement | null>>>({})

  const [activeTab, setActiveTab] = useState<ActiveTab>('timeline')
  const [showNextSteps, setShowNextSteps] = useState(false)
  // Opens on what differs: the shared history would bury the few changes.
  const [diffFilter, setDiffFilter] = useState<DiffFilter>('changes')

  const [baselineGraphId, setBaselineGraphId] = useState<string>('')
  const [counterfactualGraphId, setCounterfactualGraphId] = useState<string>('')

  // Bumped after a simulation run, a merge or a restore so both graphs are
  // fetched again: a simulation writes to the branch, a merge or restore to
  // the baseline.
  const [reloadToken, setReloadToken] = useState(0)
  const reload = useCallback(() => setReloadToken(token => token + 1), [])
  // Merging is a step of this dialog, not a second dialog stacked on it: the
  // comparison is what the merge is decided from, and "Back" returns to it.
  const [step, setStep] = useState<'compare' | 'merge'>('compare')
  // While the merge writes, Escape must not close the dialog under it.
  const [mergeWriting, setMergeWriting] = useState(false)
  useEffect(() => {
    if (!isOpen) {
      setStep('compare')
      setMergeWriting(false)
    }
  }, [isOpen])
  // Back from the merge step lands on the button that opened it.
  const mergeOpenerRef = useRef<HTMLButtonElement>(null)
  const returnFocusToOpener = useRef(false)
  const baselineSelectRef = useRef<HTMLSelectElement>(null)
  const backToComparison = useCallback(() => {
    returnFocusToOpener.current = true
    setStep('compare')
  }, [])
  useEffect(() => {
    if (step === 'compare' && returnFocusToOpener.current) {
      returnFocusToOpener.current = false
      mergeOpenerRef.current?.focus()
    }
  }, [step])

  // Pick the graphs to compare once per opening (and again only if the
  // caller asks for other ones). Each side is picked once: a refetch of the
  // graph list -- a merge causes one -- used to reset both, wiping the merge's
  // outcome and its undo.
  const seeded = useRef({ for: '', baseline: false, counterfactual: false })
  useEffect(() => {
    const key = `${initialBaselineGraphId ?? ''}|${initialCounterfactualGraphId ?? ''}`
    if (!isOpen) {
      seeded.current = { for: '', baseline: false, counterfactual: false }
      return
    }
    if (seeded.current.for !== key) seeded.current = { for: key, baseline: false, counterfactual: false }

    const pair = defaultPair(graphList, activeGraphId, {
      baseline: initialBaselineGraphId,
      branch: initialCounterfactualGraphId,
    })
    if (!seeded.current.baseline && pair.baseline) {
      setBaselineGraphId(pair.baseline)
      seeded.current.baseline = true
    }
    if (!seeded.current.counterfactual && pair.branch) {
      setCounterfactualGraphId(pair.branch)
      seeded.current.counterfactual = true
    }
  }, [isOpen, initialBaselineGraphId, initialCounterfactualGraphId, activeGraphId, graphList])

  const baselineSide = useGraphData(isOpen, baselineGraphId, originalData, reloadToken)
  const counterfactualSide = useGraphData(isOpen, counterfactualGraphId, copiedData, reloadToken)
  const baselineData = baselineSide.contents ?? NOTHING
  const counterfactualData = counterfactualSide.contents ?? NOTHING

  // Each graph's own world calendar, not the open graph's: comparing two other
  // graphs must not label their dates in a third one's years. A graph of the
  // open graph's world is shown in the calendar the viewer picked, and one
  // missing from the list falls back to the open graph's (subscribed, so it updates).
  const activeCalendar = useWorldCalendar()
  const viewOf = useViewOfCalendars()
  const calendars = useMemo<ComparisonCalendars>(() => {
    const stored = (id: string) => {
      const graph = graphList.find(g => g.id === id)
      return graph ? storedCalendarSet(graph.calendar) : undefined
    }
    const sides = { baseline: stored(baselineGraphId), counterfactual: stored(counterfactualGraphId) }
    const shown = (set: ReturnType<typeof stored>) => (set === undefined ? activeCalendar : viewOf(set))
    return {
      baseline: shown(sides.baseline),
      counterfactual: shown(sides.counterfactual),
      ...(sides.baseline !== undefined && sides.counterfactual !== undefined
        ? { stored: { baseline: sides.baseline, counterfactual: sides.counterfactual } }
        : {}),
    }
  }, [graphList, baselineGraphId, counterfactualGraphId, activeCalendar, viewOf])
  const calendarsDiffer = !sameCalendarSet(calendars.baseline, calendars.counterfactual)
  /** The calendar for a date from one side, or one both share (see comparisonCalendar). */
  const calendarFor = useCallback((item: Parameters<typeof calendarOfItem>[0]) => calendarOfItem(item, calendars), [calendars])

  // Compute divergence analysis between baseline and counterfactual datasets
  const divergenceAnalysis = useMemo(() => {
    return analyzeEventDivergence(baselineData.events, counterfactualData.events, calendars)
  }, [baselineData.events, counterfactualData.events, calendars])

  const relationshipDiff = useMemo(() => {
    return analyzeRelationshipDivergence(baselineData.relationships, counterfactualData.relationships)
  }, [baselineData.relationships, counterfactualData.relationships])

  const arcDiff = useMemo(
    () => analyzeArcDivergence(baselineData.arcs, counterfactualData.arcs, calendars),
    [baselineData.arcs, counterfactualData.arcs, calendars]
  )

  const { items: eventDiffItems, metrics } = divergenceAnalysis

  /** What the ids in the records are called; the branch's names win, as it is the one described. */
  const names = useMemo(() => {
    const known = new Map<string, string>()
    for (const data of [baselineData, counterfactualData]) {
      for (const event of data.events) known.set(event.id, event.description)
      for (const arc of data.arcs) known.set(arc.id, arc.name)
    }
    return known
  }, [baselineData, counterfactualData])

  const otherDifferences = useMemo((): OtherDifference[] => {
    const nameOf = (id: string) => names.get(id) ?? id
    const what = (status: OtherDifference['status'], changed: () => string) =>
      status === 'divergent_added' ? 'Only in the branch' : status === 'baseline_only' ? 'Not in the branch' : changed()
    const statusOf = (status: 'added' | 'removed' | 'modified' | 'weight_changed'): OtherDifference['status'] =>
      status === 'added' ? 'divergent_added' : status === 'removed' ? 'baseline_only' : 'modified'
    return [
      ...arcDiff.flatMap((item): OtherDifference[] => {
        if (item.status === 'shared') return []
        const status = statusOf(item.status)
        return [{
          key: `arc:${item.id}`,
          kind: 'Arc',
          status,
          label: (item.counterfactualArc ?? item.baselineArc)?.name ?? item.id,
          what: what(status, () => describeChanges(item.changes ?? [], item.baselineArc, item.counterfactualArc, names, calendars)),
        }]
      }),
      ...relationshipDiff.flatMap((item): OtherDifference[] => {
        if (item.status === 'shared') return []
        const status = statusOf(item.status)
        return [{
          key: `link:${item.id}`,
          kind: 'Causal link',
          status,
          label: `${nameOf(item.causeEventId)} → ${nameOf(item.effectEventId)}`,
          what: what(status, () => describeChanges(item.changes ?? [], item.baselineRel, item.counterfactualRel, names, calendars)),
        }]
      }),
    ]
  }, [arcDiff, relationshipDiff, names, calendars])

  /** Without a point of divergence the same things happen in both, which is not to say the graphs are the same. */
  const detailsDiffer = useMemo(() => {
    const counts = [
      [metrics.modifiedEventsCount, 'event'],
      [otherDifferences.filter(each => each.kind === 'Arc').length, 'arc'],
      [otherDifferences.filter(each => each.kind === 'Causal link').length, 'causal link'],
    ] as const
    const total = counts.reduce((sum, [count]) => sum + count, 0)
    if (total === 0) return null
    return `${joinList(counts.flatMap(([count, noun]) => (count > 0 ? [countNoun(count, noun)] : [])))} ${total === 1 ? 'differs' : 'differ'}`
  }, [metrics.modifiedEventsCount, otherDifferences])

  // What only the branch has, for the causal tab's diff colouring.
  const branchAddedIds = useMemo(
    () => [
      ...eventDiffItems.filter(i => i.status === 'divergent_added').map(i => i.id),
      ...relationshipDiff.filter(r => r.status === 'added').map(r => r.id),
    ],
    [eventDiffItems, relationshipDiff]
  )

  // Names of selected graphs
  const resolvedBaselineName = useMemo(() => {
    if (originalGraphName) return originalGraphName
    const found = graphList?.find(g => g.id === baselineGraphId)
    return found ? (found.branchName || found.name) : 'Baseline'
  }, [originalGraphName, graphList, baselineGraphId])

  // A branch by its own name and what it branches from, as everywhere else:
  // "Clerks Prevail (branch of The Engine Age)".
  const optionLabel = useCallback(
    (g: { id: string; name: string; parentGraphId?: string }) => {
      const parent = g.parentGraphId ? graphList?.find(other => other.id === g.parentGraphId) ?? null : null
      return parent ? `${branchLabel(g as Parameters<typeof branchLabel>[0], parent)} (branch of ${parent.name})` : g.name
    },
    [graphList]
  )

  const resolvedCounterfactualName = useMemo(() => {
    if (copiedGraphName) return copiedGraphName
    const found = graphList?.find(g => g.id === counterfactualGraphId)
    if (!found) return 'Branch'
    // Its own name, as in the graph selector ("Clerks Prevail", not
    // "The Engine Age — Clerks Prevail"): the baseline is named beside it.
    const parent = found.parentGraphId ? graphList?.find(g => g.id === found.parentGraphId) ?? null : null
    return branchLabel(found, parent)
  }, [copiedGraphName, graphList, counterfactualGraphId])

  // Filtered event diff items
  const filteredEventDiff = useMemo(() => {
    switch (diffFilter) {
      case 'changes':
        return eventDiffItems.filter(i => i.status !== 'shared')
      case 'divergent':
        return eventDiffItems.filter(i => i.status === 'divergent_added')
      case 'shared':
        return eventDiffItems.filter(i => i.status === 'shared')
      case 'baseline_only':
        return eventDiffItems.filter(i => i.status === 'baseline_only')
      case 'modified':
        return eventDiffItems.filter(i => i.status === 'modified')
      default:
        return eventDiffItems
    }
  }, [eventDiffItems, diffFilter])

  /** The arcs and links the same filter shows; the shared ones are not listed. */
  const shownOthers = useMemo(
    () => otherDifferences.filter(each => diffFilter === 'changes' || diffFilter === 'all' || each.status === diffFilter),
    [otherDifferences, diffFilter]
  )

  // Point of Divergence event ID (if applicable) for CausalGraph highlighting
  const podEventIds = useMemo(() => {
    if (!metrics.pointOfDivergence?.event?.id) return []
    return [metrics.pointOfDivergence.event.id]
  }, [metrics.pointOfDivergence])

  const handleSwitchToBranch = useCallback(() => {
    if (!counterfactualGraphId) return
    switchGraphMutation.mutate(counterfactualGraphId, {
      onSuccess: () => {
        onClose()
      },
    })
  }, [counterfactualGraphId, switchGraphMutation, onClose])

  /** Arrow keys, Home and End move between tabs and select the one reached. */
  const handleTabKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    const index = TABS.findIndex(tab => tab.id === activeTab)
    let next: number | null = null
    if (event.key === 'ArrowRight') next = (index + 1) % TABS.length
    else if (event.key === 'ArrowLeft') next = (index - 1 + TABS.length) % TABS.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = TABS.length - 1
    if (next === null) return
    event.preventDefault()
    const nextTab = TABS[next]
    if (!nextTab) return
    setActiveTab(nextTab.id)
    tabRefs.current[nextTab.id]?.focus()
  }, [activeTab])

  const merging = useKeyAccess('write:graphs')

  if (!isOpen) return null

  const sameGraph = Boolean(baselineGraphId && baselineGraphId === counterfactualGraphId) && !(originalData && copiedData)
  const failed = [
    baselineSide.status === 'failed' ? { name: resolvedBaselineName, error: baselineSide.error } : null,
    counterfactualSide.status === 'failed' ? { name: resolvedCounterfactualName, error: counterfactualSide.error } : null,
  ].filter(side => side !== null)
  const isLoading = failed.length === 0 && (baselineSide.status === 'loading' || counterfactualSide.status === 'loading')
  // Nothing is said about the two, and no merge is offered, until both are read whole.
  const ready = baselineSide.status === 'ready' && counterfactualSide.status === 'ready' && !sameGraph
  const relation = relationOf(graphsData?.graphs ?? [], baselineGraphId, counterfactualGraphId)
  const canMerge = ready && Boolean(baselineGraphId && counterfactualGraphId && baselineGraphId !== counterfactualGraphId)
  const canSwitch = Boolean(counterfactualGraphId && counterfactualGraphId !== activeGraphId)
  const panelId = `${baseId}-panel`
  const tabId = (id: ActiveTab) => `${baseId}-tab-${id}`
  const newCausalLinks = relationshipDiff.filter(r => r.status === 'added').length

  // Comparing is read-only; what you can do next is set apart on the left
  // as "Next step", and on a phone folds into one disclosure so the chart
  // keeps the screen.
  const nextSteps = (canSwitch || canMerge) && (
    <>
        {canSwitch && (
          <button
            type="button"
            onClick={handleSwitchToBranch}
            disabled={switchGraphMutation.isPending}
            className={SECONDARY_BUTTON}
          >
            {switchGraphMutation.isPending ? 'Opening…' : 'Open this branch'}
          </button>
        )}
        {/* Secondary, not primary: this dialog is opened to compare, and the
            filled button is where a curious click lands. The merge step that
            follows carries its own confirmation. */}
        {canMerge && (
          <button ref={mergeOpenerRef} type="button" onClick={() => setStep('merge')} className={SECONDARY_BUTTON} {...gated(merging)}>
            {relation === 'unrelated' ? 'Merge unrelated graph…' : 'Merge into baseline…'}
          </button>
        )}
    </>
  )

  const footer = (
    <div className={FOOTER_ROW}>
      {nextSteps && (
        <div className="min-w-0">
          <button
            type="button"
            onClick={() => setShowNextSteps(open => !open)}
            aria-expanded={showNextSteps}
            aria-controls={`${baseId}-next-steps`}
            className="rounded-md px-1 py-2 text-sm font-medium text-ink-secondary hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected sm:hidden"
          >
            <span className="inline-flex items-center gap-1">
              Next step: switch or merge
              <svg className={`h-3.5 w-3.5 transition-transform ${showNextSteps ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
              </svg>
            </span>
          </button>
          <div
            id={`${baseId}-next-steps`}
            className={`${showNextSteps ? 'flex' : 'hidden'} mt-2 flex-col gap-2 sm:mt-0 sm:flex sm:flex-row sm:items-center`}
          >
            <span className="hidden text-xs font-medium text-ink-muted sm:inline">Next step</span>
            {nextSteps}
          </div>
        </div>
      )}
      <div className={FOOTER_ACTIONS}>
        <button type="button" onClick={onClose} className={SECONDARY_BUTTON}>
          Close
        </button>
      </div>
    </div>
  )

  return (
    <>
      <ModalBase
        isOpen={isOpen}
        // In the merge step, Escape steps back to the comparison.
        onClose={step === 'merge' ? backToComparison : onClose}
        title="Compare branches"
        size="full"
        // ModalBase's widest fixed size is 4xl; the dual-lane canvas wants more.
        className="[&>div:last-child]:max-w-6xl"
        // The merge step brings its own action row.
        footer={step === 'merge' ? undefined : footer}
        closeOnEscape={!mergeWriting}
        showCloseButton={step !== 'merge'}
      >
        {step === 'merge' ? (
          <BranchMergeModal
            presentation="inline"
            isOpen
            onClose={backToComparison}
            cancelLabel="Back to comparison"
            onBusyChange={setMergeWriting}
            targetGraphId={baselineGraphId}
            targetGraphName={resolvedBaselineName}
            sourceGraphId={counterfactualGraphId}
            sourceGraphName={resolvedCounterfactualName}
            targetData={baselineData}
            sourceData={counterfactualData}
            calendars={calendars}
            onMerged={reload}
            onStale={reload}
            onRestored={reload}
          />
        ) : (
        <div className="space-y-4 text-sm text-ink">
          {/* On a phone the intro and the figures fold away (one summary line
              instead) so the comparison itself starts on screen. */}
          <p className="text-ink-secondary max-sm:hidden">
            Baseline and counterfactual side by side, aligned at the point of divergence.
          </p>

          {/* Graph selection: side by side from sm, stacked on a phone */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:max-w-2xl">
            <div className="flex flex-col gap-1 min-w-0">
              <label htmlFor={`${baseId}-baseline`} className="text-xs font-semibold text-ink-secondary flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-baseline inline-block" aria-hidden="true" />
                Baseline
              </label>
              <select
                ref={baselineSelectRef}
                id={`${baseId}-baseline`}
                value={baselineGraphId}
                onChange={e => setBaselineGraphId(e.target.value)}
                disabled={Boolean(originalData)}
                className={`${FIELD} w-full`}
              >
                {/* None chosen, or one the list does not hold: the picker says so, not another graph's name. */}
                {!graphList.some(g => g.id === baselineGraphId) && (
                  <option value={baselineGraphId}>{baselineGraphId || originalData ? resolvedBaselineName : 'Choose a graph'}</option>
                )}
                {graphList.map(g => (
                  <option key={`base-opt-${g.id}`} value={g.id}>
                    {optionLabel(g)}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex flex-col gap-1 min-w-0">
              <label htmlFor={`${baseId}-branch`} className="text-xs font-semibold text-ink-secondary flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-divergence inline-block" aria-hidden="true" />
                Branch
              </label>
              <select
                id={`${baseId}-branch`}
                value={counterfactualGraphId}
                onChange={e => setCounterfactualGraphId(e.target.value)}
                disabled={Boolean(copiedData)}
                className={`${FIELD} w-full`}
              >
                {/* None chosen, or one the list does not hold: the picker says so, not another graph's name. */}
                {!graphList.some(g => g.id === counterfactualGraphId) && (
                  <option value={counterfactualGraphId}>{counterfactualGraphId || copiedData ? resolvedCounterfactualName : 'Choose a graph'}</option>
                )}
                {graphList.map(g => (
                  <option key={`cf-opt-${g.id}`} value={g.id}>
                    {optionLabel(g)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {failed.length > 0 && (
            <div role="alert" className="text-sm text-red-800 bg-red-50 border border-red-200 rounded-md p-3 space-y-2">
              <p>
                Couldn’t load {joinList(failed.map(side => quoted(side.name)))}, so there is nothing to compare yet.
              </p>
              {failed[0]?.error && <p>{failed[0].error}</p>}
              <button type="button" onClick={reload} className={SECONDARY_BUTTON}>
                Try again
              </button>
            </div>
          )}

          {sameGraph && <p className="text-ink-secondary">Choose two different graphs to compare.</p>}
          {!sameGraph && (baselineSide.status === 'none' || counterfactualSide.status === 'none') && (
            <p className="text-ink-secondary">
              {baselineGraphId && !counterfactualGraphId
                ? `Choose the graph to compare with ${quoted(resolvedBaselineName)}.`
                : 'Choose the two graphs to compare.'}
            </p>
          )}

          {isLoading && !sameGraph && (
            <div role="status" className="flex items-center justify-center gap-3 py-24 text-ink-secondary">
              <svg className="animate-spin h-5 w-5 text-baseline" viewBox="0 0 24 24" aria-hidden="true">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" fill="none" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
              </svg>
              Loading both histories…
            </div>
          )}

          {ready && relation === 'unrelated' && (
            <p role="note" className="rounded-md border border-line bg-subtle p-3 text-ink">
              {quoted(resolvedCounterfactualName)} is not a branch of {quoted(resolvedBaselineName)}. Merging would pour
              all of {quoted(resolvedCounterfactualName)} into {quoted(resolvedBaselineName)}.
            </p>
          )}
          {ready && relation === 'reversed' && (
            <div role="note" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-subtle p-3 text-ink">
              <p>
                This is the other way round: {quoted(resolvedBaselineName)} is the branch, made from{' '}
                {quoted(resolvedCounterfactualName)}.
              </p>
              {!originalData && !copiedData && !originalGraphName && !copiedGraphName && (
                <button
                  type="button"
                  onClick={() => {
                    setBaselineGraphId(counterfactualGraphId)
                    setCounterfactualGraphId(baselineGraphId)
                    // This button goes with the note: on to what it changed.
                    baselineSelectRef.current?.focus()
                  }}
                  className={SECONDARY_BUTTON}
                >
                  Swap sides
                </button>
              )}
            </div>
          )}

          {ready && (
          <>
          {/* At-a-glance figures: one rule-separated strip, two columns on a
              phone, four in a row from md */}
          <p className="sm:hidden border-y border-line py-2 text-xs text-ink-secondary">
            {metrics.pointOfDivergence
              ? <>Splits <span className="font-mono-code text-ink">{formatDivergenceDate(metrics.pointOfDivergence, calendarFor({ status: metrics.pointOfDivergence.type, place: metrics.pointOfDivergence.place }))}</span> · {countNoun(metrics.divergentEventsCount, 'event')} added · {countNoun(newCausalLinks, 'new link')}</>
              : detailsDiffer
                ? `No point of divergence: the same things happen in both, but ${detailsDiffer}.`
                : 'No point of divergence: the two graphs are the same.'}
          </p>
          {calendarsDiffer && (
            <p className="text-xs text-ink-muted">
              {eventDiffItems.some(({ place }) => place !== undefined)
                ? 'These graphs have different calendars, which write the same dates at other times. Events are lined up by their dates.'
                : 'These graphs count years differently: each graph’s own events show its calendar’s years, and dates they share show stored years.'}
            </p>
          )}
          <dl className="max-sm:hidden grid grid-cols-2 md:grid-cols-4 gap-x-4 gap-y-3 py-3 border-y border-line md:gap-x-0 md:divide-x md:divide-line">
            <div className={STAT}>
              <dt className="text-xs text-ink-muted flex items-center gap-1.5">
                <DivergenceDiamond />
                Point of divergence
              </dt>
              <dd className="mt-1 font-semibold font-mono-code truncate">
                {metrics.pointOfDivergence
                  ? formatDivergenceDate(metrics.pointOfDivergence, calendarFor({ status: metrics.pointOfDivergence.type, place: metrics.pointOfDivergence.place }))
                  : 'None'}
              </dd>
              <dd className={`text-xs text-ink-secondary mt-0.5 ${metrics.pointOfDivergence ? 'truncate' : ''}`}>
                {metrics.pointOfDivergence
                  ? metrics.pointOfDivergence.description
                  : detailsDiffer
                    ? `The same things happen, but ${detailsDiffer}`
                    : 'The two graphs are the same'}
              </dd>
            </div>
            <div className={STAT}>
              <dt className="text-xs text-ink-muted">Shared history</dt>
              <dd className="mt-1 font-semibold">
                <span className="font-mono-code">{metrics.sharedEventsCount}</span>{' '}
                {metrics.sharedEventsCount === 1 ? 'event' : 'events'}
              </dd>
              <dd className="text-xs text-ink-secondary mt-0.5">
                {metrics.pointOfDivergence ? 'In both, before the split' : 'The same in both'}
              </dd>
            </div>
            <div className={STAT}>
              <dt className="text-xs text-ink-muted">Branch changes</dt>
              <dd className="mt-1 font-semibold">
                {/* A count, not a percentage: "2 added (9.5%)" dressed a small
                    number up as a rate. */}
                <span className="font-mono-code">{metrics.divergentEventsCount}</span>{' '}
                {metrics.divergentEventsCount === 1 ? 'event' : 'events'} added
              </dd>
              <dd className="text-xs text-ink-secondary mt-0.5">
                {metrics.modifiedEventsCount} changed · {metrics.baselineOnlyEventsCount} only in baseline
              </dd>
            </div>
            <div className={STAT}>
              <dt className="text-xs text-ink-muted">Causal links in branch</dt>
              <dd className="mt-1 font-semibold">
                <span className="font-mono-code">{counterfactualData.relationships.length}</span>
              </dd>
              <dd className="text-xs text-ink-secondary mt-0.5">
                {newCausalLinks} new · {relationshipDiff.filter(r => r.status === 'weight_changed' || r.status === 'modified').length} changed ·{' '}
                {relationshipDiff.filter(r => r.status === 'removed').length} only in baseline
              </dd>
            </div>
          </dl>

          {/* View tabs */}
          <div
            role="tablist"
            aria-label="Comparison views"
            onKeyDown={handleTabKeyDown}
            // One row that scrolls sideways when the sheet is too narrow for
            // all five; the rule under it is an inset shadow so the selected
            // tab's underline can sit on it without overflowing the scroller.
            className="flex overflow-x-auto [scrollbar-width:thin] shadow-[inset_0_-1px_0_var(--border-subtle)]"
          >
            {TABS.map(tab => {
              const selected = activeTab === tab.id
              return (
                <button
                  key={tab.id}
                  ref={element => {
                    tabRefs.current[tab.id] = element
                  }}
                  type="button"
                  role="tab"
                  id={tabId(tab.id)}
                  aria-selected={selected}
                  aria-controls={panelId}
                  // The dialog opens on the comparison, not on the Baseline
                  // select (whose focus ring was the first thing on screen).
                  data-autofocus={selected ? '' : undefined}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => setActiveTab(tab.id)}
                  className={`shrink-0 whitespace-nowrap py-2.5 px-3 text-sm font-medium border-b-2 transition-colors flex items-center gap-1.5 ${
                    selected
                      ? 'border-selected text-ink'
                      : 'border-transparent text-ink-secondary hover:text-ink'
                  }`}
                >
                  {tab.icon}
                  {tab.label}
                </button>
              )
            })}
          </div>

          <div
            role="tabpanel"
            id={panelId}
            aria-labelledby={tabId(activeTab)}
            tabIndex={-1}
            // One height for every view, so switching tabs never resizes the
            // dialog: as tall as the viewport leaves room for (between 20 and
            // 32rem), scrolling inside. In the full-screen sheet below lg the
            // sheet itself scrolls, so the panel takes its natural height.
            className="focus:outline-none lg:h-[clamp(20rem,calc(100vh-31rem),32rem)] lg:overflow-y-auto"
          >
              <>
                {activeTab === 'timeline' && (
                  <CounterfactualTimelineCanvas
                    focusDivergence
                    baselineName={resolvedBaselineName}
                    counterfactualName={resolvedCounterfactualName}
                    baselineEvents={baselineData.events}
                    counterfactualEvents={counterfactualData.events}
                    baselineCalendar={calendars.baseline}
                    counterfactualCalendar={calendars.counterfactual}
                    width={1020}
                    height={320}
                  />
                )}

                {activeTab === 'causal' && (
                  // A fixed height in the sheet (the graph canvas needs one to
                  // lay out); the panel's height from lg.
                  <div className="h-[26rem] lg:h-full flex flex-col">
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                      <p className="text-sm font-semibold">
                        What {quoted(resolvedCounterfactualName)} changes in the causal graph
                      </p>
                      {/* The point of divergence is in the graph's own legend
                          below; here only what this tab adds. */}
                      <span className="text-xs text-ink-secondary flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span className="flex items-center gap-1.5">
                          <svg width="22" height="8" viewBox="0 0 22 8" aria-hidden="true">
                            <line x1="1" y1="4" x2="21" y2="4" stroke="var(--accent-divergence)" strokeWidth="2.5" />
                          </svg>
                          Only in the branch ({branchAddedIds.length})
                        </span>
                      </span>
                    </div>
                    <div className="flex-1 min-h-0 relative rounded-md bg-subtle">
                      {/* A read-only preview: the branch's links are edited in
                          the Causal Graph view, not from inside a comparison. */}
                      <CausalGraphComponent
                        readOnly
                        // The branch's positions are not the open graph's
                        persistPositions={false}
                        events={counterfactualData.events}
                        causalRelationships={counterfactualData.relationships}
                        divergenceEventIds={podEventIds}
                        branchAddedIds={branchAddedIds}
                        calendar={calendars.counterfactual}
                        canvasMinHeight={0}
                        className="h-full w-full"
                        showLayoutManager={true}
                        showOverview={false}
                        showPerformanceManager={false}
                        enablePathExploration={false}
                        enableSuggestions={false}
                        showSuggestionManager={false}
                      />
                    </div>
                  </div>
                )}

                {activeTab === 'diff' && (
                  <div className="flex flex-col gap-3 lg:h-full">
                    <div role="group" aria-label="Show events" className="flex flex-wrap items-center gap-2">
                      {/* A filter with nothing in it is not offered ("Changed (0)"),
                          unless it is the one showing. */}
                      {(['changes', 'all', 'divergent', 'shared', 'baseline_only', 'modified'] as DiffFilter[])
                        .filter(filter => {
                          const count =
                            filter === 'changes' ? eventDiffItems.filter(i => i.status !== 'shared').length
                            : filter === 'all' ? eventDiffItems.length
                            : filter === 'divergent' ? metrics.divergentEventsCount
                            : filter === 'shared' ? metrics.sharedEventsCount
                            : filter === 'baseline_only' ? metrics.baselineOnlyEventsCount
                            : metrics.modifiedEventsCount
                          return count > 0 || filter === diffFilter
                        })
                        .map(filter => {
                        const pressed = diffFilter === filter
                        return (
                          <button
                            key={filter}
                            type="button"
                            aria-pressed={pressed}
                            onClick={() => setDiffFilter(filter)}
                            className={`text-xs px-2.5 py-1 rounded-full font-medium border transition-colors ${
                              pressed
                                ? 'bg-selected/10 border-selected text-ink'
                                : 'bg-card border-line text-ink-secondary hover:bg-subtle'
                            }`}
                          >
                            {filter === 'changes' && `Changes (${eventDiffItems.filter(i => i.status !== 'shared').length})`}
                            {filter === 'all' && `All (${eventDiffItems.length})`}
                            {filter === 'divergent' && `Added in branch (${metrics.divergentEventsCount})`}
                            {filter === 'shared' && `Shared (${metrics.sharedEventsCount})`}
                            {filter === 'baseline_only' && `Only in baseline (${metrics.baselineOnlyEventsCount})`}
                            {filter === 'modified' && `Changed (${metrics.modifiedEventsCount})`}
                          </button>
                        )
                      })}
                    </div>

                    {/* Scrolls both ways: five columns are wider than a phone. */}
                    <div className="max-h-96 lg:max-h-none lg:flex-1 lg:min-h-0 overflow-auto border-y border-line">
                      <table className="min-w-full divide-y divide-line text-xs">
                        <thead className="bg-subtle sticky top-0">
                          <tr>
                            <th scope="col" className="px-3 py-2 text-left font-semibold text-ink-secondary">Date</th>
                            <th scope="col" className="px-3 py-2 text-left font-semibold text-ink-secondary">Status</th>
                            <th scope="col" className="px-3 py-2 text-left font-semibold text-ink-secondary">Event</th>
                            <th scope="col" className="px-3 py-2 text-left font-semibold text-ink-secondary">Actor → target</th>
                            <th scope="col" className="px-3 py-2 text-left font-semibold text-ink-secondary">What changed</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-line">
                          {filteredEventDiff.length === 0 ? (
                            <tr>
                              <td colSpan={5} className="text-center py-8 text-ink-secondary">
                                {diffFilter === 'changes' ? 'No event differs' : 'No events match this filter'}
                              </td>
                            </tr>
                          ) : (
                            filteredEventDiff.map(item => {
                              const event = item.counterfactualEvent || item.baselineEvent
                              const badge = STATUS_BADGES[item.status]
                              return (
                                <tr key={`diff-row-${item.id}`} className="hover:bg-subtle">
                                  <td className="px-3 py-2 text-ink-secondary whitespace-nowrap font-mono-code">
                                    {formatEventDate(event ?? item, undefined, calendarFor(item))}
                                  </td>
                                  <td className="px-3 py-2 whitespace-nowrap">
                                    <span className={`px-2 py-0.5 rounded-full text-xs font-medium border ${badge.className}`}>
                                      {badge.label}
                                    </span>
                                  </td>
                                  <td className="px-3 py-2 font-medium text-ink min-w-48">
                                    {event?.description || item.id}
                                  </td>
                                  <td className="px-3 py-2 text-ink-secondary">
                                    {event ? `${event.actor} → ${event.target}` : '—'}
                                  </td>
                                  <td className="px-3 py-2 text-ink-secondary">
                                    {describeDifference(item, names, calendars)}
                                  </td>
                                </tr>
                              )
                            })
                          )}
                        </tbody>
                      </table>
                      {shownOthers.length > 0 && (
                        <section aria-labelledby={`${baseId}-others`}>
                          <h3 id={`${baseId}-others`} className="border-t border-line px-3 pt-4 pb-2 text-sm font-semibold text-ink">
                            Arcs and causal links ({shownOthers.length})
                          </h3>
                          <ul className="divide-y divide-line border-t border-line text-xs">
                            {shownOthers.map(each => (
                              <li key={each.key} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-3 py-2">
                                <span className={`shrink-0 rounded-full border px-2 py-0.5 font-medium ${STATUS_BADGES[each.status].className}`}>
                                  {STATUS_BADGES[each.status].label}
                                </span>
                                <span className="min-w-0 break-words font-medium text-ink">
                                  {each.label} <span className="font-normal text-ink-muted">({each.kind.toLowerCase()})</span>
                                </span>
                                <span className="min-w-0 break-words text-ink-secondary">{each.what}</span>
                              </li>
                            ))}
                          </ul>
                        </section>
                      )}
                    </div>
                  </div>
                )}

                {activeTab === 'summary' && (
                  // The story of the branch in words, not the header's figures
                  // again: where it splits, then what it adds, changes and drops.
                  <div className="space-y-5 break-words text-sm">
                    <p className="text-base text-ink [text-wrap:pretty]">
                      {metrics.pointOfDivergence ? (
                        <>
                          {quoted(resolvedCounterfactualName)} follows {quoted(resolvedBaselineName)} until{' '}
                          <strong className="font-mono-code">
                            {formatDivergenceDate(metrics.pointOfDivergence, calendarFor({ status: metrics.pointOfDivergence.type, place: metrics.pointOfDivergence.place }))}
                          </strong>
                          {' '}({countNoun(metrics.sharedEventsCount, 'shared event')}), then goes its own way.
                        </>
                      ) : (
                        detailsDiffer
                          ? `The same things happen in both graphs, so there is no point of divergence, but ${detailsDiffer}.`
                          : 'These graphs are the same: their events, arcs and causal links.'
                      )}
                    </p>
                    {([
                      ['What the branch adds', 'divergent_added'],
                      ['What differs', 'modified'],
                      ['Only in the baseline', 'baseline_only'],
                    ] as const).map(([heading, status]) => {
                      const items = eventDiffItems.filter(i => i.status === status)
                      if (items.length === 0) return null
                      return (
                        <section key={status}>
                          <h3 className="text-base font-semibold text-ink">{heading}</h3>
                          <ol className="mt-2 space-y-1.5 border-l border-line pl-4">
                            {items.map(item => {
                              const event = item.counterfactualEvent || item.baselineEvent
                              return (
                                <li key={item.id} className="flex flex-wrap gap-x-3">
                                  <span className="w-24 shrink-0 font-mono-code text-ink-muted">{formatEventDate(event ?? item, undefined, calendarFor(item))}</span>
                                  <span className="min-w-0 flex-1 text-ink">
                                    {event?.description ?? item.id}
                                    {status === 'modified' && (
                                      <span className="block text-xs text-ink-secondary">{describeDifference(item, names, calendars)}</span>
                                    )}
                                  </span>
                                </li>
                              )
                            })}
                          </ol>
                        </section>
                      )
                    })}
                    {otherDifferences.length > 0 && (
                      <section>
                        <h3 className="text-base font-semibold text-ink">Arcs and causal links</h3>
                        <ul className="mt-2 space-y-1.5 border-l border-line pl-4">
                          {otherDifferences.map(each => (
                            <li key={each.key} className="min-w-0 break-words text-ink">
                              {each.label} <span className="text-ink-muted">({each.kind.toLowerCase()})</span>
                              <span className="block text-xs text-ink-secondary">{each.what}</span>
                            </li>
                          ))}
                        </ul>
                      </section>
                    )}
                  </div>
                )}
              </>
          </div>
          </>
          )}
        </div>
        )}
      </ModalBase>
    </>
  )
}
