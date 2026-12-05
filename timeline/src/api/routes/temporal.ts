import { Router, Request, Response, NextFunction } from 'express';
import { calendarIn, compareInstants, meanUnitMs, msApart } from '@althistory/calendar';
import { ValidationError, NotFoundError } from '@/utils/errors';
import { TimeRange, IEvent, Event } from '@/models/Event';
import { IArc, Arc } from '@/models/Arc';
import { isTemporalInversion } from '@/utils/causalOrder';
import { requireGraphId, resolveGraphContext } from '@/api/middleware';
import { entityPermission, mountEntityAccessGuard, mountEntityGraphAccess } from '@/api/entityAuth';
import { queryInstant, requestCalendar } from '../worldDates';

export const temporalRoutes = Router();

// Authentication first (it mounts nothing in local execution; see
// `api/entityAuth.ts`), then the graph scope. Keeping the guard ahead of the
// lookup means a keyless caller is refused with 401 rather than learning from a
// 404 whether a graph exists.
mountEntityAccessGuard(temporalRoutes);

// Scope every route in this group to exactly one graph. `resolveGraphContext`
// resolves X-Graph-Id (falling back to the active graph) and attaches the graph
// id; the handlers below read it through the checked `requireGraphId` accessor
// so a routing change that drops the mount fails loudly instead of reading an
// unscoped value.
temporalRoutes.use(resolveGraphContext());
// The per-key graph restriction, which these groups did not apply: a key
// issued for one graph could name any graph in `X-Graph-Id`.
mountEntityGraphAccess(temporalRoutes);

/** Aggregated timeline payload returned by GET /temporal/timeline. */
interface TimelineView {
  events: IEvent[];
  arcs: IArc[];
  granularity: string;
  timeRange: TimeRange;
}

/** Density metrics returned by GET /temporal/density. */
interface DensityView {
  granularity: string;
  timeRange: TimeRange;
  type: string;
  eventCount?: number;
  /** Events per `granularity` unit (an hour, a day, a week or a mean month). */
  eventDensity?: number;
  /** What `eventDensity` counts, e.g. "events per week". */
  densityUnit?: string;
  arcCount?: number;
}

/** One way the stored graph breaks a temporal rule (GET /temporal/constraints). */
interface TemporalViolation {
  rule: 'arc_order' | 'arc_parent_missing' | 'arc_within_parent' | 'arc_level' | 'causal_order';
  entityType: 'arc' | 'relationship';
  entityId: string;
  message: string;
  details?: Record<string, unknown>;
}

/** The parent an arc names (`metadata.parentArcId`), if any. */
function parentArcIdOf(arc: Arc): string | undefined {
  const parent = arc.metadata?.parentArcId;
  return typeof parent === 'string' && parent.length > 0 ? parent : undefined;
}

/**
 * The temporal rules the write routes enforce, checked over a graph as stored:
 * an arc starts before it ends; a child arc names a parent that exists, sits
 * one level below it and lies within its span; and a causal link's cause does
 * not follow its effect. A graph rebuilt from its history may hold data
 * written before a rule, which is what this reports.
 */
