/**
 * The blunt rules for reading dates, over many generated sentences: a wrong
 * date is worse than a missing one. The numbers come from a seeded generator,
 * so a failure repeats.
 */
import { describe, expect, it } from 'vitest';
import { TextExtractor } from './TextExtractor';
import { datesReader, findDates, splitSentences, stripLeadingDate } from './text-patterns';

let seed = 20260101;
const random = (from: number, to: number): number => {
  seed = (seed * 48271) % 2147483647;
  return from + (seed % (to - from + 1));
};
const RUNS = 60;
const many = (check: () => void): void => {
  for (let i = 0; i < RUNS; i += 1) check();
};

const years = (text: string): number[] =>
  findDates(text).dates.map((date) => Number(date.iso.slice(0, date.iso.indexOf('-', 1))));
const MONTHS = ['January', 'March', 'April', 'July', 'October', 'December'];
const month = (): string => MONTHS[random(0, MONTHS.length - 1)]!;

describe('a year the text only gives as a limit', () => {
  it('is no date after "before" or "after"', () => {
    many(() => {
      const n = random(1000, 1999);
      for (const sentence of [
        `Before ${n}, Harold defeated Norway.`,
        `After ${n}, Germany invaded Poland.`,
        `Harold ruled England before ${n}.`,
      ]) {
        expect([sentence, years(sentence)]).toEqual([sentence, []]);
      }
    });
  });

  it('is never ticked, with any date shape', async () => {
    const extractor = new TextExtractor();
    for (const start of ['Until 1940', 'Since 1840', 'After 14 October 1066', 'Before May 1812', 'Until 44 BC']) {
      const { events } = await extractor.extract({ text: `${start}, France ruled Syria.` });
      expect([start, events.map((e) => e.selected)]).toEqual([start, [false]]);
      expect(events[0]!.confidence).toBeLessThan(0.7);
    }
    const { events } = await extractor.extract({ text: 'In 1940, France ruled Syria.' });
    expect(events.map((e) => e.selected)).toEqual([true]);
  });
});

describe('a number of four digits before a counted people', () => {
  it('is no year when the verb begins like a small word', () => {
    many(() => {
      const n = random(1000, 1999);
      for (const sentence of [
        `In ${n} Norman knights attacked.`,
        `In ${n} Swiss pikemen advanced.`,
        `In ${n} Norman knights answered the call.`,
      ]) {
        expect([sentence, years(sentence)]).toEqual([sentence, []]);
      }
    });
  });
});

describe('a number of one to three digits', () => {
  const COUNTED = [
    (n: number) => `There were around ${n},000 men at the gate.`,
    (n: number) => `The town paid from ${n},000 to ${n + 100},000 crowns.`,
    (n: number) => `On January 5, ${n} soldiers attacked the fort.`,
    (n: number) => `By ${n},000 votes the motion passed.`,
    (n: number) => `On 5 May ${n} Spartans marched north.`,
    (n: number) => `In May ${n} Spartans marched north.`,
    (n: number) => `In ${n} ships the army sailed.`,
    (n: number) => `He travelled from ${n} miles away.`,
    (n: number) => `By ${n} votes the motion passed.`,
    (n: number) => `The fleet grew from ${n} to ${n + 100} ships.`,
    (n: number) => `In ${n} Greek ships came the answer.`,
    (n: number) => `By ${n} The Romans had gone.`,
    (n: number) => `Between ${n} and ${n + 50} men died.`,
    (n: number) => `In ${n}.5 seconds it was over.`,
    (n: number) => `Some ${n} houses burned.`,
  ];

  it('is no year when it counts something', () => {
    many(() => {
      const n = random(100, 899);
      for (const sentence of COUNTED) expect([sentence(n), years(sentence(n))]).toEqual([sentence(n), []]);
    });
  });

  it('is a year after a time word, read as AD and said to be assumed', () => {
    many(() => {
      const n = random(100, 999);
      const [date] = findDates(`In ${n}, Attila invaded Gaul.`).dates;
      expect(date).toMatchObject({ iso: `0${n}-01-01T00:00:00Z`, eraAssumed: 'AD' });
    });
  });

  it('where the text counts BC, is BC only after a BC date it can follow', async () => {
    const extractor = new TextExtractor();
    for (let i = 0; i < RUNS; i += 1) {
      const before = random(150, 900);
      const later = random(100, 999);
      const text = `Rome declared war in ${before} BC. In ${later}, Scipio invaded Africa.`;
      const { events } = await extractor.extract({ text });
      const second = events.find((event) => event.description.includes('Scipio'));
      const follows = later <= before && before - later <= 50;
      expect([text, second?.timestamp ?? null]).toEqual([text, follows ? `-000${later - 1}-01-01T00:00:00Z` : null]);
      if (second) expect(second).toMatchObject({ selected: false, eraAssumed: 'BC' });
    }
    // With the last date AD, neither era is known.
    const { events } = await extractor.extract({
      text: 'Troy fell in 1184 BC. Rome stood in AD 100. In 212, he ruled.',
    });
    expect(events.map((event) => event.timestamp.slice(0, 4))).not.toContain('0212');
  });

  it('never ticks its row', async () => {
    const extractor = new TextExtractor();
    for (let i = 0; i < 20; i += 1) {
      const n = random(100, 999);
      const [event] = (await extractor.extract({ text: `In ${n}, Attila invaded Gaul.` })).events;
      expect(event).toMatchObject({ selected: false, eraAssumed: 'AD' });
      expect(event!.confidence).toBeLessThanOrEqual(0.5);
    }
  });
});

