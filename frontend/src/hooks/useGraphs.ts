/**
 * Graph Management Hooks
 * 
 * React Query hooks for managing multiple graphs, versions, and branching.
 */

import { useInfiniteQuery, useQuery, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { sameCalendarSet } from '@althistory/calendar'
import {
  apiClient,
  APIError,
  apiAccessProblem,
  isRefusal,
  ACTIVATION_NEEDS_ALL_GRAPHS,
  ACTIVE_GRAPH_OUTSIDE_KEY_SCOPE,
  type ApiAccessProblem,
  type GraphVersionWithEntities,
} from '@/services/api'
import { outcomeUnknown } from '@/services/failureText'
import { clearTabOwnChoice, getTabGraphId, isTabOwnChoice, setTabGraphId, subscribeTabGraph } from '@/services/activeGraph'
import { getWaitingSwitch, isGraphSwitchHeld, setWaitingSwitch, subscribeDialogHold } from '@/services/dialogHold'
import { newId } from '@/services/clientIdentity'
import { forgetUnansweredBranch, keepUnansweredBranch, unansweredBranch } from '@/services/unansweredBranches'
import { useGlobalStore } from '@/stores/globalStore'
import { graphKeys } from './graphKeys'
import { announce } from '@/components/a11y/announcer'
import { releaseGraphWrites } from '@/offline/offlineSync'
import { nextOpenGraph } from '@/components/graphs/graphTree'
import { hasActiveFilters } from '@/components/filters/filterUtils'
import { usePressureStore } from '@/stores/pressureStore'
import {
  CreateGraphRequest,
  Graph,
  UpdateGraphRequest,
  BranchGraphRequest,
  MergeGraphRequest,
  GraphStatus
} from '@/types'

export { graphKeys }

/**
 * The graph this tab has open (`services/activeGraph.ts`). Every component
 * reads the one in-memory id, so they cannot disagree, and a switch in another
 * tab does not change it behind this tab's back.
 */
export function useActiveGraphId() {
  return useSyncExternalStore(subscribeTabGraph, getTabGraphId, getTabGraphId)
}

/** The query roots that hold a graph's contents, and what is inferred from them. */
const GRAPH_CONTENT_ROOTS = [['events'], ['arcs'], ['causal'], ['inference']] as const

/**
 * Refresh everything read from a graph's contents: its events, arcs, links and
 * the pressures inferred from them. For a change to the open graph's contents
 * made without a mutation hook (a rollback, a merge, an outside switch).
 */
export function refreshGraphContent(queryClient: QueryClient): void {
  for (const queryKey of GRAPH_CONTENT_ROOTS) void queryClient.invalidateQueries({ queryKey: [...queryKey] })
}

/**
 * The one "graph changed" routine (#64): this tab now shows `graphId`, whoever
 * changed it (this tab's graph menu, or the reconciler adopting a switch made
 * in another tab, the CLI or an agent). Opens it in the tab, drops the state
 * that belonged to the previous graph, and refreshes the graph's data.
 */
export function openGraphInTab(queryClient: QueryClient, graphId: string | null): void {
  setTabGraphId(graphId)
  // Clear the selection to avoid ghost state across graphs (the graph's
  // events, arcs and links are only in its queries, keyed by graph)
  useGlobalStore.getState().clearSelection()
  // The exploration state belongs to the graph that was open: a pressure
  // selected in the previous graph would otherwise still be selected.
  usePressureStore.getState().resetForGraphSwitch()
  refreshGraphContent(queryClient)
}

/**
 * Keeps this tab's graph in step with the server's active graph.
 *
 * The active graph lives on the server, so a switch made in another tab, the
 * CLI or an agent is followed here, with a notice, through `openGraphInTab`.
 * The same holds when the tab's graph is gone (deleted from the CLI, a fresh
 * data directory, a stale browser profile): the server's answer wins, and when
 * it has no active graph, neither does the tab. Until it is followed, this
 * tab's requests still name its own graph (`X-Graph-Id`), so nothing it reads
 * or writes lands in a graph it is not showing.
 *
 * Except for a graph the tab opened for itself because its key may not
 * activate one (`isTabOwnChoice`, see useSwitchGraph): the server's active
 * graph is not this tab's by design, so it is neither followed nor announced.
 *
 * Mount once, at the layout.
 */
/** How often the server's active graph is asked for while a dialog is open. */
const HELD_CHECK_MS = 15_000

/** The server's active graph. Auth refusals are not retried: they won't change. */
function useServerActiveGraph() {
  return useQuery({
    queryKey: graphKeys.active(),
    queryFn: () => apiClient.graphs.getActive(),
    staleTime: 30000,
    retry: (failureCount, error) =>
      apiAccessProblem(error) === null && !isRefusal(error, ACTIVE_GRAPH_OUTSIDE_KEY_SCOPE) && failureCount < 3,
  })
}

/**
 * Whether the server refuses this browser (no key, a refused key, or a key
 * without permission). Shares the active-graph query, so it costs no request.
 */
export function useApiAccess(): ApiAccessProblem | null {
  const { error, data } = useServerActiveGraph()
  return blockingProblem(error, data !== undefined)
}

/**
 * The problem that stands in place of the view. A key refused while the app is
 * in use is not one: the view and a half-filled form stay, and the layout asks
 * for another key over them (#178).
 */
function blockingProblem(error: unknown, opened: boolean): ApiAccessProblem | null {
  const problem = error ? apiAccessProblem(error) : null
  return problem === 'rejected' && opened ? null : problem
}

export function useActiveGraphReconciler() {
  const queryClient = useQueryClient()
  const { data: serverActive, isSuccess, dataUpdatedAt, error } = useServerActiveGraph()
  const tabGraphId = useActiveGraphId()
  const ownTabGraph = useSyncExternalStore(subscribeTabGraph, isTabOwnChoice, isTabOwnChoice)
  // The server has an active graph, but not one this key may read (a key
  // limited to some graphs): nothing to follow, and not a key problem.
  const activeOutsideScope = !isSuccess && isRefusal(error, ACTIVE_GRAPH_OUTSIDE_KEY_SCOPE)
  // While a dialog is open a switch waits: see services/dialogHold.ts. The
  // server is asked now and then meanwhile, so the dialog can say so: a switch
  // by the CLI, an agent or another browser reaches this tab no other way.
  const held = useSyncExternalStore(subscribeDialogHold, isGraphSwitchHeld, isGraphSwitchHeld)
  useEffect(() => {
    if (!held) return
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') void queryClient.invalidateQueries({ queryKey: graphKeys.active() })
    }, HELD_CHECK_MS)
    return () => clearInterval(timer)
  }, [held, queryClient])
  useEffect(() => () => setWaitingSwitch(null), [])

  // When the server's answer cannot vouch for the tab's graph (the tab chose
  // it, or the server's graph is hidden from this key), ask after the graph
  // itself: gone (404) or no longer readable (403), the tab lets it go.
  // Only an answer given after the tab chose its graph counts: a refusal
  // cached from an earlier visit (before access came back, under another key)
  // says nothing about the graph now. Opening a graph also forgets one lost.
  const tabGraph = useGraph(ownTabGraph || activeOutsideScope ? tabGraphId : null)
  const [lostGraphId, setLostGraphId] = useState<string | null>(null)
  const choiceAt = useRef(Date.now())
  useEffect(() => {
    choiceAt.current = Date.now()
  }, [tabGraphId, ownTabGraph])
  useEffect(() => {
    setLostGraphId(null)
  }, [tabGraphId])
  useEffect(() => {
    const status = (tabGraph.error as { status?: unknown } | null)?.status
    if (!tabGraphId || (status !== 404 && status !== 403)) return
    if (tabGraph.isFetching || tabGraph.errorUpdatedAt < choiceAt.current) return
    setLostGraphId(tabGraphId)
    clearTabOwnChoice()
  }, [tabGraph.error, tabGraph.errorUpdatedAt, tabGraph.isFetching, tabGraphId])
  const wasOwnTabGraph = useRef(ownTabGraph)
  // Set when the own choice ends, and kept until the server's answer is used:
  // after a new key the active query starts over, and the answer comes later.
  const ownEndedPending = useRef(false)

  // Another tab of this browser switched graph: it remembers its choice in
  // localStorage, which fires `storage` here. Ask the server again, so the
  // comparison below sees the switch now rather than when the answer goes stale.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      // `key` is null when the storage was cleared.
      if (event.key !== null && event.key !== 'active_graph_id') return
      if (event.newValue === getTabGraphId()) return
      void queryClient.invalidateQueries({ queryKey: graphKeys.active() })
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [queryClient])

  // Keyed on the server's answer arriving, not on the local id: a switch made
  // in this tab updates both sides itself (see useSwitchGraph), and reacting
  // to the local change would race the switch and undo it. The answer itself
  // is in the key as well as its time: an answer landing in the same
  // millisecond as the switch's own record of it has the same `dataUpdatedAt`.
  // (Structural sharing keeps the object when the answer is unchanged.)
  useEffect(() => {
    // Whatever was waiting is judged again; it is recorded anew if it still waits.
    const wait = (id: string | null, name: string | null) => setWaitingSwitch({ id, name })
    const settled = () => {
      if (getWaitingSwitch()) setWaitingSwitch(null)
    }
    // The tab's own choice just ended (its graph went, or the key changed).
    if (wasOwnTabGraph.current && !ownTabGraph) ownEndedPending.current = true
    wasOwnTabGraph.current = ownTabGraph
    // The tab opened its graph for itself, because its key may not move the
    // server's active graph (useSwitchGraph). Keep it, and say nothing: the
    // server's graph differs by design, and every request this tab makes names
    // its own graph (X-Graph-Id), so the server's active graph decides nothing
    // here. That holds for a later switch outside this browser too, even to a
    // graph this key may not read: it moves the graph of header-less clients,
    // not this tab's, so it is neither followed nor announced. Opening a graph
    // the server activates ends this, and so do the graph going and a new key.
    if (isTabOwnChoice()) {
      ownEndedPending.current = false
      settled()
      return
    }
    // This tab's graph, held in memory. Not localStorage: the tab that made a
    // switch has already written it there, so comparing with it never saw an
    // outside change, and this tab kept showing one graph while the server
    // answered its requests from another.
    const localId = getTabGraphId()
    const lost = localId !== null && localId === lostGraphId
    if (!isSuccess) {
      // The server's active graph is hidden from this key: there is nothing
      // to follow. A tab keeps a graph it can read; one whose graph is gone
      // closes it, and the graph menu offers the key's own graphs.
      if (activeOutsideScope && lost) {
        if (held) return wait(null, null)
        settled()
        openGraphInTab(queryClient, null)
        useGlobalStore.getState().addError({
          type: 'info',
          message: 'The graph this tab had open is no longer available. Choose a graph from the graph menu to continue.',
        })
      }
      return
    }
    const serverId = serverActive?.id ?? null
    // A tab with no graph has nothing a dialog could be holding on to.
    if (serverId !== localId && localId !== null && held) return wait(serverId, serverActive?.name ?? null)
    settled()
    const ownEnded = ownEndedPending.current
    ownEndedPending.current = false
    if (serverId === localId) return
    if (serverActive) queryClient.setQueryData(graphKeys.detail(serverActive.id), serverActive)
    openGraphInTab(queryClient, serverId)
    // Say so when this replaces a graph the user had open: silently showing
    // a different history invites edits to the wrong one.
    if (localId) {
      const name = serverActive?.name ?? 'the active graph'
      useGlobalStore.getState().addError({
        type: 'info',
        // The active graph lives on the server, so a switch made in another
        // tab, the CLI or an agent changes it here too: say that, not only
        // that the graph changed.
        message: !serverActive
          ? 'The graph this browser last had open is no longer available. Choose a graph from the graph menu to continue.'
          : lost
            ? `The graph this tab had open is no longer available. Now showing ${name}, the server's active graph.`
            : ownEnded
              ? `Now showing ${name}, the server's active graph. The graph menu switches back.`
              : `Now showing ${name}: the active graph was changed outside this browser (another tab, the CLI or an agent). The graph menu switches back.`,
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataUpdatedAt, serverActive, ownTabGraph, activeOutsideScope, lostGraphId, held])

  return {
    /**
     * True once the server has answered and no graph is active on either side,
     * or the server's is one this key may not read and the tab has none. Not
     * while a dialog holds the tab on its graph: the view (and the form in it)
     * would be replaced under the person.
     */
    noActiveGraph:
      (isSuccess && !serverActive?.id && !ownTabGraph && !(held && tabGraphId)) || (activeOutsideScope && !tabGraphId),
    /** Set when the server refuses this browser; the view needs a key, not a graph. */
    accessProblem: blockingProblem(error, serverActive !== undefined),
    /** Whether the server has answered this browser: the app is in use, not opening. */
    opened: serverActive !== undefined,
  }
}

/**
 * Hook to list all graphs
 */
export function useGraphs(options?: { status?: GraphStatus; limit?: number; offset?: number }) {
  return useQuery({
    queryKey: graphKeys.list({ status: options?.status }),
    queryFn: () => apiClient.graphs.getAll(options),
    staleTime: 30000, // 30 seconds
  })
}

/**
 * Hook to get a single graph by ID
 */
export function useGraph(id: string | null | undefined) {
  return useQuery({
    queryKey: graphKeys.detail(id!),
    queryFn: () => apiClient.graphs.getById(id!),
    enabled: !!id,
  })
}

/**
 * Hook to get current active graph
 */
export function useActiveGraph() {
  const activeGraphId = useActiveGraphId()
  return useGraph(activeGraphId)
}

/**
 * A graph's version history, newest first, `limit` at a time: `data` is what
 * was read so far, `total` how many there are, and `fetchNextPage` reads the
 * next older ones. With `q`, only the versions the server finds for that text.
 */
export function useGraphVersions(id: string | null | undefined, limit?: number, q?: string) {
  const query = useInfiniteQuery({
    queryKey: q === undefined ? graphKeys.versions(id!) : ([...graphKeys.versions(id!), 'search', q] as const),
    queryFn: ({ pageParam }) => apiClient.graphs.getVersionPage(id!, { limit, offset: pageParam, q }),
    initialPageParam: 0,
    getNextPageParam: (last, _pages, offset) => {
      const next = offset + last.versions.length
      return last.versions.length > 0 && next < last.total ? next : undefined
    },
    select: ({ pages }) => {
      // One saved between two reads moves the rest down a place: listed once.
      const byNumber = new Map(pages.flatMap((page) => page.versions).map((version) => [version.version, version]))
      return { versions: [...byNumber.values()], total: pages[pages.length - 1]?.total ?? 0 }
    },
    enabled: !!id && q !== '',
  })
  return { ...query, data: query.data?.versions, total: query.data?.total }
}

/** The most versions the API gives at once. */
const VERSIONS_AT_ONCE = 1000

/** The newest `count` versions, however many, to add up what restoring the one below them undoes. */
export function useVersionsSince(id: string | null | undefined, count: number) {
  return useQuery({
    queryKey: [...graphKeys.versions(id ?? ''), 'since', count] as const,
    queryFn: async () => {
      // By number: a version saved meanwhile moves the others down a place.
      const read = new Map<number, GraphVersionWithEntities>()
      for (let offset = 0; offset < count; offset += VERSIONS_AT_ONCE) {
        const limit = Math.min(VERSIONS_AT_ONCE, count - offset)
        const { versions } = await apiClient.graphs.getVersionPage(id!, { limit, offset })
        for (const version of versions) read.set(version.version, version)
        if (versions.length < limit) break
      }
      return [...read.values()]
    },
    enabled: !!id && count > 0,
  })
}

/**
 * The graph's current number in Version history (the head commit), or null
 * while unknown. This is the number Version history, merge and restore speak
 * in. It is NOT `Graph.version`, which is a metadata change counter that runs
 * ahead of it (a rollback, for one, commits a new version), so showing that in
 * the header contradicted the merge dialog's "creates version 47".
 *
 * `changeCounter` (pass `graph.version`) is part of the cache key, so the head
 * is refetched whenever the graph changes.
 */
export function useGraphHeadVersion(id: string | null | undefined, changeCounter?: number): number | null {
  const query = useQuery({
    queryKey: [...graphKeys.versions(id ?? ''), 'head', changeCounter ?? null] as const,
    queryFn: async () => {
      const versions = await apiClient.graphs.getVersions(id!, 1)
      return versions[0]?.version ?? null
    },
    enabled: !!id,
  })
  return typeof query.data === 'number' ? query.data : null
}

/**
 * Hook to get graph branches
 */
export function useGraphBranches(id: string | null | undefined) {
  return useQuery({
    queryKey: graphKeys.branches(id!),
    queryFn: () => apiClient.graphs.getBranches(id!),
    enabled: !!id,
  })
}

/** A write whose dialog just closes says that it was saved. */
function sayDone(message: string): void {
  useGlobalStore.getState().addError({ type: 'info', message, passing: true })
}

/**
 * Hook to create a new graph
 */
export function useCreateGraph() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (data: CreateGraphRequest) => apiClient.graphs.create(data),
    onSuccess: (newGraph) => {
      // Invalidate and refetch graph list
      queryClient.invalidateQueries({ queryKey: graphKeys.lists() })
      // Add to cache
      queryClient.setQueryData(graphKeys.detail(newGraph.id), newGraph)
      sayDone(`Created the graph “${newGraph.name}”.`)
    },
  })
}

