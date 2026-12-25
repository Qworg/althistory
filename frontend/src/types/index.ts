import type { WorldCalendarSet } from '@althistory/calendar'

// Core data types based on backend API
export interface Event {
  id: string
  description: string
  actor: string
  target: string
  /** ISO 8601; beyond 0000-9999 the year is signed and has six digits or more (docs/specs/deep-time.md). Read it with `toInstant`, never `new Date`. */
  timestamp: string
  /** The same moment as exact milliseconds on the axis, a decimal string (what the API sends beside `timestamp`). */
  timestamp_ms?: string
  created_at: string
  updated_at: string
  /**
   * Free-form server-side metadata.
   *
   * The arc an event belongs to is recorded here as `arcId` -- the same key
   * the CLI writes and the exporter reads. It is not a column of its own.
   */
  metadata?: Record<string, unknown>
}

export interface Arc {
  id: string
  name: string
  description: string
  start_time: string
  end_time: string
  /** The start and end as exact milliseconds on the axis, decimal strings. */
  start_time_ms?: string
  end_time_ms?: string
  level: number
  /**
   * The arc's parent. The server records it in `metadata.parentArcId`; the API
   * client copies it here (`arcFromServer`), so the app reads one field.
   */
  parent_arc_id: string | null
  /** Free-form data the server keeps with the arc, its parent (`parentArcId`) among it. */
  metadata?: Record<string, unknown>
  created_at: string
  updated_at: string
}

export interface EntityRef {
  graphId: string
  entityType: 'event' | 'arc'
  entityId: string
}

export interface CausalRelationship {
  id: string
  cause_event_id: string
  effect_event_id: string
  weight: number
  evidence: string
  confidence: number
  relationship_type: 'direct' | 'indirect' | 'contributory'
  created_at: string
  updated_at: string
  causeGraphId?: string
  effectGraphId?: string
  isCrossGraph?: boolean
}

/**
 * A pressure inferred over the graph.
 *
 * The shape is the backend's (`timeline/src/models/InferredPressure.ts`): it
 * carries the evidence as display strings, the ids of the events the inference
 * rests on, and the period it was inferred over. It does NOT carry
 * `created_at`/`updated_at` -- the backend never sent them, and the client
 * declared them, so every date the UI showed was an "Invalid Date".
 */
export interface InferredPressure {
  id: string
  description: string
  confidence_score: number
  pressure_type: 'economic' | 'social' | 'environmental' | 'political'
  /** Evidence as display strings. */
  evidence?: string[]
  /** The ids of the events the inference rests on. */
  evidence_event_ids?: string[]
  /** The period the pressure was inferred over. */
  time_range?: {
    start: string
    end: string
  }
  /** The arcs it acts on. */
  affected_arc_ids?: string[]
  /** `kept`: a record of the graph. `suggested` (or left out): found by rule just now, stored nowhere. */
  status?: 'kept' | 'suggested'
  /** Only suggested, or kept with little confidence. */
  tentative?: boolean
  /**
   * The backend does not send these. They are kept optional so an older
   * cached response still typechecks; nothing renders them.
   */
  created_at?: string
  updated_at?: string
}

// API request/response types
export interface CreateEventRequest {
  description: string
  actor: string
  target: string
  timestamp: string
  /** Confidence, evidence, event type and arc assignment live here. */
  metadata?: Record<string, unknown>
}

export interface UpdateEventRequest {
  description?: string
  actor?: string
  target?: string
  timestamp?: string
  /** Replaces the event's metadata; send the whole object, not a patch. */
  metadata?: Record<string, unknown>
}

export interface CreateArcRequest {
  name: string
  description: string
  start_time: string
  end_time: string
  level: number
  parent_arc_id?: string | null
}

export interface UpdateArcRequest {
  name?: string
  description?: string
  start_time?: string
  end_time?: string
  level?: number
  parent_arc_id?: string | null
}

export interface CausalRelationshipData {
  weight: number
  evidence: string
  confidence: number
  relationship_type: 'direct' | 'indirect' | 'contributory'
  causeGraphId?: string
  effectGraphId?: string
  isCrossGraph?: boolean
}

export interface EventFilters {
  actor?: string
  target?: string
  start_date?: string
  end_date?: string
  search?: string
  /** How many events to return; the backend's default is 50, its maximum 1000. */
  limit?: number
  /** How many events to skip. */
  offset?: number
}

export interface ArcFilters {
  parent_arc_id?: string | null
  start_date?: string
  end_date?: string
  search?: string
}

/**
 * One causal chain, as `GET /causal/chain/:eventId` returns it.
 *
 * Mirrors `CausalPath` in `timeline/src/models/relationships.ts`. `events` is
 * a list of event *ids*, in chain order; `relationships[i]` is the link from
 * `events[i]` to `events[i + 1]`. It used to be declared here as full `Event`
 * and `CausalRelationship` objects, which the route never sends: every
 * consumer dereferenced fields that were not there and the exploration threw
 * on its first real response.
 */
