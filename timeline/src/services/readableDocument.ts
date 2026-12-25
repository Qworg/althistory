/**
 * A graph as a document to read: its arcs as sections, one inside another,
 * each event with its date and what led to it and from it, in words and
 * without ids. Written as Markdown (`readable`) or as a page that prints well
 * (`html`), from the same blocks, by the export routes and by the CLI.
 *
 * Every piece of text came from a page, a model or a person: in either format
 * it is escaped, so it is read as what it says and can add no markup.
 */

import {
  type WorldCalendarSet,
  compareInstants,
  dateCalendarOf,
  datePrecisionOf,
  formatHistoricalDate,
  formatHistoricalDateAt,
  formatHistoricalEnd,
} from '@althistory/calendar';
import type { Arc, Event } from '@/models';
import type { ExportFilters } from '@/models/AsyncJob';
import { NO_EVIDENCE_PLACEHOLDER } from '@/utils/linkEvidence';
import { rangeBound } from '@/utils/rangeBound';
import { arcsOfEvent } from './copyHierarchy';
import type { ExportRelationship, ParsedExportDocument } from './exportDocument';
import { type ExportAdjustments, describeCounts } from './exportable';
import { type GraphOutline, outlineOf } from './graphMarkdown';

/** The files a graph is written to besides its JSON export. */
export type ReadableFormat = 'readable' | 'html';

/** Text, or text that stands out. */
type Span = string | { strong: string };

type Block =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; spans: Span[] }
  | { kind: 'quote'; text: string }
  /** An entry of a list; at depth 1, of the list inside the entry before it. */
  | { kind: 'item'; depth: 0 | 1; spans: Span[] };

const LOCALE = 'en-US';

const count = (n: number, one: string, many = `${one}s`): string =>
  `${n.toLocaleString(LOCALE)} ${n === 1 ? one : many}`;

