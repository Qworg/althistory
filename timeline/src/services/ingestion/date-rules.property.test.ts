/**
 * The blunt rules for reading dates, over many generated sentences: a wrong
 * date is worse than a missing one. The numbers come from a seeded generator,
 * so a failure repeats.
 */
import { describe, expect, it } from 'vitest';
import { TextExtractor } from './TextExtractor';
import { findDates, splitSentences, stripLeadingDate } from './text-patterns';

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
  const quick = (run: () => unknown): void => {
    const started = performance.now();
    run();
    expect(performance.now() - started).toBeLessThan(1000);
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
    quick(() => splitSentences(text).forEach((sentence) => findDates(sentence)));
    const started = performance.now();
    await new TextExtractor().extract({ text });
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('refuses text too long to read, and says so', async () => {
    await expect(new TextExtractor().extract({ text: 'a'.repeat(600_000) })).rejects.toThrow(/too long.*in parts/);
  });
});
