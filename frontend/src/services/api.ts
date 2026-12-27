import axios from 'axios'
import type { AxiosInstance, AxiosRequestConfig, AxiosResponse, AxiosError, InternalAxiosRequestConfig } from 'axios'
import {
  announceBrowserKey,
  currentApiKey,
  forgetApiKey,
  isCurrentKeyRefused,
  noteKeyAccepted,
  noteKeyRefused,
  rememberApiKey,
} from './currentApiKey'
import { keyRefusalText } from './keyRefusals'
import { toGraphVersion, type ServerVersionRef } from './graphVersions'
import { outOfTimeText, serverErrorText } from './failureText'
import {
  CALENDAR_CHANGED,
  CALENDAR_HEADER,
  announceCalendarOutdated,
  calendarsReadFor,
  datesHeldBack,
  mayWriteDates,
  readsDates,
  stampOf,
} from './graphCalendar'
import { noticeRateLimited, rateLimitedMessage, refusalStem, retryAfterSeconds } from './rateLimitNotice'
import { announceBulkWrite } from './bulkWrites'
import { noticeEditWarnings } from './editWarnings'
import { CLIENT_ID, CLIENT_ID_HEADER, CLIENT_KIND_HEADER } from './clientIdentity'
import { clearTabOwnChoice, getTabGraphId, isGraphScopedPath } from './activeGraph'
import { type WorldCalendarSet, compareInstants, storedCalendarSet, toInstant } from '@althistory/calendar'
import type { ServerEventFilter } from './eventFilter'
import type { IngestionPreview } from '@/types'
import { recordApiFailure } from '@/components/feedback/diagnostics'
import { API_BASE_URL } from './apiBaseUrl'

/** One entity a version added, changed or deleted, by kind and id. */
export interface VersionEntityRef {
    type: string
    id: string
}

/**
 * A version as Version history reads it: the counted `GraphVersion`, plus which
 * entities changed. The ids are never shown; Version history resolves them to
 * names ("Added link: “Census of 1851” → “Clerks' protest”").
 */
export interface GraphVersionWithEntities extends GraphVersion {
    entities?: {
        added: VersionEntityRef[]
        modified: VersionEntityRef[]
        deleted: VersionEntityRef[]
    }
}

function withChangedEntities(ref: ServerVersionRef): GraphVersionWithEntities {
    const pick = (list: Array<{ type: string; id: string }> | undefined): VersionEntityRef[] =>
        (list ?? []).map(({ type, id }) => ({ type, id }))
    return {
        ...toGraphVersion(ref),
        entities: {
            added: pick(ref.changes?.added),
            modified: pick(ref.changes?.modified),
            deleted: pick(ref.changes?.deleted),
        },
    }
}
import { 
  Event, 
  Arc, 
  CausalRelationship, 
  InferredPressure,
  CreateEventRequest,
  UpdateEventRequest,
  CreateArcRequest,
  UpdateArcRequest,
  CausalRelationshipData,
  EventFilters,
  ArcFilters,
  CausalPath,
  CausalSuggestion,
  SuggestionFeedbackRequest,
  EventCluster,
  Pattern,
  CopyResult,
  EntityFilter,
  TimeRange,
  Graph,
  GraphVersion,
  CreateGraphRequest,
  UpdateGraphRequest,
  CalendarChangeReport,
  BranchGraphRequest,
  MergeGraphRequest,
  ExportJob,
  ExportAdjustmentCounts,
  ExportCounts,
  ExportFormat,
  CreateExportJobRequest,
  AlthistoryExport,
  ExportValidationResult,
  GraphContents,
  UnreadableRecord,
  GraphStatus,
  ImportValidationResult,
  ImportPreview,
  ImportJob,
  ImportResult,
  ImportMode,
  ConflictResolution,
  ImportConflict,
  ImportError,
  EntityCounts,
  ApiKey,
  CreateApiKeyRequest,
  CreateApiKeyResponse,
  UpdateApiKeyRequest,
  ApiKeyStats,
  ApiKeyUsage,
  IngestResponse,
  WikipediaIngestRequest,
  WikidataIngestRequest,
  TextIngestRequest,
  ApproveIngestionRequest,
  StreamTokenResponse,
  SimulationRequestOptions,
  SimulationResult,
  GraphMergeRequest,
  GraphMergeResponse,
  DeletedArc,
  RestoredArc,
  RestoredEvent
} from '@/types'
import type { GenerationJob, GenerationRequest } from '@/types/generation'
import type { HistoryCheck } from '@/types/historyCheck'

// Shape of the error bodies the API returns alongside a non-2xx status.
// `data` is `any` on an AxiosResponse, so it is narrowed to this shape here.
interface APIErrorPayload {
  message?: string
  code?: string
  details?: unknown
  /**
   * The shape the backend's error handler actually sends: `{ error: { message,
   * details, ... } }`. A flat `{ message }` is accepted too, because some
   * responses are produced outside that handler.
   */
  error?: {
    message?: string
    code?: string
    details?: unknown
    /** On a 408: the limit that was reached, in milliseconds. */
    timeout?: number
  }
}

// Shape of the `relationship` object returned by POST/PUT /causal/link.
// The server echoes the stored link back in its own column names rather than the
// CausalRelationshipData shape we send, and it is not consistent about it:
// create reads `strength`/`type`, update reads `weight`/`relationship_type`.
// Every field is therefore optional and both spellings are declared.
interface LinkRelationshipPayload {
  id?: string
  type?: CausalRelationship['relationship_type']
  relationship_type?: CausalRelationship['relationship_type']
  weight?: number
  strength?: number
  confidence?: number
  evidence?: string
  created_at?: string
  updated_at?: string
}

interface CausalLinkResponseData {
  cause: Event
  effect: Event
  relationship: LinkRelationshipPayload
}

// Result of POST /import/validate-incremental. Conflicts and errors reuse the
// shared import types; `wouldCreate` reports the per-entity counts that a
// subsequent import would add.
export interface IncrementalValidationResponse {
  valid: boolean
  conflicts: ImportConflict[]
  wouldCreate: EntityCounts
  errors?: ImportError[]
}

/**
 * The graph a request is for. A write names the graph its form was opened on,
 * and a query keyed on a graph passes it, so the request
 * names that graph even if the tab has opened another by the time it is sent
 * (the interceptor would otherwise send the tab's graph, and the answer would
 * be cached under the wrong one).
 */
export interface GraphScope {
    graphId?: string | null
    /** For a write: the calendars its dates were read with; left out, those the app has for the graph as it is sent. */
    calendar?: WorldCalendarSet | null
}

/** Request config naming `scope`'s graph, or nothing (the tab's graph is sent). */
function scopedTo(scope: GraphScope | undefined): { headers?: Record<string, string> } {
    return scope?.graphId ? { headers: { 'X-Graph-Id': scope.graphId } } : {}
}

/** The same for a write: no config at all when it names no graph. */
function writtenTo(scope: GraphScope | undefined): [] | [{ headers?: Record<string, string> }] {
    if (!scope?.graphId) return []
    const { headers } = scopedTo(scope)
    return [{ headers: { ...headers, ...(scope.calendar === undefined ? {} : { [CALENDAR_HEADER]: stampOf(scope.calendar) }) } }]
}

const SUGGESTED_TYPES = ['direct', 'indirect', 'contributory'] as const

/** A score of 0 to 1, or nothing. */
function scoreOf(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined
}

/**
 * A suggestion as the app holds it, from the one the server sends; nothing for
 * one that lacks its events, its weight or its confidence.
 *
 * The server puts the weight, confidence and type inside
 * `suggested_relationship` and sends no id. Read as if they were on top, the
 * confidence filter let everything through, an accepted link went out with no
 * strength (and was refused), every suggestion had the same (undefined) id, so
 * accepting one acted on all, and the canvas threw on the second edge of that
 * id (#65). A suggestion is named by its pair: a graph suggests a pair once.
 */
export function toCausalSuggestion(raw: unknown): CausalSuggestion | undefined {
    if (typeof raw !== 'object' || raw === null) return undefined
    const record = raw as Record<string, unknown>
    const relationship = (typeof record.suggested_relationship === 'object' && record.suggested_relationship !== null
        ? record.suggested_relationship
        : {}) as Record<string, unknown>
    const cause = record.cause_event_id
    const effect = record.effect_event_id
    const weight = scoreOf(relationship.weight)
    const confidence = scoreOf(relationship.confidence)
    if (typeof cause !== 'string' || !cause || typeof effect !== 'string' || !effect) return undefined
    if (weight === undefined || confidence === undefined) return undefined
    const type = (SUGGESTED_TYPES as readonly unknown[]).includes(relationship.relationship_type)
        ? relationship.relationship_type as CausalSuggestion['relationship_type']
        : 'direct'
    const reasoning = typeof record.reasoning === 'string' && record.reasoning.trim()
        ? record.reasoning
        : typeof relationship.evidence === 'string' ? relationship.evidence : ''
    return {
        id: `${cause}->${effect}`,
        cause_event_id: cause,
        effect_event_id: effect,
        suggested_weight: weight,
        confidence,
        relationship_type: type,
        reasoning,
    }
}

/** What the suggestions are read with, beyond the event they are for. */
export interface SuggestionQuery {
    /** Only those at least this sure (the server's default is 0.5). */
    minConfidence?: number
    /** At most this many, the most confident first (the server allows 100). */
    limit?: number
}

/**
 * An arc as the app reads it, from the arc the server sends.
 *
 * The server keeps an arc's parent in `metadata.parentArcId` (`Arc.toJSON` has
 * no parent field; the CLI, MCP and the arc routes all record it there), while
 * the app reads `parent_arc_id`. Without this every nested arc was drawn at the
 * top level against a real server, with no children, and the client-side
 * checks that keep a child inside its parent never fired (#63). A
 * `parent_arc_id` the server does send is kept.
 */
