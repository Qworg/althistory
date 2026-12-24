/**
 * Date, sentence and named-party patterns shared by the text and Wikipedia
 * extractors.
 *
 * This is deliberately pattern-based and offline (spec Req 9.1). It recognises
 * ISO dates, `Month D, YYYY`, `D Month YYYY` (ordinals too), `Month YYYY`,
 * years with BC/BCE/AD/CE (`44 BC`, `AD 14`), a bare year after a temporal
 * word ("in 1862", "in 878"), a range as one date at its start ("218\u2013201
 * BC", "1\u20133 July 1863") and a decade ("the 1840s"). Every date is checked
 * by `@althistory/calendar`; one that does not exist ("31 February 1900") is
 * reported, never changed. Dates in an invented world's notation are found by
 * {@link findWorldDates}.
 *
 * A wrong date is worse than a missing one, so the rules for short and bare
 * years are blunt: see {@link standsAsYear} and {@link datesReader}.
 *
 * Who acted on whom is a guess from the sentence's shape ({@link guessParties}):
 * where it is not plain, the actor or target is left empty.
 */

import { type WorldCalendarSet, isoOfAxisTime, parseIsoInstant, parseWorldText } from '@althistory/calendar';

export type DatePrecision = 'day' | 'month' | 'year';

export interface DateMatch {
  raw: string;
  index: number;
  /** ISO-8601 timestamp. Missing day/month components default to 01. */
  iso: string;
  precision: DatePrecision;
  /** A range (dated at its start) or a part of a year: its words stay in the description. */
  range?: boolean;
  /** A year of one to three digits written with no BC or AD: the era it was read with. */
  eraAssumed?: 'BC' | 'AD';
  /** "Before 1066", "until 14 May 1940": a limit the text gives, not the date of what happened. */
  bound?: true;
}

/** Words that make the date after them a limit. */
const BOUND_BEFORE =
  /(?<![\p{L}])(?:before|after|until|till|since)\s+(?:(?:about|around|circa|c\.|the|early|late|mid|AD|A\.D\.)[\s-]+)*$/iu;

/** A sentence longer than this is not read: it is no sentence, and the patterns are not made for it. */
export const MAX_SENTENCE_LENGTH = 2000;

const MONTHS: Record<string, number> = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  sept: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const MONTH_NAME = Object.keys(MONTHS)
  .sort((a, b) => b.length - a.length)
  .join('|');

function pad2(value: number): string {
  return value.toString().padStart(2, '0');
}

/** An astronomical year (0 is 1 BCE) as ISO 8601 writes it. */
function isoYear(year: number): string {
  if (year >= 0 && year <= 9999) return String(year).padStart(4, '0');
  return `${year < 0 ? '-' : '+'}${String(Math.abs(year)).padStart(6, '0')}`;
}

const ERA = '(BCE|BC|B\\.C\\.E\\.|B\\.C\\.|CE|AD|C\\.E\\.|A\\.D\\.)';
const ERA_END = '(?![A-Za-z])';
const YEAR = '(\\d{1,3}(?:,\\d{3}){1,3}|\\d{1,6})';
/** The second year of "446/5": the date is the first. */
const SLASH = '(?:/\\d{1,4})?';
/** A year on its own is never read right after "/", "." or a digit ("446/5", "1.5", "14,000"). */
const NOT_INSIDE = '(?<![\\d/]|\\d[.,]|[\\s(]\\.)';
/** An optional "AD" before a year, the year, and an optional era after it. */
const ERA_YEAR = `(?:(?:AD|A\\.D\\.)\\s*)?${YEAR}${SLASH}(?:\\s*${ERA}${ERA_END})?`;

/** The astronomical year a number and its era name, or null when a bare number is too short to be a year. */
function yearOf(digits: string, era: string | undefined, anno: boolean): number | null {
  const value = Number(digits.replace(/,/g, ''));
  if (value === 0) return null;
  if (era && /^B/.test(era)) return 1 - value;
  if (era || anno) return value;
  return digits.length === 3 || digits.length === 4 ? value : null;
}

interface RawMatch {
  raw: string;
  index: number;
  /** Null for a date written in full that does not exist ("31 February 1900"). */
  iso: string | null;
  precision: DatePrecision;
  /** Higher wins when two matches overlap. */
  rank: number;
  range: boolean;
  /** A year of one to three digits with no era. */
  short: boolean;
  /** A range that could not be read whole: it gives no date, and neither does anything in it. */
  dead?: boolean;
}

/** Nouns a number counts: "1500 ships" is no year. */
const COUNT_NOUNS =
  'men|women|soldiers|troops|knights|archers|cavalry|infantry|ships|vessels|galleys|people|persons|horses|guns|miles|km|kilometres|kilometers|metres|meters|feet|yards|acres|tons|tonnes|pounds|dollars|francs|votes|years|days|months|weeks|hours|casualties|dead|prisoners|inhabitants';

/**
 * Small words that may follow a year, and are never what a number counts. A
 * year of three or four digits may also be followed by "in" or "of"; "by 537
 * in 2000" is why a shorter one may not.
 */
const AFTER_YEAR_WORDS =
  'the|an?(?!\\s+(?:day|week|month|year|head|man|piece)(?![\\p{L}]))|he|she|they|it|his|her|their|its|this|these|when|while|where|which|at|on|by|with|for|to|as|near|from|under|after|before|until|since|during|but|however|meanwhile|alone|also|then|and(?=\\s+(?:the|a|an|he|she|they|his|her|their|was|in)(?![\\p{L}]))';
const LONG_ONLY_WORDS =
  'in|of(?!\\s+(?:them|these|those|the|which|whom)(?![\\p{L}]))|that|against|into|through|via|onwards?|among|over|between|throughout|within|without|upon|following|despite|because|although|though|and|or|not';
/** A verb or auxiliary. "were" and "are" are not here: they follow a count, not a year. */
const VERBS =
  'found|said|told|showed|put|ran|grew|knew|stood|paid|cut|suggests|contains|shows|says|notes|was|is|had|has|did|would|will|could|might|saw|took|fell|won|lost|began|led|sent|made|became|met|rose|held|fought|beat|drove|broke|brought|built|came|drew|fled|gave|went|left|sold|set|spoke|swore|wrote|struck|sank|slew|rode|sought|overthrew|withdrew|laid|brought|\\p{Ll}+ly|\\p{Ll}+ed';