/** How long to wait before each look at whether a calendar was changed. */
const CALENDAR_LOOKS_MS = [0, 2_000, 5_000]

const CALENDAR_OUTCOME_UNKNOWN =
  'The server didn’t answer, so it is not known yet whether the calendar was changed. It may still be working on it: look at the graph again in a minute before you save again.'

/** The graph, once it has `calendar`; null when it does not after a few looks, or cannot be read. */
async function graphWithCalendar(id: string, calendar: UpdateGraphRequest['calendar']): Promise<Graph | null> {
  for (const wait of CALENDAR_LOOKS_MS) {
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
    const graph = await apiClient.graphs.getById(id).catch(() => null)
    if (graph && sameCalendarSet(graph.calendar ?? null, calendar ?? null)) return graph
  }
  return null
}

/**
 * Hook to update a graph
 */
export function useUpdateGraph() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ id, data }: { id: string; data: UpdateGraphRequest }) => {
      try {
        return await apiClient.graphs.update(id, data)
      } catch (error) {
        if (data.calendar === undefined || !outcomeUnknown(error)) throw error
        // No answer to a change that takes a while on a large graph: see whether it was made.
        const changed = await graphWithCalendar(id, data.calendar)
        if (changed) return changed
        throw new APIError(CALENDAR_OUTCOME_UNKNOWN, 0, 'OUTCOME_UNKNOWN')
      }
    },
    onSuccess: (updatedGraph, { data }) => {
      queryClient.setQueryData(graphKeys.detail(updatedGraph.id), updatedGraph)
      if (data.calendar !== undefined) sayDone(`${data.calendar ? 'Saved' : 'Removed'} the calendar of “${updatedGraph.name}”.`)
      queryClient.invalidateQueries({ queryKey: graphKeys.lists() })
      if (data.calendar !== undefined) {
        // A version of its own; and with the dates kept as written, the events moved.
        queryClient.invalidateQueries({ queryKey: graphKeys.versions(updatedGraph.id) })
        refreshGraphContent(queryClient)
        // Of a graph not on screen, what was read is of the calendar it had.
        if (updatedGraph.id !== getTabGraphId()) {
          for (const queryKey of GRAPH_CONTENT_ROOTS) queryClient.removeQueries({ queryKey: [...queryKey], type: 'inactive' })
        }
      }
    },
  })
}

