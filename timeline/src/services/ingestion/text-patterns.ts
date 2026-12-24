/**
 * Date, sentence and named-party patterns shared by the text and Wikipedia
 * extractors.
 *
 * This is deliberately pattern-based and offline (spec Req 9.1). It recognises
 * ISO dates, `Month D, YYYY`, `D Month YYYY` (ordinals too), `Month YYYY`,
 * years with BC/BCE/AD/CE (`44 BC`, `AD 14`), a bare year after a temporal
 * word ("in 1862", "in 878"), a year range ("1219\u20131221", its start) and a
 * decade ("the 1840s"). Every date is checked by `@althistory/calendar`; one
 * that does not exist ("31 February 1900") is reported, never changed. Dates
 * in an invented world's notation are found by {@link findWorldDates}.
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
}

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
const YEAR = '(\\d{1,3}(?:,\\d{3})+|\\d{1,6})';
/** An optional "AD" before a year, the year, and an optional era after it. */
const ERA_YEAR = `(?:(?:AD|A\\.D\\.)\\s*)?${YEAR}(?:\\s*${ERA}${ERA_END})?`;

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
}

/** What may follow a short bare year: "in 878 at Edington", never "in 500 ships". */
const AFTER_SHORT_YEAR =
  '(?=\\s*(?:[,.;:)!?]|$)|\\s+(?:at|near|and|when|the|a|an|he|she|they|his|her|their|under|after|before)\\b|\\s+\\p{Lu})';

/**
 * Every recognised date, without overlapping lower-precision matches (the bare
 * `1914` inside `28 June 1914`), and the full dates that do not exist.
 */