/** A word that reads as a plural: what a number would be counting. */
const PLURAL =
  '(?:\\p{Ll}*men(?![\\p{L}])|people|children|troops|cavalry|infantry|(?!(?:was|is|has|does|its|his|as|this|across|towards|besides|perhaps|always|sometimes|thus)(?![\\p{L}]))\\p{Ll}{2,}[^s\\P{L}]s(?![\\p{L}])(?!\\s+(?:(?:the|a|an|as|his|her|their)(?![\\p{L}])|\\p{Lu})))';
const PUNCTUATION_AFTER =
  '\\s*$|\\s*[.;:!?)\\]"\\u201d\'\\u2019(\\u2013\\u2014](?!\\d)|\\s*-(?!\\s*\\d)|\\s*,(?!\\s*\\d)';
const AFTER_SHORT_YEAR = new RegExp(`^(?:${PUNCTUATION_AFTER}|\\s+(?:${AFTER_YEAR_WORDS})(?![\\p{L}]))`, 'u');
const AFTER_LONG_YEAR = new RegExp(
  // "By 1973, 59 percent": a space after the comma, so no thousands group.
  `^(?:${PUNCTUATION_AFTER}|\\s*,\\s+(?=\\d)|\\s+(?:${AFTER_YEAR_WORDS}|${LONG_ONLY_WORDS})(?![\\p{L}]))`,
  'u'
);
/** A verb, unless what it describes is counted ("1500 armed men"). */
const VERB_AFTER_YEAR = new RegExp(`^\\s+(?:${VERBS})(?![\\p{L}])(?!\\s+${PLURAL})`, 'u');
/** A name ("In 451 Attila invaded"), with no plural after it ("500 Greek ships"). */
const NAME_AFTER_YEAR = new RegExp(`^\\s+(\\p{Lu}[\\p{L}'\\u2019]*)(?![\\p{L}])(?!\\s+${PLURAL})`, 'u');

/**
 * Whether the number ending at `end` can be a year, from what follows it:
 * punctuation, the end, a small word, a verb, or a name with no plural after
 * it. Anything else may be what the number counts, so it is no year. A year
 * that ends a date written in full (`full`) may also be followed by "in".
 */
function standsAsYear(text: string, end: number, short: boolean, full = false): boolean {
  let rest = text.slice(end, end + 80);
  // "from 160 to 300 men": what follows the whole span decides.
  for (let i = 0; i < 3; i += 1) {
    // "in 1700 to 400 million" is no span of years.
    const link =
      /^\s*(?:(?:to|and|or)(?![\p{L}])|[\u2013\u2014-])\s*\d{1,6}(?![\d]|[.,]\d|\s*(?:%|percent|hundred|thousand|million|billion))/u.exec(
        rest
      );
    if (!link) break;
    rest = rest.slice(link[0].length);
  }
  if (/^[,.]\d/.test(rest)) return false;
  if (new RegExp(`^\\s+(?:${COUNT_NOUNS})(?![\\p{L}])`, 'iu').test(rest)) return false;
  if ((short && !full ? AFTER_SHORT_YEAR : AFTER_LONG_YEAR).test(rest) || VERB_AFTER_YEAR.test(rest)) return true;
  const name = NAME_AFTER_YEAR.exec(rest)?.[1];
  if (name === undefined || /men$/.test(name)) return false;
  // A year of one to three digits takes no adjective or plural for a name.
  return !short || !(/(?:s|ese|ish|ian)$/.test(name) || NATIONALITIES.has(name) || ENTITY_STOPWORDS.has(name));
}

/** Whether a number is followed by a noun it counts ("May 1500 men"). */
function isCounted(text: string, end: number): boolean {
  return new RegExp(`^\\s+(?:${COUNT_NOUNS})(?![\\p{L}])`, 'iu').test(text.slice(end, end + 40));
}

/** The first four-digit number of `text` that can be a year on its own ("Waterloo, 1815", never "1500 ships"). */
export function firstBareYear(text: string): string | null {
  for (const match of text.matchAll(/(?<![\d,./])(?:1\d{3}|20\d{2})(?![\d])/g)) {
    if (!isCounted(text, match.index + match[0].length)) return match[0];
  }
  return null;
}

/** Words that may stand before the end of a range: "to probably the late summer of 404 BC". */
const QUALIFIER =
  '(?:(?:c\\.|ca\\.|circa|about|around|probably|possibly|perhaps|roughly|approximately|sometime|between|in|the|early|late|mid|end of|start of|year|spring|summer|autumn|winter|of)(?![A-Za-z])[ -]*){0,4}';
const SEPARATOR = /(?:\s*[\u2013\u2014]\s*|\s*-\s*|\s+(?:to|until|till|through|and|or|&)\s+)/g;
const MONTH_WORD = `(?:${MONTH_NAME})(?![A-Za-z])\\.?`;
const ANNO = '(?<anno>(?:AD|A\\.D\\.)\\s*)?';
const ERA_AFTER = `(?:\\s*(?<era>BCE|BC|B\\.C\\.E\\.|B\\.C\\.|CE|AD|C\\.E\\.|A\\.D\\.)(?![A-Za-z]))?`;
const A_DAY = '(?<day>\\d{1,2})(?:st|nd|rd|th)?';
const A_MONTH = `(?<month>${MONTH_WORD})`;
const A_YEAR = `${ANNO}(?<year>\\d{1,3}(?:,\\d{3}){1,3}|\\d{1,4})(?!\\d)${SLASH}${ERA_AFTER}`;
/** Every shape a date at either end of a range takes, the fullest first. */
const DATE_SHAPES = [
  `(?<iyear>\\d{4})-(?<imonth>\\d{2})-(?<iday>\\d{2})`,
  `${A_DAY}\\s+(?:of\\s+)?${A_MONTH}(?:,?\\s+${A_YEAR})?`,
  `${A_MONTH}\\s+${A_DAY}(?![\\d])(?:,?\\s+${A_YEAR})?`,
  `${A_MONTH}(?:\\s+(?:of\\s+)?${A_YEAR})?`,
  A_YEAR,
];
// A day on its own is tried before a year on its own ("1\u20133 July").
const START_SHAPES = [...DATE_SHAPES.slice(0, -1), A_DAY, A_YEAR].map(
  (shape) => new RegExp(`(?<![\\p{L}\\d/]|\\d[.,])${shape}$`, 'iu')
);
// "July 1\u20133, 1863" ends with a day and the year.
const END_SHAPES = [`${A_DAY},\\s+${A_YEAR}`, ...DATE_SHAPES].map(
  (shape) => new RegExp(`^${QUALIFIER}(?:${shape})(?![\\p{L}\\d])`, 'iu')
);

