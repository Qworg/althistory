/**
 * Graph model for multi-graph management with Git-like versioning
 */

import { type GraphCalendar, type WorldCalendarSet, storedCalendarSet } from '@althistory/calendar';

export type { GraphCalendar, WorldCalendarSet } from '@althistory/calendar';

/** A calendar as a request may give it: a set, or the earlier form (a relabelled Gregorian calendar). */
export type CalendarInput = WorldCalendarSet | GraphCalendar;

/**
 * Represents a historical graph containing events, arcs, and relationships
 */
export interface IGraph {
  /** Unique identifier for the graph */
  id: string;
  /** Human-readable name */
  name: string;
  /** Optional description */
  description?: string;
  /** When the graph was created */
  createdAt: string;
  /** When the graph was last modified */
  updatedAt: string;
  /** Current version number (incremented on each change) */
  version: number;
  /** Parent graph ID if this is a branch */
  parentGraphId?: string;
  /**
   * The parent graph's version that this branch forked from. It names a real
   * version in `parentGraphId`, so `checkout(parentGraphId, branchPoint)`
   * recovers the tree the branch started from. `null` means the parent had no
   * versions when the branch was created.
   *
   * This is the merge base a three-way merge would need. The current merge is a
   * two-way diff and does not read it yet (see `GraphService.mergeGraph`); it is
   * recorded so that a three-way merge is possible later.
   */
  branchPoint?: number | null;
  /** Graph status */
  status: GraphStatus;
  /** Computed metadata */
  metadata: GraphMetadata;
  /**
   * The world's own calendar, for an invented history: how stored years are
   * shown (see `@althistory/calendar`). Absent means plain Gregorian years.
   */
  calendar?: WorldCalendarSet;
}

/**
 * `copying`: a copy is still filling the graph (#47). It is not listed, opened,
 * read or written until the copy completes and makes it `active`.
 */
export type GraphStatus = 'active' | 'archived' | 'deleted' | 'copying';

export interface GraphMetadata {
  eventCount: number;
  arcCount: number;
  relationshipCount: number;
  pressureCount: number;
  temporalRange?: {
    start: string;
    end: string;
  };
  actors?: string[];
  /** The tree hash of the head these were computed from. */
  headTree?: string;
}

/**
 * Graph class with validation and utility methods
 */
export class Graph implements IGraph {
  public readonly id: string;
  public readonly name: string;
  public readonly description?: string;
  public readonly createdAt: string;
  public readonly updatedAt: string;
  public readonly version: number;
  public readonly parentGraphId?: string;
  public readonly branchPoint?: number | null;
  public readonly status: GraphStatus;
  public readonly metadata: GraphMetadata;
  public readonly calendar?: WorldCalendarSet;
  /**
   * The calendar exactly as it was stored. `calendar` is what of it still
   * checks out; this is what is written back when nothing sets a new one, so
   * a field a newer rule refuses is not lost to an unrelated edit (a rename),
   * and comes back if the rule is relaxed.
   */
  private readonly calendarAsStored: unknown;

  constructor(data: CreateGraphData & { id?: string }) {
    this.id = data.id || this.generateId();

    const validation = Graph.validate(data);
    if (!validation.isValid) {
      throw new Error(`Graph validation failed: ${validation.errors.join(', ')}`);
    }

    this.name = data.name.trim();
    this.description = data.description?.trim();
    this.createdAt = data.createdAt || new Date().toISOString();
    this.updatedAt = data.updatedAt || this.createdAt;
    this.version = data.version ?? 0;
    this.parentGraphId = data.parentGraphId;
    this.branchPoint = data.branchPoint;
    this.status = data.status || 'active';
    this.metadata = data.metadata || {
      eventCount: 0,
      arcCount: 0,
      relationshipCount: 0,
      pressureCount: 0,
    };
    // Everything that writes a calendar checks it first (GraphService, the
    // importers, the generator). One that still does not check out was written
    // by hand or under other limits: the fields that no longer check out are
    // dropped (see `storedCalendar`), rather than making the graph unreadable,
    // since a calendar only changes how dates are shown.
    this.calendarAsStored = data.calendar;
    this.calendar = storedCalendarSet(data.calendar) ?? undefined;
  }

