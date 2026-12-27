import { type Query, QueryClient, notifyManager } from '@tanstack/react-query'
import { queryKeys } from './useAPI'

/**
 * What holds a graph's dates: its events, its arcs, its links with the events
 * they join, its pressures with the time they span, and an open check of it
 * (`HistoryCheckPanel`), which names records by their dates.
 */
const DATED_ROOTS: ReadonlySet<unknown> = new Set([
  ...[queryKeys.events, queryKeys.arcs, queryKeys.causal, queryKeys.inference].map(({ all }) => all[0]),
  'history-check',
])

/** How long after a failed read it is tried again, and at most. */
const FIRST_RETRY_MS = 1_000
const LAST_RETRY_MS = 30_000

type Answer = { data: unknown } | { error: Error }

/** Whether another try may be answered: no answer, a time-out, too many requests, or a fault of the server. */
function mayPass(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status
  return typeof status !== 'number' || status === 0 || status === 408 || status === 429 || status >= 500
}

/**
 * Read a query again without showing it: in a client of its own, so what is on
 * screen stays as it is.
 */
function readAside(query: Query): Promise<unknown> {
  const aside = new QueryClient()
  // Offline, a read would wait for ever: this client is not told of the connection.
  const options = { ...query.options, queryKey: query.queryKey, retry: false, networkMode: 'always' as const }
  return aside.getQueryCache().build(aside, options, { ...query.state, fetchStatus: 'idle' }).fetch()
}

/**
 * Read all that is on screen of the graph's dates again, and show it in one
 * step with what `take` does (the graph's new calendar). Until then the screen
 * keeps what it has: a read anything else starts meanwhile is called off, and
 * made after the step, since it would put moments of the new calendar beside
 * the old one.
 *
 * A read that fails and may not fail again is repeated until it is answered,
 * and the rest waits for it. One refused for good (an event deleted, a key
 * that may not read the links) is answered: its data goes with the old
 * calendar, whose moments they were. A query that has nothing to show is not
 * waited for. What is not on screen is forgotten.
 *
 * The function returned stops it, with nothing taken; what was called off is
 * then read as usual, unless `another` says that the next one already does.
 */
export function readDatesAside(queryClient: QueryClient, take: () => void): (another?: () => boolean) => void {
  const cache = queryClient.getQueryCache()
  const answers = new Map<Query, Answer>()
  const reading = new Set<Query>()
  const calledOff = new Set<Query>()
  let over = false

  const isDated = (query: Query): boolean => DATED_ROOTS.has(query.queryKey[0])
  const isShown = (query: Query): boolean => isDated(query) && query.isActive() && !query.isDisabled()
  const callOff = (query: Query): void => {
    calledOff.add(query)
    void query.cancel({ revert: true })
  }
  const readCalledOff = (): void => {
    void queryClient.refetchQueries({ type: 'active', predicate: (query) => calledOff.has(query) })
  }

  async function read(query: Query): Promise<void> {
    reading.add(query)
    for (let wait = FIRST_RETRY_MS; !over && query.isActive(); wait = Math.min(wait * 2, LAST_RETRY_MS)) {
      try {
        answers.set(query, { data: await readAside(query) })
        break
      } catch (error) {
        if (!mayPass(error)) {
          answers.set(query, { error: error as Error })
          break
        }
        await new Promise((resolve) => setTimeout(resolve, wait))
      }
    }
    reading.delete(query)
    look()
  }

  /** Read what is shown and was not read yet; once there is nothing left to, show it. */
  function look(): void {
    if (over) return
    const waiting = cache.findAll({ predicate: (query) => isShown(query) && query.state.data !== undefined && !answers.has(query) })
    if (waiting.length === 0) {
      show()
      return
    }
    for (const query of waiting) if (!reading.has(query)) void read(query)
  }

  function show(): void {
    over = true
    unsubscribe()
    notifyManager.batch(() => {
      for (const [query, answer] of answers) {
        if ('data' in answer) queryClient.setQueryData(query.queryKey, answer.data)
        else {
          const { state } = query
          const errorUpdatedAt = Date.now()
          query.setState({ ...state, data: undefined, error: answer.error, errorUpdatedAt, errorUpdateCount: state.errorUpdateCount + 1, status: 'error', isInvalidated: false })
        }
      }
      queryClient.removeQueries({ type: 'inactive', predicate: isDated })
      take()
    })
    readCalledOff()
  }

  const unsubscribe = cache.subscribe((event) => {
    if (event.type !== 'updated' || event.action.type !== 'fetch' || !isShown(event.query)) return
    // Once it has begun: it cannot be called off in the middle of its start.
    queueMicrotask(() => {
      if (!over) callOff(event.query)
    })
  })
  for (const query of cache.findAll({ predicate: isShown })) if (query.state.fetchStatus !== 'idle') callOff(query)
  // What was under way for these is read aside as well: once is enough.
  for (const query of calledOff) if (query.state.data !== undefined) calledOff.delete(query)
  // Not at once: what the caller does with the function returned comes first.
  queueMicrotask(look)

  return (another = () => false) => {
    if (over) return
    over = true
    unsubscribe()
    queueMicrotask(() => {
      if (another()) return
      // Of the graph that was left: its dates are of the old calendar, which it no longer has.
      for (const query of answers.keys()) if (!query.isActive()) cache.remove(query)
      for (const query of reading) if (!query.isActive()) cache.remove(query)
      readCalledOff()
    })
  }
}
