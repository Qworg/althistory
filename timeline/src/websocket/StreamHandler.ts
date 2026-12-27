/**
 * WebSocket stream handler (requirement 16, tasks 5.1/5.2/5.3).
 *
 * Connection path:
 *   1. The client upgrades `GET /api/ws/stream?token=<token>`.
 *   2. The upgrade REQUEST is validated first (method, `Upgrade: websocket`,
 *      `Sec-WebSocket-Key`, `Sec-WebSocket-Version`) and refused if it is not a
 *      request `ws` would complete. This runs before the token is consumed and
 *      before any concurrency slot is reserved: `ws.handleUpgrade` refuses those
 *      same requests by returning WITHOUT ever calling its callback, so any
 *      resource reserved before it would be reserved forever.
 *   3. The token is consumed from the token store. Unknown, malformed, expired
 *      and replayed tokens are refused at the HTTP upgrade with a non-101
 *      response, so no WebSocket session is ever created for them.
 *   4. The API key the token was issued to is re-resolved from the repository.
 *      A missing/inactive/expired key is refused. This is what makes the token
 *      "tied to an API key" mean something after issue.
 *   5. The key must still hold `write:events`, and must be allowed to access the
 *      token's graph. A valid token whose key lacks the permission is refused
 *      (403), not merely checked for existence.
 *   6. The key's `concurrentStreams` limit is enforced through
 *      `StreamSessionManager.tryOpen`; the N+1th connection is refused (429).
 *   7. Only then is the socket accepted and an `auth_result` sent.
 *
 * Connecting without leaking a slot:
 *   The slot reserved in step 6 is released by listeners installed on the RAW
 *   socket (`error` and `close`) plus a reservation timeout, in addition to the
 *   per-path cleanup. The socket is the resource the slot is bound to, so the
 *   release cannot be forgotten on a code path added later: whatever ends the
 *   socket -- `ws` destroying it for a failed handshake, the peer resetting, the
 *   reservation timing out -- releases the slot. The `error` listener is
 *   installed as the first statement of `handleUpgrade`, before any validation
 *   or await, because `ws` only installs its own listener later; a reset in that
 *   window would otherwise be an uncaught `'error'` event that takes the process
 *   down (a bogus token reaches that window with no credentials).
 *
 * Per-message checks (repeated on every write, not just at connect):
 *   - the API key is re-resolved from the repository, so revoking, deactivating,
 *     expiring or deleting a key -- or removing `write:events`/`write:arcs` --
 *     is enforced on the next message instead of only on the next connection;
 *   - the key's request rate limit (minute/hour/day) is charged for the message,
 *     so the HTTP limit cannot be bypassed by moving writes onto the socket;
 *   - at most `maxInFlightWrites` writes may be outstanding per session, which
 *     bounds how much work a client can have in flight without waiting;
 *   - the session must be inside `maxLifetimeMs` of its connect and inside
 *     `idleTimeoutMs` of its last message (also swept on a timer), which bounds
 *     how long a session -- and the concurrency slot it holds -- can outlive
 *     the key's authority over it;
 *   - the session id must still be one the manager holds. A session that was
 *     expired, swept, closed or released is refused on every later message
 *     (`refusalReason` reports `unknown`), and the same check runs again
 *     immediately before an entity is persisted, so a session that dies while
 *     its write is being authorised cannot persist either.
 *
 * Outbound bound (the inbound limits above say nothing about what the server
 * sends back):
 *   - no frame is handed to `ws.send` while the socket is already holding
 *     `maxBufferedBytes` of unsent data (`ws.bufferedAmount`). Such a socket is
 *     closed with 1013 instead of being handed a queue that grows without
 *     limit, because a peer that is not consuming what the server already sent
 *     cannot be caught up by writing more;
 *   - a write message that arrives while the socket is over that limit is
 *     refused BEFORE it reaches the repository, so the server does not persist
 *     work whose acknowledgement it cannot deliver.
 *
 * The live change feed (issue 23). A socket can also WATCH graphs: after the
 * handshake the client sends `subscribe` for each graph it shows, the server
 * checks the key may read that graph (again at every `sweepIntervalMs`, so a
 * key that is revoked or loses the graph stops receiving), and every committed
 * change to the graph, whoever made it, is pushed as a `change` message. A
 * token minted with `mode: "feed"` makes a read-only socket that needs only
 * `read:events`. A client that reconnects passes the last `seq` it saw and the
 * server replays what it missed or says to refetch (`ChangeFeedService`). The
 * wire shapes are in `StreamProtocol`.
 *
 * Every `event`/`arc` message is answered with an `ack` carrying `success: true`
 * and the created id, or `success: false`, the error and a machine-readable
 * `code`.
 *
 * Not implemented here (stated so it is not mistaken for done):
 *   - requirement 16.4 validation WARNINGS are emitted only for the narrow
 *     "entity persisted, versioning record failed" case. There is still no
 *     non-fatal validator on the stream path, so a repository validation failure
 *     is acked as an error instead of being warned about and accepted.
 *   - the token store is per-process, not Redis-backed. It is evicted on issue
 *     and on a timer (see `StreamTokenStore`).
 *   - the outbound bound REFUSES and closes; it does not pause the reader
 *     (`ws.pause`) or wait for a drain before the next write. A socket over
 *     `maxBufferedBytes` is dropped with 1013 rather than slowed down, so a
 *     client that is merely slow is treated the same as one that has stopped
 *     reading.
 */

import { LINK_EVIDENCE_REQUIRED, readLinkEvidence } from '@/utils/linkEvidence';
import { LINK_TYPE_MESSAGE, overTextLimits, readLinkType } from '@/utils/inputLimits';
import { errorBody } from '../api/errorResponse';
import { type WorldCalendarSet, storedCalendarSet, toInstant } from '@althistory/calendar';
import { type RequestTime, givesInstants, newDateMetadata, readRequestTime } from '../api/worldDates';
import type { IncomingMessage, Server as HttpServer } from 'http';
import type { Duplex } from 'stream';
import { WebSocketServer, WebSocket } from 'ws';
import type { RawData } from 'ws';
import { createLogger } from '@/utils/logger';
import type { ILogger } from '@/utils/logger';
import type { ApiKey, Permission, RateLimitConfig } from '@/models/ApiKey';
import { assertSafeGraphId } from '@/utils/GraphContextStore';
import type { GraphScopedRepositories } from '@/container';
import { StreamTokenStore } from './StreamTokenStore';
import { StreamSessionManager } from './StreamSession';
import type { StreamSession, StreamSessionRefusalReason } from './StreamSession';
import type { CreateEventRequest } from '@/models/Event';
import type { CreateArcRequest } from '@/models/Arc';
import { ArcHierarchySession, momentText } from '@/services/ArcHierarchyService';
import { assertEventPlacement, confidenceProblem, isScore, metadataProblem, placedEvent } from '@/services/entityRules';
import { loadConfig } from '@/utils/config';
import { CalendarChangedError, GraphBusyError, NotFoundError } from '@/utils/errors';
import { calendarMark, withGraphWrite } from '@/utils/graphWriteLock';
import type { CausalRelationshipType } from '@/models/relationships';
import type { StoredCausalRelationship } from '@/services/CausalService';
import { isRecord, readNonEmptyString } from './StreamProtocol';
import type { ServerMessage, StreamErrorCode } from './StreamProtocol';
import type { ChangeFeedService, ChangeRecord, ChangedEntity } from '@/services/ChangeFeedService';
import { runWithChangeContext } from '@/utils/ChangeContext';

/** The single WebSocket endpoint this handler serves. */
export const STREAM_PATH = '/api/ws/stream';

/** Permission required to open a stream and to write events over it. */
export const STREAM_REQUIRED_PERMISSION: Permission = 'write:events';

/** Permission required to open a read-only (`feed`) stream and to watch a graph. */
export const STREAM_FEED_PERMISSION: Permission = 'read:events';

/** What reading each kind of entity needs, as the entity routes ask for it (pressures are inferred from events). */
const ENTITY_READ_PERMISSION: Record<ChangedEntity['type'], Permission> = {
  event: 'read:events',
  arc: 'read:arcs',
  relationship: 'read:relationships',
  pressure: 'read:events',
};

/**
 * The `graphExists` the server wires in: a graph that is gone (deleted, or
 * never there) cannot be watched or written, nor one a copy is still filling
 * (#47). `findById` answers `null` for metadata it could not read as well as
 * for a missing graph; the index says which, and an unreadable graph throws,
 * so the stream refuses that one message instead of ending the session (#78).
 */
export async function streamGraphExists(
  graphs: { findById(id: string): Promise<{ status?: string } | null>; exists(id: string): Promise<boolean> },
  graphId: string
): Promise<boolean> {
  const graph = await graphs.findById(graphId);
  if (!graph) {
    if (await graphs.exists(graphId)) throw new Error(`The record of graph '${graphId}' could not be read`);
    return false;
  }
  return graph.status !== 'deleted' && graph.status !== 'copying';
}

/**
 * What a key may be told of a change. Watching a graph needs only `read:events`,
 * but a change to arcs or links carries their ids and a line naming them, which
 * the entity routes would refuse a key without `read:arcs` or `read:relationships`.
 * Entities the key cannot read are dropped from the record; when any were, the
 * line (which may name them) becomes a count, and a record with nothing left to
 * show is not sent.
 */
export function visibleTo(apiKey: Pick<ApiKey, 'hasPermission' | 'id'>, record: ChangeRecord): ChangeRecord | null {
  const shown = readableBy(apiKey, record);
  if (!shown || shown.origin === undefined) return shown;
  // A tab's id is told only to the key that made the change. Any other key
  // that learned it could send it on its own writes and have the tab treat
  // them as its own, hiding them from the person's notices and highlights.
  // In local mode every client shares the admin key, so there the tag stays
  // advisory: it labels, it never authorises.
  if (record.actor.keyId !== undefined && record.actor.keyId === apiKey.id) return shown;
  const { origin: _origin, ...rest } = shown;
  void _origin;
  return rest as ChangeRecord;
}

