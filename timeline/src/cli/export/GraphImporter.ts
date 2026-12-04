import { type WorldCalendarSet, adoptableCalendarSet, instantOfAxisTime, sameCalendarSet, storedCalendarSet, unreadDateReason } from '@althistory/calendar';
import { type ImportedTime, importedMetadata, readImportedTime } from '@/utils/importedTime';
import { ServiceContainer } from '@/container';
import { CausalRelationship, CausalRelationshipType } from '@/models/relationships';
import { ImportResultDto } from '../types';
import { CLIError, NotFoundErrorCLI, ValidationErrorCLI } from '../utils/exitCodes';
import { readDocumentArgument } from '../utils/userPath';
import { importedEvidence, NO_EVIDENCE_PLACEHOLDER } from '@/utils/linkEvidence';
import { ArcHierarchyService, type PlanStep } from '@/services/ArcHierarchyService';
import { ValidationError } from '@/utils/errors';
import type { StoredCausalRelationship } from '@/services/CausalService';
import type { BatchLiveState, BatchStep } from '@/services/GraphWriteVersioningService';
import { deferLiveStoreSaves } from '@/utils/LocalGraphStore';
import { ImportService } from '@/services/ImportService';
import { type ImportGraphState, emptyGraphState, judgeImportPlan, planImport } from '@/services/importPlan';
import { importRefusal, type ImportReason } from './importRefusal';
import type { AlthistoryExport, ExportMetadata } from '@/services/ExportService';

/**
 * The calendar an export carries. A field that does not check out is dropped
 * rather than failing the import, and without a usable epoch there is no
 * calendar (see `storedCalendarSet`): it only changes how dates are shown.
 */
function importedCalendar(metadata: Record<string, unknown> | undefined): WorldCalendarSet | undefined {
  // What a new calendar may hold (its dates must read back); see adoptableCalendarSet.
  return adoptableCalendarSet(metadata?.calendar) ?? undefined;
}

/** A write's undoing, and what it puts back (named in the error when it fails). */
type UndoStep = { what: string; run: () => Promise<void> };

/** The fields of an event as the importer writes them (an actor or a target left out is "Unknown" / "None"). */
function eventRequest(evtData: Record<string, unknown>): { description: string; actor: string; target: string } {
  return {
    description: String(evtData.description || ''),
    actor: String(evtData.actor || 'Unknown'),
    target: String(evtData.target || 'None'),
  };
}

/** A link as the importer writes it, and whether its evidence is the placeholder for an old export's missing one. */
function linkRequest(relData: Record<string, unknown>): { link: CausalRelationship; placeholder: boolean } {
  const evidence = importedEvidence(relData.evidence);
  const type: CausalRelationshipType =
    relData.relationship_type === 'indirect' || relData.relationship_type === 'contributory' ? relData.relationship_type : 'direct';
  return {
    link: {
      weight: typeof relData.weight === 'number' ? relData.weight : 0.8,
      confidence: typeof relData.confidence === 'number' ? relData.confidence : 0.8,
      evidence: evidence.evidence,
      relationship_type: type,
    },
    placeholder: evidence.placeholder,
  };
}

