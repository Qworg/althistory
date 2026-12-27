import { describe, expect, it } from 'vitest';
import type { WorldCalendarSet } from '@althistory/calendar';
import { renderExport } from '@/cli/export/GraphExporter';
import { NO_EVIDENCE_PLACEHOLDER } from '@/utils/linkEvidence';
import { parseExportDocument } from './exportDocument';
import { escapeMarkdown, renderReadable } from './readableDocument';

type Raw = Record<string, unknown>;

const event = (id: string, description: string, timestamp: string, more: Raw = {}): Raw => ({
  id,
  description,
  actor: 'Babbage',
  target: 'The Engine',
  timestamp,
  ...more,
});
const arc = (id: string, name: string, start: string, end: string, level = 0, parent: string | null = null): Raw => ({
  id,
  name,
  start_time: start,
  end_time: end,
  level,
  parent_arc_id: parent,
});
const link = (cause: string, effect: string, more: Raw = {}): Raw => ({
  id: `${cause}-${effect}`,
  cause_event_id: cause,
  effect_event_id: effect,
  weight: 0.5,
  confidence: 0.7,
  evidence: '',
  relationship_type: 'direct',
  ...more,
});
const file = (data: Raw, metadata: Raw = {}): unknown => ({
  version: '1.1',
  metadata: { graphId: 'g-1', graphName: 'Engines', ...metadata },
  data: { events: [], arcs: [], causalRelationships: [], ...data },
});
const markdown = (document: unknown): string => renderReadable(parseExportDocument(document), 'readable');
const html = (document: unknown): string => renderReadable(parseExportDocument(document), 'html');

const YEAR = ['1834-01-01T00:00:00.000Z', '1834-12-31T23:59:59.999Z'] as const;

const ENGINES = file(
  {
    events: [
      event('e-2', 'The mill turns', '1835-05-01T00:00:00.000Z', { metadata: { arcId: 'a-2' } }),
      event('e-1', 'The design is finished', '1834-12-15T00:00:00.000Z', { metadata: { arcId: 'a-1' } }),
      event('e-3', 'A letter arrives', '1840-01-01T00:00:00.000Z', { metadata: { datePrecision: 'year' } }),
    ],
    arcs: [
      arc('a-2', 'Building', '1835-01-01T00:00:00.000Z', '1835-12-31T23:59:59.999Z', 1, 'a-0'),
      arc('a-1', 'Design', ...YEAR, 1, 'a-0'),
      {
        ...arc('a-0', 'The Engine years', '1834-01-01T00:00:00.000Z', '1839-12-31T23:59:59.999Z'),
        description: 'How it went.',
      },
    ],
    causalRelationships: [
      link('e-1', 'e-2', { evidence: 'Funding followed.' }),
      link('e-2', 'e-3', { relationship_type: 'indirect', evidence: NO_EVIDENCE_PLACEHOLDER }),
      link('elsewhere', 'e-1', { relationship_type: 'contributory', causeGraphId: 'g-2', evidence: 'A rumour.' }),
    ],
    inferredPressures: [{ id: 'p', description: 'Money is short' }],
  },
  { description: 'Steam, early.', exportedAt: '2026-03-04T05:06:07.000Z' }
);