interface EndOfRange {
  raw: string;
  index: number;
  day?: number;
  month?: number;
  digits?: string;
  era?: string;
  anno: boolean;
}

function readEnd(m: RegExpExecArray): EndOfRange | null {
  const g = m.groups!;
  const name = g.month?.replace('.', '');
  // "may" and "march" are words unless written as month names are.
  if (name && !/^\p{Lu}/u.test(name)) return null;
  const month = g.imonth ? Number(g.imonth) : name ? MONTHS[name.toLowerCase()] : undefined;
  const day = g.iday ?? g.day;
  return {
    raw: m[0],
    index: m.index,
    day: day === undefined ? undefined : Number(day),
    month,
    digits: g.iyear ?? g.year,
    // An era only as eras are written.
    era: g.era && g.era === g.era.toUpperCase() ? g.era : undefined,
    anno: g.anno !== undefined,
  };
}

/**
 * "4 April 431 \u2013 25 April 404 BC", "c. 300 to c. 250 BC", "1\u20133 July 1863":
 * each a date, a dash, "to", "and" or "until", and a date. The range is dated
 * at its start, which takes the era, month and year it does not write from the
 * end. One that cannot be read so gives no date at all. Two bare numbers with
 * no era or month are left to the rules for bare years.
 */
function rangesIn(text: string): RawMatch[] {
  const found: RawMatch[] = [];
  for (const separator of text.matchAll(SEPARATOR)) {
    const after = separator.index + separator[0].length;
    const right = text.slice(after, after + 80);
    let end: EndOfRange | null = null;
    for (const shape of END_SHAPES) {
      const m = shape.exec(right);
      end = m ? readEnd(m) : null;
      if (end?.digits !== undefined) break;
    }
    if (!end || end.digits === undefined) continue;
    // "between 183 and 181 BC": the first of the two takes the era written after the second.
    if (end.era === undefined && !end.anno && end.month === undefined) {
      const later = /^\s*(?:and|or|to|-|\u2013)\s*\d{1,4}\s*(BCE|BC|B\.C\.E\.|B\.C\.)(?![A-Za-z])/.exec(
        right.slice(end.raw.length)
      );
      if (later) {
        end.era = later[1];
        end.raw += later[0];
      }
    }

    const from = Math.max(0, separator.index - 60);
    const left = text.slice(from, separator.index);
    let start: EndOfRange | null = null;
    for (const shape of START_SHAPES) {
      const m = shape.exec(left);
      start = m ? readEnd(m) : null;
      // A day is one only before a date with a month.
      if (start && start.digits === undefined && start.month === undefined && end.month === undefined) start = null;
      if (start) break;
    }
    if (!start) continue;
    // "July 1\u20133, 1863": the end is a day of the start's month.
    if (end.day !== undefined && end.month === undefined) {
      if (start.month === undefined || start.day === undefined) continue;
      end.month = start.month;
    }

    const era = start.era ?? (start.anno ? 'AD' : (end.era ?? (end.anno ? 'AD' : undefined)));
    const hasEra = era !== undefined;
    const fullYears = (start.digits?.length ?? 0) >= 3 && end.digits.length === 4;
    // Without an era or a month these are two numbers: the bare-year rules read them.
    if (!hasEra && end.month === undefined && !(start.month !== undefined && fullYears)) continue;

    const endYear = yearOf(end.digits, end.era, end.anno);
    const raw = text.slice(from + start.index, after + end.raw.length);
    const index = from + start.index;
    const dead: RawMatch = { raw, index, iso: null, precision: 'year', rank: 6, range: true, short: false, dead: true };
    if (endYear === null) {
      // "May 12 and 13 men": the second is no year, so there is no range.
      if (end.month !== undefined && start.digits !== undefined) found.push(dead);
      continue;
    }

    const startMonth = start.month ?? (start.day !== undefined ? end.month : undefined);
    let year: number | null;
    if (start.digits !== undefined) {
      year = yearOf(start.digits, era, start.anno);
    } else {
      // 20 December \u2013 3 January 1942 began the year before.
      year = (startMonth ?? 1) > (end.month ?? 12) ? endYear - 1 : endYear;
    }
    const short =
      !hasEra && (start.digits ?? end.digits).replace(/,/g, '').length < 4 && (start.digits ?? end.digits).length === 3;
    const position = (y: number, month = 1, day = 1): number => y * 10_000 + month * 100 + day;
    // A start after its end is a misreading: "58 to 14 AD", "5 and 44 BC".
    if (year === null || position(year, startMonth, start.day) > position(endYear, end.month ?? 12, end.day ?? 31)) {
      found.push(dead);
      continue;
    }
    if (short && !standsAsYear(text, after + end.raw.length, true, true)) {
      found.push(dead);
      continue;
    }
    const iso = `${isoYear(year)}-${pad2(startMonth ?? 1)}-${pad2(start.day ?? 1)}T00:00:00Z`;
    found.push({
      raw,
      index,
      iso: parseIsoInstant(iso) ? iso : null,
      precision: start.day !== undefined ? 'day' : startMonth !== undefined ? 'month' : 'year',
      rank: 5,
      range: true,
      short,
    });
  }
  return found;
}

