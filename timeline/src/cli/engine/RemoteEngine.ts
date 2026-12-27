import { comparable, unreadableField } from './unreadable';
import { mergeGraphs, type MergeOptions, type MergeOutcome } from './mergeGraphs';
import type { MergeGraphRequest, MergeResult, UnreadableRecord } from '../../models/Graph';
import { assertSafeGraphId } from '@/utils/GraphContextStore';
import { randomUUID } from 'crypto';
import axios, { AxiosInstance } from 'axios';
import { describeUnread } from '@/services/ingestion/unread';
import type { ExtractionResult } from '@/services/ingestion/types';
import { LINK_EVIDENCE_REQUIRED, readLinkEvidence } from '@/utils/linkEvidence';
import {
  MAX_AXIS_MS,
  MIN_AXIS_MS,
  datePrecisionMetadata,
  isoOfAxisTime,
  storedCalendarSet,
  toInstant,
} from '@althistory/calendar';
import type { CalendarInput, GraphStorage } from '../../models/Graph';
import { needsCalendar, precisionMetadata, readAgentTimestamp, withNewDatePrecision } from '../utils/timestamps';
import { IEngine, type GenerationRunHooks } from './IEngine';
import {
  HealthInfo,
  GraphSummaryDto,
  CalendarChangeDto,
  CalendarChangeOptions,
  EventDto,
  ArcDto,
  CausalRelationshipDto,
  IngestTextOptions,
  IngestUrlOptions,
  IngestWikidataOptions,
  IngestResultDto,
  GenerateTimelineOptions,
  GenerateBranchOptions,
  GenerateExpandOptions,
  GenerateSimulateOptions,
  GenerationResultDto,
  ValidationReportDto,
  ExportFormat,
  ExportResultDto,
  ImportResultDto,
  VersionDto,
  IngestionJobDto,
  IngestionReviewDto,
  ApproveIngestionOptions,
} from '../types';
import { parseVersionArgument } from '../utils/argumentChecks';
import { type CausalPathsResult, findPaths } from '../utils/causalPaths';
import { checkImportShape } from '../utils/importShape';
import {
  ConnectionErrorCLI,
  AuthErrorCLI,
  NotFoundErrorCLI,
  ValidationErrorCLI,
  CLIError,
  ExitCode,
} from '../utils/exitCodes';
import { toGenerationResultDto } from './simulationMapper';
import { GraphValidator, CrossGraphLookup, ScopedGraphServices, isNotFoundError } from '../validation/GraphValidator';
import { exportResult } from '../export/GraphExporter';
import { isWikipediaUrl } from '@/services/ingestion/WebDocumentExtractor';
import { readDocumentArgument } from '../utils/userPath';
import { importRefusal } from '../export/importRefusal';
import { DEFAULT_STALE_JOB_THRESHOLD_MS } from '@/services/ImportService';
import { Event } from '@/models/Event';
import { Arc } from '@/models/Arc';
import { CausalRelationship, CausalRelationshipType } from '@/models/relationships';
import type { SimulationResult } from '@/services/SimulationService';

/** How long an extraction may take: the daemon reads pages and asks a model before it answers. */
const INGEST_TIMEOUT_MS = 300_000;
/** How long a simulation or an approval may take: the daemon writes as it goes before it answers. */
const WRITE_TIMEOUT_MS = 120_000;
/** How long a merge, its preview or a branch may take. The daemon has a limit of its own for each, and says when it is reached. */
const WHOLE_GRAPH_REQUEST_TIMEOUT_MS = 600_000;

/**
 * The header the daemon reads to scope a request to one graph.
 *
 * The daemon's `resolveGraphContext` middleware reads this header and nothing
 * else: a graph id in the body or the query string is ignored, and the request
 * is served against the *active* graph instead. Every request that names a
 * graph therefore has to send it here.
 */
export /** How long the export download may take: a large graph is a large file. */
const DOWNLOAD_TIMEOUT_MS = 120000;

/** Request options that leave a response body as the text the daemon sent. */
const AS_TEXT = { responseType: 'text' as const, transformResponse: [(data: unknown) => data] };

/** JSON text read as a value, or the text itself when it is not JSON. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

const GRAPH_ID_HEADER = 'X-Graph-Id';

/** Tells the app what kind of client is writing, so a watcher can say who changed what. */
const CLIENT_KIND_HEADER = 'X-Althistory-Client';

/** How often a running generation job is read: quickly at first, then less often. */
const POLL_START_MS = 400;
const POLL_MAX_MS = 2000;
/** Consecutive failed reads of a job before the wait is given up. */
const POLL_MAX_FAILURES = 5;
/** How long a cancelled run is waited for, to say what it left. */
const SETTLE_MS = 10_000;

/** How long a generation may run before the engine cancels it. */
const DEFAULT_GENERATION_TIMEOUT_MS = 30 * 60 * 1000;

/** The app's description of a generation job (`GET /api/generate/jobs/:id`), as far as the engine reads it. */
interface GenerationJobPayload {
  id: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  progress: number;
  phase?: string;
  message?: string;
  /** A cancelled job whose run has not stopped yet: what it leaves is not final. */
  unwinding?: boolean;
  graphId?: string;
  source?: string;
  error?: string;
  written?: { events?: number; arcs?: number; relationships?: number };
  result?: GenerationResultDto;
}

/** " (3 events, 1 arc and 2 links stay in graph g)", for a job that stopped part way. */
function describeWrittenSoFar(job: GenerationJobPayload): string {
  const written = job.written;
  const total = (written?.events ?? 0) + (written?.arcs ?? 0) + (written?.relationships ?? 0);
  if (!written || total === 0) return '';
  const part = (n: number | undefined, noun: string): string => `${n ?? 0} ${noun}${n === 1 ? '' : 's'}`;
  const where = job.graphId ? ` in graph ${job.graphId}` : '';
  return `; ${part(written.events, 'event')}, ${part(written.arcs, 'arc')} and ${part(written.relationships, 'link')} stay${where}`;
}

