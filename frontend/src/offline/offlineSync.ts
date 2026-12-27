/**
 * Offline sync orchestration (Req 14.2).
 *
 * Responsibilities:
 * - Mirror connectivity into the global store (`isOnline`, `syncInProgress`) and
 *   surface the offline transition through the existing `addError` /
 *   NotificationCenter channel rather than a second notification system.
 * - Keep the store's `pendingMutationCount` in step with the durable queue.
 * - Replay the queue in order when connectivity returns, surfacing rejected
 *   writes through `addError`.
 * - Provide `submitMutation`, the offline-aware write path used by the real
 *   mutation hooks (`@/hooks/useAPI.ts`, `@/hooks/useEvents.ts`,
 *   `@/hooks/useArcs.ts`): offline -> persisted in the queue, online -> sent now
 *   with its value returned to the caller.
 *
 * Ordering guarantee
 * ------------------
 * A write is only sent immediately when the device is online, the queue is
 * empty, and no replay pass is in flight. Otherwise it is appended to the queue
 * and sent by the replay pass, in enqueue order. Without that check a fresh
 * write could overtake an earlier queued one (an update reaching the server
 * before the queued create it depends on), so the queue order is the send order.
 *
 * Retry
 * -----
 * A retryable failure (network, 5xx, 401, 408, 429 -- see `mutationReplay.ts`)
 * leaves the write queued. While the app is online, `startOfflineSync` retries
 * with capped exponential backoff instead of waiting for another
 * offline->online transition. Nothing runs when the device is offline.
 *
 * Refused to the key (403)
 * ------------------------
 * The write stays queued with its graph's later writes until this browser uses
 * another key, or the person tries again or discards them (`HeldPrompt.tsx`).
 * Other graphs' writes go on being sent.
 *
 * Another calendar (409 `CALENDAR_CHANGED`)
 * -----------------------------------------
 * A write that gives a date is queued with the calendars the date was read with.
 * When the graph has others by the time it is sent, the server refuses it, and
 * it waits with its graph's later writes until the person says what to keep: its
 * dates as written, or its place on the timeline (`CalendarHeldPrompt.tsx`).
 *
 * Which writes are covered
 * ------------------------
 * Event, arc, and causal-link create/update/delete through the mutation hooks
 * listed above. Writes that need a server answer the caller cannot reconstruct
 * offline (graph management, import/export jobs, API keys) are NOT queued: they
 * surface as failures. See `README.md` for the full list.
 *
 * Limits -- this is offline *caching plus ordered replay*, not full offline
 * sync. See `mutationReplay.ts` for the rejection/ordering policy. There is no
 * server conflict resolution, no idempotency key, no Background Sync, and no
 * cross-tab lock (two tabs can replay the same queue concurrently; writes are
 * not lost, but they can be applied twice).
 */

import type { QueryClient } from '@tanstack/react-query'
import { useGlobalStore } from '@/stores/globalStore'
import { noticeRateLimited, retryAfterSeconds } from '@/services/rateLimitNotice'
import { CLIENT_ID, CLIENT_ID_HEADER, CLIENT_KIND_HEADER } from '@/services/clientIdentity'
import { getTabGraphId } from '@/services/activeGraph'
import {
  announceBrowserKey,
  currentApiKey,
  isCurrentKeyRefused,
  noteKeyRefused,
  onBrowserKeyEvent,
} from '@/services/currentApiKey'
import { keyRefusalText } from '@/services/keyRefusals'
import type { WorldCalendarSet } from '@althistory/calendar'
import { API_BASE_URL } from '@/services/apiBaseUrl'
import { CALENDAR_CHANGED, CALENDAR_HEADER, announceCalendarOutdated, calendarsReadFor, givesDate, stampOf } from '@/services/graphCalendar'
import { DEMO_MODE } from '@/demo/flag'
import { isOnline, subscribeConnectivity } from './connectivity'
import {
  clearMutationQueue,
  enqueueMutation,
  getQueueSize,
  getQueuedMutations,
  isUnscoped,
  removeMutation,
  replaceMutations,
  stampUnscopedMutations,
  subscribeMutationQueue,
  QueueStorageError,
  type MutationRequest,
  type QueuedMutation,
} from './mutationQueue'
import { noticeEditWarnings } from '@/services/editWarnings'
import { applyMetadataPatch } from './metadataPatch'
import { countOfChanges, describeChange, describeChanges } from './queuedChange'
import { withDatesIn, withPlaceIn } from './queuedDates'
import {
  GraphDeletedError,
  HttpMutationError,
  getHttpStatus,
  mayBeSameGraph,
  replayMutationQueue,
  type MutationSender,
  type RejectedMutation,
  type ReplayResult,
} from './mutationReplay'

export { HttpMutationError } from './mutationReplay'
export { QueueStorageError }
export type { MutationSender, RejectedMutation, ReplayResult }