describe('a range', () => {
  const dash = (): string => ['\u2013', '-', ' to ', ' \u2013 '][random(0, 3)]!;

  it('is one date, at its start', () => {
    many(() => {
      const [day, later] = [random(1, 13), random(14, 28)];
      const year = random(1100, 1990);
      const name = month();
      const bc = random(60, 700);
      const cases: Array<[string, string]> = [
        [`In ${bc}\u2013${bc - 17} BC they fought.`, `-${String(bc - 1).padStart(6, '0')}-01-01`],
        [`From ${bc} to ${bc - 17} BC they fought.`, `-${String(bc - 1).padStart(6, '0')}-01-01`],
        [`Between ${year} and ${year + 4} they fought.`, `${year}-01-01`],
        [`In ${year}${dash()}${year + 4} they fought.`, `${year}-01-01`],
        [`On ${day}${dash()}${later} ${name} ${year} they fought.`, iso(year, name, day)],
        [`On ${name} ${day}\u2013${later}, ${year} they fought.`, iso(year, name, day)],
        [`On ${day} March \u2013 ${later} May ${year} they fought.`, iso(year, 'March', day)],
        [`In March\u2013April ${year} they fought.`, iso(year, 'March', 1)],
      ];
      for (const [sentence, start] of cases) {
        const found = findDates(sentence).dates;
        expect([sentence, found.map((date) => date.iso)]).toEqual([sentence, [`${start}T00:00:00Z`]]);
      }
    });
  });
});