export function findDates(text: string): { dates: DateMatch[]; impossible: string[] } {
  const matches: RawMatch[] = [];

  const push = (
    raw: string,
    index: number,
    year: number | null,
    month: number,
    day: number,
    precision: DatePrecision,
    rank: number
  ): void => {
    if (year === null) return;
    const iso = `${isoYear(year)}-${pad2(month)}-${pad2(day)}T00:00:00Z`;
    matches.push({ raw, index, iso: parseIsoInstant(iso) ? iso : null, precision, rank });
  };
  const each = (source: string, flags: string, use: (m: RegExpExecArray) => void): void => {
    const pattern = new RegExp(source, `g${flags}`);
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(text)) !== null) use(m);
  };
  const anno = (raw: string): boolean => /\b(?:AD|A\.D\.)\s*\d/.test(raw);
  const month = (name: string): number => MONTHS[name.toLowerCase()]!;

  each('\\b(\\d{4})-(\\d{2})-(\\d{2})\\b', '', (m) =>
    push(m[0], m.index, Number(m[1]), Number(m[2]), Number(m[3]), 'day', 3)
  );
  // Month D, Y
  each(`\\b(${MONTH_NAME})\\b\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+${ERA_YEAR}(?![\\d,]*\\d)`, 'iu', (m) => {
    const era = m[4] && m[4] === m[4].toUpperCase() ? m[4] : undefined;
    push(m[0], m.index, yearOf(m[3]!, era, anno(m[0])), month(m[1]!), Number(m[2]), 'day', 3);
  });
  // D Month Y
  each(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH_NAME})\\b\\.?,?\\s+${ERA_YEAR}`, 'iu', (m) => {
    const era = m[4] && m[4] === m[4].toUpperCase() ? m[4] : undefined;
    push(m[0], m.index, yearOf(m[3]!, era, anno(m[0])), month(m[2]!), Number(m[1]), 'day', 3);
  });
  // Month Y
  each(`\\b(${MONTH_NAME})\\b\\.?\\s+(?:of\\s+)?${ERA_YEAR}`, 'iu', (m) => {
    const era = m[3] && m[3] === m[3].toUpperCase() ? m[3] : undefined;
    // "may 500 men" is not May of the year 500.
    if (!era && m[2]!.length < 4 && !/^\p{Lu}/u.test(m[1]!)) return;
    push(m[0], m.index, yearOf(m[2]!, era, anno(m[0])), month(m[1]!), 1, 'month', 2);
  });
  // 44 BC, 1872 AD
  each(`\\b${YEAR}\\s*${ERA}${ERA_END}`, '', (m) => push(m[0], m.index, yearOf(m[1]!, m[2], false), 1, 1, 'year', 1));
  // AD 14
  each(`\\b(?:AD|A\\.D\\.)\\s*(\\d{1,4})\\b`, '', (m) =>
    push(m[0], m.index, yearOf(m[1]!, 'AD', true), 1, 1, 'year', 1)
  );

  const bare = (m: RegExpExecArray, year: string): void => {
    const index = m.index + m[0].lastIndexOf(year);
    push(year, index, Number(year), 1, 1, 'year', 1);
  };
  // "1219\u20131221" is read as its start.
  each(
    '(?:\\(|\\b[Ii]n\\s|\\b[Ff]rom\\s|\\b[Dd]uring\\s|^|,\\s)(1\\d{3}|20\\d{2})\\s*[\\u2013\\u2014-]\\s*(?:\\d{4}|\\d{2})(?![\\d-])',
    '',
    (m) => bare(m, m[1]!)
  );
  // A bare year after a temporal word: "In 1862 Parliament repealed\u2026",
  // "\u2026was founded in 1852." Without one a four-digit number is too often a
  // count or an address to read as a year.
  each(
    '\\b(?:[Ii]n|[Bb]y|[Dd]uring|[Ss]ince|[Uu]ntil|[Ff]rom|[Aa]round|[Cc]irca|c\\.|[Tt]he year)\\s+(1\\d{3}|20\\d{2})\\b(?!\\s*(?:AD|CE|BC|BCE)\\b)',
    '',
    (m) => bare(m, m[1]!)
  );
  each(
    `\\b(?:[Ii]n|[Bb]y|[Ss]ince|[Uu]ntil|[Ff]rom|[Aa]round|[Cc]irca|c\\.|[Tt]he year)\\s+([1-9]\\d{2})\\b${AFTER_SHORT_YEAR}`,
    'u',
    (m) => bare(m, m[1]!)
  );
  // A named thing of a year: "the Factory Act of 1833".
  each(
    '\\b(?:Act|Treaty|Edict|Charter|Peace|Congress|Revolution|Uprising|War|Battle|Siege|Constitution) of (1\\d{3}|20\\d{2})\\b',
    '',
    (m) => bare(m, m[1]!)
  );
  each('\\b(?:[Tt]he|[Ee]arly|[Ll]ate|[Mm]id[- ])\\s*(1\\d{2}0|20\\d0)s\\b', '', (m) => bare(m, m[1]!));

  const accepted: RawMatch[] = [];
  for (const match of matches.sort((a, b) => b.rank - a.rank || a.index - b.index)) {
    const end = match.index + match.raw.length;
    const overlaps = accepted.some(
      (existing) => match.index < existing.index + existing.raw.length && existing.index < end
    );
    if (!overlaps) accepted.push(match);
  }
  accepted.sort((a, b) => a.index - b.index);

  return {
    dates: accepted.flatMap(({ raw, index, iso, precision }) => (iso ? [{ raw, index, iso, precision }] : [])),
    impossible: accepted.filter((match) => match.iso === null).map((match) => match.raw),
  };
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

function endsMidSentence(left: string, right: string): boolean {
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
    let held = '';
    for (const piece of paragraph.split(/(?<=[.!?]["\u201d')\]]?)\s+/)) {
      const part = piece.trim();
      if (!part) continue;
      if (held && !endsMidSentence(held, part)) {
        sentences.push(held);
        held = part;
      } else {
        held = held ? `${held} ${part}` : part;
      }
    }
    if (held) sentences.push(held);
  }
  return sentences;
}

/**
 * The sentence without a leading date clause: "On 14 February 1870, the
 * clerks struck" becomes "The clerks struck". The event already carries the
 * date as its timestamp; repeated at the head of the description it pushes the
 * part that says what happened out of every truncated label. A date that is
 * not at the start, or a remainder too short to stand alone, is left as is.
 */
export function stripLeadingDate(sentence: string, rawDate: string): string {
  const escaped = rawDate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lead = new RegExp(
    `^(?:(?:on|in|by|during|from|around|about|circa|c\\.|early|late|mid)(?:\\s+|-))?(?:the\\s+)?${escaped}\\s*,?\\s*(?=[A-Za-z])`,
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
  let text = sentence.replace(/\s*\([^()]*\)/g, '').trim();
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
}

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
    if (fell) {
      const victor = names.find((name) => name.start === subjectEnd + fell[0].length);
      return { actor: victor?.value ?? '', target: subjectValue, turned: true };
    }
    if (passive && passive[1] !== 'born') {
      const by = names.find((name) => /\bby\s+(?:the\s+)?$/.test(clause.slice(subjectEnd, name.start)));
      return { actor: by?.value ?? '', target: subjectValue, turned: true };
    }
    return { actor: subjectValue, target: nameAfter(subjectEnd)?.value ?? '', turned: false };
  }

  // No plain subject: "the king was deposed by Cromwell" still says who acted.
  const agent = new RegExp(`(?<!\\p{L})${BE}\\s+${ADVERB}(?:${PARTICIPLE})\\s+by\\s+(?:the\\s+)?(?=\\p{Lu})`, 'u').exec(
    clause
  );
  if (agent) {
    const by = names.find((name) => name.start === agent.index + agent[0].length);
    if (by) return { actor: by.value, target: '', turned: true };
  }
  // Else only what the verb was done to can be read.
  const verb = new RegExp(`(?<!\\p{L})(?:\\p{Ll}+ed|${IRREGULAR_PAST})(?!\\p{L})`, 'u').exec(clause);
  const target = verb ? nameAfter(verb.index + verb[0].length) : undefined;
  return { actor: '', target: target?.value ?? '', turned: false };
}
