import { compareInstants, msApart, toInstant } from '@althistory/calendar';

/** -1, 0 or 1, exactly (docs/specs/deep-time.md, Req 3); null when either names no moment. */
function orderOf(a: Date, b: Date): -1 | 0 | 1 | null {
  return Number.isNaN(a.getTime()) || Number.isNaN(b.getTime()) ? null : compareInstants(a, b);
}

/**
 * Validation API routes for checking data integrity
 */

import { bodyInstant, requestCalendar, withReadDates } from '../worldDates';
import { Router, Response, RequestHandler } from 'express';
import {
  AuthenticatedRequest,
  authenticate,
  requireAuth,
  rateLimit,
  requireGraphId,
  resolveGraphContext,
  authorizeGraphAccess,
  authorize,
  authorizeAny,
  asyncHandler,
  scopeToGraphWhenNamed,
} from '../middleware';
import { IEvent } from '@/models/Event';
import { IArc } from '@/models/Arc';
import { isTemporalInversion } from '@/utils/causalOrder';
import { ValidationError } from '@/utils/errors';
import { sendError } from '@/api/errorResponse';
import { hasLinkEvidence, LINK_EVIDENCE_REQUIRED } from '@/utils/linkEvidence';
import { momentText } from '@/services/ArcHierarchyService';
import {
  type ArcSpan,
  arcSpan,
  distanceOutside,
  confidenceProblem,
  isScore,
  metadataProblem,
  placedEvent,
  placementMessage,
  placementProblems,
  suppliedIdProblem,
} from '@/services/entityRules';
import { isArcLevel } from '@/models/Arc';
import { missingGraphs } from '@/services/exportable';
import { sharedHistoryCheck } from '@/services/historyCheck';
import { stronglyConnected, successors } from '@/services/importPlan';
import { EMPTY_GRAPH, liveGraph } from '@/services/storedGraph';
import { LINK_TYPE_MESSAGE, overTextLimits, readLinkType } from '@/utils/inputLimits';

export const validateRoutes = Router();

// Extended Arc interface for validation input (may include parent reference)
interface ValidationArc extends IArc {
  parent_arc_id?: string;
}

interface ValidationRequest {
  events?: IEvent[];
  arcs?: ValidationArc[];
  relationships?: Array<{
    id?: string;
    cause_event_id: string;
    effect_event_id: string;
    causeGraphId?: string;
    effectGraphId?: string;
    weight?: number;
    confidence?: number;
    relationship_type?: unknown;
  }>;
  checks?: Array<'temporal' | 'causal' | 'referential' | 'data' | 'all'>;
}

interface IncrementalValidationRequest {
  additions?: {
    events?: IEvent[];
    arcs?: ValidationArc[];
    relationships?: Array<{
      id?: string;
      cause_event_id: string;
      effect_event_id: string;
      weight?: number;
      confidence?: number;
      evidence?: unknown;
      relationship_type?: unknown;
    }>;
  };
}

/** Why a number is refused as a date, as the write routes say it (#86). */
function numberNote(value: unknown): string {
  return typeof value === 'number' ? ' (a number is not read as a date; send text, ISO 8601 such as "1776-07-04")' : '';
}

/** The lists a body gives (`where` names them), each an array of objects: anything else is a 400. */
function assertLists(body: Record<string, unknown>, where = ''): void {
  for (const kind of ['events', 'arcs', 'relationships'] as const) {
    const list = body[kind];
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new ValidationError(`${where}${kind} must be an array`, `${where}${kind}`, list);
    const at = list.findIndex((item) => typeof item !== 'object' || item === null || Array.isArray(item));
    if (at >= 0) {
      throw new ValidationError(`${where}${kind}[${at}] must be an object`, `${where}${kind}[${at}]`, list[at]);
    }
  }
}

/** The parent an arc names: `parent_arc_id`, or the `metadata.parentArcId` that `GET /api/arcs` answers with. */
function parentOf(arc: ValidationArc): string | undefined {
  const parent: unknown = arc.parent_arc_id ?? arc.metadata?.parentArcId;
  return typeof parent === 'string' && parent !== '' ? parent : undefined;
}

/**
 * What is wrong with an entity's own fields, whatever it is placed in:
 * `refused` by a write and an import alike, or by a write alone (`writeOnly`).
 */
function fieldProblems(
  entity: IEvent | ValidationArc,
  required: readonly string[],
  limited: Parameters<typeof overTextLimits>[1]
): { refused: string[]; writeOnly: string[] } {
  const fields = entity as unknown as Record<string, unknown>;
  const missing = required.filter((field) => !fields[field]);
  const idProblem = suppliedIdProblem(entity.id);
  const idIsText = typeof entity.id === 'string' && entity.id !== '';
  const metadata = metadataProblem(entity.metadata);
  // An import keeps an `arcId` that is no text, which places the event nowhere.
  const isObject = typeof entity.metadata === 'object' && !Array.isArray(entity.metadata);
  const texts = (...problems: Array<string | undefined>) => problems.filter((text) => text !== undefined);
  return {
    refused: [
      ...(missing.length > 0 ? [`Missing required fields: ${missing.join(', ')}`] : []),
      ...texts(isObject ? undefined : metadata, idIsText ? undefined : idProblem),
    ],
    writeOnly: [
      ...overTextLimits(fields, limited),
      ...texts(isObject ? metadata : undefined, confidenceProblem(entity), idIsText ? idProblem : undefined),
    ],
  };
}