/**
 * Abort a replayed request that never answers. A hung request would otherwise
 * leave the pass in flight forever, blocking every later pass and every queued
 * write behind it. An abort surfaces as a retryable failure (no HTTP status).
 */
const MUTATION_REQUEST_TIMEOUT_MS = 30000

/** A server from before deleted graphs answered 404 answers 200 for one, with `status: 'deleted'`. */
async function graphIsDeleted(response: Response): Promise<boolean> {
  // An answer that cannot be read throws: it says nothing about the graph.
  const body = (await response.json()) as { data?: { status?: string }; status?: string }
  return (body.data?.status ?? body.status) === 'deleted'
}

/** The most graphs the server lists at a time. */
const GRAPHS_PAGE = 1000

/** A question about a write's graph, after the write was answered 404. Resolves only to an answer that settles it. */
type Ask = (path: string, settles?: (response: Response) => boolean) => Promise<Response>

/** The name of a graph among those the server can restore; null when it is not one of them. */
async function deletedGraphName(ask: Ask, graphId: string): Promise<string | null> {
  for (let offset = 0; ; offset += GRAPHS_PAGE) {
    const response = await ask(`/graphs?status=deleted&limit=${GRAPHS_PAGE}&offset=${offset}`)
    const { data } = (await response.json()) as { data?: Array<{ id: string; name: string }> }
    if (!Array.isArray(data)) throw new Error('The answer holds no list of deleted graphs')
    const found = data.find((graph) => graph.id === graphId)
    if (found) return found.name
    if (data.length < GRAPHS_PAGE) return null
  }
}

/** Why a write is held whose graph this browser's key may not open. */
const HELD_ELSEWHERE = 'This browser’s key is limited to other graphs.'

/** Marks a 404 whose cause is that the write's graph no longer exists. */
const GRAPH_GONE_PREFIX = 'graph-gone:'

/** The graph this tab has open now, to record with a write when it is queued. */
function currentGraphId(): string | null {
  return getTabGraphId()
}

/** How long the server last asked a replay to wait (`Retry-After` on a 429). */
let serverRetryAfterMs = 0

function requestSignal(): AbortSignal | undefined {
  if (typeof AbortSignal === 'undefined') return undefined
  if (typeof AbortSignal.timeout !== 'function') return undefined
  return AbortSignal.timeout(MUTATION_REQUEST_TIMEOUT_MS)
}

/**
 * Sender that replays one queued write against the API with `fetch`. Reads the
 * same base URL and `auth_token` as `services/api.ts`; uses `fetch` rather than
 * the API client because the client exposes only typed methods, not a generic
 * request. A non-2xx response throws `HttpMutationError(status)`, which the
 * replay policy classifies as retryable or permanent (see `mutationReplay.ts`).
 */
