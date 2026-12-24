/** A large real article comes out as plain text, and bad input says why (#162). */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { NotFoundError, ValidationError } from '../../utils/errors';
import { HttpClient, HttpResponse } from './http';
import { WikipediaExtractor, renderWikiTemplates, wikiProse } from './WikipediaExtractor';

const fixture = readFileSync(join(__dirname, 'fixtures/wikipedia-french-revolution.json'), 'utf8');
const serving = (body: string): HttpClient => ({
  request: async (): Promise<HttpResponse> => ({ status: 200, body, headers: {} }),
});
const extract = (body: string, url = 'https://en.wikipedia.org/wiki/French_Revolution', linkFilter?: string) =>
  new WikipediaExtractor({ httpClient: serving(body) }).extract({ url, options: { linkFilter } });

describe('a large real article (the start of "French Revolution")', () => {
  it('leaves no wiki markup or entity in any event', async () => {
    const { events } = await extract(fixture);
    expect(events.length).toBeGreaterThan(20);
    for (const event of events) {
      for (const text of [event.description, event.actor, event.target]) {
        expect(text).not.toMatch(/\{\{|\}\}|\[\[|\]\]|thumb\||upright=|<ref|&[a-z]+;|'''/);
      }
      expect(event.description.length).toBeLessThan(700);
    }
  });

  it('does not make the article the actor of its sentences', async () => {
    const { events } = await extract(fixture);
    const prose = events.filter((event) => !event.description.startsWith('French Revolution — '));
    const titled = prose.filter((event) => event.actor === 'French Revolution');
    for (const event of titled) expect(event.description).toContain('French Revolution');
    expect(prose.filter((event) => event.actor === '').length).toBeGreaterThan(prose.length / 3);
    for (const event of events) if (!event.actor || !event.target) expect(event.confidence).toBeLessThan(0.7);
  });

  it('renders any number of templates', () => {
    expect(renderWikiTemplates(`${'{{sfn|x}} '.repeat(500)}end`, 'prose').trim()).toBe('end');
    expect(wikiProse('[[File:A.jpg|thumb|right|upright=1.0|A [[b]] c]]\nThe [[Bastille|fortress]] at 9&nbsp;am.')).toBe(
      'The fortress at 9 am.'
    );
  });
});

describe('input the request can fix', () => {
  it('a missing page is not found, and a bad address or filter names its field', async () => {
    const missing = JSON.stringify({ error: { code: 'missingtitle' } });
    await expect(extract(missing)).rejects.toThrow(NotFoundError);
    for (const url of ['not a url', 'https://127.0.0.1/wiki/x', 'ftp://en.wikipedia.org/wiki/x']) {
      await expect(extract(fixture, url)).rejects.toMatchObject({ field: 'url', statusCode: 400 });
    }
    await expect(extract(fixture, undefined, '(')).rejects.toThrow(ValidationError);
  });
});

describe('{{circa}} with two years', () => {
  it('keeps the dash of the span', () => {
    expect(renderWikiTemplates('Xu Shen ({{circa|58|147 AD}})', 'prose')).toBe('Xu Shen (58\u2013147 AD)');
  });
});