const listed = (parts: readonly string[], last: 'and' | 'or' = 'and'): string =>
  parts.length <= 1 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} ${last} ${parts[parts.length - 1]!}`;

const lines = (text: string): string[] =>
  text
    .split(/\r\n|[\r\n\u2028\u2029]/)
    .map((line) => line.trim())
    .filter((line) => line !== '');

/** How a link of each kind is said, from the event it leads to and from the one it starts at. */
const LINK_WORDS: Record<string, { cause: string; effect: string }> = {
  direct: { cause: 'Caused by', effect: 'Led to' },
  contributory: { cause: 'Partly caused by', effect: 'Helped bring about' },
  indirect: { cause: 'Indirectly caused by', effect: 'Led indirectly to' },
};

/** What a filtered export was asked for, in words; the document may be anyone's, so what is no list is passed over. */
function filterWords(
  { actors, targets, arcIds, eventIds, timeRange }: ExportFilters,
  calendar: WorldCalendarSet | undefined,
  arcOf: GraphOutline['arcOf']
): string {
  const names = (list: unknown): string[] =>
    Array.isArray(list) ? list.flatMap((name) => (typeof name === 'string' && name.trim() ? [name.trim()] : [])) : [];
  const range = (['start', 'end'] as const).flatMap((edge) => {
    const bound = timeRange?.[edge];
    if (!bound) return [];
    const date = rangeBound(bound, edge, calendar);
    if (Number.isNaN(date.getTime())) return [];
    return edge === 'start'
      ? [`from ${formatHistoricalDate(date, LOCALE, calendar ?? null)}`]
      : [`until ${formatHistoricalEnd(date, LOCALE, calendar ?? null)}`];
  });
  return [
    'the events',
    ...(names(eventIds).length > 0 ? ['that were picked'] : []),
    ...(names(actors).length > 0 ? [`by ${listed(names(actors), 'or')}`] : []),
    ...(names(targets).length > 0 ? [`that acted on ${listed(names(targets), 'or')}`] : []),
    ...(names(arcIds).length > 0
      ? [
          `in ${listed(
            names(arcIds).map((id) => `“${arcOf.get(id)?.name ?? 'an arc'}”`),
            'or'
          )}`,
        ]
      : []),
    ...range,
  ].join(' ');
}

/** That the document differs from the graph, and how (see `exportable.ts`). */
function* noticeBlocks(counts: ExportAdjustments['counts']): Generator<Block> {
  const unreadable = 'unreadable' in counts && typeof counts.unreadable === 'number' ? counts.unreadable : 0;
  const changes = describeCounts(counts);
  if (unreadable > 0) {
    yield {
      kind: 'paragraph',
      spans: [
        { strong: 'This document is not complete.' },
        ` ${count(unreadable, 'record')} of the graph could not be read, because ${unreadable === 1 ? 'its file is' : 'their files are'} damaged or missing, and ${unreadable === 1 ? 'is' : 'are'} not here.`,
      ],
    };
  }
  if (changes.length > 0) {
    yield {
      kind: 'paragraph',
      spans: [
        { strong: 'This document differs from the graph.' },
        ' Some records break rules an export keeps, so it has:',
      ],
    };
    for (const line of changes) yield { kind: 'item', depth: 0, spans: [line] };
    yield {
      kind: 'paragraph',
      spans: [
        'The graph was not changed. ' +
          (unreadable > 0
            ? 'Its JSON export has the originals of these, and what is wrong with each, but not what could not be read.'
            : 'Its JSON export has each original, and what is wrong with it.'),
      ],
    };
  }
}

function* readableBlocks(graph: ParsedExportDocument): Generator<Block> {
  const calendar = graph.calendar ?? null;
  const outline = outlineOf(graph);
  const { events, arcs, eventOf, arcOf, causesOf, effectsOf } = outline;
  const dateOf = (event: Event): string =>
    formatHistoricalDateAt(
      event.timestamp,
      datePrecisionOf(event.metadata),
      LOCALE,
      calendar,
      dateCalendarOf(event.metadata)
    );
  const spanOf = (arc: Arc): string =>
    `${formatHistoricalDate(arc.start_time, LOCALE, calendar)} to ${formatHistoricalEnd(arc.end_time, LOCALE, calendar)}`;

  yield { kind: 'heading', level: 1, text: graph.graphName || 'Untitled graph' };
  for (const line of lines(graph.description ?? '')) yield { kind: 'quote', text: line };

  const holds = listed([
    count(events.length, 'event'),
    ...(arcs.length > 0 ? [count(arcs.length, 'arc')] : []),
    ...(graph.relationships.length > 0 ? [count(graph.relationships.length, 'link')] : []),
  ]);
  const [first, last] = [events[0], events[events.length - 1]];
  const when =
    !first || !last
      ? ''
      : first === last
        ? `, ${datePrecisionOf(first.metadata) === 'day' ? 'on' : 'in'} ${dateOf(first)}`
        : `, from ${dateOf(first)} to ${dateOf(last)}`;
  yield { kind: 'paragraph', spans: [`${holds}${when}.`] };
  if (graph.filters) {
    yield {
      kind: 'paragraph',
      spans: [`This is a part of the graph: ${filterWords(graph.filters, graph.calendar, arcOf)}.`],
    };
  }
  if (calendar) {
    const names = calendar.calendars.map(({ name }) => name);
    const primary = calendar.calendars.find(({ id }) => id === calendar.primary)?.name ?? names[0] ?? '';
    yield { kind: 'paragraph', spans: [`Dates are in this world’s own calendar, ${primary}.`] };
  }
  if (graph.exportedAt) {
    yield {
      kind: 'paragraph',
      spans: [`Written by Althistory on ${formatHistoricalDate(graph.exportedAt, LOCALE, null)}.`],
    };
  }
  if (graph.adjusted) yield* noticeBlocks(graph.adjusted);

  /** "Caused by “The design is finished” (Dec 15, 1834): Funding followed." */
  const linkItem = (link: ExportRelationship, side: 'cause' | 'effect'): Block => {
    const other = eventOf.get(side === 'cause' ? link.cause_event_id : link.effect_event_id);
    const words = (LINK_WORDS[link.relationship_type] ?? LINK_WORDS.direct!)[side];
    // Said once, with the cause; with the effect only when the cause's side is not in the document.
    const evidence = link.evidence.trim();
    const why = evidence !== '' && evidence !== NO_EVIDENCE_PLACEHOLDER && (side === 'cause' || !other);
    return {
      kind: 'item',
      depth: 1,
      spans: [
        `${words} ${other ? `“${other.description}” (${dateOf(other)})` : 'an event in another graph'}${why ? `: ${evidence}` : ''}`,
      ],
    };
  };
  const inOrder = (links: readonly ExportRelationship[] | undefined, end: 'cause_event_id' | 'effect_event_id') =>
    [...(links ?? [])].sort((a, b) => {
      const [one, two] = [eventOf.get(a[end]), eventOf.get(b[end])];
      return one && two ? compareInstants(one.timestamp, two.timestamp) : one ? -1 : two ? 1 : 0;
    });
  function* eventBlocks(event: Event): Generator<Block> {
    yield {
      kind: 'item',
      depth: 0,
      spans: [{ strong: `${dateOf(event)}:` }, ` ${event.description} (${event.actor} → ${event.target})`],
    };
    for (const link of inOrder(causesOf.get(event.id), 'cause_event_id')) yield linkItem(link, 'cause');
    for (const link of inOrder(effectsOf.get(event.id), 'effect_event_id')) yield linkItem(link, 'effect');
  }

  /** Of an event told in another of its arcs, that it is in this one too. */
  const elsewhere = (event: Event, home: Arc): Block => ({
    kind: 'item',
    depth: 0,
    spans: [{ strong: `${dateOf(event)}:` }, ` ${event.description} (told under “${home.name}”)`],
  });

  // Each event is told once, in the first arc it names that is here; its
  // other arcs name it, but not those the first is inside.
  const eventsIn = new Map<string | null, Array<{ event: Event; home?: Arc }>>();
  const arcsIn = new Map<string | null, Arc[]>();
  const put = <T>(map: Map<string | null, T[]>, key: string | null, value: T): void => {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
  };
  const parentOf = (arc: Arc): Arc | undefined => {
    const parent = arc.metadata?.parent_arc_id;
    return typeof parent === 'string' && parent !== arc.id ? arcOf.get(parent) : undefined;
  };
  for (const event of events) {
    const [home, ...others] = [...new Set(arcsOfEvent(event.metadata))].flatMap((id) => arcOf.get(id) ?? []);
    put(eventsIn, home?.id ?? null, { event });
    if (!home || others.length === 0) continue;
    const around = new Set<string>();
    for (let arc: Arc | undefined = home; arc && !around.has(arc.id); arc = parentOf(arc)) around.add(arc.id);
    for (const { id } of others) if (!around.has(id)) put(eventsIn, id, { event, home });
  }
  for (const arc of arcs) put(arcsIn, parentOf(arc)?.id ?? null, arc);

  // Without recursion, so no depth of arcs is too deep; and an arc that is under itself (a file of
  // someone's making) is still written, once, after the rest.
  const written = new Set<string>();
  for (const root of [...(arcsIn.get(null) ?? []), ...arcs]) {
    const waiting: Array<{ arc: Arc; depth: number; parent?: Arc }> = [{ arc: root, depth: 0 }];
    for (let next = waiting.pop(); next; next = waiting.pop()) {
      const { arc, depth, parent } = next;
      if (written.has(arc.id)) continue;
      written.add(arc.id);
      yield { kind: 'heading', level: Math.min(depth + 2, 6), text: arc.name };
      // Past the smallest heading there is, the level no longer says where the arc belongs.
      const within = depth > 4 && parent ? `, in “${parent.name}”` : '';
      yield { kind: 'paragraph', spans: [`${spanOf(arc)}${within}`] };
      for (const line of lines(arc.description ?? '')) yield { kind: 'paragraph', spans: [line] };
      for (const { event, home } of eventsIn.get(arc.id) ?? []) {
        if (home) yield elsewhere(event, home);
        else yield* eventBlocks(event);
      }
      for (const child of [...(arcsIn.get(arc.id) ?? [])].reverse()) {
        waiting.push({ arc: child, depth: depth + 1, parent: arc });
      }
    }
  }

  const loose = eventsIn.get(null) ?? [];
  if (loose.length > 0) {
    yield { kind: 'heading', level: 2, text: arcs.length > 0 ? 'Events outside any arc' : 'Events' };
    for (const { event } of loose) yield* eventBlocks(event);
  }
  if (graph.pressures.length > 0) {
    yield { kind: 'heading', level: 2, text: 'Pressures' };
    for (const pressure of graph.pressures) yield { kind: 'item', depth: 0, spans: [pressure] };
  }
  if (graph.sources.length > 0) {
    yield { kind: 'heading', level: 2, text: 'Sources' };
    for (const source of graph.sources) yield { kind: 'item', depth: 0, spans: [source] };
  }
}

const ADDRESS = /https?:\/\/[^\s<>\\"`]+/gi;