export function arcFromServer(arc: Arc): Arc {
    const recorded = arc.metadata?.parentArcId
    const fromMetadata = typeof recorded === 'string' && recorded.trim() !== '' ? recorded : null
    const field = typeof arc.parent_arc_id === 'string' && arc.parent_arc_id !== '' ? arc.parent_arc_id : null
    return { ...arc, parent_arc_id: field ?? fromMetadata }
}

/** For the routes that read every record of a graph: a graph of thousands of events can take longer than the default. */
const WHOLE_GRAPH_TIMEOUT_MS = 60_000

/** The most items a list route sends in one page (its `limit` cap). */
const LIST_PAGE_LIMIT = 1000

/** Pages `everyPage` reads at most: a million items, far past any graph's arcs or anyone's graphs. */
const MAX_LIST_PAGES = 1000

/** An item's id, when it has one, to tell one page from the next. */
function idOf(item: unknown): unknown {
    return typeof item === 'object' && item !== null ? (item as { id?: unknown }).id : undefined
}

/** A graph's first and last events by time, and how many it holds (`events.getSpan`). */
export interface EventSpan {
    first: Event | null
    last: Event | null
    total: number
}

/**
 * One page of the graph's events, oldest first, optionally between two
 * instants (both included), and how many events the same query holds in all.
 */
export interface EventPage {
    events: Event[]
    total: number
}

/**
 * What `events.getPage` asks for: the list route's own parameters, its
 * filters included (#106). A list is sent as the parameter repeated.
 */
export interface EventPageQuery extends ServerEventFilter {
    limit: number
    offset: number
    /** A sample in place of a page: `limit` of what matches, taken evenly from all of it (with `offset` 0). */
    spread?: true
    /** The window's first and last instants, as ISO 8601 (`toISOString`, which an `AxisDate` answers exactly). */
    startTime?: string
    endTime?: string
}

/** A list parameter as the routes read it: `actor=a&actor=b`, not axios's `actor[]=a`. */
const REPEATED_PARAMS = { indexes: null } as const

/** Where a branch departs from its parent (`GET /api/graphs/:id/divergence`). */
export interface GraphDivergence {
    /** The earliest event that happens otherwise, was added (`from` null) or removed (`to` null); null for none. */
    first: { from: Event | null; to: Event | null } | null
    /** The ids of the events only one of the two has, as both are now. */
    onlyInBranch: string[]
    onlyInParent: string[]
    /** Changed events that cannot be read, and so were not compared. */
    unreadable: UnreadableRecord[]
}

/**
 * How many events each stretch of a history holds (`GET /events/stats/periods`):
 * the periods that hold any, oldest first, all of one length, laid end to end
 * from `first`. Moments are ISO 8601; a period's `end` is the next one's start.
 */
export interface EventPeriods {
    total: number
    first: string | null
    last: string | null
    periods: Array<{ start: string; end: string; count: number }>
}

/** A name the graph's events give as actor or target (`GET /events/stats/actors`). */
export interface ActorSummary {
    name: string
    events: number
    asActor: number
    asTarget: number
    /** ISO 8601: the moments of its first and last events. */
    first: string
    last: string
}

/**
 * A part of the causal graph (`GET /causal/neighbourhood` or `/causal/overview`,
 * #106): some events, oldest first, the links between them, and, by event, how
 * many of its links lead to an event left out.
 */
export interface CausalGraphPart {
    events: Event[]
    relationships: CausalRelationship[]
    /** A neighbourhood: all within its depth are here. An overview: it is the whole graph. */
    complete: boolean
    linksOut: Record<string, number>
    totals: { events: number; relationships: number }
    focus?: string[]
    missing?: string[]
    depth?: number
}

/** One page of a list route, as it answers. */
interface ListPage<T> {
    data: T[]
    pagination?: { total?: number; hasMore?: boolean }
}

/**
 * Every item of a paged list, fetched page by page (#94).
 *
 * A list route sends fifty items unless asked for more, so a caller that asked
 * for none silently showed the first fifty arcs or graphs of a larger set.
 * Pages of the route's maximum are fetched until the server says there are no
 * more. A page shorter than asked for also ends it, since one route's
 * `hasMore` is computed from an approximate total. A page that starts with
 * the item the previous one started with (a server ignoring `offset`), or a
 * list still going after a bound on the number of pages, is an error rather
 * than a list cut short without saying so, and it cannot loop forever.
 */
async function everyPage<T>(fetchPage: (limit: number, offset: number) => Promise<ListPage<T>>): Promise<{ items: T[]; total: number }> {
    const items: T[] = []
    let total: number | undefined
    let previousFirst: unknown
    for (let pageIndex = 0; ; pageIndex++) {
        const page = await fetchPage(LIST_PAGE_LIMIT, pageIndex * LIST_PAGE_LIMIT)
        const first = idOf(page.data[0])
        if (pageIndex > 0 && first !== undefined && first === previousFirst) {
            // Never a silently partial list (#94): say it could not be read whole.
            throw new APIError('The list could not be read whole: the server sent the same page twice.', 0, 'INCOMPLETE_LIST')
        }
        previousFirst = first
        items.push(...page.data)
        total = page.pagination?.total
        const more = page.pagination?.hasMore ?? false
        if (!more || page.data.length < LIST_PAGE_LIMIT) break
        if (pageIndex + 1 >= MAX_LIST_PAGES) {
            throw new APIError(`The list could not be read whole: it still had more after ${MAX_LIST_PAGES} pages.`, 0, 'INCOMPLETE_LIST')
        }
    }
    return { items, total: Math.max(total ?? 0, items.length) }
}

/**
 * How the server is refusing this browser, or null when it is not:
 * `missing` (no key, 401), `rejected` (its key was refused, 401), or
 * `forbidden` (the key lacks the permission, 403).
 */
export type ApiAccessProblem = 'missing' | 'rejected' | 'forbidden'

/**
 * Refusals a key limited to some graphs meets in normal use, which say what it
 * may not do rather than that it is the wrong key: activating a graph (the
 * active graph is server-wide), and reading a server's active graph that is
 * not one of its own. They are expected, not failures, so they are not logged
 * or kept for a feedback report. The app does not depend on either answer: a
 * switch opens the graph in the tab alone (useSwitchGraph), the reconciler
 * reads a hidden active graph as nothing to follow, and every graph request,
 * a copy included, names the tab's graph.
 */
export const ACTIVATION_NEEDS_ALL_GRAPHS = 'ACTIVATION_NEEDS_ALL_GRAPHS'
export const ACTIVE_GRAPH_OUTSIDE_KEY_SCOPE = 'ACTIVE_GRAPH_OUTSIDE_KEY_SCOPE'
const SCOPED_KEY_REFUSALS: ReadonlySet<string> = new Set([ACTIVATION_NEEDS_ALL_GRAPHS, ACTIVE_GRAPH_OUTSIDE_KEY_SCOPE])

function refusal(error: unknown): { status?: number; code?: string } {
  if (error instanceof APIError) return { status: error.status, code: error.code }
  if (axios.isAxiosError(error)) {
    const data = error.response?.data as { error?: { code?: unknown }; code?: unknown } | undefined
    const code = data?.error?.code ?? data?.code
    return { status: error.response?.status, code: typeof code === 'string' ? code : undefined }
  }
  // An error in APIError's shape (a test's, or one rebuilt by a caller).
  if (typeof error === 'object' && error !== null) {
    const { status, code } = error as { status?: unknown; code?: unknown }
    return { status: typeof status === 'number' ? status : undefined, code: typeof code === 'string' ? code : undefined }
  }
  return {}
}

/** A 403 with `code`: one of the scoped-key refusals above. */
export function isRefusal(error: unknown, code: string): boolean {
  const { status, code: actual } = refusal(error)
  return status === 403 && actual === code
}

export function apiAccessProblem(error: unknown): ApiAccessProblem | null {
  const { status, code } = refusal(error)
  // The server's active graph is not one this key may read: the key works,
  // and its own graphs can still be opened (in this tab, by X-Graph-Id).
  if (status === 403 && code === ACTIVE_GRAPH_OUTSIDE_KEY_SCOPE) return null
  if (status === 403) return 'forbidden'
  if (status === 401) return code === 'KEY_INVALID' || isCurrentKeyRefused() ? 'rejected' : 'missing'
  return null
}

/** Store a key for this browser; the next request sends it. */
export function storeApiKey(key: string): void {
  // A graph this tab opened for itself was one the old key could read; with
  // another key the tab follows the server again until it chooses anew.
  clearTabOwnChoice()
  rememberApiKey(key)
}

/** Forget this browser's key; the app's built-in key, if it has one, is sent from now on. */
export function forgetStoredApiKey(): void {
  clearTabOwnChoice()
  forgetApiKey()
}

/** Marks an answer made here, for a request that was not sent because the key is known to be refused. */
const NOT_SENT = 'Not sent: the server refused this key'

/**
 * Answer a request with the refusal the server gave this key, without sending
 * it: a page's dozen requests with a dead key would use up the attempts the
 * server allows an address, and then a good key would have to wait too.
 */
function answerRefused(config: InternalAxiosRequestConfig): void {
  config.adapter = () =>
    Promise.reject(
      new axios.AxiosError('Request failed with status code 401', 'ERR_BAD_REQUEST', config, undefined, {
        status: 401,
        statusText: NOT_SENT,
        headers: {},
        config,
        data: { error: { code: 'KEY_INVALID', message: 'Invalid or expired API key' } },
      })
    )
}

/** The key a request was sent with. */
function sentKey(config: { headers?: unknown } | undefined): string | null {
  const key = (config?.headers as Record<string, unknown> | undefined)?.['X-API-Key']
  return typeof key === 'string' ? key : null
}