/** Why an arc's level, when it gives one, does not fit where it is: the importer's rule. */
function levelProblem(arc: ValidationArc, parent: { name?: unknown; level?: unknown } | undefined): string | undefined {
  const level: unknown = arc.level;
  if (level === undefined || level === null) return undefined;
  if (!isArcLevel(level)) return 'level must be a whole number, 0 or more';
  if (parentOf(arc) === undefined) return level === 0 ? undefined : `An arc with no parent is at level 0, not ${level}`;
  if (!parent || !isArcLevel(parent.level) || level === parent.level + 1) return undefined;
  return `Level ${level} is not one below its parent "${String(parent.name)}" (level ${parent.level})`;
}

/** The arcs that are their own ancestors. */
function arcsInLoops(arcs: readonly ValidationArc[]): Set<string> {
  const edges = arcs.flatMap((arc) => {
    const parent = parentOf(arc);
    return parent === undefined ? [] : [{ from: arc.id, to: parent }];
  });
  const component = stronglyConnected(successors(edges));
  const size = new Map<number, number>();
  for (const number of component.values()) size.set(number, (size.get(number) ?? 0) + 1);
  return new Set(
    edges.filter(({ from, to }) => from === to || (size.get(component.get(from)!) ?? 0) > 1).map(({ from }) => from)
  );
}

/** What is wrong with a link's scores, when it gives them. */
function scoreProblems(link: { weight?: unknown; confidence?: unknown }): string[] {
  return (['weight', 'confidence'] as const)
    .filter((field) => link[field] !== undefined && !isScore(link[field]))
    .map((field) => `${field} must be a number between 0 and 1`);
}

const KIND_NAMES = { event: 'an event', arc: 'an arc', relationship: 'a link', pressure: 'a pressure' } as const;

/** What is wrong with a link's type, when it gives one. */
function typeProblems(link: { relationship_type?: unknown }): string[] {
  const type = link.relationship_type;
  return type === undefined || type === null || readLinkType(type) !== undefined ? [] : [LINK_TYPE_MESSAGE];
}

/** An event or an arc whose own fields no write or import takes. */
interface DataError {
  type: 'data';
  entityType: 'event' | 'arc' | 'relationship';
  entityId: string;
  message: string;
}

interface TemporalError {
  type: 'temporal';
  entityType: 'event' | 'arc';
  entityId: string;
  message: string;
  details?: Record<string, unknown>;
}

interface CausalError {
  type: 'causal';
  relationshipId?: string;
  causeEventId: string;
  effectEventId: string;
  message: string;
  details?: Record<string, unknown>;
}

interface ReferentialError {
  type: 'referential';
  entityType: 'event' | 'arc' | 'relationship';
  entityId: string;
  referencedId: string;
  referencedType: 'event' | 'arc';
  message: string;
}

interface ValidationWarning {
  type: string;
  entityType?: string;
  entityId?: string;
  message: string;
}

interface SuggestedArc {
  name: string;
  description: string;
  start_time: string;
  end_time: string;
  eventIds: string[];
  confidence: number;
  reason: string;
}

interface CausalSuggestion {
  cause_event_id: string;
  effect_event_id: string;
  confidence: number;
  reason: string;
  relationship_type: 'direct' | 'indirect' | 'contributory';
}

interface ValidationResponse {
  valid: boolean;
  errors: {
    temporal: TemporalError[];
    causal: CausalError[];
    referential: ReferentialError[];
    /** Fields no import takes: missing text, metadata that is no object, an id given twice. */
    data: DataError[];
  };
  warnings: ValidationWarning[];
  suggestions?: {
    missingArcs: SuggestedArc[];
    missingRelationships: CausalSuggestion[];
  };
}

interface IncrementalValidationResponse {
  valid: boolean;
  conflicts: Array<{
    type: string;
    entityType: string;
    entityId: string;
    message: string;
    existingEntity?: Record<string, unknown>;
  }>;
  wouldCreate: {
    events: number;
    arcs: number;
    relationships: number;
  };
}

/**
 * Check the stored graph
 * GET /api/validate/graph
 *
 * What a person would want to know of a history as it stands: rules it breaks,
 * loops of causes, long gaps, events and arcs left on their own. `POST` judges
 * a dataset in the body instead. It names events, arcs and links, so it needs
 * all three permissions.
 */
