/**
 * Wikipedia extractor (spec Req 7).
 *
 * Fetches article wikitext through the MediaWiki `action=parse` API and pulls
 * dated facts from two places:
 *   - infobox fields (`date`, `birth_date`, `founded`, ...), treated as the
 *     more reliable structured source;
 *   - dates in cleaned prose, using the shared text patterns.
 *
 * Infobox parsing is template-aware. Fields are split on top-level `|` only, so
 * a value that contains a nested template or a piped wikilink is read whole
 * instead of being cut at the first `|`: the recorded "Battle of Hastings"
 * infobox has `| location = [[Rape of Hastings|Hailesaltede]], ...` and
 * `| commander1 = {{Plainlist|...}}`. Date-bearing templates
 * (`{{birth date|df=y|1815|12|10}}`, `{{death date and age|...}}`,
 * `{{start date|...}}`) are rendered to `D Month YYYY` text before the shared
 * date patterns run, because real articles carry an infobox date both as plain
 * text (`| date = 14 October 1066`) and as one of those templates (the recorded
 * "Ada Lovelace" infobox is the template case).
 *
 * Link following crawls linked articles breadth-first, bounded by `linkDepth`
 * (max 3, per the spec) and `maxPages`. Links are restricted to the article
 * (main) namespace by the parser, which keeps only link entries reporting
 * `ns: 0`: a Category, Template, File, Wikipedia or other project page is not an
 * article to follow. (The namespace cannot be filtered server-side here:
 * `action=parse&prop=links` rejects a `plnamespace` parameter as unrecognized,
 * so the client-side filter is the whole of the check.) The optional `linkFilter`
 * regex is compiled from user input, so it first passes
 * {@link assertSafeLinkFilter}; that guard is a heuristic narrowing against the
 * classic catastrophic-backtracking shapes, not a proof that every accepted
 * pattern runs in linear time. Only the root page's infoboxes are used; followed
 * pages contribute prose events, which keeps page parsing cheap and avoids
 * duplicating the same infobox fields.
 *
 * All fetching goes through the injected {@link HttpClient}; the recorded
 * fixtures in `fixtures/wikipedia-battle-of-hastings.json` and
 * `fixtures/wikipedia-ada-lovelace.json` exercise this class with no network.
 */

import { DataSource } from '../ExportService';
import { HttpClient, JsonValue, parseJsonBody, wikimediaUserAgent } from './http';
import { newTempId } from './ids';
import { NotFoundError, UpstreamServiceError, ValidationError } from '../../utils/errors';
import { type FoundDates, datesReader, splitSentences } from './text-patterns';
import { ExtractedEvent, ExtractionContext, ExtractionResult, Extractor, WikipediaExtractionInput } from './types';
import { INCOMPLETE_CONFIDENCE, patternParties } from './TextExtractor';
import { decodeHtmlEntities } from './WebDocumentExtractor';

const MAX_LINK_DEPTH = 3;
const DEFAULT_MAX_PAGES = 5;
const HARD_PAGE_LIMIT = 50;
/** An article with more wikitext than this is refused: the longest real ones are well under 1 MB. */
export const MAX_WIKITEXT_LENGTH = 2_000_000;
/**
 * Templates and links nested deeper than this are dropped whole. Real articles
 * stay in single figures, and rendering every level re-reads all inside it.
 */
const MAX_NESTING = 20;
/** The most infoboxes read from one article. */
const MAX_INFOBOXES = 20;

/** MediaWiki namespace 0 is the article (main) namespace. */
const MAIN_NAMESPACE = 0;

/** Longest accepted user-supplied `linkFilter` pattern. */
const MAX_LINK_FILTER_LENGTH = 200;

/**
 * Templates that render to a date built from their positional arguments, in
 * `year|month|day` order (the order MediaWiki's date templates use, e.g.
 * `{{Start date|1066|10|14}}`, `{{Death date and age|1955|4|18|1879|3|14}}`).
 * `Death date and age` / `Birth date and age` put the sought date first, so the
 * leading three numbers are the right ones.
 */
const DATE_TEMPLATE_NAMES = new Set([
  'birth date',
  'birth date and age',
  'birth-date',
  'birth-date and age',
  'death date',
  'death date and age',
  'death-date',
  'death-date and age',
  'start date',
  'start date and age',
  'start-date',
  'end date',
  'end date and age',
  'end-date',
  'date',
  'dts',
  'film date',
  'birth year and age',
  'death year and age',
]);