/**
 * After a graph is deleted, restored or removed for good: the lists, and the
 * other graphs, whose original it may be (`Graph.deletedParent`).
 */
function refreshAfterDeletion(queryClient: QueryClient, graphId: string): void {
  // One still on screen (the graph is open until the next one is) keeps what it
  // shows: read again, it would only be not found.
  queryClient.removeQueries({ queryKey: graphKeys.detail(graphId), type: 'inactive' })
  void queryClient.invalidateQueries({ queryKey: graphKeys.lists() })
  void queryClient.invalidateQueries({
    queryKey: graphKeys.details(),
    predicate: ({ queryKey }) => !queryKey.includes(graphId),
  })
}

/**
 * Hook to delete a graph. It can be restored (`useRestoreGraph`).
 */
export function useDeleteGraph() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (id: string) => apiClient.graphs.delete(id),
    onSuccess: (_, deletedId) => refreshAfterDeletion(queryClient, deletedId),
  })
}

/** Bring a deleted graph back. The server makes it active when no graph was. */
export function useRestoreGraph() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (id: string) => apiClient.graphs.restore(id),
    onSuccess: (graph) => {
      refreshAfterDeletion(queryClient, graph.id)
      // Edits made in it offline waited for this.
      releaseGraphWrites(graph.id)
      void queryClient.invalidateQueries({ queryKey: graphKeys.detail(graph.id) })
      if (getTabGraphId() === null) void queryClient.invalidateQueries({ queryKey: graphKeys.active() })
    },
  })
}