validateRoutes.get(
  '/graph',
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  authorize('read:events', 'read:arcs', 'read:relationships') as RequestHandler,
  rateLimit() as RequestHandler,
  resolveGraphContext(),
  authorizeGraphAccess((req) => req.graphId) as RequestHandler,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const graphId = requireGraphId(req);
    const { graphRepository } = req.container;
    // The feed has a number for every change it announces, to an entity or a graph: while it stands, so does the graph.
    const state = `${graphId}@${req.container.changeFeedService.cursor}`;
    const calendar = await requestCalendar(req);
    const exists = async (id: string): Promise<boolean> => (await graphRepository.findById(id)) !== null;
    const check = await sharedHistoryCheck(state, async () => {
      const head = (await graphRepository.readHead(graphId))?.data ?? EMPTY_GRAPH;
      const live = await liveGraph(await req.container.graphScopedRepositories(graphId));
      return { graphId, head, live, calendar, missingGraphs: await missingGraphs(head, graphId, exists) };
    });
    res.json({ graphId, ...check });
  })
);

/**
 * Validate a graph dataset
 * POST /api/validate/graph
 * Requires at least one of: read:events, read:arcs, read:relationships
 */
validateRoutes.post(
  '/graph',
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  authorizeAny('read:events', 'read:arcs', 'read:relationships') as RequestHandler,
  rateLimit() as RequestHandler,
  // Its dates are read with the calendars of the graph an X-Graph-Id names.
  ...scopeToGraphWhenNamed(),
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const body: unknown = req.body;
    if (typeof body === 'object' && body !== null) assertLists(body as Record<string, unknown>);
    try {
      const request = (body ?? {}) as ValidationRequest;
      const checks = request.checks || ['all'];
      const runAllChecks = checks.includes('all');

      const response: ValidationResponse = {
        valid: true,
        errors: {
          temporal: [],
          causal: [],
          referential: [],
          data: [],
        },
        warnings: [],
        suggestions: {
          missingArcs: [],
          missingRelationships: [],
        },
      };

      // Dates read as every door reads them, with the graph's calendars.
      const calendar = await requestCalendar(req);
      const events = withReadDates(request.events, calendar, [['timestamp', 'start']]);
      const arcs = withReadDates(request.arcs, calendar, [
        ['start_time', 'start'],
        ['end_time', 'end'],
      ]);
      const relationships = request.relationships || [];

      // Build lookup maps
      const eventMap = new Map(events.map((e) => [e.id, e]));
      const arcMap = new Map(arcs.map((a) => [a.id, a]));

      // The entities' own fields, as every write judges them
      if (runAllChecks || checks.includes('data')) {
        const seen = new Set<string>();
        for (const [entityType, entities, required, limited] of [
          ['event', events, ['description', 'actor', 'target'], ['description', 'actor', 'target']],
          ['arc', arcs, ['name'], ['name', 'description']],
        ] as const) {
          for (const entity of entities) {
            const repeated = entity.id !== undefined && entity.id !== null && seen.has(entity.id);
            seen.add(entity.id);
            const { refused, writeOnly } = fieldProblems(entity, required, limited);
            for (const message of [...refused, ...(repeated ? [`The id "${entity.id}" is used more than once`] : [])]) {
              response.errors.data.push({ type: 'data', entityType, entityId: entity.id, message });
            }
            // An import takes these, as an older version stored them.
            for (const message of writeOnly) {
              response.warnings.push({ type: 'data', entityType, entityId: entity.id, message });
            }
          }
        }
        // An import renames a link whose id another link has, but not one an event or an arc has.
        for (const link of relationships) {
          if (link.id === undefined || !seen.has(link.id)) continue;
          response.errors.data.push({
            type: 'data',
            entityType: 'relationship',
            entityId: link.id,
            message: `The id "${link.id}" is used by an event or an arc`,
          });
        }
      }

      // Where each event does not fit the arcs it names, by the rule of every write
      const when = momentText(calendar);
      const misplaced = events.flatMap((event) =>
        placementProblems(placedEvent(event), (id) => {
          const arc = arcMap.get(id);
          return arc && arcSpan(arc);
        })
      );

      // Temporal validation
      if (runAllChecks || checks.includes('temporal')) {
        // Validate event timestamps
        for (const event of events) {
          if (!event.timestamp) {
            response.errors.temporal.push({
              type: 'temporal',
              entityType: 'event',
              entityId: event.id,
              message: 'Event missing timestamp',
            });
            continue;
          }

          const timestamp = bodyInstant(event.timestamp, calendar);
          if (isNaN(timestamp.getTime())) {
            response.errors.temporal.push({
              type: 'temporal',
              entityType: 'event',
              entityId: event.id,
              message: `Invalid timestamp format: ${event.timestamp}${numberNote(event.timestamp)}`,
            });
          }
        }

        // An event placed in an arc lies within it
        for (const problem of misplaced) {
          if (problem.kind !== 'outside') continue;
          response.errors.temporal.push({
            type: 'temporal',
            entityType: 'event',
            entityId: problem.event.id,
            message: placementMessage(problem, when),
            details: { arcId: problem.arcId },
          });
        }

        // Validate arc time ranges
        const looped = arcsInLoops(arcs);
        for (const arc of arcs) {
          const startTime = bodyInstant(arc.start_time, calendar);
          const endTime = bodyInstant(arc.end_time, calendar, 'end');

          if (isNaN(startTime.getTime())) {
            response.errors.temporal.push({
              type: 'temporal',
              entityType: 'arc',
              entityId: arc.id,
              message: `Invalid start_time format: ${arc.start_time}`,
            });
          }

          if (isNaN(endTime.getTime())) {
            response.errors.temporal.push({
              type: 'temporal',
              entityType: 'arc',
              entityId: arc.id,
              message: `Invalid end_time format: ${arc.end_time}`,
            });
          }

          const order = orderOf(startTime, endTime);
          if (order !== null && order >= 0) {
            response.errors.temporal.push({
              type: 'temporal',
              entityType: 'arc',
              entityId: arc.id,
              message: 'Arc start_time must be before end_time',
              details: { start_time: arc.start_time, end_time: arc.end_time },
            });
          }

          // Check the parents and the levels, by the importer's rules
          const parentId = parentOf(arc);
          for (const message of [
            ...(looped.has(arc.id) ? ['Arc is its own ancestor'] : []),
            ...[levelProblem(arc, parentId === undefined ? undefined : arcMap.get(parentId))].filter(
              (text) => text !== undefined
            ),
          ]) {
            response.errors.temporal.push({ type: 'temporal', entityType: 'arc', entityId: arc.id, message });
          }
          if (parentId !== undefined) {
            const parentArc = arcMap.get(parentId);
            if (parentArc) {
              const parentStart = bodyInstant(parentArc.start_time, calendar);
              const parentEnd = bodyInstant(parentArc.end_time, calendar, 'end');

              if ((orderOf(startTime, parentStart) ?? 0) < 0 || (orderOf(endTime, parentEnd) ?? 0) > 0) {
                response.errors.temporal.push({
                  type: 'temporal',
                  entityType: 'arc',
                  entityId: arc.id,
                  message: 'Arc must be contained within parent arc time range',
                  details: {
                    arcRange: { start: arc.start_time, end: arc.end_time },
                    parentRange: { start: parentArc.start_time, end: parentArc.end_time },
                  },
                });
              }
            }
          }
        }
      }

      // Causal validation
      if (runAllChecks || checks.includes('causal')) {
        for (const rel of relationships) {
          const causeEvent = eventMap.get(rel.cause_event_id);
          const effectEvent = eventMap.get(rel.effect_event_id);

          // Self-referential check
          if (rel.cause_event_id === rel.effect_event_id) {
            response.errors.causal.push({
              type: 'causal',
              relationshipId: rel.id,
              causeEventId: rel.cause_event_id,
              effectEventId: rel.effect_event_id,
              message: 'Event cannot cause itself',
            });
            continue;
          }

          for (const message of [...scoreProblems(rel), ...typeProblems(rel)]) {
            response.errors.causal.push({
              type: 'causal',
              relationshipId: rel.id,
              causeEventId: rel.cause_event_id,
              effectEventId: rel.effect_event_id,
              message,
            });
          }

          // Temporal causality check (the cause may not follow the effect)
          if (causeEvent && effectEvent) {
            const causeTime = bodyInstant(causeEvent.timestamp, calendar);
            const effectTime = bodyInstant(effectEvent.timestamp, calendar);

            if (isTemporalInversion(causeTime, effectTime)) {
              response.errors.causal.push({
                type: 'causal',
                relationshipId: rel.id,
                causeEventId: rel.cause_event_id,
                effectEventId: rel.effect_event_id,
                message: 'Cause event must not occur after the effect event',
                details: {
                  causeTimestamp: causeEvent.timestamp,
                  effectTimestamp: effectEvent.timestamp,
                },
              });
            }
          }
        }

        // Check for circular dependencies
        const circularDeps = detectCircularDependencies(relationships);
        for (const cycle of circularDeps) {
          response.errors.causal.push({
            type: 'causal',
            causeEventId: cycle[0],
            effectEventId: cycle[cycle.length - 1],
            message: `Circular causal dependency detected: ${cycle.join(' -> ')}`,
            details: { cycle },
          });
        }
      }

      // Referential validation
      if (runAllChecks || checks.includes('referential')) {
        // Check relationship references
        for (const rel of relationships) {
          // An end in another graph is that graph's to answer for
          if (!rel.causeGraphId && !eventMap.has(rel.cause_event_id)) {
            response.errors.referential.push({
              type: 'referential',
              entityType: 'relationship',
              entityId: rel.id || 'unknown',
              referencedId: rel.cause_event_id,
              referencedType: 'event',
              message: `Cause event not found: ${rel.cause_event_id}`,
            });
          }

          if (!rel.effectGraphId && !eventMap.has(rel.effect_event_id)) {
            response.errors.referential.push({
              type: 'referential',
              entityType: 'relationship',
              entityId: rel.id || 'unknown',
              referencedId: rel.effect_event_id,
              referencedType: 'event',
              message: `Effect event not found: ${rel.effect_event_id}`,
            });
          }
        }

        // Check the arcs events are placed in: an import takes an event
        // without an arc that is not there, so it is worth saying, no more
        for (const problem of misplaced) {
          if (problem.kind !== 'missing') continue;
          response.warnings.push({
            type: 'referential',
            entityType: 'event',
            entityId: problem.event.id,
            message: placementMessage(problem, when),
          });
        }

        // Check arc parent references
        for (const arc of arcs) {
          const parentId = parentOf(arc);
          if (parentId !== undefined && !arcMap.has(parentId)) {
            response.errors.referential.push({
              type: 'referential',
              entityType: 'arc',
              entityId: arc.id,
              referencedId: parentId,
              referencedType: 'arc',
              message: `Parent arc not found: ${parentId}`,
            });
          }
        }
      }

      // Generate suggestions
      if (events.length > 0) {
        // Suggest arcs based on event clustering
        response.suggestions!.missingArcs = suggestArcs(events);

        // Suggest causal relationships
        response.suggestions!.missingRelationships = suggestRelationships(events, relationships);
      }

      // Add warnings
      if (events.length > 0 && arcs.length === 0) {
        response.warnings.push({
          type: 'structure',
          message: 'No arcs defined - consider grouping events into arcs for better organization',
        });
      }

      if (events.length > 5 && relationships.length === 0) {
        response.warnings.push({
          type: 'structure',
          message: 'No causal relationships defined - consider adding relationships between events',
        });
      }

      // Set valid flag based on errors
      response.valid =
        response.errors.temporal.length === 0 &&
        response.errors.causal.length === 0 &&
        response.errors.referential.length === 0 &&
        response.errors.data.length === 0;

      res.json(response);
    } catch (error) {
      console.error('[Validate] Error validating graph:', error);
      sendError(req, res, 500, 'INTERNAL_ERROR', 'Failed to validate graph');
    }
  })
);

