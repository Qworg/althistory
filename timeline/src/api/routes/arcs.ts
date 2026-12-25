import { queryText, readRequestTime, readTimeBounds } from '../worldDates';
import { Router, Response, NextFunction } from 'express';
import { CreateArcRequest, UpdateArcRequest } from '@/models/Arc';
import { ValidationError, NotFoundError, DatabaseError } from '@/utils/errors';
import { RequestWithContainer, requireGraphId, resolveGraphContext } from '@/api/middleware';
import { entityPermission, mountEntityAccessGuard, mountEntityGraphAccess } from '@/api/entityAuth';
import { createLogger } from '@/utils/logger';
import { ArcHierarchyService, describeMoves, namedParent } from '@/services/ArcHierarchyService';
import { restoreDeletedArc } from '@/services/restoreDeletedArc';
import { checkTextLimits } from '@/utils/inputLimits';
import { assertUpdateBody, graphWrite } from '../entityWrites';
import { assertEntityFields, assertIdNotALinks, sameValue } from '@/services/entityRules';
import { assertIdNotAPressures, keptPressureIds } from '@/services/keptPressures';

const logger = createLogger('ArcRoutes');

export const arcRoutes = Router();

// Authentication first (it mounts nothing in local execution; see
// `api/entityAuth.ts`), then the graph scope. Keeping the guard ahead of the
// lookup means a keyless caller is refused with 401 rather than learning from a
// 404 whether a graph exists.
mountEntityAccessGuard(arcRoutes);

// Scope every route in this group to exactly one graph. `resolveGraphContext`
// resolves X-Graph-Id (falling back to the active graph) and attaches the graph
// id; the handlers below read it through the checked `requireGraphId` accessor
// so a routing change that drops the mount fails loudly instead of reading an
// unscoped value.
arcRoutes.use(resolveGraphContext());
// The per-key graph restriction, which these groups did not apply: a key
// issued for one graph could name any graph in `X-Graph-Id`.
mountEntityGraphAccess(arcRoutes);

/** The fields of an arc an update can change. */
const ARC_FIELDS = ['name', 'description', 'start_time', 'end_time', 'level', 'parent_arc_id', 'metadata'];

/**
 * An arc's parent is named by text, as `parent_arc_id` (or `parentArcId` in
 * its metadata). One given any other way was ignored without a word.
 */
function assertParentField(body: unknown): void {
  if (typeof body !== 'object' || body === null) return;
  const { parent_arc_id: parent, parentArcId } = body as { parent_arc_id?: unknown; parentArcId?: unknown };
  if (parentArcId !== undefined) {
    throw new ValidationError(
      'parentArcId is not a field of an arc: name its parent as parent_arc_id',
      'parentArcId',
      parentArcId
    );
  }
  if (parent !== undefined && parent !== null && typeof parent !== 'string') {
    throw new ValidationError('parent_arc_id must be the id of an arc, as text, or null', 'parent_arc_id', parent);
  }
}

/**
 * POST /arcs - Create a new arc
 */