  /**
   * Validates graph data
   */
  static validate(data: Partial<CreateGraphData>): GraphValidationResult {
    const errors: string[] = [];

    if (!data.name || typeof data.name !== 'string' || data.name.trim().length === 0) {
      errors.push('Name is required and must be a non-empty string');
    }

    if (data.name && data.name.length > 255) {
      errors.push('Name must be 255 characters or less');
    }

    if (data.description && data.description.length > 2000) {
      errors.push('Description must be 2000 characters or less');
    }

    if (data.status && !['active', 'archived', 'deleted', 'copying'].includes(data.status)) {
      errors.push('Status must be active, archived, deleted or copying');
    }

    return {
      isValid: errors.length === 0,
      errors,
    };
  }

  /**
   * Creates a copy with updated properties
   */
  update(updates: UpdateGraphData): Graph {
    return new Graph({
      id: this.id,
      name: updates.name ?? this.name,
      description: updates.description ?? this.description,
      createdAt: this.createdAt,
      updatedAt: new Date().toISOString(),
      version: this.version + 1,
      parentGraphId: this.parentGraphId,
      branchPoint: this.branchPoint,
      status: updates.status ?? this.status,
      metadata: updates.metadata ?? this.metadata,
      // `null` clears the calendar; `undefined` keeps it, as it was stored.
      calendar:
        updates.calendar === null
          ? undefined
          : (updates.calendar ?? (this.calendarAsStored as WorldCalendarSet | undefined)),
    });
  }

  /**
   * Creates a branch of this graph
   */
  branch(name: string, description?: string, branchPoint?: number | null): Graph {
    return new Graph({
      name,
      description,
      parentGraphId: this.id,
      // An explicit fork point (the parent's version-repository head at branch
      // time, supplied by GraphRepository) wins. When it is omitted, this
      // graph's own metadata version is the only answer available, which is
      // what direct model callers get.
      branchPoint: branchPoint === undefined ? this.version : branchPoint,
      status: 'active',
      metadata: { ...this.metadata },
      // A branch is the same world, so it counts years the same way. It is a
      // new graph, so it starts from what checks out, as a copy does.
      calendar: this.calendar,
    });
  }

  /**
   * Converts to plain object
   */
  toJSON(): IGraph {
    return {
      id: this.id,
      name: this.name,
      description: this.description,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      version: this.version,
      parentGraphId: this.parentGraphId,
      branchPoint: this.branchPoint,
      status: this.status,
      metadata: this.metadata,
      ...(this.calendar ? { calendar: this.calendar } : {}),
    };
  }

  /**
   * The graph as it is written to storage: {@link toJSON}, with the calendar
   * as it was stored rather than what of it still checks out.
   */
  toStoredJSON(): IGraph {
    const { calendar: _shown, ...rest } = this.toJSON();
    return this.calendarAsStored === undefined
      ? rest
      : { ...rest, calendar: this.calendarAsStored as WorldCalendarSet };
  }