/**
 * Templates that only wrap or format their arguments. In prose these keep their
 * content (`{{nowrap|in 1066}}` -> `in 1066`, `{{née|Byron}}` -> `née Byron`);
 * every other unknown template is dropped in prose mode so citation templates
 * and footnotes (`{{sfn|...}}`, `{{efn|...}}`) do not leak into descriptions.
 * The list is curated and deliberately small: a template belongs here only if
 * dropping it would silently delete text a reader would have seen.
 */
const TRANSPARENT_TEMPLATE_NAMES = new Set([
  'nowrap',
  'nobr',
  'nowraplinks',
  'small',
  'smaller',
  'big',
  'lang',
  'quote',
  'blockquote',
  'center',
  'sic',
  'nihongo',
]);

/** Templates that render as a fixed piece of punctuation or space. */
const PUNCTUATION_TEMPLATES = new Map<string, string>([
  ['nbsp', ' '],
  ['space', ' '],
  ['spaces', ' '],
  ['ndash', '\u2013'],
  ['mdash', '\u2014'],
  ['snd', ' \u2013 '],
  ['spnd', ' \u2013 '],
  ['spaced ndash', ' \u2013 '],
  ["'s", "'s"],
]);

/**
 * Templates whose rendering is a fixed word followed by their content, e.g.
 * `{{née|Byron}}` -> `née Byron`. The word is part of the render, so these are
 * not in {@link TRANSPARENT_TEMPLATE_NAMES}: dropping the whole invocation would
 * leave `(; 10 December 1815)` behind in a real lead sentence.
 */
const PREFIXED_TEMPLATE_NAMES = new Map<string, string>([
  ['née', 'née'],
  ['nee', 'née'],
]);

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

export interface WikipediaExtractorDeps {
  httpClient: HttpClient;
  now?: () => Date;
}

export interface WikipediaTarget {
  host: string;
  title: string;
}

interface WikipediaPage {
  title: string;
  wikitext: string;
  /** Titles of linked article (main-namespace) pages. */
  links: string[];
}

const INFOBOX_DATE_FIELDS = new Set([
  'date',
  'event_date',
  'date_event',
  'birth_date',
  'death_date',
  'founded',
  'established',
  'dissolved',
  'start_date',
  'end_date',
]);

/**
 * Parse a Wikipedia article URL into host and title. Accepts `/wiki/Title` and
 * `?title=Title`. Rejects non-Wikipedia hosts before any request is made.
 */
export function parseWikipediaUrl(rawUrl: string): WikipediaTarget {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ValidationError(`Invalid Wikipedia URL: ${rawUrl}`, 'url', rawUrl);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ValidationError(`A Wikipedia URL starts with https://: ${rawUrl}`, 'url', rawUrl);
  }

  const host = parsed.hostname.toLowerCase();
  if (host === 'wikipedia.org' || host === 'www.wikipedia.org') {
    throw new ValidationError(
      'Use the address of an article in one language, such as https://en.wikipedia.org/wiki/Title',
      'url',
      rawUrl
    );
  }
  const isWikipedia = host.endsWith('.wikipedia.org');
  if (!isWikipedia) {
    throw new ValidationError(`Not a Wikipedia URL: ${parsed.hostname}`, 'url', rawUrl);
  }

  let title = '';
  if (parsed.pathname.startsWith('/wiki/')) {
    try {
      title = decodeURIComponent(parsed.pathname.slice('/wiki/'.length));
    } catch {
      throw new ValidationError(`Invalid Wikipedia URL: ${rawUrl}`, 'url', rawUrl);
    }
  } else {
    title = parsed.searchParams.get('title') ?? '';
  }

  title = title.replace(/_/g, ' ').trim();
  if (!title) {
    throw new ValidationError(`Could not determine article title from URL: ${rawUrl}`, 'url', rawUrl);
  }

  return { host, title };
}

/**
 * Read `parse.wikitext` and `parse.links` from a MediaWiki response. Supports
 * both `formatversion=2` (string fields) and the legacy shape where the value
 * is an object with a `*` key.
 *
 * Only main-namespace links survive: a link entry carrying an `ns` other than 0
 * is a Category, Template, File or other project page and is not an article to
 * follow. The legacy shape has no `ns`, so its namespace is unknown and those
 * entries are kept as-is; every response from a current MediaWiki includes `ns`,
 * so this is a compatibility path rather than the normal one.
 */