export interface CausalPath {
  events: string[]
  relationships: Array<{
    weight: number
    evidence: string
    confidence: number
    relationship_type: string
  }>
  total_strength: number
  relationship_weights: number[]
  depth: number
}

/** One link of a {@link CausalPath}: entry `i` connects `events[i]` to `events[i + 1]`. */
export type CausalPathRelationship = CausalPath['relationships'][number]

/**
 * A link the graph suggests, as the app holds it.
 *
 * The server sends `{ cause_event_id, effect_event_id, suggested_relationship:
 * { weight, confidence, relationship_type, evidence }, reasoning }` with no id;
 * `apiClient.causal.getSuggestions` lifts the relationship's fields out and
 * names the suggestion by its pair (`toCausalSuggestion`). Read raw, every
 * suggestion had no id, weight or confidence (#65).
 */
export interface CausalSuggestion {
  /** `<cause id>-><effect id>`: a graph suggests a pair at most once. */
  id: string
  cause_event_id: string
  effect_event_id: string
  suggested_weight: number
  confidence: number
  relationship_type: 'direct' | 'indirect' | 'contributory'
  reasoning: string
}

/** What a person says of a suggested link, as `POST /causal/suggestions/feedback` takes it. */
export interface SuggestionFeedbackRequest {
  causeEventId: string
  effectEventId: string
  /** Rejected: the graph does not suggest the pair again. */
  rejected?: boolean
  rating?: 'helpful' | 'not_helpful' | 'needs_improvement'
  comment?: string
  improvementSuggestion?: string
}

export interface EventCluster {
  id: string
  events: Event[]
  center: { x: number; y: number }
  theme: string
}

export interface Pattern {
  id: string
  name: string
  description: string
  events: Event[]
  confidence: number
}

export interface CopyResult {
  id: string
  name: string
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled'
  /** A cancel was asked for and the copy has not stopped yet (#47). */
  cancelling?: boolean
  progress: number
  estimated_completion?: string
  error_message?: string
  created_at: string
  completed_at?: string
}

export interface CopyOperation {
  id: string
  name: string
  type: 'full' | 'time_range' | 'filtered'
  /** `cancelled`: stopped on request, and its graph removed (#47). */
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled'
  /** A cancel was asked for and the copy has not stopped yet. */
  cancelling?: boolean
  progress: number
  estimated_completion?: string
  error_message?: string
  created_at: string
  completed_at?: string
  parameters: {
    timeRange?: TimeRange
    filter?: EntityFilter
  }
  /**
   * The world calendar of the graph copied (`null` for none), recorded when
   * the copy is made: its dates are shown in that graph's years, whichever
   * graph is open when the notice or the history is read.
   */
  sourceCalendar?: GraphCalendar | null
  /**
   * The graph copied: "Compare with the original" compares the copy with it,
   * whichever graph is open then. Absent for a copy recorded before it was kept.
   */
  sourceGraphId?: string
}

export interface GraphCopyState {
  activeOperations: CopyOperation[]
  completedOperations: CopyOperation[]
  selectedTimeRange: TimeRange | null
  selectedFilter: EntityFilter | null
  copyName: string
  isCreatingCopy: boolean
}

export interface EntityFilter {
  actors?: string[]
  targets?: string[]
  /** Causal links less sure than this are left out of the copy. */
  confidence_threshold?: number
}

// UI-specific types
export interface TimeRange {
  start: Date
  end: Date
}

export interface FilterState {
  dateRange: TimeRange | null
  actors: string[]
  targets: string[]
  eventTypes: string[]
  arcLevels: number[]
  causalWeightRange: [number, number]
  confidenceThreshold: number
  searchQuery: string
}

export type ViewMode = 'timeline' | 'causal' | 'actor-perspective'

export type LayoutMode = 'sidebar' | 'topbar'

export interface ErrorState {
  id: string
  message: string
  /**
   * `info` is a notice, not a failure: the app changed something the user
   * should know about. `request` is a request the server refused as it stands
   * (a 4xx other than a malformed one: forbidden, not found, a conflict).
   * `server` is a request the server answered with an error of its own (5xx).
   * `demo` is something the in-browser demo cannot do (`src/demo`).
   */
  type: 'network' | 'server' | 'validation' | 'request' | 'demo' | 'visualization' | 'general' | 'info'
  timestamp: Date
  /**
   * Set on a rate-limit notice: what was refused (its identity: a repeat
   * refusal of the same kind updates this notice, it does not add one).
   */
  refusal?: string
  /**
   * Set on a rate-limit notice: when the server will take the request again
   * (epoch ms). The notice shows the remaining wait counting down, and goes
   * away a little after it.
   */
  retryAt?: number
  /** Not said aloud: what raised it is already said by another line (a queued change's own). */
  quiet?: true
  /**
   * Set on a notice that only confirms something the page also shows ("Created
   * the graph"): it goes away by itself, so it does not stay over the page.
   */
  passing?: boolean
}