function temporalViolations(
  arcs: Arc[],
  events: Event[],
  links: Array<{ id: string; cause_event_id: string; effect_event_id: string }>
): TemporalViolation[] {
  const violations: TemporalViolation[] = [];
  const arcById = new Map(arcs.map((arc) => [arc.id, arc]));
  for (const arc of arcs) {
    if (compareInstants(arc.start_time, arc.end_time) >= 0) {
      violations.push({
        rule: 'arc_order',
        entityType: 'arc',
        entityId: arc.id,
        message: `Arc "${arc.name}" does not start before it ends`,
        details: { start_time: arc.start_time.toISOString(), end_time: arc.end_time.toISOString() },
      });
    }
    const parentId = parentArcIdOf(arc);
    if (parentId === undefined) continue;
    const parent = arcById.get(parentId);
    if (!parent) {
      violations.push({
        rule: 'arc_parent_missing',
        entityType: 'arc',
        entityId: arc.id,
        message: `Arc "${arc.name}" names a parent that is not an arc of the graph`,
        details: { parentArcId: parentId },
      });
      continue;
    }
    if (arc.level !== parent.level + 1) {
      violations.push({
        rule: 'arc_level',
        entityType: 'arc',
        entityId: arc.id,
        message: `Arc "${arc.name}" is at level ${arc.level}, not one below its parent "${parent.name}" (level ${parent.level})`,
        details: { level: arc.level, parentArcId: parent.id, parentLevel: parent.level },
      });
    }
    if (compareInstants(arc.start_time, parent.start_time) < 0 || compareInstants(arc.end_time, parent.end_time) > 0) {
      violations.push({
        rule: 'arc_within_parent',
        entityType: 'arc',
        entityId: arc.id,
        message: `Arc "${arc.name}" does not lie within its parent "${parent.name}"`,
        details: {
          span: { start_time: arc.start_time.toISOString(), end_time: arc.end_time.toISOString() },
          parentSpan: { start_time: parent.start_time.toISOString(), end_time: parent.end_time.toISOString() },
          parentArcId: parent.id,
        },
      });
    }
  }
  const eventById = new Map(events.map((event) => [event.id, event]));
  for (const link of links) {
    const cause = eventById.get(link.cause_event_id);
    const effect = eventById.get(link.effect_event_id);
    if (cause && effect && isTemporalInversion(cause.timestamp, effect.timestamp)) {
      violations.push({
        rule: 'causal_order',
        entityType: 'relationship',
        entityId: link.id,
        message: `The cause (${cause.id}) of link ${link.id} follows its effect (${effect.id})`,
        details: { causeTimestamp: cause.timestamp.toISOString(), effectTimestamp: effect.timestamp.toISOString() },
      });
    }
  }
  return violations;
}

/**
 * The length of one density unit (`granularity`) in a graph without world
 * calendars. A month is the mean Gregorian month (30.436875 days): a density
 * is a rate, not a calendar count, so it does not depend on which months the
 * range covers. A graph with world calendars uses its primary calendar's own
 * units instead (`meanUnitMs`): its day, its hour, its month.
 */
const DENSITY_UNIT_MS: Record<string, number> = {
  hour: 60 * 60 * 1000,
  day: 24 * 60 * 60 * 1000,
  week: 7 * 24 * 60 * 60 * 1000,
  month: 30.436875 * 24 * 60 * 60 * 1000,
};

/**
 * GET /temporal/timeline - Get timeline view of events and arcs
 */
