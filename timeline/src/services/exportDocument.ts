/**
 * Reading an Althistory export document back into models, for the formats
 * rendered from it.
 *
 * The daemon serves an export document (`GET /api/export`), and the CLI's
 * direct engine builds the same document with the same code (`ExportService`).
 * The text formats (Markdown, the readable document, Graphviz DOT, GraphML)
 * are rendered from it, here and in the CLI.
 *
 * The document is untrusted input: it can come from a remote process. Every field
 * is therefore narrowed before use, and a document that does not have the
 * expected shape is rejected rather than silently producing an empty export.
 */

import { Event } from '@/models/Event';
import { Arc } from '@/models/Arc';
import type { ExportFilters } from '@/models/AsyncJob';
import { type ExportAdjustments, adjustmentCounts, isUnreadableEntry } from './exportable';
import { type WorldCalendarSet, storedCalendarSet, toInstant } from '@althistory/calendar';

export interface ExportRelationship {
  id: string;
  cause_event_id: string;
  effect_event_id: string;
  weight: number;
  confidence: number;
  evidence: string;
  relationship_type: string;
}

export interface ParsedExportDocument {
  graphId: string;
  graphName: string;
  description: string | undefined;
  events: Event[];
  arcs: Arc[];
  relationships: ExportRelationship[];
  /** The records of the graph that could not be read when the document was made, so that it does not have them. */
  unreadable: ReadonlyArray<{ type: string; id: string }>;
  /** The graph's calendars; one that does not check out is left out. */
  calendar?: WorldCalendarSet;
  /** What each stored pressure says. */
  pressures: string[];
  /** The web pages its records came from, each once. */
  sources: string[];
  exportedAt?: string;
  /** Set when the document is a part of its graph. */
  filters?: ExportFilters;
  /** How it differs from the graph: the counts of `metadata.adjustments`. */
  adjusted?: ExportAdjustments['counts'];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

/**
 * A copy of a metadata object: the document is never written to. A remote
 * export is the daemon's document, written out under its checksum, and a
 * field set on it here (an arc's parent) would make that checksum a lie.
 */
function readMetadata(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? (structuredClone(value) as Record<string, unknown>) : undefined;
}

/**
 * Parse an export document into the objects the exporters render.
 *
 * Throws when the document is not an export document at all, so a caller can
 * tell "the daemon answered with something else" (an async export job, an
 * error envelope) from "the daemon answered with an empty graph".
 */
export function parseExportDocument(document: unknown): ParsedExportDocument {
  if (!isRecord(document)) {
    throw new Error('Export response is not an export document');
  }

  const data = isRecord(document.data) ? document.data : undefined;
  if (!data) {
    throw new Error('Export response has no "data" section');
  }

  // An export document always carries its three collections, even when the
  // graph they describe is empty. Their absence means this is something else
  // -- most often the 202 answer that carries an export job -- and rendering
  // it would produce a well-formed document describing an empty graph.
  if (!Array.isArray(data.events) || !Array.isArray(data.arcs)) {
    throw new Error('Export response is not an export document: it has no "events" and "arcs" collections');
  }

  const metadata = isRecord(document.metadata) ? document.metadata : {};

  const rawEvents = data.events;
  const rawArcs = data.arcs;
  const rawRelationships = Array.isArray(data.causalRelationships) ? data.causalRelationships : [];

  const events: Event[] = [];
  for (const raw of rawEvents) {
    if (!isRecord(raw)) continue;
    const id = readString(raw.id);
    if (!id) continue;
    events.push(
      new Event({
        id,
        description: readString(raw.description, 'Untitled event'),
        actor: readString(raw.actor, 'Unknown'),
        target: readString(raw.target, 'Unknown'),
        timestamp: toInstant(readString(raw.timestamp)),
        metadata: readMetadata(raw.metadata),
      })
    );
  }

  const arcs: Arc[] = [];
  for (const raw of rawArcs) {
    if (!isRecord(raw)) continue;
    const id = readString(raw.id);
    if (!id) continue;
    const start = toInstant(readString(raw.start_time));
    const end = toInstant(readString(raw.end_time));
    // An arc whose bounds are unusable cannot be rendered; it is dropped and
    // the export says so through the count it reports.
    if (isNaN(start.getTime()) || isNaN(end.getTime())) continue;
    const parent = readOptionalString(raw.parent_arc_id);
    const metadata = parent ? { ...readMetadata(raw.metadata), parent_arc_id: parent } : readMetadata(raw.metadata);
    arcs.push(
      new Arc({
        id,
        name: readString(raw.name, 'Untitled arc'),
        description: readString(raw.description),
        start_time: start,
        end_time: end,
        level: readNumber(raw.level, 0),
        metadata,
      })
    );
  }

  const relationships: ExportRelationship[] = [];
  for (const raw of rawRelationships) {
    if (!isRecord(raw)) continue;
    const causeId = readString(raw.cause_event_id);
    const effectId = readString(raw.effect_event_id);
    if (!causeId || !effectId) continue;
    relationships.push({
      id: readString(raw.id, `${causeId}->${effectId}`),
      cause_event_id: causeId,
      effect_event_id: effectId,
      weight: readNumber(raw.weight, 1),
      confidence: readNumber(raw.confidence, 1),
      evidence: readString(raw.evidence),
      relationship_type: readString(raw.relationship_type, 'direct'),
    });
  }

  const pressures = (Array.isArray(data.inferredPressures) ? data.inferredPressures : [])
    .map((raw) => (isRecord(raw) ? readString(raw.description) : ''))
    .filter((said) => said !== '');

  const sources = new Set<string>();
  for (const raw of [...rawEvents, ...rawArcs, ...rawRelationships]) {
    const source = isRecord(raw) ? readString(raw.sourceRef).trim() : '';
    if (/^https?:\/\/\S+$/i.test(source)) sources.add(source);
  }

  const adjustments = isRecord(metadata.adjustments) ? metadata.adjustments : {};
  const adjusted = adjustmentCounts(document);
  const unreadable = (Array.isArray(adjustments.leftOut) ? adjustments.leftOut : []).flatMap((entry: unknown) =>
    isUnreadableEntry(entry)
      ? [{ type: readString(entry.type, 'record'), id: readString(entry.id) }]
      : []
  );

  return {
    unreadable,
    graphId: readString(metadata.graphId),
    graphName: readString(metadata.graphName),
    description: readOptionalString(metadata.description),
    events,
    arcs,
    relationships,
    pressures,
    sources: [...sources],
    exportedAt: readOptionalString(metadata.exportedAt),
    ...(isRecord(metadata.filters) ? { filters: metadata.filters } : {}),
    ...(adjusted ? { adjusted } : {}),
    ...(storedCalendarSet(metadata.calendar) ? { calendar: storedCalendarSet(metadata.calendar)! } : {}),
  };
}
