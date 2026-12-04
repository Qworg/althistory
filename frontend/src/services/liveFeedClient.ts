/**
 * The browser's end of the live change feed.
 *
 * One socket to `/api/ws/stream`, opened with a read-only (`feed`) token, over
 * which the server pushes every committed change to the graphs this client
 * watches, whoever made it. This class owns the connection and nothing else:
 * what a change does to the screen is the caller's (`onChange`).
 *
 * What it keeps right:
 *
 *   - It watches the active graph and the graph list (`*`), and moves the
 *     first when the active graph changes, over the same socket.
 *   - It remembers, per channel, the last change it saw and the server epoch it
 *     saw it from. After a drop it reconnects (a new token each time: a token
 *     is single-use), resubscribes with that position, and the server replays
 *     what was missed, or says to refetch (`onResync`). The graph list cannot
 *     be replayed, so it is always refetched after a reconnect.
 *   - A graph watched for the first time (at start, or on switching to it) is
 *     refetched once the server confirms the subscription: the view read it
 *     while the token and the handshake were under way, and the server replays
 *     nothing to a subscriber that names no position, so a commit in that
 *     window would otherwise be missed until the data went stale.
 *   - A subscribe the server refuses for a reason that passes (the key's rate
 *     limit, too many channels held) is tried again after a delay, and the
 *     status is `reconnecting` until the server confirms it: the badge must
 *     not say "live" for a graph nothing arrives from.
 *   - It reconnects with a growing delay, and stops (status `error`) for a
 *     refusal that retrying cannot fix: a key that cannot read.
 *   - A key that may no longer read the open graph (its access was revoked,
 *     or the graph is gone) costs that graph only: the status is `revoked`, and
 *     the socket, or the next one, watches the graph list alone, from a token
 *     minted for the list (a token for the open graph would be refused).
 *   - It pings, so the server's idle timeout does not end a quiet session.
 */

import type { LiveChange, ServerStreamMessage, StreamTokenResponse, StreamErrorCode } from '@/types'

/**
 * `revoked`: connected, but the key may no longer read the open graph, so only
 * the graph list is watched.
 */
export type LiveFeedStatus = 'off' | 'connecting' | 'live' | 'reconnecting' | 'revoked' | 'error'

/** Why the open graph is no longer watched: the key lost it, or it is gone. */
export type RevokedReason = 'access' | 'missing'

/** The part of a browser `WebSocket` the client uses; a test supplies its own. */
export interface FeedSocket {
  readyState: number
  send(data: string): void
  close(): void
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: ((event?: unknown) => void) | null
  onerror: ((event?: unknown) => void) | null
}

export interface LiveFeedClientOptions {
  /**
   * Mints a feed token for the graph the socket is bound to, or, given
   * `GRAPH_LIST_CHANNEL`, for the graph list alone.
   */
  getToken(channel: string): Promise<StreamTokenResponse>
  /** The socket URL for a token. */
  urlFor(token: string): string
  createSocket?(url: string): FeedSocket
  onChange(change: LiveChange): void
  /** What the client holds for `graphId` (or `*`, the graph list) may be stale: refetch it. */
  onResync(graphId: string, reason: 'gap' | 'epoch' | 'reconnect' | 'subscribe'): void
  onStatus(status: LiveFeedStatus, detail?: string): void
  /**
   * Nothing more arrives for `graphId` (or `*`): the key may no longer read it
   * (`access`), or the graph is gone (`missing`). A graph whose token was
   * refused is reported only once the graph list's is granted: a key that can
   * read nothing has lost no graph.
   */
  onAccessRevoked?(graphId: string, reason: RevokedReason): void
  /** The server confirmed the open graph's (or the graph list's) subscription: it is watched (again). */
  onWatching?(graphId: string): void
  /** First reconnect delay; it doubles up to `maxDelayMs`. Defaults to 1s. */
  baseDelayMs?: number
  maxDelayMs?: number
  /** Milliseconds between pings. Defaults to 60s (the server's idle timeout is 5 minutes). */
  pingIntervalMs?: number
}