// Custom error class for API errors
/** Client-side budget for a synchronous extraction; see `ingest` below. */
const INGEST_REQUEST_TIMEOUT_MS = 310_000
/** Client-side budget for the check of a whole graph; see `checks` below. */
const CHECK_REQUEST_TIMEOUT_MS = 60_000

/**
 * How long a merge, its preview, a branch, or a change of a graph's calendar
 * and its dry run is waited for. The server's own limit (a minute, unless
 * `MERGE_TIMEOUT_MS` or `CALENDAR_TIMEOUT_MS` raises it) is reached long before this, and says that nothing was changed; giving up here could not say
 * that.
 */
const WHOLE_GRAPH_WRITE_TIMEOUT_MS = 600_000

/**
 * How long a transfer of a whole graph may stand still, or its answer be
 * waited for after it. The limit is on the silence and not on the length: a
 * file of 40 MB takes minutes on a slow connection.
 */
const TRANSFER_SILENCE_MS = 120_000

/** How far a transfer is, in bytes; `total` is null when the server does not say. */
export interface TransferProgress {
  loaded: number
  total: number | null
}

/** Send a request that carries a whole graph up or down, and give up only once nothing has moved for a while. */
async function transfer<T>(
  send: (config: Pick<AxiosRequestConfig, 'timeout' | 'signal' | 'onUploadProgress' | 'onDownloadProgress'>) => Promise<T>,
  onReceived?: (progress: TransferProgress) => void
): Promise<T> {
  const silence = new AbortController()
  let timer = setTimeout(() => silence.abort(), TRANSFER_SILENCE_MS)
  const moved = () => {
    clearTimeout(timer)
    timer = setTimeout(() => silence.abort(), TRANSFER_SILENCE_MS)
  }
  try {
    return await send({
      timeout: 0,
      signal: silence.signal,
      onUploadProgress: moved,
      onDownloadProgress: ({ loaded, total }) => {
        moved()
        onReceived?.({ loaded, total: total ?? null })
      },
    })
  } catch (error) {
    if (silence.signal.aborted) throw new APIError('The server did not answer in time.', 0, 'TIMEOUT')
    throw error
  } finally {
    clearTimeout(timer)
  }
}

export class APIError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
    public details?: unknown,
    /** Set on a 429: what was refused (see `refusalStem`), and how long to wait. */
    public refusal?: string,
    public retryAfter?: number | null
  ) {
    super(message)
    this.name = 'APIError'
  }
}

// Error handler utility
function handleAPIError(error: AxiosError): never {
  // Already said in the API's terms (a list that could not be read whole).
  if (error instanceof APIError) throw error
  if (error.response) {
    // Server responded with error status
    const { status, data } = error.response
    const payload = data as APIErrorPayload
    // The backend nests the message under `error`; reading only the flat
    // `message` made every server error read as axios's own
    // "Request failed with status code N", which hid the reason -- including
    // a validation message that says which field is wrong.
    let message =
      payload?.error?.message || payload?.message || error.message
    // A refused request says what was refused and when to retry, not the
    // server's bare "Rate limit exceeded: 60/minute".
    // (A generation refused at its own limit says which limit, and is shown so.)
    if (status === 429 && payload?.error?.code !== 'GENERATION_LIMITED') message = rateLimitedMessage(error.config ?? {})
    if (status === 408) message = outOfTimeText(payload?.error?.timeout)
    // "Internal server error" says neither what happened nor what to do.
    if (status >= 500) message = serverErrorText(status, message)
    const code = payload?.error?.code || payload?.code
    // A refused key, or one without the permission: what is missing, not
    // "Missing required permissions: write:events".
    message = keyRefusalText(status, code, message) ?? message
    const details = payload?.error?.details ?? payload?.details
    if (status === 429) {
      throw new APIError(
        message,
        status,
        code,
        details,
        refusalStem(error.config ?? {}),
        retryAfterSeconds(error.response)
      )
    }
    throw new APIError(message, status, code, details)
  } else if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
    // The client stopped waiting; the server may well be working on it.
    throw new APIError('The server did not answer in time.', 0, 'TIMEOUT')
  } else if (error.request) {
    // Network error
    throw new APIError('Network error - please check your connection', 0, 'NETWORK_ERROR')
  } else {
    // Other error
    throw new APIError(error.message, 0, 'UNKNOWN_ERROR')
  }
}

/**
 * The graph a copy is made from: the one its form was opened on, else this
 * tab's, or (with none open) the server's active graph.
 */
function copySource(scope?: GraphScope): { sourceGraphId?: string } {
  const graphId = scope?.graphId ?? getTabGraphId()
  return graphId ? { sourceGraphId: graphId } : {}
}

/** A read that names in its path the graph whose dates it gives, or another: whose they are. */
type DatedConfig = AxiosRequestConfig & { datesOf?: string }

/** A read made again because its dates were of other calendars: how often it was. */
type HeldConfig = InternalAxiosRequestConfig & { heldBack?: number; datesOf?: string }

class APIClient {
    private client: AxiosInstance

    constructor() {
        this.client = axios.create({
            baseURL: API_BASE_URL,
            timeout: 10000,
            headers: {
                'Content-Type': 'application/json',
            },
        })

        // Request interceptor
        this.client.interceptors.request.use(
            (config) => {
                // Add auth token / API key if available. A request that
                // brings a key of its own (`keys.check`) keeps it.
                const token = currentApiKey()
                if (token && !config.headers['X-API-Key']) {
                    // `/keys/me` still goes out: it is how a key that works
                    // again is found out.
                    if (isCurrentKeyRefused() && config.url !== '/keys/me') answerRefused(config)
                    config.headers.Authorization = `Bearer ${token}`
                    config.headers['X-API-Key'] = token
                }
                // Says who is writing, so the app's live change feed can tell
                // other writers' changes from this tab's own.
                config.headers[CLIENT_KIND_HEADER] = 'web'
                config.headers[CLIENT_ID_HEADER] = CLIENT_ID
                // Scope a graph's data to the graph this tab shows. Without the
                // header the server answers for ITS active graph, which another
                // tab, the CLI or an agent may have changed: this tab's edits
                // then went to that graph. A caller that names a graph keeps it.
                if (isGraphScopedPath(config.url) && !config.headers['X-Graph-Id']) {
                    const graphId = getTabGraphId()
                    if (graphId) config.headers['X-Graph-Id'] = graphId
                }
                // The calendars this tab read the write's dates with, so that
                // it is not saved as another date in a graph whose calendars
                // changed since.
                if (mayWriteDates(config.method, config.url) && !config.headers[CALENDAR_HEADER]) {
                    const read = calendarsReadFor(config.headers['X-Graph-Id'] as string | undefined)
                    if (read !== undefined) config.headers[CALENDAR_HEADER] = stampOf(read)
                }
                return config
            },
            (error) => Promise.reject(error)
        )

        // Response interceptor
        this.client.interceptors.response.use(
            (response) => {
                announceBulkWrite(response)
                noticeEditWarnings(response)
                const key = sentKey(response.config)
                if (key) noteKeyAccepted(key)
                return this.inCalendarsShown(response)
            },
            (error: AxiosError) => {
                // Not sent at all, and told to the person already.
                if (error.response?.statusText === NOT_SENT) return Promise.reject(error)
                // A request the app called off itself (a timeline window
                // superseded by the next): not a failure to log or report.
                if (axios.isCancel(error as unknown)) return Promise.reject(error)
                // Handle common errors
                // A refused key is kept, and nothing is sent in its place until
                // the person chooses: deleting it here made the build's key take
                // over without a word (#178).
                const answered = (error.response?.data as APIErrorPayload | undefined)?.error?.code
                const key = sentKey(error.config)
                if (key && error.response?.status === 401 && answered === 'KEY_INVALID') noteKeyRefused(key)
                if (key && error.response?.status === 403 && answered === 'PERMISSION_DENIED') announceBrowserKey('denied')

                // This tab has the graph's old calendars: read the graph again.
                const written = (error.config?.headers as Record<string, unknown> | undefined)?.['X-Graph-Id']
                if (answered === CALENDAR_CHANGED && typeof written === 'string') announceCalendarOutdated(written)

                // A refused request is told to the person, wherever it came from.
                noticeRateLimited(error.response, error.config)

                // Kept (path, status, code and request id only) for a feedback report.
                const failure = error.response?.data as { error?: { code?: unknown; requestId?: unknown }; requestId?: unknown } | undefined
                const requestId = failure?.error?.requestId ?? failure?.requestId
                const code = failure?.error?.code
                // An expected refusal for a key limited to some graphs, which
                // the app works around: not a failure to log or report.
                if (error.response?.status === 403 && typeof code === 'string' && SCOPED_KEY_REFUSALS.has(code)) {
                    return Promise.reject(error)
                }
                recordApiFailure({
                    method: error.config?.method,
                    url: error.config?.url,
                    baseURL: error.config?.baseURL,
                    status: error.response?.status,
                    code: typeof code === 'string' ? code : error.code,
                    requestId: typeof requestId === 'string' ? requestId : undefined,
                    message: error.message,
                })

                // Log error for debugging
                console.error('API Error:', {
                    url: error.config?.url,
                    method: error.config?.method,
                    status: error.response?.status,
                    message: error.message,
                    data: error.response?.data
                })
                
                return Promise.reject(error)
            }
        )
    }

    /** The answer to a read of dates, once they are of the calendars the app has for the graph (`datesHeldBack`). */
    private inCalendarsShown(response: AxiosResponse): AxiosResponse | Promise<AxiosResponse> {
        const { config } = response
        const stamp: unknown = response.headers?.[CALENDAR_HEADER.toLowerCase()]
        const { datesOf } = config as HeldConfig
        const graphId: unknown = datesOf ?? config.headers?.['X-Graph-Id']
        if (typeof stamp !== 'string' || typeof graphId !== 'string') return response
        if (!datesOf && !readsDates(config.method, config.url)) return response
        const tries = (config as HeldConfig).heldBack ?? 0
        const held = datesHeldBack(graphId, stamp, tries, config.signal as AbortSignal | undefined)
        if (!held) return response
        return held.then((shown) => (shown ? response : this.client.request({ ...config, heldBack: tries + 1 } as HeldConfig)))
    }