/**
 * Validate incremental additions to existing graph
 * POST /api/validate/incremental
 * Requires at least one of: read:events, read:arcs, read:relationships
 */
validateRoutes.post(
  '/incremental',
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  authorizeAny('read:events', 'read:arcs', 'read:relationships') as RequestHandler,
  rateLimit() as RequestHandler,
  resolveGraphContext(),
  authorizeGraphAccess((req) => requireGraphId(req)) as RequestHandler,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    // Nothing to check is a mistake, not a pass (#86: `{}` answered valid).
    const body: unknown = req.body;
    const given = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).additions : undefined;
    if (typeof given !== 'object' || given === null || Array.isArray(given)) {
      throw new ValidationError(
        'additions is required: an object with events, arcs and/or relationships',
        'additions',
        given
      );
    }
    assertLists(given as Record<string, unknown>, 'additions.');
    try {
      const request = req.body as IncrementalValidationRequest;

      const response: IncrementalValidationResponse = {
        valid: true,
        conflicts: [],
        wouldCreate: {
          events: 0,
          arcs: 0,
          relationships: 0,
        },
      };

      const calendar = await requestCalendar(req);
      const additions = request.additions && {
        ...request.additions,
        // Dates read as every door reads them, with the graph's calendars.
        ...(request.additions.events
          ? { events: withReadDates(request.additions.events, calendar, [['timestamp', 'start']]) }
          : {}),
        ...(request.additions.arcs
          ? {
              arcs: withReadDates(request.additions.arcs, calendar, [
                ['start_time', 'start'],
                ['end_time', 'end'],
              ]),
            }
          : {}),
      };
      if (!additions) {
        return res.json(response);
      }

      // Read and check against the graph this request is scoped to. The scoped
      // repositories are bound to that graph's store, so no lookup can cross a
      // graph boundary even for a duplicate id that exists elsewhere.
      const { eventRepository, arcRepository, causalService } = await req.container.graphScopedRepositories(
        requireGraphId(req)
      );
      const when = momentText(calendar);

      // The arcs additions name: an added one, else the graph's.
      const spans = new Map<string, ArcSpan | null>();
      const named = new Map<string, { name?: unknown; level?: unknown } | null>();
      const readSpan = async (id: string): Promise<void> => {
        if (spans.has(id)) return;
        const arc = additions.arcs?.find((a) => a.id === id) ?? (await arcRepository.findById(id));
        spans.set(id, arc ? arcSpan(arc) : null);
        named.set(id, arc);
      };
      const givenIds = new Set<string>();
      const repeatedId = (id: unknown): string[] => {
        if (typeof id !== 'string' || id === '') return [];
        const repeated = givenIds.has(id);
        givenIds.add(id);
        return repeated ? [`The id "${id}" is used more than once`] : [];
      };
      // The ids the graph has for its other kinds: an id is one record's, whatever its kind.
      const { graphRepository } = req.container;
      const kinds = ['event', 'arc', 'relationship', 'pressure'] as const;
      const taken = await Promise.all(
        kinds.map(async (kind) => ({
          kind,
          ids: new Set(await graphRepository.getHeadIds(requireGraphId(req), kind)),
        }))
      );
      const usedByAnother = (id: unknown, own: (typeof kinds)[number]): string[] =>
        typeof id === 'string'
          ? taken
              .filter(({ kind, ids }) => kind !== own && ids.has(id))
              .map(({ kind }) => `The id "${id}" is already used by ${KIND_NAMES[kind]} of the graph`)
          : [];

      // Check for event conflicts
      if (additions.events) {
        response.wouldCreate.events = additions.events.length;

        for (const event of additions.events) {
          // What POST /api/events would refuse: a missing field, or text over its limit.
          const { refused, writeOnly } = fieldProblems(
            event,
            ['description', 'actor', 'target', 'timestamp'],
            ['description', 'actor', 'target']
          );
          const problems = [...refused, ...writeOnly, ...repeatedId(event.id), ...usedByAnother(event.id, 'event')];
          for (const message of problems) {
            response.conflicts.push({
              type: 'invalid_data',
              entityType: 'event',
              entityId: event.id || 'new',
              message,
            });
            response.valid = false;
          }

          // Check for duplicate IDs
          if (event.id) {
            const existing = await eventRepository.findById(event.id);
            if (existing) {
              response.conflicts.push({
                type: 'duplicate_id',
                entityType: 'event',
                entityId: event.id,
                message: `Event with ID ${event.id} already exists`,
                existingEntity: existing as unknown as Record<string, unknown>,
              });
              response.valid = false;
            }
          }

          // Check timestamp validity
          if (event.timestamp) {
            const timestamp = bodyInstant(event.timestamp, calendar);
            if (isNaN(timestamp.getTime())) {
              response.conflicts.push({
                type: 'invalid_data',
                entityType: 'event',
                entityId: event.id || 'new',
                message: `Invalid timestamp: ${event.timestamp}${numberNote(event.timestamp)}`,
              });
              response.valid = false;
            }
          }

          // The arcs it is placed in hold its date
          const placed = placedEvent(event);
          for (const id of placed.arcs) await readSpan(id);
          for (const problem of placementProblems(placed, (id) => spans.get(id))) {
            response.conflicts.push({
              type: problem.kind === 'missing' ? 'missing_reference' : 'temporal_containment',
              entityType: 'event',
              entityId: event.id || 'new',
              message: placementMessage(problem, when),
            });
            response.valid = false;
          }
        }
      }

      // Check for arc conflicts
      if (additions.arcs) {
        response.wouldCreate.arcs = additions.arcs.length;
        const looped = arcsInLoops(additions.arcs);

        for (const arc of additions.arcs) {
          const { refused, writeOnly } = fieldProblems(arc, ['name'], ['name', 'description']);
          const parent = parentOf(arc);
          if (parent !== undefined) await readSpan(parent);
          const level = levelProblem(arc, parent === undefined ? undefined : (named.get(parent) ?? undefined));
          for (const message of [
            ...refused,
            ...writeOnly,
            ...repeatedId(arc.id),
            ...usedByAnother(arc.id, 'arc'),
            ...(looped.has(arc.id) ? ['Arc is its own ancestor'] : []),
            ...(level === undefined ? [] : [level]),
          ]) {
            response.conflicts.push({ type: 'invalid_data', entityType: 'arc', entityId: arc.id || 'new', message });
            response.valid = false;
          }

          // Check for duplicate IDs
          if (arc.id) {
            const existing = await arcRepository.findById(arc.id);
            if (existing) {
              response.conflicts.push({
                type: 'duplicate_id',
                entityType: 'arc',
                entityId: arc.id,
                message: `Arc with ID ${arc.id} already exists`,
                existingEntity: existing as unknown as Record<string, unknown>,
              });
              response.valid = false;
            }
          }

          // Its times, read as POST /api/arcs reads them (an end without a
          // time is the last moment it names), and in order.
          const start = bodyInstant(arc.start_time, calendar);
          const end = bodyInstant(arc.end_time, calendar, 'end');
          if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
            response.conflicts.push({
              type: 'invalid_data',
              entityType: 'arc',
              entityId: arc.id || 'new',
              message: `Invalid start_time or end_time: ${JSON.stringify(arc.start_time)} – ${JSON.stringify(arc.end_time)}`,
            });
            response.valid = false;
          } else if (compareInstants(start, end) >= 0) {
            response.conflicts.push({
              type: 'invalid_data',
              entityType: 'arc',
              entityId: arc.id || 'new',
              message: 'start_time must be before end_time',
            });
            response.valid = false;
          }

          // Check parent arc exists
          const parentId = parentOf(arc);
          if (parentId !== undefined) {
            await readSpan(parentId);
            const parent = spans.get(parentId);
            if (parent && [start, end].some((at) => distanceOutside(at, parent) !== 0n)) {
              response.conflicts.push({
                type: 'temporal_containment',
                entityType: 'arc',
                entityId: arc.id || 'new',
                message: `Arc "${arc.name}" (${when(start)} to ${when(end)}) does not lie within its parent "${parent.name}" (${when(parent.start)} to ${when(parent.end)})`,
              });
              response.valid = false;
            }

            if (!parent) {
              response.conflicts.push({
                type: 'missing_reference',
                entityType: 'arc',
                entityId: arc.id || 'new',
                message: `Parent arc not found: ${parentId}`,
              });
              response.valid = false;
            }
          }
        }
      }

      // Check for relationship conflicts
      if (additions.relationships) {
        response.wouldCreate.relationships = additions.relationships.length;
        // Each event's direct effects, in the graph and among the additions so
        // far: a link back to where it came from closes a loop.
        const effects = new Map<string, string[]>();
        const joins = (link: { cause_event_id: string; effect_event_id: string }): void => {
          const from = effects.get(link.cause_event_id);
          if (from) from.push(link.effect_event_id);
          else effects.set(link.cause_event_id, [link.effect_event_id]);
        };
        if (additions.relationships.length > 0) (await causalService.getAllRelationships()).forEach(joins);

        for (const rel of additions.relationships) {
          // What a write would refuse (#86): no evidence, an unknown type, a
          // score out of range, evidence over its limit.
          const linkProblems = [
            ...(!hasLinkEvidence(rel.evidence) ? [LINK_EVIDENCE_REQUIRED] : []),
            ...(readLinkType(rel.relationship_type) === undefined ? [LINK_TYPE_MESSAGE] : []),
            ...scoreProblems(rel),
            ...(rel.cause_event_id === rel.effect_event_id ? ['An event cannot be causally related to itself'] : []),
            ...overTextLimits(rel as unknown as Record<string, unknown>, ['evidence']),
            ...repeatedId(rel.id),
            ...usedByAnother(rel.id, 'relationship'),
          ];
          for (const message of linkProblems) {
            response.conflicts.push({ type: 'invalid_data', entityType: 'relationship', entityId: 'new', message });
            response.valid = false;
          }

          // Check cause event exists
          const causeExists = await eventRepository.findById(rel.cause_event_id);
          const causeInAdditions = additions.events?.some((e) => e.id === rel.cause_event_id);

          if (!causeExists && !causeInAdditions) {
            response.conflicts.push({
              type: 'missing_reference',
              entityType: 'relationship',
              entityId: 'new',
              message: `Cause event not found: ${rel.cause_event_id}`,
            });
            response.valid = false;
          }

          // Check effect event exists
          const effectExists = await eventRepository.findById(rel.effect_event_id);
          const effectInAdditions = additions.events?.some((e) => e.id === rel.effect_event_id);

          if (!effectExists && !effectInAdditions) {
            response.conflicts.push({
              type: 'missing_reference',
              entityType: 'relationship',
              entityId: 'new',
              message: `Effect event not found: ${rel.effect_event_id}`,
            });
            response.valid = false;
          }

          // The cause may not follow its effect, as at every write (#86: a
          // 1914 cause of a 48 BCE effect passed). An added event's date wins
          // over a stored one with its id.
          const timeOf = (id: string, stored: { timestamp: Date } | null): Date | undefined => {
            const added = additions.events?.find((e) => e.id === id);
            if (added?.timestamp !== undefined) return bodyInstant(added.timestamp, calendar);
            return stored?.timestamp;
          };
          const causeTime = timeOf(rel.cause_event_id, causeExists);
          const effectTime = timeOf(rel.effect_event_id, effectExists);
          if (causeTime && effectTime && isTemporalInversion(causeTime, effectTime)) {
            response.conflicts.push({
              type: 'temporal_order',
              entityType: 'relationship',
              entityId: 'new',
              message: `Cause event ${rel.cause_event_id} occurs after effect event ${rel.effect_event_id}`,
            });
            response.valid = false;
          } else if (
            rel.cause_event_id !== rel.effect_event_id &&
            leadsTo(effects, rel.effect_event_id, rel.cause_event_id)
          ) {
            response.conflicts.push({
              type: 'causal_cycle',
              entityType: 'relationship',
              entityId: 'new',
              message: `A link from ${rel.cause_event_id} to ${rel.effect_event_id} would close a loop of causes`,
            });
            response.valid = false;
          }
          joins(rel);
        }
      }

      res.json(response);
    } catch (error) {
      console.error('[Validate] Error validating incremental:', error);
      sendError(req, res, 500, 'INTERNAL_ERROR', 'Failed to validate incremental additions');
    }
  })
);

