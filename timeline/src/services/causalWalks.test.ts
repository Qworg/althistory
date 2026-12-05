import { describe, it, expect } from 'vitest';
import { canonicalCycles, findCausalCycles, walkCausalChains, withinBounds, type CausalWalkLink } from './causalWalks';
import type { CausalCycle } from '@/models/relationships';

function link(cause: string, effect: string, weight = 0.5, id = `${cause}->${effect}`): CausalWalkLink {
  return {
    id,
    cause_event_id: cause,
    effect_event_id: effect,
    weight,
    confidence: 0.7,
    evidence: 'because',
    relationship_type: 'direct',
  };
}

const years: Record<string, number> = {};
function timeOf(id: string): Date | null {
  const year = years[id];
  return year === undefined ? null : new Date(Date.UTC(year, 0, 1));
}

describe('walkCausalChains (#79)', () => {
  it('lists every path of 1..maxDepth links from the start, shortest first', () => {
    const { results: paths, complete } = walkCausalChains('W1', 3, [
      link('W1', 'W2'),
      link('W2', 'W3'),
      link('W3', 'W4'),
      link('W4', 'W5'),
    ]);
    expect(complete).toBe(true);
    expect(paths.map((p) => p.events)).toEqual([
      ['W1', 'W2'],
      ['W1', 'W2', 'W3'],
      ['W1', 'W2', 'W3', 'W4'],
    ]);
  });

  it('orders paths of one length by total weight, strongest first', () => {
    const { results: paths } = walkCausalChains('A', 2, [
      link('A', 'B', 0.2),
      link('A', 'C', 0.9),
      link('B', 'D', 0.9),
      link('C', 'D', 0.1),
    ]);
    expect(paths.map((p) => p.events)).toEqual([
      ['A', 'C'],
      ['A', 'B'],
      ['A', 'B', 'D'],
      ['A', 'C', 'D'],
    ]);
  });

  it('never uses a link twice in one path, but may pass an event again', () => {
    const { results: paths } = walkCausalChains('A', 5, [link('A', 'B'), link('B', 'A')]);
    expect(paths.map((p) => p.events)).toEqual([
      ['A', 'B'],
      ['A', 'B', 'A'],
    ]);
  });

  it('follows each of two links between the same events', () => {
    const { results: paths } = walkCausalChains('A', 1, [link('A', 'B', 0.5, 'l1'), link('A', 'B', 0.4, 'l2')]);
    expect(paths.map((p) => p.links.map((l) => l.id))).toEqual([['l1'], ['l2']]);
  });

  it('stops at its bound and keeps the shortest paths', () => {
    // A complete fan: 3 links per event, so 3 + 9 + 27 paths in three hops.
    const links: CausalWalkLink[] = [];
    for (const from of ['A', 'B', 'C', 'D'])
      for (const to of ['B', 'C', 'D']) if (from !== to) links.push(link(from, to));
    const bounded = walkCausalChains('A', 6, links, { limit: 10 });
    expect(bounded.results).toHaveLength(10);
    expect(bounded.complete).toBe(false);
    expect(bounded.results.slice(0, 3).every((p) => p.links.length === 1)).toBe(true);
  });

  it('stops at its bound on hops, all paths together', () => {
    const links: CausalWalkLink[] = [];
    for (const from of ['A', 'B', 'C', 'D'])
      for (const to of ['B', 'C', 'D']) if (from !== to) links.push(link(from, to));
    // 3 paths of one hop, then 9 of two: 3 + 2 * 2 = 7 hops fit in 8, a third two-hop path does not.
    const bounded = walkCausalChains('A', 6, links, { maxHops: 8 });
    expect(bounded.results.map((p) => p.links.length)).toEqual([1, 1, 1, 2, 2]);
    expect(bounded.complete).toBe(false);
  });
});