/** Remove a deleted graph for good. */
export function useDeleteGraphPermanently() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) => apiClient.graphs.deletePermanently(id, name),
    onSuccess: (_, { id }) => {
      refreshAfterDeletion(queryClient, id)
      releaseGraphWrites(id)
    },
  })
}

/** How many versions a graph has; null until known. */
export function useVersionCount(id: string | null): number | null {
  const query = useQuery({
    queryKey: [...graphKeys.versions(id ?? ''), 'count'] as const,
    queryFn: () => apiClient.graphs.countVersions(id!),
    enabled: !!id,
  })
  return query.data ?? null
}

/**
 * What a graph holds at one of its versions. A version never changes, so it
 * is read once, and no refresh of the graphs reads it again: the key is apart
 * from theirs.
 */
export function useGraphContents(id: string, version: number | null) {
  return useQuery({
    queryKey: ['graph-contents', id, version] as const,
    queryFn: () => apiClient.graphs.getContents(id, version!),
    enabled: version !== null,
    staleTime: Infinity,
    // A whole copy of a graph can be large: not kept long once nothing shows it.
    gcTime: 60_000,
  })
}

/** A branch as the server answers it. */
export interface BranchMade extends Graph {
  /**
   * Set when it had been made already, by an earlier request whose answer was
   * lost, and the graph has changed since: the version it starts from.
   */
  madeFrom?: number
}

