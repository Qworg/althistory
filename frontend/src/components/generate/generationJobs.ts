/**
 * The generation runs this tab knows of, and the watching of them (#186).
 *
 * A run is a job on the server: it goes on whether or not the panel that
 * started it is open, so it is watched here, outside any component. When it
 * ends with the panel closed, a notice says so. Nothing is assumed of a run
 * the server cannot be asked about: it is shown as such.
 */

import { create } from 'zustand'
import { apiClient } from '@/services/api'
import { tellBulkWrite } from '@/services/bulkWrites'
import { getTabGraphId } from '@/services/activeGraph'
import { queryClient } from '@/components/providers/queryClient'
import { refreshGraphContent, graphKeys } from '@/hooks/useGraphs'
import { useGlobalStore } from '@/stores/globalStore'
import { useLiveChangesStore } from '@/stores/liveChangesStore'
import type { GenerationJob, GenerationRequest } from '@/types/generation'
import { runEndNotice, runName, wroteAnything } from './generationText'

/**
 * What is known of the server's side of a run: `ok`, `unreachable` for now,
 * `lost` (a restart forgets every run) or `refused` (the key was changed or
 * revoked, and may no longer read it).
 */
export type Contact = 'ok' | 'unreachable' | 'lost' | 'refused'

export interface Run {
  job: GenerationJob
  /** What the person called it; undefined for a run found on the server after a reload. */
  name?: string
  contact: Contact
  cancelling?: boolean
  /** Why a cancel was not taken. */
  cancelFailed?: string
}

interface RunsState {
  /** Newest first. */
  runs: Run[]
  /** How many panels are showing them: with none, a run's end is announced. */
  watchers: number
}

export const useRuns = create<RunsState>(() => ({ runs: [], watchers: 0 }))

const POLL_MS = 1000
const MAX_POLL_MS = 30_000
/** Failed checks in a row before a run is shown as out of reach. */
const FAILURES_BEFORE_SAYING = 2

const timers = new Map<string, ReturnType<typeof setTimeout>>()

/** Whether the server's side of a run is over: one that was cancelled may still be stopping. */
export const isOver = (job: GenerationJob): boolean => job.status !== 'running' && !job.unwinding

const find = (id: string): Run | undefined => useRuns.getState().runs.find((run) => run.job.id === id)

function change(id: string, values: Partial<Run>): void {
  useRuns.setState(({ runs }) => ({ runs: runs.map((run) => (run.job.id === id ? { ...run, ...values } : run)) }))
}

function remember(run: Run): void {
  useRuns.setState(({ runs }) => ({ runs: [run, ...runs.filter((other) => other.job.id !== run.job.id)] }))
}

/**
 * What the run wrote is in none of the app's cached reads. `told`: how it
 * ended is said already, by a panel, a notice or the live feed.
 */
function refreshWhatItWrote(job: GenerationJob, told: boolean): void {
  void queryClient.invalidateQueries({ queryKey: graphKeys.all })
  if (job.graphId && job.graphId === getTabGraphId()) refreshGraphContent(queryClient)
  // A cancelled or failed one keeps what it had written; undo knows nothing of it.
  if (job.kind === 'expand' && job.graphId && wroteAnything(job.written)) tellBulkWrite({ what: 'Added the generated events', graphId: job.graphId, added: true, ...(told ? { saidThere: true } : {}) })
}

const isWatched = () => useRuns.getState().watchers > 0

/** The notices of runs that ended while no panel was open: the panel says the same. */
const notices: string[] = []

function announceEnd(run: Run): void {
  // The live feed tells whoever has the graph open how an expansion of it ended.
  const toldLive = run.job.kind === 'expand' && useLiveChangesStore.getState().status === 'live' && run.job.graphId === getTabGraphId()
  if (isWatched() || toldLive) return
  notices.push(
    useGlobalStore.getState().addError({ type: run.job.status === 'failed' ? 'server' : 'info', message: runEndNotice(run) })
  )
}