// User preferences that should be persisted
export interface UserPreferences {
  theme: 'light' | 'dark' | 'system'
  layoutMode: LayoutMode
  defaultViewMode: ViewMode
  timelineHeight: number
  showEventLabels: boolean
  autoSaveFilters: boolean
  notificationSettings: {
    showSuccess: boolean
    showErrors: boolean
    showWarnings: boolean
  }
  accessibility: {
    highContrast: boolean
    reducedMotion: boolean
    screenReaderOptimized: boolean
    /** Shortcuts of one character (E, F, Shift+R, ?). Absent in older saved preferences: on. */
    singleKeyShortcuts?: boolean
  }
  /** The sidebar is collapsed to its icon rail. Absent in older saved preferences. */
  sidebarCollapsed?: boolean
}

// Session data that should be persisted temporarily
/** One graph's arrangement on the causal graph canvas, kept in the session. */
export interface CausalGraphSavedLayout {
  /** Where its events were last drawn, by event id. */
  positions: Record<string, { x: number; y: number }>
  /**
   * Whether the user has placed events by hand (dragged them) since the
   * graph was last laid out in full: then events added to it are placed
   * among them, not laid out afresh over them.
   */
  userArranged: boolean
  /** The layout chosen for this graph, if one was. */
  layout?: string
  /** When it was last used (ms since the epoch): the least recent is let go first. */
  usedAt: number
}

export interface SessionData {
  lastActiveFilters: FilterState
  lastViewMode: ViewMode
  lastSelectedEvents: string[]
  lastSelectedArcs: string[]
  recentSearches: string[]
  viewportState: {
    timeline: {
      zoomLevel: number
      centerTime: string | null
      fitToViewTrigger: number
    }
    causalGraph: {
      /** The layout a graph is drawn with until one is chosen for it. */
      layout: string
      /**
       * Each graph's saved arrangement, by graph id (the few most recently
       * used): see CausalGraphSavedLayout.
       */
      causalLayouts?: Record<string, CausalGraphSavedLayout>
      /**
       * Every graph's positions in one map, as sessions kept them before
       * `causalLayouts`. Never read; dropped when the causal graph next saves.
       * @deprecated
       */
      nodePositions?: Record<string, { x: number; y: number }>
    }
    actorPerspective?: {
      layout: 'chronological' | 'thematic'
      showStats: boolean
    }
  }
}

// Graph Management Types
/** `copying`: a copy still filling the graph; the server neither lists nor opens it until it completes (#47). */
export type GraphStatus = 'active' | 'archived' | 'deleted' | 'copying'

export interface GraphMetadata {
  eventCount: number
  arcCount: number
  relationshipCount: number
  pressureCount: number
  /** The first and last event's timestamps, as the backend names it (`Graph.ts`). */
  temporalRange?: {
    start: string
    end: string
  }
  tags?: string[]
}

/**
 * An invented world's calendars, of any shape, naming positions on the
 * graph's one timeline (docs/specs/world-calendars.md). Defined, checked and
 * formatted by `@althistory/calendar`.
 */
export type { WorldCalendarSet }
/** The name the app's components use for a graph's world calendars: a calendar set. */
export type GraphCalendar = WorldCalendarSet

export interface Graph {
  id: string
  name: string
  description?: string
  status: GraphStatus
  version: number
  createdAt: string
  updatedAt: string
  metadata: GraphMetadata
  parentGraphId?: string
  /**
   * A branch's parent version it was forked at (`null`: the parent had no
   * versions then). The parent at this version is what the branch started
   * from, so the branch's own changes are measured against it.
   */
  branchPoint?: number | null
  /** On a branch whose parent is deleted: no compare or merge with it until it is restored. */
  deletedParent?: DeletedParent
  /** On a deleted graph: when it was deleted, and the status a restore gives it back. */
  deleted?: { at: string; from: 'active' | 'archived' }
  branchName?: string
  /** Present when the graph is an invented world with its own calendar. */
  calendar?: GraphCalendar
}

/** A graph's events, arcs and causal links, all of them. */
export interface GraphContents {
  /** The calendars its dates are in: the graph's at that version, which it may have changed since. Undefined from an older server. */
  calendar?: WorldCalendarSet | null
  events: Event[]
  arcs: Arc[]
  relationships: CausalRelationship[]
  /** Left out where only the events, arcs and links are read (Compare branches). */
  pressures?: InferredPressure[]
  /** Records the version names whose files are missing or damaged: they are in none of the lists. */
  unreadable?: UnreadableRecord[]
}

export interface UnreadableRecord {
  type: 'event' | 'arc' | 'relationship' | 'pressure'
  id: string
}

export interface DeletedParent {
  id: string
  /** Left out when it is gone for good, or the key may not read it. */
  name?: string
  /** False when it was permanently deleted. */
  restorable: boolean
}

