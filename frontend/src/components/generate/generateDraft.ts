import { create } from 'zustand'
import type { GenerationKind } from '@/types/generation'

/**
 * What has been filled in on the Generate form: kept while the panel is
 * closed, so closing it to look something up loses nothing.
 */
export interface GenerateDraft {
  /** The graph the branch and stretch parts are about. */
  graphId: string | null
  kind: GenerationKind
  // A new history
  invented: boolean
  premise: string
  divergencePoint: string
  world: string
  useOpenCalendar: boolean
  start: string
  end: string
  graphName: string
  timelineEvents: number
  depth: number
  style: 'narrative' | 'academic' | 'concise'
  // A branch
  eventId: string | null
  whatIf: string
  /** Null until typed: the suggested name follows the event chosen. */
  branchName: string | null
  keepLater: boolean
  branchEvents: number
  // A stretch
  where: 'all' | 'arc' | 'dates'
  arcId: string
  from: string
  to: string
  expandEvents: number
}

const aboutGraph = {
  eventId: null,
  whatIf: '',
  branchName: null,
  keepLater: false,
  branchEvents: 6,
  where: 'all',
  arcId: '',
  from: '',
  to: '',
  expandEvents: 3,
} as const

const EMPTY: GenerateDraft = {
  graphId: null,
  kind: 'timeline',
  invented: false,
  premise: '',
  divergencePoint: '',
  world: '',
  useOpenCalendar: true,
  start: '',
  end: '',
  graphName: '',
  timelineEvents: 8,
  depth: 1,
  style: 'narrative',
  ...aboutGraph,
}

export const useGenerateDraft = create<GenerateDraft>(() => EMPTY)

export const editDraft = (values: Partial<GenerateDraft>): void => useGenerateDraft.setState(values)

/** The form opened on a graph: what was filled in about another one is not about this. */
export function openDraft(graphId: string | null, selectedEventId: string | null): void {
  const draft = useGenerateDraft.getState()
  if (draft.graphId !== graphId) editDraft({ graphId, ...aboutGraph, ...(graphId ? {} : { kind: 'timeline' }) })
  // An event selected since, unless a branch is already being written.
  const now = useGenerateDraft.getState()
  if (selectedEventId && now.whatIf === '' && now.branchName === null) editDraft({ eventId: selectedEventId })
}

/** The form after a run was started from it: that part is empty again. */
export function clearDraft(kind: GenerationKind): void {
  if (kind === 'timeline') {
    editDraft({ premise: '', divergencePoint: '', world: '', start: '', end: '', graphName: '' })
  } else if (kind === 'branch') editDraft({ whatIf: '', branchName: null })
  else editDraft({ from: '', to: '' })
}

/** For tests. */
export const resetDraft = (): void => useGenerateDraft.setState(EMPTY, true)