/** A graph's newest version; null when it has none or cannot be asked. */
async function newestVersion(id: string): Promise<number | null> {
  try {
    return (await apiClient.graphs.getVersions(id, 1))[0]?.version ?? null
  } catch {
    return null
  }
}

/**
 * Hook to branch a graph: POST /graphs/:id/branch with `{ name, description? }`.
 * The branch records its parent and fork point, so it can be compared with and
 * merged back into the graph it came from. (A plain copy, `useGraphCopy`, does
 * not.)
 *
 * A branch asked for again before it is known to be made, unchanged and of the
 * graph as it was, is sent with the same key: the server answers with the one
 * it made, and makes no second. Of a graph known to have changed since, it is
 * another branch. A 409 drops the key too: it cannot make this branch.
 */
export function useBranchGraph() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ id, data }: { id: string; data: BranchGraphRequest }): Promise<BranchMade> => {
      const asked = JSON.stringify([id, data.branchName, data.description, data.version])
      const before = unansweredBranch(asked)
      // A past version stays what it is; the newest one moves on.
      const fromNewest = data.version === undefined
      const head = before && fromNewest ? await newestVersion(id) : null
      const again = before !== null && (before.head === null || head === null || before.head === head)
      const key = again ? before.key : newId()
      keepUnansweredBranch(asked, { key, head: again ? before.head : head })
      if (!before && fromNewest) {
        // Asked beside the branch, which does not wait for it.
        void newestVersion(id).then((now) => {
          if (unansweredBranch(asked)?.key === key) keepUnansweredBranch(asked, { key, head: now })
        })
      }
      try {
        const branch = await apiClient.graphs.branch(id, data, key)
        forgetUnansweredBranch(asked)
        const from = branch.branchPoint
        return again && head !== null && typeof from === 'number' && from < head ? { ...branch, madeFrom: from } : branch
      } catch (error) {
        if ((error as { status?: unknown } | null)?.status === 409) forgetUnansweredBranch(asked)
        throw error
      }
    },
    onSuccess: (made, { id }) => {
      // The graph as every other reader knows it.
      const newBranch: BranchMade = { ...made }
      delete newBranch.madeFrom
      queryClient.invalidateQueries({ queryKey: graphKeys.lists() })
      queryClient.invalidateQueries({ queryKey: graphKeys.branches(id) })
      queryClient.setQueryData(graphKeys.detail(newBranch.id), newBranch)
    },
  })
}

