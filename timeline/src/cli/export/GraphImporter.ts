import * as fs from 'fs';
import { type WorldCalendarSet, adoptableCalendarSet, instantOfAxisTime, sameCalendarSet, storedCalendarSet, unreadDateReason } from '@althistory/calendar';
import { type ImportedTime, importedMetadata, readImportedTime } from '@/utils/importedTime';
import { ServiceContainer } from '@/container';
import { CausalRelationshipType } from '@/models/relationships';
import { ImportResultDto } from '../types';
import { ValidationErrorCLI } from '../utils/exitCodes';
import { importedEvidence, NO_EVIDENCE_PLACEHOLDER } from '@/utils/linkEvidence';
import { ArcHierarchyService, type PlanStep } from '@/services/ArcHierarchyService';
import { ValidationError } from '@/utils/errors';
import type { StoredCausalRelationship } from '@/services/CausalService';
import type { BatchLiveState, BatchStep } from '@/services/GraphWriteVersioningService';
import { deferLiveStoreSaves } from '@/utils/LocalGraphStore';

/**
 * The calendar an export carries. A field that does not check out is dropped
 * rather than failing the import, and without a usable epoch there is no
 * calendar (see `storedCalendarSet`): it only changes how dates are shown.
 */
function importedCalendar(metadata: Record<string, unknown> | undefined): WorldCalendarSet | undefined {
  // What a new calendar may hold (its dates must read back); see adoptableCalendarSet.
  return adoptableCalendarSet(metadata?.calendar) ?? undefined;
}

export class GraphImporter {
  async import(
    contentOrPath: string,
    container: ServiceContainer,
    options?: { strategy?: 'skip' | 'overwrite' | 'rename'; graphId?: string }
  ): Promise<ImportResultDto> {
    // The live store is saved once, when the import's writes are done, not after each entity (#56).
    return deferLiveStoreSaves(() => this.importNow(contentOrPath, container, options));
  }

  private async importNow(
    contentOrPath: string,
    container: ServiceContainer,
    options?: { strategy?: 'skip' | 'overwrite' | 'rename'; graphId?: string }
  ): Promise<ImportResultDto> {
    let rawContent = contentOrPath;

    // Check if input is a file path
    if (fs.existsSync(contentOrPath)) {
      rawContent = await fs.promises.readFile(contentOrPath, 'utf8');
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawContent) as Record<string, unknown>;
    } catch {
      throw new ValidationErrorCLI('Import content must be valid JSON');
    }

    const strategy = options?.strategy || 'skip';

    // Extract entities from either AlthistoryExport shape or flat shape
    const dataObj = (parsed.data as Record<string, unknown> | undefined) || parsed;
    const metadataObj = parsed.metadata as Record<string, unknown> | undefined;

    const events = (dataObj.events as Array<Record<string, unknown>> | undefined) || [];
    const arcs = (dataObj.arcs as Array<Record<string, unknown>> | undefined) || [];
    const rels = (dataObj.causalRelationships as Array<Record<string, unknown>> | undefined) || [];