/** `ALTHISTORY_GENERATION_TIMEOUT_MS`, when it is a positive whole number of milliseconds. */
function generationTimeoutFromEnv(): number {
  const raw = process.env.ALTHISTORY_GENERATION_TIMEOUT_MS;
  const parsed = raw !== undefined && /^\d+$/.test(raw.trim()) ? Number.parseInt(raw.trim(), 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_GENERATION_TIMEOUT_MS;
}

export interface RemoteEngineOptions {
  /** What kind of client this is, for the app's live change feed. Defaults to `cli`. */
  client?: 'cli' | 'mcp';
  /** How long a generation may run before it is cancelled. Defaults to 30 minutes. */
  generationTimeoutMs?: number;
  /** Waits between reads of a job; a test seam. */
  sleep?: (ms: number) => Promise<void>;
}

/** Page size for the list routes, which are paginated. */
const PAGE_LIMIT = 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The shapes a daemon payload can take once the envelope is removed. */
export type ApiPayload = Record<string, unknown> | unknown[];

/**
 * Unwrap the `{ success, data }` envelope the API answers with.
 *
 * A body that is not an envelope (the export document, the health check) is
 * returned unchanged; a body that is neither an object nor an array is
 * reported as an empty object, so a caller never has to narrow it again.
 */
function unwrap(body: unknown): ApiPayload {
  const payload = isRecord(body) && typeof body.success === 'boolean' && 'data' in body ? body.data : body;
  if (Array.isArray(payload)) return payload;
  if (isRecord(payload)) return payload;
  return {};
}

/** What the daemon says of an edit it made (`warnings` beside `data`), as a field of the entity. */
function editWarnings(body: unknown): { warnings?: string[] } {
  const said = isRecord(body) && Array.isArray(body.warnings) ? body.warnings : [];
  const warnings = said.filter((warning): warning is string => typeof warning === 'string');
  return warnings.length > 0 ? { warnings } : {};
}

function readString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

/** The relationship type the daemon accepts, narrowed from untrusted input. */
function readRelationshipType(value: unknown): CausalRelationshipType {
  return value === 'indirect' || value === 'contributory' || value === 'direct' ? value : 'direct';
}

export class RemoteEngine implements IEngine {
  readonly mode = 'remote' as const;
  private client: AxiosInstance;
  private baseUrl: string;

  /** Whether requests carry a key, so a 401 can say what to do. */
  private readonly sentApiKey: boolean;
  private readonly generationTimeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(baseUrl: string = 'http://localhost:3000', apiKey?: string, options: RemoteEngineOptions = {}) {
    this.sentApiKey = Boolean(apiKey);
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.generationTimeoutMs = options.generationTimeoutMs ?? generationTimeoutFromEnv();
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      [CLIENT_KIND_HEADER]: options.client ?? 'cli',
    };
    if (apiKey) {
      headers['X-API-Key'] = apiKey;
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    this.client = axios.create({
      baseURL: this.baseUrl,
      headers,
      timeout: 10000,
    });
  }

  /**
   * The headers that scope a request to one graph.
   *
   * An empty object means "no graph named": the daemon then serves the active
   * graph, which is what the graph-management routes (list, create) want.
   */
  private graphHeaders(graphId?: string): Record<string, string> {
    return graphId ? { [GRAPH_ID_HEADER]: graphId } : {};
  }

  /** The error `handleError` throws for `error`. */
  private failureOf(error: unknown, context: string): Error {
    try {
      return this.handleError(error, context);
    } catch (failure) {
      return failure instanceof Error ? failure : new Error(String(failure));
    }
  }

  private handleError(error: unknown, context: string): never {
    if (axios.isAxiosError(error)) {
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOTFOUND') {
        throw new ConnectionErrorCLI(`Cannot connect to Althistory daemon at ${this.baseUrl} (${error.message})`);
      }
      if (!error.response && (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT')) {
        throw new CLIError(
          `The daemon did not answer in time while ${context}. It may still be working: check the result before trying again`,
          ExitCode.GENERAL_ERROR,
          'NO_ANSWER'
        );
      }
      const status = error.response?.status;
      // A request made with AS_TEXT has its error body as text too.
      const body = typeof error.response?.data === 'string' ? parseJson(error.response.data) : error.response?.data;
      const message =
        (isRecord(body) && isRecord(body.error) ? readString(body.error.message) : '') ||
        (isRecord(body) ? readString(body.message) : '') ||
        error.message;

      if (status === 401 || status === 403) {
        const hint =
          status === 401 && !this.sentApiKey
            ? ' No API key was sent: give one with --api-key or ALTHISTORY_API_KEY, or for the local app run ' +
              './start-local.sh once, which writes ADMIN_API_KEY to timeline/.env.local.'
            : '';
        throw new AuthErrorCLI(`Authentication failed: ${message}${hint}`);
      }
      if (status === 404) {
        throw new NotFoundErrorCLI(`Resource not found: ${message}`);
      }
      if (status === 400 || status === 422) {
        // Only the refusal's own details: the envelope's path and request id say nothing to the caller.
        const details = isRecord(body) && isRecord(body.error) ? body.error.details : undefined;
        throw new ValidationErrorCLI(`Validation error during ${context}: ${message}`, details);
      }
      if (status === 408) {
        const limit = isRecord(body) && isRecord(body.error) ? readNumber(body.error.timeout, 0) : 0;
        throw new CLIError(
          `The daemon stopped ${context}: it did not finish within its limit${limit > 0 ? ` of ${limit / 1000} s` : ''}. ` +
            `Nothing was saved. Try again${context.startsWith('merging') ? ', or raise MERGE_TIMEOUT_MS on the server' : ''}`,
          ExitCode.GENERAL_ERROR,
          'REQUEST_TIMEOUT',
          limit > 0 ? { timeout: limit } : undefined
        );
      }
      // The daemon's code and details (a simulation step that could not be
      // versioned says what was kept), as direct mode gives them: the
      // envelope's code, which every error the daemon answers carries (#116),
      // else, from an older daemon, the code in its details.
      const failure = isRecord(body) && isRecord(body.error) ? body.error : undefined;
      const detailCode = isRecord(failure?.details) ? failure.details.code : undefined;
      const code =
        typeof failure?.code === 'string' ? failure.code : typeof detailCode === 'string' ? detailCode : 'CLI_ERROR';
      throw new CLIError(
        `Remote request failed (${status || 'unknown'}): ${message}`,
        ExitCode.GENERAL_ERROR,
        code,
        failure?.details
      );
    }
    throw error as Error;
  }

  async shutdown(): Promise<void> {
    // No-op for remote HTTP client
  }

  /**
   * Fetch every page of a paginated list route.
   *
   * The list routes answer with `{ success, data: [...], pagination }`; this
   * follows `pagination.hasMore` so a caller sees the whole collection rather
   * than the first page.
   */
  private async fetchAll(
    path: string,
    graphId: string | undefined,
    params: Record<string, string | number | undefined> = {}
  ): Promise<unknown[]> {
    const items: unknown[] = [];
    let offset = 0;

    for (;;) {
      const res = await this.client.get(path, {
        params: { ...params, limit: PAGE_LIMIT, offset },
        headers: this.graphHeaders(graphId),
      });
      const payload = unwrap(res.data);
      const page = Array.isArray(payload) ? payload : [];
      items.push(...page);

      const envelope = isRecord(res.data) ? res.data : undefined;
      const pagination = envelope ? readRecord(envelope.pagination) : undefined;
      if (!pagination || pagination.hasMore !== true || page.length === 0) {
        break;
      }
      offset += page.length;
    }

    return items;
  }

  async getHealth(): Promise<HealthInfo> {
    try {
      // /health answers 503 when a readiness check fails (the store, the data
      // directory, the key store); that is a report, not a failure.
      const res = await this.client.get('/health', { validateStatus: (code) => code === 200 || code === 503 });
      const body = isRecord(res.data) ? res.data : {};
      return {
        status: body.status === 'healthy' ? 'healthy' : 'degraded',
        // The server says which (#84: this read `database.connected`, which /health
        // never sent, so every server read as local). An older server sends no
        // `mode`: only cloud mode runs Redis.
        mode:
          body.mode === 'cloud' || body.mode === 'local'
            ? body.mode
            : isRecord(body.database) && body.database.redis === true
              ? 'cloud'
              : 'local',
        executionMode: 'remote',
        uptimeSeconds: readNumber(body.uptime, 0),
      };
    } catch (err) {
      return this.handleError(err, 'health check');
    }
  }

  /** Map a graph record from the daemon to the CLI's summary shape. */
  private toGraphSummary(raw: unknown): GraphSummaryDto {
    const graph = isRecord(raw) ? raw : {};
    // Null says it has no version; a field left out, that the daemon could not read it (or is an older one).
    const head = graph.headVersion;
    return {
      id: readString(graph.id),
      name: readString(graph.name),
      description: readOptionalString(graph.description),
      // Not `graph.version`, which counts changes to the record: a rollback refuses that number.
      currentVersion: typeof head === 'number' ? `v${head}` : head === null ? 'none' : 'unknown',
      parentGraphId: readOptionalString(graph.parentGraphId),
      branchPointVersion: typeof graph.branchPoint === 'number' ? `v${graph.branchPoint}` : undefined,
      createdAt: readString(graph.createdAt, new Date().toISOString()),
      updatedAt: readString(graph.updatedAt, new Date().toISOString()),
      ...(typeof graph.status === 'string' && graph.status !== 'active' ? { status: graph.status } : {}),
      ...(isRecord(graph.deleted) ? { deletedAt: readString(graph.deleted.at) } : {}),
      ...(isRecord(graph.deletedParent) ? { parentDeleted: true as const } : {}),
      ...(storedCalendarSet(graph.calendar) ? { calendar: storedCalendarSet(graph.calendar)! } : {}),
    };
  }

  async listGraphs(options?: { deleted?: boolean }): Promise<GraphSummaryDto[]> {
    try {
      const graphs = await this.fetchAll(
        '/api/graphs',
        undefined,
        options?.deleted ? { status: 'deleted' } : undefined
      );
      return graphs.map((g) => this.toGraphSummary(g));
    } catch (err) {
      return this.handleError(err, 'listing graphs');
    }
  }

  async createGraph(name: string, description?: string, calendar?: CalendarInput): Promise<GraphSummaryDto> {
    try {
      const res = await this.client.post('/api/graphs', { name, description, calendar });
      return this.toGraphSummary(unwrap(res.data));
    } catch (err) {
      return this.handleError(err, 'creating graph');
    }
  }

  async setGraphCalendar(
    id: string,
    calendar: CalendarInput | null,
    options: CalendarChangeOptions = {}
  ): Promise<CalendarChangeDto> {
    try {
      const res = await this.client.put(`/api/graphs/${graphSegment(id)}`, { calendar, ...options });
      const graph = this.toGraphSummary(unwrap(res.data));
      return options.dryRun ? { ...graph, dryRun: true, calendarChange: res.data.calendarChange } : graph;
    } catch (err) {
      return this.handleError(err, `setting the calendar of graph ${id}`);
    }
  }

  /**
   * A date to send, read here as the direct engine reads it. When the graph
   * cannot be read (a key allowed its events but not the graph), text that
   * needs its calendars (anything but an ISO date or date and time) goes to
   * the server as written: the event and arc routes read
   * it with the graph's own calendars, and record its precision themselves.
   */
  private async readDate(
    graphId: string,
    text: string,
    edge: 'start' | 'end' = 'start'
  ): Promise<{ iso: string; precision: 'day' | 'month' | 'year'; deferred: boolean }> {
    if (!needsCalendar(text)) return { ...readAgentTimestamp(text, undefined, edge), deferred: false };
    let refused = false;
    const graph = await this.getGraph(graphId).catch((err: unknown) => {
      refused = err instanceof AuthErrorCLI;
      return undefined;
    });
    // Only a key refused the graph defers; one that is gone, or a daemon that
    // cannot answer, leaves the text to be refused here as in direct mode.
    // An ISO month or year goes too: a world graph refuses it, a plain one records its period.
    if (!graph && refused && String(text).trim() !== '') return { iso: String(text), precision: 'day', deferred: true };
    return { ...readAgentTimestamp(text, graph?.calendar, edge), deferred: false };
  }

  /**
   * A filter bound as the daemon's query string takes it: an instant. Text
   * that needs the graph's calendars cannot be read when the key cannot read
   * the graph, and the query string takes no other text, so it is refused here.
   */
  private async filterBound(graphId: string, text: string, edge: 'start' | 'end'): Promise<string> {
    const read = await this.readDate(graphId, text, edge);
    if (read.deferred) {
      throw new ValidationErrorCLI(
        `Invalid timestamp: "${text}" needs the graph's calendars to read, and this key cannot read the graph. Give the bound as an ISO 8601 date and time.`
      );
    }
    return read.iso;
  }

  async getGraph(id: string): Promise<GraphSummaryDto> {
    try {
      const res = await this.client.get(`/api/graphs/${graphSegment(id)}`);
      return this.toGraphSummary(unwrap(res.data));
    } catch (err) {
      return this.handleError(err, `getting graph ${id}`);
    }
  }

  async getGraphStorage(id: string): Promise<GraphStorage> {
    try {
      const res = await this.client.get(`/api/graphs/${graphSegment(id)}/storage`);
      return unwrap(res.data) as unknown as GraphStorage;
    } catch (err) {
      return this.handleError(err, `reading the size of graph ${id}`);
    }
  }

  async listVersions(id: string, limit = 50): Promise<{ versions: VersionDto[]; total: number }> {
    try {
      const res = await this.client.get(`/api/graphs/${graphSegment(id)}/versions`, { params: { limit } });
      const payload = unwrap(res.data);
      const list = (Array.isArray(payload) ? payload : []).filter(isRecord);
      const pagination = isRecord(res.data) ? readRecord(res.data.pagination) : undefined;
      return {
        total: readNumber(pagination?.total, list.length),
        versions: list.map((v) => ({
          version: `v${readNumber(v.version, 0)}`,
          timestamp: readString(v.timestamp),
          operation: readString(v.operation),
          ...(typeof v.description === 'string' && v.description ? { description: v.description } : {}),
          ...(typeof v.label === 'string' && v.label ? { label: v.label } : {}),
        })),
      };
    } catch (err) {
      return this.handleError(err, `listing the versions of graph ${id}`);
    }
  }

  async branchGraph(id: string, name: string, version?: string): Promise<GraphSummaryDto> {
    const from = version === undefined ? {} : { version: parseVersionArgument(version) };
    try {
      const res = await this.client.post(
        `/api/graphs/${graphSegment(id)}/branch`,
        { name, ...from },
        { timeout: WHOLE_GRAPH_REQUEST_TIMEOUT_MS }
      );
      return this.toGraphSummary(unwrap(res.data));
    } catch (err) {
      return this.handleError(err, `branching graph ${id}`);
    }
  }

  async mergeGraph(sourceId: string, targetId: string, options?: MergeOptions): Promise<MergeOutcome> {
    const merge = async (request: MergeGraphRequest): Promise<MergeResult> => {
      try {
        const res = await this.client.post(`/api/graphs/${graphSegment(targetId)}/merge`, request, {
          timeout: WHOLE_GRAPH_REQUEST_TIMEOUT_MS,
        });
        return res.data as MergeResult;
      } catch (err) {
        // A refused merge answers 409 with its whole report beside the error.
        const body: unknown = axios.isAxiosError(err) && err.response?.status === 409 ? err.response.data : undefined;
        if (isRecord(body) && Array.isArray(body.conflicts))
          return { ...body, success: false } as unknown as MergeResult;
        return this.handleError(err, `merging graphs ${sourceId} -> ${targetId}`);
      }
    };
    return mergeGraphs(merge, sourceId, options);
  }

  /**
   * Compute the diff between two graphs.
   *
   * The daemon has no `GET /api/graphs/diff` route: the request used to be
   * sent there and was answered by the `/:id` route, which read `diff` as a
   * graph id. The diff is therefore computed here from the two graphs' data,
   * which the daemon does serve.
   */
  async diffGraph(sourceId: string, targetId: string): Promise<Record<string, unknown>> {
    try {
      const [source, target] = await Promise.all([this.fetchGraphData(sourceId), this.fetchGraphData(targetId)]);
      const unreadable = { source: source.unreadable, target: target.unreadable };
      const compared = comparable(unreadable);
      for (const kind of ['events', 'arcs', 'relationships'] as const) {
        for (const side of [source, target]) side[kind] = side[kind].filter(({ id }) => compared(kind, id));
      }

      const sourceEvents = new Map(source.events.map((e) => [e.id, e]));
      const targetEvents = new Map(target.events.map((e) => [e.id, e]));

      const addedIds = [...targetEvents.keys()].filter((id) => !sourceEvents.has(id));
      const deletedIds = [...sourceEvents.keys()].filter((id) => !targetEvents.has(id));
      const modifiedIds = [...targetEvents.keys()].filter((id) => {
        const before = sourceEvents.get(id);
        const after = targetEvents.get(id);
        return before !== undefined && after !== undefined && JSON.stringify(before) !== JSON.stringify(after);
      });

      return {
        sourceGraphId: sourceId,
        targetGraphId: targetId,
        events: {
          added: addedIds.length,
          modified: modifiedIds.length,
          deleted: deletedIds.length,
          addedIds,
          deletedIds,
          modifiedIds,
        },
        arcs: {
          added: target.arcs.filter((a) => !source.arcs.some((b) => b.id === a.id)).length,
          modified: target.arcs.filter((a) => {
            const before = source.arcs.find((b) => b.id === a.id);
            return before !== undefined && JSON.stringify(before) !== JSON.stringify(a);
          }).length,
          deleted: source.arcs.filter((a) => !target.arcs.some((b) => b.id === a.id)).length,
        },
        relationships: {
          added: target.relationships.filter(
            (r) =>
              !source.relationships.some(
                (b) => b.cause_event_id === r.cause_event_id && b.effect_event_id === r.effect_event_id
              )
          ).length,
          deleted: source.relationships.filter(
            (r) =>
              !target.relationships.some(
                (b) => b.cause_event_id === r.cause_event_id && b.effect_event_id === r.effect_event_id
              )
          ).length,
        },
        ...unreadableField(unreadable),
      };
    } catch (err) {
      return this.handleError(err, `diffing graphs ${sourceId} vs ${targetId}`);
    }
  }

  /** The events, arcs and relationships of one graph, and what of it could not be read, from `GET /graphs/:id/data`. */
  private async fetchGraphData(graphId: string): Promise<{
    events: Record<string, unknown>[];
    arcs: Record<string, unknown>[];
    relationships: Record<string, unknown>[];
    unreadable: UnreadableRecord[];
  }> {
    const res = await this.client.get(`/api/graphs/${graphSegment(graphId)}/data`);
    const payload = unwrap(res.data);
    const data = isRecord(payload) ? payload : {};
    const asRecords = (value: unknown): Record<string, unknown>[] =>
      Array.isArray(value) ? value.filter((entry): entry is Record<string, unknown> => isRecord(entry)) : [];
    return {
      events: asRecords(data.events),
      arcs: asRecords(data.arcs),
      relationships: asRecords(data.relationships),
      unreadable: asRecords(isRecord(res.data) ? res.data.unreadable : undefined).map(({ type, id }) => ({
        type: type as UnreadableRecord['type'],
        id: String(id),
      })),
    };
  }

  async rollbackGraph(
    id: string,
    version: string
  ): Promise<{ success: boolean; restoredVersion: string; currentVersion: string }> {
    const target = parseVersionArgument(version);
    try {
      const res = await this.client.post(`/api/graphs/${graphSegment(id)}/rollback/${target}`, undefined, {
        timeout: WRITE_TIMEOUT_MS,
      });
      // `data` is the graph; `version` beside it is the record the rollback made.
      const made = isRecord(res.data) ? readRecord(res.data.version) : undefined;
      return {
        success: true,
        restoredVersion: `v${target}`,
        currentVersion: `v${readNumber(made?.version, target)}`,
      };
    } catch (err) {
      return this.handleError(err, `rolling back graph ${id}`);
    }
  }

  async deleteGraph(id: string): Promise<void> {
    try {
      await this.client.delete(`/api/graphs/${graphSegment(id)}`);
    } catch (err) {
      return this.handleError(err, `deleting graph ${id}`);
    }
  }

  async restoreGraph(id: string): Promise<GraphSummaryDto> {
    try {
      const res = await this.client.post(`/api/graphs/${graphSegment(id)}/restore`);
      return this.toGraphSummary(unwrap(res.data));
    } catch (err) {
      return this.handleError(err, `restoring graph ${id}`);
    }
  }

  async deleteGraphPermanently(id: string, name: string): Promise<{ complete: boolean }> {
    try {
      const { data } = await this.client.post(`/api/graphs/${graphSegment(id)}/delete-permanently`, { name });
      return { complete: data?.data?.complete !== false };
    } catch (err) {
      return this.handleError(err, `permanently deleting graph ${id}`);
    }
  }

  async createEvent(
    graphId: string,
    data: {
      description: string;
      timestamp: string;
      actor?: string;
      target?: string;
      importance?: number;
      metadata?: Record<string, unknown>;
    }
  ): Promise<EventDto> {
    // Read here, as the direct engine reads it, so both modes take the same text.
    const read = await this.readDate(graphId, data.timestamp);
    try {
      const res = await this.client.post(
        '/api/events',
        {
          description: data.description,
          timestamp: read.iso,
          actor: data.actor || 'Unknown',
          target: data.target || 'None',
          metadata: {
            ...precisionMetadata(read),
            ...(data.metadata || {}),
            ...(data.importance !== undefined ? { importance: data.importance } : {}),
          },
        },
        { headers: this.graphHeaders(graphId) }
      );
      return this.toEventDto(unwrap(res.data), graphId);
    } catch (err) {
      return this.handleError(err, 'creating event');
    }
  }

  /** Map an event record from the daemon to the CLI's event shape. */
  private toEventDto(raw: unknown, graphId: string): EventDto {
    const event = isRecord(raw) ? raw : {};
    return {
      id: readString(event.id),
      graphId,
      description: readString(event.description),
      timestamp: readString(event.timestamp),
      actor: readOptionalString(event.actor),
      target: readOptionalString(event.target),
      // The arc an event is in and its date precision live here, as in the direct engine.
      ...(isRecord(event.metadata) && Object.keys(event.metadata).length > 0 ? { metadata: event.metadata } : {}),
    };
  }

  async listEvents(
    graphId: string,
    filters?: { actor?: string; search?: string; from?: string; to?: string }
  ): Promise<EventDto[]> {
    try {
      const params: Record<string, string | number | undefined> = {};
      if (filters?.actor) params.actor = filters.actor.trim();
      // The daemon searches the description, the actor and the target, in any case.
      if (filters?.search?.trim()) params.q = filters.search.trim();
      if (filters?.from || filters?.to) {
        // The daemon only filters by a range when both ends are given, so a
        // one-sided filter is completed with the widest bound that keeps the
        // meaning ("from this date onwards" / "up to this date").
        // Each read as every date an agent gives is (in a world, its notation
        // too); the daemon's filter takes the instants.
        params.startTime = filters?.from
          ? await this.filterBound(graphId, filters.from, 'start')
          : isoOfAxisTime(MIN_AXIS_MS);
        params.endTime = filters?.to ? await this.filterBound(graphId, filters.to, 'end') : isoOfAxisTime(MAX_AXIS_MS);
      }
      const events = await this.fetchAll('/api/events', graphId, params);
      return events.map((e) => this.toEventDto(e, graphId));
    } catch (err) {
      return this.handleError(err, 'listing events');
    }
  }

  async getEvent(graphId: string, eventId: string): Promise<EventDto> {
    try {
      const res = await this.client.get(`/api/events/${segment(eventId)}`, {
        headers: this.graphHeaders(graphId),
      });
      return this.toEventDto(unwrap(res.data), graphId);
    } catch (err) {
      return this.handleError(err, `getting event ${eventId}`);
    }
  }

  async updateEvent(
    graphId: string,
    eventId: string,
    data: Partial<{ description: string; timestamp: string; actor?: string; target?: string }>
  ): Promise<EventDto> {
    const read = data.timestamp !== undefined ? await this.readDate(graphId, data.timestamp) : undefined;
    try {
      // A new date replaces the old one's precision, as in the direct engine.
      // The PUT replaces metadata whole, so it is sent only as read back and
      // changed: never an empty object standing in for metadata not read.
      const existing = read ? (await this.getEvent(graphId, eventId)).metadata : undefined;
      const metadata = !read
        ? undefined
        : existing
          ? withNewDatePrecision(existing, read)
          : read.precision === 'day'
            ? undefined
            : precisionMetadata(read);
      const res = await this.client.put(
        `/api/events/${segment(eventId)}`,
        {
          ...(data.description !== undefined ? { description: data.description } : {}),
          ...(read ? { timestamp: read.iso, ...(metadata ? { metadata } : {}) } : {}),
          ...(data.actor !== undefined ? { actor: data.actor } : {}),
          ...(data.target !== undefined ? { target: data.target } : {}),
        },
        { headers: this.graphHeaders(graphId) }
      );
      return { ...this.toEventDto(unwrap(res.data), graphId), ...editWarnings(res.data) };
    } catch (err) {
      return this.handleError(err, `updating event ${eventId}`);
    }
  }

  async deleteEvent(graphId: string, eventId: string): Promise<void> {
    try {
      await this.client.delete(`/api/events/${segment(eventId)}`, {
        headers: this.graphHeaders(graphId),
      });
    } catch (err) {
      return this.handleError(err, `deleting event ${eventId}`);
    }
  }

  async createArc(
    graphId: string,
    data: { name: string; startTime: string; endTime: string; description?: string; parentArcId?: string }
  ): Promise<ArcDto> {
    // Read here, as the direct engine reads them, so both modes take the same text.
    const startTime = (await this.readDate(graphId, data.startTime)).iso;
    const endTime = (await this.readDate(graphId, data.endTime, 'end')).iso;
    try {
      // A child arc sits one level below the arc it belongs to, which has to
      // exist; the direct engine places it the same way.
      const level = data.parentArcId ? ((await this.getArc(graphId, data.parentArcId)).level ?? 0) + 1 : 0;
      const res = await this.client.post(
        '/api/arcs',
        {
          name: data.name,
          description: data.description || '',
          start_time: startTime,
          end_time: endTime,
          level,
          metadata: data.parentArcId ? { parentArcId: data.parentArcId } : undefined,
        },
        { headers: this.graphHeaders(graphId) }
      );
      return this.toArcDto(unwrap(res.data), graphId);
    } catch (err) {
      return this.handleError(err, 'creating arc');
    }
  }

  /** Map an arc record from the daemon to the CLI's arc shape. */
  private toArcDto(raw: unknown, graphId: string): ArcDto {
    const arc = isRecord(raw) ? raw : {};
    const metadata = readRecord(arc.metadata);
    const parentArcId =
      readOptionalString(arc.parentArcId) ??
      (metadata ? (readOptionalString(metadata.parentArcId) ?? readOptionalString(metadata.parent_arc_id)) : undefined);
    return {
      id: readString(arc.id),
      graphId,
      name: readString(arc.name),
      description: readOptionalString(arc.description),
      startTime: readString(arc.start_time || arc.startTime),
      endTime: readString(arc.end_time || arc.endTime),
      parentArcId,
      level: typeof arc.level === 'number' ? arc.level : undefined,
    };
  }

  async listArcs(graphId: string): Promise<ArcDto[]> {
    try {
      const arcs = await this.fetchAll('/api/arcs', graphId);
      return arcs.map((a) => this.toArcDto(a, graphId));
    } catch (err) {
      return this.handleError(err, 'listing arcs');
    }
  }

  async getArc(graphId: string, arcId: string): Promise<ArcDto> {
    try {
      const res = await this.client.get(`/api/arcs/${segment(arcId)}`, {
        headers: this.graphHeaders(graphId),
      });
      return this.toArcDto(unwrap(res.data), graphId);
    } catch (err) {
      return this.handleError(err, `getting arc ${arcId}`);
    }
  }

  async updateArc(
    graphId: string,
    arcId: string,
    data: Partial<{ name: string; startTime: string; endTime: string; description: string; parentArcId: string | null }>
  ): Promise<ArcDto> {
    const startTime = data.startTime !== undefined ? (await this.readDate(graphId, data.startTime)).iso : undefined;
    const endTime = data.endTime !== undefined ? (await this.readDate(graphId, data.endTime, 'end')).iso : undefined;
    try {
      const res = await this.client.put(
        `/api/arcs/${segment(arcId)}`,
        {
          ...(data.name !== undefined ? { name: data.name } : {}),
          ...(data.description !== undefined ? { description: data.description } : {}),
          ...(startTime !== undefined ? { start_time: startTime } : {}),
          ...(endTime !== undefined ? { end_time: endTime } : {}),
          // The field PUT /api/arcs reads; null takes the arc out of its parent.
          ...(data.parentArcId !== undefined ? { parent_arc_id: data.parentArcId } : {}),
        },
        { headers: this.graphHeaders(graphId) }
      );
      return { ...this.toArcDto(unwrap(res.data), graphId), ...editWarnings(res.data) };
    } catch (err) {
      return this.handleError(err, `updating arc ${arcId}`);
    }
  }

  async deleteArc(graphId: string, arcId: string): Promise<void> {
    try {
      await this.client.delete(`/api/arcs/${segment(arcId)}`, {
        headers: this.graphHeaders(graphId),
      });
    } catch (err) {
      return this.handleError(err, `deleting arc ${arcId}`);
    }
  }

  /**
   * Put an event inside an arc.
   *
   * The arc is recorded on the event's metadata, which is where the
   * validator, the exporters and the dot renderer look for it. The event is
   * read first so that the metadata it already carries is kept, and the arc
   * is checked first so that the event is not left pointing at an arc that
   * is not there.
   */
  async assignEventToArc(graphId: string, eventId: string, arcId: string): Promise<EventDto> {
    try {
      await this.getArc(graphId, arcId);

      const current = await this.client.get(`/api/events/${segment(eventId)}`, {
        headers: this.graphHeaders(graphId),
      });
      const raw = unwrap(current.data);
      const metadata = isRecord(raw) && isRecord(raw.metadata) ? { ...raw.metadata } : {};
      metadata.arcId = arcId;

      const updated = await this.client.put(
        `/api/events/${segment(eventId)}`,
        { metadata },
        { headers: this.graphHeaders(graphId) }
      );
      return { ...this.toEventDto(unwrap(updated.data), graphId), ...editWarnings(updated.data) };
    } catch (err) {
      return this.handleError(err, `assigning event ${eventId} to arc ${arcId}`);
    }
  }

  async createCausalLink(
    graphId: string,
    data: { causeId: string; effectId: string; weight?: number; type?: string; reasoning?: string }
  ): Promise<CausalRelationshipDto> {
    if (data.type !== undefined && readRelationshipType(data.type) !== data.type) {
      throw new ValidationErrorCLI(`type must be one of direct, indirect, contributory (got "${data.type}")`);
    }
    // Every link says why: refused here, as the daemon would refuse it.
    const evidence = readLinkEvidence(data.reasoning);
    if (evidence === undefined) throw new ValidationErrorCLI(LINK_EVIDENCE_REQUIRED);
    try {
      const res = await this.client.post(
        '/api/causal/link',
        {
          causeEventId: data.causeId,
          effectEventId: data.effectId,
          relationship: {
            type: readRelationshipType(data.type),
            strength: data.weight ?? 1,
            confidence: 1,
            evidence,
          },
        },
        { headers: this.graphHeaders(graphId) }
      );

      const echoed = isRecord(res.data) && isRecord(res.data.data) ? res.data.data.relationship : undefined;
      const echoedRecord = isRecord(echoed) ? echoed : undefined;

      // The route answers with the link it stored, id included. A lookup by
      // the pair would find the oldest link of the two events, which is not
      // this one when the pair already has another.
      let id = readString(echoedRecord?.id, '');
      if (id === '') {
        // A daemon that does not echo the id: look the link up by its pair and
        // the evidence just sent, and take the newest match. Unknown ('') if none.
        const matches = (await this.listCausalLinks(graphId).catch(() => [])).filter(
          (link) => link.causeId === data.causeId && link.effectId === data.effectId && link.reasoning === evidence
        );
        id = matches[matches.length - 1]?.id ?? '';
      }
      return {
        id,
        graphId,
        causeId: data.causeId,
        effectId: data.effectId,
        weight: typeof echoedRecord?.weight === 'number' ? echoedRecord.weight : data.weight,
        type: readOptionalString(echoedRecord?.relationship_type) ?? readRelationshipType(data.type),
        reasoning: readOptionalString(echoedRecord?.evidence) ?? evidence,
      };
    } catch (err) {
      return this.handleError(err, 'creating causal link');
    }
  }

  async listCausalLinks(graphId: string): Promise<CausalRelationshipDto[]> {
    try {
      const res = await this.client.get('/api/causal/relationships', {
        headers: this.graphHeaders(graphId),
      });
      const payload = unwrap(res.data);
      const list = Array.isArray(payload) ? payload : [];
      return list.map((raw) => {
        const rel = isRecord(raw) ? raw : {};
        return {
          id: readString(rel.id),
          graphId,
          causeId: readString(rel.cause_event_id),
          effectId: readString(rel.effect_event_id),
          weight: typeof rel.weight === 'number' ? rel.weight : undefined,
          type: readOptionalString(rel.relationship_type),
          reasoning: readOptionalString(rel.evidence),
        };
      });
    } catch (err) {
      return this.handleError(err, 'listing causal relationships');
    }
  }

  async deleteCausalLink(
    ...[graphId, causeId, effectId, linkId]: Parameters<IEngine['deleteCausalLink']>
  ): Promise<void> {
    try {
      // The daemon reads the pair and the id from the request body, not from the query.
      await this.client.delete('/api/causal/link', {
        data: { causeEventId: causeId, effectEventId: effectId, id: linkId },
        headers: this.graphHeaders(graphId),
      });
    } catch (err) {
      return this.handleError(err, 'deleting causal link');
    }
  }

  /**
   * Find the causal paths between two events.
   *
   * The daemon serves chains (`GET /api/causal/chain/:eventId`) but no route
   * that answers "every path between these two events", so the paths are
   * computed here from the graph's relationships.
   */
  async findCausalPaths(graphId: string, fromId: string, toId: string, maxDepth?: number): Promise<CausalPathsResult> {
    const links = await this.listCausalLinks(graphId);
    // An event that is not there is "not found", not "no path", as in direct
    // mode. One a link names is there, so only the others are asked for.
    for (const id of [fromId, toId]) {
      if (!links.some((link) => link.causeId === id || link.effectId === id)) await this.getEvent(graphId, id);
    }
    return findPaths(links, fromId, toId, maxDepth);
  }

  /**
   * Map the daemon's ingestion preview onto the CLI's ingestion result.
   *
   * The daemon's ingestion routes do not write anything: they run the
   * extractor and return a review job that holds the extracted entities
   * until a reviewer approves it. The CLI therefore reports a preview -- no
   * entity was created -- and names the job the entities are waiting in,
   * rather than claiming that the graph now holds them.
   */
  /** Why the daemon's model was not used, as its extraction reports it. */
  private llmErrorOf(raw: unknown): string | undefined {
    const extraction = isRecord(raw) && isRecord(raw.extraction) ? raw.extraction : undefined;
    return extraction && typeof extraction.llmError === 'string' && extraction.llmError
      ? extraction.llmError
      : undefined;
  }

  private toIngestResult(raw: unknown, graphId: string | undefined, dryRun: boolean): IngestResultDto {
    const body = isRecord(raw) ? raw : {};
    const llmError = this.llmErrorOf(raw);
    const extraction = isRecord(body.extraction) ? body.extraction : {};
    const events = Array.isArray(extraction.events) ? extraction.events : [];
    const arcs = Array.isArray(extraction.arcs) ? extraction.arcs : [];
    const relationships = Array.isArray(extraction.relationships) ? extraction.relationships : [];
    const resolvedGraphId = graphId || 'pending-review';
    const unread = describeUnread(extraction as Partial<ExtractionResult>);

    return {
      graphId: resolvedGraphId,
      eventsCreated: 0,
      arcsCreated: 0,
      relationshipsCreated: 0,
      dryRun,
      pendingReview: {
        jobId: readString(body.jobId, 'pending'),
        approve: `althistory ingest approve ${readString(body.jobId, 'pending')} ${
          graphId ? `-g ${graphId}` : '--graph-name "<name>"'
        }`,
        events: events.length,
        arcs: arcs.length,
        relationships: relationships.length,
      },
      // What the extraction left out, as the server counted it.
      ...(isRecord(extraction.droppedRows)
        ? { droppedRows: extraction.droppedRows as unknown as IngestResultDto['droppedRows'] }
        : {}),
      ...(unread ? { unread } : {}),
      // Why the daemon's model was not used, when it failed.
      ...(llmError ? { llmError } : {}),
      entities: {
        events: events.map((entry) => {
          const event = isRecord(entry) ? entry : {};
          return {
            id: readString(event.tempId),
            graphId: resolvedGraphId,
            description: readString(event.description),
            timestamp: readString(event.timestamp),
            actor: readOptionalString(event.actor),
            target: readOptionalString(event.target),
            // Its date's precision and calendar, so it is shown as the server read it (as in direct mode).
            metadata: {
              ...datePrecisionMetadata({
                precision:
                  event.datePrecision === 'month' || event.datePrecision === 'year' ? event.datePrecision : 'day',
                calendar: typeof event.dateCalendar === 'string' ? event.dateCalendar : undefined,
              }),
              // A year nobody gave an era: the reviewer confirms it.
              ...(event.eraAssumed === 'BC' || event.eraAssumed === 'AD' ? { eraAssumed: event.eraAssumed } : {}),
            },
          };
        }),
        arcs: arcs.map((entry) => {
          const arc = isRecord(entry) ? entry : {};
          return {
            id: readString(arc.tempId),
            graphId: resolvedGraphId,
            name: readString(arc.name),
            description: readOptionalString(arc.description),
            startTime: readString(arc.start_time),
            endTime: readString(arc.end_time),
          };
        }),
        relationships: relationships.map((entry) => {
          const rel = isRecord(entry) ? entry : {};
          return {
            id: readString(rel.tempId),
            graphId: resolvedGraphId,
            causeId: readString(rel.causeEventTempId),
            effectId: readString(rel.effectEventTempId),
            weight: typeof rel.weight === 'number' ? rel.weight : undefined,
            reasoning: readOptionalString(rel.reasoning),
          };
        }),
      },
    };
  }

  /**
   * Whether the daemon's answer came from the language model.
   *
   * The daemon records where every entity came from, so a preview that holds
   * no model-made event is a preview the patterns made. The model path marks
   * its events with the source type `llm` -- that is what the providers put
   * on the events they return -- and names the reading as a whole with the
   * source `llm-generated`. The pattern path marks its events `text` and
   * names the reading `text-extraction`.
   */
  private wasModelUsed(raw: unknown): boolean {
    const body = isRecord(raw) ? raw : {};
    const extraction = isRecord(body.extraction) ? body.extraction : {};
    const events = Array.isArray(extraction.events) ? extraction.events : [];
    const modelEvent = events.some((entry) => {
      const event = isRecord(entry) ? entry : {};
      const source = isRecord(event.source) ? event.source : {};
      return source.type === 'llm';
    });
    if (modelEvent) return true;

    const sources = Array.isArray(extraction.sources) ? extraction.sources : [];
    return sources.some((entry) => isRecord(entry) && entry.type === 'llm-generated');
  }

  /**
   * The daemon's ingestion routes take the text or the page and little else,
   * and hold the result for review. Refuse what they would silently drop.
   */
  private refuseUnsentOptions(options: IngestTextOptions): void {
    const dropped = (
      [
        ['groupArcs', options.groupArcs],
        ['inferCauses', options.inferCauses],
        ['minConfidence', options.minConfidence !== undefined],
        ['includeAssumedEra', options.includeAssumedEra],
        ['provider', options.provider !== undefined],
        ['model', options.model !== undefined],
        ['temperature', options.temperature !== undefined],
      ] as const
    )
      .filter(([, given]) => Boolean(given))
      .map(([name]) => name);
    if (dropped.length > 0) {
      throw new ValidationErrorCLI(
        `The running app does not take ${dropped.join(', ')} when it ingests: leave ${
          dropped.length === 1 ? 'it' : 'them'
        } out (the app uses its own model settings), or stop the app first`
      );
    }
  }

  async listIngestionJobs(): Promise<IngestionJobDto[]> {
    try {
      const res = await this.client.get('/api/ingest/jobs');
      const jobs = isRecord(res.data) && Array.isArray(res.data.jobs) ? res.data.jobs.filter(isRecord) : [];
      return jobs.map((job) => ({
        jobId: readString(job.id),
        status: readString(job.status),
        source: readString(job.source),
        createdAt: readString(job.createdAt),
        events: readNumber(job.events, 0),
        arcs: readNumber(job.arcs, 0),
        relationships: readNumber(job.relationships, 0),
      }));
    } catch (err) {
      return this.handleError(err, 'listing ingestion jobs');
    }
  }

  async getIngestionReview(jobId: string): Promise<IngestionReviewDto> {
    const url = `/api/ingest/jobs/${segment(jobId)}`;
    try {
      const job = await this.client.get(url);
      const preview = await this.client.get(`${url}/preview`);
      const { entities } = this.toIngestResult(preview.data, undefined, false);
      const extraction = isRecord(preview.data) && isRecord(preview.data.extraction) ? preview.data.extraction : {};
      const unselected = new Set(
        [extraction.events, extraction.arcs]
          .flatMap((rows) => (Array.isArray(rows) ? (rows as unknown[]) : []))
          .filter(isRecord)
          .filter((row) => row.selected === false)
          .map((row) => readString(row.tempId))
      );
      const issues = isRecord(preview.data) && Array.isArray(preview.data.validationIssues) ? preview.data : undefined;
      return {
        jobId,
        status: readString(isRecord(job.data) ? job.data.status : undefined),
        // Not in a graph yet: it goes into the one the approval names.
        events: entities.events.map((e) => ({ ...e, graphId: '', selected: !unselected.has(e.id) })),
        arcs: entities.arcs.map((a) => ({ ...a, graphId: '', selected: !unselected.has(a.id) })),
        relationships: entities.relationships.map((r) => ({ ...r, graphId: '' })),
        validationIssues: ((issues?.validationIssues as unknown[]) ?? []).filter(isRecord).map((issue) => ({
          entityId: readString(issue.entityTempId),
          severity: readString(issue.severity),
          message: readString(issue.message),
        })),
      };
    } catch (err) {
      return this.handleError(err, `reading ingestion job ${jobId}`);
    }
  }

  async approveIngestion(jobId: string, options: ApproveIngestionOptions): Promise<ImportResultDto> {
    if (Boolean(options.graphId) === Boolean(options.graphName)) {
      throw new ValidationErrorCLI('Approve into one graph: give its id, or a name for a new one');
    }
    try {
      // With a name the app makes the graph itself, and removes it if the import
      // fails: nothing is made or deleted from here, whatever becomes of the answer.
      const res = await this.client.post(
        `/api/ingest/jobs/${segment(jobId)}/approve`,
        {
          ...(options.graphName ? { graphName: options.graphName } : {}),
          ...(options.eventIds ? { approvedEventIds: options.eventIds } : {}),
          ...(options.confirmReimport ? { confirmReimport: true } : {}),
        },
        { headers: options.graphId ? this.graphHeaders(options.graphId) : {}, timeout: WRITE_TIMEOUT_MS }
      );
      return importOutcome(res.data, 'skip');
    } catch (err) {
      if (err instanceof CLIError) throw err;
      if (axios.isAxiosError(err) && !err.response) {
        throw new CLIError(
          `No answer from the app while approving ingestion job ${jobId} (${err.message}). It may have been written: ` +
            'look at "ingest jobs" and "graph list" before trying again',
          ExitCode.GENERAL_ERROR
        );
      }
      // A job already imported, or being approved: a refusal, with the daemon's reason. (A graph
      // being copied keeps the code and exit code both modes give it.)
      const body = axios.isAxiosError(err) ? (err.response?.data as unknown) : undefined;
      const failure = isRecord(body) && isRecord(body.error) ? body.error : undefined;
      if (axios.isAxiosError(err) && err.response?.status === 409 && failure?.code !== 'GRAPH_BEING_COPIED') {
        const reason = readString(failure?.message);
        const how = reason.includes('confirmReimport') ? ' (--confirm-reimport on the command line)' : '';
        throw new ValidationErrorCLI(`Cannot approve ingestion job ${jobId}: ${reason}${how}`);
      }
      return this.handleError(err, `approving ingestion job ${jobId}`);
    }
  }

  async ingestText(graphId: string | undefined, text: string, options: IngestTextOptions): Promise<IngestResultDto> {
    this.refuseUnsentOptions(options);
    try {
      const res = await this.client.post(
        '/api/ingest/text',
        { text, useLLM: options.mode !== 'pattern' },
        { headers: this.graphHeaders(graphId), timeout: INGEST_TIMEOUT_MS }
      );
      if (options.mode === 'llm' && !this.wasModelUsed(res.data)) {
        // The daemon read the text with its patterns, because it has no model
        // configured or the model did not answer. The direct engine refuses to
        // report a pattern extraction as a model one, and so does this; when
        // the model failed, the daemon said why, and so does this.
        const llmError = this.llmErrorOf(res.data);
        if (llmError) {
          throw new CLIError(`LLM extraction failed on the daemon: ${llmError}`, ExitCode.GENERAL_ERROR, 'LLM_FAILED');
        }
        throw new ValidationErrorCLI(
          'LLM extraction produced nothing: the daemon has no provider configured, or the model found no events. ' +
            'The daemon holds the provider configuration, so configure it there, or use ' +
            '--mode hybrid, which falls back to pattern extraction.'
        );
      }
      return this.toIngestResult(res.data, graphId, Boolean(options.dryRun));
    } catch (err) {
      return this.handleError(err, 'ingesting text');
    }
  }

  async ingestUrl(graphId: string | undefined, url: string, options: IngestUrlOptions): Promise<IngestResultDto> {
    // The daemon's ingestion route reads Wikipedia articles. A page on any
    // other site is a web document, and the daemon has no route for that, so
    // the CLI says so rather than letting the request fail as a server error.
    this.refuseUnsentOptions(options);
    if (!isWikipediaUrl(url)) {
      throw new ValidationErrorCLI(
        `The daemon reads Wikipedia articles only, so "${url}" cannot be ingested in remote mode. ` +
          'Stop the althistory app and run it again to read a page on any site (or use --direct when no app ' +
          'shares the data).'
      );
    }
    try {
      const res = await this.client.post(
        '/api/ingest/url',
        {
          url,
          options: {
            followLinks: options.followLinks,
            linkDepth: options.depth,
            maxPages: options.maxPages,
            linkFilter: options.filter,
          },
        },
        { headers: this.graphHeaders(graphId), timeout: INGEST_TIMEOUT_MS }
      );
      return this.toIngestResult(res.data, graphId, Boolean(options.dryRun));
    } catch (err) {
      return this.handleError(err, 'ingesting url');
    }
  }

  async ingestWikidata(graphId: string | undefined, options: IngestWikidataOptions): Promise<IngestResultDto> {
    this.refuseUnsentOptions(options);
    try {
      const res = await this.client.post(
        '/api/ingest/wikidata',
        {
          queryType: options.sparql
            ? 'custom'
            : options.preset === 'person-timeline'
              ? 'person-timeline'
              : 'historical-events',
          customQuery: options.sparql,
          limit: options.limit,
        },
        { headers: this.graphHeaders(graphId), timeout: INGEST_TIMEOUT_MS }
      );
      return this.toIngestResult(res.data, graphId, Boolean(options.dryRun));
    } catch (err) {
      return this.handleError(err, 'ingesting wikidata');
    }
  }

  /**
   * Run a generation through the app, which holds the model key and stays the
   * one writer of its graphs.
   *
   * The app answers a start with a running job (`POST /api/generate/*`); the
   * engine polls the job, reports its progress, and returns its result when it
   * completes. Aborting the signal asks the app to cancel the job: it stops
   * before its next write, and what it had already written stays, which the
   * error says. A job that fails, or is cancelled by someone else, is an error
   * naming why.
   */
  private async runGeneration(
    route: string,
    body: Record<string, unknown>,
    graphId: string | undefined,
    hooks: GenerationRunHooks | undefined,
    context: string
  ): Promise<GenerationResultDto> {
    let job: GenerationJobPayload;
    try {
      const res = await this.client.post<GenerationJobPayload>(route, body, {
        headers: this.graphHeaders(graphId),
      });
      job = res.data;
    } catch (err) {
      return this.handleError(err, context);
    }
    if (!isRecord(job) || typeof job.id !== 'string') {
      throw new CLIError(
        `The daemon at ${this.baseUrl} did not answer ${route} with a generation job; it may be an older version that cannot generate.`,
        ExitCode.GENERAL_ERROR,
        'UNSUPPORTED_REMOTE_OPERATION'
      );
    }

    const jobUrl = `/api/generate/jobs/${segment(job.id)}`;
    const deadline = Date.now() + this.generationTimeoutMs;
    let cancelSent = false;
    /** How long a cancelled run is waited for: a model may take a minute to answer. */
    let settleBy = Infinity;
    let timedOut = false;
    let delay = POLL_START_MS;
    let failures = 0;
    let lastReported = '';

    const cancel = async (): Promise<void> => {
      if (cancelSent) return;
      cancelSent = true;
      settleBy = Date.now() + SETTLE_MS;
      delay = POLL_START_MS;
      try {
        await this.client.post(`${jobUrl}/cancel`);
      } catch {
        // The job may already be over; the next poll says.
      }
    };

    for (;;) {
      lastReported = this.reportProgress(job, hooks, lastReported);
      if (job.status === 'completed') {
        if (!job.result) {
          throw new CLIError(
            `The generation job ${job.id} completed without a result`,
            ExitCode.GENERAL_ERROR,
            'GENERATION_FAILED'
          );
        }
        return job.result;
      }
      if (job.status === 'failed') {
        throw new CLIError(
          `Generation failed: ${job.error ?? job.message ?? 'no reason was given'}${describeWrittenSoFar(job)}`,
          ExitCode.GENERAL_ERROR,
          'GENERATION_FAILED'
        );
      }
      if (job.status === 'cancelled' && (!job.unwinding || Date.now() > settleBy)) {
        throw timedOut
          ? new CLIError(
              `Generation did not finish within ${Math.round(this.generationTimeoutMs / 1000)}s and was cancelled${describeWrittenSoFar(job)}`,
              ExitCode.GENERAL_ERROR,
              'GENERATION_TIMEOUT'
            )
          : new CLIError(
              `Generation was cancelled${describeWrittenSoFar(job)}`,
              ExitCode.GENERAL_ERROR,
              'GENERATION_CANCELLED'
            );
      }

      // Asked to stop, or out of time: the app is told once, and the next read says how it ended.
      if (hooks?.signal?.aborted || Date.now() > deadline) {
        timedOut = timedOut || !hooks?.signal?.aborted;
        await cancel();
      }

      await this.sleep(delay);
      delay = Math.min(POLL_MAX_MS, Math.round(delay * 1.5));
      try {
        const res = await this.client.get<GenerationJobPayload>(jobUrl);
        job = res.data;
        failures = 0;
      } catch (err) {
        if (axios.isAxiosError(err) && err.response?.status === 404) {
          throw new CLIError(
            `The daemon no longer knows the generation job ${job.id}: it may have restarted. ` +
              'What the job had written stays in its graph.',
            ExitCode.GENERAL_ERROR,
            'GENERATION_LOST'
          );
        }
        failures += 1;
        if (failures >= POLL_MAX_FAILURES) return this.handleError(err, `${context} (waiting for the job)`);
      }
    }
  }

  /** Report a job's progress to the caller, when it moved. */
  private reportProgress(job: GenerationJobPayload, hooks: GenerationRunHooks | undefined, previous: string): string {
    const line = `${job.progress}|${job.phase}|${job.message}`;
    if (!hooks?.onProgress || line === previous) return previous;
    try {
      hooks.onProgress({
        progress: typeof job.progress === 'number' ? job.progress : 0,
        phase: typeof job.phase === 'string' ? job.phase : '',
        message: typeof job.message === 'string' ? job.message : '',
        ...(typeof job.graphId === 'string' ? { graphId: job.graphId } : {}),
        ...(job.source === 'model' || job.source === 'template' ? { source: job.source } : {}),
      });
    } catch {
      // A listener's failure must not stop the run it is watching.
    }
    return line;
  }

  async generateTimeline(options: GenerateTimelineOptions, hooks?: GenerationRunHooks): Promise<GenerationResultDto> {
    return this.runGeneration('/api/generate/timeline', { ...options }, undefined, hooks, 'generating a timeline');
  }

  async generateBranch(options: GenerateBranchOptions, hooks?: GenerationRunHooks): Promise<GenerationResultDto> {
    const { sourceGraphId, ...rest } = options;
    return this.runGeneration('/api/generate/branch', { ...rest }, sourceGraphId, hooks, 'generating a branch');
  }

  async generateExpand(options: GenerateExpandOptions, hooks?: GenerationRunHooks): Promise<GenerationResultDto> {
    const { graphId, ...rest } = options;
    return this.runGeneration('/api/generate/expand', { ...rest }, graphId, hooks, 'expanding a timeline');
  }

  async generateSimulate(options: GenerateSimulateOptions): Promise<GenerationResultDto> {
    try {
      const res = await this.client.post<{ success: boolean; data: SimulationResult }>(
        '/api/inference/simulate',
        {
          steps: options.steps,
          // The daemon steps these in the graph's own calendar, as the direct engine does.
          timeAdvanceMonths: options.timeAdvanceMonths,
          anchorEventId: options.anchorEventId,
          domain: options.domain,
          aggressiveness: options.aggressiveness,
          seedContext: options.seedContext,
          dryRun: options.dryRun,
        },
        // The daemon answers when every step is written; giving up sooner would
        // report a failure for a run that still happens.
        { headers: this.graphHeaders(options.graphId), timeout: WRITE_TIMEOUT_MS }
      );
      return toGenerationResultDto(res.data.data, 'Forward Simulation');
    } catch (err) {
      return this.handleError(err, 'simulating timeline');
    }
  }

  /**
   * Make one repair, and again while another change holds the graph: direct
   * mode waits its turn too, and half a repair (a link removed, its reversal
   * refused) is worse than a late one. What was read before the first wait may
   * be out of date after it, for this repair and for every later one.
   */
  private repairAttempts(): NonNullable<ScopedGraphServices['attempt']> {
    let stale = false;
    return async (repair) => {
      for (let waited = 0; ; ) {
        try {
          return await repair(stale);
        } catch (err) {
          if (!isGraphBusy(err) || waited >= REPAIR_WAIT_MS) throw err;
          const wait = retryAfterMs(err) ?? 1000;
          waited += wait;
          stale = true;
          await this.sleep(wait);
        }
      }
    };
  }

  /**
   * The graph's data, reached through the same interface the direct engine
   * uses, so both engines run the same validator.
   */
  private remoteScopedServices(graphId: string, repairs: RepairProgress): ScopedGraphServices {
    const saved = async <T>(write: Promise<T>): Promise<T> => {
      const answer = await write;
      repairs.saved += 1;
      return answer;
    };
    const findEvent = async (id: string): Promise<Event | null> => {
      try {
        const res = await this.client.get(`/api/events/${segment(id)}`, {
          headers: this.graphHeaders(graphId),
        });
        return this.toEvent(unwrap(res.data));
      } catch (err) {
        // An answer that says nothing of the record is not one that it is gone.
        if (!isNotFoundError(err)) throw err;
        return null;
      }
    };

    const findArc = async (id: string): Promise<Arc | null> => {
      try {
        const res = await this.client.get(`/api/arcs/${segment(id)}`, {
          headers: this.graphHeaders(graphId),
        });
        return this.toArc(unwrap(res.data));
      } catch (err) {
        // An answer that says nothing of the record is not one that it is gone.
        if (!isNotFoundError(err)) throw err;
        return null;
      }
    };

    return {
      attempt: this.repairAttempts(),
      eventRepository: {
        findAll: async (): Promise<Event[]> => {
          const events = await this.fetchAll('/api/events', graphId);
          return events.map((raw) => this.toEvent(raw));
        },
        findById: findEvent,
        update: async (id, updates): Promise<Event | null> => {
          const res = await saved(
            this.client.put(
              `/api/events/${segment(id)}`,
              {
                ...(updates.description !== undefined ? { description: updates.description } : {}),
                ...(updates.timestamp !== undefined ? { timestamp: updates.timestamp } : {}),
                ...(updates.actor !== undefined ? { actor: updates.actor } : {}),
                ...(updates.target !== undefined ? { target: updates.target } : {}),
                ...(updates.metadata !== undefined ? { metadata: updates.metadata } : {}),
              },
              { headers: this.graphHeaders(graphId) }
            )
          );
          return this.toEvent(unwrap(res.data));
        },
        delete: async (id: string): Promise<boolean> => {
          await saved(
            this.client.delete(`/api/events/${segment(id)}`, {
              headers: this.graphHeaders(graphId),
            })
          );
          return true;
        },
      },
      arcRepository: {
        findAll: async (): Promise<Arc[]> => {
          const arcs = await this.fetchAll('/api/arcs', graphId);
          return arcs.map((raw) => this.toArc(raw));
        },
        findById: findArc,
        update: async (id, updates): Promise<Arc | null> => {
          const res = await saved(
            this.client.put(
              `/api/arcs/${segment(id)}`,
              {
                ...(updates.name !== undefined ? { name: updates.name } : {}),
                ...(updates.description !== undefined ? { description: updates.description } : {}),
                ...(updates.start_time !== undefined ? { start_time: updates.start_time } : {}),
                ...(updates.end_time !== undefined ? { end_time: updates.end_time } : {}),
                ...(updates.level !== undefined ? { level: updates.level } : {}),
                ...(updates.metadata !== undefined ? { metadata: updates.metadata } : {}),
              },
              { headers: this.graphHeaders(graphId) }
            )
          );
          return this.toArc(unwrap(res.data));
        },
        delete: async (id: string): Promise<boolean> => {
          await saved(
            this.client.delete(`/api/arcs/${segment(id)}`, {
              headers: this.graphHeaders(graphId),
            })
          );
          return true;
        },
      },
      causalService: {
        getAllRelationships: async () => {
          const res = await this.client.get('/api/causal/relationships', {
            headers: this.graphHeaders(graphId),
          });
          const payload = unwrap(res.data);
          const list = Array.isArray(payload) ? payload : [];
          return list.map((raw) => {
            const rel = isRecord(raw) ? raw : {};
            return {
              id: readString(rel.id),
              cause_event_id: readString(rel.cause_event_id),
              effect_event_id: readString(rel.effect_event_id),
              weight: readNumber(rel.weight, 1),
              confidence: readNumber(rel.confidence, 1),
              evidence: readString(rel.evidence),
              relationship_type: readString(rel.relationship_type, 'direct'),
            };
          });
        },
        createCausalLink: async (cause: Event, effect: Event, relationship: CausalRelationship) => {
          await saved(
            this.client.post(
              '/api/causal/link',
              {
                causeEventId: cause.id,
                effectEventId: effect.id,
                relationship: {
                  type: relationship.relationship_type,
                  strength: relationship.weight,
                  confidence: relationship.confidence,
                  evidence: relationship.evidence,
                },
              },
              { headers: this.graphHeaders(graphId) }
            )
          );
        },
        deleteCausalLink: async (causeId: string, effectId: string) => {
          await saved(
            this.client.delete('/api/causal/link', {
              data: { causeEventId: causeId, effectEventId: effectId },
              headers: this.graphHeaders(graphId),
            })
          );
        },
      },
    };
  }

  /** Build an event model instance from a daemon record. */
  private toEvent(raw: unknown): Event {
    const event = isRecord(raw) ? raw : {};
    return new Event({
      id: readString(event.id),
      description: readString(event.description, 'Untitled event'),
      actor: readString(event.actor, 'Unknown'),
      target: readString(event.target, 'Unknown'),
      timestamp: toInstant(readString(event.timestamp)),
      metadata: readRecord(event.metadata),
    });
  }

  /** Build an arc model instance from a daemon record. */
  private toArc(raw: unknown): Arc {
    const arc = isRecord(raw) ? raw : {};
    const metadata = readRecord(arc.metadata);
    const parentArcId =
      readOptionalString(arc.parentArcId) ?? (metadata ? readOptionalString(metadata.parentArcId) : undefined);
    if (parentArcId && metadata) {
      metadata.parentArcId = parentArcId;
    }
    return new Arc({
      id: readString(arc.id),
      name: readString(arc.name, 'Untitled arc'),
      description: readString(arc.description),
      start_time: toInstant(readString(arc.start_time)),
      end_time: toInstant(readString(arc.end_time)),
      level: readNumber(arc.level, 0),
      metadata,
    });
  }

  /**
   * The graph that owns an entity, when it is not this one.
   *
   * A reference that points into a sibling graph is broken in this graph but
   * not dangling, and the difference matters: the entity has to be copied,
   * not the reference deleted. The lookup only runs for references that are
   * already broken, so a healthy graph never pays for it.
   *
   * The answer is cached, and so is the data of every graph it looks at: the
   * lookup runs per broken reference, and downloading a graph per reference
   * is a lot of traffic for an answer that does not change. The graph routes
   * are rate-limited, so a lookup that runs once per reference would also run
   * into the limit.
   *
   * A failure is not cached. The list of the graphs is fetched again after a
   * failed request, and the answer for an entity is looked up again after a
   * failed one: a single rate-limited request must not make every later
   * lookup of the run fail, and a failed lookup must never be read as "no
   * other graph holds this entity".
   */
  private createCrossGraphLookup(graphId: string): CrossGraphLookup {
    const answers = new Map<string, Promise<string | undefined>>();
    const graphData = new Map<
      string,
      Promise<{ events: Record<string, unknown>[]; arcs: Record<string, unknown>[] }>
    >();
    let graphs: Promise<GraphSummaryDto[]> | null = null;

    const otherGraphs = (): Promise<GraphSummaryDto[]> => {
      if (!graphs) {
        const attempt = this.listGraphs();
        graphs = attempt;
        // A failed listing is not kept: the next lookup tries again.
        attempt.catch(() => {
          if (graphs === attempt) graphs = null;
        });
      }
      return graphs.then((list) => list.filter((graph) => graph.id !== graphId));
    };

    const dataOf = (id: string) => {
      const cached = graphData.get(id);
      if (cached) return cached;
      const data = this.fetchGraphData(id);
      graphData.set(id, data);
      data.catch(() => {
        if (graphData.get(id) === data) graphData.delete(id);
      });
      return data;
    };

    return (entityId: string): Promise<string | undefined> => {
      const cached = answers.get(entityId);
      if (cached) return cached;
      const answer = otherGraphs().then(async (list) => {
        for (const graph of list) {
          const data = await dataOf(graph.id);
          const ownsEvent = data.events.some((event) => event.id === entityId);
          const ownsArc = data.arcs.some((arc) => arc.id === entityId);
          if (ownsEvent || ownsArc) return graph.id;
        }
        return undefined;
      });
      answers.set(entityId, answer);
      // A failed answer is not kept either: it is not an answer.
      answer.catch(() => {
        if (answers.get(entityId) === answer) answers.delete(entityId);
      });
      return answer;
    };
  }

  /**
   * Validate a graph that lives on the daemon.
   *
   * The daemon's own validation route is not used: `POST /api/validate/graph`
   * validates the arrays it is given and nothing else, so it cannot look at
   * the graph that is stored. The CLI therefore fetches the graph's events,
   * arcs and relationships and runs the same `GraphValidator` the direct
   * engine runs over them, which is why remote validation reports the same
   * issues -- including the causal cycles the daemon's route does not look
   * for -- and can repair them the same way.
   */
  async validateGraph(graphId: string, strict?: boolean, autoRepair?: boolean): Promise<ValidationReportDto> {
    const repairs: RepairProgress = { saved: 0 };
    try {
      const validator = new GraphValidator();
      return await validator.validate(graphId, this.remoteScopedServices(graphId, repairs), {
        strict,
        autoRepair,
        crossGraphLookup: this.createCrossGraphLookup(graphId),
        calendar: (await this.getGraph(graphId).catch(() => undefined))?.calendar,
      });
    } catch (err) {
      if (repairs.saved > 0) {
        // The answer to the one that failed says "nothing was saved", which is true of it alone.
        const cause = this.failureOf(err, 'validating graph');
        const why = isGraphBusy(err) ? 'The graph stayed busy with another change.' : cause.message;
        throw new CLIError(
          `The repair stopped part-way; ${repairs.saved === 1 ? 'the one change it saved is' : `the ${repairs.saved} changes it saved are`} kept. Run it again to finish. ${why}`,
          cause instanceof CLIError ? cause.exitCode : ExitCode.GENERAL_ERROR,
          'REPAIR_INCOMPLETE',
          { saved: repairs.saved }
        );
      }
      return this.handleError(err, 'validating graph');
    }
  }

  async exportGraph(graphId: string, format: ExportFormat = 'json', outputPath?: string): Promise<ExportResultDto> {
    try {
      // As text: the document is written out exactly as the daemon sent it,
      // since its checksum covers that text and a parse-and-restringify could
      // not promise to keep it.
      const res = await this.client.get<string>('/api/export', {
        headers: this.graphHeaders(graphId),
        ...AS_TEXT,
      });

      // A graph above the daemon's entity threshold is exported as a job
      // rather than inline: the daemon answers 202 with the job, and the
      // document has to be fetched once the job has finished. Treating that
      // answer as a document would write a well-formed, empty graph and
      // report success.
      const document = res.status === 202 ? await this.awaitExportJob(parseJson(res.data), graphId) : res.data;

      // The document as the daemon wrote it for `json`, else rendered from it,
      // exactly as the direct engine renders its own (`renderExport`).
      return await exportResult(graphId, format, document, outputPath);
    } catch (err) {
      return this.handleError(err, 'exporting graph');
    }
  }

  /**
   * Wait for an export job and read the document it produced.
   *
   * The daemon answers `GET /export` with 202 and the job when the graph is
   * too large to render synchronously. The job's status is polled until it
   * finishes, and the finished export is downloaded.
   */
  private async awaitExportJob(answer: unknown, graphId: string): Promise<string> {
    const jobId = isRecord(answer) && isRecord(answer.data) ? (answer.data.jobId ?? answer.data.id) : undefined;

    if (typeof jobId !== 'string' || jobId.length === 0) {
      throw new CLIError('The daemon started an asynchronous export but did not name the job', ExitCode.GENERAL_ERROR);
    }

    // The status route is behind the daemon's rate limiter, which allows 60
    // requests a minute per key by default. Polling every 250 ms would spend
    // 240 a minute and be turned away before a large export finished; two
    // seconds is 30 a minute and leaves room for the rest of the command.
    const pollIntervalMs = 2000;
    const maxAttempts = 60; // two minutes
    let lastStatus = 'pending';

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const status = await this.client.get(`/api/export/jobs/${segment(jobId)}`, {
        headers: this.graphHeaders(graphId),
      });
      const job = isRecord(status.data) && isRecord(status.data.data) ? status.data.data : undefined;
      const jobStatus = typeof job?.status === 'string' ? job.status : undefined;

      if (jobStatus) lastStatus = jobStatus;

      if (jobStatus === 'completed') {
        // The download is the whole document, which is the reason the job
        // ran: the default request timeout would cut a large export off.
        const download = await this.client.get<string>(`/api/export/jobs/${segment(jobId)}/download`, {
          headers: this.graphHeaders(graphId),
          timeout: DOWNLOAD_TIMEOUT_MS,
          ...AS_TEXT,
        });
        return download.data;
      }

      if (jobStatus === 'failed' || jobStatus === 'cancelled') {
        const reason = typeof job?.error === 'string' ? `: ${job.error}` : '';
        throw new CLIError(`The daemon's export job ${jobId} ended as "${jobStatus}"${reason}`, ExitCode.GENERAL_ERROR);
      }

      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }

    // The job is still running, and this command is giving up on it: it is
    // cancelled so that it does not keep working and leave its file behind.
    await this.cancelExportJob(jobId, graphId);

    throw new CLIError(
      `The daemon's export job ${jobId} did not finish within the wait (last status: ${lastStatus}); it was cancelled`,
      ExitCode.GENERAL_ERROR
    );
  }

  /**
   * Ask the daemon to cancel an export job, without failing the command.
   *
   * This runs on a path that is already reporting a failure, so a failure to
   * cancel is not allowed to replace the reason the command failed.
   */
  private async cancelExportJob(jobId: string, graphId: string): Promise<void> {
    try {
      await this.client.delete(`/api/export/jobs/${segment(jobId)}`, {
        headers: this.graphHeaders(graphId),
      });
    } catch {
      // The command is already reporting a failure; the cancel is best effort.
    }
  }

  /**
   * A fragment (no `version`: a `data` section to merge, say) as the whole
   * document the daemon takes, filled in as direct mode reads one.
   */
  private async wholeDocument(document: unknown, graphId: string | undefined): Promise<unknown> {
    if (!isRecord(document) || document.version !== undefined) return document;
    const data = document.data ?? document;
    const metadata = document.metadata ?? {};
    // Left as written for the daemon to refuse.
    if (!isRecord(data) || !isRecord(metadata)) return document;
    const links = data.causalRelationships;
    let filled: unknown = links;
    if (Array.isArray(links) && links.some((link) => isRecord(link) && !link.id)) {
      // A link without an id is the graph's link between the same two events, if it has one.
      const held = new Map<string, string>();
      for (const link of graphId ? await this.listCausalLinks(graphId) : []) {
        held.set(JSON.stringify([link.causeId, link.effectId]), link.id);
      }
      filled = (links as unknown[]).map((link) => {
        if (!isRecord(link) || link.id) return link;
        const pair = JSON.stringify([link.cause_event_id, link.effect_event_id]);
        const id = held.get(pair);
        held.delete(pair);
        return { ...link, id: id ?? randomUUID() };
      });
    }
    return {
      ...(document.provenance !== undefined ? { provenance: document.provenance } : {}),
      version: '1.1',
      metadata: {
        graphId: 'fragment',
        graphName: 'Imported Timeline',
        exportedAt: new Date().toISOString(),
        graphVersion: 0,
        ...metadata,
      },
      // A section a fragment leaves out holds nothing.
      data: { events: [], arcs: [], ...data, causalRelationships: filled ?? [] },
    };
  }

  async importGraph(
    contentOrPath: string,
    options?: { strategy?: 'skip' | 'overwrite' | 'rename'; graphId?: string }
  ): Promise<ImportResultDto> {
    const strategy = options?.strategy || 'skip';
    // Read before the request, so "file not found" is not reported as a daemon error.
    const content = await readDocumentArgument(contentOrPath);
    let document: unknown;
    try {
      document = JSON.parse(content);
    } catch {
      throw new ValidationErrorCLI('Import content must be valid JSON');
    }
    checkImportShape(document);
    document = await this.wholeDocument(document, options?.graphId);
    try {
      const res = await this.client.post(
        '/api/import',
        {
          data: document,
          targetGraphId: options?.graphId,
          mode: options?.graphId ? 'merge' : 'create-new',
          conflictResolution: strategy,
        },
        // A large document is validated before the daemon answers.
        { timeout: IMPORT_REQUEST_TIMEOUT_MS }
      );
      // Above the daemon's threshold (100 entities) the import runs as a job,
      // and the answer is 202 with the job's id, not the result: the job is
      // waited for, and its result is the import's.
      const body =
        res.status === 202 || (isRecord(res.data) && res.data.async === true)
          ? await this.awaitImportJob(res.data)
          : res.data;
      return importOutcome(body, strategy);
    } catch (err) {
      if (err instanceof CLIError) throw err;
      // A refused import answers 400 with the result, whose errors say why: in
      // the error envelope's details, or (an older server) beside the result.
      if (axios.isAxiosError(err) && err.response?.status === 400 && isRecord(err.response.data)) {
        const body = err.response.data;
        const enveloped = isRecord(body.error) && isRecord(body.error.details) ? body.error.details.errors : undefined;
        if (Array.isArray(enveloped)) return importOutcome({ ...body, errors: enveloped }, strategy);
        if (Array.isArray(body.errors)) return importOutcome(body, strategy);
      }
      return this.handleError(err, 'importing graph');
    }
  }

  /**
   * Wait for an import job and return the result it recorded.
   *
   * Polled every two seconds (the status route is behind the rate limiter, as
   * the export job's is), for at most ten minutes in all, by the clock -- a
   * slow daemon or a long `Retry-After` does not stretch it. A read that fails
   * (a 429, a 5xx, a dropped connection) is tried again, after the
   * `Retry-After` the daemon asked for when it gave one, and only five
   * failures in a row give up the wait. However the wait ends without an outcome, the error names the
   * job, says it may still be running and how to look it up, so the caller does
   * not start a second import of the same document.
   */
  private async awaitImportJob(answer: unknown): Promise<unknown> {
    const jobId = isRecord(answer)
      ? (answer.jobId ?? (isRecord(answer.data) ? answer.data.jobId : undefined))
      : undefined;
    if (typeof jobId !== 'string' || jobId.length === 0) {
      throw new CLIError('The daemon started an asynchronous import but did not name the job', ExitCode.GENERAL_ERROR);
    }
    const jobUrl = `/api/import/jobs/${segment(jobId)}`;
    const unfinished = (why: string): CLIError =>
      new CLIError(
        `${why}. The import job ${jobId} may still be running, and may yet write its graph: GET ${jobUrl} on the daemon reports its outcome. ` +
          'Check it (or list the graphs) before importing the document again, or it is imported twice.',
        ExitCode.GENERAL_ERROR,
        'IMPORT_JOB_UNFINISHED'
      );

    let lastStatus = 'pending';
    let failures = 0;
    // Time spent: the clock's, or the waits asked for when they are longer
    // (an injected sleep, in tests, takes no time).
    const started = Date.now();
    let slept = 0;
    const waited = (): number => Math.max(Date.now() - started, slept);
    const pause = async (ms: number): Promise<void> => {
      const wait = Math.max(0, Math.min(ms, IMPORT_JOB_WAIT_MS - waited()));
      slept += wait;
      await this.sleep(wait);
    };
    while (waited() < IMPORT_JOB_WAIT_MS) {
      let res: { data: unknown; headers?: unknown };
      try {
        res = await this.client.get(jobUrl);
        failures = 0;
      } catch (err) {
        if (axios.isAxiosError(err) && err.response?.status === 404) {
          throw new CLIError(
            `The daemon no longer knows the import job ${jobId}: it may have restarted, and the import may or may not have been written. ` +
              'List the graphs before importing the document again.',
            ExitCode.GENERAL_ERROR,
            'IMPORT_JOB_LOST'
          );
        }
        failures += 1;
        if (failures >= POLL_MAX_FAILURES) {
          throw unfinished(`Reading the import job failed ${failures} times in a row (${describeRequestFailure(err)})`);
        }
        await pause(retryAfterMs(err) ?? IMPORT_JOB_POLL_MS);
        continue;
      }
      const job =
        isRecord(res.data) && isRecord(res.data.data) && typeof res.data.data.status === 'string'
          ? res.data.data
          : res.data;
      const status = isRecord(job) && typeof job.status === 'string' ? job.status : undefined;
      if (status) lastStatus = status;

      if (status === 'completed' || status === 'failed' || status === 'cancelled') {
        const result = isRecord(job) ? job.result : undefined;
        // A failed import records its result, whose errors say why; a job
        // that threw has only its error.
        if (status !== 'cancelled' && isRecord(result)) return result;
        const reason = isRecord(job) && typeof job.error === 'string' ? `: ${job.error}` : '';
        throw new CLIError(`The daemon's import job ${jobId} ended as "${status}"${reason}`, ExitCode.GENERAL_ERROR);
      }

      // A job the daemon's records still show as running long after it began
      // was most likely lost when the daemon restarted (its own clean-up only
      // ends the jobs of the process that started them). A job this import
      // started cannot reach that age within the wait; this guards against
      // an old job handed back, as a repeated request might be given. Its age is measured
      // on the daemon's clock (the answer's Date header), never against this
      // machine's, which may be set differently.
      const startedAt = isRecord(job) && typeof job.startedAt === 'string' ? Date.parse(job.startedAt) : NaN;
      const daemonNow = Date.parse(String(isRecord(res.headers) ? (res.headers.date ?? '') : ''));
      if (
        !Number.isNaN(startedAt) &&
        !Number.isNaN(daemonNow) &&
        daemonNow - startedAt > DEFAULT_STALE_JOB_THRESHOLD_MS
      ) {
        throw unfinished(
          `The import job has been "${lastStatus}" since ${new Date(startedAt).toISOString()}, longer than the daemon's ` +
            `${Math.round(DEFAULT_STALE_JOB_THRESHOLD_MS / 60000)}-minute threshold for a stale job; it was probably lost when the daemon restarted`
        );
      }

      await pause(IMPORT_JOB_POLL_MS);
    }

    throw unfinished(
      `The import did not finish within ${Math.round(IMPORT_JOB_WAIT_MS / 60000)} minutes (last status: ${lastStatus}; ` +
        `a job still "${lastStatus}" ${Math.round(DEFAULT_STALE_JOB_THRESHOLD_MS / 60000)} minutes after it began was probably lost with a daemon restart)`
    );
  }
}