// Helper functions

/** Whether links lead from one event to another. */
function leadsTo(effects: ReadonlyMap<string, readonly string[]>, from: string, to: string): boolean {
  const seen = new Set([from]);
  const next = [from];
  for (let id = next.pop(); id !== undefined; id = next.pop()) {
    if (id === to) return true;
    for (const effect of effects.get(id) ?? []) {
      if (!seen.has(effect)) {
        seen.add(effect);
        next.push(effect);
      }
    }
  }
  return false;
}

function detectCircularDependencies(
  relationships: Array<{ cause_event_id: string; effect_event_id: string }>
): string[][] {
  const graph = new Map<string, string[]>();
  const cycles: string[][] = [];
  const foundCycles = new Set<string>(); // Track unique cycles by normalized key

  // Build adjacency list
  for (const rel of relationships) {
    const causes = graph.get(rel.cause_event_id) || [];
    causes.push(rel.effect_event_id);
    graph.set(rel.cause_event_id, causes);
  }

  // DFS to detect ALL cycles (not just the first one)
  const globalVisited = new Set<string>();

  function dfs(startNode: string): void {
    const visited = new Set<string>();
    const recursionStack = new Set<string>();
    const path: string[] = [];

    function explore(node: string): void {
      visited.add(node);
      recursionStack.add(node);
      path.push(node);

      const neighbors = graph.get(node) || [];
      for (const neighbor of neighbors) {
        if (!visited.has(neighbor)) {
          explore(neighbor);
        } else if (recursionStack.has(neighbor)) {
          // Found cycle - extract it
          const cycleStart = path.indexOf(neighbor);
          const cycle = [...path.slice(cycleStart), neighbor];

          // Normalize cycle to avoid duplicates (sort by smallest node first)
          const minIndex = cycle.indexOf(cycle.reduce((min, node) => (node < min ? node : min)));
          const normalizedCycle = [...cycle.slice(minIndex, -1), ...cycle.slice(0, minIndex), cycle[minIndex]];
          const cycleKey = normalizedCycle.join('->');

          if (!foundCycles.has(cycleKey)) {
            foundCycles.add(cycleKey);
            cycles.push(cycle);
          }
        }
      }

      path.pop();
      recursionStack.delete(node);
    }

    if (!globalVisited.has(startNode)) {
      explore(startNode);
      // Mark all visited nodes in this DFS as globally visited
      for (const node of visited) {
        globalVisited.add(node);
      }
    }
  }

  // Run DFS from each node to find all cycles
  for (const node of graph.keys()) {
    dfs(node);
  }

  return cycles;
}