  private generateId(): string {
    return `graph_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
  }
}

export interface CreateGraphData {
  name: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
  version?: number;
  parentGraphId?: string;
  branchPoint?: number | null;
  status?: GraphStatus;
  metadata?: GraphMetadata;
  /** As stored: a set, or a calendar written in the earlier form (read as a set). */
  calendar?: CalendarInput;
}

export interface UpdateGraphData {
  name?: string;
  description?: string;
  status?: GraphStatus;
  metadata?: GraphMetadata;
  /** A new calendar, or `null` to remove it. */
  calendar?: CalendarInput | null;
}

export interface GraphValidationResult {
  isValid: boolean;
  errors: string[];
}

/**
 * Request/Response types for API
 */
export interface CreateGraphRequest {
  name: string;
  description?: string;
  calendar?: CalendarInput;
}

export interface UpdateGraphRequest {
  name?: string;
  description?: string;
  status?: 'active' | 'archived';
  /** A new calendar, or `null` to remove it. */
  calendar?: CalendarInput | null;
  /**
   * With `calendar`: what to keep when the graph's dates would read
   * differently, the `moments` (the default) or the dates as `written`.
   */
  keepDates?: 'moments' | 'written';
  /** With `calendar`: that dates may read differently. Without it such a change is refused. */
  confirmDateChanges?: boolean;
}

export interface BranchGraphRequest {
  name: string;
  description?: string;
}

export type ConflictResolution = 'keep-target' | 'keep-source' | 'manual';

export interface MergedResolution {
  strategy: 'merged';
  value: Record<string, unknown>;
}

/**
 * A resolution value that actually resolves one conflict: keep-target,
 * keep-source, or a blended payload providing the merged entity values.
 */
export type ManualResolution = 'keep-target' | 'keep-source' | MergedResolution;

/**
 * True only for a value that can actually resolve one conflict.
 */
export function isManualResolution(value: unknown): value is ManualResolution {
  if (value === 'keep-target' || value === 'keep-source') {
    return true;
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { strategy?: unknown }).strategy === 'merged' &&
    typeof (value as { value?: unknown }).value === 'object' &&
    (value as { value?: unknown }).value !== null &&
    !Array.isArray((value as { value?: unknown }).value)
  ) {
    return true;
  }
  return false;
}

/**
 * Lists the entries in a caller-supplied `manualResolutions` map whose value is
 * not a valid ManualResolution ('keep-source', 'keep-target', or { strategy: 'merged', value: { ... } }).
 * Returns `['<map>']` when the map is present but is not a plain object, and an empty array when the map is
 * absent or every entry is valid.
 */
export function findInvalidManualResolutions(manualResolutions: unknown): string[] {
  if (manualResolutions === undefined) return [];
  if (manualResolutions === null || typeof manualResolutions !== 'object' || Array.isArray(manualResolutions)) {
    return ['<map>'];
  }
  const invalid: string[] = [];
  for (const [key, value] of Object.entries(manualResolutions as Record<string, unknown>)) {
    if (!isManualResolution(value)) invalid.push(key);
  }
  return invalid;
}

export interface MergeGraphRequest {
  sourceGraphId: string;
  /**
   * How to reconcile entities that differ in both graphs. The HTTP route
   * requires this field; it is optional in the service contract so that a
   * caller who omits it gets a defined outcome rather than an undefined one:
   * a merge with conflicts is refused (`success: false` plus the conflict
   * list), a merge with no conflicts proceeds (there is nothing to resolve).
   */
  conflictResolution?: ConflictResolution;
  /**
   * Per-conflict resolutions keyed `${entityType}:${entityId}`, consulted only
   * when `conflictResolution === 'manual'`. Values are validated at both the
   * service and route boundaries: an entry that is not exactly `keep-source` or
   * `keep-target` (`null`, `''`, any other string) is rejected with a
   * `ValidationError` rather than ignored, because ignoring it would fall
   * through to keep-target and silently discard the source edit.
   */
  manualResolutions?: Record<string, ManualResolution>;
  /**
   * Report what the merge would do without committing it. A dry run returns the
   * conflicts it found (if any) and never writes a version, so the UI can show a
   * pre-merge diff and only then ask the caller to resolve. Because a preview
   * applies nothing, it is well-defined even when `manualResolutions` is empty.
   */
  dryRun?: boolean;
}

/**
 * Cross-graph reference types
 */
export interface EntityRef {
  graphId: string;
  entityType: 'event' | 'arc';
  entityId: string;
}

export interface CrossGraphCausalRelationship {
  id: string;
  causeRef: EntityRef | string;
  effectRef: EntityRef | string;
  weight: number;
  evidence: string;
  confidence: number;
  relationship_type: 'direct' | 'indirect' | 'contributory';
  isCrossGraph: boolean;
}

/**
 * Git-like versioning types
 */
export type EntityType = 'event' | 'arc' | 'relationship' | 'pressure';

export interface ContentObject {
  type: EntityType;
  data: Record<string, unknown>;
}

export interface TreeObject {
  events: Record<string, string>;
  arcs: Record<string, string>;
  relationships: Record<string, string>;
  pressures: Record<string, string>;
}

export type VersionOperation = 'create' | 'update' | 'delete' | 'import' | 'merge' | 'branch' | 'rollback';

export interface VersionChange {
  type: EntityType;
  id: string;
  hash: string;
  prevHash?: string;
}

/**
 * A parent of a merge commit that lives in another graph.
 *
 * Version numbers are allocated per graph, so a bare number does not identify a
 * version: the graph id is part of the identity. The merge target's own
 * predecessor is already `VersionRef.parentVersion`; `VersionRef.mergeParent`
 * names the source graph's head version that was merged in.
 */
export interface MergeParent {
  graphId: string;
  version: number | null;
}

/** A graph's calendars before and after a version that changed them. */
export interface CalendarChange {
  before: WorldCalendarSet | null;
  after: WorldCalendarSet | null;
}

export interface VersionRef {
  graphId: string;
  version: number;
  timestamp: string;
  parentVersion: number | null;
  /**
   * Set only on merge commits, where `parentVersion` is the first parent (the
   * merge target's head at merge time) and this is the second parent (the
   * source graph's head version that the merge diffed). Absent on every
   * single-parent commit, so existing version records keep their exact shape.
   */
  mergeParent?: MergeParent;
  /**
   * Set when the version changed the graph's calendars: those before and
   * after (`null`: none). The calendars are the graph's, not its tree's, so
   * restoring a version from before the change reads them here.
   */
  calendarChange?: CalendarChange;
  operation: VersionOperation;
  description?: string;
  /**
   * A name the author gave this version ("Before the clerks' strike"). Kept
   * beside the version record (labels.json), not in it: records are
   * content-addressed and never rewritten. Absent when unnamed.
   */
  label?: string;
  userId?: string;
  changes: {
    added: VersionChange[];
    modified: VersionChange[];
    deleted: VersionChange[];
  };
  treeHash: string;
}

export interface PackFile {
  id: string;
  createdAt: string;
  versionRange: {
    start: number;
    end: number;
  };
  objects: Record<string, ContentObject>;
  trees: Record<string, TreeObject>;
  versions: VersionRef[];
}

/**
 * Merge conflict types
 */
export interface MergeConflict {
  entityType: EntityType;
  entityId: string;
  sourceVersion: Record<string, unknown>;
  targetVersion: Record<string, unknown>;
  /**
   * Reserved for a three-way diff. The current merge is a two-way diff of the
   * source tree against the target tree and never populates this field; it is
   * kept optional so a future three-way implementation does not change the
   * conflict shape.
   */
  baseVersion?: Record<string, unknown>;
  suggestedResolution: ManualResolution;
}

export type MergeAnomalyType =
  | 'causal_cycle'
  | 'temporal_inversion'
  | 'orphan_relationship'
  /**
   * A reference from an arc (to its parent) or a pressure (to the events and
   * arcs it rests on) that names an entity the merged graph does not contain.
   */
  | 'orphan_reference'
  /** A cycle in the arc hierarchy (an arc whose ancestor chain returns to it). */
  | 'arc_cycle';

export interface MergeAnomaly {
  type: MergeAnomalyType;
  message: string;
  details?: Record<string, unknown>;
}

export interface MergeResult {
  success: boolean;
  /**
   * The conflicts found between the two graphs. Present on failure (the caller
   * must resolve them) and on success (the conflicts the strategy resolved).
   */
  conflicts?: MergeConflict[];
  /**
   * Structural or temporal anomalies detected when combining the two graphs
   * (causal cycles, temporal inversions, orphaned relationships).
   */
  anomalies?: MergeAnomaly[];
  mergedGraph?: IGraph;
  newVersion?: number;
  /**
   * True when the result describes a preview (`request.dryRun`) rather than a
   * committed merge. A successful dry run carries no `newVersion`.
   */
  dryRun?: boolean;
}
