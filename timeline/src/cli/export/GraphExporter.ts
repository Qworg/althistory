import * as fs from 'fs';
import * as path from 'path';
import { Event, Arc } from '@/models';
import { ExportFormat, ExportResultDto } from '../types';
import { type WorldCalendarSet, dateCalendarOf, datePrecisionOf, formatDateEntry } from '@althistory/calendar';
import { formatTypedDate } from '@/utils/historicalDate';
import { resolveUserPath } from '../utils/userPath';
import { ValidationErrorCLI } from '../utils/exitCodes';
import { type ExportRelationship, parseExportDocument } from '@/services/exportDocument';
import { contextMarkdown } from '@/services/graphMarkdown';
import { renderReadable } from '@/services/readableDocument';
import { type ExportAdjustments, adjustmentCounts, describeCounts, unreadableCount } from '@/services/exportable';

/** The formats an export can be rendered in. */
export type { ExportFormat, ExportRelationship };

/**
 * The export document rendered in the format asked for: the document itself
 * for `json` (as the server wrote it, so both engines write the same bytes),
 * else a rendering of it. Both engines render from the document, so a
 * Markdown, DOT or GraphML export is the same whichever engine made it.
 */
export function renderExport(document: string, format: ExportFormat): string {
  // Read for every format: something that is not an export document must not
  // be written to a file as if it were one. It is read from a parse of its
  // own, so nothing done here can reach the text.
  const parsed = parseExportDocument(JSON.parse(document));
  if (format === 'json') {
    // The document exactly as it was made (by the daemon, or by the server's
    // ExportService in process), so its checksum still verifies.
    return document;
  }
  const exporter = new GraphExporter();
  // Every format with the document's calendars, so a world's dates are its own.
  switch (format) {
    case 'markdown':
      return exporter.generateMarkdown(
        parsed.graphId,
        parsed.graphName,
        parsed.description,
        parsed.events,
        parsed.arcs,
        parsed.relationships,
        parsed.calendar,
        parsed.unreadable
      );
    case 'readable':
    case 'html':
      return renderReadable(parsed, format);
    case 'dot':
      return exporter.generateDot(
        parsed.graphId,
        parsed.graphName,
        parsed.events,
        parsed.arcs,
        parsed.relationships,
        parsed.calendar
      );
    case 'graphml':
      return exporter.generateGraphML(
        parsed.graphId,
        parsed.graphName,
        parsed.events,
        parsed.arcs,
        parsed.relationships,
        parsed.calendar
      );
    default:
      throw new ValidationErrorCLI(
        `Unknown export format: ${String(format)} (json, markdown, readable, html, dot or graphml)`
      );
  }
}

/**
 * An export document as the CLI answers it, rendered in the format asked for
 * and written to `outputPath` (read against the caller's directory) when one
 * is given.
 */
export async function exportResult(
  graphId: string,
  format: ExportFormat,
  document: string,
  outputPath?: string
): Promise<ExportResultDto> {
  const content = renderExport(document, format);
  const adjustments = adjustmentCounts(JSON.parse(document));
  const resolvedPath = outputPath ? resolveUserPath(outputPath) : undefined;
  if (resolvedPath) {
    await fs.promises.mkdir(path.dirname(resolvedPath), { recursive: true });
    await fs.promises.writeFile(resolvedPath, content, 'utf8');
  }
  return {
    graphId,
    format,
    content,
    outputPath: resolvedPath,
    bytesWritten: Buffer.byteLength(content, 'utf8'),
    ...(adjustments ? { adjustments } : {}),
  };
}

/** What the CLI says, on stderr, of an export that differs from its graph: what, how many, and what to do. */
export function adjustmentNotice(counts: ExportAdjustments['counts'], format: ExportFormat): string {
  const unreadable = unreadableCount(counts);
  const settled = describeCounts(counts);
  const lost =
    unreadable > 0
      ? [
          `Warning: ${unreadable} ${unreadable === 1 ? 'record' : 'records'} of the graph could not be read (a file is damaged or missing), so this export does not have ${unreadable === 1 ? 'it' : 'them'}.`,
          format === 'json'
            ? 'Its metadata.adjustments names each one.'
            : 'Export it as JSON to see which (metadata.adjustments).',
          'Look for them in an older export or a backup of the data directory, and keep that.',
          '',
        ].join('\n')
      : '';
  if (settled.length === 0) return lost;
  return [
    ...(lost ? [lost.trimEnd()] : []),
    'Note: the graph holds records that break rules an import checks, so this export differs from it:',
    ...settled.map((line) => `  - ${line}`),
    format === 'json'
      ? `The file can be imported, and nothing ${lost ? 'else ' : ''}is lost: its metadata.adjustments holds each original record and what is wrong with it.`
      : 'Export it as JSON to see each original record and what is wrong with it (metadata.adjustments).',
    'The graph was not changed. To put it right, correct those records and export again.',
    '',
  ].join('\n');
}