/**
 * Hook to merge graphs
 */
export function useMergeGraph() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: MergeGraphRequest }) => 
      apiClient.graphs.merge(id, data),
    onSuccess: (mergedGraph, { id }) => {
      queryClient.setQueryData(graphKeys.detail(id), mergedGraph)
      queryClient.invalidateQueries({ queryKey: graphKeys.lists() })
      queryClient.invalidateQueries({ queryKey: graphKeys.branches(id) })
      queryClient.invalidateQueries({ queryKey: graphKeys.versions(id) })
      // A rollback changes the graph's contents, so the pressures inferred
      // over it change too.
      queryClient.invalidateQueries({ queryKey: ['inference'] })
    },
  })
}

/**
 * Hook to rollback a graph to a previous version
 */
/**
 * Refresh everything a write to `graphId` can change: its metadata and version
 * head (the header badge), the graph lists, and the entity queries the views
 * read. For writes that go through apiClient directly rather than a mutation
 * hook (the merge resolver calls mergeDetailed itself), which otherwise left
 * the header on the old version and the timeline without the merged events.
 */
export function useInvalidateGraphData() {
  const queryClient = useQueryClient()
  return useCallback((graphId: string) => {
    queryClient.invalidateQueries({ queryKey: graphKeys.detail(graphId) })
    queryClient.invalidateQueries({ queryKey: graphKeys.lists() })
    refreshGraphContent(queryClient)
  }, [queryClient])
}