export function createHttpMutationSender(baseURL: string = API_BASE_URL): MutationSender {
  return async (mutation) => {
    // Replay holds writes queued before the graph was recorded (see
    // `replayQueuedMutations`), so none reaches here; refuse rather than guess.
    if (mutation.graphId === undefined) {
      throw new Error(`${mutation.method} ${mutation.url} has no recorded graph`)
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      // Who is writing, as the API client says it (see `services/api.ts`):
      // without it the live feed announced this tab's own replayed edits, and
      // highlighted them, as another writer's.
      [CLIENT_KIND_HEADER]: 'web',
      [CLIENT_ID_HEADER]: CLIENT_ID,
    }
    // The same credential the API client sends (see `services/api.ts`).
    const token = currentApiKey()
    if (token && isCurrentKeyRefused()) {
      // Not offered to the server again and again; the write waits for another key.
      noticeReplayUnauthorized(token)
      throw new HttpMutationError(401, `${mutation.method} ${mutation.url} was not sent: the server refused this key`)
    }
    if (token) {
      headers.Authorization = `Bearer ${token}`
      headers['X-API-Key'] = token
    }
    if (mutation.graphId !== null) headers['X-Graph-Id'] = mutation.graphId
    if (mutation.calendar !== undefined) headers[CALENDAR_HEADER] = stampOf(mutation.calendar)

    /** Throw what a refusal of the key (401, 403) or of the pace (429) means for the write: it stays queued. */
    const throwIfRefused = async (response: Response, method: string, url: string): Promise<void> => {
      if (response.status === 401) {
        noticeReplayUnauthorized(token ?? '')
        // Recorded as the API client records it, so that neither offers this key again.
        if (token && (await refusalOf(response)).code === 'KEY_INVALID') noteKeyRefused(token)
      }
      if (response.status === 403) {
        const { code, message } = await refusalOf(response)
        // The answer is about a key this browser no longer uses: ask with the new one.
        if (token !== currentApiKey()) throw new HttpMutationError(401, `${method} ${url} was refused to an earlier key`)
        // The key may have been narrowed: ask again what it may do, as the API client does.
        if (token && code === 'PERMISSION_DENIED') announceBrowserKey('denied')
        // "This one" would be read as the open graph, which may be another.
        const reason = code === 'GRAPH_ACCESS_DENIED' ? HELD_ELSEWHERE : keyRefusalText(403, code, message)
        throw new HttpMutationError(403, `${method} ${url} failed with status 403`, reason ?? undefined)
      }
      if (response.status === 429) {
        // Tell the person (the same notice the API client shows), and let the
        // next retry wait at least as long as the server asked.
        const wait = retryAfterSeconds({ status: 429, headers: response.headers })
        noticeRateLimited({ status: 429, headers: response.headers }, { method, url })
        if (wait !== null) serverRetryAfterMs = Math.max(serverRetryAfterMs, wait * 1000)
        throw new HttpMutationError(429, `${method} ${url} failed with status 429`)
      }
    }

    // Not knowing is no reason to give the write up: any answer but these
    // leaves it queued, and it is asked again later.
    const ask: Ask = async (path, settles = ({ ok }) => ok) => {
      const response = await fetch(`${baseURL}${path}`, { headers, cache: 'no-store', signal: requestSignal() })
      if (settles(response)) return response
      await throwIfRefused(response, 'GET', path)
      throw new Error(`GET ${path} failed with status ${response.status}`)
    }

    const attempt = async (method: string, init: RequestInit): Promise<Response> => {
      const response = await fetch(`${baseURL}${mutation.url}`, { ...init, method, headers, signal: requestSignal() })
      if (response.ok) return response

      await throwIfRefused(response, method, mutation.url)
      if (response.status === 409 && mutation.graphId && (await refusalOf(response)).code === CALENDAR_CHANGED) {
        // This tab may have the old calendars itself.
        announceCalendarOutdated(mutation.graphId)
        throw new HttpMutationError(409, `${method} ${mutation.url} was dated in another calendar`, undefined, 'calendar')
      }
      if (response.status === 404 && mutation.graphId) {
        // A 404 can be the item or the graph. Ask which, so the notice does not
        // blame the wrong one.
        const probe = await ask(`/graphs/${encodeURIComponent(mutation.graphId)}`, ({ ok, status }) => ok || status === 404)
        if (probe.status === 404 || (await graphIsDeleted(probe))) {
          const name = probe.status === 404 ? await deletedGraphName(ask, mutation.graphId) : null
          if (name !== null) throw new GraphDeletedError(mutation.graphId, name)
          throw new HttpMutationError(404, `${GRAPH_GONE_PREFIX}${mutation.graphId}`)
        }
      }
      throw new HttpMutationError(
        response.status,
        `${method} ${mutation.url} failed with status ${response.status}`,
      )
    }

    let body = mutation.body
    if (mutation.metadataPatch) {
      // What the target holds now, so a change made to its other keys since
      // this was queued is kept. A read that fails is dealt with as the write
      // failing would be: retried later, or reported.
      const read = await attempt('GET', { cache: 'no-store' })
      const { data } = (await read.json()) as { data?: { metadata?: unknown } }
      if (!data) throw new Error(`GET ${mutation.url} returned nothing to change`)
      body = { ...(body as object | undefined), metadata: applyMetadataPatch(data.metadata, mutation.metadataPatch) }
    }
    const { method, url } = mutation
    const response = await attempt(method, { body: body === undefined ? undefined : JSON.stringify(body) })
    // The write is made: an answer that cannot be read takes nothing back.
    noticeEditWarnings({ config: { method, url }, data: await response.json().catch(() => undefined) })
  }
}

/**
 * Outcome of an offline-aware write.
 *
 * `sent` carries the value the caller's sender produced (the entity the API
 * returned). `queued` means the write is on this device and will be sent when
 * the connection allows; the caller must not pretend the server accepted it.
 */
export type OfflineWriteOutcome<T> =
  | { delivery: 'sent'; value: T }
  | { delivery: 'queued'; mutation: QueuedMutation }

export function isQueuedWrite<T>(
  outcome: OfflineWriteOutcome<T>,
): outcome is { delivery: 'queued'; mutation: QueuedMutation } {
  return outcome.delivery === 'queued'
}

export interface SubmitMutationOptions<T> {
  /** Connectivity override, mainly for tests. Defaults to `isOnline()`. */
  isOnline?: () => boolean
  /**
   * Performs the write when it can be sent now. Required: a caller that needs
   * the server's answer passes its API call here, and gets it back in
   * `{ delivery: 'sent' }`. The queued request is passed so a generic sender
   * (for example the HTTP sender used by replay) can be used directly.
   */
  send: (request: MutationRequest) => Promise<T>
  onQueued?: (mutationRequest: QueuedMutation) => void
  /** Set false to suppress the "saved on this device" notification (tests). */
  notify?: boolean
}

/**
 * Offline-aware write used by the mutation hooks.
 *
 * - Device offline, or the queue is not empty, or a replay pass is running:
 *   the write is persisted to the durable queue and reported as `queued`. If it
 *   cannot be persisted this throws `QueueStorageError` -- it is never reported
 *   as queued when nothing was stored.
 * - Otherwise the write is sent now. A failure propagates to the caller (queuing
 *   is for writes that could not be attempted, not a retry bin for every
 *   failure) unless the failure is a connectivity failure and the device went
 *   offline during the attempt, in which case the write is queued.
 */