export class GraphExporter {
  generateMarkdown(
    graphId: string,
    graphName: string,
    description: string | undefined,
    events: Event[],
    arcs: Arc[],
    relationships: ExportRelationship[],
    calendar?: WorldCalendarSet,
    unreadable: ReadonlyArray<{ type: string; id: string }> = []
  ): string {
    return contextMarkdown({ graphId, graphName, description, events, arcs, relationships, calendar, unreadable });
  }

  /**
   * Render the graph as GraphML.
   *
   * GraphML is the interchange format the graph editors read, so the events
   * and the arcs are both nodes: an arc is a node that contains the events
   * whose `arcId` metadata names it, and the causal links are the edges
   * between the event nodes.
   */
  generateGraphML(
    graphId: string,
    graphName: string,
    events: Event[],
    arcs: Arc[],
    relationships: ExportRelationship[],
    calendar?: WorldCalendarSet
  ): string {
    // XML 1.0 does not allow the C0 controls other than tab, newline and
    // carriage return, nor the two non-characters below -- not even as
    // numeric references. They are dropped rather than escaped: a document
    // that carries one would not parse at all.
    const isXmlChar = (code: number): boolean =>
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      (code >= 0x20 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd) ||
      (code >= 0x10000 && code <= 0x10ffff);

    const escapeXml = (value: string): string =>
      Array.from(value)
        .filter((character) => isXmlChar(character.codePointAt(0) ?? 0))
        .join('')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');

    // Node and edge ids are unique and non-empty in GraphML. Dropping the
    // characters XML forbids can make two ids equal, or make an id empty, so
    // ids are mapped once and made unique here; the edges then name the
    // mapped id, not the original.
    const idByOriginal = new Map<string, string>();
    const usedIds = new Set<string>();
    const xmlId = (raw: string): string => {
      const known = idByOriginal.get(raw);
      if (known !== undefined) return known;

      let candidate = escapeXml(raw);
      if (candidate.length === 0) candidate = 'node';
      if (usedIds.has(candidate)) {
        let suffix = 2;
        while (usedIds.has(`${candidate}-${suffix}`)) suffix += 1;
        candidate = `${candidate}-${suffix}`;
      }

      usedIds.add(candidate);
      idByOriginal.set(raw, candidate);
      return candidate;
    };

    const lines: string[] = [];
    lines.push('<?xml version="1.0" encoding="UTF-8"?>');
    lines.push('<graphml xmlns="http://graphml.graphdrawing.org/xmlns">');
    lines.push('  <key id="d_kind" for="node" attr.name="kind" attr.type="string"/>');
    lines.push('  <key id="d_description" for="node" attr.name="description" attr.type="string"/>');
    lines.push('  <key id="d_actor" for="node" attr.name="actor" attr.type="string"/>');
    lines.push('  <key id="d_target" for="node" attr.name="target" attr.type="string"/>');
    lines.push('  <key id="d_timestamp" for="node" attr.name="timestamp" attr.type="string"/>');
    lines.push('  <key id="d_start" for="node" attr.name="start_time" attr.type="string"/>');
    lines.push('  <key id="d_end" for="node" attr.name="end_time" attr.type="string"/>');
    // In a world, each date also as the world writes it (the ISO text is the date's place on the timeline).
    if (calendar) lines.push('  <key id="d_world_date" for="node" attr.name="world_date" attr.type="string"/>');
    lines.push('  <key id="d_weight" for="edge" attr.name="weight" attr.type="double"/>');
    lines.push('  <key id="d_type" for="edge" attr.name="relationship_type" attr.type="string"/>');
    lines.push('  <key id="d_reasoning" for="edge" attr.name="reasoning" attr.type="string"/>');
    lines.push(`  <graph id="${xmlId(graphId)}" edgedefault="directed">`);
    lines.push(`    <data key="d_kind">graph</data>`);
    lines.push(`    <data key="d_description">${escapeXml(graphName || graphId)}</data>`);

    for (const arc of arcs) {
      lines.push(`    <node id="${xmlId(arc.id)}">`);
      lines.push(`      <data key="d_kind">arc</data>`);
      lines.push(`      <data key="d_description">${escapeXml(arc.name)}</data>`);
      lines.push(`      <data key="d_start">${escapeXml(arc.start_time.toISOString())}</data>`);
      lines.push(`      <data key="d_end">${escapeXml(arc.end_time.toISOString())}</data>`);
      if (calendar) {
        lines.push(
          `      <data key="d_world_date">${escapeXml(`${formatDateEntry(arc.start_time, 'day', calendar, 'start')} to ${formatDateEntry(arc.end_time, 'day', calendar, 'end')}`)}</data>`
        );
      }
      lines.push('    </node>');
    }

    for (const e of events) {
      lines.push(`    <node id="${xmlId(e.id)}">`);
      lines.push('      <data key="d_kind">event</data>');
      lines.push(`      <data key="d_description">${escapeXml(e.description)}</data>`);
      lines.push(`      <data key="d_actor">${escapeXml(e.actor)}</data>`);
      lines.push(`      <data key="d_target">${escapeXml(e.target)}</data>`);
      lines.push(`      <data key="d_timestamp">${escapeXml(e.timestamp.toISOString())}</data>`);
      if (calendar) {
        lines.push(
          `      <data key="d_world_date">${escapeXml(formatDateEntry(e.timestamp, datePrecisionOf(e.metadata), calendar, 'start', dateCalendarOf(e.metadata)))}</data>`
        );
      }
      lines.push('    </node>');
    }

    for (const e of events) {
      const arcId = (e.metadata?.arcId || e.metadata?.arc_id) as string | undefined;
      if (!arcId) continue;
      if (!arcs.some((a) => a.id === arcId)) continue;
      lines.push(`    <edge source="${xmlId(arcId)}" target="${xmlId(e.id)}">`);
      lines.push('      <data key="d_type">contains</data>');
      lines.push('    </edge>');
    }

    // An edge whose endpoints are not nodes of this document would make the
    // GraphML invalid: a cross-graph relationship names an event this graph
    // does not hold. The edge is left out, and the export says how many were
    // left out rather than pretending the graph has no relationships.
    const nodeIds = new Set<string>([...arcs.map((arc) => arc.id), ...events.map((event) => event.id)]);

    for (const r of relationships) {
      if (!nodeIds.has(r.cause_event_id) || !nodeIds.has(r.effect_event_id)) {
        continue;
      }
      lines.push(`    <edge source="${xmlId(r.cause_event_id)}" target="${xmlId(r.effect_event_id)}">`);
      lines.push(`      <data key="d_weight">${r.weight}</data>`);
      lines.push(`      <data key="d_type">${escapeXml(r.relationship_type)}</data>`);
      if (r.evidence) {
        lines.push(`      <data key="d_reasoning">${escapeXml(r.evidence)}</data>`);
      }
      lines.push('    </edge>');
    }

    lines.push('  </graph>');
    lines.push('</graphml>');
    return lines.join('\n') + '\n';
  }