export interface GraphVersion {
  version: number
  commitHash: string
  timestamp: string
  message: string
  /** A name the author gave this version ("Before the strike"), if any. */
  label?: string
  operation?: string
  author?: string
  changes: {
    eventsAdded: number
    eventsModified: number
    eventsDeleted: number
    arcsAdded: number
    arcsModified: number
    arcsDeleted: number
    relationshipsAdded: number
    relationshipsModified: number
    relationshipsDeleted: number
  }
}

export interface CreateGraphRequest {
  name: string
  description?: string
  tags?: string[]
  calendar?: GraphCalendar
}

export interface UpdateGraphRequest {
  name?: string
  description?: string
  tags?: string[]
  status?: GraphStatus
  /** An object sets the calendar, `null` removes it, omitted keeps it. */
  calendar?: GraphCalendar | null
  /** With `calendar`: keep the moments (the default), or the dates as they are written. */
  keepDates?: 'moments' | 'written'
  /** With `calendar`: that dates may read differently; without it the server refuses. */
  confirmDateChanges?: boolean
}

/** What a new calendar would do to a graph's dates (`CalendarChange` in the API's schema). */
export interface CalendarChangeReport {
  dates: number
  changed: number
  events: number
  arcs: number
  examples: {
    type: 'event' | 'arc'
    id: string
    name: string
    field: 'timestamp' | 'start_time' | 'end_time'
    before: string
    after: string
  }[]
  writtenDates: {
    possible: boolean
    moved: number
    problemCount: number
    problems: { type: 'event' | 'arc' | 'link'; id: string; message: string }[]
  }
}

export interface BranchGraphRequest {
  branchName: string
  /** Sent to the API as the new graph's description. */
  description?: string
  /** The version the branch starts from; the newest when left out. */
  version?: number
}

export interface MergeGraphRequest {
  sourceBranchId: string
  strategy: 'ours' | 'theirs' | 'manual'
  message?: string
}

export interface MergedResolution {
  strategy: 'merged'
  value: Record<string, unknown>
}

/** A value that actually resolves one merge conflict. */
export type ManualResolution = 'keep-target' | 'keep-source' | MergedResolution

export type MergeAnomalyType =
  | 'causal_cycle'
  | 'temporal_inversion'
  | 'orphan_relationship'
  /** A reference from an arc or a pressure to an entity the graph lacks. */
  | 'orphan_reference'
  | 'arc_cycle'
  /** The importer would refuse the merged graph's own export. */
  | 'invalid_export'

export interface MergeAnomaly {
  type: MergeAnomalyType
  message: string
  details?: Record<string, unknown>
}

export type MergeEntityType = 'event' | 'arc' | 'relationship' | 'pressure'

/**
 * Why a record needs a choice: both sides changed it, both added it, one
 * deleted what the other changed or built on, or (with no version in common to
 * say who changed it) it differs.
 */
export type MergeConflictReason = 'both-changed' | 'both-added' | 'source-deleted' | 'target-deleted' | 'differs'

/** One record the merge cannot settle by itself. */
export interface MergeConflict {
  entityType: MergeEntityType
  entityId: string
  /** The branch's record; null when the branch deleted it. */
  sourceVersion: Record<string, unknown> | null
  /** The baseline's record; null when the baseline deleted it. */
  targetVersion: Record<string, unknown> | null
  /** The record before either side changed it, when that is known. */
  baseVersion?: Record<string, unknown>
  reason?: MergeConflictReason
  /** What the other side added to a deleted event or arc: links, or events and arcs in it. */
  dependents?: ReadonlyArray<{ entityType: MergeEntityType; entityId: string }>
  suggestedResolution: ManualResolution
}

/** One change a merge makes to the baseline. */
export interface MergeChange {
  entityType: MergeEntityType
  entityId: string
  change: 'added' | 'modified' | 'deleted'
  label: string
}

export interface MergeWarning {
  code: string
  message: string
}

/** Request shape accepted by `POST /graphs/:id/merge`. */
export interface GraphMergeRequest {
  sourceGraphId: string
  conflictResolution: 'keep-target' | 'keep-source' | 'manual'
  /** Keyed `${entityType}:${entityId}`; required for every conflict when manual. */
  manualResolutions?: Record<string, ManualResolution>
  /** Preview the merge without committing it. */
  dryRun?: boolean
  /** With `dryRun`: answered only once the changes to the target that are under way are done (503 `GRAPH_BUSY` while they are not). */
  afterWrites?: boolean
  /** The versions the preview compared: the merge is refused when either graph has moved on. */
  expectedTargetVersion?: number | null
  expectedSourceVersion?: number | null
}