/** A web address as it stands in running text: without the punctuation after it, or a bracket it did not open. */
function addressIn(found: string): string {
  let url = found;
  for (;;) {
    const end = url[url.length - 1] ?? '';
    const closes = end === ')' && url.split('(').length >= url.split(')').length;
    if (closes || !/[.,;:!?'()[\]{}*_~|”’»]/.test(end)) return url;
    url = url.slice(0, -1);
  }
}

/** The text on one line, without the control characters no reader shows. */
const oneLine = (text: string): string =>
  text
    .replace(/[\r\n\t\u0085\u2028\u2029]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '');

/** `text` with each web address through one function, and what is between them through another. */
function withAddresses(text: string, address: (url: string) => string, plain: (part: string, at: number) => string) {
  let out = '';
  let from = 0;
  for (const match of text.matchAll(ADDRESS)) {
    const url = addressIn(match[0]);
    out += plain(text.slice(from, match.index), from) + address(url);
    from = match.index + url.length;
  }
  return out + plain(text.slice(from), from);
}

/**
 * Text that a Markdown reader shows as it is: what would mark it up is
 * escaped, wherever it would. `atStart` for text that begins its line.
 */
export function escapeMarkdown(text: string, atStart = true): string {
  return withAddresses(
    oneLine(text),
    (url) => `<${url}>`,
    (part, at) => {
      const inline = part
        .replace(/[\\`*_[\]<>~|]/g, '\\$&')
        // An entity ("&copy;"), and a run of # that opens a heading or closes one.
        .replace(/&(?=#?\w+;)/g, '\\&')
        .replace(/(^|\s)(#+)(?=\s|$)/g, (_all, before: string, run: string) => before + '\\#'.repeat(run.length));
      if (!atStart || at > 0) return inline;
      return inline
        .replace(/^\s+/, '')
        .replace(/^(\d{1,9})([.)])(?=\s|$)/, '$1\\$2')
        .replace(/^[-+=]/, '\\$&');
    }
  );
}

function* asMarkdown(blocks: Iterable<Block>): Generator<string> {
  let before: Block['kind'] | undefined;
  const text = (spans: readonly Span[], atStart: boolean): string =>
    spans
      .map((span, index) =>
        typeof span === 'string'
          ? escapeMarkdown(span, atStart && index === 0)
          : `**${escapeMarkdown(span.strong, false).trim()}**`
      )
      .join('');
  for (const block of blocks) {
    // The entries of a list follow one another; everything else stands apart.
    const gap = before === undefined || (before === 'item' && block.kind === 'item') ? '' : '\n';
    before = block.kind;
    switch (block.kind) {
      case 'heading':
        yield `${gap}${'#'.repeat(block.level)} ${escapeMarkdown(block.text)}\n`;
        break;
      case 'quote':
        yield `${gap}> ${escapeMarkdown(block.text)}\n`;
        break;
      case 'paragraph':
        yield `${gap}${text(block.spans, true)}\n`;
        break;
      case 'item':
        yield `${gap}${'  '.repeat(block.depth)}- ${text(block.spans, true)}\n`;
        break;
    }
  }
}

function escapeHtml(text: string): string {
  const plain = (part: string): string =>
    part.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return withAddresses(oneLine(text), (url) => `<a href="${plain(url)}" rel="noreferrer">${plain(url)}</a>`, plain);
}

/** Dark on a dark screen, and always black on white on paper. */
const PAGE_STYLE = `
  :root { color-scheme: light dark; }
  body { max-width: 42rem; margin: 0 auto; padding: 1.5rem 1rem 3rem; font: 1rem/1.55 Georgia, 'Times New Roman', serif; overflow-wrap: anywhere; }
  h1, h2, h3, h4, h5, h6 { line-height: 1.25; margin: 2em 0 0.4em; break-after: avoid; }
  h1 { font-size: 1.9rem; margin-top: 0; }
  h2 { font-size: 1.4rem; }
  h3 { font-size: 1.2rem; }
  h4, h5, h6 { font-size: 1rem; }
  p { margin: 0.4em 0; }
  blockquote { margin: 0.4em 0; font-style: italic; }
  ul { padding-left: 1.25rem; }
  li { margin: 0.35em 0; }
  li li { font-size: 0.92em; margin: 0.15em 0; }
  @media print {
    :root { color-scheme: light; }
    body { max-width: none; padding: 0; font-size: 11pt; color: #000; background: #fff; }
    a { color: inherit; }
    li { break-inside: avoid; }
    @page { margin: 2cm; }
  }
`;

function* asHtml(blocks: Iterable<Block>, title: string): Generator<string> {
  const text = (spans: readonly Span[]): string =>
    spans
      .map((span) => (typeof span === 'string' ? escapeHtml(span) : `<strong>${escapeHtml(span.strong)}</strong>`))
      .join('');
  yield '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    // Nothing in it runs or is fetched, whatever its text says.
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">\n` +
    `<title>${escapeHtml(title).replace(/<[^>]*>/g, '')}</title>\n<style>${PAGE_STYLE}</style>\n</head>\n<body>\n`;
  /** How many lists are open; each has an entry open. */
  let open = 0;
  const closeTo = (depth: number): string => {
    let out = '';
    for (; open > depth; open -= 1) out += '</li></ul>\n';
    return out;
  };
  for (const block of blocks) {
    if (block.kind === 'item') {
      const depth = Math.min(block.depth, open);
      let out = closeTo(depth + 1);
      out += open === depth + 1 ? '</li>\n' : '<ul>\n';
      open = depth + 1;
      yield `${out}<li dir="auto">${text(block.spans)}`;
      continue;
    }
    const closed = closeTo(0);
    if (block.kind === 'heading') {
      yield `${closed}<h${block.level} dir="auto">${escapeHtml(block.text)}</h${block.level}>\n`;
    } else if (block.kind === 'quote') {
      yield `${closed}<blockquote dir="auto">${escapeHtml(block.text)}</blockquote>\n`;
    } else {
      yield `${closed}<p dir="auto">${text(block.spans)}</p>\n`;
    }
  }
  yield `${closeTo(0)}</body>\n</html>\n`;
}

/** The document a piece at a time, for writing a long one to a file. */
export function readableChunks(graph: ParsedExportDocument, format: ReadableFormat): Generator<string> {
  const blocks = readableBlocks(graph);
  return format === 'html' ? asHtml(blocks, graph.graphName || 'Untitled graph') : asMarkdown(blocks);
}

export function renderReadable(graph: ParsedExportDocument, format: ReadableFormat): string {
  return [...readableChunks(graph, format)].join('');
}