function suggestArcs(events: IEvent[]): SuggestedArc[] {
  const suggestions: SuggestedArc[] = [];

  if (events.length < 3) return suggestions;

  // Sort events by timestamp
  const sortedEvents = [...events].sort((a, b) => compareInstants(toInstant(a.timestamp), toInstant(b.timestamp)));

  // Simple clustering by time proximity (events within 30 days)
  const clusters: IEvent[][] = [];
  let currentCluster: IEvent[] = [sortedEvents[0]];

  for (let i = 1; i < sortedEvents.length; i++) {
    const daysDiff =
      msApart(toInstant(sortedEvents[i - 1].timestamp), toInstant(sortedEvents[i].timestamp)) / (1000 * 60 * 60 * 24);

    if (daysDiff <= 30) {
      currentCluster.push(sortedEvents[i]);
    } else {
      if (currentCluster.length >= 3) {
        clusters.push(currentCluster);
      }
      currentCluster = [sortedEvents[i]];
    }
  }

  if (currentCluster.length >= 3) {
    clusters.push(currentCluster);
  }

  // Create arc suggestions for clusters
  for (const cluster of clusters) {
    const startTime = toInstant(cluster[0].timestamp).toISOString();
    const endTime = toInstant(cluster[cluster.length - 1].timestamp).toISOString();

    suggestions.push({
      name: `Event cluster (${cluster.length} events)`,
      description: `Automatically suggested arc grouping ${cluster.length} related events`,
      start_time: startTime,
      end_time: endTime,
      eventIds: cluster.map((e) => e.id),
      confidence: 0.6,
      reason: 'Events are temporally clustered within 30 days',
    });
  }

  return suggestions;
}