/** Result of a merge attempt, including a preview that found conflicts. */
export interface GraphMergeResponse {
  success: boolean
  graph?: Graph
  newVersion?: number
  conflicts?: MergeConflict[]
  anomalies?: MergeAnomaly[]
  dryRun?: boolean
  /** `two-way`: the graphs have no version in common, so nobody can say who changed what. */
  mode?: 'three-way' | 'two-way'
  /** Each graph's head, as compared. */
  targetVersion?: number | null
  sourceVersion?: number | null
  /** What the merge changes in the baseline; an open conflict counts as keeping the baseline's side. */
  changes?: MergeChange[]
  warnings?: MergeWarning[]
  /** This version of the branch is merged already. */
  upToDate?: boolean
  /** A graph changed since the preview: nothing was merged, and the rest is a new preview. */
  stale?: boolean
  /** What the merged version holds that the app could not show, and why. */
  rebuild?: { skipped?: Array<{ type: string; id: string; reason: string }>; warnings?: string[] }
}

/** An event whose deletion was taken back (`POST /events/:id/restore`). */
export interface RestoredEvent {
  event: Event
  /** The ids of the links that came back. */
  links: string[]
  lostLinks: Array<{ id: string; causeEventId: string; effectEventId: string; reason: string }>
  /** The arc it was in, when it could not go back into it. */
  releasedFromArc?: string
}

/** What an arc's deletion let go of (`DELETE /api/arcs/:id`), by id. */
export interface DeletedArc {
  /** Its child arcs, now where it was. */
  movedChildArcs: string[]
  /** Its events, now in no arc. */
  unassignedEvents: string[]
}

/** An arc whose deletion was taken back (`POST /api/arcs/:id/restore`). */
export interface RestoredArc {
  arc: Arc
  /** The ids of the events back in it, and of the arcs back under it. */
  events: string[]
  childArcs: string[]
  /** What it held and does not now: moved, changed or deleted since. */
  leftEvents: Array<{ id: string; reason: string }>
  leftChildArcs: Array<{ id: string; reason: string }>
  /** The arc it was under, when it could not go back there: it is top level. */
  releasedFromParent?: string
}

// Export Types
export type ExportJobStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled'

export interface ExportFilters {
  timeRange?: { start?: string; end?: string }
  actors?: string[]
  targets?: string[]
  arcIds?: string[]
  eventIds?: string[]
}

/** The files an export is made as: the export document, or a document to read, as Markdown or as a page. */
export type ExportFormat = 'json' | 'readable' | 'html'

/** How many of each kind of record a file holds. */
export interface ExportCounts {
  events: number
  arcs: number
  relationships: number
  pressures: number
  /** How many records of the graph could not be read, so that the file does not have them; absent when all could. */
  unreadable?: number
}

export interface ExportJob {
  id: string
  type: 'export'
  status: ExportJobStatus
  progress: number
  createdAt: string
  startedAt?: string
  completedAt?: string
  result?: {
    /** Where to fetch the file once the job has completed: `/api/export/jobs/{id}/download`. */
    downloadUrl?: string
    /** What the file is and holds; a job from before the server recorded it has `graphId` and `scope` alone. */
    summary?: {
      graphId?: string
      /** The graph's name when the file was made. */
      graphName?: string
      scope?: 'full' | 'filtered'
      format?: ExportFormat
      filters?: ExportFilters
      /** The calendars of the file's dates, with `filters`; null for none. */
      calendar?: GraphCalendar | null
      counts?: ExportCounts
      /** In bytes. */
      size?: number
      /** What the file changes or leaves out so that it can be imported. */
      adjustments?: ExportAdjustmentCounts
    }
    errors?: string[]
    warnings?: string[]
  }
  error?: string
}

export interface CreateExportJobRequest {
  graphId: string
  /** `json` when it is left out. */
  format?: ExportFormat
  scope: 'full' | 'filtered'
  filters?: ExportFilters
  includeProvenance?: boolean
  webhook?: string
}

/** How many records an export changed or left out, of each kind; none is absent. */
export type ExportAdjustmentCounts = Partial<
  Record<
    | 'arcsLifted'
    | 'arcsRelevelled'
    | 'eventsUnplaced'
    | 'scoresReset'
    | 'otherChanges'
    | 'eventsLeftOut'
    | 'arcsLeftOut'
    | 'linksLeftOut'
    | 'pressuresLeftOut'
    | 'unreadable',
    number
  >
>

/** What an export changed or left out so that it can be imported, each original whole (docs/export-format.md). */
export interface ExportAdjustments {
  counts: ExportAdjustmentCounts
  changed: Array<{ type: string; id: string; reasons: string[]; original: Record<string, unknown> }>
  /** `record` is null for one the server could not read. */
  leftOut: Array<{ type: string; id: string; reasons: string[]; record: Record<string, unknown> | null }>
}

/**
 * "1.0" is an export whose dates all lie within a Date's range; "1.1" holds a
 * date beyond it (expanded ISO years). Both are read (docs/export-format.md).
 */
export type AlthistoryExportVersion = '1.0' | '1.1'