export async function submitMutation<T>(
  input: MutationRequest,
  options: SubmitMutationOptions<T>,
): Promise<OfflineWriteOutcome<T>> {
  // The demo's API answers in the browser (`demo/server.ts`), connection or
  // not, and its replay could only reach GitHub Pages: never queue there.
  const checkOnline = options.isOnline ?? (DEMO_MODE ? () => true : isOnline)
  // The graph the write is for, taken now: a write that fails on the
  // connection mid-request is queued after the fact, by which time this tab
  // may have opened another graph, and replay would send it there.
  const graphId = input.graphId === undefined ? currentGraphId() : input.graphId
  // And the calendars its dates were read with, for the same reason.
  const calendar = input.calendar === undefined && givesDate(input.body) ? calendarsReadFor(graphId) : input.calendar

  const queueWrite = (): OfflineWriteOutcome<T> => {
    // Throws QueueStorageError when the write is not durable; the caller must
    // surface that instead of reporting a queued write.
    const mutation = enqueueMutation({ ...input, graphId, ...(calendar === undefined ? {} : { calendar }) })
    options.onQueued?.(mutation)
    const online = checkOnline()
    if (options.notify !== false) {
      // Only claim what is true: while offline the write waits for the
      // connection, while online it waits for the queued work ahead of it.
      notifyQueuedWrite(!online)
    }
    if (online) {
      // A queued write while online means the queue is not empty (ordering) or
      // a pass is running; make sure a pass follows this one.
      requestReplayWhenOnline()
    }
    return { delivery: 'queued', mutation }
  }

  if (!checkOnline()) return queueWrite()

  // Written to, so it is not deleted any more: what waited for its restore goes first.
  if (graphId !== null) deletedGraphs.delete(graphId)

  // Ordering: never send over the top of queued work, and never send while a
  // replay pass is walking the queue. Not in the demo, which never replays: a
  // queue an earlier version left there would hold every write behind it.
  if (!DEMO_MODE && (replayInFlight !== null || waitsBehindQueue(graphId))) return queueWrite()

  try {
    return { delivery: 'sent', value: await options.send(input) }
  } catch (error) {
    if (isConnectivityFailure(error) && !checkOnline()) {
      return queueWrite()
    }
    throw error
  }
}

/**
 * True for a failure that looks like "the request never reached the server"
 * (no HTTP status, or the API client's status-0 network error). Used only
 * together with a fresh offline check, so a 4xx/5xx still propagates.
 */
function isConnectivityFailure(error: unknown): boolean {
  if (error instanceof HttpMutationError) return false
  const status = getHttpStatus(error)
  return status === null || status === 0
}

// ---------------------------------------------------------------------------
// Notifications (existing addError / NotificationCenter channel)
// ---------------------------------------------------------------------------

const OFFLINE_TRANSITION_MESSAGE =
  'You are offline. Event and arc edits are saved on this device and will sync when the connection returns. Other changes (causal links, graph management, import/export, API keys) need a connection and are NOT saved.'

const QUEUED_WRITE_OFFLINE_MESSAGE =
  'This change was saved on this device and will be sent when the connection returns.'

const QUEUED_WRITE_ORDERED_MESSAGE =
  'This change was saved on this device and queued behind earlier unsent changes, so it is sent in order.'

/**
 * Add a notification unless the identical message is already showing, so a
 * burst of offline writes does not stack up identical notices.
 */
function addNotification(message: string, type: 'info' | 'network' | 'request' | 'general' = 'request', more: { passing?: true; quiet?: true } = {}): void {
  const { errors, addError } = useGlobalStore.getState()
  if (errors.some((error) => error.message === message)) return
  addError({ type, message, ...more })
}

/**
 * Passing: the count of unsent changes stays on screen (`OfflineIndicator`).
 * Quiet: the change's own line says that it waits (useGraphEditHistory's `queued`).
 */
function notifyQueuedWrite(isOffline: boolean): void {
  addNotification(isOffline ? QUEUED_WRITE_OFFLINE_MESSAGE : QUEUED_WRITE_ORDERED_MESSAGE, 'info', { passing: true, quiet: true })
}

/** "You are offline" is untrue once the connection is back. */
function dropOfflineNotice(): void {
  const { errors, removeError } = useGlobalStore.getState()
  for (const error of errors) if (error.message === OFFLINE_TRANSITION_MESSAGE) removeError(error.id)
}

/** The error code and message in a refused answer's body, where it has them. */
async function refusalOf(response: Response): Promise<{ code?: string; message?: string }> {
  const body: unknown = await response.clone().json().catch(() => null)
  const { code, message } = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error ?? {}
  return {
    ...(typeof code === 'string' ? { code } : {}),
    ...(typeof message === 'string' ? { message } : {}),
  }
}