function suggestRelationships(
  events: IEvent[],
  existingRelationships: Array<{ cause_event_id: string; effect_event_id: string }>
): CausalSuggestion[] {
  const suggestions: CausalSuggestion[] = [];

  if (events.length < 2) return suggestions;

  // Build set of existing relationships
  const existingPairs = new Set(existingRelationships.map((r) => `${r.cause_event_id}->${r.effect_event_id}`));

  // Sort events by timestamp
  const sortedEvents = [...events].sort((a, b) => compareInstants(toInstant(a.timestamp), toInstant(b.timestamp)));

  // Suggest relationships between consecutive events by same actor
  const eventsByActor = new Map<string, IEvent[]>();
  for (const event of sortedEvents) {
    const actor = event.actor || 'unknown';
    const actorEvents = eventsByActor.get(actor) || [];
    actorEvents.push(event);
    eventsByActor.set(actor, actorEvents);
  }

  for (const [actor, actorEvents] of eventsByActor) {
    if (actorEvents.length < 2) continue;

    for (let i = 0; i < actorEvents.length - 1; i++) {
      const cause = actorEvents[i];
      const effect = actorEvents[i + 1];
      const pairKey = `${cause.id}->${effect.id}`;

      if (!existingPairs.has(pairKey)) {
        suggestions.push({
          cause_event_id: cause.id,
          effect_event_id: effect.id,
          confidence: 0.5,
          reason: `Sequential events by same actor: ${actor}`,
          relationship_type: 'indirect',
        });
      }
    }
  }

  // Limit suggestions
  return suggestions.slice(0, 10);
}