export interface AlthistoryExport {
  version: AlthistoryExportVersion
  metadata: {
    graphId: string
    graphName: string
    description?: string
    exportedAt: string
    sourceVersion: string
    graphVersion: number
    checksum: string
    filters?: ExportFilters
    /** The exported graph's world calendar, when it has one (docs/export-format.md). */
    calendar?: GraphCalendar
    /** Present when the graph holds records an import would refuse. */
    adjustments?: ExportAdjustments
  }
  data: {
    events: Array<{
      id: string
      description: string
      actor: string
      target: string
      timestamp: string
      metadata?: Record<string, unknown>
    }>
    arcs: Array<{
      id: string
      name: string
      description: string
      start_time: string
      end_time: string
      level: number
      parent_arc_id: string | null
    }>
    causalRelationships: Array<{
      id: string
      cause_event_id: string
      effect_event_id: string
      weight: number
      evidence: string
      confidence: number
      relationship_type: 'direct' | 'indirect' | 'contributory'
    }>
    inferredPressures: Array<{
      id: string
      description: string
      confidence_score: number
      pressure_type: 'economic' | 'social' | 'environmental' | 'political'
      evidence_event_ids: string[]
      affected_arc_ids: string[]
    }>
  }
}

export interface ExportValidationResult {
  valid: boolean
  errors: string[]
  warnings: string[]
}

// Import Types
export type ImportMode = 'merge' | 'replace' | 'create-new'
export type ConflictResolution = 'skip' | 'overwrite' | 'rename'
// A cause after its effect is not a conflict to settle: the import refuses it (CAUSAL_PARADOX).
export type ImportConflictType = 'duplicate-id' | 'temporal-violation' | 'orphan-reference' | 'arc-boundary-violation'

export interface ImportError {
  path: string
  message: string
  code: string
  /**
   * The server sets it on a refusal of the graph a merge ends with that a
   * choice on one of its conflicts could change (it involves an entity with a
   * conflict: an id the graph holds, or a new arc outside its parent).
   */
  settleable?: boolean
}

export interface ImportWarning {
  path: string
  message: string
  code: string
}

export interface ImportSummary {
  eventCount: number
  arcCount: number
  relationshipCount: number
  pressureCount: number
  crossRefCount: number
  temporalRange?: { start: string; end: string }
  actors: string[]
}

export interface ImportValidationResult {
  valid: boolean
  errors: ImportError[]
  warnings: ImportWarning[]
  summary: ImportSummary
}

export interface ImportConflict {
  id: string
  type: ImportConflictType
  severity: 'error' | 'warning'
  entityType: 'event' | 'arc' | 'relationship' | 'pressure'
  entityId: string
  existingEntity?: Record<string, unknown>
  incomingEntity: Record<string, unknown>
  suggestedResolution: ConflictResolution
  message: string
  /** The graph already holds the same record, so there is nothing to choose. */
  identical?: true
}

export interface EntityCounts {
  events: number
  arcs: number
  relationships: number
  pressures: number
}

export interface ImportPreview {
  toCreate: EntityCounts
  toUpdate: EntityCounts
  /** What the graph already holds and keeps as it is. */
  toSkip?: EntityCounts
  toDelete: EntityCounts
  conflicts: ImportConflict[]
  /** Why the import would be refused as it stands. */
  errors?: ImportError[]
  warnings: ImportWarning[]
}

export interface ImportOptions {
  graphId?: string
  mode: ImportMode
  conflictResolution: ConflictResolution | 'manual'
  manualResolutions?: Record<string, ConflictResolution>
}

export interface ImportResult {
  success: boolean
  graphId: string
  graphVersion: number
  imported: EntityCounts
  /** `imported` as what is new and what the graph held already. */
  created?: EntityCounts
  updated?: EntityCounts
  skipped: EntityCounts
  deleted: EntityCounts
  errors: ImportError[]
  warnings: ImportWarning[]
  jobId?: string
}

export interface ImportJob {
  id: string
  status: 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled'
  progress: number
  /** Human-readable progress message from backend */
  progressMessage?: string
  /** While its records are being written: how many of them are. */
  records?: { done: number; total: number }
  createdAt: string
  startedAt?: string
  completedAt?: string
  result?: ImportResult
  error?: string
  /** False once it is saving its result, once a cancel was asked for, and once it has ended. */
  cancellable?: boolean
  /** A cancel was asked for, and it has not stopped yet. */
  cancelling?: boolean
}

export interface AsyncImportResponse {
  success: true
  jobId: string
  message: string
  async: true
}

/** Response shape for synchronous imports */
export interface SyncImportResponse extends ImportResult {
  async: false
}

/** Union type for execute import API response */
export type ExecuteImportResponse = AsyncImportResponse | SyncImportResponse

// Extended types for UI state management
export interface UIState {
  sidebarCollapsed: boolean
  filterPanelOpen: boolean
  activeModal: string | null
  dragState: {
    isDragging: boolean
    dragType: 'event' | 'arc' | null
    draggedItemId: string | null
  }
  selectionState: {
    isSelecting: boolean
    selectionType: 'single' | 'multiple' | 'range'
    selectionBox: {
      startX: number
      startY: number
      endX: number
      endY: number
    } | null
  }
}