/** The channel for changes to the graph list. */
export const GRAPH_LIST_CHANNEL = '*'

const OPEN = 1

/**
 * Refusals of a subscribe that a later try can get past: a rate limit, a full
 * subscription table, or a graph whose record could not be read just then.
 */
const RETRYABLE_SUBSCRIBE_CODES: ReadonlySet<StreamErrorCode> = new Set(['RATE_LIMITED', 'SUBSCRIPTION_LIMIT', 'GRAPH_UNAVAILABLE'])

/** Refusals of one graph, not of the key: the socket keeps watching the graph list. */
const GRAPH_REFUSALS: ReadonlySet<StreamErrorCode> = new Set(['GRAPH_ACCESS_DENIED', 'GRAPH_NOT_FOUND'])

/** Codes that retrying cannot cure: the key is not allowed, or the graph is not there. */
const FATAL_CODES: ReadonlySet<StreamErrorCode> = new Set([
  'KEY_INVALID',
  'PERMISSION_DENIED',
  'GRAPH_ACCESS_DENIED',
  'GRAPH_NOT_FOUND',
])

export class LiveFeedClient {
  private readonly options: LiveFeedClientOptions
  private socket: FeedSocket | undefined
  private status: LiveFeedStatus = 'off'
  private graphId: string | null = null
  private running = false
  /** Counts starts, so a connection attempt that began before a stop and restart knows it is stale. */
  private run = 0
  /** A connection attempt (token request or handshake) is under way. */
  private connecting = false
  private attempt = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private pingTimer: ReturnType<typeof setInterval> | undefined
  /** The server process the positions below come from. */
  private epoch: string | undefined
  /** The last `seq` seen per channel. */
  private readonly cursors = new Map<string, number>()
  /** Channels the server has confirmed on the current socket. */
  private readonly confirmed = new Set<string>()
  /** Whether a socket has ever been live, so a later one knows it is resuming. */
  private hasBeenLive = false
  /** Whether the current socket resumes an earlier one. */
  private resumed = false
  /** Channels whose pending subscribe named a position, so the server replays them. */
  private readonly resuming = new Set<string>()
  /**
   * Channels whose replay is under way: the changes still owed, and the
   * position the server named once they are all in. The position is not taken
   * until then, or a drop part-way through would resume from beyond changes
   * that never arrived.
   */
  private readonly replaying = new Map<string, { remaining: number; seq: number }>()
  /**
   * The open graph, when the key may no longer read it (its channel was
   * revoked, or refused): it is not subscribed, a reconnect mints a token for
   * the graph list alone, and the status says `revoked`.
   */
  private revokedGraph: string | null = null
  /** Why the open graph's token was refused, to report once the graph list's token is granted. */
  private pendingReport: { graphId: string; reason: RevokedReason } | null = null
  /** The current socket's handshake succeeded. */
  private authenticated = false
  /** The graph list was refused or revoked on the current socket. */
  private listLost = false
  /** Channels whose subscribe was refused for a passing reason, and the timer that tries again. */
  private readonly refused = new Map<string, { attempts: number; timer: ReturnType<typeof setTimeout> | undefined }>()

  constructor(options: LiveFeedClientOptions) {
    this.options = options
  }

  get currentStatus(): LiveFeedStatus {
    return this.status
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.run += 1
    this.attempt = 0
    this.connectIfPossible()
  }

  stop(): void {
    this.running = false
    this.clearTimers()
    const socket = this.socket
    this.socket = undefined
    this.revokedGraph = null
    this.pendingReport = null
    this.authenticated = false
    this.listLost = false
    this.confirmed.clear()
    this.replaying.clear()
    this.clearRefused()
    this.connecting = false
    if (socket) {
      socket.onmessage = null
      socket.onclose = null
      socket.onerror = null
      try {
        socket.close()
      } catch {
        // Already gone.
      }
    }
    this.setStatus('off')
  }

