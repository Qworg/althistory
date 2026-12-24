/** What the pattern reader makes of ordinary prose (#162). */
import { describe, expect, it } from 'vitest';
import { calendarSetFromInput } from '@althistory/calendar';
import { TextExtractor } from './TextExtractor';
import { extractDates, findDates, guessParties, splitSentences } from './text-patterns';

const read = async (text: string, context?: Parameters<TextExtractor['extract']>[1]) =>
  (await new TextExtractor().extract({ text, useLLM: false }, context)).events;
const stamps = (text: string) => extractDates(text).map((d) => [d.iso.replace('T00:00:00Z', ''), d.precision]);

describe('pattern dates', () => {
  it.each([
    ['Julius Caesar was born on 12 July 100 BC.', '-000099-07-12', 'day'],
    ['He was assassinated on 15 March 44 BC.', '-000043-03-15', 'day'],
    ['Augustus died in AD 14.', '0014-01-01', 'year'],
    ['In 44 BCE, Brutus killed Caesar.', '-000043-01-01', 'year'],
    ['In 79 AD, Vesuvius erupted.', '0079-01-01', 'year'],
    ['Charlemagne was crowned on 25 December 800 in Rome.', '0800-12-25', 'day'],
    ['King Alfred defeated the Danes in 878 at Edington.', '0878-01-01', 'year'],
    ['The city rose on 3rd of March 1871.', '1871-03-03', 'day'],
    ['Around 1785 the looms arrived.', '1785-01-01', 'year'],
    ['During the 1840s the lines spread.', '1840-01-01', 'year'],
    ['The Factory Act of 1833 limited child labour.', '1833-01-01', 'year'],
    ['The campaign (1219\u20131221) ruined the region.', '1219-01-01', 'year'],
  ])('reads %s', (text, day, precision) => {
    expect(stamps(text)).toEqual([[day, precision]]);
  });

  it('does not read a count as a short year', () => {
    expect(stamps('They came in 500 ships.')).toEqual([]);
  });

  it('reports a day that does not exist instead of changing it', async () => {
    expect(findDates('On 31 February 1900 the bank opened.')).toEqual({ dates: [], impossible: ['31 February 1900'] });
    const result = await new TextExtractor().extract({ text: 'On 31 February 1900 the bank opened.' });
    expect(result.events).toEqual([]);
    expect(result.impossibleDates).toEqual([
      { date: '31 February 1900', sentence: 'On 31 February 1900 the bank opened.' },
    ]);
  });
});

describe('sentence splitting', () => {
  it('keeps abbreviations and initials inside their sentence', () => {
    expect(splitSentences('On Sept. 4, 1870, Paris proclaimed the Republic. Gen. U. S. Grant took Vicksburg.')).toEqual(
      ['On Sept. 4, 1870, Paris proclaimed the Republic.', 'Gen. U. S. Grant took Vicksburg.']
    );
  });

  it('makes one row of a range, and distinct rows of two dated clauses', async () => {
    const range = await read('The Terror lasted from September 1793 to July 1794.');
    expect(range.map((e) => e.timestamp)).toEqual(['1793-09-01T00:00:00Z']);
    const two = await read('Ogedei was elected in 1229, and by 1241 the Mongols reached Hungary.');
    expect(two.map((e) => [e.timestamp.slice(0, 4), e.description])).toHaveLength(2);
    expect(new Set(two.map((e) => e.description)).size).toBe(2);
  });
});

describe('who acted on whom', () => {
  it.each([
    ['Baghdad fell to Hulagu in 1258.', 'Hulagu', 'Baghdad'],
    ['Louis XVI was executed in January 1793.', '', 'Louis XVI'],
    ['Three astronauts died in 1967.', '', ''],
    ['Neil Armstrong and Buzz Aldrin landed in 1969.', 'Neil Armstrong and Buzz Aldrin', ''],
    ['His armies took Zhongdu (modern Beijing) in 1215.', '', 'Zhongdu'],
    ['The French Revolution began in 1789.', 'French Revolution', ''],
    ['In 1002, King \u00c6thelred II married Emma of Normandy.', 'King \u00c6thelred II', 'Emma of Normandy'],
    ['William conquered England on 14 October 1066.', 'William', 'England'],
    ['The king was deposed by Cromwell in 1649.', 'Cromwell', ''],
    ['Financial crisis gripped the country in 1788.', '', ''],
  ])('%s', (sentence, actor, target) => {
    const parties = guessParties(sentence);
    expect(parties.actor).toBe(actor);
    if (actor || target) expect(parties.target).toBe(target);
  });

  it('scores a row with a blank below preselection', async () => {
    const events = await read('Louis XVI was executed on 21 January 1793. The French Revolution began in 1789.');
    for (const event of events) {
      expect(event.confidence).toBeLessThan(0.7);
      expect(event.selected).toBe(false);
    }
  });

  it('keeps the actor a sentence names over the default actor', async () => {
    const [event] = await read('William conquered England on 14 October 1066.', { defaultActors: ['Normans'] });
    expect(event).toMatchObject({ actor: 'William', target: 'England' });
  });
});

describe('a world calendar', () => {
  const calendar = calendarSetFromInput({ epochYear: 1000, eraLabel: 'AR' });

  it("reads dates in the world's notation, and leaves the rest undated for the reviewer", async () => {
    const events = await read('The Salt Guild seized Ambry in 141 AR. The Guild marched on 3 May.', { calendar });
    expect(events.map((e) => [e.timestamp.slice(0, 4), e.selected])).toEqual([
      ['1140', true],
      ['', false],
    ]);
  });
});