arcRoutes.post(
  '/',
  ...entityPermission('write:arcs'),
  graphWrite(async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const arcData: CreateArcRequest = req.body;

      // Validate required fields. `level` is not one (#86): it follows from the
      // parent, as an update derives it.
      if (!arcData.name || !arcData.start_time || !arcData.end_time) {
        throw new ValidationError(
          'Missing required fields: name, start_time and end_time are required',
          undefined,
          arcData,
          ['name', 'start_time', 'end_time'].filter((field) => !arcData[field as keyof CreateArcRequest])
        );
      }
      checkTextLimits(arcData, ['name', 'description']);
      assertEntityFields(arcData, { isNew: true });
      assertParentField(req.body);

      // ISO 8601, or in a graph with world calendars a date in the world's
      // notation or as fields: a month or a year as an arc's end is its last moment.
      {
        const graphId = requireGraphId(req);
        const calendarOf = async () => (await req.container.graphRepository.findById(graphId))?.calendar;
        arcData.start_time = (await readRequestTime(arcData.start_time, 'start_time', calendarOf)).date;
        arcData.end_time = (await readRequestTime(arcData.end_time, 'end_time', calendarOf, 'end')).date;
      }

      // Repositories bound to this request's graph; never the global store.
      const {
        arcRepository: repository,
        eventRepository,
        causalService,
      } = await req.container.graphScopedRepositories(requireGraphId(req));
      await assertIdNotALinks(arcData.id, causalService);
      await assertIdNotAPressures(arcData.id, keptPressureIds(req.container.graphRepository, requireGraphId(req)));
      // A parent that is not an arc, or a level that does not fit it, is a 400
      // before anything is written. A parent named as `parent_arc_id` is recorded
      // where the CLI records one, in `metadata.parentArcId`.
      // Without a `level`, an arc under a parent sits one below it and one
      // without is a root (level 0). A parent that is not an arc is refused by
      // the preflight below.
      if (arcData.level === undefined || arcData.level === null) {
        const parentId = namedParent(arcData)?.value;
        const parent = parentId ? await repository.findById(parentId) : null;
        arcData.level = parent ? parent.level + 1 : 0;
      }
      const hierarchy = new ArcHierarchyService(req.container.graphWriteVersioningService).open(requireGraphId(req), {
        arcRepository: repository,
        eventRepository,
      });
      await hierarchy.preflight([{ kind: 'create', data: arcData }]);
      const arc = await hierarchy.create(arcData);

      // Mirror the write into the active graph's version store so version history
      // and ExportService see UI-created arcs (not only imported ones).
      try {
        // Undone below if it cannot be versioned, so not announced then.
        await req.container.graphWriteVersioningService.recordArc(requireGraphId(req), arc, 'create', {
          undoneOnFailure: true,
        });
      } catch (versionError) {
        try {
          await repository.delete(arc.id);
        } catch (rollbackError) {
          logger.error('Compensating rollback failed for created arc', {
            arcId: arc.id,
            rollbackError,
          });
          req.container.graphWriteVersioningService.announceNotVersioned(requireGraphId(req), 'create', 'arc', arc.id, {
            name: arc.name,
          });
        }
        throw versionError;
      }

      res.status(201).json({
        success: true,
        data: arc.toJSON(),
        message: 'Arc created successfully',
        requestId: req.requestId,
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes('Arc validation failed')) {
        next(new ValidationError(error.message, undefined, req.body));
      } else {
        next(error);
      }
    }
  })
);

/**
 * GET /arcs - Get arcs with optional filtering
 */