const REPLAY_UNAUTHORIZED_MESSAGE =
  'Saved changes could not be sent: the server refused the API key (HTTP 401). They stay on this device; use another key in Settings, under This browser’s key, to send them.'

// One 401 notice per credential per session: a retry that fails the same way
// after the person dismissed it must not bring it back every minute.
const unauthorizedNoticedFor = new Set<string>()

function noticeReplayUnauthorized(key: string): void {
  if (unauthorizedNoticedFor.has(key)) return
  unauthorizedNoticedFor.add(key)
  addNotification(REPLAY_UNAUTHORIZED_MESSAGE, 'request')
}

/** Forget which credentials were announced (tests). */
export function resetReplayNotices(): void {
  unauthorizedNoticedFor.clear()
}

function formatRejection(rejected: RejectedMutation): string {
  const change = describeChange(rejected.mutation)
  if (rejected.status === 404 && rejected.message.startsWith(GRAPH_GONE_PREFIX)) {
    return `A queued change was not synced: ${change}. The graph it was made in no longer exists. It was removed from the queue.`
  }
  if (rejected.skippedDependent) {
    return `Skipped a queued change: ${change}. An earlier change to the same item was rejected.`
  }
  const status = rejected.status !== null ? ` (HTTP ${rejected.status})` : ''
  return `A queued change was rejected by the server${status} and was not synced: ${change}.`
}

// ---------------------------------------------------------------------------
// Replay
// ---------------------------------------------------------------------------

/** Why a graph's queued writes wait: what stops this browser's key, or that the graph has other calendars now. */
type Hold = { for: 'key'; reason: string } | { for: 'calendar' }

/**
 * The deleted graphs whose queued writes wait for a restore, with their names.
 * In memory: a reload, and a connection that returns, ask the server once more.
 */
const deletedGraphs = new Map<string, string>()

const waitsForRestore = ({ graphId }: QueuedMutation): boolean => typeof graphId === 'string' && deletedGraphs.has(graphId)

/** A graph was restored, or removed for good: send what waited for it, or learn that it is lost. */
export function releaseGraphWrites(graphId: string): void {
  if (!deletedGraphs.delete(graphId)) return
  retryAttempt = 0
  cancelScheduledReplay()
  syncQueueCounts()
  // A pass under way took the graph for deleted when it began: another follows it.
  if (isOnline()) void (replayInFlight ?? Promise.resolve()).then(() => replayQueuedMutations(activeSyncOptions ?? {}))
}

/** The person gave up the writes that waited for a deleted graph. Returns how many. */
export function discardGraphWrites(graphId: string): number {
  const name = deletedGraphs.get(graphId)
  const waiting = getQueuedMutations().filter((mutation) => mutation.graphId === graphId)
  for (const mutation of waiting) removeMutation(mutation.id)
  deletedGraphs.delete(graphId)
  syncQueueCounts()
  if (waiting.length > 0) {
    useGlobalStore.getState().addError({
      type: 'info',
      message: `Discarded ${waiting.length} saved ${waiting.length === 1 ? 'change' : 'changes'} made in ${name === undefined ? 'a deleted graph' : `“${name}”`}.`,
    })
  }
  return waiting.length
}

/**
 * The graphs whose queued writes the server refused to this browser's key
 * (403) or for their dates, with why. For that key only: another may be
 * allowed them. In memory, so a reload asks the server once more.
 */
const holds: { key: string | null; graphs: Map<string | null | undefined, Hold> } = { key: null, graphs: new Map() }

function heldGraphs(): Map<string | null | undefined, Hold> {
  const key = currentApiKey()
  if (holds.key !== key) {
    holds.key = key
    holds.graphs.clear()
  }
  return holds.graphs
}

/** What holds a write, the key first: a decision about dates it may not send would come to nothing. */
function holdOn(mutation: QueuedMutation): Hold['for'] | null {
  if (isUnscoped(mutation)) return null
  const on = [...heldGraphs()].filter(([graphId]) => mayBeSameGraph(graphId, mutation.graphId)).map(([, hold]) => hold.for)
  return on.includes('key') ? 'key' : (on[0] ?? null)
}

const isHeld = (mutation: QueuedMutation): boolean => holdOn(mutation) !== null

/** Waits for a person's decision about its graph, whatever else is queued. */
const waits = (mutation: QueuedMutation): boolean => isHeld(mutation) || waitsForRestore(mutation)

/** Whether a write to `graphId` has to wait its turn: queued work is ahead of it that does not wait for another graph's sake. */
function waitsBehindQueue(graphId: string | null): boolean {
  return getQueuedMutations().some((mutation) => !waits(mutation) || mayBeSameGraph(mutation.graphId, graphId))
}

/** Whether a pass has anything to send: writes that neither wait nor stand behind one with no known graph. */
function hasSendable(): boolean {
  const queue = getQueuedMutations()
  const decision = queue.findIndex(isUnscoped)
  return (decision === -1 ? queue : queue.slice(0, decision)).some((mutation) => !waits(mutation))
}