function iso(year: number, name: string, day: number): string {
  const number =
    [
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
    ].indexOf(name) + 1;
  return `${year}-${String(number).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

describe('a part of a year', () => {
  const PARTS = ['early ', 'late ', 'mid-', 'the summer of ', 'summer of ', 'the winter of ', 'spring ', 'the end of '];

  it('is read as the year, and keeps its words', async () => {
    many(() => {
      const year = random(1100, 1990);
      for (const part of PARTS) {
        const sentence = `In ${part}${year} the army marched north.`;
        const found = findDates(sentence).dates.map((date) => [date.iso, date.precision]);
        expect([sentence, found]).toEqual([sentence, [[`${year}-01-01T00:00:00Z`, 'year']]]);
      }
    });
    const { events } = await new TextExtractor().extract({ text: 'Early 1812, Napoleon invaded Russia.' });
    expect(events[0]!.description).toBe('Early 1812, Napoleon invaded Russia.');
  });

  it('is no year when it counts something', () => {
    expect(years('By late summer of 1500 men only a few remained.')).toEqual([]);
  });
});

describe('a description', () => {
  it('keeps the sentence unless a comma sets the date off', async () => {
    const extractor = new TextExtractor();
    const kept = [
      'From 1914 to 1918 Germany fought France.',
      'From 1914 to 1918, Germany fought France.',
      'In the 1840s the potato crop failed in Ireland.',
      'In 1492 A.D. Columbus sailed west from Palos.',
      'In 44 B.C. Brutus killed Caesar in Rome.',
      'In 1066 William conquered all of England.',
      'Between 1914 and 1918, Germany fought France.',
    ];
    for (const sentence of kept) {
      const { events } = await extractor.extract({ text: sentence });
      expect(events.map((event) => event.description)).toEqual([sentence]);
    }
    many(() => {
      const year = random(1100, 1990);
      const rest = 'the clerks struck for better pay.';
      expect(stripLeadingDate(`In ${year}, ${rest}`, String(year))).toBe('The clerks struck for better pay.');
      expect(stripLeadingDate(`In ${year} ${rest}`, String(year))).toBe(`In ${year} ${rest}`);
    });
  });
});

describe('who acted on whom', () => {
  const tick = async (text: string) => (await new TextExtractor().extract({ text })).events[0]!;

  it('ticks a target straight after the verb, or an agent after "by"', async () => {
    expect(await tick('In 1066, William conquered England.')).toMatchObject({ selected: true });
    expect(await tick('In 1453, Constantinople was captured by the Ottomans.')).toMatchObject({
      actor: 'Ottomans',
      target: 'Constantinople',
      selected: true,
    });
  });

  it.each([
    'In 1066, William sailed with great speed toward England.',
    'In 1967, Apollo delayed Project Apollo.',
    'In 1227, Genghis Khan became Chinggis Khan.',
    'In 1793, Samuel Slater founded the Slater Mill.',
    'In 149 BC, Rome used Carthaginian raids as a pretext.',
  ])('does not tick %s', async (sentence) => {
    expect(await tick(sentence)).toMatchObject({ selected: false });
  });
});

describe('time taken on hostile input', () => {
  const SIZE = 200_000;
  const LIMIT = 1500;
  // Processor time, not time on the clock: a busy machine makes the run wait, not work.
  const work = async (run: () => unknown): Promise<number> => {
    const started = process.cpuUsage();
    await run();
    const { user, system } = process.cpuUsage(started);
    return (user + system) / 1000;
  };

  it.each([
    '1,000,',
    'May ',
    '1914-',
    'In 1914 ',
    'Mr. ',
    'A. ',
    'Aaa of the ',
    'The ',
    'x .\n\n',
    '\n',
    ' ( ',
    '1 January 1 ',
  ])('reads 200 KB of %j quickly', async (part) => {
    const text = part.repeat(SIZE / part.length);
    expect(await work(() => splitSentences(text).forEach((sentence) => findDates(sentence)))).toBeLessThan(LIMIT);
    expect(await work(() => new TextExtractor().extract({ text }))).toBeLessThan(LIMIT);
  });

  it('refuses text too long to read, and says so', async () => {
    await expect(new TextExtractor().extract({ text: 'a'.repeat(600_000) })).rejects.toThrow(/too long.*in parts/);
  });
});

describe('a range in any shape', () => {
  const NAMES = [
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
  const pick = <T>(list: T[]): T => list[random(0, list.length - 1)]!;
  const join = (): string => pick(['\u2013', ' \u2013 ', '-', ' to ', ' and ', ' until ', ' through ']);
  const about = (): string => pick(['', '', 'c. ', 'circa ', 'about ', 'probably ', 'the summer of ']);
  const stamp = (year: number, month = 1, day = 1): string => {
    const written = year >= 0 ? String(year).padStart(4, '0') : `-${String(-year).padStart(6, '0')}`;
    return `${written}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T00:00:00Z`;
  };

  /** A later date `end`, an earlier one `start`, each written in one of the shapes. */
  const generate = (): { sentence: string; start: string } => {
    const bc = random(0, 1) === 1;
    const digits = pick([1, 2, 3, 4]);
    const first =
      digits === 1
        ? random(2, 8)
        : digits === 2
          ? random(20, 80)
          : digits === 3
            ? random(200, 800)
            : random(1100, 1900);
    // Later in time: a smaller number BC, a larger one AD.
    const second = bc ? first - 1 : first + 1;
    const era = bc ? pick([' BC', ' BCE']) : digits < 4 ? ' AD' : pick(['', ' AD']);
    const [a, b] = [random(1, 12), random(1, 12)];
    const [d, e] = [random(1, 28), random(1, 28)];
    const astronomical = bc ? 1 - first : first;
    const startEra = random(0, 2) === 0 ? era : '';
    const slash = bc && random(0, 4) === 0 ? `/${(first - 1) % 10}` : '';
    const shape = random(0, 2);
    if (shape === 0) {
      return {
        sentence: `${d} ${NAMES[a - 1]} ${first}${startEra}${join()}${about()}${e} ${NAMES[b - 1]} ${second}${era} the war raged.`,
        start: stamp(astronomical, a, d),
      };
    }
    // "April 28" is a day, not April of the year 28.
    if (shape === 1 && digits > 2) {
      return {
        sentence: `${NAMES[a - 1]} ${first}${startEra}${join()}${about()}${NAMES[b - 1]} ${second}${era} saw the war.`,
        start: stamp(astronomical, a),
      };
    }
    return {
      sentence: `The war raged c. ${first}${slash}${startEra}${join()}${about()}${second}${era || ' AD'} in the east.`,
      start: stamp(astronomical),
    };
  };

  it('is dated at its start or not at all', () => {
    let read = 0;
    for (let i = 0; i < 2000; i += 1) {
      const { sentence, start } = generate();
      const found = findDates(sentence).dates.map((date) => date.iso);
      if (found.length > 0) {
        read += 1;
        expect([sentence, found]).toEqual([sentence, [start]]);
      }
    }
    // Most are plain enough to read.
    expect(read).toBeGreaterThan(1500);
  });

  it.each([
    ['4 April 431 \u2013 25 April 404 BC', -430],
    ['April 431 to May 404 BC', -430],
    ['1 May 300 \u2013 3 June 310', 300],
    ['c. 300 \u2013 c. 250 BC', -299],
    ['the winter of 446/5 BC', -445],
    ['the year 218/217 BC', -217],
  ])('reads %s as its first year', (text, year) => {
    expect(years(`The war of ${text} was long.`)).toEqual([year]);
  });
});

describe('a number that may count something', () => {
  const NOUNS = ['villages', 'trees', 'cases', 'homes', 'battles', 'small villages', 'armed men', 'Spanish soldiers'];
  const WORDS = ['In', 'By', 'Since', 'Until', 'From', 'Before', 'After', 'During', 'Around', 'The fall of'];

  it('gives no date, whatever its length', () => {
    for (let i = 0; i < 500; i += 1) {
      const n = random(0, 1) ? random(100, 999) : random(1000, 2099);
      const sentence = `${WORDS[random(0, WORDS.length - 1)]} ${n} ${NOUNS[random(0, NOUNS.length - 1)]} burned.`;
      expect([sentence, years(sentence)]).toEqual([sentence, []]);
    }
  });

  it.each([
    'Around 1200 were captured.',
    'Between 1200 and 1500 were captured.',
    'From 1500 to 2000 were killed.',
    'By 1500 Spanish soldiers were in Peru.',
  ])('gives none for %s', (sentence) => {
    expect(years(sentence)).toEqual([]);
  });

  it.each([
    'In 1812 Napoleon invaded Russia.',
    'In 1776 Congress met.',
    'By 1973, 59 percent were in favour.',
    'It was built in 1852 in London.',
    'In 1783 and 1784 he wrote.',
    'Research from 2017 suggests otherwise.',
  ])('still reads %s', (sentence) => {
    expect(years(sentence)).toHaveLength(1);
  });

  it('leaves a year undated where the eras are mixed or the years count up', () => {
    const read = (text: string) => {
      const next = datesReader(text);
      return splitSentences(text).flatMap((sentence) => next(sentence).dates.map((date) => date.iso.slice(0, 7)));
    };
    expect(read('In 146 BC Rome destroyed Carthage. In 117 Trajan died. In 122 Hadrian built the wall.')).toEqual([
      '-000145',
    ]);
    expect(read('Rome fought in 146 BC. Augustus died in AD 14. In 117 Trajan died.')).not.toContain('-000116');
  });
});