arcRoutes.get(
  '/',
  ...entityPermission('read:arcs'),
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const { arcRepository: repository } = await req.container.graphScopedRepositories(requireGraphId(req));

      // Parse query parameters
      const { level, limit = '50', offset = '0' } = req.query;

      const parsedLimit = parseInt(limit as string, 10);
      const parsedOffset = parseInt(offset as string, 10);

      // Validate pagination parameters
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
      const { start, end } = await readTimeBounds(req);

      // Every filter given applies, and the total counts what they match.
      let arcs;
      let totalCount;
      if (start || end) {
        const filter = { ...(parsedLevel === undefined ? {} : { level: parsedLevel }), start, end };
        arcs = await repository.findMatching(filter, parsedLimit, parsedOffset);
        totalCount = await repository.countMatching(filter);
      } else if (parsedLevel !== undefined) {
        arcs = await repository.findByLevel(parsedLevel, parsedLimit, parsedOffset);
        totalCount = await repository.countByLevel(parsedLevel);
      } else {
        arcs = await repository.findAll(parsedLimit, parsedOffset);
        totalCount = await repository.count();
      }

      res.json({
        success: true,
        data: arcs.map((arc) => arc.toJSON()),
        pagination: {
          limit: parsedLimit,
          offset: parsedOffset,
          total: totalCount,
          hasMore: parsedOffset + parsedLimit < totalCount,
        },
        filters: {
          level: parsedLevel ?? null,
          timeRange:
            start || end
              ? {
                  startTime: queryText(req.query, 'startTime') ?? null,
                  endTime: queryText(req.query, 'endTime') ?? null,
                }
              : null,
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /arcs/:id - Get a specific arc by ID
 */
arcRoutes.get(
  '/:id',
  ...entityPermission('read:arcs'),
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const { id } = req.params;

      if (!id || id.trim().length === 0) {
        throw new ValidationError('Arc ID is required', 'id', id);
      }

      const { arcRepository: repository } = await req.container.graphScopedRepositories(requireGraphId(req));
      const arc = await repository.findById(id);

      if (!arc) {
        throw new NotFoundError(`Arc with ID ${id} not found`, 'Arc', id);
      }

      res.json({
        success: true,
        data: arc.toJSON(),
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /arcs/:id/events - Get events within an arc
 */
arcRoutes.get(
  '/:id/events',
  ...entityPermission('read:arcs', 'read:events'),
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const { id } = req.params;
      const { limit = '50', offset = '0' } = req.query;

      if (!id || id.trim().length === 0) {
        throw new ValidationError('Arc ID is required', 'id', id);
      }

      const parsedLimit = parseInt(limit as string, 10);
      const parsedOffset = parseInt(offset as string, 10);

      if (isNaN(parsedLimit) || parsedLimit < 1 || parsedLimit > 1000) {
        throw new ValidationError('Limit must be a number between 1 and 1000', 'limit', limit);
      }

      if (isNaN(parsedOffset) || parsedOffset < 0) {
        throw new ValidationError('Offset must be a non-negative number', 'offset', offset);
      }

      // First check if arc exists
      const { arcRepository } = await req.container.graphScopedRepositories(requireGraphId(req));
      const arc = await arcRepository.findById(id);

      if (!arc) {
        throw new NotFoundError(`Arc with ID ${id} not found`, 'Arc', id);
      }

      // Get events within the arc's time range (same graph scope as the arc)
      const { eventRepository } = await req.container.graphScopedRepositories(requireGraphId(req));
      const timeRange = {
        start: arc.start_time,
        end: arc.end_time,
      };

      const events = await eventRepository.findByTimeRange(timeRange, parsedLimit, parsedOffset);
      const totalCount = await eventRepository.countByTimeRange(timeRange);

      res.json({
        success: true,
        data: {
          arc: arc.toJSON(),
          events: events.map((event) => event.toJSON()),
        },
        pagination: {
          limit: parsedLimit,
          offset: parsedOffset,
          total: totalCount,
          hasMore: parsedOffset + parsedLimit < totalCount,
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /arcs/:id/children - Get child arcs (nested arcs)
 */
arcRoutes.get(
  '/:id/children',
  ...entityPermission('read:arcs'),
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const { id } = req.params;

      if (!id || id.trim().length === 0) {
        throw new ValidationError('Arc ID is required', 'id', id);
      }

      const { arcRepository: repository } = await req.container.graphScopedRepositories(requireGraphId(req));

      // First check if parent arc exists
      const parentArc = await repository.findById(id);
      if (!parentArc) {
        throw new NotFoundError(`Arc with ID ${id} not found`, 'Arc', id);
      }

      // Get child arcs (next level down, within time range)
      const childArcs = await repository.findDirectChildren(id);

      res.json({
        success: true,
        data: {
          parent: parentArc.toJSON(),
          children: childArcs.map((arc) => arc.toJSON()),
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * PUT /arcs/:id - Update an existing arc
 */
arcRoutes.put(
  '/:id',
  ...entityPermission('write:arcs'),
  graphWrite(async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const { id } = req.params;
      const updates: UpdateArcRequest = req.body;

      if (!id || id.trim().length === 0) {
        throw new ValidationError('Arc ID is required', 'id', id);
      }
      assertParentField(updates);
      assertUpdateBody(updates, ARC_FIELDS);
      checkTextLimits(updates, ['name', 'description']);

      // Read as on create.
      {
        const graphId = requireGraphId(req);
        const calendarOf = async () => (await req.container.graphRepository.findById(graphId))?.calendar;
        if (updates.start_time)
          updates.start_time = (await readRequestTime(updates.start_time, 'start_time', calendarOf)).date;
        if (updates.end_time)
          updates.end_time = (await readRequestTime(updates.end_time, 'end_time', calendarOf, 'end')).date;
      }

      const { arcRepository: repository, eventRepository } = await req.container.graphScopedRepositories(
        requireGraphId(req)
      );

      // Check if arc exists first
      const existingArc = await repository.findById(id);
      if (!existingArc) {
        throw new NotFoundError(`Arc with ID ${id} not found`, 'Arc', id);
      }
      assertEntityFields(updates, { isNew: false, existing: existingArc.metadata });

      // The hierarchy decides the arc's level and parent, and moves its subtree
      // with it. An impossible parent, or a level that does not fit it, is a 400
      // and nothing is written. Undone, and not announced, if it cannot be versioned.
      const updatedArc = await new ArcHierarchyService(req.container.graphWriteVersioningService).updateArc(
        requireGraphId(req),
        { arcRepository: repository, eventRepository },
        id,
        updates
      );

      if (!updatedArc) {
        throw new DatabaseError('Failed to update arc', 'update');
      }

      res.json({
        success: true,
        data: updatedArc.toJSON(),
        message: sameValue(existingArc.toJSON(), updatedArc.toJSON())
          ? 'Nothing to change: the arc already holds these values'
          : 'Arc updated successfully',
        requestId: req.requestId,
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes('Arc validation failed')) {
        next(new ValidationError(error.message, undefined, req.body));
      } else {
        next(error);
      }
    }
  })
);

/**
 * DELETE /arcs/:id - Delete an arc
 */
arcRoutes.delete(
  '/:id',
  ...entityPermission('write:arcs'),
  graphWrite(async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const { id } = req.params;

      if (!id || id.trim().length === 0) {
        throw new ValidationError('Arc ID is required', 'id', id);
      }

      const { arcRepository: repository, eventRepository } = await req.container.graphScopedRepositories(
        requireGraphId(req)
      );

      // Check if arc exists first
      const existingArc = await repository.findById(id);
      if (!existingArc) {
        throw new NotFoundError(`Arc with ID ${id} not found`, 'Arc', id);
      }

      // Its child arcs move to its parent (or to the top), each with its own
      // subtree one level up; its events stay, unassigned from it.
      const { deleted, moved, unassigned } = await new ArcHierarchyService(
        req.container.graphWriteVersioningService
      ).deleteArc(requireGraphId(req), { arcRepository: repository, eventRepository }, id);

      // Another request deleted it since it was read above.
      if (!deleted) {
        throw new NotFoundError(`Arc with ID ${id} not found`, 'Arc', id);
      }

      res.json({
        success: true,
        message:
          moved.length > 0 || unassigned.length > 0
            ? describeMoves(existingArc.name, 'delete', moved.length, unassigned.length)
            : 'Arc deleted successfully',
        data: { id, movedChildArcs: moved, unassignedEvents: unassigned },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  })
);

/**
 * POST /arcs/:id/restore - Take back an arc's deletion: the same id, with its
 * events and child arcs (see `restoreDeletedArc`).
 */
arcRoutes.post(
  '/:id/restore',
  ...entityPermission('write:arcs'),
  graphWrite(async (req: RequestWithContainer, res: Response) => {
    const restored = await restoreDeletedArc(req.container, requireGraphId(req), req.params.id);
    res.status(201).json({
      success: true,
      data: { ...restored, arc: restored.arc.toJSON() },
      message: 'Arc restored successfully',
      requestId: req.requestId,
    });
  })
);

/**
 * POST /arcs/:id/validate-hierarchy - Validate arc hierarchy
 */
// Validation of an existing arc: it reads, it does not write.
arcRoutes.post(
  '/:id/validate-hierarchy',
  ...entityPermission('read:arcs'),
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const { id } = req.params;

      if (!id || id.trim().length === 0) {
        throw new ValidationError('Arc ID is required', 'id', id);
      }

      const { arcRepository: repository } = await req.container.graphScopedRepositories(requireGraphId(req));

      // Get the arc
      const arc = await repository.findById(id);
      if (!arc) {
        throw new NotFoundError(`Arc with ID ${id} not found`, 'Arc', id);
      }

      // The temporal rule is parent-based: the arc lies within its own parent's
      // span, and its children lie within its. Arcs of other branches may overlap.
      const [parentArcs, childArcs, found] = await Promise.all([
        repository.findParentArcs(id),
        repository.findDirectChildren(id),
        new ArcHierarchyService(req.container.graphWriteVersioningService)
          .open(requireGraphId(req), { arcRepository: repository })
          .containment(id),
      ]);

      const violations: Array<{
        arcId: string;
        arcName: string;
        level: number;
        type: 'exceeds_parent_bounds' | 'fails_to_contain_child';
        message: string;
      }> = [];

      for (const problem of found) {
        const other = await repository.findById(problem.kind === 'time-parent' ? (problem.other ?? '') : problem.id);
        if (!other) continue;
        violations.push({
          arcId: other.id,
          arcName: other.name,
          level: other.level,
          type: problem.kind === 'time-parent' ? 'exceeds_parent_bounds' : 'fails_to_contain_child',
          message: problem.message,
        });
      }

      const validation = {
        isValid: violations.length === 0,
        arcId: arc.id,
        level: arc.level,
        parentArcs: parentArcs.map((p) => p.toJSON()),
        childArcs: childArcs.map((c) => c.toJSON()),
        violations,
      };

      res.json({
        success: true,
        data: validation,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);