// API Key Management Types
export type Permission =
  | 'read:events'
  | 'write:events'
  | 'read:arcs'
  | 'write:arcs'
  | 'read:relationships'
  | 'write:relationships'
  | 'read:graphs'
  | 'write:graphs'
  | 'export'
  | 'import'
  | 'ingest'
  | 'generate'
  | 'admin'

export interface RateLimitConfig {
  requestsPerMinute: number
  requestsPerHour: number
  requestsPerDay: number
  batchSizeLimit: number
  concurrentStreams: number
}

export interface ApiKey {
  id: string
  name: string
  keyPrefix: string
  permissions: Permission[]
  rateLimit: RateLimitConfig
  allowedGraphs: string[] | '*'
  createdAt: string
  lastUsedAt?: string
  expiresAt?: string
  isActive: boolean
  revokedAt?: string
  /** The id of the key that made this one; absent on older keys. */
  createdBy?: string
  /** The server's own key (ADMIN_API_KEY), which no rate limit applies to. */
  rateLimitExempt?: boolean
  metadata?: Record<string, unknown>
}

export interface CreateApiKeyRequest {
  name: string
  permissions: Permission[]
  rateLimit?: Partial<RateLimitConfig>
  allowedGraphs?: string[] | '*'
  expiresAt?: string
}

export interface CreateApiKeyResponse {
  id: string
  key: string // Full key, shown only once
  keyPrefix: string
  name: string
  permissions: Permission[]
  rateLimit: RateLimitConfig
  allowedGraphs?: string[] | '*'
  createdAt: string
}

export interface UpdateApiKeyRequest {
  name?: string
  permissions?: Permission[]
  rateLimit?: Partial<RateLimitConfig>
  allowedGraphs?: string[] | '*'
  /** A new expiry (ISO 8601, with its zone), or null for none. */
  expiresAt?: string | null
  /** `false` revokes the key, for good. */
  isActive?: boolean
}

export interface ApiKeyStats {
  total: number
  active: number
  inactive: number
  expired: number
}

/**
 * The rate limits configured on an API key.
 *
 * Mirrors `RateLimitConfig` in `timeline/src/models/ApiKey.ts`.
 */
export interface ApiKeyRateLimit {
  requestsPerMinute: number
  requestsPerHour: number
  requestsPerDay: number
  batchSizeLimit: number
  concurrentStreams: number
}

/**
 * How much of a rate limit window has been used.
 */
export interface ApiKeyUsageWindow {
  /** The number of requests counted in this window. */
  count: number
  /**
   * When the window resets, as a millisecond timestamp.
   *
   * Null when no window is running: either the key was never used, or the
   * window it used has ended.
   */
  resetAt: number | null
}

/** The requests one API key made in one clock hour. */
export interface ApiKeyUsageBucket {
  /** When the hour starts (epoch ms). */
  start: number
  count: number
}

/**
 * The current usage of one API key.
 *
 * The shape of `GET /api/keys/:id/usage`.
 */
export interface ApiKeyUsage {
  keyId: string
  rateLimit: ApiKeyRateLimit
  /**
   * True for the server's own key (ADMIN_API_KEY): no rate limit applies to
   * it, and the rate limiter does not count it, so its windows and history
   * are always empty.
   */
  rateLimitExempt?: boolean
  currentUsage: {
    minute: ApiKeyUsageWindow
    hour: ApiKeyUsageWindow
    day: ApiKeyUsageWindow
  }
  /**
   * The requests in each clock hour of the last 24, oldest first (Req 20.4).
   * Absent from a server that does not keep it.
   */
  history?: ApiKeyUsageBucket[]
}

// Web Ingestion Types (Req 19). Mirrors the shapes returned by
// `timeline/src/services/ingestion/types.ts`; the frontend bundle cannot import
// from the timeline package, so these are declared here.
export type ExtractionSourceType = 'wikipedia' | 'wikidata' | 'text' | 'llm'

/** Where an extracted entity came from, recorded on every extracted entity. */
export interface ExtractionSource {
  type: ExtractionSourceType
  url?: string
  articleTitle?: string
  wikidataId?: string
  extractedAt: string
}

export interface ExtractedEvent {
  tempId: string
  description: string
  actor: string
  target: string
  timestamp: string
  /** How much of the date the source stated; absent means a full date. */
  datePrecision?: 'day' | 'month' | 'year'
  /** The year was written with no BC or AD and under four digits: the era it was read with. */
  eraAssumed?: 'BC' | 'AD'
  /** The world calendar a month or year was given in. */
  dateCalendar?: string
  confidence: number
  source: ExtractionSource
  selected: boolean
  edited: boolean
}

