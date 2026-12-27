import type { QueryClient } from '@tanstack/react-query'
import type { LiveChange } from '@/types'
import { graphKeys } from '@/hooks/graphKeys'
import { releaseGraphWrites } from '@/offline/offlineSync'
import { changesGraphCounts, describeChanges, freshIdsOf, generationNotice, queryRootsFor, rebuildNotice } from './liveChanges'
import { GRAPH_LIST_CHANNEL } from './liveFeedClient'
import { outsideTimelinePages, wasPatched } from './timelinePages'

/** What the applier writes to the screen's state; the live store satisfies it. */
export interface LiveChangeSink {
  markFresh(items: Array<FreshItem>): void
  addNotices(messages: string[]): void
  /** Say something under a key: a later notice with the same key replaces the earlier one. */
  setNotice(key: string, message: string): void
}

/**
 * The least time between refetches of the graph queries because entities
 * changed. The graph routes are rate-limited per key, and in a local setup the
 * browser and an agent share one key, so a busy writer must not spend the
 * agent's budget on counts nobody is watching closely.
 */
export const GRAPH_COUNTS_REFRESH_MS = 10_000

/**
 * The least time between refetches of one data root (events, arcs, links).
 * Short, so an agent writing a call every second or two appears about as it
 * writes (the issue asks for within about a second); the sustained rate is
 * bounded by the token bucket below (`DATA_REFRESH_TOKEN_MS`), not by this. The first change after
 * a quiet spell refreshes at once; changes inside the interval are covered by
 * one trailing refresh when it ends, so a view is at most this far behind the
 * last change while the minute's budget lasts.
 */
export const DATA_REFRESH_MS = 1_000

/**
 * The same for the pressures, which are derived from everything else and
 * invalidated by every write: they follow the entities at a slower pace.
 */
export const DERIVED_REFRESH_MS = 15_000

/** The query root whose refetch delivers an entity of each type. */
const ROOT_OF_TYPE: Readonly<Record<string, string>> = {
  event: 'events',
  arc: 'arcs',
  relationship: 'causal',
  pressure: 'inference',
}

type FreshItem = { type: 'event' | 'arc' | 'relationship' | 'pressure'; id: string }

/** Items waiting for the refetch that will bring them, and the graph they belong to. */
interface PendingFresh {
  graphId: string
  items: FreshItem[]
}

/** The roots that are derived from the others and refresh at `DERIVED_REFRESH_MS`. */
const DERIVED_ROOTS: ReadonlySet<string> = new Set(['inference'])

/**
 * The refetch budget is a token bucket, so it is spread over the minute instead
 * of spent at the start of it: one token every `DATA_REFRESH_TOKEN_MS` (30 a
 * minute, sustained), with room for `DATA_REFRESH_BURST` at once. A burst of
 * changes after a quiet spell is shown at once; an agent writing steadily is
 * shown every few seconds, for as long as it writes, and never stalls for the
 * rest of a minute whose budget it spent in the first twenty seconds. In any
 * minute there are at most 30 + `DATA_REFRESH_BURST` refetches, which leaves
 * the key most of its 60 requests a minute for the person using the page.
 * What the budget holds back is not lost: it is refreshed as soon as a token
 * arrives, and roots waiting for one are served in the order they asked.
 */
export const DATA_REFRESH_TOKEN_MS = 2_000
export const DATA_REFRESH_BURST = 6

export interface LiveChangeApplierOptions {
  queryClient: QueryClient
  sink: LiveChangeSink
  /** The graph on screen. */
  activeGraphId: () => string | null
  /** This tab's id: changes it made itself are not announced back to it. */
  clientId: string
  /** How long changes are gathered before they are applied. Defaults to 150ms. */
  windowMs?: number
  /**
   * Whether a screen is showing a root's data. Invalidating a root nothing
   * shows only marks it stale: no request is made, so it spends no budget.
   * Defaults to looking for an observed query of that root in the client.
   */
  hasActiveQueries?: (root: string) => boolean
}