/** Ask again for the held writes: the key changed, or the person says it may send them now. */
export function retryHeldMutations(): void {
  heldGraphs().clear()
  retryAttempt = 0
  cancelScheduledReplay()
  syncQueueCounts()
  if (isOnline() && getQueueSize() > 0) void replayQueuedMutations(activeSyncOptions ?? {})
}

/** The person gave up the held writes. One notice names them. */
export function discardHeldMutations(): number {
  return discard(getQueuedMutations().filter((mutation) => holdOn(mutation) === 'key'), 'key')
}

/** Drop held writes and what held them. One notice names them. */
function discard(held: readonly QueuedMutation[], from: Hold['for']): number {
  for (const mutation of held) removeMutation(mutation.id)
  for (const [graphId, hold] of heldGraphs()) {
    if (hold.for === from && held.some((mutation) => mayBeSameGraph(graphId, mutation.graphId))) heldGraphs().delete(graphId)
  }
  syncQueueCounts()
  if (held.length > 0) {
    useGlobalStore.getState().addError({
      type: 'info',
      message: `Discarded ${countOfChanges(held.length)} saved on this device: ${describeChanges(held)}.`,
    })
  }
  return held.length
}

/** The queued writes of a graph that wait, those that give a date and those that came after one of them. */
const heldForCalendar = (graphId: string): QueuedMutation[] =>
  getQueuedMutations().filter((mutation) => holdOn(mutation) === 'calendar' && mayBeSameGraph(mutation.graphId, graphId))

/**
 * The person said what a graph's held writes keep: `written`, their dates as
 * they were given, or `moments`, their places on the timeline. They are read
 * with `calendar`, the one the graph has now, and sent. Answers null, or why
 * the dates cannot be kept, with nothing changed.
 */
export function settleHeldDates(graphId: string, calendar: WorldCalendarSet | null, keep: 'written' | 'moments'): string | null {
  const dated = datedOf(graphId)
  const settled: QueuedMutation[] = []
  for (const mutation of dated) {
    const next = keep === 'written' ? withDatesIn(mutation, calendar) : { ok: true as const, mutation: withPlaceIn(mutation, calendar) }
    if (!next.ok) return next.reason
    settled.push(next.mutation)
  }
  replaceMutations(settled)
  heldGraphs().delete(graphId)
  retryAttempt = 0
  cancelScheduledReplay()
  syncQueueCounts()
  if (isOnline() && getQueueSize() > 0) void replayQueuedMutations(activeSyncOptions ?? {})
  return null
}

/**
 * The graph whose writes wait for a decision about their dates is not there to
 * be asked: it was deleted meanwhile. Send them, so that the server says so and
 * they wait for its restore instead.
 */
export function askAgainForDates(graphId: string): void {
  const held = heldGraphs()
  if (held.get(graphId)?.for !== 'calendar') return
  held.delete(graphId)
  retryAttempt = 0
  cancelScheduledReplay()
  syncQueueCounts()
  if (isOnline()) void (replayInFlight ?? Promise.resolve()).then(() => replayQueuedMutations(activeSyncOptions ?? {}))
}

/** The held writes that give a date in the graph's old calendars. */
const datedOf = (graphId: string): QueuedMutation[] => heldForCalendar(graphId).filter((mutation) => mutation.calendar !== undefined)

/** Why the graph's held writes cannot keep their dates as written in `calendar`, or null when they can. */
export function whyNotAsWritten(graphId: string, calendar: WorldCalendarSet | null): string | null {
  for (const mutation of datedOf(graphId)) {
    const next = withDatesIn(mutation, calendar)
    if (!next.ok) return next.reason
  }
  return null
}

/**
 * The person gave up a graph's writes that were dated in its old calendars.
 * The rest waited only for their turn, and is sent.
 */
export function discardHeldDates(graphId: string): number {
  const given = discard(datedOf(graphId), 'calendar')
  if (isOnline() && getQueueSize() > 0) void replayQueuedMutations(activeSyncOptions ?? {})
  return given
}

/**
 * Mirror the queue's size, how much of it predates graph recording, how much is
 * held and how much waits for a restore, into the store.
 */