    // The dates are read with the calendars of the graph they go into (an
    // existing one's, or the one a new graph takes from the document), all of
    // them before anything is written.
    const findGraph = (id: unknown) =>
      typeof id === 'string' && id ? container.graphRepository.findById(id).catch(() => null) : Promise.resolve(null);
    const existingTarget = options?.graphId ? await findGraph(options.graphId) : await findGraph(metadataObj?.graphId);
    const calendar = existingTarget ? (storedCalendarSet(existingTarget.calendar) ?? undefined) : importedCalendar(metadataObj);
    const warnings: string[] = [];
    const own = importedCalendar(metadataObj);
    if (existingTarget && own && !sameCalendarSet(own, calendar ?? null)) {
      warnings.push(
        calendar
          ? "The document's dates are in its own world calendars, which this graph does not keep: they are shown in the graph's calendars instead."
          : "The document's dates are in its own world calendars, and this graph has none: they are shown as Gregorian dates. Import into a new graph to keep the calendars."
      );
    }
    const problems: string[] = [];
    const readTime = (value: unknown, edge: 'start' | 'end', where: string): ImportedTime => {
      const read = typeof value === 'string' ? readImportedTime(value, calendar, edge) : null;
      if (!read) problems.push(`${where}: ${unreadDateReason(calendar, String(value ?? ''))}`);
      return read ?? { iso: '', time: BigInt(0), precision: 'day' };
    };
    // (An entity without an id is skipped below, so its dates are not read.)
    const arcTimes = new Map(
      arcs.flatMap((arc, index) =>
        arc.id ? [[arc, { start: readTime(arc.start_time, 'start', `arcs[${index}].start_time`), end: readTime(arc.end_time, 'end', `arcs[${index}].end_time`) }] as const] : []
      )
    );
    const eventTimes = new Map(
      events.flatMap((event, index) => (event.id ? [[event, readTime(event.timestamp, 'start', `events[${index}].timestamp`)] as const] : []))
    );
    if (problems.length > 0) {
      throw new ValidationErrorCLI(`Import refused: ${problems.slice(0, 5).join('; ')}${problems.length > 5 ? `; and ${problems.length - 5} more` : ''}`);
    }

    // An id listed twice is refused under every strategy, before a graph or
    // an entity is written: which entry should win is not for the importer to
    // guess, and "already exists" would blame the target graph. Arcs and events
    // share one id namespace in the live store, so an arc and an event with the
    // same id are the same mistake.
    const listed = new Map<string, Array<{ kind: 'arc' | 'event'; position: string }>>();
    for (const [kind, list] of [['arc', arcs], ['event', events]] as const) {
      list.forEach((entity, index) => {
        const id = String(entity.id || '');
        if (!id) return;
        const at = listed.get(id) ?? [];
        at.push({ kind, position: `${kind}s[${index}]` });
        listed.set(id, at);
      });
    }
    const repeated: string[] = [];
    for (const [id, at] of listed) {
      if (at.length < 2) continue;
      const positions = at.map((entry) => entry.position);
      if (at.every((entry) => entry.kind === at[0].kind)) {
        repeated.push(
          at.length === 2
            ? `${at[0].kind} id "${id}" appears twice in the document, at ${positions[0]} and ${positions[1]}`
            : `${at[0].kind} id "${id}" appears ${at.length} times in the document, at ${positions.join(', ')}`
        );
      } else {
        repeated.push(`id "${id}" is used by ${positions.join(' and ')} (an arc and an event cannot share an id)`);
      }
    }
    if (repeated.length > 0) {
      throw new ValidationErrorCLI(`Import refused: ${repeated.slice(0, 5).join('; ')}${repeated.length > 5 ? `; and ${repeated.length - 5} more` : ''}. Each id may be listed once.`);
    }

    // Resolve target graph
    let targetGraphId = options?.graphId;
    if (!targetGraphId) {
      if (metadataObj?.graphId && typeof metadataObj.graphId === 'string') {
        const existing = await container.graphRepository.findById(metadataObj.graphId);
        if (existing) {
          targetGraphId = existing.id;
        } else {
          // Create graph by name
          const created = await container.graphRepository.create({
            name: (metadataObj.graphName as string) || 'Imported Timeline',
            description: (metadataObj.description as string) || 'Imported from file',
            calendar: importedCalendar(metadataObj),
          });
          targetGraphId = created.id;
        }
      } else {
        const created = await container.graphRepository.create({
          name: (metadataObj?.graphName as string) || 'Imported Timeline',
          description: (metadataObj?.description as string) || 'Imported from file',
          calendar: importedCalendar(metadataObj),
        });
        targetGraphId = created.id;
      }
    }

    const scoped = await container.graphScopedRepositories(targetGraphId);