/**
 * Applies the changes the feed pushes: invalidates the queries they made stale,
 * highlights what arrived, and says who changed what.
 *
 * Changes are gathered for a short window and applied together, so an agent
 * writing thirty events is a handful of refetches rather than thirty; the
 * window is fixed from the first change, so a steady stream is still applied
 * several times a second.
 *
 * An item is highlighted when the refetch that carries it finishes, not when
 * the change arrives: a refetch held back by the throttle or the minute's
 * budget would otherwise leave the highlight to run out before the item is on
 * screen.
 *
 * A change this tab made itself is applied but not announced or highlighted:
 * announcing your own edit back to you is noise. It still refreshes the data,
 * because the tag that says it is this tab's is one any writer can send. The
 * one exception is the timeline's pages past its first (its overview and
 * windows): the write itself patched them in place, so the echo of an event
 * write this tab made, to an event whose pages it patched, leaves them be
 * rather than refetch them all (#106). A writer borrowing the tag would also
 * have to name an event this tab has just written, and would only keep its
 * change out of those pages until their next refresh.
 *
 * Data refetches are throttled per root (`DATA_REFRESH_MS`, slower for the
 * derived pressures) and across roots (a token bucket, `DATA_REFRESH_TOKEN_MS`), because
 * every refetch is a request against a rate-limited key.
 */
export class LiveChangeApplier {
  private readonly options: LiveChangeApplierOptions
  private batch: LiveChange[] = []
  private timer: ReturnType<typeof setTimeout> | undefined
  /** When the graph queries were last invalidated, and the pending trailing refresh. */
  private graphsAt = Number.NEGATIVE_INFINITY
  private graphsTimer: ReturnType<typeof setTimeout> | undefined
  /** The same for each data root: when it was last invalidated, and its pending trailing refresh. */
  private readonly roots = new Map<
    string,
    {
      at: number
      timer: ReturnType<typeof setTimeout> | undefined
      pending: PendingFresh[]
      /** A change waiting for this refresh needs the timeline's pages refetched too. */
      pages: boolean
    }
  >()
  private disposed = false
  /** The refetch budget: tokens held, and when they were last topped up. */
  private tokens = DATA_REFRESH_BURST
  private tokensAt = Date.now()
  /** Changes this tab made itself: they still refresh the data, but are not announced or highlighted. */
  private readonly own = new WeakSet<LiveChange>()

  constructor(options: LiveChangeApplierOptions) {
    this.options = options
  }

  push(change: LiveChange): void {
    // The origin is a tag any writer can set, so it can say what not to announce
    // or highlight, never what not to refetch: a writer naming this tab's id
    // must not be able to hide its edits from the screen.
    if (change.origin !== undefined && change.origin === this.options.clientId) this.own.add(change)
    this.batch.push(change)
    if (this.timer === undefined) {
      this.timer = setTimeout(() => this.flush(), this.options.windowMs ?? 150)
    }
  }

  /** What the client holds for a graph (or the graph list) may be stale: read it again. */
  resync(graphId: string): void {
    const { queryClient } = this.options
    this.invalidateGraphs()
    if (graphId === GRAPH_LIST_CHANNEL || graphId !== this.options.activeGraphId()) return
    this.afterGraph(graphId, () => {
      for (const root of ['events', 'arcs', 'causal', 'inference']) void queryClient.invalidateQueries({ queryKey: [root] })
    })
  }

  /**
   * Do what refreshes a graph's dates once the read of the graph itself under
   * way has ended: with another calendar they are read for it at once
   * (`readDatesAside`). It only spares requests: dates that are answered before
   * the graph's new calendar is known are never shown in the old one
   * (`datesHeldBack` in services/graphCalendar.ts).
   */
  private afterGraph(graphId: string, refresh: () => void): void {
    const refreshNow = (): void => {
      if (!this.disposed) refresh()
    }
    // Joins the read `invalidateGraphs` began; with none, there is nothing to wait for.
    const reading = this.options.queryClient.isFetching({ queryKey: graphKeys.detail(graphId), exact: true }) > 0
    if (!reading) {
      refresh()
      return
    }
    void this.options.queryClient
      .refetchQueries({ queryKey: graphKeys.detail(graphId), exact: true, type: 'active' }, { cancelRefetch: false })
      .then(refreshNow, refreshNow)
  }

