import {
  type WorldCalendarSet,
  adoptableCalendarSet,
  instantOfAxisTime,
  sameCalendarSet,
  storedCalendarSet,
  unreadDateReason,
} from '@althistory/calendar';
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
import { withGraphWrite } from '@/utils/graphWriteLock';
import { ImportService, linkMetadata, storedCrossGraphRefs, withRecordedParents } from '@/services/ImportService';
import { type ImportGraphState, type ImportPlan, emptyGraphState, planWarnings } from '@/services/importPlan';
import { randomUUID } from 'crypto';
import { importRefusal, type ImportReason } from './importRefusal';
import type { AlthistoryExport, CrossGraphRef, ExportMetadata } from '@/services/ExportService';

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

function crossRefs(refs: unknown[] | undefined): Record<string, unknown> {
  return refs ? { crossGraphRefs: refs } : {};
}

/** A link as the importer writes it, and whether its evidence is the placeholder for an old export's missing one. */
function linkRequest(relData: Record<string, unknown>): { link: CausalRelationship; placeholder: boolean } {
  const evidence = importedEvidence(relData.evidence);
  const type: CausalRelationshipType =
    relData.relationship_type === 'indirect' || relData.relationship_type === 'contributory'
      ? relData.relationship_type
      : 'direct';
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

/**
 * A fragment's link without an id is known by its two events: the graph's
 * link between them (within this graph) is that link, so it takes that
 * link's id, and the strategy settles it as it settles any link the graph
 * already holds. One the graph has no link for keeps no id (it gets a fresh one).
 */
function withAdoptedLinkIds(
  document: AlthistoryExport,
  graph: ImportGraphState,
  graphId: string | undefined
): AlthistoryExport {
  const links = document.data?.causalRelationships;
  if (!Array.isArray(links) || !links.some((link) => link && !link.id)) return document;
  const elsewhere = (named: unknown): boolean => typeof named === 'string' && named !== '' && named !== graphId;
  const pairKey = (cause: unknown, effect: unknown): string => JSON.stringify([cause, effect]);
  const byPair = new Map<string, string>();
  for (const link of graph.relationships) {
    if (elsewhere(link.causeGraphId) || elsewhere(link.effectGraphId)) continue;
    const key = pairKey(link.cause_event_id, link.effect_event_id);
    if (!byPair.has(key)) byPair.set(key, link.id);
  }
  const taken = new Set(
    links.map((link) => link?.id).filter((id): id is string => typeof id === 'string' && id !== '')
  );
  const adopted = links.map((link) => {
    if (!link || link.id || link.causeGraphId || link.effectGraphId) return link;
    const id = byPair.get(pairKey(link.cause_event_id, link.effect_event_id));
    if (!id || taken.has(id)) return link;
    taken.add(id);
    return { ...link, id };
  });
  return { ...document, data: { ...document.data, causalRelationships: adopted } };
}

export class GraphImporter {
  async import(
    contentOrPath: string,
    container: ServiceContainer,
    options?: { strategy?: 'skip' | 'overwrite' | 'rename'; graphId?: string }
  ): Promise<ImportResultDto> {
    // The live store is saved once, when the import's writes are done, not after each entity (#56).
    const run = () => deferLiveStoreSaves(() => this.importNow(contentOrPath, container, options));
    // An import into a graph is read, judged and written in one turn on it, as the API's is.
    return options?.graphId ? withGraphWrite(options.graphId, run) : run();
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
      throw new ValidationErrorCLI(
        'Import content must be an export document (a JSON object with version, metadata and data)'
      );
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
      throw importRefusal(
        notLists.map((section) => ({
          path: `$.data.${section}`,
          message: `${section} must be an array`,
          code: 'INVALID_TYPE',
        }))
      );
    }
    if (
      metadataObj !== undefined &&
      metadataObj !== null &&
      (typeof metadataObj !== 'object' || Array.isArray(metadataObj))
    ) {
      throw importRefusal([
        { path: '$.metadata', message: 'Metadata section must be an object', code: 'INVALID_TYPE' },
      ]);
    }

    const events = (dataObj.events as Array<Record<string, unknown>> | undefined) || [];
    const arcs = (dataObj.arcs as Array<Record<string, unknown>> | undefined) || [];
    const listedRels = (dataObj.causalRelationships as Array<Record<string, unknown>> | undefined) || [];
    const pressures = (dataObj.inferredPressures as Array<Record<string, unknown>> | undefined) || [];

    // The dates are read with the calendars of the graph they go into (an
    // existing one's, or the one a new graph takes from the document), all of
    // them before anything is written.
    // The graph named with -g, and no other: without it the import makes a
    // new graph, as the remote engine (and the API's default mode) does, even
    // when the document names a graph that exists -- re-importing an export
    // used to write back into the graph it came from.
    const existingTarget = options?.graphId
      ? await container.graphRepository.findById(options.graphId).catch(() => null)
      : null;
    if (options?.graphId && (!existingTarget || existingTarget.status === 'deleted')) {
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
    const calendar = existingTarget
      ? (storedCalendarSet(existingTarget.calendar) ?? undefined)
      : importedCalendar(metadataObj);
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
        arc.id
          ? [
              [
                arc,
                {
                  start: readTime(arc.start_time, 'start', `arcs[${index}].start_time`),
                  end: readTime(arc.end_time, 'end', `arcs[${index}].end_time`),
                },
              ] as const,
            ]
          : []
      )
    );
    const eventTimes = new Map(
      events.flatMap((event, index) =>
        event.id ? [[event, readTime(event.timestamp, 'start', `events[${index}].timestamp`)] as const] : []
      )
    );
    if (problems.length > 0) {
      throw new ValidationErrorCLI(
        `Import refused: ${problems.slice(0, 5).join('; ')}${problems.length > 5 ? `; and ${problems.length - 5} more` : ''}`
      );
    }
    const service = new ImportService({ dataDir: container.config.localExecution.dataDirectory });

    // An id listed twice is refused under every strategy, before a graph or
    // an entity is written: which entry should win is not for the importer to
    // guess, and "already exists" would blame the target graph. Arcs and events
    // share one id namespace in the live store, so an arc and an event with the
    // same id are the same mistake.
    const listed = new Map<string, Array<{ kind: 'arc' | 'event'; position: string }>>();
    for (const [kind, list] of [
      ['arc', arcs],
      ['event', events],
    ] as const) {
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
      throw new ValidationErrorCLI(
        `Import refused: ${repeated.slice(0, 5).join('; ')}${repeated.length > 5 ? `; and ${repeated.length - 5} more` : ''}. Each id may be listed once.`
      );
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
      refusals.push({
        path: '$.data',
        message: 'A document with a checksum must have a data section for it to cover',
        code: 'MISSING_FIELD',
      });
    } else if (carriesChecksum) {
      const checksumError = service.validateChecksum({
        metadata: metadataObj as unknown as ExportMetadata,
        data: parsed.data,
      });
      if (checksumError) refusals.push(checksumError);
    }
    if (refusals.length > 0) throw importRefusal(refusals);

    // The parent an arc names in `metadata.parentArcId` only is the parent this
    // importer writes, so it is the one the hierarchy is checked with -- read
    // as the API importer reads it (`withRecordedParents`).
    const arcsAsRead = (withRecordedParents({ data: { arcs } }) as { data: { arcs: typeof arcs } }).data.arcs;
    const asRead = {
      version: parsed.version,
      metadata: metadataObj && typeof metadataObj === 'object' ? { ...metadataObj, checksum: undefined } : metadataObj,
      provenance: parsed.provenance,
      data: { ...dataObj, events, arcs: arcsAsRead, causalRelationships: rels, inferredPressures: pressures },
    };
    // The graph as its head holds it: what the plan is made on, so a reference
    // the document makes into the graph is checked as the API importer checks
    // it, whatever the live store has drifted to.
    const graph = existingTarget ? await service.graphState(existingTarget.id) : emptyGraphState();
    const headIds = {
      event: new Set(graph.events.map((entity) => entity.id)),
      arc: new Set(graph.arcs.map((entity) => entity.id)),
    };
    const inTarget = async (kind: 'event' | 'arc', id: string): Promise<boolean> => headIds[kind].has(id);
    const validation = await service.validateFormat(
      asRead,
      existingTarget ? (storedCalendarSet(existingTarget.calendar) ?? null) : undefined
    );
    const fragment = parsed.version === undefined;
    // What the server's check warns of, as the daemon reports it in remote
    // mode -- except what this importer says in words of its own (a calendar
    // the graph does not keep, links without evidence), and the checksum,
    // which was checked above on the document as written (`asRead` leaves it
    // out). A fragment is not an export, so it is not told it lacks what an
    // export carries: a checksum, provenance, or (when it adds only arcs, say)
    // events.
    for (const warning of validation.warnings) {
      if (
        warning.code === 'CALENDAR_MISMATCH' ||
        warning.code === 'MISSING_EVIDENCE' ||
        warning.code === 'MISSING_CHECKSUM'
      )
        continue;
      if (fragment && (warning.code === 'MISSING_PROVENANCE' || warning.code === 'EMPTY_COLLECTION')) continue;
      warnings.push(warning.message);
    }
    if (!carriesChecksum && !fragment) {
      const missing = validation.warnings.find((warning) => warning.code === 'MISSING_CHECKSUM');
      if (missing) warnings.push(missing.message);
    }
    // A fragment may leave a metadata field out; one it gives must be right.
    const metadataField = (path: string): unknown =>
      path === '$.metadata'
        ? metadataObj
        : (metadataObj as Record<string, unknown> | undefined)?.[path.slice('$.metadata.'.length)];
    for (const error of validation.errors) {
      if (fragment && error.path === '$.version') continue;
      if (
        fragment &&
        error.path.startsWith('$.metadata') &&
        error.code === 'MISSING_FIELD' &&
        (metadataField(error.path) === undefined || metadataField(error.path) === null)
      )
        continue;
      // A link's order is judged once, on the plan of what is written (below).
      if (error.code === 'CAUSAL_PARADOX' && /^\$\.data\.causalRelationships\[\d+\]$/.test(error.path)) continue;
      // The CLI keys a link by its events and gives one without an id a fresh id, so a fragment's link may leave its id out.
      if (fragment && error.code === 'MISSING_FIELD' && /^\$\.data\.causalRelationships\[\d+\]\.id$/.test(error.path))
        continue;
      if (error.code === 'ORPHAN_REFERENCE') {
        const link = /^\$\.data\.causalRelationships\[(\d+)\]\.(cause|effect)_event_id$/.exec(error.path);
        if (link && (await inTarget('event', String(rels[Number(link[1])]?.[`${link[2]}_event_id`])))) continue;
        const parent = /^\$\.data\.arcs\[(\d+)\]\.parent_arc_id$/.exec(error.path);
        if (parent && (await inTarget('arc', String(arcsAsRead[Number(parent[1])]?.parent_arc_id)))) continue;
        // A pressure's event or arc, as a link's: in the document or the -g graph.
        const named = /^\$\.data\.inferredPressures\[(\d+)\]\.(evidence_event_ids|affected_arc_ids)\[(\d+)\]$/.exec(
          error.path
        );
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
    const documentErrors = [
      ...service.validateTemporalConstraints(readDocument),
      ...(await service.validateCrossGraphReferences(readDocument)),
    ];
    if (documentErrors.length > 0) throw importRefusal(documentErrors);

    // The plan of what is written, made by the API importer's own planner
    // (`ImportService.planDocument`), on the graph as its head holds it -- a
    // link to another graph's event too, which the live store does not: the
    // document's conflicts with it (an id it already holds, an event outside
    // its arc) settled by the strategy, each entity's final id, what becomes
    // of it (new, overwritten, a renamed copy, or skipped so the graph keeps
    // its own) and its date, each link's ends; and the judgement of the graph
    // it ends with, its causal order and its cycles (#59). The write below
    // follows the plan and decides nothing again, so both engines write the same.
    // An id the target graph already uses for the other kind of entity is refused.
    if (existingTarget) {
      const graphArcs = new Set(graph.arcs.map((arc) => arc.id));
      const graphEvents = new Set(graph.events.map((event) => event.id));
      const otherKind: string[] = [];
      arcs.forEach((arcData, index) => {
        const id = String(arcData.id || '');
        if (id && graphEvents.has(id))
          otherKind.push(`arc id "${id}" (arcs[${index}]) is already used by an event in the graph`);
      });
      events.forEach((evtData, index) => {
        const id = String(evtData.id || '');
        if (id && graphArcs.has(id))
          otherKind.push(`event id "${id}" (events[${index}]) is already used by an arc in the graph`);
      });
      if (otherKind.length > 0) {
        throw new ValidationErrorCLI(
          `Import refused: ${otherKind.slice(0, 5).join('; ')}${otherKind.length > 5 ? `; and ${otherKind.length - 5} more` : ''}`
        );
      }
    }
    const planned = await service.planDocument(
      withAdoptedLinkIds(readDocument, graph, existingTarget?.id),
      { mode: existingTarget ? 'merge' : 'create-new', graphId: existingTarget?.id, conflictResolution: strategy },
      graph
    );
    if (!planned.ok) throw importRefusal(planned.errors);
    const { plan } = planned;
    for (const warning of planWarnings(plan)) warnings.push(warning.message);
    // `conflicts` counts what the document names that the graph already held.
    const held = {
      event: new Set(graph.events.map((entity) => entity.id)),
      arc: new Set(graph.arcs.map((entity) => entity.id)),
      relationship: new Set(graph.relationships.map((entity) => entity.id)),
      pressure: new Set(graph.pressures.map((entity) => entity.id)),
    };
    const conflicts =
      plan.events.filter((entity) => held.event.has(entity.originalId)).length +
      plan.arcs.filter((entity) => held.arc.has(entity.originalId)).length +
      plan.links.filter((entity) => held.relationship.has(entity.originalId)).length +
      plan.pressures.filter((entity) => held.pressure.has(entity.originalId)).length;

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
          left.push(
            `the graph ${createdGraphId} this import made was left behind: ${error instanceof Error ? error.message : String(error)}`
          );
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

    // The plan is made on the head, and judged acceptable above. If the live
    // store lacks something of the head the plan builds on -- the parent of an
    // arc it writes, an end of a link it writes -- the two have drifted apart,
    // and the live store is rebuilt from the head first (as the API's import
    // leaves it), so the write ends where the API's does rather than failing
    // on the store. The rebuild is said in the warnings, and in the error of a
    // write that then fails: it is not undone with the import.
    const rebuilt = existingTarget ? await this.catchUpLiveStore(targetGraphId, container, plan, graph) : undefined;
    if (rebuilt) warnings.push(...rebuilt);

    try {
      return await this.write(
        targetGraphId,
        container,
        strategy,
        plan,
        graph,
        {
          arcs,
          events,
          pressures,
          crossGraphRefs: dataObj.crossGraphRefs as CrossGraphRef[] | null | undefined,
          arcTimes,
          eventTimes,
          warnings,
          conflicts,
        },
        undo
      );
    } catch (error) {
      const left = [...((error as { notUndone?: string[] }).notUndone ?? []), ...(await rollBack())];
      if (left.length === 0 && !rebuilt) throw error;
      const parts = [
        error instanceof Error ? error.message : String(error),
        ...(left.length > 0 ? [`The import was undone except for: ${left.join('; ')}`] : []),
        ...(rebuilt ? [`${rebuilt[0]} That rebuild is kept: the live store now matches the head`] : []),
      ];
      const message = parts.join('. ');
      throw error instanceof CLIError
        ? new CLIError(message, error.exitCode, error.code, error.details)
        : new CLIError(message);
    }
  }

  /**
   * Rebuild the live store from the head when the plan builds on something of
   * the head it lacks. Returns what to say of it (the rebuild first, then what
   * it reported, as the API returns `rebuild`), or undefined when it was not needed.
   */
  private async catchUpLiveStore(
    graphId: string,
    container: ServiceContainer,
    plan: ImportPlan,
    graph: ImportGraphState
  ): Promise<string[] | undefined> {
    if (plan.mode !== 'merge') return undefined;
    const scoped = await container.graphScopedRepositories(graphId);
    const headArcs = new Set(graph.arcs.map((arc) => arc.id));
    const headEvents = new Set(graph.events.map((event) => event.id));
    const written = (list: ReadonlyArray<{ action: string; id: string }>): Set<string> =>
      new Set(list.filter((entity) => entity.action !== 'skip').map((entity) => entity.id));
    const writtenArcs = written(plan.arcs);
    const writtenEvents = written(plan.events);
    const arcsNeeded = new Set<string>();
    for (const arc of plan.arcs) {
      if (arc.action === 'skip') continue;
      const named = arc.data.parent_arc_id ?? (arc.data.metadata as Record<string, unknown> | undefined)?.parentArcId;
      const parent = typeof named === 'string' && named !== '' ? plan.finalId('arc', named) : undefined;
      if (parent && headArcs.has(parent) && !writtenArcs.has(parent)) arcsNeeded.add(parent);
    }
    const eventsNeeded = new Set<string>();
    for (const link of plan.links) {
      if (link.action === 'skip') continue;
      if (!link.data.causeGraphId && headEvents.has(link.cause) && !writtenEvents.has(link.cause))
        eventsNeeded.add(link.cause);
      if (!link.data.effectGraphId && headEvents.has(link.effect) && !writtenEvents.has(link.effect))
        eventsNeeded.add(link.effect);
    }
    let lacking: string | undefined;
    for (const id of arcsNeeded) if (!lacking && !(await scoped.arcRepository.findById(id))) lacking = `the arc ${id}`;
    for (const id of eventsNeeded)
      if (!lacking && !(await scoped.eventRepository.findById(id))) lacking = `the event ${id}`;
    if (!lacking) return undefined;
    // A report an earlier rebuild left that nobody collected is not this one's.
    container.liveStoreSyncService.takeReport(graphId);
    const result = await container.liveStoreSyncService.materialize(graphId, 'sync');
    const report = container.liveStoreSyncService.takeReport(graphId);
    return [
      `The live store had drifted from the graph's head (it lacked ${lacking}, which the import builds on), so it was rebuilt from the head before the import; anything only the live store held is gone.`,
      ...(report?.skipped ?? result.skipped).map(
        (entry) => `The rebuild could not write ${entry.type} ${entry.id}: ${entry.reason}`
      ),
      ...(report?.warnings ?? result.warnings ?? []),
    ];
  }

  /** Write the plan into the graph, recording how to undo each write in `undo`. */
  private async write(
    targetGraphId: string,
    container: ServiceContainer,
    strategy: 'skip' | 'overwrite' | 'rename',
    plan: ImportPlan,
    graph: ImportGraphState,
    document: {
      arcs: Array<Record<string, unknown>>;
      events: Array<Record<string, unknown>>;
      pressures: Array<Record<string, unknown>>;
      crossGraphRefs: readonly CrossGraphRef[] | null | undefined;
      arcTimes: ReadonlyMap<Record<string, unknown>, { start: ImportedTime; end: ImportedTime }>;
      eventTimes: ReadonlyMap<Record<string, unknown>, ImportedTime>;
      warnings: string[];
      conflicts: number;
    },
    undo: UndoStep[]
  ): Promise<ImportResultDto> {
    const { arcs, events, pressures, arcTimes, eventTimes, warnings, conflicts } = document;
    const scoped = await container.graphScopedRepositories(targetGraphId);
    // Each entity's references to other graphs go with it, in its metadata, as the API importer stores them.
    const refsOf = storedCrossGraphRefs(document.crossGraphRefs);

    const imported = { events: 0, arcs: 0, relationships: 0, pressures: 0 };
    const skipped = { events: 0, arcs: 0, relationships: 0, pressures: 0 };
    // What the live models do not carry and the version keeps (a `sourceRef`,
    // a link's metadata), by `type:id`, laid over the version this import records.
    const versionOnly = new Map<string, Record<string, unknown>>();
    const keepSource = (
      type: 'event' | 'arc' | 'relationship',
      id: string,
      data: Record<string, unknown>,
      metadata?: Record<string, unknown>
    ): void => {
      const kept = {
        ...(typeof data.sourceRef === 'string' && data.sourceRef !== '' ? { sourceRef: data.sourceRef } : {}),
        ...(metadata ? { metadata } : {}),
      };
      if (Object.keys(kept).length > 0) versionOnly.set(`${type}:${id}`, kept);
    };

    // What the import wrote, to record as one version once it is done.
    const wroteArcs = new Set<string>();
    const wroteEvents = new Set<string>();
    const wroteLinks = new Map<string, { cause_event_id: string; effect_event_id: string }>();
    const replacedLinks = new Set<string>();
    const crossGraphLinks = new Map<string, Record<string, unknown>>();
    const steps: BatchStep[] = [];
    let deletedLinks = false;
    const wrote = (type: 'arc' | 'event', id: string, operation: 'create' | 'update'): void => {
      (type === 'arc' ? wroteArcs : wroteEvents).add(id);
      steps.push({ operation, type, id });
    };

    // An arc's metadata with its parent recorded where the live store keeps
    // one (`metadata.parentArcId`): the export's `parent_arc_id` field when it
    // carries one, else the metadata's own, either as the plan ends it (a
    // renamed parent's copy). Left naming the original, a renamed copy sent
    // its subtree back to the original parent.
    // The parent is read as both importers read it (`withRecordedParents`:
    // the field when it names one, else the metadata's), and recorded as the
    // plan ends it, or not at all for a top-level arc.
    const arcMetadata = (arcData: Record<string, unknown>): Record<string, unknown> => {
      const [read] = (
        withRecordedParents({ data: { arcs: [arcData] } }) as { data: { arcs: Array<Record<string, unknown>> } }
      ).data.arcs;
      const { parentArcId: _given, ...metadata } = (arcData.metadata as Record<string, unknown> | undefined) || {};
      const named = read?.parent_arc_id;
      if (typeof named === 'string' && named !== '') metadata.parentArcId = plan.finalId('arc', named);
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
    const arcOps: Array<{ kind: 'create' | 'update'; id: string; request: ArcRequest; data: Record<string, unknown> }> =
      [];
    for (const planned of plan.arcs) {
      const arcData = arcs[planned.index];
      if (!arcData || !planned.originalId) continue;
      if (planned.action === 'skip') {
        skipped.arcs++;
        continue;
      }
      const request: ArcRequest = {
        name: String(arcData.name || ''),
        description: arcData.description != null ? String(arcData.description) : undefined,
        start_time: instantOfAxisTime(arcTimes.get(arcData)!.start.time) ?? new Date(NaN),
        end_time: instantOfAxisTime(arcTimes.get(arcData)!.end.time) ?? new Date(NaN),
        level: typeof arcData.level === 'number' ? arcData.level : 0,
        metadata: { ...arcMetadata(arcData), ...crossRefs(refsOf('arc', planned.originalId)) },
      };
      // Written under the plan's id whatever the live store holds: an arc it
      // already has (it and the version have drifted apart) is updated, not
      // created again, so the import ends as the API's does.
      const live = await scoped.arcRepository.findById(planned.id);
      arcOps.push({ kind: live ? 'update' : 'create', id: planned.id, request, data: arcData });
    }
    const hierarchy = new ArcHierarchyService(container.graphWriteVersioningService).open(targetGraphId, scoped);
    // The plan's judgement already refused a hierarchy it would leave wrong,
    // as the API's does; this is the arc session's own check on the live
    // store, kept as an assertion (it reads only the arcs).
    try {
      await hierarchy.preflight(
        arcOps.map(
          (op): PlanStep =>
            op.kind === 'create'
              ? { kind: 'create', data: { id: op.id, ...op.request } }
              : { kind: 'update', id: op.id, data: op.request }
        )
      );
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
        if (failures.length > 0)
          throw new Error(failures.map((failure) => `arc ${failure.id}: ${failure.error}`).join('; '));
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
    // The parent each arc it wrote ends with is recorded in the head's metadata
    // too, as the API importer records it -- even where the head named the
    // same parent in its field only, which a write that merely carries the
    // live store's copy of it leaves as it was.
    for (const op of arcOps) {
      const metadata = (await scoped.arcRepository.findById(op.id))?.metadata;
      if (metadata) versionOnly.set(`arc:${op.id}`, { ...versionOnly.get(`arc:${op.id}`), metadata });
    }

    // 2. Process Events
    for (const planned of plan.events) {
      const evtData = events[planned.index];
      if (!evtData || !planned.originalId) continue;
      if (planned.action === 'skip') {
        skipped.events++;
        continue;
      }
      const id = planned.id;
      const time = eventTimes.get(evtData)!;
      // A month's or a year's precision as the API records it (an export's
      // stated one is kept), and the arc it sits in as the plan ends it.
      const meta = { ...importedMetadata(evtData.metadata, time) };
      // An arc neither the document nor the graph holds is not written (the plan warns of it).
      for (const arcId of planned.droppedArcs ?? []) {
        if (meta.arcId === arcId) delete meta.arcId;
        if (Array.isArray(meta.arc_ids)) {
          const kept = (meta.arc_ids as unknown[]).filter((id) => id !== arcId);
          if (kept.length > 0) meta.arc_ids = kept;
          else delete meta.arc_ids;
        }
      }
      if (typeof meta.arcId === 'string') meta.arcId = plan.finalId('arc', meta.arcId);
      if (Array.isArray(meta.arc_ids))
        meta.arc_ids = meta.arc_ids.map((arcId) => (typeof arcId === 'string' ? plan.finalId('arc', arcId) : arcId));
      const fields = {
        ...eventRequest(evtData),
        timestamp: instantOfAxisTime(time.time) ?? new Date(NaN),
        metadata: { ...meta, ...crossRefs(refsOf('event', planned.originalId)) },
      };

      // Under the plan's id, whatever the live store holds: an event it holds
      // (one the version does not, or the one overwritten) is updated, one it
      // lacks is created, so a store that drifted from the version ends as the
      // version does.
      const before = await scoped.eventRepository.findById(id);
      if (before) {
        undo.push({
          what: `event ${id} (to put back as it was)`,
          run: async () => {
            await scoped.eventRepository.update(id, {
              description: before.description,
              timestamp: before.timestamp,
              actor: before.actor,
              target: before.target,
              metadata: before.metadata,
            });
          },
        });
        await scoped.eventRepository.update(id, fields);
        wrote('event', id, 'update');
      } else {
        undo.push({
          what: `event ${id} (to delete)`,
          run: () => scoped.eventRepository.delete(id).then(() => undefined),
        });
        await scoped.eventRepository.create({ id, ...fields });
        wrote('event', id, 'create');
      }
      keepSource('event', id, evtData);
      imported.events++;
    }

    // 3. Process Causal Relationships
    //
    // Each as the plan ends it: under its final id, between its final ends
    // (a renamed event's copy). One that the plan writes over replaces the
    // graph's link of that id, whatever that one joined -- one to another
    // graph's event too, which only the version holds.
    const liveLinks = new Map(
      ((await scoped.causalService.getAllRelationships()) as StoredCausalRelationship[]).map((link) => [link.id, link])
    );
    // Links the export holds without evidence (an old export): kept, with a
    // placeholder, and counted in one warning rather than failing the import.
    let linksWithoutEvidence = 0;
    for (const planned of plan.links) {
      if (planned.action === 'skip') {
        skipped.relationships++;
        continue;
      }
      const relData = planned.data as unknown as Record<string, unknown>;
      const { cause: causeId, effect: effectId } = planned;
      const { link: replacement, placeholder } = linkRequest(relData);
      const metadata = linkMetadata(relData.metadata, refsOf('relationship', planned.originalId));
      // The live store's link under the plan's id: the graph's link this one
      // writes over, or one the store holds that the version does not (they
      // drifted apart). Either is replaced, so the link keeps the plan's id.
      // (A link to another graph's event is in the version only.)
      const old = planned.id !== '' ? liveLinks.get(planned.id) : undefined;
      // The old link is deleted, then its replacement made (a link has one
      // cause and one effect). If the replacement is refused, the old link is
      // put back as it was, its id too, and the import fails.
      const putBack = async (notUndone: string[]): Promise<void> => {
        if (!old) return;
        await scoped.causalService.restoreCausalLink(old).catch((restoreError: unknown) => {
          notUndone.push(
            `the link ${old.cause_event_id} -> ${old.effect_event_id} (${old.id}) was deleted and could not be put back: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`
          );
        });
      };
      const deleteOld = async (): Promise<void> => {
        if (!old) return;
        await scoped.causalService.deleteCausalLinkById(old);
        liveLinks.delete(old.id);
        deletedLinks = true;
      };

      if (relData.causeGraphId || relData.effectGraphId) {
        // A link to another graph's event: the live store cannot hold it, so
        // it is written to the version alone, as the API importer writes it.
        const id = planned.id || `link_${randomUUID()}`;
        await deleteOld();
        if (old)
          undo.push({
            what: `the link ${old.cause_event_id} -> ${old.effect_event_id} (to put back as it was)`,
            run: () => scoped.causalService.restoreCausalLink(old).then(() => undefined),
          });
        crossGraphLinks.set(id, {
          id,
          cause_event_id: causeId,
          effect_event_id: effectId,
          ...(relData.causeGraphId ? { causeGraphId: relData.causeGraphId } : {}),
          ...(relData.effectGraphId ? { effectGraphId: relData.effectGraphId } : {}),
          weight: replacement.weight,
          evidence: replacement.evidence,
          confidence: replacement.confidence,
          relationship_type: replacement.relationship_type,
        });
        keepSource('relationship', id, relData, metadata);
        steps.push({ operation: planned.action === 'overwrite' ? 'update' : 'create', type: 'relationship', id });
        imported.relationships++;
        if (placeholder) linksWithoutEvidence++;
        continue;
      }

      const causeEvent = await scoped.eventRepository.findById(causeId);
      const effectEvent = await scoped.eventRepository.findById(effectId);
      if (!causeEvent || !effectEvent) {
        // The plan found both events in the document or the graph, so this
        // one went missing while the import ran.
        throw new CLIError(
          `The link ${causeId} -> ${effectId} could not be imported: its ${!causeEvent ? 'cause' : 'effect'} event is not in the graph`
        );
      }
      await deleteOld();
      // A link the service refuses (a cycle among events at one moment, say)
      // fails the import, which is then undone (Req 6.5: all or nothing).
      let created: StoredCausalRelationship;
      try {
        // The plan's id; a link without one (a fragment's) gets a fresh one.
        const id = planned.id !== '' ? planned.id : undefined;
        created = await scoped.causalService.createCausalLink(causeEvent, effectEvent, replacement, {
          storedText: true,
          id,
        });
      } catch (error) {
        const notUndone: string[] = [];
        await putBack(notUndone);
        const reason = error instanceof Error ? error.message : String(error);
        throw Object.assign(
          new ValidationErrorCLI(`Import refused: the link ${causeId} -> ${effectId} cannot be written: ${reason}`),
          { notUndone }
        );
      }
      liveLinks.set(created.id, created);
      undo.push(
        old
          ? {
              what: `the link ${causeId} -> ${effectId} (to put back as it was)`,
              run: async () => {
                await scoped.causalService.deleteCausalLinkById(created);
                await scoped.causalService.restoreCausalLink(old);
              },
            }
          : {
              what: `the link ${causeId} -> ${effectId} (to delete)`,
              run: () => scoped.causalService.deleteCausalLinkById(created).then(() => undefined),
            }
      );
      if (planned.action === 'overwrite' || old) {
        // It replaces the graph's link whole: one that joined another graph's event leaves no graph id behind.
        replacedLinks.add(created.id);
        deletedLinks = true;
      }
      keepSource('relationship', created.id, relData, metadata);
      wroteLinks.set(JSON.stringify([causeId, effectId]), { cause_event_id: causeId, effect_event_id: effectId });
      steps.push({
        operation: planned.action === 'overwrite' ? 'update' : 'create',
        type: 'relationship',
        id: `${causeId}_${effectId}`,
      });
      imported.relationships++;
      if (placeholder) linksWithoutEvidence++;
    }

    // 4. Pressures. They live in the version store only, so they are written
    // with the version below, as the plan has them: under its id, naming
    // events and arcs as it ends them (a renamed one's copy; one the import
    // leaves out is taken out of it).
    const pressureWrites = new Map<string, Record<string, unknown>>();
    const ids = (value: unknown, kind: 'event' | 'arc'): string[] =>
      Array.isArray(value) ? value.map((id) => plan.finalId(kind, String(id))) : [];
    for (const planned of plan.pressures) {
      if (!pressures[planned.index] || !planned.originalId) continue;
      if (planned.action === 'skip') {
        skipped.pressures++;
        continue;
      }
      const pressure = planned.data;
      pressureWrites.set(planned.id, {
        id: planned.id,
        description: pressure.description,
        confidence_score: pressure.confidence_score,
        pressure_type: pressure.pressure_type,
        evidence_event_ids: ids(pressure.evidence_event_ids, 'event'),
        affected_arc_ids: ids(pressure.affected_arc_ids, 'arc'),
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
    // What is recorded is what the live store now holds of what was written,
    // and the links to other graphs' events, which only the version holds.
    if (steps.length > 0 || deletedLinks || pressureWrites.size > 0 || crossGraphLinks.size > 0) {
      const state: BatchLiveState = {
        deletesLinks: deletedLinks,
        parents: hierarchy.parents(),
        versionOnly,
        pressures: pressureWrites,
        crossGraphLinks,
        replacedLinks,
      };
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
          live: all.filter(
            (link) => link.cause_event_id === pair.cause_event_id && link.effect_event_id === pair.effect_event_id
          ),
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