function syncQueueCounts(): void {
  const queue = getQueuedMutations()
  const state = useGlobalStore.getState()
  state.setPendingMutationCount(queue.length)
  state.setUnscopedMutationCount(queue.filter(isUnscoped).length)
  const waiting = [...deletedGraphs]
    .map(([graphId, name]) => ({ graphId, name, count: queue.filter((mutation) => mutation.graphId === graphId).length }))
    .filter(({ count }) => count > 0)
  if (JSON.stringify(waiting) !== JSON.stringify(state.deletedGraphMutations)) state.setDeletedGraphMutations(waiting)
  const count = queue.filter((mutation) => holdOn(mutation) === 'key').length
  const reasons = [...heldGraphs().values()].flatMap((hold) => (hold.for === 'key' ? [hold.reason] : []))
  const reason = [...new Set(reasons)].join(' ')
  const before = state.heldMutations
  if (count === 0 ? before !== null : before?.count !== count || before.reason !== reason) {
    state.setHeldMutations(count === 0 ? null : { count, reason })
  }
  const dated = [...heldGraphs()].flatMap(([graphId, hold]) => {
    const waiting = hold.for === 'calendar' && graphId ? heldForCalendar(graphId).length : 0
    return waiting > 0 ? [{ graphId: graphId!, count: waiting, dated: datedOf(graphId!).length }] : []
  })
  if (JSON.stringify(dated) !== JSON.stringify(state.datedMutations)) state.setDatedMutations(dated)
}

/**
 * The person chose to send the writes saved before graphs were recorded to the
 * graph that is open now: stamp it on them and replay. Returns how many.
 */
export function sendUnscopedToGraph(graphId: string): number {
  const stamped = stampUnscopedMutations(graphId)
  syncQueueCounts()
  if (stamped > 0) void replayQueuedMutations(activeSyncOptions ?? {})
  return stamped
}

/**
 * The demo never queues or replays (see `submitMutation`): drop any queue an
 * earlier version of it left in this browser, which nothing would ever send.
 */
export function discardDemoQueue(): void {
  try {
    clearMutationQueue()
  } catch {
    // No storage: there is no queue to drop.
  }
}

/** The person chose to discard those writes. One summary notice says how many. */
export function discardUnscopedMutations(): number {
  const unscoped = getQueuedMutations().filter(isUnscoped)
  for (const mutation of unscoped) removeMutation(mutation.id)
  syncQueueCounts()
  // Writes queued behind the discarded ones were held with them; send them now.
  if (unscoped.length > 0 && getQueueSize() > 0) void replayQueuedMutations(activeSyncOptions ?? {})
  if (unscoped.length > 0) {
    const noun = unscoped.length === 1 ? 'change' : 'changes'
    useGlobalStore.getState().addError({
      type: 'info',
      message: `Discarded ${unscoped.length} saved ${noun} that did not record which graph ${unscoped.length === 1 ? 'it was' : 'they were'} made in.`,
    })
  }
  return unscoped.length
}

// One replay pass at a time so an `online` event, a startup pass and a retry
// cannot interleave and send the same write twice within one pass.
let replayInFlight: Promise<ReplayResult> | null = null

/** Retry scheduling state; only active between `startOfflineSync` and teardown. */
let retryTimer: ReturnType<typeof setTimeout> | null = null
let retryAttempt = 0
let activeSyncOptions: OfflineSyncOptions | null = null

const DEFAULT_RETRY_BASE_DELAY_MS = 2000
const DEFAULT_RETRY_MAX_DELAY_MS = 60000

export interface OfflineSyncOptions {
  send?: MutationSender
  /**
   * The app's query client. After a pass that sent something, the entity and
   * graph queries are refreshed, so replayed writes show without waiting for
   * the data to go stale.
   */
  queryClient?: Pick<QueryClient, 'invalidateQueries'>
  /** First retry delay after a retryable failure. Doubles up to the maximum. */
  retryBaseDelayMs?: number
  /** Ceiling for the retry delay. */
  retryMaxDelayMs?: number
}

function cancelScheduledReplay(): void {
  if (retryTimer !== null) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
}

function nextRetryDelay(): number {
  const base = activeSyncOptions?.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS
  const max = activeSyncOptions?.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS
  // The server's own wait beats the schedule when it is longer.
  const delay = Math.max(Math.min(base * 2 ** retryAttempt, max), serverRetryAfterMs)
  serverRetryAfterMs = 0
  retryAttempt += 1
  return delay
}

/**
 * Schedule one replay pass. Only active after `startOfflineSync` (so calling
 * `replayQueuedMutations` directly, as the unit tests do, never leaves a timer
 * behind). Nothing is scheduled while the device is offline: the `online` event
 * starts the next pass.
 */
function scheduleReplay(delayMs: number): void {
  const options = activeSyncOptions
  if (options === null) return
  if (!isOnline()) return
  cancelScheduledReplay()
  retryTimer = setTimeout(() => {
    retryTimer = null
    void replayQueuedMutations(options)
  }, delayMs)
}

/**
 * Ask for a pass as soon as possible, e.g. after a write was queued because the
 * queue was not empty. Safe to call when a pass is running.
 */
function requestReplayWhenOnline(): void {
  if (activeSyncOptions === null) return
  if (!isOnline()) return
  if (replayInFlight !== null) return
  if (retryTimer !== null) return
  scheduleReplay(0)
}

/** The queries a replayed write can change: its entities, what is inferred from them, and the graph's counts and version. */
const REPLAYED_QUERY_ROOTS = [['events'], ['arcs'], ['causal'], ['inference'], ['graphs']] as const