/** Every date in `text`, eras not yet settled, and without overlapping matches. */
function matchDates(text: string): RawMatch[] {
  const matches: RawMatch[] = [];
  const month = (name: string): number => MONTHS[name.toLowerCase()]!;
  const anno = (raw: string): boolean => /\b(?:AD|A\.D\.)\s*\d/.test(raw);
  /** An era only as eras are written: "bc" and "ce" are words or slips. */
  const eraOf = (era: string | undefined): string | undefined => (era && era === era.toUpperCase() ? era : undefined);

  const push = (
    raw: string,
    index: number,
    year: number | null,
    monthNumber: number,
    day: number,
    precision: DatePrecision,
    rank: number,
    extra: { range?: boolean; short?: boolean } = {}
  ): void => {
    if (year === null) return;
    const iso = `${isoYear(year)}-${pad2(monthNumber)}-${pad2(day)}T00:00:00Z`;
    matches.push({
      raw,
      index,
      iso: parseIsoInstant(iso) ? iso : null,
      precision,
      rank,
      range: extra.range === true,
      short: extra.short === true,
    });
  };
  const each = (source: string, flags: string, use: (m: RegExpExecArray) => void): void => {
    const pattern = new RegExp(source, `g${flags}`);
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(text)) !== null) use(m);
  };

  /** A date that ends with its year and perhaps an era: "July 1, 1863", "3 May 300 BC". */
  const dated = (
    m: RegExpExecArray,
    digits: string,
    era: string | undefined,
    monthNumber: number,
    day: number,
    precision: DatePrecision,
    rank: number,
    range = false
  ): void => {
    const named = eraOf(era);
    const isShort = !named && !anno(m[0]) && digits.length === 3;
    const end = m.index + m[0].length;
    // "On January 5, 300 soldiers attacked" is no date of the year 300.
    if (isShort && !standsAsYear(text, end, true, true)) return;
    if (!named && !anno(m[0]) && isCounted(text, end)) return;
    push(m[0], m.index, yearOf(digits, named, anno(m[0])), monthNumber, day, precision, rank, {
      range,
      short: isShort,
    });
  };

  const ORD = '(?:st|nd|rd|th)?';
  const M = `(${MONTH_NAME})\\b\\.?`;
  const D = `\\b(\\d{1,2})${ORD}`;
  const capital = (name: string): boolean => /^\p{Lu}/u.test(name);

  // Ranges, read whole and dated at their start.
  for (const range of rangesIn(text)) matches.push(range);
  // AD 14\u201337
  each(
    `\\b(?:AD|A\\.D\\.)\\s*(\\d{1,4})(?:\\s*[\\u2013\\u2014-]\\s*|\\s+(?:to|until|till|or)\\s+)(\\d{1,4})\\b`,
    '',
    (m) => push(m[0], m.index, yearOf(m[1]!, 'AD', true), 1, 1, 'year', 4, { range: true })
  );

  each('\\b(\\d{4})-(\\d{2})-(\\d{2})\\b', '', (m) =>
    push(m[0], m.index, Number(m[1]), Number(m[2]), Number(m[3]), 'day', 3)
  );
  // Month D, Y
  each(`\\b${M}\\s+(\\d{1,2})${ORD},?\\s+${ERA_YEAR}(?![\\d,]*\\d)`, 'iu', (m) =>
    dated(m, m[3]!, m[4], month(m[1]!), Number(m[2]), 'day', 3)
  );
  // D Month Y
  each(`${D}\\s+(?:of\\s+)?${M},?\\s+${ERA_YEAR}`, 'iu', (m) =>
    dated(m, m[3]!, m[4], month(m[2]!), Number(m[1]), 'day', 3)
  );
  // Month Y
  each(`\\b${M}\\s+(?:of\\s+)?${ERA_YEAR}`, 'iu', (m) => {
    // "may 500 men" is not May of the year 500.
    if (!eraOf(m[3]) && m[2]!.length < 4 && !capital(m[1]!)) return;
    dated(m, m[2]!, m[3], month(m[1]!), 1, 'month', 2);
  });
  // 44 BC, 1872 AD, 446/5 BC
  each(`${NOT_INSIDE}\\b${YEAR}${SLASH}\\s*${ERA}${ERA_END}`, '', (m) =>
    push(m[0], m.index, yearOf(m[1]!, m[2], false), 1, 1, 'year', 1)
  );
  // AD 14
  each(`\\b(?:AD|A\\.D\\.)\\s*(\\d{1,4})\\b`, '', (m) =>
    push(m[0], m.index, yearOf(m[1]!, 'AD', true), 1, 1, 'year', 1)
  );

  const NO_ERA = '(?!\\s*(?:AD|CE|BC|BCE|A\\.D\\.|B\\.C\\.)(?![A-Za-z]))';
  /** A year with no era, after words that make it one. */
  const bare = (m: RegExpExecArray, year: string, range = false): void => {
    const index = m.index + m[0].indexOf(year);
    const short = year.length === 3;
    const end = m.index + m[0].length;
    if (!standsAsYear(text, end, short)) return;
    push(range ? m[0] : year, range ? m.index : index, Number(year), 1, 1, 'year', range ? 3 : 1, { range, short });
  };
  // "1219\u20131221" and "between 1914 and 1918" are read as their start.
  each(
    `(?:\\(|\\b[Ii]n\\s|\\b[Ff]rom\\s|\\b[Dd]uring\\s|^|,\\s)(1\\d{3}|20\\d{2})(?:\\s*[\\u2013\\u2014-]\\s*|\\s+to\\s+)(?:\\d{4}|\\d{2})(?![\\d-])${NO_ERA}`,
    '',
    (m) => bare(m, m[1]!, true)
  );
  each(`\\b[Bb]etween\\s+([1-9]\\d{2}|1\\d{3}|20\\d{2})\\s+and\\s+(?:\\d{3,4})(?![\\d,]*\\d)${NO_ERA}`, '', (m) => {
    // "between 1200 and 1500 were captured" counts them.
    if (!/^\s+(?:were|are)(?![A-Za-z])/.test(text.slice(m.index + m[0].length))) bare(m, m[1]!, true);
  });
  // A bare year after a temporal word: "In 1862 Parliament repealed\u2026",
  // "\u2026was founded in 1852." Without one a number is too often a count or
  // an address to read as a year. "Before" and "after" are not among them:
  // they name a year the event was not in.
  each(
    `\\b(?:[Ii]n|[Bb]y|[Dd]uring|[Ss]ince|[Uu]ntil|[Ff]rom|[Cc]irca|c\\.|[Tt]he year)\\s+(1\\d{3}|20\\d{2}|[1-9]\\d{2})\\b${SLASH}${NO_ERA}`,
    '',
    (m) => bare(m, m[1]!)
  );
  // "Around 1785 the looms arrived", never before a verb: "around 1500 died" counts.
  each(`\\b[Aa]round\\s+(1\\d{3}|20\\d{2}|[1-9]\\d{2})\\b${SLASH}${NO_ERA}`, '', (m) => {
    if (!VERB_AFTER_YEAR.test(text.slice(m.index + m[0].length))) bare(m, m[1]!);
  });
  // A named thing of a year: "the Factory Act of 1833".
  each(
    '\\b(?:Act|Treaty|Edict|Charter|Peace|Congress|Revolution|Uprising|War|Battle|Siege|Constitution) of (1\\d{3}|20\\d{2})\\b',
    '',
    (m) => bare(m, m[1]!)
  );
  each('\\b(?:[Tt]he|[Ee]arly|[Ll]ate|[Mm]id[- ])\\s*(1\\d{2}0|20\\d0)s\\b', '', (m) =>
    push(m[1]!, m.index + m[0].indexOf(m[1]!), Number(m[1]), 1, 1, 'year', 1)
  );

  // "early 1812", "mid-1812", "the winter of 1812": the year, the words kept.
  each(
    `\\b(?:(?:early|late|mid|middle of|start of|beginning of|end of|fall of|(?:spring|summer|autumn|winter)(?: of)?)[ -])(1\\d{3}|20\\d{2})\\b${NO_ERA}`,
    'i',
    (m) => {
      if (standsAsYear(text, m.index + m[0].length, false)) {
        push(m[0], m.index, Number(m[1]), 1, 1, 'year', 1, { range: true });
      }
    }
  );

  const accepted: RawMatch[] = [];
  matches.sort((a, b) => b.rank - a.rank || a.index - b.index || b.raw.length - a.raw.length);
  for (const match of matches) {
    const end = match.index + match.raw.length;
    const overlaps = accepted.some(
      (existing) => match.index < existing.index + existing.raw.length && existing.index < end
    );
    if (!overlaps) accepted.push(match);
  }
  return accepted.filter((match) => !match.dead).sort((a, b) => a.index - b.index);
}