export function parseWikipediaPagePayload(payload: JsonValue, fallbackTitle: string): WikipediaPage {
  if (!isJsonObject(payload)) {
    throw new Error('Wikipedia API: unexpected response shape');
  }
  const error = payload.error;
  if (isJsonObject(error)) {
    const code = String(error.code ?? 'unknown');
    if (code === 'missingtitle') {
      throw new NotFoundError(`Wikipedia has no page called "${fallbackTitle}" (missingtitle)`, 'page', fallbackTitle);
    }
    if (code === 'invalidtitle') {
      throw new ValidationError(`"${fallbackTitle}" is not a Wikipedia page title`, 'url', fallbackTitle);
    }
    throw new UpstreamServiceError(`Wikipedia API error: ${code}`, 502, 'Wikipedia', 200);
  }

  const parse = payload.parse;
  if (!isJsonObject(parse)) {
    throw new Error('Wikipedia API: response did not contain a parse object');
  }

  const title = typeof parse.title === 'string' ? parse.title : fallbackTitle;
  const wikitext = readStringOrStar(parse.wikitext);
  const links: string[] = [];

  if (Array.isArray(parse.links)) {
    for (const link of parse.links) {
      if (typeof link === 'string') {
        if (link.length > 0) links.push(link);
        continue;
      }
      if (!isJsonObject(link)) continue;
      if (typeof link.ns === 'number' && link.ns !== MAIN_NAMESPACE) continue;
      // formatversion=2 uses `title`; the legacy shape uses `*`.
      const linkedTitle = typeof link.title === 'string' ? link.title : readStringOrStar(link);
      if (linkedTitle.length > 0) links.push(linkedTitle);
    }
  }

  return { title, wikitext, links };
}