    // The same refusal for an id the target graph already uses for the other kind.
    const otherKind: string[] = [];
    for (const [index, arcData] of arcs.entries()) {
      const id = String(arcData.id || '');
      if (id && (await scoped.eventRepository.findById(id))) otherKind.push(`arc id "${id}" (arcs[${index}]) is already used by an event in the graph`);
    }
    for (const [index, evtData] of events.entries()) {
      const id = String(evtData.id || '');
      if (id && (await scoped.arcRepository.findById(id))) otherKind.push(`event id "${id}" (events[${index}]) is already used by an arc in the graph`);
    }
    if (otherKind.length > 0) {
      throw new ValidationErrorCLI(`Import refused: ${otherKind.slice(0, 5).join('; ')}${otherKind.length > 5 ? `; and ${otherKind.length - 5} more` : ''}`);
    }
    const idMap = new Map<string, string>();

    const imported = { events: 0, arcs: 0, relationships: 0 };
    const skipped = { events: 0, arcs: 0, relationships: 0 };
    let conflicts = 0;

    // What the import wrote, to record as one version once it is done.
    const wroteArcs = new Set<string>();
    const wroteEvents = new Set<string>();
    const wroteLinks = new Map<string, { cause_event_id: string; effect_event_id: string }>();
    const steps: BatchStep[] = [];
    let deletedLinks = false;
    const wrote = (type: 'arc' | 'event', id: string, operation: 'create' | 'update'): void => {
      (type === 'arc' ? wroteArcs : wroteEvents).add(id);
      steps.push({ operation, type, id });
    };

    // A renamed arc's new id is settled before any arc is written, so a child
    // listed before its parent still names the parent's new id.
    if (strategy === 'rename') {
      for (const arcData of arcs) {
        const origId = String(arcData.id || '');
        if (origId && (await scoped.arcRepository.findById(origId))) {
          idMap.set(origId, `arc_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`);
        }
      }
    }

    // An arc's metadata with its parent recorded where the live store keeps
    // one (`metadata.parentArcId`): the export's `parent_arc_id` field when it
    // carries one, else the metadata's own, either remapped by the id map the
    // same way. Left naming the original, a renamed copy sent its subtree back
    // to the original parent.
    const arcMetadata = (arcData: Record<string, unknown>): Record<string, unknown> => {
      const metadata = { ...((arcData.metadata as Record<string, unknown> | undefined) || {}) };
      const named = [arcData.parent_arc_id, metadata.parentArcId].find((value): value is string => typeof value === 'string' && value !== '');
      if (named !== undefined) metadata.parentArcId = idMap.get(named) ?? named;
      return metadata;
    };

    // 1. Process Arcs
    //
    // The arcs go through the arc hierarchy, as every other write of an arc
    // does: the document's arcs (and the ones it leaves alone) are judged
    // together, as one end state, before any is written, so an import cannot
    // leave an arc under a missing parent, at a level that does not fit it, or
    // outside its parent's span; and an arc moved with another (a subtree)
    // follows it.
    type ArcRequest = {
      name: string;
      description: string | undefined;
      start_time: Date;
      end_time: Date;
      level: number;
      metadata: Record<string, unknown>;
    };
    const arcOps: Array<{ kind: 'create' | 'update'; id: string; request: ArcRequest }> = [];
    for (const arcData of arcs) {
      const origId = String(arcData.id || '');
      if (!origId) continue;
      const request = (): ArcRequest => ({
        name: String(arcData.name || ''),
        description: arcData.description ? String(arcData.description) : undefined,
        start_time: instantOfAxisTime(arcTimes.get(arcData)!.start.time) ?? new Date(NaN),
        end_time: instantOfAxisTime(arcTimes.get(arcData)!.end.time) ?? new Date(NaN),
        level: typeof arcData.level === 'number' ? arcData.level : 0,
        metadata: arcMetadata(arcData),
      });

      const existing = await scoped.arcRepository.findById(origId);
      if (!existing) {
        arcOps.push({ kind: 'create', id: origId, request: request() });
        continue;
      }
      conflicts++;
      if (strategy === 'skip') {
        skipped.arcs++;
      } else if (strategy === 'overwrite') {
        arcOps.push({ kind: 'update', id: origId, request: request() });
      } else if (strategy === 'rename') {
        arcOps.push({ kind: 'create', id: idMap.get(origId)!, request: request() });
      }
    }
    const hierarchy = new ArcHierarchyService(container.graphWriteVersioningService).open(targetGraphId, scoped);
    try {
      await hierarchy.preflight(arcOps.map((op): PlanStep => (op.kind === 'create' ? { kind: 'create', data: { id: op.id, ...op.request } } : { kind: 'update', id: op.id, data: op.request })));
    } catch (error) {
      if (error instanceof ValidationError) throw new ValidationErrorCLI(`Import refused: ${error.message}`);
      throw error;
    }
    try {
      for (const op of arcOps) {
        if (op.kind === 'create') await hierarchy.create({ id: op.id, ...op.request });
        else await hierarchy.update(op.id, op.request);
        wrote('arc', op.id, op.kind);
        imported.arcs++;
      }
      await hierarchy.finish();
    } catch (error) {
      await hierarchy.undo().catch(() => undefined);
      throw error;
    }
    for (const id of hierarchy.moved()) wrote('arc', id, 'update');