/** What a repair has saved so far, a request for each change. */
interface RepairProgress {
  saved: number;
}

/** How long one change of a repair waits, in all, for a graph another change holds. */
const REPAIR_WAIT_MS = 120_000;

/** Whether the daemon refused a write because another change held the graph. */
function isGraphBusy(err: unknown): boolean {
  if (!axios.isAxiosError(err) || err.response?.status !== 503) return false;
  const body: unknown = err.response.data;
  return isRecord(body) && isRecord(body.error) && body.error.code === 'GRAPH_BUSY';
}

/** How long a 429 or 503 asked the client to wait (`Retry-After`, in seconds or as a date), capped at a minute. */
function retryAfterMs(err: unknown): number | undefined {
  if (!axios.isAxiosError(err)) return undefined;
  const header = err.response?.headers?.['retry-after'];
  if (typeof header !== 'string' && typeof header !== 'number') return undefined;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(String(header)) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, 60_000) : undefined;
}

/** A failed request, said briefly: its status, or what went wrong on the way. */
function describeRequestFailure(err: unknown): string {
  if (axios.isAxiosError(err)) {
    if (err.response) return `the daemon answered ${err.response.status}`;
    return err.code ? `${err.code}: ${err.message}` : err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

/** How long the import request itself may take: the daemon validates the whole document before it answers. */
const IMPORT_REQUEST_TIMEOUT_MS = 120_000;
/** How often an import job is polled, and for how long in all. */
const IMPORT_JOB_POLL_MS = 2000;
const IMPORT_JOB_WAIT_MS = 10 * 60 * 1000;

/**
 * The daemon's import result as the CLI reports it, or the refusal it was.
 *
 * A result that did not succeed (`success: false`) is an error with the
 * daemon's reasons, never a success that imported nothing; and the graph id
 * is the daemon's, never a stand-in.
 */
/**
 * An id as one segment of a URL path. Encoded, so "a/b" is one id; "." and
 * ".." survive encoding and would be read as directions, so are refused
 * ("../events/<id>" given as a graph id deleted that event).
 */
function segment(id: string): string {
  if (id === '.' || id === '..') throw new ValidationErrorCLI(`Unsafe id: ${JSON.stringify(id)}`);
  return encodeURIComponent(id);
}

/** A graph id as a segment, held to the rule the app holds one to. */
function graphSegment(id: string): string {
  assertSafeGraphId(id);
  return encodeURIComponent(id);
}

function importOutcome(body: unknown, strategy: 'skip' | 'overwrite' | 'rename'): ImportResultDto {
  if (!isRecord(body)) {
    throw new CLIError('The daemon answered the import without a result', ExitCode.GENERAL_ERROR);
  }
  const errors = Array.isArray(body.errors) ? body.errors : [];
  if (body.success === false || errors.length > 0) {
    if (errors.length === 0) throw new ValidationErrorCLI('Import refused by the daemon', body);
    // Worded as the direct engine words the same refusal.
    throw importRefusal(
      errors.map((entry) =>
        isRecord(entry)
          ? { path: readString(entry.path), message: readString(entry.message), code: readString(entry.code) }
          : { path: '', message: String(entry) }
      )
    );
  }
  const graphId = readString(body.graphId);
  if (!graphId) {
    throw new CLIError(
      'The daemon reported the import without naming the graph it wrote',
      ExitCode.GENERAL_ERROR,
      'CLI_ERROR',
      body
    );
  }
  const imported = isRecord(body.imported) ? body.imported : {};
  const skipped = isRecord(body.skipped) ? body.skipped : {};
  const skippedEvents = readNumber(skipped.events, 0);
  const skippedArcs = readNumber(skipped.arcs, 0);
  const skippedLinks = readNumber(skipped.relationships, 0);
  const skippedPressures = readNumber(skipped.pressures, 0);
  return {
    graphId,
    imported: {
      events: readNumber(imported.events, 0),
      arcs: readNumber(imported.arcs, 0),
      relationships: readNumber(imported.relationships, 0),
      pressures: readNumber(imported.pressures, 0),
    },
    skipped: { events: skippedEvents, arcs: skippedArcs, relationships: skippedLinks, pressures: skippedPressures },
    // The daemon's result counts what it skipped, not what it overwrote or
    // renamed: under `skip` this is every conflict, as in direct mode; under
    // `overwrite` and `rename` it is 0 (ImportResultDto.conflicts says so).
    conflicts: skippedEvents + skippedArcs + skippedLinks + skippedPressures,
    strategy,
    // What the server warned of (a document's calendars the graph does not keep), as in direct mode.
    ...(Array.isArray(body.warnings) && body.warnings.length > 0
      ? {
          warnings: body.warnings.map((warning) => (isRecord(warning) ? readString(warning.message) : String(warning))),
        }
      : {}),
  };
}
