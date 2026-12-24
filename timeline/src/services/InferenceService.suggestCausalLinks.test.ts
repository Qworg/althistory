import { describe, it, expect, vi, afterEach } from 'vitest';
import { InferenceService, SUGGESTION_PAIR_BUDGET } from './InferenceService';
import { Event } from '@/models/Event';

/**
 * The causal link suggestions (#65): the window cuts the scan short, a focus
 * restricts it to one event's pairs, and every cut comes after every filter.
 */

const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2023, 0, 1);

/** Events `gapDays` apart that the scorer links strongly (each one's target is the next one's actor). */
function chain(count: number, gapDays: number): Event[] {
  return Array.from(
    { length: count },
    (_, i) =>
      new Event({
        id: `e${i}`,
        description: `Council of the realm decrees reform number ${i}`,
        actor: `Party ${i}`,
        target: `Party ${i + 1}`,
        timestamp: new Date(START + i * gapDays * DAY),
      })
  );
}

const pairs = (suggestions: { cause_event_id: string; effect_event_id: string }[]): string[] =>
  suggestions.map((s) => `${s.cause_event_id}>${s.effect_event_id}`).sort();

/** The private scorer, to count how many pairs a scan looked at. */
type Scorer = { evaluateCausalRelationship: (cause: Event, effect: Event) => unknown };

describe('InferenceService.suggestCausalLinks', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns every suggestion, not the ten most confident, unless asked to cut', () => {
    const service = new InferenceService();
    const events = chain(30, 1);
    const all = service.suggestCausalLinks(events);
    expect(all.length).toBeGreaterThan(10);
    expect(service.suggestCausalLinks(events, undefined, { limit: 10 })).toEqual(all.slice(0, 10));
    // Most confident first.
    for (let i = 1; i < all.length; i++) {
      expect(all[i - 1]!.suggested_relationship.confidence).toBeGreaterThanOrEqual(
        all[i]!.suggested_relationship.confidence
      );
    }
  });

  it('stops the scan from a cause at the first event past the window', () => {
    const scorer = vi.spyOn(InferenceService.prototype as unknown as Scorer, 'evaluateCausalRelationship');
    // 200 events 10 days apart: each has at most 3 later neighbours inside 30 days.
    new InferenceService().suggestCausalLinks(chain(200, 10));
    expect(scorer.mock.calls.length).toBeLessThanOrEqual(200 * 3);
    expect(scorer.mock.calls.length).toBeGreaterThan(0);
  });

  it("with a focus, considers that event's pairs only, and the same ones a full scan finds", () => {
    const service = new InferenceService();
    const events = chain(40, 2);
    const full = service.suggestCausalLinks(events);
    const scorer = vi.spyOn(InferenceService.prototype as unknown as Scorer, 'evaluateCausalRelationship');
    const focused = service.suggestCausalLinks(events, undefined, { focusEventId: 'e20' });

    expect(focused.length).toBeGreaterThan(0);
    expect(pairs(focused)).toEqual(
      pairs(full.filter((s) => s.cause_event_id === 'e20' || s.effect_event_id === 'e20'))
    );
    // Its neighbours within 30 days on either side: 15 before and 15 after.
    expect(scorer.mock.calls.length).toBeLessThanOrEqual(30);
  });

  it('is empty for a focus that is not among the events', () => {
    expect(new InferenceService().suggestCausalLinks(chain(5, 1), undefined, { focusEventId: 'nope' })).toEqual([]);
  });

  it('leaves out the pairs it is told to, and those below the confidence asked for, before the cut', () => {
    const service = new InferenceService();
    const events = chain(30, 1);
    const all = service.suggestCausalLinks(events);
    const [first, second] = all;
    const excluded = service.suggestCausalLinks(events, undefined, {
      exclude: (cause, effect) => cause === first!.cause_event_id && effect === first!.effect_event_id,
      limit: 1,
    });
    expect(excluded).toEqual([second]);

    const bar = all[15]!.suggested_relationship.confidence;
    const sure = service.suggestCausalLinks(events, undefined, { minConfidence: bar });
    expect(sure.length).toBeGreaterThanOrEqual(16);
    expect(sure.every((s) => s.suggested_relationship.confidence >= bar)).toBe(true);
  });
});

describe('InferenceService.suggestRelationships cuts after it filters', () => {
  it('returns more than ten when more than ten are asked for and there are', () => {
    const suggestions = new InferenceService().suggestRelationships(chain(30, 1), {
      minConfidence: 0,
      maxSuggestions: 50,
    });
    expect(suggestions.length).toBe(50);
  });

  it('with indirect links left out, still returns as many as were asked for', () => {
    const service = new InferenceService();
    // Unrelated actors and words far apart in the window: weak, mostly indirect pairs,
    // with a few strong ones among them.
    const events = [
      ...chain(12, 1),
      ...Array.from(
        { length: 30 },
        (_, i) =>
          new Event({
            id: `x${i}`,
            description: `Unrelated happening ${i}`,
            actor: `Nobody ${i}`,
            target: `Nothing ${i}`,
            timestamp: new Date(START + (i % 12) * DAY + 3600_000),
          })
      ),
    ];
    const all = service.suggestRelationships(events, { minConfidence: 0, maxSuggestions: 50 });
    const notIndirect = all.filter((s) => s.relationship_type !== 'indirect');
    expect(all.length).toBe(50);
    expect(notIndirect.length).toBeGreaterThan(0);

    const asked = Math.min(10, notIndirect.length);
    const directOnly = service.suggestRelationships(events, {
      minConfidence: 0,
      maxSuggestions: asked,
      includeIndirect: false,
    });
    expect(directOnly.length).toBe(asked);
  });
});

