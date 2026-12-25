/**
 * A graph as Markdown. Two layouts are written from one outline of it: the
 * tables here, with the ids a tool or a model gives back (`althistory export
 * --format markdown` and the MCP server), and the document a person reads
 * (`readableDocument.ts`).
 */

import {
  type DatePrecision,
  type WorldCalendarSet,
  compareInstants,
  dateCalendarOf,
  datePrecisionOf,
  describeCalendarSet,
  formatDateEntry,
} from '@althistory/calendar';
import type { Arc, Event } from '@/models';
import { formatTypedDate } from '@/utils/historicalDate';
import type { ExportRelationship, ParsedExportDocument } from './exportDocument';

/** Line breaks of every kind, which end a Markdown table row or list item. */
const LINE_BREAKS = /\r\n|[\r\n\u2028\u2029]/g;

/**
 * Text as one cell of a Markdown table. A `|` would end the cell and a line
 * break the row, so a description, an actor or a name read from a page could
 * shift the columns an agent reads the ids from. The pipe is escaped and line
 * breaks become spaces; a backslash is escaped first, so one the text already
 * holds cannot cancel the pipe's escape.
 */
export function markdownCell(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(LINE_BREAKS, ' ');
}

/**
 * An id inside a code span. A backtick in the id would end the span, so the
 * span is fenced with one more backtick than the longest run the id holds. In
 * a table cell a pipe is escaped as in any cell (GFM splits the row before it
 * reads code spans).
 */
