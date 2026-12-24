/** Keyword pressures and suggested links are rules, and say no more than they know (#163, #176). */
import { describe, expect, it } from 'vitest';
import { Event } from '../models/Event';
import { InferenceService } from './InferenceService';

const event = (id: string, description: string, actor: string, target: string, day = 1) =>
  new Event({ id, description, actor, target, timestamp: new Date(Date.UTC(1700, 0, day)) });

const service = new InferenceService();

describe('pressure keywords', () => {
  it('match whole words only', () => {
    const pressures = service.analyzeEventClusters([
      event('a', 'The Republic of Venice elects a new doge', 'Venice', 'Doge'),
      event('b', 'The Republic of Genoa celebrates a wedding', 'Genoa', 'Wedding', 9),
      event('c', 'A syntax error in the taxonomy of beetles', 'Stockton', 'Beetles', 10),
    ]);
    expect(pressures).toEqual([]);
  });

  it('never claim near certainty', () => {
    const [pressure] = service.analyzeEventClusters([
      event('a', 'New taxes on trade', 'Crown', 'Merchants'),
      event('b', 'The bank raises its debt', 'Bank', 'Crown', 2),
    ]);
    expect(pressure!.pressure_type).toBe('economic');
    expect(pressure!.confidence_score).toBeCloseTo(0.75);
  });
});

describe('suggested links', () => {
  const comet = event('a', 'A comet appears over Edo', 'Comet', 'Edo');
  const wedding = event('b', 'A baker marries', 'Baker', 'Lisbon', 2);

  it('need more than closeness in time, and are not a duplicate of itself', () => {
    expect(service.suggestRelationships([comet, wedding], { minConfidence: 0 })).toEqual([]);
    const twin = event('c', comet.description, comet.actor, comet.target);
    expect(service.suggestRelationships([comet, twin], { minConfidence: 0 })).toEqual([]);
  });

  it('say they are a rule, and leave out excluded pairs', () => {
    const events = [comet, event('d', 'Edo fears the comet', 'Edo', 'Comet', 2)];
    const [suggestion] = service.suggestRelationships(events, { minConfidence: 0 });
    expect(suggestion!.reason).toMatch(/^Suggested by rule, not checked: 1 days apart/);
    expect(service.suggestRelationships(events, { minConfidence: 0, exclude: () => true })).toEqual([]);
  });
});

describe('pressure keyword forms', () => {
  it.each([
    ['economic', 'bankers traders'],
    ['economic', 'bankruptcy taxpayers'],
    ['economic', 'marketplace industrialisation'],
    ['economic', 'industrialization bankrupt'],
    ['social', 'protesters reformers'],
    ['social', 'protestors reformation'],
    ['social', 'civilians socialist'],
    ['political', 'governmental lawmakers'],
    ['political', 'parliamentary congressional'],
    ['political', 'presidential lawmaker'],
  ])('%s: %s', (type, words) => {
    const [pressure] = service.analyzeEventClusters([
      event('a', `The ${words} arrive`, 'Aaa', 'Bbb'),
      event('b', `More ${words} arrive`, 'Ccc', 'Ddd', 2),
    ]);
    expect(pressure?.pressure_type).toBe(type);
  });
});