function readableBy(apiKey: Pick<ApiKey, 'hasPermission'>, record: ChangeRecord): ChangeRecord | null {
  if (record.kind !== 'entities') return record;
  const entities = record.entities.filter((entity) => apiKey.hasPermission(ENTITY_READ_PERMISSION[entity.type]));
  if (entities.length === record.entities.length) return record;
  if (entities.length === 0) return null;
  const verb = record.operation === 'create' ? 'Added' : record.operation === 'delete' ? 'Removed' : 'Changed';
  return { ...record, entities, summary: `${verb} ${entities.length} ${entities.length === 1 ? 'item' : 'items'}` };
}

/** Permission required to watch the graph list (the `*` channel). */
export const STREAM_GRAPH_LIST_PERMISSION: Permission = 'read:graphs';

/** The channel name for changes to the graph list. */
export const GRAPH_LIST_CHANNEL = '*';

/**
 * The graph a socket's token was minted for, against which the graph list is
 * checked; null for a graph-list-only feed socket, which is bound to no graph.
 */
function tokenGraph(context: { graphId: string }): string | null {
  return context.graphId === GRAPH_LIST_CHANNEL ? null : context.graphId;
}

/** How many graphs one socket may watch at once. */
export const DEFAULT_MAX_SUBSCRIPTIONS = 10;

/**
 * Largest single WebSocket frame accepted. `ws` defaults to 100 MiB, which
 * lets one client buffer more memory than the whole test/dev payload budget;
 * 1 MiB is far more than a single event or arc needs.
 */
export const STREAM_MAX_PAYLOAD_BYTES = 1024 * 1024;

/** How many writes one session may have outstanding at a time. */
export const DEFAULT_MAX_IN_FLIGHT_WRITES = 4;

/**
 * How many bytes of data the server may have queued on one socket without the
 * client having consumed them.
 *
 * `maxPayload` bounds one inbound frame and the in-flight cap bounds concurrent
 * work, but neither says anything about what the server sends BACK: a client
 * that stops reading would otherwise make the server queue ack frames until it
 * runs out of memory. 1 MiB is far more than a burst of acks can need, so only
 * a client that has stopped reading can reach it.
 */
export const STREAM_MAX_BUFFERED_BYTES = 1024 * 1024;

/** Close code for a socket that stopped consuming what the server sent. */
export const STREAM_BACKPRESSURE_CLOSE_CODE = 1013;

/**
 * How long a reserved-but-not-yet-established session may wait for the
 * handshake to complete before its slot is reclaimed and the socket destroyed.
 */
export const STREAM_RESERVATION_TIMEOUT_MS = 10 * 1000;

/** How often live sessions are checked for expiry and closed. */
export const DEFAULT_SESSION_SWEEP_INTERVAL_MS = 30 * 1000;

/** Minimal API-key lookup the connection path needs. */
export interface StreamKeyResolver {
  getApiKey(id: string): Promise<ApiKey | null>;
}

/**
 * Minimal rate-limit lookup the per-message path needs.
 *
 * `RateLimitService` satisfies this structurally; declared narrowly so tests
 * can pass a fake without importing the service's configuration.
 */
export interface StreamRateLimiter {
  recordRequest(keyId: string, config: RateLimitConfig): { allowed: boolean; limit: string; retryAfter?: number };
}

/**
 * Write-side dependencies.
 *
 * Declared structurally so tests can supply a small fake and so the handler does
 * not import the whole container. `graphScopedRepositories` is the only way the
 * handler reaches graph data, mirroring the HTTP routes.
 */
export interface StreamWriteDeps {
  authService: StreamKeyResolver;
  graphScopedRepositories(graphId: string): Promise<GraphScopedRepositories>;
  graphWriteVersioningService: {
    recordEvent(
      graphId: string,
      event: Awaited<ReturnType<GraphScopedRepositories['eventRepository']['create']>>,
      operation: 'create'
    ): Promise<void>;
    recordArc(
      graphId: string,
      arc: Awaited<ReturnType<GraphScopedRepositories['arcRepository']['create']>>,
      operation: 'create'
    ): Promise<void>;
    recordRelationship?(graphId: string, relationship: StoredCausalRelationship, operation: 'create'): Promise<void>;
    /** The head's copy of some arcs, so a new arc's parent is read as the hierarchy reads it (an imported parent is only there). */
    headArcs?(graphId: string, ids: string[]): Promise<Record<string, Record<string, unknown>>>;
  };
  /**
   * When present, every write message is charged against the key's request rate
   * limit. Optional so a handler can be built without one, but production always
   * passes the container's service -- a stream that skipped the limit would be a
   * hole in the same limit the HTTP routes enforce.
   */
  rateLimitService?: StreamRateLimiter;
  /**
   * The world calendars of a graph, so a date a message gives is read as the
   * HTTP routes read it (docs/specs/world-calendars.md, Req 16). Without it,
   * dates are read as in a graph without a world.
   */
  graphCalendar?(graphId: string): Promise<unknown>;
  /**
   * Whether a graph exists (and is not deleted), for `subscribe` and for each
   * write. Without it any safe id may be watched. It throws when the graph's
   * record could not be read, which is not an answer: the request is refused
   * with `GRAPH_UNAVAILABLE`, to be tried again, and the session stays open.
   */
  graphExists?(graphId: string): Promise<boolean>;
}

/** What the handler needs of the change feed; `ChangeFeedService` satisfies it. */
export type StreamFeed = Pick<ChangeFeedService, 'epoch' | 'cursor' | 'subscribe' | 'replay'>;

export interface StreamHandlerOptions {
  tokenStore: StreamTokenStore;
  sessionManager: StreamSessionManager;
  deps: StreamWriteDeps;
  logger?: ILogger;
  /** Largest accepted frame. Defaults to `STREAM_MAX_PAYLOAD_BYTES`. */
  maxPayloadBytes?: number;
  /** Concurrent outstanding writes per session. Defaults to 4, minimum 1. */
  maxInFlightWrites?: number;
  /** Reserved-slot lifetime before the handshake completes. Defaults to 10s. */
  reservationTimeoutMs?: number;
  /** Session expiry sweep interval. Defaults to 30s. */
  sweepIntervalMs?: number;
  /**
   * Unsent outbound bytes allowed on one socket before writes to it stop.
   * Defaults to `STREAM_MAX_BUFFERED_BYTES` (1 MiB).
   */
  maxBufferedBytes?: number;
  /** The live change feed. Without it a socket accepts writes but `subscribe` is refused. */
  feed?: StreamFeed;
  /** How many graphs one socket may watch. Defaults to 10. */
  maxSubscriptions?: number;
}

interface ConnectionContext {
  session: StreamSession;
  apiKey: ApiKey;
  graphId: string;
  /** `feed` sockets are read-only. */
  mode: 'write' | 'feed';
  /** The graphs (and `*`) this socket watches. */
  subscriptions: Set<string>;
  /**
   * Subscribe and unsubscribe messages run one after another, in the order they
   * arrived. A subscribe awaits the key and the graph before it registers, so
   * without this a quick A -> B -> A switch (subscribe B, unsubscribe B) lets
   * the unsubscribe run first and the subscribe then register a channel the
   * client has already dropped.
   */
  feedQueue: Promise<void>;
}

interface Rejection {
  status: number;
  statusText: string;
  code: StreamErrorCode;
  message: string;
}

type AuthorizeResult =
  | { ok: true; apiKey: ApiKey; graphId: string; mode: 'write' | 'feed' }
  | { ok: false; rejection: Rejection };

type KeyResolution = { ok: true; apiKey: ApiKey } | { ok: false; rejection: Rejection };

const TOKEN_REJECTIONS: Record<'malformed' | 'unknown' | 'expired' | 'replayed', Rejection> = {
  malformed: {
    status: 400,
    statusText: 'Bad Request',
    code: 'MALFORMED_TOKEN',
    message: 'A non-empty token query parameter is required',
  },
  unknown: {
    status: 401,
    statusText: 'Unauthorized',
    code: 'UNKNOWN_TOKEN',
    message: 'Stream token is not recognised',
  },
  expired: {
    status: 401,
    statusText: 'Unauthorized',
    code: 'EXPIRED_TOKEN',
    message: 'Stream token has expired',
  },
  replayed: {
    status: 409,
    statusText: 'Conflict',
    code: 'REPLAYED_TOKEN',
    message: 'Stream token has already been used',
  },
};

/** The `Sec-WebSocket-Key` shape `ws` itself accepts (base64 of 16 bytes). */
const SEC_WEBSOCKET_KEY_PATTERN = /^[+/0-9A-Za-z]{22}==$/;

export class StreamHandler {
  private readonly tokenStore: StreamTokenStore;
  private readonly sessionManager: StreamSessionManager;
  private readonly deps: StreamWriteDeps;
  private readonly logger: ILogger;
  private readonly wss: WebSocketServer;
  private readonly maxInFlightWrites: number;
  private readonly reservationTimeoutMs: number;
  private readonly sweepIntervalMs: number;
  /** Largest accepted frame; exposed so tests can assert the resolved value. */
  readonly maxPayloadBytes: number;
  /** Largest unsent outbound backlog allowed on one socket. */
  readonly maxBufferedBytes: number;
  private readonly sockets = new Map<string, WebSocket>();
  private readonly feed: StreamFeed | undefined;
  private readonly maxSubscriptions: number;
  /** Sockets that may be watching a graph, by session id. */
  private readonly feedSessions = new Map<string, { ws: WebSocket; context: ConnectionContext }>();
  private stopFeed: (() => void) | undefined;
  private revalidating = false;
  private readonly inFlightWrites = new Map<string, number>();
  /**
   * Sockets already closed for being over `maxBufferedBytes`, so every later
   * refusal on the same socket logs once and closes once.
   */
  private readonly backpressuredSockets = new WeakSet<WebSocket>();
  private attachedServer: HttpServer | undefined;
  private upgradeListener: ((req: IncomingMessage, socket: Duplex, head: Buffer) => void) | undefined;
  private sweepTimer: NodeJS.Timeout | undefined;