export function markdownCode(text: string, { inTable = true }: { inTable?: boolean } = {}): string {
  const line = text.replace(LINE_BREAKS, ' ');
  const cell = inTable ? line.replace(/\|/g, '\\|') : line;
  const longest = Math.max(0, ...(cell.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = longest > 0 || cell.startsWith('`') || cell.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${cell}${pad}${fence}`;
}

/** How many unreadable records a Markdown export names. */
const MAX_UNREADABLE_NAMED = 20;

/** Text on one line of a Markdown list item: one line, whatever it held. */
function markdownLine(text: string): string {
  return text.replace(LINE_BREAKS, ' ');
}

/** What both layouts are written from: the graph in order of time, and what each record is joined to. */
export interface GraphOutline {
  /** Oldest first. */
  events: Event[];
  /** By their start. */
  arcs: Arc[];
  eventOf: ReadonlyMap<string, Event>;
  arcOf: ReadonlyMap<string, Arc>;
  /** Each event's outgoing links. */
  effectsOf: ReadonlyMap<string, ExportRelationship[]>;
  /** Each event's incoming links. */
  causesOf: ReadonlyMap<string, ExportRelationship[]>;
}

export function outlineOf({
  events,
  arcs,
  relationships,
}: Pick<ParsedExportDocument, 'events' | 'arcs' | 'relationships'>): GraphOutline {
  const effectsOf = new Map<string, ExportRelationship[]>();
  const causesOf = new Map<string, ExportRelationship[]>();
  const add = (map: Map<string, ExportRelationship[]>, id: string, link: ExportRelationship): void => {
    const list = map.get(id);
    if (list) list.push(link);
    else map.set(id, [link]);
  };
  for (const link of relationships) {
    add(effectsOf, link.cause_event_id, link);
    add(causesOf, link.effect_event_id, link);
  }
  return {
    events: [...events].sort((a, b) => compareInstants(a.timestamp, b.timestamp)),
    arcs: [...arcs].sort((a, b) => compareInstants(a.start_time, b.start_time)),
    eventOf: new Map(events.map((event) => [event.id, event])),
    arcOf: new Map(arcs.map((arc) => [arc.id, arc])),
    effectsOf,
    causesOf,
  };
}

/**
 * "1871", "44-03-15 BCE" or "1843-11-20 14:30" as it was typed, at the
 * precision the source gave (an arc's end as the day it ends); in a world
 * "Thaw 4, 312 AR (2358-11-19T06:00:00.000Z)": the world's date, then its
 * place on the timeline, whole: a world's day need not start at a UTC
 * midnight, so the ISO date alone could name another day.
 */
function markdownDate(
  date: Date,
  calendar: WorldCalendarSet | undefined,
  precision: DatePrecision = 'day',
  edge: 'start' | 'end' = 'start',
  calendarId?: string
): string {
  if (!calendar) return formatTypedDate(date, precision, edge);
  return `${formatDateEntry(date, precision, calendar, edge, calendarId)} (${date.toISOString()})`;
}

/** The tables: every record with its id, for something that will act on them. */
export function contextMarkdown(
  graph: Pick<
    ParsedExportDocument,
    'graphId' | 'graphName' | 'description' | 'events' | 'arcs' | 'relationships' | 'calendar' | 'unreadable'
  >
): string {
  const { graphId, graphName, description, events, arcs, relationships, calendar, unreadable } = graph;
  const { events: sortedEvents, arcs: sortedArcs, eventOf, arcOf, effectsOf } = outlineOf(graph);

  // Every piece of text below came from a page, a model or a person: it is
  // kept to its cell or its line, so it cannot add a row, a column or a
  // heading to what an agent reads.
  let md = `# Timeline Context: ${markdownLine(graphName || graphId)}\n\n`;
  md += `> **Graph ID:** ${markdownCode(graphId)} | **Exported:** ${new Date().toISOString()} | **Events:** ${events.length} | **Arcs:** ${arcs.length} | **Causal Links:** ${relationships.length}\n\n`;

  if (calendar) {
    md += `> **Calendar:** ${markdownLine(describeCalendarSet(calendar).split('\n').join('; '))}. Each date below is the world's date, then its place on the timeline in brackets; `;
    md += `tools take a date in the world's notation (as written here) or a timeline timestamp.\n\n`;
  }

  // Whoever reads only this (an agent, through MCP) would take them for records the graph does not have.
  if (unreadable.length > 0) {
    const named = unreadable
      .slice(0, MAX_UNREADABLE_NAMED)
      .map(({ type, id }) => `${markdownLine(type)} ${markdownCode(id, { inTable: false })}`);
    if (unreadable.length > named.length) named.push(`${unreadable.length - named.length} more`);
    md += `> **Incomplete:** ${unreadable.length} ${unreadable.length === 1 ? 'record' : 'records'} of the graph could not be read, because a file is damaged or missing, and ${unreadable.length === 1 ? 'is' : 'are'} not below: ${named.join(', ')}. ${unreadable.length === 1 ? 'It was' : 'They were'} not deleted.\n\n`;
  }

  if (description) {
    // Quoted, line by line, so it cannot start a section of its own.
    md += `### Description\n${description
      .split(LINE_BREAKS)
      .map((line) => `> ${line}`)
      .join('\n')}\n\n`;
  }

  if (sortedArcs.length > 0) {
    md += `## Narrative Arcs\n`;
    md += `| Arc ID | Name | Time Window | Level | Description |\n`;
    md += `|:---|:---|:---|:---|:---|\n`;
    for (const a of sortedArcs) {
      const start = markdownDate(a.start_time, calendar);
      const end = markdownDate(a.end_time, calendar, 'day', 'end');
      md += `| ${markdownCode(a.id)} | **${markdownCell(a.name)}** | ${markdownCell(`${start} to ${end}`)} | ${a.level} | ${a.description ? markdownCell(a.description) : '-'} |\n`;
    }
    md += `\n`;
  }

  md += `## Chronological Events\n`;
  md += `| Date | Event ID | Actor | Target | Description | Arc | Leads to |\n`;
  md += `|:---|:---|:---|:---|:---|:---|:---|\n`;

  for (const e of sortedEvents) {
    const dateStr = markdownDate(
      e.timestamp,
      calendar,
      datePrecisionOf(e.metadata),
      'start',
      dateCalendarOf(e.metadata)
    );
    const causes = (effectsOf.get(e.id) ?? [])
      .map((r) => `${markdownCode(r.effect_event_id)} (${markdownCell(r.relationship_type)})`)
      .join(', ');
    const arcId = typeof e.metadata?.arcId === 'string' ? e.metadata.arcId : undefined;
    const arcName = arcId !== undefined ? arcOf.get(arcId)?.name : undefined;
    const arcCell = arcId === undefined ? '-' : arcName !== undefined ? markdownCell(arcName) : markdownCode(arcId);
    md += `| ${markdownCell(dateStr)} | ${markdownCode(e.id)} | ${markdownCell(e.actor)} | ${markdownCell(e.target)} | ${markdownCell(e.description)} | ${arcCell} | ${causes || '-'} |\n`;
  }
  md += `\n`;

  if (relationships.length > 0) {
    md += `## Causal Link Details\n`;
    for (const r of relationships) {
      const cause = eventOf.get(r.cause_event_id);
      const effect = eventOf.get(r.effect_event_id);
      const causeName = cause ? cause.description : r.cause_event_id;
      const effectName = effect ? effect.description : r.effect_event_id;
      md += `- **${markdownCode(r.cause_event_id, { inTable: false })}** ("${markdownLine(causeName)}") ➔ **${markdownCode(r.effect_event_id, { inTable: false })}** ("${markdownLine(effectName)}")\n`;
      md += `  - *Type:* ${markdownLine(r.relationship_type)} | *Weight:* ${r.weight} | *Confidence:* ${r.confidence}\n`;
      if (r.evidence) {
        md += `  - *Evidence:* "${markdownLine(r.evidence)}"\n`;
      }
    }
    md += `\n`;
  }

  return md;
}