/** Name a version, or clear its name with an empty label. */
export function useSetVersionLabel() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, version, label }: { id: string; version: number; label: string }) =>
      apiClient.graphs.setVersionLabel(id, version, label),
    onSuccess: (_, { id }) => {
      queryClient.invalidateQueries({ queryKey: graphKeys.versions(id) })
    },
  })
}

export function useRollbackGraph() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ id, version }: { id: string; version: number }) => 
      apiClient.graphs.rollback(id, version),
    onSuccess: (updatedGraph, { id }) => {
      queryClient.setQueryData(graphKeys.detail(id), updatedGraph)
      queryClient.invalidateQueries({ queryKey: graphKeys.versions(id) })
      // The graph's calendar may be another one, which the graph manager edits from its list.
      queryClient.invalidateQueries({ queryKey: graphKeys.lists() })
      // The graph's contents changed, and so did the pressures inferred from them.
      refreshGraphContent(queryClient)
    },
  })
}

/** The server refused to activate a graph because the key is limited to some graphs. */
function activationNeedsAllGraphs(error: unknown): boolean {
  return isRefusal(error, ACTIVATION_NEEDS_ALL_GRAPHS)
}

/**
 * Hook to switch active graph
 */
export function useSwitchGraph(options?: { quiet?: boolean; /** What asked for it says which graph is open. */ saidElsewhere?: boolean }) {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (id: string) => {
      try {
        await apiClient.graphs.switch(id, { quiet: options?.quiet })
      } catch (error) {
        if (!activationNeedsAllGraphs(error)) throw error
        // The key is limited to some graphs, so it may not move the server's
        // active graph (that would redirect every other client). It may still
        // read and write its own: open the graph in this tab alone, whose
        // requests name it in X-Graph-Id. Not an error. The server's active
        // graph stays as it was, and the reconciler keeps this tab's choice.
        setTabGraphId(id, { ownChoice: true })
        return
      }
      // The server's active graph is now `id`. In one synchronous step, with
      // nothing in between: drop any answer to the active-graph query still in
      // flight (asked before the switch, it names the old graph), record the
      // new answer, and open the graph in this tab. Otherwise the reconciler
      // (useActiveGraphReconciler) could see that old answer against the new
      // tab graph and "follow" it back, with a false "changed outside this
      // browser" notice.
      void queryClient.cancelQueries({ queryKey: graphKeys.active() })
      queryClient.setQueryData(graphKeys.active(), queryClient.getQueryData(graphKeys.detail(id)) ?? { id })
      setTabGraphId(id, { ownChoice: false })
    },
    onSuccess: (_, id) => {
      openGraphInTab(queryClient, id)
      if (!options?.saidElsewhere) void announceGraph(queryClient, id)
    },
  })
}

/** Says which graph is open now, once its name and size are read. With filters on, the view says how much of it they leave. */
async function announceGraph(queryClient: QueryClient, id: string): Promise<void> {
  try {
    const read = () =>
      queryClient.fetchQuery({
        queryKey: graphKeys.detail(id),
        queryFn: () => apiClient.graphs.getById(id),
        staleTime: 30_000,
      })
    // Opening the graph reads it again, which cancels a read under way: ask once more then.
    const graph = await read().catch(read)
    const count = hasActiveFilters(useGlobalStore.getState().activeFilters) ? null : graph.metadata?.eventCount
    const size = typeof count === 'number' ? `, ${count.toLocaleString('en')} event${count === 1 ? '' : 's'}` : ''
    if (getTabGraphId() === id && graph.name) announce(`Now showing ${graph.name}${size}`)
  } catch {
    // Not read: the view says so itself.
  }
}

/**
 * Combined hook for graph management with common operations
 */