  /** Apply what has been gathered. */
  flush(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    const batch = this.batch
    this.batch = []
    if (batch.length === 0) return

    const active = this.options.activeGraphId()
    const announced = batch.filter((change) => !this.own.has(change))
    // What to highlight, by the root whose refetch brings it.
    const freshByRoot = new Map<string, PendingFresh>()
    if (active !== null) {
      for (const change of announced) {
        if (change.graphId !== active) continue
        for (const item of freshIdsOf(change)) {
          const root = ROOT_OF_TYPE[item.type]
          if (root === undefined) continue
          const group = freshByRoot.get(root) ?? { graphId: active, items: [] }
          group.items.push(item)
          freshByRoot.set(root, group)
        }
      }
    }

    const roots = queryRootsFor(batch, active).map((queryKey) => queryKey[0])
    // A root with items to highlight is refetched even if no rule named it.
    for (const root of freshByRoot.keys()) if (!roots.includes(root)) roots.push(root)
    // Only this tab's own event writes, whose pages it patched: those pages stay.
    const pagesTookIt = active !== null && batch.every((change) => this.pagesTook(change, active))
    if (roots.includes('graphs')) this.invalidateGraphs()
    const refreshData = (): void => {
      for (const root of roots) {
        if (root !== 'graphs') this.invalidateData(root, freshByRoot.get(root), root === 'events' && pagesTookIt)
      }
    }
    // A calendar given, or a whole graph replaced, which can bring another one.
    const mayMoveDates = batch.some(
      (change) => change.graphId === active && (change.kind === 'replaced' || (change.kind === 'graph' && change.fields?.includes('calendar')))
    )
    if (active !== null && mayMoveDates) this.afterGraph(active, refreshData)
    else refreshData()
    if (changesGraphCounts(batch)) this.scheduleGraphCounts()

    // Restored, or gone for good: edits made in it offline waited to know which.
    for (const change of batch) {
      if (change.kind === 'graph' && (change.operation === 'delete' || change.fields?.includes('deleted'))) releaseGraphWrites(change.graphId)
    }

    const notices = describeChanges(
      announced.filter((change) => change.kind !== 'generation'),
      (graphId) => this.graphName(graphId, active)
    )
    if (notices.length > 0) this.options.sink.addNotices(notices)
    // A rebuilt graph that is not whole is said so to everyone with it open, the
    // person who caused the rebuild included (their own change is not announced otherwise).
    for (const change of batch) {
      const notice = rebuildNotice(change, this.graphName(change.graphId, active))
      if (notice !== null) this.options.sink.setNotice(`rebuild:${change.graphId}`, notice)
    }
    // A run's end is announced once per job: a cancel is published, then
    // corrected when the exact count is known, and the correction replaces the
    // first notice instead of adding a second.
    for (const change of announced) {
      const notice = generationNotice(change)
      if (notice !== null && change.kind === 'generation') this.options.sink.setNotice(`generation:${change.jobId}`, notice)
    }
  }

  /**
   * Whether the timeline's pages of the graph on screen already hold this
   * change: a change to another graph (it does not touch them), one with no
   * event in it, or this tab's own write to events whose pages it patched.
   */
  private pagesTook(change: LiveChange, active: string): boolean {
    if (change.graphId !== active) return true
    if (change.kind !== 'entities') return false
    const events = change.entities.filter((entity) => entity.type === 'event')
    if (events.length === 0) return true
    return this.own.has(change) && events.every((entity) => wasPatched(active, entity.id))
  }