/** The -g graph as the importer finds it, for its plan: its events (with their dates) and its links. */
async function liveGraphState(scope: Awaited<ReturnType<ServiceContainer['graphScopedRepositories']>>): Promise<ImportGraphState> {
  const events = await scope.eventRepository.findAll();
  const links = (await scope.causalService.getAllRelationships()) as StoredCausalRelationship[];
  return {
    events: events.map((event) => ({ id: event.id, timestamp: event.timestamp })),
    arcs: [],
    relationships: links.map((link) => ({ id: link.id, cause_event_id: link.cause_event_id, effect_event_id: link.effect_event_id })),
    pressures: [],
  };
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
    // JSON text, or a file read against the caller's directory ("file not found" when there is none).
    const rawContent = await readDocumentArgument(contentOrPath);

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawContent) as Record<string, unknown>;
    } catch {
      throw new ValidationErrorCLI('Import content must be valid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ValidationErrorCLI('Import content must be an export document (a JSON object with version, metadata and data)');
    }

    const strategy = options?.strategy || 'skip';

    // Extract entities from either AlthistoryExport shape or flat shape
    const dataObj = (parsed.data as Record<string, unknown> | undefined) || parsed;
    const metadataObj = parsed.metadata as Record<string, unknown> | undefined;

    // A section that is there but is not a list is refused (exit 2), as the
    // server's importer refuses it, before anything walks it.
    if (!dataObj || typeof dataObj !== 'object' || Array.isArray(dataObj)) {
      throw importRefusal([{ path: '$.data', message: 'Data section must be an object', code: 'INVALID_TYPE' }]);
    }
    const notLists = (['events', 'arcs', 'causalRelationships', 'inferredPressures'] as const).filter(
      (section) => dataObj[section] !== undefined && dataObj[section] !== null && !Array.isArray(dataObj[section])
    );
    if (notLists.length > 0) {
      throw importRefusal(notLists.map((section) => ({ path: `$.data.${section}`, message: `${section} must be an array`, code: 'INVALID_TYPE' })));
    }
    if (metadataObj !== undefined && metadataObj !== null && (typeof metadataObj !== 'object' || Array.isArray(metadataObj))) {
      throw importRefusal([{ path: '$.metadata', message: 'Metadata section must be an object', code: 'INVALID_TYPE' }]);
    }

    const events = (dataObj.events as Array<Record<string, unknown>> | undefined) || [];
    const arcs = (dataObj.arcs as Array<Record<string, unknown>> | undefined) || [];
    const listedRels = (dataObj.causalRelationships as Array<Record<string, unknown>> | undefined) || [];
    const pressures = (dataObj.inferredPressures as Array<Record<string, unknown>> | undefined) || [];

    // The dates are read with the calendars of the graph they go into (an
    // existing one's, or the one a new graph takes from the document), all of
    // them before anything is written.
    const findGraph = (id: unknown) =>
      typeof id === 'string' && id ? container.graphRepository.findById(id).catch(() => null) : Promise.resolve(null);
    // The graph named with -g, and no other: without it the import makes a
    // new graph, as the remote engine (and the API's default mode) does, even
    // when the document names a graph that exists -- re-importing an export
    // used to write back into the graph it came from.
    const existingTarget = options?.graphId ? await findGraph(options.graphId) : null;
    if (options?.graphId && !existingTarget) {
      throw new NotFoundErrorCLI(`Graph not found: ${options.graphId}`);
    }
    // A link that names the target graph for an end names this graph: it is
    // checked, and written, as a link within it, exactly as one that names none.
    const rels = listedRels.map((rel) => {
      if (!existingTarget || !rel || typeof rel !== 'object') return rel;
      if (rel.causeGraphId !== existingTarget.id && rel.effectGraphId !== existingTarget.id) return rel;
      const local = { ...rel };
      if (local.causeGraphId === existingTarget.id) delete local.causeGraphId;
      if (local.effectGraphId === existingTarget.id) delete local.effectGraphId;
      return local;
    });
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
    const service = new ImportService({ dataDir: container.config.localExecution.dataDirectory });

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

    // The server importer's own checks (ImportService.validateFormat, then its
    // temporal and cross-graph checks), before a graph or an entity is written,
    // on the document as this importer reads it: every entity's raw fields (a
    // weight of "5" is refused, not read as 0.8), ids (an event without one, a
    // link id listed twice), references, a cause after its effect, the arcs'
    // fields and hierarchy, the version and the checksum. So a document that
    // would fail half way fails here instead.
    //
    // A document without a `version` is a fragment (a `data` section, say, to
    // merge with -g), and is not asked for what only a whole export has: the
    // version, the rest of `metadata`, and its links' own ids (the CLI gives such a
    // link a fresh id). For any document, a link's event or an arc's parent
    // may be in the -g graph rather than in the document (one in neither is
    // refused), and a link with an end in the graph is checked for a cause
    // after its effect against the stored event's time.
    const refusals: ImportReason[] = [];
    const checksum = metadataObj && typeof metadataObj === 'object' ? metadataObj.checksum : undefined;
    const carriesChecksum = checksum !== undefined && checksum !== null && checksum !== '';
    if (carriesChecksum && typeof checksum !== 'string') {
      refusals.push({ path: '$.metadata.checksum', message: 'checksum must be a string', code: 'INVALID_TYPE' });
    } else if (carriesChecksum && (!parsed.data || typeof parsed.data !== 'object')) {
      refusals.push({ path: '$.data', message: 'A document with a checksum must have a data section for it to cover', code: 'MISSING_FIELD' });
    } else if (carriesChecksum) {
      const checksumError = service.validateChecksum({ metadata: metadataObj as unknown as ExportMetadata, data: parsed.data });
      if (checksumError) refusals.push(checksumError);
    }
    if (refusals.length > 0) throw importRefusal(refusals);

    // The parent an arc names in `metadata.parentArcId` only is the parent this
    // importer writes, so it is the one the hierarchy is checked with.
    const arcsAsRead = arcs.map((arc) => {
      const metadataParent = (arc?.metadata as Record<string, unknown> | undefined)?.parentArcId;
      return arc && typeof arc === 'object' && (arc.parent_arc_id === undefined || arc.parent_arc_id === null) && typeof metadataParent === 'string' && metadataParent !== ''
        ? { ...arc, parent_arc_id: metadataParent }
        : arc;
    });
    const asRead = {
      version: parsed.version,
      metadata: metadataObj && typeof metadataObj === 'object' ? { ...metadataObj, checksum: undefined } : metadataObj,
      provenance: parsed.provenance,
      data: { ...dataObj, events, arcs: arcsAsRead, causalRelationships: rels, inferredPressures: pressures },
    };
    const targetScope = existingTarget ? await container.graphScopedRepositories(existingTarget.id) : undefined;
    const inTarget = async (kind: 'event' | 'arc', id: string): Promise<boolean> =>
      targetScope !== undefined && (await (kind === 'event' ? targetScope.eventRepository : targetScope.arcRepository).findById(id)) !== null;
    const validation = await service.validateFormat(asRead, existingTarget ? (storedCalendarSet(existingTarget.calendar) ?? null) : undefined);
    const fragment = parsed.version === undefined;
    // What the server's check warns of, as the daemon reports it in remote
    // mode -- except what this importer says in words of its own (a calendar
    // the graph does not keep, links without evidence), and the checksum,
    // which was checked above on the document as written (`asRead` leaves it
    // out). A fragment is not an export, so it is not told it lacks what an
    // export carries: a checksum, provenance, or (when it adds only arcs, say)
    // events.
    for (const warning of validation.warnings) {
      if (warning.code === 'CALENDAR_MISMATCH' || warning.code === 'MISSING_EVIDENCE' || warning.code === 'MISSING_CHECKSUM') continue;
      if (fragment && (warning.code === 'MISSING_PROVENANCE' || warning.code === 'EMPTY_COLLECTION')) continue;
      warnings.push(warning.message);
    }
    if (!carriesChecksum && !fragment) {
      const missing = validation.warnings.find((warning) => warning.code === 'MISSING_CHECKSUM');
      if (missing) warnings.push(missing.message);
    }
    // A fragment may leave a metadata field out; one it gives must be right.
    const metadataField = (path: string): unknown =>
      path === '$.metadata' ? metadataObj : (metadataObj as Record<string, unknown> | undefined)?.[path.slice('$.metadata.'.length)];
    for (const error of validation.errors) {
      if (fragment && error.path === '$.version') continue;
      if (fragment && error.path.startsWith('$.metadata') && error.code === 'MISSING_FIELD' && (metadataField(error.path) === undefined || metadataField(error.path) === null)) continue;
      // A link's order is judged once, on the plan of what is written (below).
      if (error.code === 'CAUSAL_PARADOX' && /^\$\.data\.causalRelationships\[\d+\]$/.test(error.path)) continue;
      // The CLI keys a link by its events and gives one without an id a fresh id, so a fragment's link may leave its id out.
      if (fragment && error.code === 'MISSING_FIELD' && /^\$\.data\.causalRelationships\[\d+\]\.id$/.test(error.path)) continue;
      if (error.code === 'ORPHAN_REFERENCE') {
        const link = /^\$\.data\.causalRelationships\[(\d+)\]\.(cause|effect)_event_id$/.exec(error.path);
        if (link && (await inTarget('event', String(rels[Number(link[1])]?.[`${link[2]}_event_id`])))) continue;
        const parent = /^\$\.data\.arcs\[(\d+)\]\.parent_arc_id$/.exec(error.path);
        if (parent && (await inTarget('arc', String(arcsAsRead[Number(parent[1])]?.parent_arc_id)))) continue;
        // A pressure's event or arc, as a link's: in the document or the -g graph.
        const named = /^\$\.data\.inferredPressures\[(\d+)\]\.(evidence_event_ids|affected_arc_ids)\[(\d+)\]$/.exec(error.path);
        if (named) {
          const list = pressures[Number(named[1])]?.[named[2]!];
          const id = Array.isArray(list) ? list[Number(named[3])] : undefined;
          if (await inTarget(named[2] === 'evidence_event_ids' ? 'event' : 'arc', String(id))) continue;
        }
      }
      refusals.push(error);
    }
    if (refusals.length > 0) throw importRefusal(refusals);
    const { data: readDocument } = await service.readDates(asRead as unknown as AlthistoryExport, {
      graphId: existingTarget?.id,
      mode: existingTarget ? 'merge' : 'create-new',
    });
    const documentErrors = [...service.validateTemporalConstraints(readDocument), ...(await service.validateCrossGraphReferences(readDocument))];
    if (documentErrors.length > 0) throw importRefusal(documentErrors);

    // The causal order of the graph the import ends with, judged as the API
    // importer judges it: on the plan of what is written (the API importer's
    // own planner), at the dates each event ends with -- the document's for an
    // event written or renamed (a link joins the copy), the stored one for an
    // event the graph keeps under `skip` or alone holds -- and every link the
    // graph keeps whose event `overwrite` re-dates (#59). An event, or a link
    // (by its id), that the graph already holds is a conflict the strategy settles.
    const graph = targetScope ? await liveGraphState(targetScope) : emptyGraphState();
    const held = { event: new Set(graph.events.map((event) => event.id)), relationship: new Set(graph.relationships.map((link) => link.id)) };
    const plan = planImport({
      document: readDocument,
      graph,
      mode: existingTarget ? 'merge' : 'create-new',
      graphId: existingTarget?.id,
      settle: (kind, id) => ((kind === 'event' || kind === 'relationship') && held[kind].has(id) ? strategy : undefined),
    });
    const paradoxes = judgeImportPlan(plan, graph);
    if (paradoxes.length > 0) throw importRefusal(paradoxes);

    // Everything below is undone if any of it fails (Req 6.5: an import is
    // all or nothing), and a graph this import made is removed.
    const undo: UndoStep[] = [];
    let createdGraphId: string | undefined;
    // What could not be undone is named in the error, so a partial graph is
    // never left behind without a word.
    const rollBack = async (): Promise<string[]> => {
      const left: string[] = [];
      for (const step of undo.reverse()) {
        try {
          await step.run();
        } catch (error) {
          left.push(`${step.what}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (createdGraphId) {
        await container.graphService.removeGraph(createdGraphId).catch((error: unknown) => {
          left.push(`the graph ${createdGraphId} this import made was left behind: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
      return left;
    };

    let targetGraphId = existingTarget?.id;
    if (!targetGraphId) {
      const created = await container.graphRepository.create({
        name: (metadataObj?.graphName as string) || 'Imported Timeline',
        description: (metadataObj?.description as string) || 'Imported from file',
        calendar: importedCalendar(metadataObj),
      });
      targetGraphId = created.id;
      createdGraphId = created.id;
    }

    try {
      return await this.write(targetGraphId, container, strategy, { arcs, events, rels, pressures, arcTimes, eventTimes, warnings }, undo);
    } catch (error) {
      const left = [...((error as { notUndone?: string[] }).notUndone ?? []), ...(await rollBack())];
      if (left.length === 0) throw error;
      const message = `${error instanceof Error ? error.message : String(error)}. The import was undone except for: ${left.join('; ')}`;
      throw error instanceof CLIError ? new CLIError(message, error.exitCode, error.code, error.details) : new CLIError(message);
    }
  }

  /** Write the document's entities into the graph, recording how to undo each write in `undo`. */
  private async write(
    targetGraphId: string,
    container: ServiceContainer,
    strategy: 'skip' | 'overwrite' | 'rename',
    document: {
      arcs: Array<Record<string, unknown>>;
      events: Array<Record<string, unknown>>;
      rels: Array<Record<string, unknown>>;
      pressures: Array<Record<string, unknown>>;
      arcTimes: ReadonlyMap<Record<string, unknown>, { start: ImportedTime; end: ImportedTime }>;
      eventTimes: ReadonlyMap<Record<string, unknown>, ImportedTime>;
      warnings: string[];
    },
    undo: UndoStep[]
  ): Promise<ImportResultDto> {
    const { arcs, events, rels, pressures, arcTimes, eventTimes, warnings } = document;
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

    const imported = { events: 0, arcs: 0, relationships: 0, pressures: 0 };
    const skipped = { events: 0, arcs: 0, relationships: 0, pressures: 0 };
    // What the live models do not carry and the version keeps (a `sourceRef`),
    // by `type:id`, laid over the version this import records.
    const versionOnly = new Map<string, Record<string, unknown>>();
    const keepSource = (type: 'event' | 'arc' | 'relationship', id: string, data: Record<string, unknown>): void => {
      if (typeof data.sourceRef === 'string' && data.sourceRef !== '') versionOnly.set(`${type}:${id}`, { sourceRef: data.sourceRef });
    };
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
    const arcOps: Array<{ kind: 'create' | 'update'; id: string; request: ArcRequest; data: Record<string, unknown> }> = [];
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
        arcOps.push({ kind: 'create', id: origId, request: request(), data: arcData });
        continue;
      }
      conflicts++;
      if (strategy === 'skip') {
        skipped.arcs++;
      } else if (strategy === 'overwrite') {
        arcOps.push({ kind: 'update', id: origId, request: request(), data: arcData });
      } else if (strategy === 'rename') {
        arcOps.push({ kind: 'create', id: idMap.get(origId)!, request: request(), data: arcData });
      }
    }
    const hierarchy = new ArcHierarchyService(container.graphWriteVersioningService).open(targetGraphId, scoped);
    try {
      await hierarchy.preflight(arcOps.map((op): PlanStep => (op.kind === 'create' ? { kind: 'create', data: { id: op.id, ...op.request } } : { kind: 'update', id: op.id, data: op.request })));
    } catch (error) {
      if (error instanceof ValidationError) throw new ValidationErrorCLI(`Import refused: ${error.message}`);
      throw error;
    }
    // The session remembers every arc it wrote (and moved), and puts them back.
    undo.push({
      what: 'the arcs it wrote',
      run: async () => {
        // The session puts back what it can and names what it could not.
        const failures = await hierarchy.undo();
        if (failures.length > 0) throw new Error(failures.map((failure) => `arc ${failure.id}: ${failure.error}`).join('; '));
      },
    });
    for (const op of arcOps) {
      if (op.kind === 'create') await hierarchy.create({ id: op.id, ...op.request });
      else await hierarchy.update(op.id, op.request);
      keepSource('arc', op.id, op.data);
      wrote('arc', op.id, op.kind);
      imported.arcs++;
    }
    await hierarchy.finish();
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
          const before = existing;
          undo.push({ what: `event ${origId} (to put back as it was)`, run: async () => {
            await scoped.eventRepository.update(origId, {
              description: before.description,
              timestamp: before.timestamp,
              actor: before.actor,
              target: before.target,
              metadata: before.metadata,
            });
          } });
          await scoped.eventRepository.update(origId, {
            ...eventRequest(evtData),
            timestamp: (instantOfAxisTime(time.time) ?? new Date(NaN)),
            metadata: meta,
          });
          keepSource('event', origId, evtData);
          wrote('event', origId, 'update');
          imported.events++;
          continue;
        } else if (strategy === 'rename') {
          const newId = `evt_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
          idMap.set(origId, newId);
          undo.push({ what: `event ${newId} (to delete)`, run: () => scoped.eventRepository.delete(newId).then(() => undefined) });
          await scoped.eventRepository.create({
            id: newId,
            ...eventRequest(evtData),
            timestamp: (instantOfAxisTime(time.time) ?? new Date(NaN)),
            metadata: meta,
          });
          keepSource('event', newId, evtData);
          wrote('event', newId, 'create');
          imported.events++;
          continue;
        }
      } else {
        undo.push({ what: `event ${origId} (to delete)`, run: () => scoped.eventRepository.delete(origId).then(() => undefined) });
        await scoped.eventRepository.create({
          id: origId,
          ...eventRequest(evtData),
          timestamp: (instantOfAxisTime(time.time) ?? new Date(NaN)),
          metadata: meta,
        });
        keepSource('event', origId, evtData);
        wrote('event', origId, 'create');
        imported.events++;
      }
    }

    // 3. Process Causal Relationships
    const existingRels = await scoped.causalService.getAllRelationships();
    // A link keeps the document's id unless the graph already has a link by it
    // (a copy made under `rename`, say); one without an id gets a fresh one.
    const usedLinkIds = new Set((existingRels as StoredCausalRelationship[]).map((link) => link.id));
    const linkId = (relData: Record<string, unknown>, freed?: string): string | undefined => {
      const id = relData.id;
      return typeof id === 'string' && id !== '' && (id === freed || !usedLinkIds.has(id)) ? id : undefined;
    };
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

      // A link that names another graph for an end is a link to that graph's
      // event, even when this graph holds an event with the same id: it is
      // the API importer's to write (the CLI writes links within a graph).
      const otherGraph = [relData.causeGraphId, relData.effectGraphId].find(
        (graphId) => typeof graphId === 'string' && graphId !== '' && graphId !== targetGraphId
      );
      if (otherGraph) {
        skipped.relationships++;
        warnings.push(
          `The link ${causeId} -> ${effectId} names an event of another graph (${String(otherGraph)}) and was not imported: the CLI importer writes links within one graph (POST /api/import, or the CLI in remote mode, keeps it)`
        );
        continue;
      }
      if (!causeExists || !effectExists) {
        // The document's checks found both events in the document or the
        // graph, so this one went missing while the import ran.
        throw new CLIError(`The link ${causeId} -> ${effectId} could not be imported: its ${!causeExists ? 'cause' : 'effect'} event is not in the graph`);
      }

      // A link is known by its id, as the API importer knows it: the graph's
      // link by the document's id is the same link (a conflict the strategy
      // settles), whatever it joins, and a link under a new id is a new link,
      // even between two events the graph already links (two links between
      // one pair are two links). A fragment's link without an id has only its
      // events to go by: one the graph already has between them is the same.
      const hasId = typeof relData.id === 'string' && relData.id !== '';
      const existingRel = hasId
        ? existingRels.find((r) => (r as StoredCausalRelationship).id === relData.id)
        : existingRels.find((r) => r.cause_event_id === causeId && r.effect_event_id === effectId);

      const { link: replacement, placeholder } = linkRequest(relData);
      // A link the service refuses (a cycle among events at one moment, say)
      // fails the import, which is then undone (Req 6.5: all or nothing).
      const refused = (error: unknown, notUndone: string[] = []): CLIError => {
        const reason = error instanceof Error ? error.message : String(error);
        const failure = new ValidationErrorCLI(`Import refused: the link ${causeId} -> ${effectId} cannot be written: ${reason}`);
        return Object.assign(failure, { notUndone });
      };

      if (existingRel) {
        conflicts++;
        if (strategy === 'skip') {
          skipped.relationships++;
          continue;
        } else if (strategy === 'overwrite') {
          // The old link is deleted, then its replacement made (a link has
          // one cause and one effect). If the replacement is refused, the old
          // link is put back as it was, its id too, and the import fails.
          const old = existingRel as StoredCausalRelationship;
          await scoped.causalService.deleteCausalLinkById(old);
          let created: StoredCausalRelationship;
          try {
            created = await scoped.causalService.createCausalLink(causeExists, effectExists, replacement, { storedText: true, id: linkId(relData, old.id) });
          } catch (error) {
            const notUndone: string[] = [];
            await scoped.causalService.restoreCausalLink(old).catch((restoreError: unknown) => {
              notUndone.push(
                `the link ${causeId} -> ${effectId} (${old.id}) was deleted and could not be put back: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`
              );
            });
            throw refused(error, notUndone);
          }
          undo.push({
            what: `the link ${causeId} -> ${effectId} (to put back as it was)`,
            run: async () => {
              await scoped.causalService.deleteCausalLinkById(created);
              await scoped.causalService.restoreCausalLink(old);
            },
          });
          deletedLinks = true;
          usedLinkIds.add(created.id);
          keepSource('relationship', created.id, relData);
          wroteLinks.set(JSON.stringify([causeId, effectId]), { cause_event_id: causeId, effect_event_id: effectId });
          steps.push({ operation: 'update', type: 'relationship', id: `${causeId}_${effectId}` });
          imported.relationships++;
          if (placeholder) linksWithoutEvidence++;
        } else if (strategy === 'rename') {
          if (!hasId) {
            // A fragment's link the same two events already have.
            skipped.relationships++;
            continue;
          }
          // A copy under a fresh id, as the API importer writes it.
          let created: StoredCausalRelationship;
          try {
            created = await scoped.causalService.createCausalLink(causeExists, effectExists, replacement, { storedText: true });
          } catch (error) {
            throw refused(error);
          }
          usedLinkIds.add(created.id);
          keepSource('relationship', created.id, relData);
          undo.push({ what: `the link ${causeId} -> ${effectId} (to delete)`, run: () => scoped.causalService.deleteCausalLinkById(created).then(() => undefined) });
          wroteLinks.set(JSON.stringify([causeId, effectId]), { cause_event_id: causeId, effect_event_id: effectId });
          steps.push({ operation: 'create', type: 'relationship', id: `${causeId}_${effectId}` });
          imported.relationships++;
          if (placeholder) linksWithoutEvidence++;
        }
      } else {
        let created: StoredCausalRelationship;
        try {
          created = await scoped.causalService.createCausalLink(causeExists, effectExists, replacement, { storedText: true, id: linkId(relData) });
        } catch (error) {
          throw refused(error);
        }
        usedLinkIds.add(created.id);
        keepSource('relationship', created.id, relData);
        undo.push({ what: `the link ${causeId} -> ${effectId} (to delete)`, run: () => scoped.causalService.deleteCausalLinkById(created).then(() => undefined) });
        wroteLinks.set(JSON.stringify([causeId, effectId]), { cause_event_id: causeId, effect_event_id: effectId });
        steps.push({ operation: 'create', type: 'relationship', id: `${causeId}_${effectId}` });
        imported.relationships++;
        if (placeholder) linksWithoutEvidence++;
      }
    }

    // 4. Pressures. They live in the version store only, so they are written
    // with the version below; the conflict strategy applies to them as to the
    // rest, and their events and arcs follow a rename.
    const headPressures = new Set(pressures.length > 0 ? await container.graphRepository.getHeadIds(targetGraphId, 'pressure') : []);
    const pressureWrites = new Map<string, Record<string, unknown>>();
    const ids = (value: unknown): string[] => (Array.isArray(value) ? value.map((id) => idMap.get(String(id)) ?? String(id)) : []);
    for (const pressure of pressures) {
      const origId = String(pressure?.id || '');
      if (!origId) continue;
      let id = origId;
      if (headPressures.has(origId)) {
        conflicts++;
        if (strategy === 'skip') {
          skipped.pressures++;
          continue;
        }
        if (strategy === 'rename') id = `pressure_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
      }
      pressureWrites.set(id, {
        id,
        description: pressure.description,
        confidence_score: pressure.confidence_score,
        pressure_type: pressure.pressure_type,
        evidence_event_ids: ids(pressure.evidence_event_ids),
        affected_arc_ids: ids(pressure.affected_arc_ids),
      });
      imported.pressures++;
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
    if (steps.length > 0 || deletedLinks || pressureWrites.size > 0) {
      const state: BatchLiveState = { deletesLinks: deletedLinks, parents: hierarchy.parents(), versionOnly, pressures: pressureWrites };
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