export interface FoundDates {
  dates: DateMatch[];
  impossible: string[];
}

/** Text that counts years BC. */
const COUNTS_BC = /\d\s*(?:BCE|BC|B\.C\.E\.|B\.C\.)(?![A-Za-z])/;

/** Text that counts years AD as well. */
const COUNTS_AD = /(?:(?<![A-Za-z])(?:AD|A\.D\.)\s*\d|\d\s*(?:AD|CE|C\.E\.|A\.D\.)(?![A-Za-z]))/;

/**
 * The short bare years that cannot be BC: those of a run between two BC dates
 * that counts up ("In 117 Trajan died. In 122 Hadrian\u2026"), as AD years do.
 */
function countingUp(around: string): Set<number> {
  const up = new Set<number>();
  for (const run of around.split(/\d\s*(?:BCE|BC|B\.C\.E\.|B\.C\.)(?![A-Za-z])/)) {
    const years = [
      ...run.matchAll(/\b(?:[Ii]n|[Bb]y|[Dd]uring|[Ss]ince|[Uu]ntil|[Ff]rom|[Bb]efore|[Aa]fter)\s+([1-9]\d{2})\b/g),
    ].map((m) => Number(m[1]));
    const steps = years.slice(1).map((year, i) => Math.sign(year - years[i]!));
    const ups = steps.filter((step) => step > 0).length;
    if (ups > 0 && ups >= steps.filter((step) => step < 0).length) years.forEach((year) => up.add(year));
  }
  return up;
}

/** How far behind the last BC date a bare year may fall and still be taken as BC. */
const BC_SEQUENCE_YEARS = 50;

function astronomicalYear(iso: string): number {
  return Number(iso.slice(0, iso.indexOf('-', 1)));
}

/**
 * A reader for the sentences of one text, in order. A year of one to three
 * digits with no era is AD when the text nowhere counts BC. Where it does,
 * such a year is BC only when the text counts no year AD, the last date read
 * was BC, this one follows it (the same year or up to 50 years later) and the
 * years around it do not count up; otherwise it is no date.
 */
export function datesReader(source: string): (sentence: string) => FoundDates {
  // Wikitext writes "218&nbsp;BC" and "{{circa|218}} BC".
  const around = source
    .replace(/&nbsp;|\{\{\s*(?:nbsp|snd)\s*\}\}/gi, ' ')
    .replace(/\{\{\s*circa\s*\|\s*(\d+)\s*\}\}/gi, '$1')
    .replace(/\{\{\s*(?:BCE|BC)\s*\|\s*(\d+)\s*\}\}/gi, '$1 BC');
  const countsBC = COUNTS_BC.test(around);
  const countsAD = COUNTS_AD.test(around);
  const up = countsBC ? countingUp(around) : new Set<number>();
  let last: number | null = null;
  return (sentence) => {
    const dates: DateMatch[] = [];
    const impossible: string[] = [];
    if (sentence.length > MAX_SENTENCE_LENGTH) return { dates, impossible };
    for (const match of matchDates(sentence)) {
      if (match.iso === null) {
        impossible.push(match.raw);
        continue;
      }
      let iso = match.iso;
      let eraAssumed: 'BC' | 'AD' | undefined;
      if (match.short) {
        eraAssumed = 'AD';
        if (countsBC) {
          if (countsAD || up.has(astronomicalYear(iso)) || last === null || last > 0) continue;
          const before = 1 - last;
          const year = astronomicalYear(iso);
          if (year > before || before - year > BC_SEQUENCE_YEARS) continue;
          eraAssumed = 'BC';
          iso = `${isoYear(1 - year)}${iso.slice(iso.indexOf('-', 1))}`;
          if (!parseIsoInstant(iso)) continue;
        }
      }
      last = astronomicalYear(iso);
      dates.push({
        raw: match.raw,
        index: match.index,
        iso,
        precision: match.precision,
        ...(match.range ? { range: true } : {}),
        ...(eraAssumed ? { eraAssumed } : {}),
        ...(BOUND_BEFORE.test(sentence.slice(Math.max(0, match.index - 40), match.index))
          ? { bound: true as const }
          : {}),
      });
    }
    return { dates, impossible };
  };
}

