import { describe, it, expect } from 'vitest';
import { canonicalCycles, findCausalCycles, walkCausalChains, type CausalWalkLink } from './causalWalks';
import type { CausalCycle } from '@/models/relationships';

function link(cause: string, effect: string, weight = 0.5, id = `${cause}->${effect}`): CausalWalkLink {
  return { id, cause_event_id: cause, effect_event_id: effect, weight, confidence: 0.7, evidence: 'because', relationship_type: 'direct' };
}

const years: Record<string, number> = {};
function timeOf(id: string): Date | null {
  const year = years[id];
  return year === undefined ? null : new Date(Date.UTC(year, 0, 1));
}

describe('walkCausalChains (#79)', () => {
  it('lists every path of 1..maxDepth links from the start, shortest first', () => {
    const paths = walkCausalChains('W1', 3, [link('W1', 'W2'), link('W2', 'W3'), link('W3', 'W4'), link('W4', 'W5')]);
    expect(paths.map((p) => p.events)).toEqual([
      ['W1', 'W2'],
      ['W1', 'W2', 'W3'],
      ['W1', 'W2', 'W3', 'W4'],
    ]);
  });

  it('orders paths of one length by total weight, strongest first', () => {
    const paths = walkCausalChains('A', 2, [link('A', 'B', 0.2), link('A', 'C', 0.9), link('B', 'D', 0.9), link('C', 'D', 0.1)]);
    expect(paths.map((p) => p.events)).toEqual([
      ['A', 'C'],
      ['A', 'B'],
      ['A', 'B', 'D'],
      ['A', 'C', 'D'],
    ]);
  });

  it('never uses a link twice in one path, but may pass an event again', () => {
    const paths = walkCausalChains('A', 5, [link('A', 'B'), link('B', 'A')]);
    expect(paths.map((p) => p.events)).toEqual([
      ['A', 'B'],
      ['A', 'B', 'A'],
    ]);
  });

  it('follows each of two links between the same events', () => {
    const paths = walkCausalChains('A', 1, [link('A', 'B', 0.5, 'l1'), link('A', 'B', 0.4, 'l2')]);
    expect(paths.map((p) => p.links.map((l) => l.id))).toEqual([['l1'], ['l2']]);
  });

  it('stops at its bound and keeps the shortest paths', () => {
    // A complete fan: 3 links per event, so 3 + 9 + 27 paths in three hops.
    const links: CausalWalkLink[] = [];
    for (const from of ['A', 'B', 'C', 'D']) for (const to of ['B', 'C', 'D']) if (from !== to) links.push(link(from, to));
    const bounded = walkCausalChains('A', 6, links, 10);
    expect(bounded).toHaveLength(10);
    expect(bounded.slice(0, 3).every((p) => p.links.length === 1)).toBe(true);
  });
});

describe('findCausalCycles (#79)', () => {
  it('finds nothing in a graph without a cycle, however long', () => {
    const links = Array.from({ length: 5000 }, (_, i) => link(`e${i}`, `e${i + 1}`));
    expect(findCausalCycles(links, timeOf)).toEqual({ cycles: [], complete: true });
  });

  it('reports a cycle once, from its smallest event id, with its links and severity', () => {
    Object.assign(years, { X: 1600, Y: 1601, Z: 1602 });
    const { cycles } = findCausalCycles([link('Y', 'Z', 0.3), link('Z', 'X', 0.2), link('X', 'Y', 0.1)], timeOf);
    expect(cycles).toEqual([
      {
        events: ['X', 'Y', 'Z', 'X'],
        relationships: [0.1, 0.3, 0.2].map((weight) => ({ weight, confidence: 0.7, evidence: 'because', relationship_type: 'direct' })),
        // Z (1602) -> X (1600) is the one hop that goes backwards.
        paradox_severity: 1,
      },
    ]);
  });

  it('reports a same-moment cycle with severity 0, and every cycle of a tangle', () => {
    Object.assign(years, { P: 1700, Q: 1700, R: 1700 });
    const { cycles } = findCausalCycles([link('P', 'Q'), link('Q', 'P'), link('Q', 'R'), link('R', 'P')], timeOf);
    expect(cycles.map((c) => c.events)).toEqual([
      ['P', 'Q', 'P'],
      ['P', 'Q', 'R', 'P'],
    ]);
    expect(cycles.every((c) => c.paradox_severity === 0)).toBe(true);
  });

  it('orders the most severe cycle first', () => {
    Object.assign(years, { M1: 1800, M2: 1700, N1: 1800, N2: 1800 });
    const { cycles } = findCausalCycles([link('N1', 'N2'), link('N2', 'N1'), link('M1', 'M2'), link('M2', 'M1')], timeOf);
    expect(cycles.map((c) => [c.events[0], c.paradox_severity])).toEqual([
      ['M1', 1],
      ['N1', 0],
    ]);
  });

  it('stops at its bound and says so', () => {
    // Every pair of six events linked both ways holds hundreds of cycles.
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
    const links = ids.flatMap((from) => ids.filter((to) => to !== from).map((to) => link(from, to)));
    const result = findCausalCycles(links, () => new Date(0), 5);
    expect(result.cycles).toHaveLength(5);
    expect(result.complete).toBe(false);
  });
});

describe('canonicalCycles (#79)', () => {
  const cycle = (events: string[], severity = 0): CausalCycle => ({ events, relationships: [], paradox_severity: severity });

  it('keeps one rotation of each cycle, the one from its smallest id', () => {
    const kept = canonicalCycles([cycle(['b', 'c', 'a', 'b']), cycle(['a', 'b', 'c', 'a']), cycle(['c', 'a', 'b', 'c'])]);
    expect(kept.map((c) => c.events)).toEqual([['a', 'b', 'c', 'a']]);
  });

  it('drops a path that passes its start twice, which is two cycles joined', () => {
    const kept = canonicalCycles([cycle(['a', 'b', 'a', 'c', 'a']), cycle(['a', 'b', 'a']), cycle(['a', 'c', 'a'])]);
    expect(kept.map((c) => c.events)).toEqual([
      ['a', 'b', 'a'],
      ['a', 'c', 'a'],
    ]);
  });

  it('gives the same list the local walk gives', () => {
    Object.assign(years, { k1: 1500, k2: 1400, k3: 1500 });
    const links = [link('k1', 'k2'), link('k2', 'k3'), link('k3', 'k1')];
    const local = findCausalCycles(links, timeOf).cycles;
    // The cloud query's rows: every rotation of the same cycle.
    const rotations = [
      ['k1', 'k2', 'k3', 'k1'],
      ['k2', 'k3', 'k1', 'k2'],
      ['k3', 'k1', 'k2', 'k3'],
    ].map((events) => ({ ...local[0]!, events }));
    expect(canonicalCycles(rotations)).toEqual(local);
  });
});