    // In-app feedback (issue #49): filed as a GitHub issue when the server has a token.
    feedback = {
        getConfig: async (): Promise<{ enabled?: boolean; serverFiling: boolean; repo: string | null }> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: { enabled?: boolean; serverFiling: boolean; repo: string | null } }> =
                    await this.client.get('/feedback/config')
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** Several GitHub calls, the screenshot among them: longer than the default timeout. */
        submit: async (report: {
            kind: 'bug' | 'idea' | 'other'
            title: string
            body: string
            screenshot?: string
        }): Promise<{ number: number; url: string; screenshotStored: boolean }> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: { number: number; url: string; screenshotStored: boolean } }> =
                    await this.client.post('/feedback', report, { timeout: 60_000 })
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },
    }

    // Event operations
    events = {
        getAll: async (filters?: EventFilters, options?: GraphScope): Promise<Event[]> => {
            try {
                const config: { params?: EventFilters; headers?: Record<string, string> } = { params: filters }
                if (options?.graphId) {
                    config.headers = { 'X-Graph-Id': options.graphId }
                }
                const response: AxiosResponse<{ success: boolean; data: Event[] }> = await this.client.get('/events', config)
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /**
         * Every event of a graph, page by page: `getAll` sends one page (fifty
         * events unless a limit says otherwise), which is not enough for a
         * caller that says what a graph holds or lacks (#154).
         */
        getEvery: async (options?: GraphScope): Promise<Event[]> => {
            try {
                const { items } = await everyPage<Event>(async (limit, offset) => {
                    const response: AxiosResponse<{ success: boolean } & ListPage<Event>> =
                        await this.client.get('/events', { params: { limit, offset }, ...scopedTo(options) })
                    return response.data
                })
                return items
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** Take back an event's deletion: it returns under the same id, with its links. */
        restore: async (id: string, options?: GraphScope): Promise<RestoredEvent> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: RestoredEvent }> =
                    await this.client.post(`/events/${encodeURIComponent(id)}/restore`, undefined, scopedTo(options))
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /**
         * One page of events, with the route's count of all it would list
         * (`pagination.total`). The timeline reads a window of a graph larger
         * than a page this way (#106): the window's bounds are the route's
         * `startTime` and `endTime`, either alone or both (equal bounds are
         * one instant), with the query's other filters.
         */
        getPage: async (query: EventPageQuery, options?: GraphScope & { signal?: AbortSignal }): Promise<EventPage> => {
            try {
                const response: AxiosResponse<{ success: boolean } & ListPage<Event>> = await this.client.get('/events', {
                    params: query,
                    paramsSerializer: REPEATED_PARAMS,
                    ...scopedTo(options),
                    signal: options?.signal,
                })
                const events = response.data.data
                return { events, total: Math.max(response.data.pagination?.total ?? 0, query.offset + events.length) }
            } catch (error) {
                // Called off (the view moved on): React Query drops it.
                if (axios.isCancel(error)) throw error
                handleAPIError(error as AxiosError)
            }
        },

        /** How the events a filter matches lie in time, counted by the server over the whole graph. */
        getPeriods: async (
            query: ServerEventFilter & { periods: number },
            options?: GraphScope & { signal?: AbortSignal }
        ): Promise<EventPeriods> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: EventPeriods }> = await this.client.get('/events/stats/periods', {
                    params: query,
                    paramsSerializer: REPEATED_PARAMS,
                    ...scopedTo(options),
                    signal: options?.signal,
                })
                return response.data.data
            } catch (error) {
                if (axios.isCancel(error)) throw error
                handleAPIError(error as AxiosError)
            }
        },

        /**
         * The names the graph's events give as actor or target, the most
         * involved first, and how many there are (#106): the whole graph's,
         * not only those of the events loaded. `q` keeps the names that hold
         * it; `name` the names given exactly (one actor's own entry).
         */
        getActors: async (
            query: { limit: number; offset: number; q?: string; name?: string[] },
            options?: GraphScope & { signal?: AbortSignal }
        ): Promise<{ actors: ActorSummary[]; total: number }> => {
            try {
                const response: AxiosResponse<{ success: boolean } & ListPage<ActorSummary>> = await this.client.get('/events/stats/actors', {
                    params: query,
                    paramsSerializer: REPEATED_PARAMS,
                    ...scopedTo(options),
                    signal: options?.signal,
                })
                const actors = response.data.data
                return { actors, total: Math.max(response.data.pagination?.total ?? 0, query.offset + actors.length) }
            } catch (error) {
                if (axios.isCancel(error)) throw error
                handleAPIError(error as AxiosError)
            }
        },

        getById: async (id: string, options?: GraphScope): Promise<Event> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: Event }> = await this.client.get(`/events/${id}`, scopedTo(options))
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        create: async (data: CreateEventRequest, options?: GraphScope): Promise<Event> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: Event }> = await this.client.post('/events', data, ...writtenTo(options))
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        update: async (id: string, data: UpdateEventRequest, options?: GraphScope): Promise<Event> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: Event }> = await this.client.put(`/events/${id}`, data, ...writtenTo(options))
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        delete: async (id: string, options?: GraphScope): Promise<void> => {
            try {
                await this.client.delete(`/events/${id}`, ...writtenTo(options))
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /**
         * The graph's first and last events by time, and how many it holds.
         * The list route sends events oldest first, so these are two one-item
         * pages: the first and the `total - 1`th. The two are ordered here
         * as well, so a server that sent them the other way round cannot
         * swap the span. For a span over every event, where the list itself
         * stops at a thousand.
         */
        getSpan: async (options?: GraphScope): Promise<EventSpan> => {
            try {
                const page = async (offset: number): Promise<ListPage<Event>> => {
                    const response: AxiosResponse<{ success: boolean } & ListPage<Event>> = await this.client.get('/events', {
                        params: { limit: 1, offset },
                        ...scopedTo(options),
                    })
                    return response.data
                }
                // Events deleted between the two requests leave the last page
                // empty: ask again with a fresh total, once, and then say the
                // span could not be read rather than give a wrong one.
                for (let attempt = 0; attempt < 2; attempt++) {
                    const head = await page(0)
                    const first = head.data[0]
                    if (!first) return { first: null, last: null, total: 0 }
                    const total = Math.max(head.pagination?.total ?? 1, 1)
                    const last = total > 1 ? (await page(total - 1)).data[0] : first
                    if (!last) continue
                    const reversed = compareInstants(toInstant(last.timestamp), toInstant(first.timestamp)) < 0
                    return reversed ? { first: last, last: first, total } : { first, last, total }
                }
                throw new APIError('The span of the graph\'s events could not be read: its events changed while it was read.', 0, 'INCONSISTENT_SPAN')
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },
    }

    // Arc operations
    arcs = {
        /** Every arc of the graph that matches, page by page (the route sends fifty unless asked). */
        getAll: async (filters?: ArcFilters, options?: GraphScope): Promise<Arc[]> => {
            try {
                const headers = options?.graphId ? { 'X-Graph-Id': options.graphId } : undefined
                const { items } = await everyPage<Arc>(async (limit, offset) => {
                    const response: AxiosResponse<{ success: boolean } & ListPage<Arc>> = await this.client.get('/arcs', {
                        params: { ...filters, limit, offset },
                        ...(headers ? { headers } : {}),
                    })
                    return response.data
                })
                return items.map(arcFromServer)
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        getById: async (id: string, options?: GraphScope): Promise<Arc> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: Arc }> = await this.client.get(`/arcs/${id}`, scopedTo(options))
                return arcFromServer(response.data.data)
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        create: async (data: CreateArcRequest, options?: GraphScope): Promise<Arc> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: Arc }> = await this.client.post('/arcs', data, ...writtenTo(options))
                return arcFromServer(response.data.data)
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        update: async (id: string, data: UpdateArcRequest, options?: GraphScope): Promise<Arc> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: Arc }> = await this.client.put(`/arcs/${id}`, data, ...writtenTo(options))
                return arcFromServer(response.data.data)
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** Resolves to what the arc let go of. */
        delete: async (id: string, options?: GraphScope): Promise<DeletedArc> => {
            try {
                const response: AxiosResponse<{ data?: Partial<DeletedArc> } | undefined> =
                    await this.client.delete(`/arcs/${id}`, ...writtenTo(options))
                const { movedChildArcs = [], unassignedEvents = [] } = response.data?.data ?? {}
                return { movedChildArcs, unassignedEvents }
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** Take back an arc's deletion: it returns under the same id, with the events and arcs it held. */
        restore: async (id: string, options?: GraphScope): Promise<RestoredArc> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: RestoredArc }> =
                    await this.client.post(`/arcs/${encodeURIComponent(id)}/restore`, undefined, scopedTo(options))
                const restored = response.data.data
                return { ...restored, arc: arcFromServer(restored.arc) }
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },
    }

    // Causal operations
    causal = {
        /** The events within `depth` links of the focus events, at most `limit`, and the links between them (#106). */
        getNeighbourhood: async (
            query: { eventIds: string[]; depth?: number; limit?: number },
            options?: GraphScope & { signal?: AbortSignal }
        ): Promise<CausalGraphPart> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: CausalGraphPart }> = await this.client.get('/causal/neighbourhood', {
                    params: { eventId: query.eventIds, depth: query.depth, limit: query.limit },
                    paramsSerializer: REPEATED_PARAMS,
                    ...scopedTo(options),
                    signal: options?.signal,
                })
                return response.data.data
            } catch (error) {
                if (axios.isCancel(error)) throw error
                handleAPIError(error as AxiosError)
            }
        },

        /** The `limit` events with the most links, and the links between them: a large graph with nothing in focus (#106). */
        getOverview: async (query: { limit?: number }, options?: GraphScope & { signal?: AbortSignal }): Promise<CausalGraphPart> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: CausalGraphPart }> = await this.client.get('/causal/overview', {
                    params: query,
                    ...scopedTo(options),
                    signal: options?.signal,
                })
                return response.data.data
            } catch (error) {
                if (axios.isCancel(error)) throw error
                handleAPIError(error as AxiosError)
            }
        },

        /** Every causal link of the graph (the route takes no filter): a large graph's views read a part instead (#106). */
        getRelationships: async (options?: GraphScope): Promise<CausalRelationship[]> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: CausalRelationship[] }> = await this.client.get('/causal/relationships', scopedTo(options))
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        createLink: async (causeId: string, effectId: string, relationshipData: CausalRelationshipData, options?: GraphScope): Promise<CausalRelationship> => {
            try {
                // Transform to backend format: POST /causal/link expects causeEventId, effectEventId, relationship
                const data = {
                    causeEventId: causeId,
                    effectEventId: effectId,
                    relationship: {
                        type: relationshipData.relationship_type || 'direct',
                        strength: relationshipData.weight,
                        confidence: relationshipData.confidence,
                        evidence: relationshipData.evidence
                    }
                }
                const response: AxiosResponse<{ success: boolean; data: CausalLinkResponseData }> = await this.client.post('/causal/link', data, ...writtenTo(options))
                // Transform response back to frontend format
                const now = new Date().toISOString()
                const result: CausalRelationship = {
                    // The id the server gave the link; two links on one pair differ.
                    id: response.data.data.relationship.id ?? `${causeId}_${effectId}`,
                    cause_event_id: causeId,
                    effect_event_id: effectId,
                    weight: response.data.data.relationship.strength || relationshipData.weight,
                    confidence: response.data.data.relationship.confidence || relationshipData.confidence,
                    evidence: response.data.data.relationship.evidence || relationshipData.evidence,
                    relationship_type: response.data.data.relationship.type || relationshipData.relationship_type || 'direct',
                    created_at: response.data.data.relationship.created_at || now,
                    updated_at: response.data.data.relationship.updated_at || now
                }
                return result
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        updateLink: async (causeEventId: string, effectEventId: string, data: Partial<CausalRelationshipData>, linkId?: string, options?: GraphScope): Promise<CausalRelationship> => {
            try {
                const requestData = {
                    causeEventId,
                    effectEventId,
                    // Names the link when a pair has several; without it the server takes the oldest.
                    ...(linkId ? { id: linkId } : {}),
                    relationship: {
                        type: data.relationship_type,
                        weight: data.weight,
                        confidence: data.confidence,
                        evidence: data.evidence
                    }
                }
                const response: AxiosResponse<{ success: boolean; data: CausalLinkResponseData }> = await this.client.put('/causal/link', requestData, ...writtenTo(options))
                // Transform response back to frontend format
                const now = new Date().toISOString()
                const result: CausalRelationship = {
                    id: response.data.data.relationship.id ?? linkId ?? `${causeEventId}_${effectEventId}`,
                    cause_event_id: causeEventId,
                    effect_event_id: effectEventId,
                    weight: response.data.data.relationship.weight ?? data.weight ?? 0,
                    confidence: response.data.data.relationship.confidence ?? data.confidence ?? 0,
                    evidence: response.data.data.relationship.evidence ?? data.evidence ?? '',
                    relationship_type: response.data.data.relationship.relationship_type || data.relationship_type || 'direct',
                    created_at: response.data.data.relationship.created_at || now,
                    updated_at: response.data.data.relationship.updated_at || now
                }
                return result
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        deleteLink: async (causeEventId: string, effectEventId: string, linkId?: string, options?: GraphScope): Promise<void> => {
            try {
                await this.client.request({
                    method: 'DELETE',
                    url: '/causal/link',
                    data: { causeEventId, effectEventId, ...(linkId ? { id: linkId } : {}) },
                    ...scopedTo(options)
                })
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** Take back a link's deletion: it returns under the same id. */
        restoreLink: async (id: string, options?: GraphScope): Promise<void> => {
            try {
                await this.client.post(`/causal/link/${encodeURIComponent(id)}/restore`, undefined, scopedTo(options))
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        findChain: async (startEventId: string, maxDepth: number = 3, signal?: AbortSignal, options?: GraphScope): Promise<CausalPath[]> => {
            // The route reads `maxDepth` (capped at 10); it used to be sent
            // as `max_depth`, which was silently ignored, so every
            // exploration ran at the default depth whatever was asked for.
            let response: AxiosResponse<{
                success: boolean
                data: { startEvent: Event; causalPaths: CausalPath[]; maxDepth: number }
            }>

            try {
                response = await this.client.get(`/causal/chain/${startEventId}`, {
                    params: { maxDepth },
                    signal,
                    ...scopedTo(options)
                })
            } catch (error) {
                handleAPIError(error as AxiosError)
            }

            // The route answers `{ startEvent, causalPaths, maxDepth }` inside
            // `data`, not a bare array. Returning the envelope made the
            // caller's `.filter` throw, so no exploration could ever finish.
            const paths = response.data?.data?.causalPaths
            if (!Array.isArray(paths)) {
                throw new APIError(
                    'The causal chain route answered without a "causalPaths" array',
                    response.status,
                    'INVALID_RESPONSE'
                )
            }

            return paths
        },

        getSuggestions: async (
            eventId: string,
            signal?: AbortSignal,
            options?: GraphScope,
            query?: SuggestionQuery
        ): Promise<CausalSuggestion[]> => {
            let response: AxiosResponse<{ success: boolean; data?: unknown }>
            try {
                response = await this.client.get('/causal/suggestions', {
                    params: {
                        eventId,
                        ...(query?.minConfidence !== undefined ? { minConfidence: query.minConfidence } : {}),
                        ...(query?.limit !== undefined ? { limit: query.limit } : {}),
                    },
                    signal,
                    ...scopedTo(options)
                })
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
            const list = response.data?.data
            if (!Array.isArray(list)) {
                throw new APIError('The suggestions route answered without a list of suggestions', response.status, 'INVALID_RESPONSE')
            }
            const seen = new Set<string>()
            const suggestions: CausalSuggestion[] = []
            for (const raw of list) {
                const suggestion = toCausalSuggestion(raw)
                if (!suggestion || seen.has(suggestion.id)) continue
                seen.add(suggestion.id)
                suggestions.push(suggestion)
            }
            return suggestions
        },

        /**
         * Tell the server what the person made of a suggestion. A rejection
         * keeps the pair out of the graph's suggestions from then on (Req 12.4).
         */
        sendSuggestionFeedback: async (feedback: SuggestionFeedbackRequest, options?: GraphScope): Promise<void> => {
            try {
                await this.client.post('/causal/suggestions/feedback', feedback, scopedTo(options))
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /**
         * Forget what was said about a pair of events, either way round: a
         * rejected pair can be suggested again (undo).
         */
        removeSuggestionFeedback: async (causeEventId: string, effectEventId: string, options?: GraphScope): Promise<void> => {
            try {
                await this.client.delete('/causal/suggestions/feedback', {
                    params: { causeEventId, effectEventId },
                    ...scopedTo(options)
                })
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },
    }

    // Inference operations
    inference = {
        /**
         * The pressures inferred over the graph.
         *
         * The backend serves these at `GET /inference/pressures` and infers
         * them from the graph's events; it has no per-arc filter, so the
         * request carries the filters it does have.
         */
        getPressures: async (options?: {
            type?: string
            status?: 'kept' | 'suggested'
            minStrength?: number
            minConfidence?: number
            limit?: number
            offset?: number
        }, scope?: GraphScope): Promise<InferredPressure[]> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: InferredPressure[] }> = await this.client.get('/inference/pressures', {
                    params: options,
                    ...scopedTo(scope)
                })
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** Stores a pressure in the graph: a suggested one, sent back as it was given. */
        keepPressure: async (pressure: InferredPressure, scope?: GraphScope): Promise<InferredPressure> => {
            const { id, description, confidence_score, pressure_type, evidence_event_ids, affected_arc_ids } = pressure
            try {
                const response: AxiosResponse<{ success: boolean; data: InferredPressure }> = await this.client.post(
                    '/inference/pressures',
                    { id, description, confidence_score, pressure_type, evidence_event_ids, affected_arc_ids },
                    scopedTo(scope)
                )
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** Takes a kept pressure out of the graph. */
        removePressure: async (id: string, scope?: GraphScope): Promise<void> => {
            try {
                await this.client.delete(`/inference/pressures/${encodeURIComponent(id)}`, scopedTo(scope))
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** Takes back a kept pressure's removal, under the id it had. */
        restorePressure: async (id: string, scope?: GraphScope): Promise<void> => {
            try {
                await this.client.post(`/inference/pressures/${encodeURIComponent(id)}/restore`, undefined, scopedTo(scope))
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        analyzeClusters: async (events: Event[]): Promise<EventCluster[]> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: EventCluster[] }> = await this.client.post('/inference/analyze-clusters', {
                    eventIds: events.map(e => e.id)
                })
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        getPatterns: async (timeRange: TimeRange): Promise<Pattern[]> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: Pattern[] }> = await this.client.post('/inference/detect-patterns', {
                    timeRange: {
                        startTime: timeRange.start.toISOString(),
                        endTime: timeRange.end.toISOString()
                    }
                })
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /**
         * Evolve a graph forward with the backend simulation engine.
         *
         * `timeAdvanceMonths` is sent as months, which the engine steps in the
         * graph's own calendar (a world's months are not 30.4 days); an
         * explicit `stepDurationMs` wins.
         */
        simulate: async (
            graphId: string,
            options: SimulationRequestOptions = {},
            signal?: AbortSignal
        ): Promise<SimulationResult> => {
            try {
                const stepDurationMs = options.stepDurationMs
                const timeAdvanceMonths = stepDurationMs === undefined ? options.timeAdvanceMonths : undefined

                const response: AxiosResponse<{ success: boolean; data: SimulationResult }> = await this.client.post(
                    '/inference/simulate',
                    {
                        steps: options.steps,
                        stepDurationMs,
                        timeAdvanceMonths,
                        anchorEventId: options.anchorEventId,
                        domain: options.domain,
                        aggressiveness: options.aggressiveness,
                        seedContext: options.seedContext,
                        dryRun: options.dryRun,
                    },
                    { headers: { 'X-Graph-Id': graphId }, signal }
                )
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },
    }

    // Graph operations. A copy names its source, the graph this tab shows (the
    // one the copy dialog describes). Left out, the server copied ITS active
    // graph, which another tab, the CLI or an agent may have changed, and which
    // a key limited to some graphs may not even read.
    graph = {
        copyFull: async (targetName: string, scope?: GraphScope): Promise<CopyResult> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: CopyResult }> = await this.client.post('/graphs/copy', {
                    ...copySource(scope),
                    targetName,
                    copyType: 'full'
                })
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        copyByTimeRange: async (timeRange: TimeRange, targetName: string, scope?: GraphScope): Promise<CopyResult> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: CopyResult }> = await this.client.post('/graphs/copy', {
                    ...copySource(scope),
                    targetName,
                    copyType: 'time_range',
                    timeRange: {
                        start: timeRange.start.toISOString(),
                        end: timeRange.end.toISOString()
                    }
                })
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        copyByFilter: async (filter: EntityFilter, targetName: string, scope?: GraphScope): Promise<CopyResult> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: CopyResult }> = await this.client.post('/graphs/copy', {
                    ...copySource(scope),
                    targetName,
                    copyType: 'filtered',
                    // Only what was chosen: the server refuses a filter that names nothing.
                    filter: {
                        ...(filter.actors?.length ? { actors: filter.actors } : {}),
                        ...(filter.targets?.length ? { targets: filter.targets } : {}),
                        ...(filter.confidence_threshold ? { minConfidence: filter.confidence_threshold } : {})
                    }
                })
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        getCopyStatus: async (copyId: string): Promise<CopyResult> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: CopyResult }> = await this.client.get(`/graphs/copy/${copyId}`)
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /**
         * Ask the server to stop a running copy (#47). It answers at once,
         * with the copy still in progress and `cancelling` (`accepted`); the
         * copy then stops at its next batch, its graph is removed, and its
         * status reads `cancelled`. A 409 is not an error here: the copy ended
         * (or finished copying) first, and `copy` says how (`accepted: false`).
         */
        cancelCopy: async (copyId: string): Promise<{ accepted: boolean; copy?: CopyResult }> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: CopyResult }> = await this.client.post(`/graphs/copy/${encodeURIComponent(copyId)}/cancel`)
                return { accepted: true, copy: response.data.data }
            } catch (error) {
                const response = (error as AxiosError<{ data?: CopyResult }>).response
                if (response?.status === 409) return { accepted: false, copy: response.data?.data }
                handleAPIError(error as AxiosError)
            }
        },
    }

    system = {
        /** What the server can do; `languageModel` is absent from an older server. */
        health: async (): Promise<{ languageModel?: { configured: boolean } }> => {
            const response = await this.client.get('/health')
            return response.data
        },
    }

    /** The server's check of a stored graph, for "Check this history" (#186). */
    checks = {
        ofGraph: async (graphId: string, signal?: AbortSignal): Promise<HistoryCheck> => {
            try {
                const response: AxiosResponse<HistoryCheck> = await this.client.get('/validate/graph', {
                    ...scopedTo({ graphId }),
                    signal,
                    // It reads the whole graph: longer than a page of it takes.
                    timeout: CHECK_REQUEST_TIMEOUT_MS,
                })
                return response.data
            } catch (error) {
                if (axios.isCancel(error)) throw error
                handleAPIError(error as AxiosError)
            }
        },
    }

    /** Generation jobs: each start answers with the job, already running (#186). */
    generation = {
        /** A refusal is thrown for the form to show, not told as a notice too. */
        start: async (request: GenerationRequest): Promise<GenerationJob> => {
            try {
                const response: AxiosResponse<GenerationJob> = await this.client.post(
                    `/generate/${request.kind}`,
                    request.body,
                    { ...(request.kind === 'timeline' ? {} : scopedTo({ graphId: request.graphId })), toldByCaller: true } as object
                )
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** This key's jobs, newest first, without their results. */
        list: async (): Promise<GenerationJob[]> => {
            try {
                const response: AxiosResponse<{ jobs: GenerationJob[] }> = await this.client.get('/generate/jobs')
                return response.data.jobs
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        get: async (id: string): Promise<GenerationJob> => {
            try {
                const response: AxiosResponse<GenerationJob> = await this.client.get(`/generate/jobs/${encodeURIComponent(id)}`)
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** Stops before its next write; a job that had ended is answered as it is. */
        cancel: async (id: string): Promise<GenerationJob> => {
            try {
                const response: AxiosResponse<GenerationJob> = await this.client.post(`/generate/jobs/${encodeURIComponent(id)}/cancel`)
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },
    }

    // Graph Management operations
    graphs = {
        /**
         * The graphs this key can see. Without a `limit`, every one of them,
         * page by page (the route sends fifty unless asked); with one, that page.
         */
        getAll: async (options?: { status?: GraphStatus; limit?: number; offset?: number }): Promise<{ graphs: Graph[]; total: number }> => {
            try {
                if (options?.limit !== undefined) {
                    const response: AxiosResponse<{ success: boolean } & ListPage<Graph>> =
                        await this.client.get('/graphs', { params: options })
                    return { graphs: response.data.data, total: response.data.pagination?.total || response.data.data.length }
                }
                const { items, total } = await everyPage<Graph>(async (limit, offset) => {
                    const response: AxiosResponse<{ success: boolean } & ListPage<Graph>> =
                        await this.client.get('/graphs', { params: { ...options, limit, offset } })
                    return response.data
                })
                return { graphs: items, total }
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        getById: async (id: string): Promise<Graph> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: Graph }> = await this.client.get(`/graphs/${id}`)
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /**
         * The graph the server treats as active: the one every request without
         * an `X-Graph-Id` header is scoped to. `null` when none is active.
         */
        getActive: async (): Promise<Graph | null> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: Graph | null }> = await this.client.get('/graphs/active')
                return response.data.data ?? null
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        create: async (data: CreateGraphRequest): Promise<Graph> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: Graph }> = await this.client.post('/graphs', data)
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        update: async (id: string, data: UpdateGraphRequest): Promise<Graph> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: Graph }> = await this.client.put(`/graphs/${id}`, data, data.calendar === undefined ? {} : { timeout: WHOLE_GRAPH_WRITE_TIMEOUT_MS })
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** What a calendar (or `null`, none) would do to the graph's dates. Changes nothing. */
        previewCalendar: async (id: string, calendar: UpdateGraphRequest['calendar']): Promise<CalendarChangeReport> => {
            try {
                const response: AxiosResponse<{ calendarChange: CalendarChangeReport }> =
                    await this.client.put(`/graphs/${id}`, { calendar, dryRun: true }, { timeout: WHOLE_GRAPH_WRITE_TIMEOUT_MS })
                return response.data.calendarChange
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** Delete a graph. It can be restored until it is permanently deleted. */
        delete: async (id: string): Promise<void> => {
            try {
                await this.client.delete(`/graphs/${id}`)
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        restore: async (id: string): Promise<Graph> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: Graph }> = await this.client.post(`/graphs/${id}/restore`, undefined, { timeout: WHOLE_GRAPH_TIMEOUT_MS })
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** Remove a deleted graph for good. `name` must be its name, and the key an `admin` one. */
        deletePermanently: async (id: string, name: string): Promise<boolean> => {
            try {
                const response = await this.client.post<{ data?: { complete?: boolean } }>(`/graphs/${id}/delete-permanently`, { name })
                // False when some of its files are left for the server's next start.
                return response.data.data?.complete !== false
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        // Branching
        /** `key`: the same one for the same branch, so that sending it again after no answer makes no second one. */
        branch: async (id: string, data: BranchGraphRequest, key?: string): Promise<Graph> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: Graph }> = 
                    await this.client.post(`/graphs/${id}/branch`, {
                        name: data.branchName,
                        ...(data.description ? { description: data.description } : {}),
                        ...(data.version !== undefined ? { version: data.version } : {})
                        // Copying a graph of thousands of events can take longer than
                        // the default, and the branch is made whether or not we wait.
                    }, {
                        timeout: WHOLE_GRAPH_WRITE_TIMEOUT_MS,
                        ...(key ? { headers: { 'Idempotency-Key': key } } : {})
                    })
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        getBranches: async (id: string): Promise<Graph[]> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: Graph[] }> = 
                    await this.client.get(`/graphs/${id}/branches`)
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        merge: async (id: string, data: MergeGraphRequest): Promise<Graph> => {
            try {
                const conflictResolution =
                    data.strategy === 'ours' ? 'keep-target' :
                    data.strategy === 'theirs' ? 'keep-source' :
                    'manual'
                const response: AxiosResponse<{ success: boolean; data: Graph }> = 
                    await this.client.post(`/graphs/${id}/merge`, {
                        sourceGraphId: data.sourceBranchId,
                        conflictResolution
                    })
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /**
         * Merge a source graph into a target, returning conflicts instead of
         * throwing when the server refuses.
         *
         * `POST /graphs/:id/merge` answers 409 when the merge cannot proceed and
         * the conflict list is in the error body. The plain `merge` helper above
         * discards that body, so the branch-merge UI uses this one: a dry run and
         * a manual merge both need the conflicts, not an exception.
         */
        mergeDetailed: async (
            targetGraphId: string,
            request: GraphMergeRequest
        ): Promise<GraphMergeResponse> => {
            try {
                const response: AxiosResponse<Omit<GraphMergeResponse, 'graph'> & { data?: Graph }> =
                    await this.client.post(`/graphs/${targetGraphId}/merge`, request, { timeout: WHOLE_GRAPH_WRITE_TIMEOUT_MS })
                // An answer without a report says neither that the graphs merge cleanly nor that they were merged.
                if (typeof response.data !== 'object' || response.data === null) {
                    throw new APIError('The server’s answer was empty or could not be read', 0, 'EMPTY_ANSWER')
                }
                const { data: graph, ...report } = response.data
                return {
                    ...report,
                    success: true,
                    graph,
                    dryRun: report.dryRun === true,
                    conflicts: report.conflicts ?? [],
                    anomalies: report.anomalies ?? [],
                }
            } catch (error) {
                if (axios.isAxiosError(error) && error.response?.status === 409) {
                    const body: unknown = error.response.data
                    // Only a refused merge carries its report; any other 409
                    // (a graph still being copied, say) is an error like the rest.
                    if (typeof body === 'object' && body !== null && Array.isArray((body as GraphMergeResponse).conflicts)) {
                        const report = body as GraphMergeResponse
                        return { ...report, success: false, anomalies: report.anomalies ?? [], dryRun: request.dryRun === true }
                    }
                }
                handleAPIError(error as AxiosError)
            }
        },

        /**
         * A graph's events as they stood at one of its versions: a branch's
         * parent at its branch point is the history the branch started from. A
         * version's events carry no created/updated times; they read as empty.
         * With them, the world calendars their dates are in: the graph's at
         * that version, which it may have changed since (undefined from an
         * older server). `unreadable` holds the ids of the events the version
         * has but the server could not read.
         */
        getEventsAt: async (id: string, version: number): Promise<{ events: Event[]; calendar?: WorldCalendarSet | null; unreadable: string[] }> => {
            const { events, calendar, unreadable = [] } = await this.graphs.getContents(id, version)
            return {
                events: events.map((event) => ({ ...event, created_at: event.created_at ?? '', updated_at: event.updated_at ?? '' })),
                ...(calendar === undefined ? {} : { calendar }),
                unreadable: unreadable.flatMap(({ type, id: lost }) => (type === 'event' ? [lost] : [])),
            }
        },

        /**
         * Where a branch departs from its parent, over every event of both:
         * the server compares the two without sending either. Its dates are
         * as `openGraphId`, the branch or its parent, writes them.
         */
        getDivergence: async (id: string, openGraphId: string, signal?: AbortSignal): Promise<GraphDivergence> => {
            try {
                const config: DatedConfig = {
                    signal,
                    timeout: WHOLE_GRAPH_TIMEOUT_MS,
                    params: { dates: openGraphId === id ? 'branch' : 'parent' },
                    datesOf: openGraphId,
                }
                const response: AxiosResponse<{ success: boolean; data: GraphDivergence }> =
                    await this.client.get(`/graphs/${id}/divergence`, config)
                const { first, ...rest } = response.data.data
                // As in getEventsAt: a version's events carry no created/updated times.
                const timed = (event: Event | null) =>
                    event && { ...event, created_at: event.created_at ?? '', updated_at: event.updated_at ?? '' }
                return { ...rest, first: first && { from: timed(first.from), to: timed(first.to) } }
            } catch (error) {
                if (axios.isCancel(error)) throw error
                handleAPIError(error as AxiosError)
            }
        },

        /**
         * Everything a graph holds at one of its versions, the newest
         * included, so that two of them are read the same way to compare.
         */
        getContents: async (id: string, version: number): Promise<GraphContents> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: Omit<GraphContents, 'calendar'> & { calendar?: unknown }; unreadable?: UnreadableRecord[] }> =
                    await this.client.get(`/graphs/${id}/data`, { params: { version }, timeout: WHOLE_GRAPH_TIMEOUT_MS })
                const { events, arcs, relationships, pressures, calendar } = response.data.data
                return {
                    events, arcs, relationships, pressures,
                    unreadable: response.data.unreadable ?? [],
                    ...(calendar === undefined ? {} : { calendar: storedCalendarSet(calendar) })
                }
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** How many versions a graph has; null when the server does not say. */
        countVersions: async (id: string): Promise<number | null> => {
            try {
                const response: AxiosResponse<{ success: boolean } & Partial<ListPage<unknown>>> =
                    await this.client.get(`/graphs/${id}/versions`, { params: { limit: 1 } })
                return response.data.pagination?.total ?? null
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        // Version history
        getVersions: async (id: string, limit?: number): Promise<GraphVersionWithEntities[]> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: ServerVersionRef[] }> =
                    await this.client.get(`/graphs/${id}/versions`, { params: { limit } })
                return response.data.data.map(withChangedEntities)
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** Part of the version history, newest first, and how many there are; `q` keeps those with that text. */
        getVersionPage: async (
            id: string,
            { limit, offset, q }: { limit?: number; offset?: number; q?: string }
        ): Promise<{ versions: GraphVersionWithEntities[]; total: number }> => {
            try {
                const response: AxiosResponse<{ data: ServerVersionRef[] } & Partial<ListPage<unknown>>> =
                    await this.client.get(`/graphs/${id}/versions`, {
                        params: { limit, ...(offset ? { offset } : {}), ...(q ? { q } : {}) },
                    })
                const versions = response.data.data.map(withChangedEntities)
                return { versions, total: response.data.pagination?.total ?? (offset ?? 0) + versions.length }
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** Name a version (an empty label clears the name). */
        setVersionLabel: async (id: string, version: number, label: string): Promise<void> => {
            try {
                await this.client.put(`/graphs/${id}/versions/${version}/label`, { label })
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        rollback: async (id: string, version: number): Promise<Graph & { restoredAsVersion?: number }> => {
            try {
                // A rollback commits a NEW version whose content is `version`'s;
                // the route returns that version record alongside the graph.
                const response: AxiosResponse<{ success: boolean; data: Graph; version?: { version?: number } }> =
                    await this.client.post(`/graphs/${id}/rollback/${version}`, undefined, { timeout: WHOLE_GRAPH_TIMEOUT_MS })
                const restoredAsVersion = response.data.version?.version
                return typeof restoredAsVersion === 'number'
                    ? { ...response.data.data, restoredAsVersion }
                    : response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        // Switch active graph
        /**
         * `quiet`: the caller tells a refusal itself (the graph picker's own alert),
         * so the client does not also raise a notice for a 429.
         */
        switch: async (id: string, options?: { quiet?: boolean }): Promise<void> => {
            try {
                await this.client.post(
                    `/graphs/${id}/activate`,
                    undefined,
                    options?.quiet ? ({ toldByCaller: true } as object) : undefined
                )
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
            // The caller opens it in this tab once the server has accepted it
            // (useSwitchGraph), together with the active-graph cache.
        },
    }

    // Export operations
    export = {
        createJob: async (data: CreateExportJobRequest): Promise<{ jobId: string; estimatedSize?: number; estimatedTime?: number }> => {
            try {
                // The graph is carried by the `X-Graph-Id` header, which the API
                // resolves once (falling back to the active graph). The body no
                // longer supplies the scope.
                const { graphId, ...body } = data
                const response: AxiosResponse<{ success: boolean; data: { jobId: string; estimatedSize?: number; estimatedTime?: number } }> = 
                    await this.client.post('/export/jobs', body, {
                        headers: { 'X-Graph-Id': graphId },
                    })
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        getJobs: async (options?: { status?: string; limit?: number; offset?: number }): Promise<ExportJob[]> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: ExportJob[] }> = 
                    await this.client.get('/export/jobs', { params: options })
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        getJob: async (jobId: string): Promise<ExportJob> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: ExportJob }> = 
                    await this.client.get(`/export/jobs/${jobId}`)
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        cancelJob: async (jobId: string): Promise<void> => {
            try {
                await this.client.delete(`/export/jobs/${jobId}`)
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        downloadJob: async (jobId: string, onProgress?: (progress: TransferProgress) => void): Promise<Blob> => {
            try {
                const response = await transfer(
                    (config) => this.client.get(`/export/jobs/${jobId}/download`, { ...config, responseType: 'blob' }),
                    onProgress
                )
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        // Sync export for small graphs
        exportSync: async (data: CreateExportJobRequest): Promise<{ export: AlthistoryExport; size: number }> => {
            try {
                // Scope is the `X-Graph-Id` header; the body carries only the
                // export options (see `createJob`).
                const { graphId, ...body } = data
                const response: AxiosResponse<{ success: boolean; data: AlthistoryExport; size: number }> = 
                    await transfer((config) => this.client.post('/export/sync', body, {
                        ...config,
                        headers: { 'X-Graph-Id': graphId },
                    }))
                return { export: response.data.data, size: response.data.size }
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** The same as a document to read: `format` says which. */
        documentSync: async (
            data: CreateExportJobRequest & { format: Exclude<ExportFormat, 'json'> }
        ): Promise<{ content: string; adjustments?: ExportAdjustmentCounts }> => {
            try {
                const { graphId, ...body } = data
                const response: AxiosResponse<{ success: boolean; data: { content: string; adjustments?: ExportAdjustmentCounts } }> =
                    await transfer((config) => this.client.post('/export/sync', body, {
                        ...config,
                        headers: { 'X-Graph-Id': graphId },
                    }))
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** How many records an export would hold; makes no file. */
        count: async (
            data: Pick<CreateExportJobRequest, 'graphId' | 'scope' | 'filters'>,
            signal?: AbortSignal
        ): Promise<ExportCounts> => {
            try {
                const { graphId, ...body } = data
                const response: AxiosResponse<{ success: boolean; data: ExportCounts }> =
                    await this.client.post('/export/count', body, { headers: { 'X-Graph-Id': graphId }, signal })
                return response.data.data
            } catch (error) {
                if (axios.isCancel(error)) throw error
                handleAPIError(error as AxiosError)
            }
        },

        validate: async (exportData: AlthistoryExport): Promise<ExportValidationResult> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: ExportValidationResult }> = 
                    await transfer((config) => this.client.post('/export/validate', exportData, config))
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        getStats: async (): Promise<{ export: { total: number; pending: number; processing: number; completed: number; failed: number } }> => {
            try {
                const response: AxiosResponse<{ success: boolean; data: { export: { total: number; pending: number; processing: number; completed: number; failed: number } } }> = 
                    await this.client.get('/export/stats')
                return response.data.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },
    }

    // Import operations
    import = {
        /** With a target and a merge or replace, its dates are read with that graph's calendars. */
        validate: async (data: AlthistoryExport, targetGraphId?: string, mode: ImportMode = 'create-new'): Promise<ImportValidationResult> => {
            try {
                const response: AxiosResponse<ImportValidationResult> = 
                    await transfer((config) => this.client.post('/import/validate', data, {
                        ...config,
                        ...(targetGraphId && mode !== 'create-new' ? { params: { targetGraphId, mode } } : {}),
                    }))
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** With `manualResolutions`: what the import does with those choices, not with every conflict skipped. */
        preview: async (
            data: AlthistoryExport,
            targetGraphId?: string,
            mode: ImportMode = 'create-new',
            manualResolutions?: Record<string, ConflictResolution>
        ): Promise<ImportPreview> => {
            try {
                const response: AxiosResponse<ImportPreview> = 
                    await transfer((config) => this.client.post('/import/preview', {
                        data,
                        targetGraphId,
                        mode,
                        ...(manualResolutions ? { conflictResolution: 'manual', manualResolutions } : {}),
                    }, config))
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        execute: async (
            data: AlthistoryExport, 
            options: {
                targetGraphId?: string
                mode: ImportMode
                conflictResolution: ConflictResolution | 'manual'
                manualResolutions?: Record<string, ConflictResolution>
                async?: boolean
            }
        ): Promise<ImportResult | { jobId: string; message: string; async: boolean }> => {
            try {
                const response = await transfer((config) => this.client.post('/import', {
                    data,
                    targetGraphId: options.targetGraphId,
                    mode: options.mode,
                    conflictResolution: options.conflictResolution,
                    manualResolutions: options.manualResolutions,
                    async: options.async
                }, config))
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        getJob: async (jobId: string): Promise<ImportJob> => {
            try {
                const response = await this.client.get(`/import/jobs/${jobId}`)
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** Refused with a 409 (`IMPORT_NOT_CANCELLABLE`) once the import is saving its result, or has ended. */
        cancelJob: async (jobId: string): Promise<{ message: string; jobId: string }> => {
            try {
                const response = await this.client.post(`/import/jobs/${jobId}/cancel`)
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        validateIncremental: async (
            graphId: string, 
            additions: { events?: Event[]; arcs?: Arc[]; relationships?: CausalRelationship[] }
        ): Promise<IncrementalValidationResponse> => {
            try {
                const response: AxiosResponse<IncrementalValidationResponse> =
                    await transfer((config) => this.client.post('/import/validate-incremental', { graphId, additions }, config))
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },
    }

    // API Key management operations
    keys = {
        getAll: async (options?: { activeOnly?: boolean }): Promise<{ keys: ApiKey[]; total: number }> => {
            try {
                // The server answers in pages; the list is every key.
                const keys: ApiKey[] = []
                for (let page = 1; ; page++) {
                    const { data }: AxiosResponse<{ keys: ApiKey[]; pagination?: { hasNextPage: boolean } }> =
                        await this.client.get('/keys', { params: { ...options, page, pageSize: 100 } })
                    keys.push(...data.keys)
                    if (!data.pagination?.hasNextPage) return { keys, total: keys.length }
                }
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        getById: async (id: string): Promise<ApiKey> => {
            try {
                const response: AxiosResponse<ApiKey> = await this.client.get(`/keys/${id}`)
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        getUsage: async (id: string): Promise<ApiKeyUsage> => {
            try {
                const response: AxiosResponse<ApiKeyUsage> = await this.client.get(`/keys/${id}/usage`)
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        create: async (data: CreateApiKeyRequest): Promise<CreateApiKeyResponse> => {
            try {
                const response: AxiosResponse<CreateApiKeyResponse> = 
                    await this.client.post('/keys', data)
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        update: async (id: string, data: UpdateApiKeyRequest): Promise<ApiKey> => {
            try {
                const response: AxiosResponse<ApiKey> = 
                    await this.client.put(`/keys/${id}`, data)
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        revoke: async (id: string): Promise<void> => {
            try {
                await this.client.post(`/keys/${id}/revoke`)
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        delete: async (id: string): Promise<void> => {
            try {
                await this.client.delete(`/keys/${id}`)
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        getStats: async (): Promise<ApiKeyStats> => {
            try {
                const response: AxiosResponse<ApiKeyStats> = 
                    await this.client.get('/keys/stats')
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** What a key is and may do, asked with that key: whether it works, before it is kept. */
        check: async (key: string): Promise<ApiKey> => {
            try {
                const response: AxiosResponse<ApiKey> = await this.client.get('/keys/me', {
                    headers: { Authorization: `Bearer ${key}`, 'X-API-Key': key },
                })
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        getMe: async (): Promise<ApiKey> => {
            try {
                const response: AxiosResponse<ApiKey> = await this.client.get('/keys/me')
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },
    }

    // Web ingestion operations (Req 19). Extraction is synchronous: each POST
    // runs the extractor and resolves the review preview directly, so the
    // wizard works from the response instead of polling a job.
    //
    // A crawl of up to 50 Wikipedia pages, paced to Wikimedia's rate limit,
    // takes far longer than the client's 10 s default, so extraction calls get
    // the server's own ingest budget (INGEST_TIMEOUT_MS, 5 min) plus a margin,
    // letting the server's answer arrive before the client gives up.
    ingest = {
        // `targetGraphId` goes in the `X-Graph-Id` header, as on approve: the
        // server reads that graph's world calendar to date the text.
        text: async (data: TextIngestRequest): Promise<IngestResponse> => {
            try {
                const { targetGraphId, ...body } = data
                const response: AxiosResponse<IngestResponse> = await this.client.post('/ingest/text', body, {
                    timeout: INGEST_REQUEST_TIMEOUT_MS,
                    ...(targetGraphId ? { headers: { 'X-Graph-Id': targetGraphId } } : {}),
                })
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        // As for text: the graph goes in `X-Graph-Id`, which the server checks
        // access to and reads the world calendar of.
        url: async (data: WikipediaIngestRequest): Promise<IngestResponse> => {
            try {
                const { targetGraphId, ...body } = data
                const response: AxiosResponse<IngestResponse> = await this.client.post('/ingest/url', body, {
                    timeout: INGEST_REQUEST_TIMEOUT_MS,
                    ...(targetGraphId ? { headers: { 'X-Graph-Id': targetGraphId } } : {}),
                })
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        wikidata: async (data: WikidataIngestRequest): Promise<IngestResponse> => {
            try {
                const { targetGraphId, ...body } = data
                const response: AxiosResponse<IngestResponse> = await this.client.post('/ingest/wikidata', body, {
                    timeout: INGEST_REQUEST_TIMEOUT_MS,
                    ...(targetGraphId ? { headers: { 'X-Graph-Id': targetGraphId } } : {}),
                })
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /** A review again, its dates in the calendars the graph has now. */
        preview: async (jobId: string, graphId: string): Promise<IngestionPreview> => {
            try {
                const response: AxiosResponse<IngestionPreview> = await this.client.get(`/ingest/jobs/${jobId}/preview`, {
                    headers: { 'X-Graph-Id': graphId },
                })
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        // `targetGraphId` scopes the request through the `X-Graph-Id` header,
        // matching export/import. It is stripped from the body so the route's
        // "body targetGraphId must match the resolved graph" check cannot be
        // tripped by a stale client value.
        approve: async (jobId: string, data: ApproveIngestionRequest): Promise<ImportResult> => {
            try {
                const { targetGraphId, ...body } = data
                const response: AxiosResponse<ImportResult> = await this.client.post(
                    `/ingest/jobs/${jobId}/approve`,
                    body,
                    targetGraphId ? { headers: { 'X-Graph-Id': targetGraphId } } : undefined
                )
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        deleteJob: async (jobId: string): Promise<{ success: boolean }> => {
            try {
                const response: AxiosResponse<{ success: boolean }> =
                    await this.client.delete(`/ingest/jobs/${jobId}`)
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },
    }

    // WebSocket streaming operations (Requirement 16)
    stream = {
        /**
         * A short-lived token for a socket. `feed` asks for the read-only socket
         * that carries the live change feed (it needs only `read:events`); the
         * default is the write socket.
         */
        getToken: async (graphId?: string, mode: 'write' | 'feed' = 'write'): Promise<StreamTokenResponse> => {
            try {
                const response: AxiosResponse<StreamTokenResponse> =
                    await this.client.post(
                        '/stream/token',
                        mode === 'feed' ? { mode } : {},
                        graphId ? { headers: { 'X-Graph-Id': graphId } } : undefined
                    )
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },

        /**
         * A feed token for the graph list alone, bound to no graph: what the
         * live feed asks for when the key may no longer read the graph that is
         * open, since a token for that graph is refused. Needs `read:graphs`.
         */
        getGraphListToken: async (): Promise<StreamTokenResponse> => {
            try {
                const response: AxiosResponse<StreamTokenResponse> = await this.client.post('/stream/token', {
                    mode: 'feed',
                    channel: '*',
                })
                return response.data
            } catch (error) {
                handleAPIError(error as AxiosError)
            }
        },
    }
}

export const apiClient = new APIClient()