function refreshAfterReplay(queryClient: Pick<QueryClient, 'invalidateQueries'> | undefined): void {
  if (!queryClient) return
  for (const queryKey of REPLAYED_QUERY_ROOTS) void queryClient.invalidateQueries({ queryKey: [...queryKey] })
}

/**
 * Replay the durable queue once and mirror the resulting count into the store.
 * Rejections are surfaced through `addError`; retryable failures are left queued
 * (the indicator shows the outstanding count, and `startOfflineSync` schedules
 * the retry).
 */
export function replayQueuedMutations(options: OfflineSyncOptions = {}): Promise<ReplayResult> {
  if (replayInFlight) return replayInFlight

  const send = options.send ?? createHttpMutationSender()
  useGlobalStore.getState().setSyncInProgress(true)
  const pass = replayMutationQueue(send, {
    isOnline,
    // A write queued before the graph was recorded waits for the person's
    // choice (send to the open graph, or discard), not for a retry.
    holdWhen: isUnscoped,
    deletedGraphs: [...deletedGraphs.keys()],
    onGraphDeleted: ({ graphId, graphName }) => deletedGraphs.set(graphId, graphName),
    heldGraphs: [...heldGraphs().keys()],
    onHeld: ({ graphId }, error) => {
      if (error instanceof HttpMutationError && error.heldFor === 'calendar') {
        heldGraphs().set(graphId, { for: 'calendar' })
        return
      }
      const reason = error instanceof HttpMutationError ? error.reason : undefined
      heldGraphs().set(graphId, { for: 'key', reason: reason ?? 'The server did not allow this browser’s key to make them.' })
    },
    onRejected: (rejected) => {
      // The server answered: refused, not a failed connection.
      addNotification(formatRejection(rejected), rejected.status === null ? 'network' : 'request')
    },
    onStorageError: (error) => {
      // The write was sent but is still on disk, so it may be sent again.
      addNotification(error.message, 'general')
    },
  })
    .catch((error: unknown) => {
      console.error('Offline queue replay threw unexpectedly:', error)
      return {
        replayed: [],
        rejected: [],
        remaining: getQueueSize(),
        retryable: false,
        held: false,
      } satisfies ReplayResult
    })
    .finally(() => {
      replayInFlight = null
      useGlobalStore.getState().setSyncInProgress(false)
      syncQueueCounts()
    })

  replayInFlight = pass
  void pass.then((result) => {
    if (result.replayed.length > 0) refreshAfterReplay(options.queryClient ?? activeSyncOptions?.queryClient)
    if (activeSyncOptions === null) return
    // Held writes wait for a decision; a pass or a retry would change nothing.
    if (!isOnline() || !hasSendable()) {
      retryAttempt = 0
      return
    }
    // `retryable` means the pass stopped on a retryable failure; otherwise new
    // writes arrived while the pass was running and want a follow-up pass.
    const delay = result.retryable ? nextRetryDelay() : 0
    scheduleReplay(delay)
  })
  return pass
}

/**
 * Start connectivity tracking, replay-on-reconnect and retry-on-failure. Call
 * once at app start. Returns a teardown function (used by tests; the app never
 * tears down).
 */
export function startOfflineSync(options: OfflineSyncOptions = {}): () => void {
  activeSyncOptions = options
  retryAttempt = 0
  cancelScheduledReplay()

  const initial = useGlobalStore.getState()
  initial.setOnline(isOnline())
  syncQueueCounts()
  initial.setSyncInProgress(false)

  const unsubscribeQueue = subscribeMutationQueue(() => {
    // Covers enqueues/removes from this tab and from another tab's `storage`
    // event, so the indicator cannot keep showing a count that is stale.
    syncQueueCounts()
  })

  const unsubscribeConnectivity = subscribeConnectivity((online) => {
    const state = useGlobalStore.getState()
    const wasOnline = state.isOnline
    state.setOnline(online)

    if (!online && wasOnline) {
      addNotification(OFFLINE_TRANSITION_MESSAGE, 'info')
      // Nothing can be sent while offline; drop any pending retry.
      cancelScheduledReplay()
    }

    if (online && !wasOnline) {
      dropOfflineNotice()
      retryAttempt = 0
      // It may have been restored meanwhile.
      deletedGraphs.clear()
      void replayQueuedMutations(options)
    }
  })

  // Another key may send what this one may not, and a refused one that works
  // again what has waited for it.
  const unsubscribeKey = onBrowserKeyEvent((event) => {
    if (event === 'changed' || event === 'accepted') retryHeldMutations()
  })

  // Pick up anything left from a previous session if we are already online.
  if (isOnline() && getQueueSize() > 0) {
    void replayQueuedMutations(options)
  }

  return () => {
    activeSyncOptions = null
    cancelScheduledReplay()
    deletedGraphs.clear()
    unsubscribeQueue()
    unsubscribeConnectivity()
    unsubscribeKey()
    heldGraphs().clear()
  }
}