describe('findCausalCycles (#79)', () => {
  it('finds nothing in a graph without a cycle, however long', () => {
    const links = Array.from({ length: 5000 }, (_, i) => link(`e${i}`, `e${i + 1}`));
    expect(findCausalCycles(links, timeOf)).toEqual({ results: [], complete: true });
  });

  it('reports a cycle once, from its smallest event id, with its links and severity', () => {
    Object.assign(years, { X: 1600, Y: 1601, Z: 1602 });
    const { results: cycles } = findCausalCycles(
      [link('Y', 'Z', 0.3), link('Z', 'X', 0.2), link('X', 'Y', 0.1)],
      timeOf
    );
    expect(cycles).toEqual([
      {
        events: ['X', 'Y', 'Z', 'X'],
        relationships: [0.1, 0.3, 0.2].map((weight) => ({
          weight,
          confidence: 0.7,
          evidence: 'because',
          relationship_type: 'direct',
        })),
        // Z (1602) -> X (1600) is the one hop that goes backwards.
        paradox_severity: 1,
      },
    ]);
  });

  it('reports a same-moment cycle with severity 0, and every cycle of a tangle', () => {
    Object.assign(years, { P: 1700, Q: 1700, R: 1700 });
    const { results: cycles } = findCausalCycles(
      [link('P', 'Q'), link('Q', 'P'), link('Q', 'R'), link('R', 'P')],
      timeOf
    );
    expect(cycles.map((c) => c.events)).toEqual([
      ['P', 'Q', 'P'],
      ['P', 'Q', 'R', 'P'],
    ]);
    expect(cycles.every((c) => c.paradox_severity === 0)).toBe(true);
  });

  it('orders the most severe cycle first', () => {
    Object.assign(years, { M1: 1800, M2: 1700, N1: 1800, N2: 1800 });
    const { results: cycles } = findCausalCycles(
      [link('N1', 'N2'), link('N2', 'N1'), link('M1', 'M2'), link('M2', 'M1')],
      timeOf
    );
    expect(cycles.map((c) => [c.events[0], c.paradox_severity])).toEqual([
      ['M1', 1],
      ['N1', 0],
    ]);
  });

  it('stops at its bound and says so', () => {
    // Every pair of six events linked both ways holds hundreds of cycles.
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
    const links = ids.flatMap((from) => ids.filter((to) => to !== from).map((to) => link(from, to)));
    const result = findCausalCycles(links, () => new Date(0), { limit: 5 });
    expect(result.results).toHaveLength(5);
    expect(result.complete).toBe(false);
  });

  it('looks for cycles of at most MAX_CYCLE_LENGTH hops, as the cloud query does', () => {
    const ring = (size: number): CausalWalkLink[] =>
      Array.from({ length: size }, (_, i) =>
        link(`r${size}-${String(i).padStart(2, '0')}`, `r${size}-${String((i + 1) % size).padStart(2, '0')}`)
      );
    expect(findCausalCycles(ring(20), () => new Date(0)).results).toHaveLength(1);
    expect(findCausalCycles(ring(21), () => new Date(0))).toEqual({ results: [], complete: true });
    expect(findCausalCycles(ring(21), () => new Date(0), { maxLength: 21 }).results).toHaveLength(1);
  });

  it('stops at its bound on hops, all cycles together', () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
    const links = ids.flatMap((from) => ids.filter((to) => to !== from).map((to) => link(from, to)));
    const result = findCausalCycles(links, () => new Date(0), { maxHops: 10 });
    expect(result.results.reduce((sum, c) => sum + c.relationships.length, 0)).toBeLessThanOrEqual(10);
    expect(result.results.length).toBeGreaterThan(0);
    expect(result.complete).toBe(false);
  });

  it('spends no steps in dead ends: a cycle behind thousands of them is still found', () => {
    // a -> b -> a, and a's first five thousand links lead nowhere back.
    const deadEnds = Array.from({ length: 5000 }, (_, i) => link('a', `z${String(i).padStart(4, '0')}`));
    const result = findCausalCycles([...deadEnds, link('a', 'b'), link('b', 'a')], () => new Date(0), {
      maxSteps: 100,
    });
    expect(result.results.map((c) => c.events)).toEqual([['a', 'b', 'a']]);
    expect(result.complete).toBe(true);
  });

  it('answers a sparse random tangle with its cycles, not with nothing', () => {
    // The review's probe: 2,000 events and 6,000 random links, which spent
    // the whole step budget in dead ends and reported no cycle.
    let seed = 42;
    const random = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const id = (n: number): string => `e${String(n).padStart(5, '0')}`;
    const links = Array.from({ length: 6000 }, (_, i) =>
      link(id(Math.floor(random() * 2000)), id(Math.floor(random() * 2000)), random(), `l${i}`)
    );
    const years = new Map(
      Array.from({ length: 2000 }, (_, i) => [id(i), new Date(Date.UTC(1500 + Math.floor(random() * 500), 0, 1))])
    );
    const result = findCausalCycles(links, (event) => years.get(event) ?? null);
    expect(result.results.length).toBeGreaterThan(100);
    expect(result.results.every((c) => c.relationships.length <= 20)).toBe(true);
  });

  it('bounds the answer of a dense random tangle in hops, not only in cycles', () => {
    // The review's probe: 2,000 events and 20,000 links gave 1,910 cycles
    // averaging 1,515 hops (290 MB of JSON).
    let seed = 42;
    const random = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const id = (n: number): string => `e${String(n).padStart(5, '0')}`;
    const links = Array.from({ length: 20000 }, (_, i) =>
      link(id(Math.floor(random() * 2000)), id(Math.floor(random() * 2000)), random(), `l${i}`)
    );
    const years = new Map(
      Array.from({ length: 2000 }, (_, i) => [id(i), new Date(Date.UTC(1500 + Math.floor(random() * 500), 0, 1))])
    );
    const result = findCausalCycles(links, (event) => years.get(event) ?? null);
    const hops = result.results.reduce((sum, c) => sum + c.relationships.length, 0);
    expect(hops).toBeLessThanOrEqual(100_000);
    expect(result.results.every((c) => c.relationships.length <= 20)).toBe(true);
    expect(result.complete).toBe(false);
  });
});

describe('withinBounds (#79)', () => {
  it('keeps the first items that fit, and says whether all did', () => {
    expect(withinBounds([3, 3, 3], (n) => n, { maxHops: 7 })).toEqual({ results: [3, 3], complete: false });
    expect(withinBounds([1, 1, 1], (n) => n, { limit: 2 })).toEqual({ results: [1, 1], complete: false });
    expect(withinBounds([1, 1], (n) => n)).toEqual({ results: [1, 1], complete: true });
  });
});

describe('canonicalCycles (#79)', () => {
  const cycle = (events: string[], severity = 0): CausalCycle => ({
    events,
    relationships: [],
    paradox_severity: severity,
  });

  it('keeps one rotation of each cycle, the one from its smallest id', () => {
    const kept = canonicalCycles([
      cycle(['b', 'c', 'a', 'b']),
      cycle(['a', 'b', 'c', 'a']),
      cycle(['c', 'a', 'b', 'c']),
    ]);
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
    const local = findCausalCycles(links, timeOf).results;
    // The cloud query's rows: every rotation of the same cycle.
    const rotations = [
      ['k1', 'k2', 'k3', 'k1'],
      ['k2', 'k3', 'k1', 'k2'],
      ['k3', 'k1', 'k2', 'k3'],
    ].map((events) => ({ ...local[0]!, events }));
    expect(canonicalCycles(rotations)).toEqual(local);
  });
});