  constructor(options: StreamHandlerOptions) {
    this.tokenStore = options.tokenStore;
    this.sessionManager = options.sessionManager;
    this.deps = options.deps;
    this.logger = options.logger ?? createLogger('StreamHandler');
    this.maxPayloadBytes = options.maxPayloadBytes ?? STREAM_MAX_PAYLOAD_BYTES;
    this.maxInFlightWrites = Math.max(1, Math.floor(options.maxInFlightWrites ?? DEFAULT_MAX_IN_FLIGHT_WRITES));
    this.reservationTimeoutMs = options.reservationTimeoutMs ?? STREAM_RESERVATION_TIMEOUT_MS;
    this.sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SESSION_SWEEP_INTERVAL_MS;
    this.maxBufferedBytes = options.maxBufferedBytes ?? STREAM_MAX_BUFFERED_BYTES;
    this.feed = options.feed;
    this.maxSubscriptions = Math.max(1, Math.floor(options.maxSubscriptions ?? DEFAULT_MAX_SUBSCRIPTIONS));
    this.stopFeed = this.feed?.subscribe((record) => this.deliver(record));
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.maxPayloadBytes,
    });
    this.sweepTimer = setInterval(() => {
      this.sweepSessions();
    }, this.sweepIntervalMs);
    // Session expiry must not keep the process alive by itself.
    this.sweepTimer.unref();
  }

  /** Expose the session registry so callers/tests can assert on it. */
  get sessions(): StreamSessionManager {
    return this.sessionManager;
  }

  /**
   * The underlying `ws` server.
   *
   * Exposed for tests and diagnostics: attaching a `wsClientError` listener
   * changes `ws` behaviour (it then leaves the socket open instead of destroying
   * it), which is one of the paths the reservation timeout exists for and cannot
   * be reached otherwise.
   */
  get webSocketServer(): WebSocketServer {
    return this.wss;
  }

  /** Register the HTTP `upgrade` listener for this handler's endpoint. */
  attach(server: HttpServer): void {
    this.attachedServer = server;
    const listener = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
      void this.handleUpgrade(req, socket, head);
    };
    this.upgradeListener = listener;
    server.on('upgrade', listener);
  }

  /**
   * Validate the connection and either refuse the upgrade or complete it.
   *
   * Public so tests can drive it without standing up a TCP listener, though the
   * integration tests exercise the real upgrade path.
   */
  async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    // A socket error listener is the FIRST thing installed, before any
    // validation, any `await` and any write. `ws` installs its own listener only
    // inside `handleUpgrade`, so without this a peer reset during token/key
    // resolution (or during the rejection write below) is an uncaught 'error'
    // event on the socket, which crashes the process. It must not throw itself:
    // it runs inside an event handler with no caller to catch it.
    let sessionId: string | undefined;
    let reservationTimer: NodeJS.Timeout | undefined;
    // Set by the error/close listeners. Read before the slot is reserved, so a
    // peer that resets while we are resolving the key cannot be given a slot
    // that nothing will ever release.
    let socketFailed = false;

    const release = (): void => {
      try {
        if (reservationTimer) {
          clearTimeout(reservationTimer);
          reservationTimer = undefined;
        }
        if (sessionId) {
          // Idempotent: `StreamSessionManager.close` returns nothing the second
          // time, and `releaseSession` only logs the first release.
          this.releaseSession(sessionId, 'socket');
          sessionId = undefined;
        }
      } catch (error) {
        this.safeLog('error', 'Failed to release a stream reservation', {
          error: String(error),
        });
      }
    };

    const onSocketError = (error: unknown): void => {
      socketFailed = true;
      this.safeLog('warn', 'Stream socket error', { error: String(error) });
      release();
    };

    const onSocketClose = (): void => {
      socketFailed = true;
      release();
    };

    socket.on('error', onSocketError);
    socket.once('close', onSocketClose);

    const path = getRequestPath(req);
    if (path !== STREAM_PATH) {
      sendUpgradeRejection(
        socket,
        {
          status: 404,
          statusText: 'Not Found',
          code: 'UNKNOWN_TOKEN',
          message: `Unknown WebSocket path '${path}'`,
        },
        path
      );
      return;
    }

    // Refuse anything `ws` would refuse BEFORE burning the token or reserving a
    // slot. `handleUpgrade` never calls back on these requests; the token and
    // the slot would be spent on a connection that can never exist.
    const upgradeProblem = validateUpgradeRequest(req);
    if (upgradeProblem) {
      this.logger.warn('Stream upgrade refused before authorisation', {
        path,
        reason: upgradeProblem.message,
      });
      sendUpgradeRejection(
        socket,
        {
          status: upgradeProblem.status,
          statusText: upgradeProblem.statusText,
          code: 'UPGRADE_INVALID',
          message: upgradeProblem.message,
        },
        path
      );
      return;
    }

    let result: AuthorizeResult;
    try {
      result = await this.authorizeConnection(req);
    } catch (error) {
      this.logger.error('Stream connection authorisation failed', error);
      sendUpgradeRejection(
        socket,
        {
          status: 500,
          statusText: 'Internal Server Error',
          code: 'KEY_INVALID',
          message: 'Failed to authorise stream connection',
        },
        path
      );
      return;
    }

    if (!result.ok) {
      this.logger.warn('Stream connection refused', {
        code: result.rejection.code,
        path,
      });
      sendUpgradeRejection(socket, result.rejection, path);
      return;
    }

    if (socketFailed) {
      // The peer went away while the key was being resolved. Nothing was
      // reserved yet, and nothing will be: reserving here would create a slot
      // with no socket left to release it.
      try {
        socket.destroy();
      } catch {
        // Already gone.
      }
      return;
    }

    // Reserved here -- synchronously, after every validation and immediately
    // before the handshake -- rather than inside `authorizeConnection`, so there
    // is no `await` between "the socket is still good" and "a slot exists".
    const opened = this.sessionManager.tryOpen(result.apiKey.id, result.graphId, result.apiKey.maxConcurrentStreams());
    if (!opened.ok) {
      this.logger.warn('Stream connection refused', {
        code: 'CONCURRENT_LIMIT',
        path,
      });
      sendUpgradeRejection(
        socket,
        {
          status: 429,
          statusText: 'Too Many Requests',
          code: 'CONCURRENT_LIMIT',
          message: `Concurrent stream limit of ${opened.limit} reached for this API key`,
        },
        path
      );
      return;
    }

    sessionId = opened.session.id;
    const context: ConnectionContext = {
      session: opened.session,
      apiKey: result.apiKey,
      graphId: result.graphId,
      mode: result.mode,
      subscriptions: new Set(),
      feedQueue: Promise.resolve(),
    };

    if (socketFailed || socket.destroyed) {
      // The peer gave up while we were validating.
      release();
      return;
    }

    // Belt and braces for the paths where `handleUpgrade` returns without
    // calling back AND without destroying the socket (for example when a
    // `wsClientError` listener is attached): the reservation is bounded by
    // time, not just by the socket's own close event.
    reservationTimer = setTimeout(() => {
      this.logger.warn('Stream upgrade reservation timed out', { sessionId });
      release();
      try {
        socket.destroy();
      } catch {
        // Already gone.
      }
    }, this.reservationTimeoutMs);
    reservationTimer.unref();

    try {
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        if (reservationTimer) {
          clearTimeout(reservationTimer);
          reservationTimer = undefined;
        }
        this.establish(ws, context);
      });
    } catch (error) {
      this.logger.error('Stream upgrade failed', error);
      release();
      try {
        socket.destroy();
      } catch {
        // Already gone.
      }
    }
  }

  /**
   * Run every connection-time credential check in order and return either the
   * resolved key or the rejection to send. Token validation happens first and is
   * destructive (single-use), so a later failure still burns the token.
   *
   * The concurrency slot is deliberately NOT reserved here: it is reserved by
   * `handleUpgrade` immediately before the handshake, after checking that the
   * socket is still usable.
   */
  private async authorizeConnection(req: IncomingMessage): Promise<AuthorizeResult> {
    const token = getRequestToken(req);
    const consumed = this.tokenStore.consume(token);
    if (!consumed.ok) {
      return { ok: false, rejection: TOKEN_REJECTIONS[consumed.reason] };
    }

    const record = consumed.token;

    // The token is for one graph, or (a feed token only) for the graph list
    // alone, when the key may no longer read the graph the client had open.
    const mode = record.mode === 'feed' ? 'feed' : 'write';
    const listOnly = record.graphId === GRAPH_LIST_CHANNEL && mode === 'feed';
    let graphId: string;
    try {
      if (!listOnly) assertSafeGraphId(record.graphId);
      graphId = record.graphId;
    } catch {
      return {
        ok: false,
        rejection: {
          status: 400,
          statusText: 'Bad Request',
          code: 'MALFORMED_TOKEN',
          message: 'Stream token carries an invalid graph id',
        },
      };
    }

    // The token's `permissions` snapshot is deliberately NOT consulted: the
    // token proves which key asked, the repository says what that key may do.
    const resolved = await this.resolveKey(
      record.apiKeyId,
      listOnly ? null : graphId,
      mode === 'feed' ? STREAM_FEED_PERMISSION : STREAM_REQUIRED_PERMISSION
    );
    if (!resolved.ok) {
      return { ok: false, rejection: resolved.rejection };
    }

    return { ok: true, apiKey: resolved.apiKey, graphId, mode };
  }

  /**
   * Re-resolve an API key and re-check everything the stream needs from it.
   *
   * Used both at connect and before every write, so the guarantees cannot drift
   * apart between the two paths: revocation, deactivation, expiry, deletion,
   * permission removal and graph-access removal are all answered from the
   * repository, never from the token's snapshot or the connect-time answer.
   */
  private async resolveKey(
    apiKeyId: string,
    /** The graph the key must be able to access; null checks no graph (a graph-list-only socket). */
    graphId: string | null,
    permission: Permission = STREAM_REQUIRED_PERMISSION
  ): Promise<KeyResolution> {
    const apiKey = await this.deps.authService.getApiKey(apiKeyId);
    if (!apiKey || !apiKey.isValid()) {
      return {
        ok: false,
        rejection: {
          status: 401,
          statusText: 'Unauthorized',
          code: 'KEY_INVALID',
          message: 'The API key this token was issued to is missing, inactive or expired',
        },
      };
    }

    if (!apiKey.hasPermission(permission)) {
      return {
        ok: false,
        rejection: {
          status: 403,
          statusText: 'Forbidden',
          code: 'PERMISSION_DENIED',
          message: `The API key no longer has the '${permission}' permission`,
        },
      };
    }

    if (graphId !== null && !apiKey.canAccessGraph(graphId)) {
      return {
        ok: false,
        rejection: {
          status: 403,
          statusText: 'Forbidden',
          code: 'GRAPH_ACCESS_DENIED',
          message: `The API key is not allowed to access graph '${graphId}'`,
        },
      };
    }

    return { ok: true, apiKey };
  }

  /** Accept the socket, announce the session and wire message handlers. */
  private establish(ws: WebSocket, context: ConnectionContext): void {
    const { session, apiKey, graphId } = context;

    this.sockets.set(session.id, ws);
    this.feedSessions.set(session.id, { ws, context });

    // Every handler is installed before anything is sent, so no synchronous
    // failure below can leave the session without a close/error path.
    ws.on('close', () => {
      this.inFlightWrites.delete(session.id);
      this.releaseSession(session.id, 'client');
    });

    ws.on('error', (error) => {
      this.safeLog('warn', 'Stream socket error', {
        sessionId: session.id,
        error: String(error),
      });
      this.inFlightWrites.delete(session.id);
      this.releaseSession(session.id, 'error');
    });

    ws.on('message', (data: RawData) => {
      void this.onMessage(ws, context, data);
    });

    this.send(ws, {
      type: 'auth_result',
      success: true,
      sessionId: session.id,
      apiKeyId: apiKey.id,
      graphId,
      concurrentStreams: apiKey.rateLimitExempt ? null : apiKey.rateLimit.concurrentStreams,
      mode: context.mode,
    });

    this.logger.info('Stream session established', {
      sessionId: session.id,
      apiKeyId: apiKey.id,
      graphId,
    });
  }

  /**
   * Release a session slot, logging the session's counters exactly once.
   *
   * Called from the raw socket's close/error guard AND from the WebSocket's own
   * close/error events; whichever happens first reports the session, the other
   * is a no-op, so no release path has to be remembered for the other one.
   */
  private releaseSession(sessionId: string, source: string): void {
    this.sockets.delete(sessionId);
    this.feedSessions.delete(sessionId);
    const closed = this.sessionManager.close(sessionId);
    if (!closed) {
      return;
    }
    this.logger.info('Stream session closed', {
      sessionId,
      source,
      messagesReceived: closed.messagesReceived,
      entitiesCreated: closed.entitiesCreated,
    });
  }

  /** Close sessions that crossed their lifetime/idle limit. */
  private sweepSessions(): void {
    void this.revalidateFeedSessions();
    for (const expired of this.sessionManager.sweep()) {
      const ws = this.sockets.get(expired.session.id);
      if (!ws) {
        // Reserved but never established, or already gone: the slot is now free.
        this.logger.info('Expired stream session released', {
          sessionId: expired.session.id,
          reason: expired.reason,
        });
        continue;
      }
      this.refuseSession(ws, expired.session, expired.reason);
    }
  }

  /**
   * Stop a session that may no longer write, telling the client why.
   *
   * Covers both halves of "this session is over": a session that crossed a
   * lifetime limit, and an id the manager no longer holds at all (expired by
   * the sweep that already removed it, closed, or released). The second case is
   * why this is not only called for a session the manager still knows: a
   * removed id must be refused too, or the next message from it would be
   * handled as if the session were live and its write persisted.
   */
  private refuseSession(ws: WebSocket, session: StreamSession, reason: StreamSessionRefusalReason): void {
    this.inFlightWrites.delete(session.id);
    this.sessionManager.close(session.id);
    let message = 'Session exceeded its maximum lifetime; request a new stream token';
    if (reason === 'unknown') {
      message = 'Session is no longer active; request a new stream token';
    } else if (reason === 'idle') {
      message = `Session was idle for longer than ${session.idleTimeoutMs}ms; request a new stream token`;
    }
    this.logger.info('Stream session expired', {
      sessionId: session.id,
      reason,
      messagesReceived: session.messagesReceived,
      entitiesCreated: session.entitiesCreated,
    });
    this.sendThenClose(ws, { type: 'error', code: 'SESSION_EXPIRED', message }, 'session_expired');
  }

  private async onMessage(ws: WebSocket, context: ConnectionContext, raw: RawData): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawDataToString(raw));
    } catch {
      this.send(ws, {
        type: 'error',
        code: 'INVALID_MESSAGE',
        message: 'Message payload is not valid JSON',
      });
      return;
    }

    if (!isRecord(parsed) || typeof parsed.type !== 'string') {
      this.send(ws, {
        type: 'error',
        code: 'INVALID_MESSAGE',
        message: 'Message must be a JSON object with a string "type"',
      });
      return;
    }

    // Checked before the message is counted as activity: an expired session must
    // not be able to extend its own life by talking. `refusalReason` and not
    // `expiredReason`: an id the manager no longer holds (swept, closed,
    // released) must be refused as well, and `expiredReason` reports that case
    // as `undefined` -- indistinguishable from a live session.
    const refusal = this.sessionManager.refusalReason(context.session.id);
    if (refusal) {
      this.refuseSession(ws, context.session, refusal);
      return;
    }

    this.sessionManager.recordMessage(context.session.id);

    const requestId = typeof parsed.requestId === 'string' ? parsed.requestId : undefined;

    switch (parsed.type) {
      case 'close':
        this.send(ws, { type: 'closed', reason: 'client_requested' });
        this.releaseSession(context.session.id, 'client_requested');
        ws.close(1000, 'client_requested');
        return;
      case 'ping':
        this.send(ws, { type: 'pong' });
        return;
      case 'subscribe':
        await this.enqueueFeed(context, () => this.handleSubscribe(ws, context, parsed, requestId));
        return;
      case 'unsubscribe':
        await this.enqueueFeed(context, () => this.handleUnsubscribe(ws, context, parsed, requestId));
        return;
      case 'event':
      case 'arc':
      case 'relationship':
        if (context.mode === 'feed') {
          // A feed socket was authorised to read, and its token to nothing else.
          this.send(ws, {
            type: 'error',
            code: 'READ_ONLY_STREAM',
            message: 'This stream was opened read-only (mode "feed") and cannot write; request a write token',
          });
          return;
        }
        await this.handleWrite(ws, context, parsed.type, parsed.data, requestId);
        return;
      default:
        this.send(ws, {
          type: 'error',
          code: 'INVALID_MESSAGE',
          message: `Unsupported message type '${parsed.type}'`,
        });
    }
  }

  /**
   * Bound the writes a session may have outstanding.
   *
   * `onMessage` is fire-and-forget from the socket's point of view, so without
   * this a client could start an unbounded number of concurrent repository
   * writes with one connection.
   */
  private async handleWrite(
    ws: WebSocket,
    context: ConnectionContext,
    entityType: 'event' | 'arc' | 'relationship',
    data: unknown,
    requestId: string | undefined
  ): Promise<void> {
    // Outbound capacity comes first. A socket that is already holding more than
    // `maxBufferedBytes` of unsent data cannot be sent the acknowledgement for
    // this write, so the write is refused before it reaches the repository
    // rather than persisted as work whose result can never be delivered. This
    // is the inbound half of the outbound bound: without it a client that never
    // reads could still make the server write to the graph forever.
    if (this.isOverBuffered(ws)) {
      this.logger.warn('Stream write refused: socket is over the outbound buffer limit', {
        sessionId: context.session.id,
        entityType,
        bufferedAmount: ws.bufferedAmount,
        maxBufferedBytes: this.maxBufferedBytes,
      });
      this.closeForBackpressure(ws);
      return;
    }

    const inFlight = this.inFlightWrites.get(context.session.id) ?? 0;
    if (inFlight >= this.maxInFlightWrites) {
      this.send(ws, {
        type: 'ack',
        requestId,
        entityType,
        entityId: null,
        success: false,
        code: 'CONCURRENT_WRITE_LIMIT',
        error: `Too many writes in flight (limit ${this.maxInFlightWrites})`,
      });
      return;
    }

    this.inFlightWrites.set(context.session.id, inFlight + 1);
    try {
      // A socket is no Express request, so the router's attribution never ran:
      // say whose key this write is by, or the live feed credits it to "the app".
      await runWithChangeContext({ actor: { kind: 'api', name: context.apiKey.name, keyId: context.apiKey.id } }, () =>
        this.handleEntity(ws, context, entityType, data, requestId)
      );
    } finally {
      const remaining = (this.inFlightWrites.get(context.session.id) ?? 1) - 1;
      if (remaining > 0) {
        this.inFlightWrites.set(context.session.id, remaining);
      } else {
        this.inFlightWrites.delete(context.session.id);
      }
    }
  }

  /**
   * Create one entity and acknowledge it. Both the success and the failure path
   * send an `ack`; an unhandled rejection here would leave the client waiting
   * forever, so the whole body is guarded.
   */
  private async handleEntity(
    ws: WebSocket,
    context: ConnectionContext,
    entityType: 'event' | 'arc' | 'relationship',
    data: unknown,
    requestId: string | undefined
  ): Promise<void> {
    if (!isRecord(data)) {
      this.send(ws, {
        type: 'ack',
        requestId,
        entityType,
        entityId: null,
        success: false,
        code: 'INVALID_MESSAGE',
        error: 'Message "data" must be an object',
      });
      return;
    }

    // Re-resolve the key for THIS message rather than trusting the connect-time
    // answer: otherwise a revoked, deleted or expired key (or one that lost a
    // permission) would keep writing for as long as it held the socket open.
    let apiKey: ApiKey;
    try {
      const resolved = await this.resolveKey(context.apiKey.id, context.graphId);
      if (!resolved.ok) {
        this.logger.warn('Stream write refused: key no longer authorised', {
          sessionId: context.session.id,
          code: resolved.rejection.code,
        });
        this.send(ws, {
          type: 'ack',
          requestId,
          entityType,
          entityId: null,
          success: false,
          code: resolved.rejection.code,
          error: resolved.rejection.message,
        });
        this.sendThenClose(
          ws,
          { type: 'error', code: resolved.rejection.code, message: resolved.rejection.message },
          'key_invalid'
        );
        return;
      }
      apiKey = resolved.apiKey;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown key resolution error';
      this.logger.warn('Stream key re-resolution failed', {
        sessionId: context.session.id,
        error: message,
      });
      this.send(ws, {
        type: 'ack',
        requestId,
        entityType,
        entityId: null,
        success: false,
        code: 'KEY_INVALID',
        error: 'Failed to re-resolve the API key',
      });
      return;
    }

    // The graph too, for THIS message (#78): a write session outlives a
    // `DELETE /api/graphs/:id`, and the scoped repositories have no status
    // guard, so without this the socket kept writing into the deleted
    // graph's store for the rest of its lifetime. The HTTP routes answer 404
    // for that graph; the session ends instead. A graph whose record could not
    // be read is not a missing one: that write is refused, to be sent again,
    // and the session stays open.
    if (this.deps.graphExists) {
      let exists: boolean;
      try {
        exists = await this.deps.graphExists(context.graphId);
      } catch (error) {
        this.logger.warn('Stream write refused: the graph could not be read', {
          sessionId: context.session.id,
          graphId: context.graphId,
          error: error instanceof Error ? error.message : String(error),
        });
        this.send(ws, {
          type: 'ack',
          requestId,
          entityType,
          entityId: null,
          success: false,
          code: 'GRAPH_UNAVAILABLE',
          error: `Graph '${context.graphId}' could not be read just now; send the message again`,
        });
        return;
      }
      if (!exists) return this.refuseGoneGraph(ws, context, entityType, requestId);
    }

    const requiredPermission: Permission =
      entityType === 'event' ? 'write:events' : entityType === 'arc' ? 'write:arcs' : 'write:relationships';
    if (!apiKey.hasPermission(requiredPermission)) {
      this.send(ws, {
        type: 'ack',
        requestId,
        entityType,
        entityId: null,
        success: false,
        code: 'PERMISSION_DENIED',
        error: `Missing required permission: ${requiredPermission}`,
      });
      return;
    }

    // Charge the same per-key request budget the HTTP routes use. Skipping it
    // here would make the socket a way around the limit.
    const limiter = apiKey.rateLimitExempt ? undefined : this.deps.rateLimitService;
    if (limiter) {
      const result = limiter.recordRequest(apiKey.id, apiKey.rateLimit);
      if (!result.allowed) {
        this.logger.warn('Stream write rate limited', {
          sessionId: context.session.id,
          apiKeyId: apiKey.id,
          limit: result.limit,
        });
        this.send(ws, {
          type: 'ack',
          requestId,
          entityType,
          entityId: null,
          success: false,
          code: 'RATE_LIMITED',
          error: `Rate limit exceeded: ${result.limit}`,
        });
        return;
      }
    }

    // The only write on its graph, from its checks to its version.
    try {
      await withGraphWrite(
        context.graphId,
        async () => {
          // Deleted while the message waited for its turn.
          if (this.deps.graphExists && !(await this.deps.graphExists(context.graphId))) {
            throw new NotFoundError('Graph not found', 'Graph', context.graphId);
          }
          if (entityType === 'event') await this.writeEvent(ws, context, data, requestId);
          else if (entityType === 'arc') await this.writeArc(ws, context, data, requestId);
          else await this.writeRelationship(ws, context, data, requestId);
        },
        {
          maxWaitMs: loadConfig().performance.graphWriteWaitMs,
          datesReadAt: givesInstants(data) ? calendarMark(context.graphId) : undefined,
        }
      );
    } catch (error) {
      if (error instanceof NotFoundError && error.resourceType === 'Graph') {
        return this.refuseGoneGraph(ws, context, entityType, requestId);
      }
      if (!(error instanceof GraphBusyError || error instanceof CalendarChangedError)) throw error;
      this.send(ws, {
        type: 'ack',
        requestId,
        entityType,
        entityId: null,
        success: false,
        code: error.code,
        error: error.message,
      });
    }
  }

  /** Answer a write to a graph that is not there any more, and end the session that was writing to it. */
  private refuseGoneGraph(
    ws: WebSocket,
    context: ConnectionContext,
    entityType: 'event' | 'arc' | 'relationship',
    requestId: string | undefined
  ): void {
    const message = `Graph '${context.graphId}' not found`;
    this.logger.warn('Stream write refused: graph is gone', {
      sessionId: context.session.id,
      graphId: context.graphId,
    });
    this.send(ws, {
      type: 'ack',
      requestId,
      entityType,
      entityId: null,
      success: false,
      code: 'GRAPH_NOT_FOUND',
      error: message,
    });
    this.sendThenClose(ws, { type: 'error', code: 'GRAPH_NOT_FOUND', message }, 'graph_not_found');
  }

  // --- The live change feed -------------------------------------------------

  /**
   * Watch a graph. The key is re-resolved for THIS subscription (so a key that
   * lost `read:events`, or the graph, is refused now rather than at its next
   * connect), the graph must exist, and the rate limit is charged. What the
   * client missed is replayed after `subscribed`, in the same synchronous turn
   * the subscription is registered in, so no change can fall between the
   * replay and the live feed.
   */
  private enqueueFeed(context: ConnectionContext, task: () => void | Promise<void>): Promise<void> {
    const run = context.feedQueue.then(task);
    // The next message waits for this one whether it succeeded or not.
    context.feedQueue = run.catch(() => undefined);
    return run;
  }

  private async handleSubscribe(
    ws: WebSocket,
    context: ConnectionContext,
    parsed: Record<string, unknown>,
    requestId: string | undefined
  ): Promise<void> {
    // A refusal names the channel, so the client can tell which subscribe it
    // was and, for a rate limit, when to try again.
    const fail = (code: StreamErrorCode, message: string, retryAfter?: number): void => {
      const named = typeof parsed.graphId === 'string' ? parsed.graphId : undefined;
      this.send(ws, {
        type: 'error',
        code,
        message,
        requestId,
        ...(named !== undefined ? { graphId: named } : {}),
        ...(retryAfter !== undefined ? { retryAfter } : {}),
      });
    };
    if (!this.feed) {
      fail('INVALID_MESSAGE', 'This server does not offer the live change feed');
      return;
    }
    const channel = readNonEmptyString(parsed, 'graphId');
    if (!channel) {
      fail('INVALID_MESSAGE', 'subscribe needs a graphId (or "*" for the graph list)');
      return;
    }
    const isList = channel === GRAPH_LIST_CHANNEL;
    if (!isList) {
      try {
        assertSafeGraphId(channel);
      } catch {
        fail('INVALID_MESSAGE', 'subscribe was given a graphId that is not a graph id');
        return;
      }
    }
    const epoch = typeof parsed.epoch === 'string' ? parsed.epoch : undefined;
    const since = parsed.since;
    if (since !== undefined && (typeof since !== 'number' || !Number.isInteger(since))) {
      fail('INVALID_MESSAGE', 'since must be the integer seq of the last change seen');
      return;
    }
    if (!context.subscriptions.has(channel) && context.subscriptions.size >= this.maxSubscriptions) {
      fail(
        'SUBSCRIPTION_LIMIT',
        `A stream may watch at most ${this.maxSubscriptions} graphs; unsubscribe from one first`
      );
      return;
    }

    let apiKey: ApiKey;
    try {
      const resolved = await this.resolveKey(
        context.apiKey.id,
        isList ? tokenGraph(context) : channel,
        isList ? STREAM_GRAPH_LIST_PERMISSION : STREAM_FEED_PERMISSION
      );
      if (!resolved.ok) {
        fail(resolved.rejection.code, resolved.rejection.message);
        return;
      }
      apiKey = resolved.apiKey;
    } catch (error) {
      this.logger.warn('Stream subscribe could not be authorised', {
        sessionId: context.session.id,
        error: error instanceof Error ? error.message : String(error),
      });
      fail('KEY_INVALID', 'Failed to authorise the subscription');
      return;
    }
    if (!isList && this.deps.graphExists) {
      let exists: boolean;
      try {
        exists = await this.deps.graphExists(channel);
      } catch (error) {
        this.logger.warn('Stream subscribe refused: the graph could not be read', {
          sessionId: context.session.id,
          error: error instanceof Error ? error.message : String(error),
        });
        fail('GRAPH_UNAVAILABLE', `Graph '${channel}' could not be read just now; subscribe again`);
        return;
      }
      if (!exists) {
        fail('GRAPH_NOT_FOUND', `Graph '${channel}' not found`);
        return;
      }
    }

    const limiter = apiKey.rateLimitExempt ? undefined : this.deps.rateLimitService;
    if (limiter) {
      const charged = limiter.recordRequest(apiKey.id, apiKey.rateLimit);
      if (!charged.allowed) {
        fail('RATE_LIMITED', `Rate limit exceeded: ${charged.limit}`, charged.retryAfter);
        return;
      }
    }

    // The session may have ended while the key was being resolved.
    const refusal = this.sessionManager.refusalReason(context.session.id);
    if (refusal || ws.readyState !== WebSocket.OPEN) {
      if (refusal) this.refuseSession(ws, context.session, refusal);
      return;
    }

    context.apiKey = apiKey;
    // Everything from here to the registration is synchronous.
    let replay: ReturnType<StreamFeed['replay']> | undefined;
    if (!isList && since !== undefined) replay = this.feed.replay(channel, epoch, since);
    const resync = replay && !replay.ok ? replay.reason : undefined;
    const records = (replay && replay.ok ? replay.records : []).flatMap((record) => {
      const visible = visibleTo(apiKey, record);
      return visible ? [visible] : [];
    });
    this.send(ws, {
      type: 'subscribed',
      requestId,
      graphId: channel,
      epoch: this.feed.epoch,
      seq: this.feed.cursor,
      replayed: records.length,
      ...(resync ? { resync } : {}),
    });
    for (const record of records) {
      this.send(ws, { type: 'change', ...record });
    }
    context.subscriptions.add(channel);
  }

  private handleUnsubscribe(
    ws: WebSocket,
    context: ConnectionContext,
    parsed: Record<string, unknown>,
    requestId: string | undefined
  ): void {
    const channel = readNonEmptyString(parsed, 'graphId');
    if (!channel) {
      this.send(ws, { type: 'error', code: 'INVALID_MESSAGE', message: 'unsubscribe needs a graphId' });
      return;
    }
    context.subscriptions.delete(channel);
    this.send(ws, { type: 'unsubscribed', requestId, graphId: channel, reason: 'requested' });
  }

  /**
   * Push one committed change to the sockets watching its graph. A socket
   * watching the graph list (`*`) also hears the changes to a graph as a whole
   * (made, renamed, deleted, replaced) for the graphs its key may access.
   * Each socket is sent a change at most once.
   *
   * The key is looked at as it is now: a key revoked, deleted, expired or
   * narrowed since the last sweep hears nothing more, and its socket is told
   * so at once rather than at the next sweep.
   */
  private deliver(record: ChangeRecord): void {
    let stale = false;
    for (const { ws, context } of this.feedSessions.values()) {
      const subscriptions = context.subscriptions;
      if (subscriptions.size === 0) continue;
      const direct = subscriptions.has(record.graphId);
      const onList = subscriptions.has(GRAPH_LIST_CHANNEL) && (record.kind === 'graph' || record.kind === 'replaced');
      if (!direct && !onList) continue;
      const { apiKey } = context;
      const valid = apiKey.isValid();
      const inScope = apiKey.canAccessGraph(record.graphId);
      const mayHear = valid && inScope && direct && apiKey.hasPermission(STREAM_FEED_PERMISSION);
      const mayList = valid && inScope && onList && apiKey.hasPermission(STREAM_GRAPH_LIST_PERMISSION);
      // The list is filtered by graph as it is delivered; anything else held back is a subscription to end.
      if ((direct && !mayHear) || (onList && !mayList && (!valid || inScope))) stale = true;
      if (!mayHear && !mayList) continue;
      const visible = visibleTo(context.apiKey, record);
      if (visible) this.send(ws, { type: 'change', ...visible });
    }
    if (stale) void this.revalidateFeedSessions();
  }

  /**
   * Check, again, that every watching socket's key may still watch what it
   * watches. A key that was revoked, expired or lost `read:events` ends the
   * socket; one that lost a graph stops hearing it. This bounds how long a
   * subscription outlives the authority it was granted under to one sweep.
   */
  async revalidateFeedSessions(): Promise<void> {
    if (this.revalidating) return;
    this.revalidating = true;
    try {
      for (const { ws, context } of Array.from(this.feedSessions.values())) {
        if (context.subscriptions.size === 0) continue;
        try {
          for (const channel of Array.from(context.subscriptions)) {
            const isList = channel === GRAPH_LIST_CHANNEL;
            const resolved = await this.resolveKey(
              context.apiKey.id,
              isList ? tokenGraph(context) : channel,
              isList ? STREAM_GRAPH_LIST_PERMISSION : STREAM_FEED_PERMISSION
            );
            if (!resolved.ok) {
              const { code, message } = resolved.rejection;
              if (isList) {
                // The graph list is checked against the graph the token was minted for, which is
                // usually not the one watched now: losing *that* graph says nothing about the
                // list, which is filtered per graph as it is delivered. Only a key that is gone
                // ends the socket; losing read:graphs ends the list alone.
                if (code === 'GRAPH_ACCESS_DENIED') {
                  const current = await this.deps.authService.getApiKey(context.apiKey.id);
                  if (current && current.isValid() && current.hasPermission(STREAM_GRAPH_LIST_PERMISSION)) {
                    context.apiKey = current;
                    continue;
                  }
                }
                if (code !== 'KEY_INVALID') {
                  context.subscriptions.delete(channel);
                  this.send(ws, { type: 'unsubscribed', graphId: channel, reason: 'access_revoked' });
                  continue;
                }
              } else if (code === 'GRAPH_ACCESS_DENIED') {
                context.subscriptions.delete(channel);
                this.send(ws, { type: 'unsubscribed', graphId: channel, reason: 'access_revoked' });
                continue;
              }
              // The key itself is gone, or lost the permission: nothing it watches is allowed.
              context.subscriptions.clear();
              this.sendThenClose(ws, { type: 'error', code, message }, 'key_invalid');
              break;
            }
            context.apiKey = resolved.apiKey;
          }
        } catch (error) {
          this.logger.warn('Could not re-check a watching stream', {
            sessionId: context.session.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      this.revalidating = false;
    }
  }

  /** The graph's world calendars, or none (a graph without, or one that cannot be read). */
  private async calendarOf(graphId: string): Promise<WorldCalendarSet | undefined> {
    if (!this.deps.graphCalendar) return undefined;
    try {
      return storedCalendarSet(await this.deps.graphCalendar(graphId)) ?? undefined;
    } catch {
      return undefined;
    }
  }

  private async writeEvent(
    ws: WebSocket,
    context: ConnectionContext,
    data: Record<string, unknown>,
    requestId: string | undefined
  ): Promise<void> {
    const converted = await toCreateEventRequest(data, () => this.calendarOf(context.graphId));
    if (!converted.ok) {
      this.send(ws, {
        type: 'ack',
        requestId,
        entityType: 'event',
        entityId: null,
        success: false,
        code: 'INVALID_MESSAGE',
        error: converted.error,
      });
      return;
    }

    try {
      const { eventRepository, arcRepository } = await this.deps.graphScopedRepositories(context.graphId);
      // As every write of an event: an arc it names must be one of the graph's, and hold its date.
      await assertEventPlacement(
        { arcRepository, when: async () => momentText(await this.calendarOf(context.graphId)) },
        placedEvent(converted.value)
      );
      if (!this.mayPersist(ws, context, 'event', requestId)) {
        return;
      }
      const event = await eventRepository.create(converted.value);
      // The event is durable from here on: the ack must say so even if the
      // versioning record below fails, or a retrying client would duplicate it.
      await this.ackPersistedEntity(
        ws,
        context,
        'event',
        event.id,
        () => this.deps.graphWriteVersioningService.recordEvent(context.graphId, event, 'create'),
        requestId
      );
    } catch (error) {
      this.sendWriteFailure(ws, context, 'event', error, requestId);
    }
  }

  private async writeArc(
    ws: WebSocket,
    context: ConnectionContext,
    data: Record<string, unknown>,
    requestId: string | undefined
  ): Promise<void> {
    const converted = await toCreateArcRequest(data, () => this.calendarOf(context.graphId));
    if (!converted.ok) {
      this.send(ws, {
        type: 'ack',
        requestId,
        entityType: 'arc',
        entityId: null,
        success: false,
        code: 'INVALID_MESSAGE',
        error: converted.error,
      });
      return;
    }

    try {
      const { arcRepository } = await this.deps.graphScopedRepositories(context.graphId);
      if (!this.mayPersist(ws, context, 'arc', requestId)) {
        return;
      }
      // As every write of an arc: its parent must be an arc of the graph, a child sits
      // one level below it and within its span, and an arc with no parent is level 0.
      const versioning = this.deps.graphWriteVersioningService;
      const hierarchy = new ArcHierarchySession(
        context.graphId,
        { arcRepository },
        { headArcs: versioning.headArcs?.bind(versioning) }
      );
      await hierarchy.preflight([{ kind: 'create', data: converted.value }]);
      const arc = await hierarchy.create(converted.value);
      await this.ackPersistedEntity(
        ws,
        context,
        'arc',
        arc.id,
        () => this.deps.graphWriteVersioningService.recordArc(context.graphId, arc, 'create'),
        requestId
      );
    } catch (error) {
      this.sendWriteFailure(ws, context, 'arc', error, requestId);
    }
  }

  private async writeRelationship(
    ws: WebSocket,
    context: ConnectionContext,
    data: Record<string, unknown>,
    requestId: string | undefined
  ): Promise<void> {
    const converted = toCreateCausalRelationshipInput(data);
    if (!converted.ok) {
      this.send(ws, {
        type: 'ack',
        requestId,
        entityType: 'relationship',
        entityId: null,
        success: false,
        code: 'INVALID_MESSAGE',
        error: converted.error,
      });
      return;
    }

    try {
      const { eventRepository, causalService } = await this.deps.graphScopedRepositories(context.graphId);
      const causeEvent = await eventRepository.findById(converted.value.causeEventId);
      if (!causeEvent) {
        throw new Error(`Cause event not found: ${converted.value.causeEventId}`);
      }
      const effectEvent = await eventRepository.findById(converted.value.effectEventId);
      if (!effectEvent) {
        throw new Error(`Effect event not found: ${converted.value.effectEventId}`);
      }
      if (!this.mayPersist(ws, context, 'relationship', requestId)) {
        return;
      }
      const relationship = await causalService.createCausalLink(causeEvent, effectEvent, {
        relationship_type: converted.value.relationshipType,
        weight: converted.value.weight,
        confidence: converted.value.confidence,
        evidence: converted.value.evidence,
      });
      if (converted.value.confidence < 0.5) {
        this.send(ws, {
          type: 'warning',
          requestId,
          message: `Relationship ${relationship.id} has low confidence (${converted.value.confidence} is below 0.5)`,
          entityId: relationship.id,
        });
      }
      await this.ackPersistedEntity(
        ws,
        context,
        'relationship',
        relationship.id,
        async () => {
          if (this.deps.graphWriteVersioningService.recordRelationship) {
            await this.deps.graphWriteVersioningService.recordRelationship(context.graphId, relationship, 'create');
          }
        },
        requestId
      );
    } catch (error) {
      this.sendWriteFailure(ws, context, 'relationship', error, requestId);
    }
  }

  /**
   * The last gate before an entity is persisted: the session must still be one
   * the manager holds and must still be inside its lifetime.
   *
   * `onMessage`'s check is not enough on its own. Between that check and this
   * one the handler awaits the API key lookup and the graph-scoped repository,
   * so a session can expire -- or be swept out of the manager -- while its
   * write is being authorised. Without this, the lifetime limit would only be
   * as strict as the repository's latency, and the write would be persisted
   * with no live session behind it.
   *
   * The client is told with a failing ack (so a client waiting on one is not
   * left hanging) followed by the same `SESSION_EXPIRED` error and close the
   * earlier check sends.
   */
  private mayPersist(
    ws: WebSocket,
    context: ConnectionContext,
    entityType: 'event' | 'arc' | 'relationship',
    requestId: string | undefined
  ): boolean {
    const refusal = this.sessionManager.refusalReason(context.session.id);
    if (!refusal) {
      return true;
    }
    this.send(ws, {
      type: 'ack',
      requestId,
      entityType,
      entityId: null,
      success: false,
      code: 'SESSION_EXPIRED',
      error: 'Session is no longer active; nothing was written',
    });
    this.refuseSession(ws, context.session, refusal);
    return false;
  }

  /**
   * Acknowledge an entity the repository has ALREADY persisted.
   *
   * Only failures that happen before (or during) `create` may be reported as
   * `success: false`; once the entity exists, a versioning failure is reported
   * as a `warning` frame while the ack keeps `success: true` and the real id. A
   * `success: false` here would be a lie the client could only fix by retrying,
   * which would create a duplicate.
   */
  private async ackPersistedEntity(
    ws: WebSocket,
    context: ConnectionContext,
    entityType: 'event' | 'arc' | 'relationship',
    entityId: string,
    recordVersion: () => Promise<void>,
    requestId: string | undefined
  ): Promise<void> {
    this.sessionManager.recordEntity(context.session.id);

    try {
      await recordVersion();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown versioning error';
      this.logger.warn('Stream versioning record failed after a successful write', {
        sessionId: context.session.id,
        entityType,
        entityId,
        error: message,
      });
      this.send(ws, {
        type: 'warning',
        message: `Entity ${entityId} was persisted but its versioning record failed: ${message}`,
        entityId,
      });
    }

    this.send(ws, {
      type: 'ack',
      requestId,
      entityType,
      entityId,
      success: true,
    });
  }

  private sendWriteFailure(
    ws: WebSocket,
    context: ConnectionContext,
    entityType: 'event' | 'arc' | 'relationship',
    error: unknown,
    requestId: string | undefined
  ): void {
    const message = error instanceof Error ? error.message : 'Unknown write error';
    this.logger.warn('Stream write failed', {
      sessionId: context.session.id,
      entityType,
      error: message,
    });
    this.send(ws, {
      type: 'ack',
      requestId,
      entityType,
      entityId: null,
      success: false,
      code: 'WRITE_FAILED',
      error: message,
    });
  }

  private send(ws: WebSocket, message: ServerMessage): void {
    if (ws.readyState !== WebSocket.OPEN) {
      return;
    }
    if (this.isOverBuffered(ws)) {
      // The frame is DROPPED rather than queued: this refusal is the bound.
      // Queueing it would be exactly the unbounded growth this exists to stop,
      // and a client this far behind cannot be brought up to date by sending
      // it more, so the socket is closed instead.
      this.closeForBackpressure(ws);
      return;
    }
    ws.send(JSON.stringify(message));
  }

  /**
   * Whether the socket is holding more unsent data than it is allowed to.
   *
   * `bufferedAmount` is `ws`'s own count of the bytes handed to it that are
   * still inside the sender or the socket -- i.e. bytes the client has NOT
   * consumed. It is the quantity the outbound bound is about.
   */
  private isOverBuffered(ws: WebSocket): boolean {
    return ws.bufferedAmount >= this.maxBufferedBytes;
  }

  /**
   * Drop a socket that is over the outbound limit, saying why.
   *
   * Idempotent per socket: the first refusal logs and closes, every later one
   * (there is one per dropped frame) is a no-op, so a burst of refusals cannot
   * log a storm or close a socket twice.
   */
  private closeForBackpressure(ws: WebSocket): void {
    const bufferedAmount = ws.bufferedAmount;
    if (this.backpressuredSockets.has(ws)) {
      return;
    }
    this.backpressuredSockets.add(ws);
    this.logger.warn('Stream socket exceeded the outbound buffer limit; closing it', {
      bufferedAmount,
      maxBufferedBytes: this.maxBufferedBytes,
    });
    try {
      ws.close(STREAM_BACKPRESSURE_CLOSE_CODE, 'backpressure');
    } catch {
      ws.terminate();
    }
  }

  /**
   * Send a final frame and close only once it has been handed to the socket, so
   * a client always learns WHY it is being dropped before the connection goes.
   * A socket that is over the outbound limit is closed without the frame: the
   * reason would be queued behind everything else it is already not reading.
   */
  private sendThenClose(ws: WebSocket, message: ServerMessage, reason: string): void {
    if (ws.readyState !== WebSocket.OPEN) {
      return;
    }
    if (this.isOverBuffered(ws)) {
      this.closeForBackpressure(ws);
      return;
    }
    try {
      ws.send(JSON.stringify(message), () => {
        try {
          ws.close(1000, reason);
        } catch {
          ws.terminate();
        }
      });
    } catch {
      ws.terminate();
    }
  }

  /** Log without ever letting a logging failure escape an event handler. */
  private safeLog(level: 'warn' | 'error', message: string, meta: Record<string, unknown>): void {
    try {
      this.logger[level](message, meta);
    } catch {
      // Logging must never be the reason a socket error becomes fatal.
    }
  }

  /**
   * Refuse all live sockets and stop the WebSocket server.
   *
   * `terminate` is used so a peer that ignores the close frame cannot hold the
   * process open during shutdown; the HTTP server's own `close()` then resolves.
   * Sessions are dropped explicitly so a concurrent-limit check cannot see a
   * stale slot after shutdown.
   */
  close(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    for (const client of this.wss.clients) {
      try {
        client.terminate();
      } catch {
        // Already gone; nothing to do.
      }
    }
    this.stopFeed?.();
    this.stopFeed = undefined;
    this.feedSessions.clear();
    this.sessionManager.closeAll();
    this.sockets.clear();
    this.inFlightWrites.clear();

    return new Promise((resolve) => {
      this.wss.close(() => resolve());
    });
  }

  /** Stop listening for upgrades on the attached HTTP server. */
  detach(): void {
    if (this.attachedServer && this.upgradeListener) {
      // Only this handler's listener is removed: another listener on the same
      // server (a metrics tap, another endpoint) must survive this handler.
      this.attachedServer.removeListener('upgrade', this.upgradeListener);
    }
    this.attachedServer = undefined;
    this.upgradeListener = undefined;
  }
}

/**
 * A reason `ws` would refuse to complete a handshake after the HTTP server has
 * already handed us the socket.
 */
interface UpgradeProblem {
  status: number;
  statusText: string;
  message: string;
}

/**
 * Mirror of the request checks `ws` performs inside `handleUpgrade`.
 *
 * `ws` refuses these by returning without calling its callback, so the socket
 * would keep whatever was reserved for it. The accepted key shape and versions
 * are copied from `ws` (base64 of 16 bytes; protocols 13 and 8) rather than
 * invented here: accepting less than `ws` would break working clients, and
 * accepting more would reserve a slot for a handshake that never completes.
 * The body is used only for a diagnostics message.
 */
function validateUpgradeRequest(req: IncomingMessage): UpgradeProblem | undefined {
  if (req.method !== 'GET') {
    return {
      status: 405,
      statusText: 'Method Not Allowed',
      message: 'Invalid HTTP method for a WebSocket upgrade',
    };
  }

  const upgrade = req.headers.upgrade;
  if (typeof upgrade !== 'string' || upgrade.toLowerCase() !== 'websocket') {
    return {
      status: 400,
      statusText: 'Bad Request',
      message: 'Invalid Upgrade header',
    };
  }

  const key = req.headers['sec-websocket-key'];
  if (typeof key !== 'string' || !SEC_WEBSOCKET_KEY_PATTERN.test(key)) {
    return {
      status: 400,
      statusText: 'Bad Request',
      message: 'Missing or invalid Sec-WebSocket-Key header',
    };
  }

  const version = req.headers['sec-websocket-version'];
  if (version !== '13' && version !== '8') {
    return {
      status: 400,
      statusText: 'Bad Request',
      message: 'Missing or invalid Sec-WebSocket-Version header',
    };
  }

  return undefined;
}

/** Extract the pathname of the upgrade request. */
function getRequestPath(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? '/', 'http://localhost').pathname;
  } catch {
    return req.url ?? '/';
  }
}

/** Extract the `token` query parameter, or `undefined` if absent. */
function getRequestToken(req: IncomingMessage): string | undefined {
  try {
    const value = new URL(req.url ?? '/', 'http://localhost').searchParams.get('token');
    return value ?? undefined;
  } catch {
    return undefined;
  }
}

/** Write an HTTP response for a refused upgrade and close the socket. */
function sendUpgradeRejection(socket: Duplex, rejection: Rejection, path: string): void {
  if (socket.destroyed || !socket.writable) {
    socket.destroy();
    return;
  }
  // The envelope every HTTP error has (#116); it was a flat `{ error, code }`.
  const body = JSON.stringify(errorBody({ path }, rejection.code, rejection.message));
  const response =
    `HTTP/1.1 ${rejection.status} ${rejection.statusText}\r\n` +
    'Content-Type: application/json\r\n' +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    'Connection: close\r\n' +
    '\r\n' +
    body;

  try {
    socket.end(response, () => {
      socket.destroy();
    });
  } catch {
    socket.destroy();
  }
}

/** Convert a `ws` raw frame into a UTF-8 string. */
function rawDataToString(raw: RawData): string {
  if (typeof raw === 'string') {
    return raw;
  }
  if (Buffer.isBuffer(raw)) {
    return raw.toString('utf8');
  }
  if (Array.isArray(raw)) {
    return Buffer.concat(raw).toString('utf8');
  }
  return Buffer.from(raw).toString('utf8');
}

type Converted<T> = { ok: true; value: T } | { ok: false; error: string };

async function toCreateEventRequest(
  data: Record<string, unknown>,
  calendarOf: () => Promise<WorldCalendarSet | undefined>
): Promise<Converted<CreateEventRequest>> {
  const description = readNonEmptyString(data, 'description');
  const actor = readNonEmptyString(data, 'actor');
  const target = readNonEmptyString(data, 'target');

  if (!description || !actor || !target || data.timestamp === undefined) {
    const missing = [
      ...(!description ? ['description'] : []),
      ...(!actor ? ['actor'] : []),
      ...(!target ? ['target'] : []),
      ...(data.timestamp === undefined ? ['timestamp'] : []),
    ];
    return { ok: false, error: `Missing required fields: ${missing.join(', ')}` };
  }

  const overLimit = overTextLimits(data, ['description', 'actor', 'target']);
  if (overLimit.length > 0) {
    return { ok: false, error: overLimit.join('; ') };
  }

  // Read as POST /api/events reads it: the world's notation, ISO 8601, a year
  // first without a world; a month's or a year's precision recorded.
  const time = await readMessageTime(data.timestamp, 'timestamp', calendarOf, 'start');
  if (!time.ok) {
    return { ok: false, error: time.error };
  }

  const badMetadata = metadataProblem(data.metadata) ?? confidenceProblem(data);
  if (badMetadata) {
    return { ok: false, error: badMetadata };
  }

  const value: CreateEventRequest = { description, actor, target, timestamp: time.value.date };
  const metadata = newDateMetadata(isRecord(data.metadata) ? data.metadata : undefined, undefined, {
    precision: time.value.precision ?? 'day',
    calendar: time.value.calendar,
  });
  if (Object.keys(metadata).length > 0 || isRecord(data.metadata)) {
    value.metadata = metadata;
  }
  return { ok: true, value };
}

async function toCreateArcRequest(
  data: Record<string, unknown>,
  calendarOf: () => Promise<WorldCalendarSet | undefined>
): Promise<Converted<Omit<CreateArcRequest, 'level'> & { level?: number }>> {
  const name = readNonEmptyString(data, 'name');
  // A level is optional, as at POST /api/arcs: without one the hierarchy puts
  // the arc one below its parent, or at the top (#86). One given must be a number.
  const level = data.level;
  if (level !== undefined && level !== null && (typeof level !== 'number' || !Number.isInteger(level) || level < 0)) {
    return { ok: false, error: 'level must be a whole number, 0 or more' };
  }

  if (!name || data.start_time === undefined || data.end_time === undefined) {
    const missing = [
      ...(!name ? ['name'] : []),
      ...(data.start_time === undefined ? ['start_time'] : []),
      ...(data.end_time === undefined ? ['end_time'] : []),
    ];
    return { ok: false, error: `Missing required fields: ${missing.join(', ')}` };
  }

  const overLimit = overTextLimits(data, ['name', 'description']);
  if (overLimit.length > 0) {
    return { ok: false, error: overLimit.join('; ') };
  }

  const badConfidence = confidenceProblem(data);
  if (badConfidence) {
    return { ok: false, error: badConfidence };
  }

  // As POST /api/arcs reads them: an end without a time is the last moment it names.
  const start = await readMessageTime(data.start_time, 'start_time', calendarOf, 'start');
  const end = await readMessageTime(data.end_time, 'end_time', calendarOf, 'end');
  if (!start.ok || !end.ok) {
    return { ok: false, error: !start.ok ? start.error : (end as { error: string }).error };
  }

  const value: Omit<CreateArcRequest, 'level'> & { level?: number } = {
    name,
    start_time: start.value.date,
    end_time: end.value.date,
    ...(typeof level === 'number' ? { level } : {}),
  };
  if (typeof data.description === 'string') {
    value.description = data.description;
  }
  if (isRecord(data.metadata)) {
    value.metadata = data.metadata;
  }
  // A parent named as `parent_arc_id` is recorded where the CLI records one.
  if (typeof data.parent_arc_id === 'string' && data.parent_arc_id !== '') {
    value.metadata = { ...(value.metadata ?? {}), parentArcId: data.parent_arc_id };
  }
  return { ok: true, value };
}

interface StreamCausalRelationshipInput {
  causeEventId: string;
  effectEventId: string;
  weight: number;
  confidence: number;
  evidence: string;
  relationshipType: CausalRelationshipType;
}

function toCreateCausalRelationshipInput(data: Record<string, unknown>): Converted<StreamCausalRelationshipInput> {
  const causeEventId = readNonEmptyString(data, 'cause_event_id') ?? readNonEmptyString(data, 'causeEventId');
  const effectEventId = readNonEmptyString(data, 'effect_event_id') ?? readNonEmptyString(data, 'effectEventId');
  const weight = data.weight ?? 0.5;
  const confidence = data.confidence ?? 0.8;
  if (!isScore(weight) || !isScore(confidence)) {
    return { ok: false, error: `${isScore(weight) ? 'confidence' : 'weight'} must be a number between 0 and 1` };
  }
  // Required, as at every door: `reasoning` is accepted as an older name for it.
  const evidence = readLinkEvidence(data.evidence) ?? readLinkEvidence(data.reasoning);
  // An unknown type is refused, as at POST /api/causal/link (#86), not stored as `direct`.
  const relationshipType = readLinkType(data.relationship_type);
  if (relationshipType === undefined) {
    return { ok: false, error: LINK_TYPE_MESSAGE };
  }
  const overLimit = overTextLimits(data, ['evidence']);
  if (overLimit.length > 0) {
    return { ok: false, error: overLimit.join('; ') };
  }

  if (!causeEventId || !effectEventId) {
    const missing = [...(!causeEventId ? ['cause_event_id'] : []), ...(!effectEventId ? ['effect_event_id'] : [])];
    return { ok: false, error: `Missing required fields: ${missing.join(', ')}` };
  }
  if (evidence === undefined) {
    return { ok: false, error: LINK_EVIDENCE_REQUIRED };
  }

  return {
    ok: true,
    value: {
      causeEventId,
      effectEventId,
      weight,
      confidence,
      evidence,
      relationshipType,
    },
  };
}

/**
 * A date a message gives, read as the HTTP routes read it (`readRequestTime`):
 * a Date, epoch milliseconds, the world's notation, ISO 8601, or year-first
 * text without a world. What names no instant is refused, saying why.
 */
async function readMessageTime(
  value: unknown,
  field: string,
  calendarOf: () => Promise<WorldCalendarSet | undefined>,
  edge: 'start' | 'end'
): Promise<Converted<RequestTime>> {
  if (value instanceof Date || typeof value === 'number') {
    const date = toInstant(value as Date | number);
    return Number.isNaN(date.getTime()) ? { ok: false, error: `Invalid ${field}` } : { ok: true, value: { date } };
  }
  if (typeof value !== 'string' && !isRecord(value)) return { ok: false, error: `Invalid ${field}` };
  try {
    const read = await readRequestTime(value, field, calendarOf, edge);
    return Number.isNaN(read.date.getTime()) ? { ok: false, error: `Invalid ${field}` } : { ok: true, value: read };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : `Invalid ${field}` };
  }
}
