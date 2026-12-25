/** Every wikitext pass is linear: a page of unclosed markup cannot hold the server. */
import { describe, expect, it } from 'vitest';
import { processorMs } from '@/test/processorMs';
import {
  MAX_WIKITEXT_LENGTH,
  WikipediaExtractor,
  cleanWikiText,
  extractHistorySections,
  extractTemplates,
  parseWikipediaUrl,
  wikiProse,
} from './WikipediaExtractor';

const SIZE = 200_000;
const fill = (part: string): string => part.repeat(Math.ceil(SIZE / part.length));
const nested = (open: string, close: string): string =>
  open.repeat(SIZE / 16) + 'x'.repeat(SIZE / 4) + close.repeat(SIZE / 16);

const HOSTILE: Array<[string, string]> = [
  ['unclosed external links', fill('[http://a')],
  ['an external link and spaces', `[http://a ${' '.repeat(SIZE)}`],
  ['unclosed wiki links', fill('[[')],
  ['nested links', nested('[[a|', ']]')],
  ['unclosed templates', fill('{{a|')],
  ['nested templates', nested('{{small|', '}}')],
  ['nested infoboxes', nested('{{Infobox|', '}}')],
  ['unclosed tables', fill('{|\n')],
  ['nested tables', '{|\n'.repeat(SIZE / 6) + '|}\n'.repeat(SIZE / 6)],
  ['a table and newlines', `{|${'\n'.repeat(SIZE)}`],
  ['unclosed refs', fill('<ref>')],
  ['unclosed ref tags', fill('<ref ')],
  ['unclosed comments', fill('<!--')],
  ['many newlines', '\n'.repeat(SIZE)],
  ['a bracket and spaces', `(${' '.repeat(SIZE)}`],
  ['a heading of spaces', `== ${' '.repeat(SIZE)}x`],
  ['a line of equals signs', `${'='.repeat(SIZE)}x`],
  ['underscores', fill('__A')],
  ['thousands', fill('1,000,')],
];

describe('hostile wikitext of 200 KB', () => {
  it.each(HOSTILE)('%s is read in well under a second', async (_name, text) => {
    const took = await processorMs(() => {
      wikiProse(text);
      cleanWikiText(text);
      extractTemplates(text, 'Infobox');
      extractHistorySections(text);
    });
    expect(took).toBeLessThan(1000);
  });

  const answering = (wikitext: string) =>
    new WikipediaExtractor({
      httpClient: {
        request: async () => ({
          status: 200,
          headers: {},
          body: JSON.stringify({ parse: { title: 'X', wikitext, links: [] } }),
        }),
      },
    });

  it('an article too large to read is refused with a reason', async () => {
    const extractor = answering('a'.repeat(MAX_WIKITEXT_LENGTH + 1));
    await expect(extractor.extract({ url: 'https://en.wikipedia.org/wiki/X' })).rejects.toThrow(/too large to read/);
  });
});

describe('what Wikipedia extraction reports and survives', () => {
  const page = (title: string, wikitext: string, links: string[] = []) => ({
    status: 200,
    headers: {},
    body: JSON.stringify({ parse: { title, wikitext, links: links.map((link) => ({ ns: 0, title: link })) } }),
  });

  it('reports impossible dates, from prose and infoboxes', async () => {
    const extractor = new WikipediaExtractor({
      httpClient: {
        request: async () =>
          page('X', '{{Infobox event\n| date = 31 June 1900\n}}\nOn 30 February 1900 the king died.'),
      },
    });
    const result = await extractor.extract({ url: 'https://en.wikipedia.org/wiki/X' });
    expect(result.events).toEqual([]);
    expect(result.impossibleDates?.map((entry) => entry.date)).toEqual(['31 June 1900', '30 February 1900']);
  });

  it('skips a red link and reads the rest', async () => {
    const extractor = new WikipediaExtractor({
      httpClient: {
        request: async ({ url }: { url: string }) =>
          url.includes('page=Nothing')
            ? { status: 200, headers: {}, body: JSON.stringify({ error: { code: 'missingtitle' } }) }
            : url.includes('page=Next')
              ? page('Next', 'In 1902, Edward crowned Alexandra.')
              : page('X', 'In 1901, Edward succeeded Victoria.', ['Nothing', 'Next']),
      },
    });
    const result = await extractor.extract({
      url: 'https://en.wikipedia.org/wiki/X',
      options: { followLinks: true, linkDepth: 1 },
    });
    expect(result.sources.map((source) => source.url)).toEqual([
      'https://en.wikipedia.org/wiki/X',
      'https://en.wikipedia.org/wiki/Next',
    ]);
  });

  it('asks for a language instead of failing on wikipedia.org', async () => {
    for (const url of ['https://wikipedia.org/wiki/X', 'https://www.wikipedia.org/wiki/X']) {
      expect(() => parseWikipediaUrl(url)).toThrow(/one language/);
    }
  });

  it('writes a fraction as it is read', () => {
    expect(cleanWikiText('{{frac|21|1|2}} hours and {{frac|3|4}} of a mile')).toBe('21 1/2 hours and 3/4 of a mile');
  });
});