  /**
   * Refetch a data root now if the root's interval and the minute's budget
   * allow, else when they do. `pagesKept`: the timeline's pages already hold
   * this change (see `pagesTook`), so the refetch may leave them out.
   */
  private invalidateData(root: string, fresh?: PendingFresh, pagesKept = false): void {
    const held = this.roots.get(root) ?? { at: Number.NEGATIVE_INFINITY, timer: undefined, pending: [], pages: false }
    this.roots.set(root, held)
    if (fresh) held.pending.push(fresh)
    if (!pagesKept) held.pages = true
    if (held.timer !== undefined) return
    const interval = DERIVED_ROOTS.has(root) ? DERIVED_REFRESH_MS : DATA_REFRESH_MS
    const attempt = (): void => {
      held.timer = undefined
      const now = Date.now()
      // A root nothing shows is only marked stale: it makes no request, so it costs no token.
      const costs = this.hasActiveQueries(root)
      const wait = Math.max(held.at + interval - now, costs ? this.tokenWait(now) : 0)
      if (wait > 0) {
        held.timer = setTimeout(attempt, wait)
        return
      }
      held.at = now
      if (costs) this.tokens -= 1
      const delivering = held.pending
      held.pending = []
      const pages = held.pages
      held.pages = false
      const delivered = (): void => this.highlight(delivering)
      void this.options.queryClient
        .invalidateQueries({ queryKey: [root], ...(pages ? {} : { predicate: outsideTimelinePages }) })
        .then(delivered, delivered)
    }
    attempt()
  }

  private hasActiveQueries(root: string): boolean {
    const { hasActiveQueries, queryClient } = this.options
    if (hasActiveQueries) return hasActiveQueries(root)
    return queryClient.getQueryCache().findAll({ queryKey: [root] }).some((query) => query.getObserversCount() > 0)
  }

  /** How long until the budget holds a token (0 if it does now), after topping it up. */
  private tokenWait(now: number): number {
    this.tokens = Math.min(DATA_REFRESH_BURST, this.tokens + Math.max(0, now - this.tokensAt) / DATA_REFRESH_TOKEN_MS)
    this.tokensAt = now
    // Tolerate float dust from the division, so a token that has arrived is not waited for again.
    return this.tokens >= 1 - 1e-9 ? 0 : Math.ceil((1 - this.tokens) * DATA_REFRESH_TOKEN_MS)
  }

  /** The refetch that carries these items has finished: highlight those on the graph still on screen. */
  private highlight(groups: PendingFresh[]): void {
    if (this.disposed || groups.length === 0) return
    const active = this.options.activeGraphId()
    const items = groups.filter((group) => group.graphId === active).flatMap((group) => group.items)
    if (items.length > 0) this.options.sink.markFresh(items)
  }

  /** Refetch the graph queries now, and count it against the throttle. */
  private invalidateGraphs(): void {
    if (this.graphsTimer !== undefined) clearTimeout(this.graphsTimer)
    this.graphsTimer = undefined
    this.graphsAt = Date.now()
    void this.options.queryClient.invalidateQueries({ queryKey: ['graphs'] })
  }

  /** Entities changed: refresh the counts now if it has been a while, else once the wait is over. */
  private scheduleGraphCounts(): void {
    if (this.graphsTimer !== undefined) return
    const wait = this.graphsAt + GRAPH_COUNTS_REFRESH_MS - Date.now()
    if (wait <= 0) this.invalidateGraphs()
    else this.graphsTimer = setTimeout(() => this.invalidateGraphs(), wait)
  }

  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    if (this.graphsTimer !== undefined) clearTimeout(this.graphsTimer)
    this.graphsTimer = undefined
    for (const held of this.roots.values()) if (held.timer !== undefined) clearTimeout(held.timer)
    this.roots.clear()
    this.batch = []
  }

  private graphName(graphId: string, active: string | null): string {
    const cached = this.options.queryClient.getQueryData<{ name?: string }>(['graphs', 'detail', graphId])
    if (cached?.name) return `“${cached.name}”`
    return graphId === active ? 'this graph' : 'another graph'
  }
}