  generateDot(
    graphId: string,
    graphName: string,
    events: Event[],
    arcs: Arc[],
    relationships: ExportRelationship[],
    calendar?: WorldCalendarSet
  ): string {
    // An event's date as the graph writes it, at the precision its source gave: the world's, or as it was typed.
    const labelDate = (e: Event): string =>
      calendar
        ? formatDateEntry(e.timestamp, datePrecisionOf(e.metadata), calendar, 'start', dateCalendarOf(e.metadata))
        : formatTypedDate(e.timestamp, datePrecisionOf(e.metadata));
    const sanitizeLabel = (str: string): string => str.replace(/"/g, '\\"').replace(/\n/g, ' ');

    let dot = `digraph "${sanitizeLabel(graphName || graphId)}" {\n`;
    dot += `  rankdir=LR;\n`;
    dot += `  compound=true;\n`;
    dot += `  node [shape=box, style="rounded,filled", fillcolor="#f8f9fa", color="#343a40", fontname="Helvetica", fontsize=10];\n`;
    dot += `  edge [color="#495057", fontname="Helvetica", fontsize=9];\n\n`;

    // Group events into subgraphs by arc if events declare arcId
    const arcEventsMap = new Map<string, Event[]>();
    const unclusteredEvents: Event[] = [];

    for (const e of events) {
      const arcId = (e.metadata?.arcId || e.metadata?.arc_id) as string | undefined;
      if (arcId) {
        const list = arcEventsMap.get(arcId) || [];
        list.push(e);
        arcEventsMap.set(arcId, list);
      } else {
        unclusteredEvents.push(e);
      }
    }

    for (const a of arcs) {
      const clustered = arcEventsMap.get(a.id) || [];
      dot += `  subgraph "cluster_${a.id}" {\n`;
      dot += `    label="${sanitizeLabel(a.name)}";\n`;
      dot += `    style="filled";\n`;
      dot += `    fillcolor="#e9ecef";\n`;
      dot += `    color="#adb5bd";\n`;
      for (const e of clustered) {
        const dateStr = labelDate(e);
        dot += `    "${e.id}" [label="${dateStr}\\n${sanitizeLabel(e.description)}\\n[${sanitizeLabel(e.actor)}]"];\n`;
      }
      dot += `  }\n\n`;
    }

    for (const e of unclusteredEvents) {
      const dateStr = labelDate(e);
      dot += `  "${e.id}" [label="${dateStr}\\n${sanitizeLabel(e.description)}\\n[${sanitizeLabel(e.actor)}]"];\n`;
    }

    dot += `\n`;
    for (const r of relationships) {
      dot += `  "${r.cause_event_id}" -> "${r.effect_event_id}" [label="${r.relationship_type} (${r.weight})"];\n`;
    }

    dot += `}\n`;
    return dot;
  }
}