temporalRoutes.get(
  '/timeline',
  ...entityPermission('read:events', 'read:arcs'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const {
        startTime,
        endTime,
        granularity = 'day', // 'hour', 'day', 'week', 'month', 'year'
        includeArcs = 'true',
        includeEvents = 'true',
        limit = '100',
        offset = '0',
      } = req.query;

      // Validate time range
      if (!startTime || !endTime) {
        throw new ValidationError('startTime and endTime are required', 'timeRange', { startTime, endTime });
      }

      const timeRange: TimeRange = {
        start: queryInstant(startTime as string),
        end: queryInstant(endTime as string),
      };

      if (isNaN(timeRange.start.getTime()) || isNaN(timeRange.end.getTime())) {
        throw new ValidationError('Invalid date format for startTime or endTime', 'timeRange', { startTime, endTime });
      }

      if (compareInstants(timeRange.start, timeRange.end) >= 0) {
        throw new ValidationError('startTime must be before endTime', 'timeRange', { startTime, endTime });
      }

      // Validate granularity
      const validGranularities = ['hour', 'day', 'week', 'month', 'year'];
      if (!validGranularities.includes(granularity as string)) {
        throw new ValidationError(
          `Granularity must be one of: ${validGranularities.join(', ')}`,
          'granularity',
          granularity
        );
      }

      const parsedLimit = parseInt(limit as string, 10);
      const parsedOffset = parseInt(offset as string, 10);

      if (isNaN(parsedLimit) || parsedLimit < 1 || parsedLimit > 1000) {
        throw new ValidationError('Limit must be a number between 1 and 1000', 'limit', limit);
      }

      if (isNaN(parsedOffset) || parsedOffset < 0) {
        throw new ValidationError('Offset must be a non-negative number', 'offset', offset);
      }

      // Repositories bound to this request's graph; never the global store.
      const { eventRepository, arcRepository } = await req.container.graphScopedRepositories(requireGraphId(req));

      const timeline: TimelineView = {
        events:
          includeEvents === 'true'
            ? (await eventRepository.findByTimeRange(timeRange, parsedLimit, parsedOffset)).map((e) => e.toJSON())
            : [],
        arcs:
          includeArcs === 'true'
            ? (await arcRepository.findOverlappingArcs(timeRange, parsedLimit, parsedOffset)).map((a) => a.toJSON())
            : [],
        granularity: granularity as string,
        timeRange,
      };

      res.json({
        success: true,
        data: timeline,
        filters: {
          timeRange: { startTime, endTime },
          granularity,
          includeArcs: includeArcs === 'true',
          includeEvents: includeEvents === 'true',
        },
        pagination: {
          limit: parsedLimit,
          offset: parsedOffset,
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * POST /temporal/validate-event - Validate if an event can exist within specified arcs
 */
temporalRoutes.post(
  '/validate-event',
  ...entityPermission('read:events', 'read:arcs'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { eventId, arcIds } = req.body;

      if (!eventId || !arcIds || !Array.isArray(arcIds)) {
        throw new ValidationError(
          'eventId and arcIds (array) are required',
          undefined,
          req.body,
          ['eventId', 'arcIds'].filter((field) => !req.body[field])
        );
      }

      // Get event
      const { eventRepository } = await req.container.graphScopedRepositories(requireGraphId(req));
      const event = await eventRepository.findById(eventId);

      if (!event) {
        throw new NotFoundError(`Event with ID ${eventId} not found`, 'Event', eventId);
      }

      // Get arcs
      const { arcRepository } = await req.container.graphScopedRepositories(requireGraphId(req));
      const arcs = await Promise.all(
        arcIds.map(async (arcId: string) => {
          const arc = await arcRepository.findById(arcId);
          if (!arc) {
            throw new NotFoundError(`Arc with ID ${arcId} not found`, 'Arc', arcId);
          }
          return arc;
        })
      );

      // Validate temporal constraints through the graph-scoped service, which is
      // built from this request's repositories rather than the global store.
      const { temporalService } = await req.container.graphScopedRepositories(requireGraphId(req));
      const validations = arcs.map((arc) => ({
        arc: arc.toJSON(),
        isValid: temporalService.validateEventInArc(event, arc),
        timestamp: event.timestamp,
        arcTimeRange: {
          start: arc.start_time,
          end: arc.end_time,
        },
      }));

      res.json({
        success: true,
        data: {
          event: event.toJSON(),
          validations,
          overallValid: validations.every((v) => v.isValid),
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * POST /temporal/validate-arc-nesting - Validate arc hierarchy nesting
 */
temporalRoutes.post(
  '/validate-arc-nesting',
  ...entityPermission('read:arcs'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { parentArcId, childArcId } = req.body;

      if (!parentArcId || !childArcId) {
        throw new ValidationError(
          'parentArcId and childArcId are required',
          undefined,
          req.body,
          ['parentArcId', 'childArcId'].filter((field) => !req.body[field])
        );
      }

      // Get arcs
      const { arcRepository } = await req.container.graphScopedRepositories(requireGraphId(req));
      const parentArc = await arcRepository.findById(parentArcId);
      const childArc = await arcRepository.findById(childArcId);

      if (!parentArc) {
        throw new NotFoundError(`Parent arc with ID ${parentArcId} not found`, 'Arc', parentArcId);
      }
      if (!childArc) {
        throw new NotFoundError(`Child arc with ID ${childArcId} not found`, 'Arc', childArcId);
      }

      // Validate nesting through the graph-scoped service.
      const { temporalService } = await req.container.graphScopedRepositories(requireGraphId(req));
      const isValid = temporalService.validateArcNesting(parentArc, childArc);

      res.json({
        success: true,
        data: {
          parent: parentArc.toJSON(),
          child: childArc.toJSON(),
          isValid,
          parentTimeRange: {
            start: parentArc.start_time,
            end: parentArc.end_time,
          },
          childTimeRange: {
            start: childArc.start_time,
            end: childArc.end_time,
          },
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /temporal/overlaps - Find overlapping arcs within a time range
 */
temporalRoutes.get(
  '/overlaps',
  ...entityPermission('read:events', 'read:arcs'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { startTime, endTime, level, limit = '50', offset = '0' } = req.query;

      // Validate time range
      if (!startTime || !endTime) {
        throw new ValidationError('startTime and endTime are required', 'timeRange', { startTime, endTime });
      }

      const timeRange: TimeRange = {
        start: queryInstant(startTime as string),
        end: queryInstant(endTime as string),
      };

      if (isNaN(timeRange.start.getTime()) || isNaN(timeRange.end.getTime())) {
        throw new ValidationError('Invalid date format for startTime or endTime', 'timeRange', { startTime, endTime });
      }

      const parsedLimit = parseInt(limit as string, 10);
      const parsedOffset = parseInt(offset as string, 10);

      if (isNaN(parsedLimit) || parsedLimit < 1 || parsedLimit > 1000) {
        throw new ValidationError('Limit must be a number between 1 and 1000', 'limit', limit);
      }

      if (isNaN(parsedOffset) || parsedOffset < 0) {
        throw new ValidationError('Offset must be a non-negative number', 'offset', offset);
      }

      let parsedLevel: number | undefined;
      if (level !== undefined) {
        parsedLevel = parseInt(level as string, 10);
        if (isNaN(parsedLevel) || parsedLevel < 0) {
          throw new ValidationError('Level must be a non-negative integer', 'level', level);
        }
      }

      // Use the graph-scoped arc repository directly
      const { arcRepository } = await req.container.graphScopedRepositories(requireGraphId(req));
      let overlaps = await arcRepository.findOverlappingArcs(timeRange, parsedLimit, parsedOffset);

      // Filter by level if specified
      if (parsedLevel !== undefined) {
        overlaps = overlaps.filter((arc) => arc.level === parsedLevel);
      }

      res.json({
        success: true,
        data: overlaps,
        filters: {
          timeRange: { startTime, endTime },
          level: parsedLevel,
        },
        pagination: {
          limit: parsedLimit,
          offset: parsedOffset,
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /temporal/gaps - Find temporal gaps between events or arcs
 */
temporalRoutes.get(
  '/gaps',
  ...entityPermission('read:events', 'read:arcs'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const {
        startTime,
        endTime,
        minGapDuration = '3600000', // 1 hour in milliseconds
        type = 'events', // 'events' or 'arcs'
        limit = '20',
        offset = '0',
      } = req.query;

      // Validate time range
      if (!startTime || !endTime) {
        throw new ValidationError('startTime and endTime are required', 'timeRange', { startTime, endTime });
      }

      const timeRange: TimeRange = {
        start: queryInstant(startTime as string),
        end: queryInstant(endTime as string),
      };

      if (isNaN(timeRange.start.getTime()) || isNaN(timeRange.end.getTime())) {
        throw new ValidationError('Invalid date format for startTime or endTime', 'timeRange', { startTime, endTime });
      }

      const parsedMinGapDuration = parseInt(minGapDuration as string, 10);
      if (isNaN(parsedMinGapDuration) || parsedMinGapDuration < 0) {
        throw new ValidationError(
          'Min gap duration must be a non-negative number in milliseconds',
          'minGapDuration',
          minGapDuration
        );
      }

      if (!['events', 'arcs'].includes(type as string)) {
        throw new ValidationError('Type must be "events" or "arcs"', 'type', type);
      }

      const parsedLimit = parseInt(limit as string, 10);
      const parsedOffset = parseInt(offset as string, 10);

      if (isNaN(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
        throw new ValidationError('Limit must be a number between 1 and 100', 'limit', limit);
      }

      if (isNaN(parsedOffset) || parsedOffset < 0) {
        throw new ValidationError('Offset must be a non-negative number', 'offset', offset);
      }

      // Simple gap analysis - would need more sophisticated implementation
      const gaps = {
        gaps: [],
        note: 'Temporal gap analysis not fully implemented - would require additional service methods',
        parameters: { timeRange, minGapDuration: parsedMinGapDuration, type },
      };

      res.json({
        success: true,
        data: gaps,
        filters: {
          timeRange: { startTime, endTime },
          minGapDuration: parsedMinGapDuration,
          type,
        },
        pagination: {
          limit: parsedLimit,
          offset: parsedOffset,
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /temporal/density - Get temporal density analysis
 */
temporalRoutes.get(
  '/density',
  ...entityPermission('read:events', 'read:arcs'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const {
        startTime,
        endTime,
        granularity = 'day', // 'hour', 'day', 'week', 'month'
        type = 'events', // 'events', 'arcs', or 'both'
      } = req.query;

      // Validate time range
      if (!startTime || !endTime) {
        throw new ValidationError('startTime and endTime are required', 'timeRange', { startTime, endTime });
      }

      const timeRange: TimeRange = {
        start: queryInstant(startTime as string),
        end: queryInstant(endTime as string),
      };

      if (isNaN(timeRange.start.getTime()) || isNaN(timeRange.end.getTime())) {
        throw new ValidationError('Invalid date format for startTime or endTime', 'timeRange', { startTime, endTime });
      }

      // A density is per day of the range: an empty range would divide by zero.
      if (compareInstants(timeRange.start, timeRange.end) >= 0) {
        throw new ValidationError('startTime must be before endTime', 'timeRange', { startTime, endTime });
      }

      // Validate granularity
      const validGranularities = ['hour', 'day', 'week', 'month'];
      if (!validGranularities.includes(granularity as string)) {
        throw new ValidationError(
          `Granularity must be one of: ${validGranularities.join(', ')}`,
          'granularity',
          granularity
        );
      }

      // Validate type
      const validTypes = ['events', 'arcs', 'both'];
      if (!validTypes.includes(type as string)) {
        throw new ValidationError(`Type must be one of: ${validTypes.join(', ')}`, 'type', type);
      }

      // Basic density calculation using this graph's repositories
      const { eventRepository, arcRepository } = await req.container.graphScopedRepositories(requireGraphId(req));

      const density: DensityView = { granularity: granularity as string, timeRange, type: type as string };

      if (type === 'events' || type === 'both') {
        const events = await eventRepository.findByTimeRange(timeRange);
        density.eventCount = events.length;
        // Events per `granularity` unit (#83: the unit used to be a day whatever was asked).
        const calendar = await requestCalendar(req);
        const unitMs = calendar
          ? meanUnitMs(calendarIn(calendar), granularity as 'hour' | 'day' | 'week' | 'month')
          : DENSITY_UNIT_MS[granularity as string];
        density.eventDensity = events.length / (msApart(timeRange.start, timeRange.end) / unitMs);
        density.densityUnit = `events per ${granularity as string}`;
      }

      if (type === 'arcs' || type === 'both') {
        const arcs = await arcRepository.findOverlappingArcs(timeRange);
        density.arcCount = arcs.length;
      }

      res.json({
        success: true,
        data: density,
        filters: {
          timeRange: { startTime, endTime },
          granularity,
          type,
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /temporal/constraints - Check temporal constraints for the entire graph
 *
 * Needs `read:relationships` too: it checks (and names) the causal links.
 */
temporalRoutes.get(
  '/constraints',
  ...entityPermission('read:events', 'read:arcs', 'read:relationships'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { includeDetails = 'false' } = req.query;
      if (includeDetails !== 'true' && includeDetails !== 'false') {
        throw new ValidationError('includeDetails must be "true" or "false"', 'includeDetails', includeDetails);
      }

      // The graph's stored entities, checked against the rules the write routes
      // enforce (#83: this used to answer `valid: true` with a "not yet
      // implemented" note, whatever the graph held).
      const { eventRepository, arcRepository, causalService } = await req.container.graphScopedRepositories(
        requireGraphId(req)
      );
      const [arcs, events, links] = await Promise.all([
        arcRepository.findAll(),
        eventRepository.findAll(),
        causalService.getAllRelationships(),
      ]);
      const violations = temporalViolations(arcs, events, links);
      const withDetails = includeDetails === 'true';

      const constraints = {
        valid: violations.length === 0,
        checked: { arcs: arcs.length, events: events.length, relationships: links.length },
        violationCount: violations.length,
        violations: withDetails ? violations : violations.map(({ details: _details, ...rest }) => rest),
        includeDetails: withDetails,
      };

      res.json({
        success: true,
        data: constraints,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);