function isJsonObject(value: JsonValue | undefined): value is { [key: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readStringOrStar(value: JsonValue | undefined): string {
  if (typeof value === 'string') return value;
  if (isJsonObject(value) && typeof value['*'] === 'string') return value['*'];
  return '';
}

/**
 * Comments, references and blocks that are not prose. One pass: each closing
 * tag is looked for once, so a page of unclosed ones costs no more.
 */
function stripBlocks(value: string): string {
  const opener = /<!--|<(ref|gallery|math|timeline|score|syntaxhighlight)(?![a-z])/gi;
  const unclosed = new Set<string>();
  let kept = '';
  let from = 0;
  let tagEnd = -1;
  let match: RegExpExecArray | null;
  const cut = (start: number, end: number): void => {
    kept += value.slice(from, start);
    from = end;
    opener.lastIndex = end;
  };
  while ((match = opener.exec(value)) !== null) {
    const tag = match[1]?.toLowerCase();
    if (!tag) {
      const end = value.indexOf('-->', match.index + 4);
      cut(match.index, end === -1 ? value.length : end + 3);
      continue;
    }
    if (tagEnd < match.index) tagEnd = value.indexOf('>', match.index);
    if (tagEnd === -1) break;
    if (value[tagEnd - 1] === '/') {
      cut(match.index, tagEnd + 1);
      continue;
    }
    if (unclosed.has(tag)) continue;
    const closer = new RegExp(`</${tag}\\s*>`, 'gi');
    closer.lastIndex = tagEnd + 1;
    if (closer.exec(value)) cut(match.index, closer.lastIndex);
    else unclosed.add(tag);
  }
  return kept + value.slice(from);
}

/**
 * Wiki links as their text. File, image and category links go altogether,
 * matched by brackets: an image caption holds links of its own.
 */
function renderLinks(value: string): string {
  const stack: string[][] = [[]];
  for (const token of value.split(/(\[\[|\]\])/)) {
    if (token === '[[') stack.push([]);
    else if (token === ']]' && stack.length > 1) {
      const parts = stack.pop()!;
      if (stack.length > MAX_NESTING) continue;
      const body = parts.join('');
      const hidden = /^\s*(?:file|image|category)\s*:/i.test(body);
      const bar = body.lastIndexOf('|');
      if (!hidden) stack[stack.length - 1]!.push(bar >= 0 ? body.slice(bar + 1) : body);
    } else if (token !== ']]') stack[stack.length - 1]!.push(token);
  }
  return stack.map((parts) => parts.join('')).join(' ');
}

/** The inline markup left once templates and links are gone. */
function stripInline(value: string): string {
  return (
    decodeHtmlEntities(
      value
        // `<br>` is a line break between text, so it becomes a separator rather
        // than joining the two sides together.
        .replace(/<br\s*\/?>/gi, ' ')
        .replace(/'{2,}/g, '')
        .replace(/<\/?[a-z][^<>]*>/gi, '')
        // [https://... label]: each part stops at the next bracket, so an
        // unclosed link is read once.
        .replace(/\[(?:https?:)?\/\/[^\s[\]]*(?:[^\S\n]([^[\]\n]*))?\]/g, '$1')
        .replace(/__[A-Z]+__/g, '')
    )
      .replace(/\{\{|\}\}|\[\[|\]\]/g, '')
      .replace(/[^\S\n]+/g, ' ')
      // Empty brackets left by what was removed, after spaces are single ones.
      .replace(/\( ?(?:[;,] ?)?\)/g, '')
      .replace(/ {2,}/g, ' ')
  );
}

/**
 * Strip the wiki markup that would otherwise leak into entity text.
 *
 * Templates go through {@link renderWikiTemplates} in prose mode first, so a
 * date inside a formatting wrapper (`{{nowrap|in 1066}}`) survives as text while
 * a citation template is removed.
 */
export function cleanWikiText(value: string): string {
  return stripInline(renderLinks(renderWikiTemplates(stripBlocks(value), 'prose')))
    .replace(/\s+/g, ' ')
    .trim();
}

/** Sections that list sources and links, not history. */
const BACK_MATTER =
  /^==[ \t]*(?:see also|references|notes|footnotes|citations|bibliography|sources|works cited|external links|further reading|explanatory notes)[ \t]*==[ \t]*$/im;

/** The text without its tables. A table that is never closed is kept. */
function stripTables(text: string): string {
  // One buffer per open table, the text outside them first.
  const stack: string[][] = [[]];
  for (const line of text.split('\n')) {
    const start = line.trimStart();
    if (/^[:*#;]*[ \t]*\{\|/.test(start)) stack.push([line]);
    else if (start.startsWith('|}') && stack.length > 1) {
      stack.pop();
      stack[stack.length - 1]!.push(start.slice(2));
    } else stack[stack.length - 1]!.push(line);
  }
  return stack.map((lines) => lines.join('\n')).join('\n');
}

/**
 * An article (or a section of it) as plain prose: one paragraph per line of the
 * source, so a heading, a list item or a caption never runs into a sentence.
 */
export function wikiProse(wikitext: string): string {
  let text = stripBlocks(wikitext);
  const back = BACK_MATTER.exec(text);
  if (back) text = text.slice(0, back.index);
  text = stripTables(renderWikiTemplates(text, 'prose'));
  return stripInline(renderLinks(text))
    .split('\n')
    .map((line) => line.replace(/^[*#;:]+\s*/, '').trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !(line.length > 1 && line.startsWith('=') && line.endsWith('=')) &&
        !/^(?:[|!{]|-{4})/.test(line)
    )
    .join('\n\n');
}

/**
 * Every `{{name ...}}` template, matching nested braces, in one pass (a
 * template inside one already found comes with it). One that is never closed
 * is not returned.
 */
export function extractTemplates(text: string, name: string): string[] {
  const marker = new RegExp(`^\\{\\{\\s{0,20}${name}\\b`, 'i');
  const opens: number[] = [];
  const found: Array<{ start: number; end: number }> = [];
  for (const token of text.matchAll(/\{\{|\}\}/g)) {
    if (token[0] === '{{') opens.push(token.index);
    else {
      const start = opens.pop();
      if (start === undefined || !marker.test(text.slice(start, start + name.length + 22))) continue;
      while (found.length > 0 && found[found.length - 1]!.start > start) found.pop();
      found.push({ start, end: token.index + 2 });
    }
  }
  return found.map(({ start, end }) => text.slice(start, end));
}

/**
 * Split `text` on `separator`, ignoring separators inside `{{...}}` or `[[...]]`.
 *
 * This is the fix for infobox fields whose value contains a pipe: both
 * `| date = {{Start date|1066|10|14}}` and `| place = [[X|Y]]` would otherwise
 * be cut at the inner `|`, which is how the previous character-class scan read
 * every template-valued field as just the template opening.
 */
function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let templateDepth = 0;
  let linkDepth = 0;

  for (let index = 0; index < text.length; index += 1) {
    if (text.startsWith('{{', index)) {
      templateDepth += 1;
      index += 1;
      continue;
    }
    if (text.startsWith('}}', index)) {
      templateDepth = Math.max(0, templateDepth - 1);
      index += 1;
      continue;
    }
    if (text.startsWith('[[', index)) {
      linkDepth += 1;
      index += 1;
      continue;
    }
    if (text.startsWith(']]', index)) {
      linkDepth = Math.max(0, linkDepth - 1);
      index += 1;
      continue;
    }
    if (text[index] === separator && templateDepth === 0 && linkDepth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }

  parts.push(text.slice(start));
  return parts;
}

/** Render a `{{...}}` invocation to plain text for the given mode. */
function renderTemplate(invocation: string, mode: TemplateRenderMode): string {
  const body = invocation.slice(2, -2);
  const parts = splitTopLevel(body, '|');
  const name = parts[0].trim().toLowerCase().replace(/\s+/g, ' ');
  const positional = parts
    .slice(1)
    .filter((part) => splitTopLevel(part, '=').length === 1)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  if (DATE_TEMPLATE_NAMES.has(name)) {
    const date = formatTemplateDate(positional);
    if (date) return date;
  }

  const fixed = PUNCTUATION_TEMPLATES.get(name);
  if (fixed !== undefined) return fixed;
  // {{convert|5|km}} -> "5 km"; {{lang-fr|Bastille}} and {{lang|fr|Bastille}} -> the text.
  if (name === 'convert') return positional.slice(0, 2).join(' ');
  // {{circa|58|147 AD}} is a span: the dash stays.
  if (name === 'circa') return positional.filter(Boolean).join('\u2013');

  // {{frac|1|2}} -> "1/2"; {{frac|21|1|2}} -> "21 1/2"; {{frac|3}} -> "1/3".
  if (name === 'frac') {
    if (positional.length >= 3) return `${positional[0]} ${positional[1]}/${positional[2]}`;
    return positional.length === 1 ? `1/${positional[0]}` : positional.join('/');
  }
  if (name === 'lang' || name.startsWith('lang-')) return positional[positional.length - 1] ?? '';
  if (name === 'ill' || name === 'interlanguage link' || name === 'abbr') return positional[0] ?? '';

  const prefix = PREFIXED_TEMPLATE_NAMES.get(name);
  if (prefix && positional.length > 0) return `${prefix} ${positional.join(' ')}`;

  if (mode === 'infobox') return positional.join(' ');
  if (TRANSPARENT_TEMPLATE_NAMES.has(name)) return positional.join(' ');
  return '';
}

export type TemplateRenderMode = 'infobox' | 'prose';

/**
 * Replace every template invocation in `text` with rendered content, in one
 * pass, innermost first, however many there are. A `{{` that is never closed
 * is dropped and its text kept.
 *
 * `mode` decides what happens to a template that is not a date template:
 * `infobox` keeps its positional arguments (an infobox field is a value to
 * render), `prose` keeps them only for the transparent wrappers listed in
 * {@link TRANSPARENT_TEMPLATE_NAMES} and drops the rest.
 */
export function renderWikiTemplates(text: string, mode: TemplateRenderMode): string {
  // One buffer per open template, the outermost text first.
  const stack: string[][] = [[]];
  for (const token of text.split(/(\{\{|\}\})/)) {
    if (token === '{{') stack.push([]);
    else if (token === '}}' && stack.length > 1) {
      const parts = stack.pop()!;
      if (stack.length > MAX_NESTING) continue;
      stack[stack.length - 1]!.push(renderTemplate(`{{${parts.join('')}}}`, mode));
    } else if (token !== '}}') stack[stack.length - 1]!.push(token);
  }
  return stack.map((parts, depth) => (depth === 0 ? '' : '{{') + parts.join('')).join('');
}

/**
 * Render a date template's positional arguments (`year|month|day`) as
 * `D Month YYYY` or `Month YYYY` so the shared date patterns can read it.
 *
 * Returns null when the arguments are not a usable numeric date, including the
 * single-year form (`{{birth year and age|1879}}`): the extractor only reports
 * a date the source actually states, and a bare year is not matched by the
 * shared patterns unless it carries an era suffix.
 */
function formatTemplateDate(args: string[]): string | null {
  const numbers = args.filter((arg) => /^\d{1,4}$/.test(arg)).map((arg) => parseInt(arg, 10));

  if (numbers.length >= 3) {
    const [year, month, day] = numbers;
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    return `${day} ${MONTH_NAMES[month - 1]} ${year}`;
  }
  if (numbers.length === 2) {
    const [year, month] = numbers;
    if (month < 1 || month > 12) return null;
    return `${MONTH_NAMES[month - 1]} ${year}`;
  }
  return null;
}

/**
 * Read the named fields of a `{{...}}` template. Splitting happens on top-level
 * separators, so template-valued and piped-link-valued fields are read whole.
 * Positional arguments (no `=`) are ignored: infobox fields are named.
 */
export function parseTemplateFields(template: string): Record<string, string> {
  const body = template.replace(/^\{\{/, '').replace(/\}\}$/, '');
  const fields: Record<string, string> = {};

  for (const part of splitTopLevel(body, '|').slice(1)) {
    const assignment = splitTopLevel(part, '=');
    if (assignment.length < 2) continue;
    const key = assignment[0].trim().toLowerCase();
    if (!/^[a-z0-9_ -]+$/.test(key)) continue;
    fields[key] = assignment.slice(1).join('=').trim();
  }

  return fields;
}

function fieldLabel(field: string): string {
  return field.replace(/_/g, ' ').replace(/\b\w/g, (character) => character.toUpperCase());
}

export class WikipediaExtractor implements Extractor<WikipediaExtractionInput> {
  readonly sourceType = 'wikipedia' as const;
  private readonly httpClient: HttpClient;
  private readonly now: () => Date;

  constructor(deps: WikipediaExtractorDeps) {
    this.httpClient = deps.httpClient;
    this.now = deps.now ?? (() => new Date());
  }

  async extract(input: WikipediaExtractionInput, context?: ExtractionContext): Promise<ExtractionResult> {
    const target = parseWikipediaUrl(input.url);
    const options = input.options ?? {};
    const followLinks = options.followLinks === true;
    const linkDepth = Math.max(0, Math.min(MAX_LINK_DEPTH, options.linkDepth ?? 0));
    const maxPages = Math.max(1, Math.min(HARD_PAGE_LIMIT, options.maxPages ?? DEFAULT_MAX_PAGES));
    const linkFilter = options.linkFilter ? compileLinkFilter(options.linkFilter) : null;

    const visited = new Set<string>();
    const queue: Array<{ title: string; depth: number }> = [{ title: target.title, depth: 0 }];
    const allEvents: ExtractedEvent[] = [];
    const sources: DataSource[] = [];
    const seen = new Set<string>();
    const impossible = new Map<string, { date: string; sentence: string }>();
    const report = (date: string, sentence: string): void => {
      if (impossible.size < 20) impossible.set(`${date}\u0000${sentence}`, { date, sentence: sentence.slice(0, 500) });
    };
    let pagesFetched = 0;

    while (queue.length > 0 && pagesFetched < maxPages) {
      const current = queue.shift();
      if (!current) break;
      const key = current.title.toLowerCase();
      if (visited.has(key)) continue;
      visited.add(key);

      let page: WikipediaPage;
      try {
        page = await this.fetchPage(target.host, current.title);
      } catch (error) {
        // A link to a page nobody has written yet is normal: skip it.
        if (current.depth > 0 && (error instanceof NotFoundError || error instanceof ValidationError)) continue;
        throw error;
      }
      if (page.wikitext.length > MAX_WIKITEXT_LENGTH) {
        if (current.depth > 0) continue;
        throw new ValidationError(
          `The article "${page.title}" is too large to read (over ${MAX_WIKITEXT_LENGTH / 1_000_000} MB of wikitext)`,
          'url',
          input.url
        );
      }
      pagesFetched += 1;

      const articleUrl = `https://${target.host}/wiki/${encodeURIComponent(page.title.replace(/ /g, '_'))}`;
      const pageEvents =
        current.depth === 0
          ? this.extractFromArticle(page, articleUrl, context, report)
          : this.extractFromProse(page, articleUrl, context, report);

      for (const event of pageEvents) {
        const dedupe = `${event.description}\u0000${event.timestamp}`;
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        allEvents.push(event);
      }

      sources.push({
        id: `wikipedia-${pagesFetched}`,
        type: 'wikipedia',
        url: articleUrl,
        accessedAt: this.now().toISOString(),
        confidence: averageConfidence(pageEvents),
        entityIds: pageEvents.map((event) => event.tempId),
      });

      if (followLinks && current.depth < linkDepth) {
        for (const link of this.selectLinks(page.links, linkFilter)) {
          if (!visited.has(link.toLowerCase())) {
            queue.push({ title: link, depth: current.depth + 1 });
          }
        }
      }
    }

    return {
      events: allEvents,
      arcs: [],
      relationships: [],
      sources,
      overallConfidence: averageConfidence(allEvents),
      ...(impossible.size > 0 ? { impossibleDates: [...impossible.values()] } : {}),
    };
  }

  private async fetchPage(host: string, title: string): Promise<WikipediaPage> {
    const apiUrl =
      `https://${host}/w/api.php?action=parse&prop=wikitext%7Clinks` +
      `&page=${encodeURIComponent(title)}&format=json&formatversion=2&redirects=1`;
    const response = await this.httpClient.request({
      url: apiUrl,
      headers: { 'User-Agent': wikimediaUserAgent() },
    });
    const payload = parseJsonBody(response.body, 'Wikipedia API');
    return parseWikipediaPagePayload(payload, title);
  }

  private selectLinks(links: string[], filter: RegExp | null): string[] {
    if (!filter) return links;
    return links.filter((link) => filter.test(link));
  }

  private extractFromArticle(
    page: WikipediaPage,
    articleUrl: string,
    context: ExtractionContext | undefined,
    report: Report
  ): ExtractedEvent[] {
    const events = this.extractFromInfoboxes(page, articleUrl, report);
    events.push(...this.extractFromHistorySections(page, articleUrl, context, report));
    events.push(...this.extractFromProse(page, articleUrl, context, report));
    return events;
  }

  private extractFromHistorySections(
    page: WikipediaPage,
    articleUrl: string,
    context: ExtractionContext | undefined,
    report: Report
  ): ExtractedEvent[] {
    const prose = extractHistorySections(page.wikitext)
      .map((section) => wikiProse(section.body))
      .join('\n\n');
    return this.sentenceEvents(prose, page, articleUrl, context, 0.05, report);
  }

  private extractFromInfoboxes(page: WikipediaPage, articleUrl: string, report: Report): ExtractedEvent[] {
    const extractedAt = this.now().toISOString();
    const events: ExtractedEvent[] = [];
    const read = datesReader(page.wikitext);

    for (const template of extractTemplates(stripBlocks(page.wikitext), 'Infobox').slice(0, MAX_INFOBOXES)) {
      const fields = parseTemplateFields(template);
      // `location` is the field name the military-conflict infobox uses today;
      // `place` is the older/common one. `birth_place`/`death_place` are not
      // used: they name somewhere else than the dated event (e.g. a death
      // place on a birth row), so such a row has no target.
      const placeField = fields.place ?? fields.location ?? '';
      const place = placeField ? cleanWikiText(renderWikiTemplates(placeField, 'infobox')).slice(0, 200) : '';

      for (const [field, rawValue] of Object.entries(fields)) {
        if (!INFOBOX_DATE_FIELDS.has(field)) continue;
        const value = cleanWikiText(renderWikiTemplates(rawValue, 'infobox')).slice(0, 500);
        const found = read(value);
        for (const date of found.impossible) report(date, `${page.title}, ${fieldLabel(field)}: ${value}`);
        const [date] = found.dates;
        if (!date) continue;
        // A birth, death or founding happens to the article's subject, and
        // names nobody else: its target is left empty.
        const ownLife = !/^(?:date|event_date|date_event|start_date|end_date)$/.test(field);
        const target = ownLife ? '' : place || cleanWikiText(fields.conflict ?? '').slice(0, 200);
        const sure = target.length > 0 && !date.eraAssumed && target.toLowerCase() !== page.title.toLowerCase();

        events.push({
          tempId: newTempId('wiki'),
          description: `${page.title} — ${fieldLabel(field)}: ${value}`,
          actor: page.title,
          target,
          timestamp: date.iso,
          datePrecision: date.precision,
          ...(date.eraAssumed ? { eraAssumed: date.eraAssumed } : {}),
          confidence: sure ? 0.85 : INCOMPLETE_CONFIDENCE,
          source: { type: 'wikipedia', url: articleUrl, articleTitle: page.title, extractedAt },
          selected: sure,
          edited: false,
        });
      }
    }

    return events;
  }

  private extractFromProse(
    page: WikipediaPage,
    articleUrl: string,
    context: ExtractionContext | undefined,
    report: Report
  ): ExtractedEvent[] {
    return this.sentenceEvents(wikiProse(page.wikitext), page, articleUrl, context, 0, report);
  }

  private sentenceEvents(
    prose: string,
    page: WikipediaPage,
    articleUrl: string,
    context: ExtractionContext | undefined,
    bonus: number,
    report: Report
  ): ExtractedEvent[] {
    const extractedAt = this.now().toISOString();
    const events: ExtractedEvent[] = [];
    const read: (sentence: string) => FoundDates = datesReader(page.wikitext);

    for (const sentence of splitSentences(prose)) {
      const found = read(sentence);
      for (const date of found.impossible) report(date, sentence);
      const [date] = found.dates;
      if (!date) continue;

      // The article's title is not the actor of its sentences: an actor or
      // target the sentence does not plainly name is left empty.
      const parties = patternParties(sentence, date.precision, context?.defaultActors?.[0]);
      const sure = parties.sure && !date.eraAssumed && !date.bound;
      const confidence = sure
        ? Math.min(0.95, Number((parties.confidence + bonus).toFixed(2)))
        : Math.min(INCOMPLETE_CONFIDENCE, parties.confidence);

      events.push({
        tempId: newTempId('wiki'),
        description: sentence,
        actor: parties.actor,
        target: parties.target,
        timestamp: date.iso,
        datePrecision: date.precision,
        ...(date.eraAssumed ? { eraAssumed: date.eraAssumed } : {}),
        confidence,
        source: { type: 'wikipedia', url: articleUrl, articleTitle: page.title, extractedAt },
        selected: sure,
        edited: false,
      });
    }

    return events;
  }
}

type Report = (date: string, sentence: string) => void;

const HISTORY_HEADING_PATTERN = /\b(?:history|timeline|chronology|background|events|overview)\b/i;

export function extractHistorySections(wikitext: string): Array<{ heading: string; body: string }> {
  const headings: Array<{ heading: string; index: number; endOfHeading: number }> = [];
  let index = 0;
  for (const line of wikitext.split('\n')) {
    const trimmed = line.trimEnd();
    const marks = trimmed.startsWith('===') ? '===' : trimmed.startsWith('==') ? '==' : '';
    if (marks && trimmed.length > marks.length * 2 && trimmed.endsWith(marks)) {
      const heading = trimmed.slice(marks.length, -marks.length).trim();
      headings.push({ heading, index, endOfHeading: index + line.length });
    }
    index += line.length + 1;
  }

  const sections: Array<{ heading: string; body: string }> = [];
  for (let i = 0; i < headings.length; i++) {
    const current = headings[i]!;
    if (!HISTORY_HEADING_PATTERN.test(current.heading)) continue;
    const nextStart = i + 1 < headings.length ? headings[i + 1]!.index : wikitext.length;
    const body = wikitext.slice(current.endOfHeading, nextStart).trim();
    if (body.length > 0) sections.push({ heading: current.heading, body });
  }
  return sections;
}

/** Shapes that make a regex backtrack catastrophically on a long input. */
const UNSAFE_LINK_FILTER_SHAPES: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\([^()]*[+*}][^()]*\)\s*(?:[+*]|\{\d+(?:,\d*)?\})/,
    reason: 'a quantifier on a group that is itself quantified',
  },
  { pattern: /\([^()]*\|[^()]*\)\s*(?:[+*]|\{\d+(?:,\d*)?\})/, reason: 'a quantifier on an alternation group' },
  { pattern: /\\[1-9]/, reason: 'a backreference' },
];

/**
 * Heuristic safety check for a user-supplied link filter.
 *
 * Rejects the well-known catastrophic-backtracking shapes (nested quantifiers,
 * a quantifier over an alternation, backreferences) and over-long patterns. This
 * is a narrowing, not a proof: a pattern that avoids these shapes but still
 * backtracks badly would pass, and link titles come from a wiki page rather than
 * from a trusted source. It is a guard, and the extractor's documentation says
 * so.
 */
export function assertSafeLinkFilter(pattern: string): void {
  if (pattern.length > MAX_LINK_FILTER_LENGTH) {
    throw new ValidationError(
      `Unsafe link filter pattern: longer than ${MAX_LINK_FILTER_LENGTH} characters`,
      'linkFilter'
    );
  }
  for (const shape of UNSAFE_LINK_FILTER_SHAPES) {
    if (shape.pattern.test(pattern)) {
      throw new ValidationError(`Unsafe link filter pattern (${shape.reason}): ${pattern}`, 'linkFilter', pattern);
    }
  }
}

function compileLinkFilter(pattern: string): RegExp {
  assertSafeLinkFilter(pattern);
  try {
    return new RegExp(pattern, 'i');
  } catch {
    throw new ValidationError(`Invalid link filter pattern: ${pattern}`, 'linkFilter', pattern);
  }
}

function averageConfidence(events: ExtractedEvent[]): number {
  if (events.length === 0) return 0;
  return events.reduce((sum, event) => sum + event.confidence, 0) / events.length;
}