export function useGraphManagement(options?: { quiet?: boolean }) {
  const queryClient = useQueryClient()
  const activeGraphId = useActiveGraphId()
  const { data: graphs, isLoading: isLoadingGraphs, error: graphsError, refetch: refetchGraphs, isFetching: isFetchingGraphs } = useGraphs()
  const { data: activeGraph, isLoading: isLoadingActive } = useActiveGraph()
  
  const createGraph = useCreateGraph()
  const updateGraph = useUpdateGraph()
  const deleteGraph = useDeleteGraph()
  const branchGraph = useBranchGraph()
  const mergeGraph = useMergeGraph()
  const rollbackGraph = useRollbackGraph()
  const switchGraph = useSwitchGraph(options)
  const openNext = useSwitchGraph({ ...options, saidElsewhere: true })

  const handleSwitchGraph = useCallback((graphId: string) => {
    switchGraph.mutate(graphId)
  }, [switchGraph])

  const handleCreateGraph = useCallback((data: CreateGraphRequest) => {
    return createGraph.mutateAsync(data)
  }, [createGraph])

  const handleBranchGraph = useCallback((
    graphId: string,
    branchName: string,
    options?: { description?: string }
  ) => {
    return branchGraph.mutateAsync({
      id: graphId,
      data: { branchName, description: options?.description },
    })
  }, [branchGraph])

  // Awaitable, so a form stays open (with its edits) until the write is
  // known to have landed, and a refusal can be shown rather than only logged.
  const handleUpdateGraph = useCallback((variables: { id: string; data: UpdateGraphRequest }) => {
    return updateGraph.mutateAsync(variables)
  }, [updateGraph])

  /** Settles once the server has answered: resolved with the graph open, rejected with the reason and nothing changed. */
  const handleSwitchGraphAsync = useCallback((graphId: string) => switchGraph.mutateAsync(graphId), [switchGraph])

  const allGraphs = graphs?.graphs
  /**
   * Deletes the graph and, when this tab has it open, opens the next one
   * (`nextOpenGraph`). Resolves to the graph opened in its place, null when no
   * graph is open now, and undefined when it says nothing of that: another
   * graph is open, or the next one was refused.
   */
  const handleDeleteGraph = useCallback(async (graphId: string): Promise<Graph | null | undefined> => {
    await deleteGraph.mutateAsync(graphId)
    if (getTabGraphId() !== graphId) return undefined
    const next = nextOpenGraph(allGraphs ?? [], allGraphs?.find((graph) => graph.id === graphId) ?? { id: graphId })
    if (next) {
      try {
        await openNext.mutateAsync(next.id)
        return next
      } catch {
        // Refused: the tab follows the server's active graph instead (useActiveGraphReconciler).
        void queryClient.invalidateQueries({ queryKey: graphKeys.active() })
        return undefined
      }
    }
    void queryClient.cancelQueries({ queryKey: graphKeys.active() })
    queryClient.setQueryData(graphKeys.active(), null)
    openGraphInTab(queryClient, null)
    return null
  }, [deleteGraph, openNext, allGraphs, queryClient])

  const handleRollback = useCallback((graphId: string, version: number) => {
    return rollbackGraph.mutateAsync({ id: graphId, version })
  }, [rollbackGraph])

  return {
    // State
    activeGraphId,
    activeGraph,
    graphs: graphs?.graphs || [],
    totalGraphs: graphs?.total || 0,
    /**
     * The list could not be read (the request failed, or is held while
     * offline): `graphs` is empty because it is unknown, not because there are none.
     */
    graphsUnavailable: graphs === undefined && !isLoadingGraphs,
    reloadGraphs: refetchGraphs as () => unknown,
    isReloadingGraphs: isFetchingGraphs,
    
    // Loading states
    isLoading: isLoadingGraphs || isLoadingActive,
    isLoadingGraphs,
    isLoadingActive,
    
    // Errors
    error: graphsError,
    
    // Mutations
    createGraph: handleCreateGraph,
    updateGraph: handleUpdateGraph,
    deleteGraph: handleDeleteGraph,
    branchGraph: handleBranchGraph,
    mergeGraph: mergeGraph.mutate,
    rollbackGraph: handleRollback,
    switchGraph: handleSwitchGraph,
    switchGraphAsync: handleSwitchGraphAsync,
    
    // Mutation states
    isCreating: createGraph.isPending,
    isUpdating: updateGraph.isPending,
    isDeleting: deleteGraph.isPending,
    isBranching: branchGraph.isPending,
    isMerging: mergeGraph.isPending,
    isRollingBack: rollbackGraph.isPending,
    isSwitching: switchGraph.isPending,
    /** Why the last switch was refused, and which graph it was for; null once it succeeds, a new one starts or it is dismissed. Nothing was changed when it is set. */
    switchError: switchGraph.error as Error | null,
    switchTargetId: (switchGraph.variables as string | undefined) ?? null,
    clearSwitchError: switchGraph.reset,
  }
}