function check(id: string, delay: number, failures = 0): void {
  const waiting = timers.get(id)
  if (waiting) clearTimeout(waiting)
  timers.set(
    id,
    setTimeout(() => {
      timers.delete(id)
      void apiClient.generation.get(id).then(
        (job) => {
          const before = find(id)
          // Asked before a cancel that has been answered since: older than what is shown.
          if (!before || (before.job.status !== 'running' && job.status === 'running')) return
          const ended = isOver(job)
          change(id, { job, contact: 'ok', ...(ended ? { cancelling: false } : {}) })
          if (!ended) return check(id, POLL_MS)
          if (!isOver(before.job)) announceEnd(find(id)!)
          refreshWhatItWrote(job, true)
        },
        (error: unknown) => {
          const status = (error as { status?: unknown } | null)?.status
          if (status === 404) {
            change(id, { contact: 'lost', cancelling: false })
            // A graph it made, or wrote to, since it was last heard of.
            return refreshWhatItWrote(find(id)!.job, isWatched())
          }
          if (status === 401 || status === 403) return change(id, { contact: 'refused', cancelling: false })
          if (failures + 1 >= FAILURES_BEFORE_SAYING) change(id, { contact: 'unreachable' })
          check(id, Math.min(POLL_MS * 2 ** (failures + 1), MAX_POLL_MS), failures + 1)
        }
      )
    }, delay)
  )
}

/** Start a run. Throws the API's refusal, for the form to show; the run goes on when the panel closes. */
export async function startRun(request: GenerationRequest, name: string): Promise<string> {
  const job = await apiClient.generation.start(request)
  remember({ job, name, contact: 'ok' })
  check(job.id, POLL_MS / 2)
  return job.id
}

export async function cancelRun(id: string): Promise<void> {
  if (find(id)?.cancelling) return
  change(id, { cancelling: true, cancelFailed: undefined })
  try {
    const job = await apiClient.generation.cancel(id)
    change(id, { job, contact: 'ok', cancelling: false })
    // One that is still stopping is followed until it has: only then is it known what it left.
    if (!isOver(job)) return check(id, POLL_MS)
    refreshWhatItWrote(job, isWatched())
    // A run that had finished is answered without having been stopped, or its result.
    check(id, 0)
  } catch (error) {
    change(id, {
      cancelling: false,
      cancelFailed: `${runName(find(id)!)} couldn’t be cancelled: ${error instanceof Error ? error.message : 'the server didn’t answer'}`,
    })
    if (!timers.has(id)) check(id, POLL_MS)
  }
}

/** Take a run that ended off the list. What it wrote stays where it is. */
export function dismissRun(id: string): void {
  const waiting = timers.get(id)
  if (waiting) clearTimeout(waiting)
  timers.delete(id)
  dismissed.add(id)
  useRuns.setState(({ runs }) => ({ runs: runs.filter((run) => run.job.id !== id) }))
}

const dismissed = new Set<string>()

/**
 * Take in the runs the server has for this key: those started before a reload,
 * or in another tab. Only what still runs, and what ended in the last hour.
 */
export async function findRuns(now = Date.now()): Promise<void> {
  const jobs = await apiClient.generation.list()
  const recent = jobs.filter(
    (job) =>
      !job.dryRun &&
      !dismissed.has(job.id) &&
      !find(job.id) &&
      (!isOver(job) || now - Date.parse(job.updatedAt) < 60 * 60 * 1000)
  )
  if (recent.length === 0) return
  useRuns.setState(({ runs }) => ({
    runs: [...runs, ...recent.map((job): Run => ({ job, contact: 'ok' }))].sort((a, b) =>
      b.job.createdAt.localeCompare(a.job.createdAt)
    ),
  }))
  // One that ended is read once more: the list leaves its result out.
  for (const job of recent) check(job.id, isOver(job) ? 0 : POLL_MS)
}

/** Whether a panel is open, for {@link announceEnd}. Returns its end. */
export function watchRuns(): () => void {
  for (const id of notices.splice(0)) useGlobalStore.getState().removeError(id)
  useRuns.setState(({ watchers }) => ({ watchers: watchers + 1 }))
  return () => useRuns.setState(({ watchers }) => ({ watchers: watchers - 1 }))
}

/** For tests: forget every run and stop watching. */
export function resetRuns(): void {
  for (const timer of timers.values()) clearTimeout(timer)
  timers.clear()
  dismissed.clear()
  notices.length = 0
  useRuns.setState({ runs: [], watchers: 0 })
}