export interface ExtractedArc {
  tempId: string
  name: string
  description: string
  start_time: string
  end_time: string
  level: number
  confidence: number
  source: ExtractionSource
  selected: boolean
  edited: boolean
}

export interface ExtractedRelationship {
  tempId: string
  causeEventTempId: string
  effectEventTempId: string
  weight: number
  confidence: number
  reasoning: string
  source: ExtractionSource
  selected: boolean
}

/** Provenance record attached to an extraction. */
export interface IngestionSourceRecord {
  id: string
  type: 'wikipedia' | 'wikidata' | 'manual' | 'import' | 'llm-generated' | 'text-extraction'
  url?: string
  accessedAt?: string
  confidence: number
  entityIds: string[]
}

export interface ExtractionResult {
  events: ExtractedEvent[]
  arcs: ExtractedArc[]
  relationships: ExtractedRelationship[]
  sources: IngestionSourceRecord[]
  overallConfidence: number
  /** Pattern text extraction: sentences with no recognised date, left out. */
  skippedSentences?: number
  /** The skipped sentences themselves (up to 20), to show and date them. */
  skippedSentenceTexts?: string[]
  /** Wikidata: results that became no event, counted by reason. Absent when none were left out. */
  droppedRows?: DroppedRows
  /** Dates written in full that do not exist, left out rather than changed. */
  impossibleDates?: Array<{ date: string; sentence: string }>
  /**
   * Why the configured language model's reading is missing, or only partly
   * here (a refused key, a retired model, an answer cut off at its token
   * limit). Absent when the model answered, or when none is configured.
   */
  llmError?: string
}

export interface DroppedRows {
  /** Wikidata results left out (one per place of an item, so possibly more than the items). */
  total: number
  reasons: Array<{
    reason: 'no-date' | 'unreadable' | 'before-timeline' | 'after-timeline' | 'outside-range' | 'below-confidence'
    count: number
    /** Distinct Wikidata items among the results. */
    items: number
    /** Wikidata ids of those items, the first ten. */
    itemIds: string[]
    /** Completes "N Wikidata results were left out: ...". */
    description: string
  }>
}

export interface IngestionValidationIssue {
  entityTempId: string
  entityType: 'event' | 'arc' | 'relationship'
  severity: 'error' | 'warning'
  message: string
}

/** Result of an extraction, held for review before import. */
export interface IngestionPreview {
  jobId: string
  status: 'review'
  extraction: ExtractionResult
  validationIssues: IngestionValidationIssue[]
}

/** Response returned by the synchronous ingest endpoints. */
export interface IngestResponse extends IngestionPreview {
  estimatedPages?: number
}

/** Editable fields, spanning both event and arc shapes. */
export type ExtractedEdit = Partial<ExtractedEvent> & Partial<ExtractedArc>

export type WikidataQueryType = 'historical-events' | 'person-timeline' | 'custom'

export interface WikipediaIngestOptions {
  followLinks?: boolean
  /** Clamped to the spec maximum of 3 by the backend. */
  linkDepth?: number
  /** Regular expression (as a string) applied to linked article titles. */
  linkFilter?: string
  /** Upper bound on pages fetched when link following is enabled. */
  maxPages?: number
}

export interface WikipediaIngestRequest {
  url: string
  strategy?: 'wikipedia' | 'auto'
  options?: WikipediaIngestOptions
  /** The graph the extraction is bound for, sent as `X-Graph-Id` (not in the body), as for text. */
  targetGraphId?: string
}

export interface WikidataIngestRequest {
  queryType: WikidataQueryType
  parameters?: Record<string, string>
  customQuery?: string
  limit?: number
  context?: { defaultTimeRange?: { start: string; end: string } }
  /** The graph the extraction is bound for, sent as `X-Graph-Id` (not in the body), as for text. */
  targetGraphId?: string
}

export interface TextIngestContext {
  defaultActors?: string[]
  defaultTimeRange?: { start: string; end: string }
  locale?: string
}

export interface TextIngestRequest {
  text: string
  useLLM?: boolean
  context?: TextIngestContext
  /**
   * The graph the text is bound for, sent as `X-Graph-Id` (not in the body).
   * A graph with a world calendar has the model read the text's dates in it.
   */
  targetGraphId?: string
}

export interface ApproveIngestionRequest {
  approvedEventIds?: string[]
  approvedArcIds?: string[]
  approvedRelationshipIds?: string[]
  edits?: Record<string, ExtractedEdit>
  targetGraphId?: string
  mode?: ImportMode
  conflictResolution?: ConflictResolution
  userId?: string
  /** Import a review again although an earlier import of it may have written. */
  confirmReimport?: boolean
}

export interface IngestionJobStatus {
  id: string
  source: ExtractionSourceType
  status: 'review' | 'imported' | 'failed'
  createdAt: string
  updatedAt: string
  validationIssues: IngestionValidationIssue[]
  importResult?: ImportResult
}

export * from './stream'
export * from './simulation'