describe('InferenceService.rankCausalLinks on a dense graph', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** `count` events a minute apart: every pair is inside the window. */
  function dense(count: number): Event[] {
    return Array.from(
      { length: count },
      (_, i) =>
        new Event({
          id: `d${i}`,
          description: `Edict ${i % 7} of the grain council`,
          actor: `Guild ${i % 5}`,
          target: `Guild ${(i + 1) % 5}`,
          timestamp: new Date(START + i * 60_000),
        })
    );
  }

  const indexOf = (event: Event): number => Number(event.id.slice(1));

  it('keeps to the pair budget, says so, and spreads it over the whole timeline', () => {
    const service = new InferenceService();
    const scorer = vi.spyOn(InferenceService.prototype as unknown as Scorer, 'evaluateCausalRelationship');
    // 1,200 events: 719,400 pairs inside the window.
    const ranking = service.rankCausalLinks(dense(1200), undefined, { limit: 20, maxPairs: 5_000 });
    expect(ranking.truncated).toBe(true);
    expect(ranking.pairsEvaluated).toBeLessThanOrEqual(5_000);
    expect(ranking.pairsEvaluated).toBeGreaterThan(2_500);
    expect(scorer).toHaveBeenCalledTimes(ranking.pairsEvaluated);
    expect(ranking.suggestions).toHaveLength(20);
    expect(ranking.total).toBeGreaterThan(20);
    // Causes from every part of the history, not only its start.
    const causes = scorer.mock.calls.map(([cause]) => indexOf(cause));
    expect(Math.min(...causes)).toBe(0);
    expect(Math.max(...causes)).toBeGreaterThan(1_000);
  });

  it('holds only the best `limit` while scanning, in the order a full sort would give', () => {
    const service = new InferenceService();
    const events = dense(120);
    const all = service.rankCausalLinks(events);
    expect(all.truncated).toBe(false);
    expect(all.total).toBe(all.suggestions.length);
    for (const limit of [1, 7, 50]) {
      const best = service.rankCausalLinks(events, undefined, { limit });
      expect(best.suggestions).toEqual(all.suggestions.slice(0, limit));
      expect(best.total).toBe(all.total);
    }
  });

  it('orders ties by the events alone, so pages join up whatever order the store lists them in', () => {
    const service = new InferenceService();
    // Many equal confidences, and events at one moment.
    const same = Array.from(
      { length: 30 },
      (_, i) =>
        new Event({
          id: `s${String(i).padStart(2, '0')}`,
          description: `x y z ${i}`,
          actor: 'A',
          target: 'B',
          timestamp: new Date(START),
        })
    );
    const key = (r: { suggestions: { cause_event_id: string; effect_event_id: string }[] }) =>
      r.suggestions.map((s) => `${s.cause_event_id}>${s.effect_event_id}`);
    const forwards = key(service.rankCausalLinks(same, undefined, { limit: 40 }));
    const backwards = key(service.rankCausalLinks([...same].reverse(), undefined, { limit: 40 }));
    expect(backwards).toEqual(forwards);
    // A pair at one moment is taken the lower id first.
    expect(forwards[0]).toBe('s00>s01');

    const shuffled = [...same].sort((a, b) => ((a.id.charCodeAt(2) * 7) % 11) - ((b.id.charCodeAt(2) * 7) % 11));
    const all = key(service.rankCausalLinks(shuffled));
    const pages: string[] = [];
    for (let offset = 0; offset < 100; offset += 20) {
      pages.push(
        ...key(service.rankCausalLinks([...same].reverse(), undefined, { limit: offset + 20 })).slice(
          offset,
          offset + 20
        )
      );
    }
    expect(pages).toEqual(all.slice(0, 100));
  });

  it('scans one event nearest in time first, so a budget that runs out leaves the closest pairs', () => {
    const service = new InferenceService();
    const scorer = vi.spyOn(InferenceService.prototype as unknown as Scorer, 'evaluateCausalRelationship');
    const at = (id: string, minutes: number) =>
      new Event({
        id,
        description: 'Edict of the grain council',
        actor: 'A',
        target: 'B',
        timestamp: new Date(START + minutes * 60_000),
      });
    // Before the focus: 1 and 2 minutes away; after it: 10, 11, 12.
    const events = [at('b2', -2), at('b1', -1), at('f', 0), at('a10', 10), at('a11', 11), at('a12', 12)];
    const focus = service.rankCausalLinks(events, undefined, { focusEventId: 'f', maxPairs: 3 });
    expect(focus.truncated).toBe(true);
    expect(scorer.mock.calls.map(([cause, effect]) => `${cause.id}>${effect.id}`)).toEqual(['b1>f', 'b2>f', 'f>a10']);
  });

  it('suggestRelationships spends the default budget, and rankRelationships says when it ran out', () => {
    const service = new InferenceService();
    const events = dense(1100); // 604,450 pairs: more than the budget.
    const scorer = vi.spyOn(InferenceService.prototype as unknown as Scorer, 'evaluateCausalRelationship');
    const ranked = service.rankRelationships(events, { minConfidence: 0, maxSuggestions: 5 });
    expect(ranked.truncated).toBe(true);
    expect(scorer.mock.calls.length).toBeLessThanOrEqual(SUGGESTION_PAIR_BUDGET);
    expect(scorer.mock.calls.length).toBeGreaterThan(SUGGESTION_PAIR_BUDGET / 2);
    expect(ranked.suggestions).toHaveLength(5);

    const small = service.rankRelationships(events.slice(0, 50), {
      minConfidence: 0,
      maxSuggestions: 5,
      maxPairs: 10_000,
    });
    expect(small.truncated).toBe(false);
  });
});