  /** Watch this graph (and stop watching the last). Null watches only the graph list. */
  setGraph(graphId: string | null): void {
    if (graphId === this.graphId) return
    const previous = this.graphId
    this.graphId = graphId
    if (this.revokedGraph !== null) {
      // The graph that lost access is no longer the one watched.
      this.revokedGraph = null
      this.pendingReport = null
      // The graph list alone is watched: live once the server has let the socket
      // in, unless the list itself still waits on a retry.
      if (!graphId && this.socket && this.authenticated) this.setStatus(this.refused.size > 0 ? 'reconnecting' : 'live')
    }
    if (!this.running) return
    if (this.socket && this.socket.readyState === OPEN) {
      if (previous) this.unsubscribe(previous)
      if (graphId) this.subscribe(graphId)
      // A socket that had lost the graph list, and now its graph, watches nothing.
      else this.stopIfNothingWatched(this.socket, 'This key may not watch the graph list, and no graph is open, so nothing arrives')
    } else if (!this.socket && !this.connecting) {
      // Nothing was connectable until there was a graph, or the last try was refused.
      this.attempt = 0
      this.connectIfPossible()
    }
  }

  /** Reconnect now if the socket is down (the tab came back to the front). */
  nudge(): void {
    if (!this.running || this.socket || this.connecting) return
    this.attempt = 0
    this.clearReconnect()
    this.connectIfPossible()
  }

  // --- Connecting ------------------------------------------------------------

  private connectIfPossible(): void {
    if (!this.running || this.connecting || this.socket) return
    const graphId = this.graphId
    if (!graphId) {
      this.setStatus('off')
      return
    }
    void this.connect(graphId)
  }

  private async connect(graphId: string, graphRefusal?: string): Promise<void> {
    this.connecting = true
    const run = this.run
    // Stopped, or stopped and started again, while a token was being fetched.
    const stale = (): boolean => !this.running || run !== this.run
    // The key may no longer read the open graph: a token for it would be
    // refused, so the socket is for the graph list alone.
    const listOnly = this.revokedGraph === graphId
    this.setStatus(this.hasBeenLive || this.attempt > 0 ? 'reconnecting' : 'connecting')
    let token: StreamTokenResponse
    try {
      token = await this.options.getToken(listOnly ? GRAPH_LIST_CHANNEL : graphId)
    } catch (error) {
      if (stale()) return
      this.connecting = false
      const status = (error as { status?: number }).status
      const message = error instanceof Error ? error.message : 'The live feed was refused'
      if (this.graphId !== graphId) {
        // Another graph was opened while this one's token was asked for: connect for that one.
        this.connectIfPossible()
        return
      }
      if (!listOnly && (status === 403 || status === 404)) {
        // This graph is refused (or gone). The key may still read others, and
        // the graph list still needs watching: try a token for the list alone.
        this.revokedGraph = graphId
        // Reported once the list's token is granted: refused too, the key reads nothing.
        this.pendingReport = { graphId, reason: status === 404 ? 'missing' : 'access' }
        void this.connect(graphId, message)
        return
      }
      if (status === 401 || status === 403 || status === 404 || status === 400) {
        // The key is missing, refused, or cannot read: retrying only repeats it.
        this.pendingReport = null
        this.setStatus('error', graphRefusal ?? message)
        return
      }
      this.scheduleReconnect(error instanceof Error ? error.message : undefined)
      return
    }
    if (stale()) return
    const report = this.pendingReport
    this.pendingReport = null
    if (listOnly && report && report.graphId === this.revokedGraph) this.options.onAccessRevoked?.(report.graphId, report.reason)

    let socket: FeedSocket
    try {
      socket = (this.options.createSocket ?? ((url) => new WebSocket(url) as unknown as FeedSocket))(
        this.options.urlFor(token.token)
      )
    } catch (error) {
      this.connecting = false
      this.scheduleReconnect(error instanceof Error ? error.message : undefined)
      return
    }
    this.socket = socket
    this.authenticated = false
    this.listLost = false
    socket.onmessage = (event) => this.onMessage(socket, event.data)
    socket.onerror = () => {
      // `close` follows; it decides what happens next.
    }
    socket.onclose = () => this.onClosed(socket)
  }