/**
 * Every recognised date of one passage, without overlapping lower-precision
 * matches (the bare `1914` inside `28 June 1914`), and the full dates that do
 * not exist.
 */
export function findDates(text: string): FoundDates {
  return datesReader(text)(text);
}

/** The dates {@link findDates} recognises. */
export function extractDates(text: string): DateMatch[] {
  return findDates(text).dates;
}

/** How many words a date in a world's notation may run to. */
const MAX_WORLD_DATE_WORDS = 8;

/**
 * The dates a sentence writes in a world's notation ("Thaw 4, 312 AR"), read
 * by the calendar package: at each word, the longest run that is a date.
 */
export function findWorldDates(text: string, calendar: WorldCalendarSet): DateMatch[] {
  if (text.length > MAX_SENTENCE_LENGTH) return [];
  const words = [...text.matchAll(/\S+/g)];
  const found: DateMatch[] = [];
  for (let i = 0; i < words.length; i += 1) {
    for (let length = Math.min(MAX_WORLD_DATE_WORDS, words.length - i); length > 0; length -= 1) {
      const last = words[i + length - 1]!;
      const run = text.slice(words[i]!.index, last.index! + last[0].length);
      const candidate = run.replace(/^[("\u201c']+|[.,;:!?)"\u201d']+$/g, '');
      if (!/\d/.test(candidate)) continue;
      const read = parseWorldText(calendar, candidate);
      if (!read.ok) continue;
      found.push({
        raw: candidate,
        index: text.indexOf(candidate, words[i]!.index),
        iso: isoOfAxisTime(read.position),
        precision: read.precision,
      });
      i += length - 1;
      break;
    }
  }
  return found;
}

/** Words that end in a full stop without ending a sentence. */
const ABBREVIATIONS = new Set(
  (
    'mr mrs ms dr gen col capt lt sgt maj adm st mt ft sir jr sr prof rev hon gov pres sen rep fr no vol pp ' +
    'vs etc approx ca cf c b d r fl jan feb mar apr jun jul aug sep sept oct nov dec'
  ).split(' ')
);

/** A sentence that so far is only "In 1492 A.D." or "On 4 May 44 B.C.". */
const OPENING_DATE =
  /^(?:In|On|By|From|Around|Circa|c\.)\s+(?:\d{1,2}\s+)?(?:\p{Lu}\p{Ll}+\.?\s+)?\d[\d,]*\s*(?:B\.C\.|B\.C\.E\.|A\.D\.|C\.E\.)$/u;

function endsMidSentence(left: string, length: number, right: string): boolean {
  // "In 44 B.C. Caesar\u2026": an opening date is not a sentence by itself.
  if (/(?:B\.C\.|B\.C\.E\.|A\.D\.|C\.E\.)$/.test(left) && length <= 48 && OPENING_DATE.test(left)) return true;
  if (/(?:\bA\.D\.|\bAD)$/.test(left)) return /^\d/.test(right);
  if (/\bB\.C\.(?:E\.)?$/.test(left) || /\bC\.E\.$/.test(left)) return false;
  const last = /(\p{L}+)\.$/u.exec(left)?.[1];
  if (!last) return false;
  // An initial ("U. S. Grant"), or a known abbreviation ("Sept. 4").
  return (last.length === 1 && /\p{Lu}/u.test(last)) || ABBREVIATIONS.has(last.toLowerCase());
}

/** Split prose into sentences on terminal punctuation and blank lines, keeping abbreviations whole. */
export function splitSentences(text: string): string[] {
  const sentences: string[] = [];
  for (const paragraph of text.split(/\n\s*\n/)) {
    // The sentence so far, in pieces: only its end is ever read, so a long one
    // (a run of initials) is not rebuilt at every full stop.
    let held: string[] = [];
    let tail = '';
    let length = 0;
    for (const piece of paragraph.split(/(?<=[.!?]["\u201d')\]]?)\s+/)) {
      const part = piece.trim();
      if (!part) continue;
      if (held.length > 0 && !endsMidSentence(tail, length, part)) {
        sentences.push(held.join(' '));
        held = [];
        length = 0;
        tail = '';
      }
      held.push(part);
      length += part.length + 1;
      // Short enough to keep whole while the sentence is, which OPENING_DATE needs.
      tail = (tail ? `${tail} ${part.slice(-64)}` : part.slice(-64)).slice(-64);
    }
    if (held.length > 0) sentences.push(held.join(' '));
  }
  return sentences;
}

/**
 * The sentence without a leading date clause: "On 14 February 1870, the
 * clerks struck" becomes "The clerks struck". The event already carries the
 * date as its timestamp; repeated at the head of the description it pushes the
 * part that says what happened out of every truncated label. Only a date set
 * off by a comma is removed: without one ("In the 1840s the\u2026", "In 1492
 * A.D. Columbus") the sentence stays as written.
 */
export function stripLeadingDate(sentence: string, rawDate: string): string {
  const escaped = rawDate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lead = new RegExp(
    `^(?:(?:on|in|by|during|from|around|about|circa|c\\.|early|late|mid)(?:\\s+|-))?(?:the\\s+)?${escaped}\\s*,\\s*(?=[A-Za-z])`,
    'i'
  );
  const match = sentence.match(lead);
  if (!match) return sentence;
  const rest = sentence.slice(match[0].length).trim();
  if (rest.length < 12) return sentence;
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

// Words that begin a sentence or are too generic to be an actor.
const ENTITY_STOPWORDS = new Set([
  'The',
  'A',
  'An',
  'In',
  'On',
  'At',
  'By',
  'During',
  'After',
  'Before',
  'From',
  'To',
  'For',
  'With',
  'And',
  'But',
  'It',
  'He',
  'She',
  'They',
  'This',
  'That',
  'These',
  'Those',
  'His',
  'Her',
  'Their',
  'Its',
  'When',
  'Then',
  'However',
  'Meanwhile',
  'Later',
  'Following',
  'World',
  'Also',
  'As',
  'Of',
  'There',
  'Here',
  'About',
  'Around',
  'Since',
  'Until',
  'Many',
  'Some',
  'Several',
  'Both',
  'Each',
  'Another',
  'All',
  'No',
  'One',
  'Two',
  'Three',
  'Four',
  'Five',
  'Six',
  'Seven',
  'Eight',
  'Nine',
  'Ten',
  'Eleven',
  'Twelve',
  'Hundreds',
  'Thousands',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
  'Although',
  'While',
  'Because',
  'If',
  'So',
  'Yet',
  'Soon',
  'Eventually',
  'Finally',
  'Initially',
  'Today',
  'Nevertheless',
  'Thus',
  'Hence',
  'Within',
  'Under',
  'Over',
  'Upon',
  'Through',
  'Without',
  'Despite',
  'Amid',
  'Among',
]);

// Month names are recognised as dates, not entities, when they stand alone.
const MONTH_WORDS = new Set([
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
]);

/**
 * How much less to trust a pattern match because of the sentence's shape,
 * not its date: a pipe-delimited table row ("Zuse Z3 | May 1941 | Binary"),
 * a fragment too short to state an event, or a target that begins with a
 * function word ("of May") are what the patterns get wrong. Reviewers sort
 * and preselect by confidence, so these must not tie with real sentences.
 */
export function shapePenalty(sentence: string, target: string): number {
  let penalty = 0;
  if ((sentence.match(/\|/g) ?? []).length >= 2) penalty += 0.4;
  const words = sentence.trim().split(/\s+/).filter(Boolean);
  if (words.length < 5) penalty += 0.2;
  if (/^(?:of|in|on|at|by|to|for|from|the|a|an)\b/i.test(target.trim())) penalty += 0.2;
  return penalty;
}

/** A confidence lowered by the sentence's shape (see shapePenalty), never below 0.1. */
export function shapedConfidence(confidence: number, sentence: string, target: string): number {
  return Math.max(0.1, Number((confidence - shapePenalty(sentence, target)).toFixed(2)));
}

const NATIONALITIES = new Set(
  (
    'American Arab Austrian British Byzantine Chinese Danish Dutch Egyptian English French German Greek Indian ' +
    'Italian Japanese Mongol Norman Ottoman Persian Polish Portuguese Prussian Roman Russian Scottish Spanish Swedish Turkish'
  ).split(' ')
);

/** One capitalised word of a name, or a regnal number ("Louis XVI"). */
const NAME_WORD = "(?:\\p{Lu}[\\p{Ll}]+(?:\\p{Lu}\\p{Ll}+|-\\p{Lu}\\p{Ll}+)*(?:['\\u2019]s?)?(?![\\p{L}]))";
const NAME = `(?<![\\p{L}])${NAME_WORD}(?:\\s+(?:(?:of|the|de|von|van)\\s+)?(?:${NAME_WORD}|[IVX]+\\b))*`;

interface Named {
  value: string;
  start: number;
  end: number;
  possessive: boolean;
}

function namesIn(text: string): Named[] {
  const names: Named[] = [];
  for (const m of text.matchAll(new RegExp(NAME, 'gu'))) {
    // A leading sentence word can be captured as part of the phrase
    // ("The Treaty of Paris"); drop leading stopwords rather than the whole.
    const words = m[0].split(/\s+/);
    let start = m.index!;
    while (words.length > 0 && ENTITY_STOPWORDS.has(words[0]!)) {
      start += words.shift()!.length;
      while (/\s/.test(text[start] ?? '')) start += 1;
    }
    let value = words.join(' ').replace(/['\u2019]$/, '');
    const possessive = /['\u2019]s?$/.test(words[words.length - 1] ?? '');
    // A lone possessive names its owner: "Babbage's" is Babbage.
    if (words.length === 1) value = value.replace(/['\u2019]s$/, '');
    if (value.length < 3) continue;
    // "French armies" names no party: a lone nationality is an adjective.
    if (words.length === 1 && NATIONALITIES.has(value)) continue;
    if (MONTH_WORDS.has(value.toLowerCase())) continue;
    // "New engineered roads": a lone "New" is half a name.
    if (value === 'New') continue;
    names.push({ value, start, end: m.index! + m[0].length, possessive });
  }
  return names;
}

/**
 * Very small proper-noun detector: runs of capitalised words, optionally
 * joined by `of`. Not a real NER model, and it does not resolve coreference.
 * A possessive stays part of a name ("Clerks' Union", "Lloyd's Register").
 */
export function extractCapitalizedEntities(text: string): string[] {
  return [...new Set(namesIn(text).map((name) => name.value))];
}

const IRREGULAR_PAST =
  'took|fell|won|lost|began|led|sent|made|became|met|rose|held|fought|beat|drove|broke|brought|built|bought|caught|chose|came|drew|fled|gave|got|went|grew|knew|left|put|ran|saw|sold|set|shot|spoke|stood|swore|threw|told|wrote|struck|sank|slew|rode|sought|overthrew|withdrew|laid|paid|burnt|cut|split';
const PARTICIPLE =
  '\\p{Ll}+ed|taken|born|slain|fought|sold|given|beaten|overthrown|held|made|won|built|sent|shot|driven|chosen|broken|drawn|thrown|laid|put|set|struck|sunk|known';
const BE = '(?:was|were|is|are|been|being|became|got)';
const ADVERB = '(?:(?:\\p{Ll}+ly|also|then|later|soon|finally)\\s+)?';
const VERB = new RegExp(
  `^(?:,[^,]*,)?\\s+${ADVERB}(?:${BE}|has|had|have|did|will|would|\\p{Ll}+ed|${IRREGULAR_PAST}|dies|wins|takes)(?!\\p{L})`,
  'u'
);
const PASSIVE = new RegExp(
  `^(?:,[^,]*,)?\\s+(?:(?:has|had|have)\\s+)?${ADVERB}${BE}\\s+${ADVERB}(${PARTICIPLE})(?!\\p{L})`,
  'u'
);

/** The sentence without brackets and without an opening "In 1066," or "Meanwhile,". */
function mainClause(sentence: string): string {
  let text = sentence
    .replace(/\([^()]*\)/g, '')
    .replace(/\s+/g, ' ')
    .replace(/ ,/g, ',')
    .trim();
  const lead =
    /^(?:(?:On|In|By|During|After|Before|Around|From|Since|Until|Later|Then|However|Meanwhile|Also|Eventually|Finally|Soon|Thus)\b|\d)[^,]{0,60},\s*/;
  for (let i = 0; i < 3 && lead.test(text); i += 1) text = text.replace(lead, '');
  // "In 1862 Parliament repealed\u2026", with no comma after the date.
  return text.replace(/^(?:In|By|During|Around)\s+(?:\p{Lu}\p{Ll}+\s+)?\d{3,4}\s+/u, '');
}

export interface Parties {
  /** Who acted; empty when the sentence does not plainly say. */
  actor: string;
  /** Whom or what it was done to; empty when not plain. */
  target: string;
  /** The sentence is passive or otherwise turned round, so the reading is less sure. */
  turned: boolean;
  /**
   * Plain enough to preselect: the target comes straight after the verb (or the
   * actor straight after "by"), and the two are not one party under two names.
   */
  sure: boolean;
}

/** Words two names may share without being one party ("King of France", "King of Spain"). */
const TITLE_WORDS = new Set(['the', 'of', 'king', 'queen', 'pope', 'emperor', 'president', 'saint', 'sir', 'lord']);

/** One party under two names, or nearly: they share a word ("Apollo", "Project Apollo"). */
export function sameParty(first: string, second: string): boolean {
  const words = (name: string): string[] =>
    name
      .toLowerCase()
      .split(/[^\p{L}]+/u)
      .filter((word) => word.length > 2 && !TITLE_WORDS.has(word));
  const other = words(second);
  return words(first).some((word) => other.includes(word));
}

/** A verb with its object to follow: "founded the\u2026", "had conquered\u2026". */
const DIRECT = new RegExp(
  `^(?:,[^,]*,)?\\s+(?:(?:has|had|have)\\s+)?${ADVERB}(?:\\p{Ll}+ed|${IRREGULAR_PAST})\\s+(?:(?:the|a|an)\\s+)?$`,
  'u'
);
/** What may follow a name that is the whole object, not a part of one ("Carthaginian military activity"). */
const AFTER_OBJECT =
  /^(?:\s*$|\s*[.,;:!?]|\s+(?:in|on|at|to|with|from|for|and|by|as|near|during|after|before|when|where|while|which|who)(?![\p{L}]))/u;

/**
 * Who acted on whom, read from the sentence's shape. The actor is a name that
 * opens the main clause and is followed by a verb, or in a passive sentence
 * the name after "by"; the target is what a passive sentence opens with, or
 * the first other name after the verb that is not merely where it happened.
 * Anything else is left empty rather than guessed.
 */
export function guessParties(sentence: string): Parties {
  const clause = mainClause(sentence);
  const names = namesIn(clause);
  let subject: Named | undefined = names[0];
  const opening = subject ? clause.slice(0, subject.start).trim() : '';
  if (subject && (subject.possessive || !/^(?:(?:The|A|An|the)\s*)?$/.test(opening))) subject = undefined;
  let subjectValue = subject?.value ?? '';
  let subjectEnd = subject?.end ?? 0;
  // "Neil Armstrong and Buzz Aldrin landed": the two acted together.
  const second = names[1];
  if (subject && second && clause.slice(subject.end, second.start) === ' and ') {
    subjectValue = `${subject.value} and ${second.value}`;
    subjectEnd = second.end;
  }
  const rest = clause.slice(subjectEnd);
  if (subject && !VERB.test(rest)) subject = undefined;

  const isPlace = (name: Named): boolean =>
    /\b(?:in|at|near|on|from|of)\s+(?:the\s+)?$/.test(clause.slice(0, name.start));
  const nameAfter = (from: number): Named | undefined =>
    names.find((name) => name.start >= from && name.value !== subjectValue && !isPlace(name));

  if (subject) {
    // "Baghdad fell to Hulagu": the one it fell to acted.
    const fell = /^\s+fell\s+to\s+(?:the\s+)?/.exec(rest);
    const passive = PASSIVE.exec(rest);
    const whole = (name: Named): boolean => !name.possessive && AFTER_OBJECT.test(clause.slice(name.end));
    if (fell) {
      const victor = names.find((name) => name.start === subjectEnd + fell[0].length);
      const sure = victor !== undefined && whole(victor) && !sameParty(victor.value, subjectValue);
      return { actor: victor?.value ?? '', target: subjectValue, turned: true, sure };
    }
    if (passive && passive[1] !== 'born') {
      const by = names.find((name) => /\bby\s+(?:the\s+)?$/.test(clause.slice(subjectEnd, name.start)));
      // Sure only for "was captured by the Ottomans", the agent right at the participle.
      const sure =
        by !== undefined &&
        /^\s+by\s+(?:the\s+)?$/.test(clause.slice(subjectEnd + passive[0].length, by.start)) &&
        whole(by) &&
        !sameParty(by.value, subjectValue);
      return { actor: by?.value ?? '', target: subjectValue, turned: true, sure };
    }
    const object = nameAfter(subjectEnd);
    const sure =
      object !== undefined &&
      DIRECT.test(clause.slice(subjectEnd, object.start)) &&
      whole(object) &&
      !sameParty(subjectValue, object.value);
    return { actor: subjectValue, target: object?.value ?? '', turned: false, sure };
  }

  // No plain subject: "the king was deposed by Cromwell" still says who acted.
  const agent = new RegExp(`(?<!\\p{L})${BE}\\s+${ADVERB}(?:${PARTICIPLE})\\s+by\\s+(?:the\\s+)?(?=\\p{Lu})`, 'u').exec(
    clause
  );
  if (agent) {
    const by = names.find((name) => name.start === agent.index + agent[0].length);
    if (by) return { actor: by.value, target: '', turned: true, sure: false };
  }
  // Else only what the verb was done to can be read.
  const verb = new RegExp(`(?<!\\p{L})(?:\\p{Ll}+ed|${IRREGULAR_PAST})(?!\\p{L})`, 'u').exec(clause);
  const target = verb ? nameAfter(verb.index + verb[0].length) : undefined;
  return { actor: '', target: target?.value ?? '', turned: false, sure: false };
}