describe('a graph as a document to read', () => {
  it('nests arcs, dates events and says causes and effects in words', () => {
    expect(markdown(ENGINES)).toBe(`# Engines

> Steam, early.

3 events, 3 arcs and 3 links, from Dec 15, 1834 to 1840.

Written by Althistory on Mar 4, 2026.

## The Engine years

Jan 1, 1834 to Dec 31, 1839

How it went.

### Design

Jan 1, 1834 to Dec 31, 1834

- **Dec 15, 1834:** The design is finished (Babbage → The Engine)
  - Partly caused by an event in another graph: A rumour.
  - Led to “The mill turns” (May 1, 1835)

### Building

Jan 1, 1835 to Dec 31, 1835

- **May 1, 1835:** The mill turns (Babbage → The Engine)
  - Caused by “The design is finished” (Dec 15, 1834): Funding followed.
  - Led indirectly to “A letter arrives” (1840)

## Events outside any arc

- **1840:** A letter arrives (Babbage → The Engine)
  - Indirectly caused by “The mill turns” (May 1, 1835)

## Pressures

- Money is short
`);
  });

  it('shows no id of any record', () => {
    for (const text of [markdown(ENGINES), html(ENGINES)]) {
      expect(text).not.toMatch(/\b(e-[123]|a-[012]|g-[12]|elsewhere)\b/);
    }
  });

  it('is what the CLI writes for the same document', () => {
    const text = JSON.stringify(ENGINES);
    expect(renderExport(text, 'readable')).toBe(markdown(ENGINES));
    expect(renderExport(text, 'html')).toBe(html(ENGINES));
  });

  it('dates events in the calendar of their world', () => {
    const calendar: WorldCalendarSet = {
      version: 2,
      dayLength: 86_400,
      primary: 'main',
      calendars: [
        {
          id: 'main',
          name: 'the Long Count',
          parts: ['Thaw', 'Highsun', 'Gale'].map((name) => ({ name, days: 100 })),
          epoch: 0,
          eras: [{ label: 'AR', from: 1 }],
        },
      ],
    };
    const text = markdown(file({ events: [event('e', 'The gates open', '1970-01-04T00:00:00.000Z')] }, { calendar }));
    expect(text).toContain('- **Thaw 4, 1 AR:** The gates open');
    expect(text).toContain('Dates are in this world’s own calendar, the Long Count.');
    expect(text).not.toContain('1970');
  });

  it('dates what a Date cannot hold', () => {
    const text = markdown(
      file({
        events: [
          event('late', 'People walk', '-300000-01-01T00:00:00.000Z', { timestamp_ms: '-9529205184000000' }),
          event('early', 'Rocks form', '-280000000-01-01T00:00:00.000Z'),
        ],
      })
    );
    expect(text).not.toMatch(/Invalid|NaN/);
    expect(text.indexOf('Rocks form')).toBeLessThan(text.indexOf('People walk'));
    expect(text).toContain('**Jan 1, 280000001 BCE:** Rocks form');
  });

  it('writes every arc once, however deep, and though it is under itself', () => {
    const deep = Array.from({ length: 9 }, (_, n) =>
      arc(`d${n}`, `Depth ${n}`, ...YEAR, n, n === 0 ? null : `d${n - 1}`)
    );
    const loop = [arc('x', 'Loop one', ...YEAR, 0, 'y'), arc('y', 'Loop two', ...YEAR, 1, 'x')];
    const text = markdown(file({ arcs: [...deep, ...loop] }));
    for (const name of [...deep, ...loop].map(({ name }) => String(name))) {
      expect(text.match(new RegExp(`^#+ ${name}$`, 'gm'))).toHaveLength(1);
    }
    expect(text).not.toMatch(/^#{7}/m);
    expect(text).toContain('in “Depth 7”');
  });

  it('says which part of the graph a filtered document is', () => {
    const text = markdown(
      file(
        { events: [event('e', 'One', '1834-12-15T00:00:00.000Z')] },
        { filters: { actors: ['Ada', 'Babbage'], timeRange: { start: '1834', end: '1835' } } }
      )
    );
    expect(text).toContain(
      'This is a part of the graph: the events by Ada or Babbage from Jan 1, 1834 until Dec 31, 1835.'
    );
    expect(text).toContain('1 event, on Dec 15, 1834.');
  });

  it.each([
    ['month', '1834-03-01T00:00:00.000Z', 'in Mar 1834'],
    ['year', '1834-01-01T00:00:00.000Z', 'in 1834'],
  ])('dates its one event "in" a %s', (datePrecision, timestamp, said) => {
    expect(markdown(file({ events: [event('e', 'One', timestamp, { metadata: { datePrecision } })] }))).toContain(
      `1 event, ${said}.`
    );
  });

  it('names an event of several arcs in each, and tells it in the first', () => {
    const arcIds = (...ids: string[]) => ({ metadata: { arc_ids: ids } });
    const text = markdown(
      file({
        events: [
          event('one', 'The engine runs', '1834-03-01T00:00:00.000Z', arcIds('a', 'b', 'gone', 'b')),
          event('two', 'It is sold', '1834-05-01T00:00:00.000Z', arcIds('b')),
          // Inside the arc it is told in: that arc has it already.
          event('three', 'It is moved', '1834-06-01T00:00:00.000Z', arcIds('c', 'b')),
        ],
        arcs: [arc('a', 'Machines', ...YEAR), arc('b', 'Trade', ...YEAR), arc('c', 'Transport', ...YEAR, 1, 'b')],
      })
    );
    expect(text).toContain(`## Machines

Jan 1, 1834 to Dec 31, 1834

- **Mar 1, 1834:** The engine runs (Babbage → The Engine)

## Trade

Jan 1, 1834 to Dec 31, 1834

- **Mar 1, 1834:** The engine runs (told under “Machines”)
- **May 1, 1834:** It is sold (Babbage → The Engine)

### Transport

Jan 1, 1834 to Dec 31, 1834

- **Jun 1, 1834:** It is moved (Babbage → The Engine)
`);
  });

  it('says what an export changed, and what could not be read', () => {
    const adjusted = ({ unreadable = 0, ...counts }: Record<string, number>) => {
      const leftOut = Array.from({ length: unreadable }, (_, i) => ({ type: 'event', id: `e-${i}`, record: null }));
      return markdown(file({}, { adjustments: { counts: { ...counts, unreadable }, leftOut } }));
    };
    expect(adjusted({ linksLeftOut: 2, unreadable: 1 })).toContain(
      '**This document is not complete.** 1 record of the graph could not be read'
    );
    expect(adjusted({ unreadable: 3 })).toContain('3 records of the graph could not be read');
    expect(adjusted({ unreadable: 3 })).not.toContain('differs from the graph');
    // The JSON export cannot have what nobody can read.
    expect(adjusted({ linksLeftOut: 2, unreadable: 1 })).toContain('but not what could not be read.');
    expect(adjusted({ linksLeftOut: 2, unreadable: 1 })).not.toContain('each original');
    expect(adjusted({ linksLeftOut: 2 })).toContain('Its JSON export has each original');
    expect(markdown(file({}))).not.toMatch(/not complete|differs/);
    // The list says how many, not the number beside it.
    expect(markdown(file({}, { adjustments: { counts: { unreadable: 99 }, leftOut: [] } }))).not.toContain(
      'not complete'
    );
  });

  it('names in the tables for a model what could not be read', () => {
    const leftOut = [{ type: 'event', id: 'e-9', reasons: ['damaged'], record: null }];
    const text = renderExport(
      JSON.stringify(file({}, { adjustments: { counts: { unreadable: 1 }, leftOut } })),
      'markdown'
    );
    expect(text).toContain('> **Incomplete:** 1 record of the graph could not be read');
    expect(text).toContain('event `e-9`');
  });

  it('keeps each source once, as a link', () => {
    const sourceRef = 'https://example.org/wiki/Engine_(1834)';
    const text = markdown(
      file({
        events: [
          event('a', 'One', '1834-12-15T00:00:00.000Z', { sourceRef }),
          event('b', 'Two', '1834-12-16T00:00:00.000Z', { sourceRef }),
          event('c', 'Three', '1834-12-17T00:00:00.000Z', { sourceRef: 'javascript:alert(1)' }),
        ],
      })
    );
    expect(text).toContain(`## Sources\n\n- <${sourceRef}>\n`);
    expect(text).not.toContain('javascript');
  });
});

describe('text in the document stays text', () => {
  it.each([
    ['*bold* _it_ `code` ~~no~~', '\\*bold\\* \\_it\\_ \\`code\\` \\~\\~no\\~\\~'],
    ['[a](b) <script> | c', '\\[a\\](b) \\<script\\> \\| c'],
    ['# Title #', '\\# Title \\#'],
    ['1. first', '1\\. first'],
    ['1834. A year', '1834\\. A year'],
    ['- item', '\\- item'],
    ['+ item', '\\+ item'],
    ['--- ', '\\--- '],
    ['AT&amp;T & Co', 'AT\\&amp;T & Co'],
    ['one\n# two', 'one \\# two'],
    ['back\\slash', 'back\\\\slash'],
    ['see https://a.org/x_y_z.', 'see <https://a.org/x_y_z>.'],
    ['(https://a.org/b_(c))', '(<https://a.org/b_(c)>)'],
    ['bell\u0007', 'bell'],
  ])('escapes %j', (text, escaped) => {
    expect(escapeMarkdown(text)).toBe(escaped);
  });

  it('cannot add markup to the page', () => {
    const page = html(
      file(
        {
          events: [
            event(
              'e',
              '<img src=x onerror=alert(1)> "q" & https://a.org/?a=1&b="onclick=x',
              '1834-12-15T00:00:00.000Z'
            ),
          ],
        },
        { graphName: '</title><script>alert(1)</script>' }
      )
    );
    expect(page).not.toMatch(/<script|<img/);
    expect(page).toContain('&lt;img src=x onerror=alert(1)&gt; &quot;q&quot; &amp; ');
    expect(page).toContain('<a href="https://a.org/?a=1&amp;b=" rel="noreferrer">https://a.org/?a=1&amp;b=</a>');
    expect(page).toContain('<title>&lt;/title&gt;&lt;script&gt;');
  });

  it('closes each list it opens', () => {
    const page = html(ENGINES);
    for (const tag of ['ul', 'li']) {
      expect(page.split(`<${tag}`).length).toBe(page.split(`</${tag}>`).length);
    }
    expect(page).toContain('@media print');
  });
});