  private onClosed(socket: FeedSocket): void {
    if (this.socket !== socket) return
    this.socket = undefined
    this.connecting = false
    this.authenticated = false
    this.confirmed.clear()
    this.replaying.clear()
    this.clearRefused()
    this.clearPing()
    if (!this.running) return
    // `revoked` reconnects: the graph list still needs watching.
    if (this.status === 'error') return
    this.scheduleReconnect()
  }

  private scheduleReconnect(detail?: string): void {
    if (!this.running) return
    const base = this.options.baseDelayMs ?? 1000
    const max = this.options.maxDelayMs ?? 30000
    const delay = Math.min(max, base * 2 ** this.attempt)
    this.attempt += 1
    this.setStatus('reconnecting', detail)
    this.clearReconnect()
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      this.connectIfPossible()
    }, delay)
  }

  // --- Messages ---------------------------------------------------------------

  private onMessage(socket: FeedSocket, raw: unknown): void {
    if (this.socket !== socket || typeof raw !== 'string') return
    let message: ServerStreamMessage
    try {
      message = JSON.parse(raw) as ServerStreamMessage
    } catch {
      return
    }
    switch (message.type) {
      case 'auth_result':
        if (!message.success) {
          this.setStatus('error', message.error ?? 'The live feed was refused')
          this.closeFor(socket)
          return
        }
        this.connecting = false
        this.attempt = 0
        this.authenticated = true
        if (this.isRevoked()) this.setStatus('revoked')
        else this.setStatus('live')
        this.startPing(socket)
        this.subscribeAll()
        return
      case 'subscribed':
        this.onSubscribed(message.graphId, message.epoch, message.seq, message.replayed, message.resync)
        return
      case 'unsubscribed':
        this.confirmed.delete(message.graphId)
        this.replaying.delete(message.graphId)
        if (message.reason === 'access_revoked') {
          // Nothing more arrives for the open graph: the badge must not say 'live'.
          if (message.graphId === this.graphId) {
            this.revokedGraph = message.graphId
            this.setStatus('revoked')
          }
          if (message.graphId === GRAPH_LIST_CHANNEL) this.listLost = true
          this.options.onAccessRevoked?.(message.graphId, 'access')
          this.stopIfNothingWatched(socket, 'This key may no longer read this graph or the graph list, so nothing more arrives')
        }
        return
      case 'change':
        // A position is kept only for a channel watched directly. The graph
        // list also carries the whole-graph changes of graphs this tab does not
        // watch; remembering those would make a later switch to one of them
        // resume from a position it never read up to, and replay old changes
        // as if they were new.
        if (message.graphId === this.graphId) {
          this.cursors.set(message.graphId, Math.max(this.cursors.get(message.graphId) ?? 0, message.seq))
          this.countReplayed(message.graphId)
        }
        this.options.onChange(message)
        return
      case 'error':
        if (FATAL_CODES.has(message.code)) {
          // A refusal that names a channel is about that channel. One the tab
          // has left changes nothing; one for the graph list (a key that may
          // watch a graph but not list them) costs only the list. A key the
          // server calls invalid is invalid for every channel.
          if (message.code !== 'KEY_INVALID' && message.graphId !== undefined && message.graphId !== this.graphId) {
            if (message.graphId === GRAPH_LIST_CHANNEL) {
              this.listLost = true
              this.clearRefusal(message.graphId)
              // A socket that watched only the list now watches nothing.
              this.stopIfNothingWatched(socket, message.message)
            }
            return
          }
          if (message.graphId !== undefined && message.graphId === this.graphId && GRAPH_REFUSALS.has(message.code)) {
            // The open graph is refused, not the key: the socket keeps the graph list.
            // Marked revoked (and said so) first, so the cleared retry cannot say 'live' in between.
            this.revokedGraph = message.graphId
            this.setStatus('revoked', message.message)
            this.clearRefusal(message.graphId)
            this.options.onAccessRevoked?.(message.graphId, message.code === 'GRAPH_NOT_FOUND' ? 'missing' : 'access')
            this.stopIfNothingWatched(socket, message.message)
            return
          }
          this.setStatus('error', message.message)
          this.closeFor(socket)
        } else if (message.graphId !== undefined && RETRYABLE_SUBSCRIBE_CODES.has(message.code)) {
          this.onSubscribeRefused(message.graphId, message.retryAfter, message.message)
        }
        return
      default:
        return
    }
  }

  private onSubscribed(
    channel: string,
    epoch: string,
    seq: number,
    replayed: number,
    resync: 'gap' | 'epoch' | undefined
  ): void {
    // A different process: its numbers mean nothing against the ones held.
    if (this.epoch !== undefined && this.epoch !== epoch) this.cursors.clear()
    this.epoch = epoch
    this.replaying.delete(channel)
    if (!resync && replayed > 0 && channel !== GRAPH_LIST_CHANNEL) {
      // The changes follow this message. The position moves with them, and
      // reaches `seq` only when the last is in: a drop before then resumes
      // from the last one handled, not from beyond the ones that never came.
      this.replaying.set(channel, { remaining: replayed, seq })
    } else {
      this.cursors.set(channel, Math.max(this.cursors.get(channel) ?? 0, seq))
    }
    this.confirmed.add(channel)
    if (this.status === 'revoked' && channel === this.graphId && this.socket) {
      // A graph watched again after the one that lost access (or access came back).
      this.revokedGraph = null
      this.setStatus('live')
    }
    if (channel === this.graphId || channel === GRAPH_LIST_CHANNEL) this.options.onWatching?.(channel)
    this.clearRefusal(channel)
    const resumedChannel = this.resuming.delete(channel)
    if (resync) {
      this.options.onResync(channel, resync)
    } else if (channel !== GRAPH_LIST_CHANNEL && !resumedChannel) {
      // Nothing was replayed, so what was committed between the view's reads
      // and this registration reaches no one: read it again. Everything after
      // this point arrives on the feed.
      this.options.onResync(channel, 'subscribe')
    } else if (channel === GRAPH_LIST_CHANNEL && this.resumed) {
      // The graph list is never replayed: after a reconnect it is read again.
      this.options.onResync(channel, 'reconnect')
    }
  }

  /** A replayed change for `channel` arrived: once the last is in, the position is the server's. */
  private countReplayed(channel: string): void {
    const pending = this.replaying.get(channel)
    if (!pending) return
    pending.remaining -= 1
    if (pending.remaining > 0) return
    this.replaying.delete(channel)
    this.cursors.set(channel, Math.max(this.cursors.get(channel) ?? 0, pending.seq))
  }

  private subscribeAll(): void {
    // Whether this socket resumes an earlier one, as opposed to being the first.
    this.resumed = this.hasBeenLive
    this.hasBeenLive = true
    if (this.graphId && !this.isRevoked()) this.subscribe(this.graphId)
    this.subscribe(GRAPH_LIST_CHANNEL)
  }

  /**
   * Neither the open graph nor the graph list is watched any more: end the
   * socket, and say so, rather than hold it open with the badge saying the
   * list is still watched.
   */
  private stopIfNothingWatched(socket: FeedSocket, detail: string): void {
    const graphWatched = this.graphId !== null && !this.isRevoked()
    if (graphWatched || !this.listLost) return
    this.setStatus('error', detail)
    this.closeFor(socket)
  }

  /** The open graph is one the key may no longer read. */
  private isRevoked(): boolean {
    return this.revokedGraph !== null && this.revokedGraph === this.graphId
  }

  private subscribe(channel: string): void {
    const socket = this.socket
    if (!socket || socket.readyState !== OPEN) return
    const since = this.cursors.get(channel)
    const resuming = since !== undefined && this.epoch !== undefined && channel !== GRAPH_LIST_CHANNEL
    if (resuming) this.resuming.add(channel)
    else this.resuming.delete(channel)
    socket.send(
      JSON.stringify({
        type: 'subscribe',
        graphId: channel,
        ...(resuming ? { epoch: this.epoch, since } : {}),
      })
    )
  }

  /**
   * The server will not watch `channel` for now. If the channel is one this
   * client still wants, ask again after the delay the server named, or a
   * growing one, and say that the feed is not whole in the meantime.
   */
  private onSubscribeRefused(channel: string, retryAfterSeconds: number | undefined, detail: string): void {
    const wanted = channel === this.graphId || channel === GRAPH_LIST_CHANNEL
    if (!wanted || !this.running || this.confirmed.has(channel)) return
    const held = this.refused.get(channel)
    if (held?.timer !== undefined) clearTimeout(held.timer)
    const attempts = (held?.attempts ?? 0) + 1
    const base = this.options.baseDelayMs ?? 1000
    const max = this.options.maxDelayMs ?? 30000
    const backoff = Math.min(max, base * 2 ** (attempts - 1))
    const delay = Math.max(backoff, retryAfterSeconds !== undefined ? retryAfterSeconds * 1000 : 0)
    const timer = setTimeout(() => {
      const entry = this.refused.get(channel)
      if (entry) entry.timer = undefined
      if (this.socket && this.socket.readyState === OPEN && (channel === this.graphId || channel === GRAPH_LIST_CHANNEL)) {
        this.subscribe(channel)
      }
    }, delay)
    this.refused.set(channel, { attempts, timer })
    this.setStatus('reconnecting', detail)
  }

  /** `channel` is confirmed (or dropped): it no longer waits on a retry. */
  private clearRefusal(channel: string): void {
    const held = this.refused.get(channel)
    if (!held) return
    if (held.timer !== undefined) clearTimeout(held.timer)
    this.refused.delete(channel)
    if (this.refused.size === 0 && this.status === 'reconnecting' && this.socket) {
      if (this.isRevoked()) this.setStatus('revoked')
      else this.setStatus('live')
    }
  }

  private clearRefused(): void {
    for (const held of this.refused.values()) if (held.timer !== undefined) clearTimeout(held.timer)
    this.refused.clear()
  }

  private unsubscribe(channel: string): void {
    const socket = this.socket
    this.clearRefusal(channel)
    this.confirmed.delete(channel)
    this.cursors.delete(channel)
    this.replaying.delete(channel)
    this.resuming.delete(channel)
    if (!socket || socket.readyState !== OPEN) return
    socket.send(JSON.stringify({ type: 'unsubscribe', graphId: channel }))
  }

  // --- Housekeeping -----------------------------------------------------------

  private startPing(socket: FeedSocket): void {
    this.clearPing()
    this.pingTimer = setInterval(() => {
      if (this.socket === socket && socket.readyState === OPEN) {
        try {
          socket.send(JSON.stringify({ type: 'ping' }))
        } catch {
          // The close that follows handles it.
        }
      }
    }, this.options.pingIntervalMs ?? 60000)
  }

  private closeFor(socket: FeedSocket): void {
    if (this.socket !== socket) return
    this.socket = undefined
    this.connecting = false
    this.authenticated = false
    this.confirmed.clear()
    this.replaying.clear()
    this.clearRefused()
    this.clearPing()
    socket.onmessage = null
    socket.onclose = null
    try {
      socket.close()
    } catch {
      // Already gone.
    }
  }

  private setStatus(status: LiveFeedStatus, detail?: string): void {
    if (this.status === status && detail === undefined) return
    this.status = status
    this.options.onStatus(status, detail)
  }

  private clearPing(): void {
    if (this.pingTimer !== undefined) clearInterval(this.pingTimer)
    this.pingTimer = undefined
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
  }

  private clearTimers(): void {
    this.clearPing()
    this.clearReconnect()
  }
}