    // 2. Process Events
    for (const evtData of events) {
      const origId = String(evtData.id || '');
      if (!origId) continue;

      const existing = await scoped.eventRepository.findById(origId);
      const time = eventTimes.get(evtData)!;
      // A month's or a year's precision as the API records it (an export's stated one is kept).
      const meta = { ...importedMetadata(evtData.metadata, time) };
      if (meta.arcId && idMap.has(String(meta.arcId))) {
        meta.arcId = idMap.get(String(meta.arcId));
      }

      if (existing) {
        conflicts++;
        if (strategy === 'skip') {
          skipped.events++;
          continue;
        } else if (strategy === 'overwrite') {
          await scoped.eventRepository.update(origId, {
            description: String(evtData.description || ''),
            timestamp: (instantOfAxisTime(time.time) ?? new Date(NaN)),
            actor: String(evtData.actor || 'Unknown'),
            target: String(evtData.target || 'None'),
            metadata: meta,
          });
          wrote('event', origId, 'update');
          imported.events++;
          continue;
        } else if (strategy === 'rename') {
          const newId = `evt_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
          idMap.set(origId, newId);
          await scoped.eventRepository.create({
            id: newId,
            description: String(evtData.description || ''),
            timestamp: (instantOfAxisTime(time.time) ?? new Date(NaN)),
            actor: String(evtData.actor || 'Unknown'),
            target: String(evtData.target || 'None'),
            metadata: meta,
          });
          wrote('event', newId, 'create');
          imported.events++;
          continue;
        }
      } else {
        await scoped.eventRepository.create({
          id: origId,
          description: String(evtData.description || ''),
          timestamp: (instantOfAxisTime(time.time) ?? new Date(NaN)),
          actor: String(evtData.actor || 'Unknown'),
          target: String(evtData.target || 'None'),
          metadata: meta,
        });
        wrote('event', origId, 'create');
        imported.events++;
      }
    }

    // 3. Process Causal Relationships
    const existingRels = await scoped.causalService.getAllRelationships();
    // Links the export holds without evidence (an old export): kept, with a
    // placeholder, and counted in one warning rather than failing the import.
    let linksWithoutEvidence = 0;
    for (const relData of rels) {
      let causeId = String(relData.cause_event_id || '');
      let effectId = String(relData.effect_event_id || '');

      if (idMap.has(causeId)) causeId = idMap.get(causeId)!;
      if (idMap.has(effectId)) effectId = idMap.get(effectId)!;

      const causeExists = await scoped.eventRepository.findById(causeId);
      const effectExists = await scoped.eventRepository.findById(effectId);

      if (!causeExists || !effectExists) {
        skipped.relationships++;
        continue;
      }

      const existingRel = existingRels.find(
        (r) => r.cause_event_id === causeId && r.effect_event_id === effectId
      );

      const linkEvidence = importedEvidence(relData.evidence);
      const relType: CausalRelationshipType =
        relData.relationship_type === 'indirect' || relData.relationship_type === 'contributory'
          ? relData.relationship_type
          : 'direct';

      if (existingRel) {
        conflicts++;
        if (strategy === 'skip') {
          skipped.relationships++;
          continue;
        } else if (strategy === 'overwrite') {
          try {
            await scoped.causalService.deleteCausalLink(causeId, effectId);
            deletedLinks = true;
            wroteLinks.set(JSON.stringify([causeId, effectId]), { cause_event_id: causeId, effect_event_id: effectId });
            await scoped.causalService.createCausalLink(causeExists, effectExists, {
              weight: typeof relData.weight === 'number' ? relData.weight : 0.8,
              confidence: typeof relData.confidence === 'number' ? relData.confidence : 0.8,
              evidence: linkEvidence.evidence,
              relationship_type: relType,
            });
            steps.push({ operation: 'update', type: 'relationship', id: `${causeId}_${effectId}` });
            imported.relationships++;
            if (linkEvidence.placeholder) linksWithoutEvidence++;
          } catch {
            skipped.relationships++;
          }
        } else if (strategy === 'rename') {
          // Already mapped; skip duplicate
          skipped.relationships++;
        }
      } else {
        try {
          await scoped.causalService.createCausalLink(causeExists, effectExists, {
            weight: typeof relData.weight === 'number' ? relData.weight : 0.8,
            confidence: typeof relData.confidence === 'number' ? relData.confidence : 0.8,
            evidence: linkEvidence.evidence,
            relationship_type: relType,
          });
          wroteLinks.set(JSON.stringify([causeId, effectId]), { cause_event_id: causeId, effect_event_id: effectId });
          steps.push({ operation: 'create', type: 'relationship', id: `${causeId}_${effectId}` });
          imported.relationships++;
          if (linkEvidence.placeholder) linksWithoutEvidence++;
        } catch {
          conflicts++;
          skipped.relationships++;
        }
      }
    }

    if (linksWithoutEvidence > 0) {
      warnings.push(
        `${linksWithoutEvidence} imported ${linksWithoutEvidence === 1 ? 'link has' : 'links have'} no evidence in the file and ${linksWithoutEvidence === 1 ? 'was' : 'were'} stored with "${NO_EVIDENCE_PLACEHOLDER}"`
      );
    }
    // Record the import as one version, as the API importer and the batch
    // routes do. The live store is written directly above, so without this the
    // head and every export stayed as they were, and a rollback, merge or
    // branch (which rebuild the live store from the head) lost the import.
    // What is recorded is what the live store now holds of what was written.
    if (steps.length > 0 || deletedLinks) {
      const state: BatchLiveState = { deletesLinks: deletedLinks, parents: hierarchy.parents() };
      if (wroteArcs.size > 0) {
        state.arcs = new Map();
        for (const id of wroteArcs) state.arcs.set(id, await scoped.arcRepository.findById(id));
      }
      if (wroteEvents.size > 0) {
        state.events = new Map();
        for (const id of wroteEvents) state.events.set(id, await scoped.eventRepository.findById(id));
      }
      if (wroteLinks.size > 0) {
        const all = (await scoped.causalService.getAllRelationships()) as StoredCausalRelationship[];
        state.links = [...wroteLinks.values()].map((pair) => ({
          ...pair,
          live: all.filter((link) => link.cause_event_id === pair.cause_event_id && link.effect_event_id === pair.effect_event_id),
        }));
      }
      await container.graphWriteVersioningService.recordBatch(targetGraphId, state, steps);
    }

    return {
      graphId: targetGraphId,
      imported,
      skipped,
      conflicts,
      strategy,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }
}
