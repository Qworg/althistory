import { describe, it, expect } from 'vitest';
import type { ResolvedGraphData } from '../repositories/VersionRepository';
import type { ManualResolution } from '../models/Graph';
import { mergeThreeWay, parentOfArc, sameRecord, arcOfEvent } from './threeWayMerge';

type Entity = Record<string, unknown>;

const empty = (): ResolvedGraphData => ({ events: {}, arcs: {}, relationships: {}, pressures: {} });
const event = (id: string, extra: Entity = {}): Entity => ({
  id,
  description: id,
  actor: 'a',
  target: 't',
  timestamp: '1850-01-01T00:00:00.000Z',
  ...extra,
});
const link = (id: string, cause: string, effect: string, extra: Entity = {}): Entity => ({
  id,
  cause_event_id: cause,
  effect_event_id: effect,
  weight: 0.5,
  ...extra,
});
const merge = (
  base: ResolvedGraphData | null,
  target: ResolvedGraphData,
  source: ResolvedGraphData,
  choose: (key: string) => ManualResolution | undefined = () => undefined,
  more: Partial<Parameters<typeof mergeThreeWay>[0]> = {}
) => mergeThreeWay({ bases: base && [base], target, source, targetGraphId: 'T', sourceGraphId: 'S', choose, ...more });

describe('sameRecord', () => {
  it('reads two spellings of one state as one', () => {
    expect(
      sameRecord('event', event('e'), event('e', { timestamp: '1850-01-01', metadata: {}, sourceRef: null }))
    ).toBe(true);
    expect(
      sameRecord('arc', { id: 'a', parent_arc_id: 'p' }, { id: 'a', metadata: { parentArcId: 'p' }, extra: undefined })
    ).toBe(true);
  });

  it('tells apart what differs', () => {
    expect(sameRecord('event', event('e'), event('e', { timestamp: '1850-01-02' }))).toBe(false);
    expect(sameRecord('event', event('e'), event('e', { metadata: { arcId: 'a' } }))).toBe(false);
    expect(sameRecord('arc', { id: 'a', parent_arc_id: 'p' }, { id: 'a' })).toBe(false);
    expect(sameRecord('event', event('e'), undefined)).toBe(false);
  });
});

describe('mergeThreeWay', () => {
  it('is a conflict where two common versions disagree, unless the sides agree', () => {
    const base = { ...empty(), events: { e: event('e'), f: event('f') } };
    const target = { ...empty(), events: { e: event('e', { actor: 'x' }), f: event('f', { actor: 'x' }) } };
    const source = { ...empty(), events: { e: event('e'), f: event('f', { actor: 'x' }) } };
    const other = { ...empty(), events: { e: event('e', { actor: 'y' }) } };
    const { conflicts } = merge(base, target, source, undefined, { bases: [base, other] });
    expect(conflicts.map((each) => [each.entityId, each.reason])).toEqual([['e', 'differs']]);
    expect(conflicts[0].baseVersion).toBeUndefined();
  });

  it('declines a change that is not a conflict when told to', () => {
    const base = { ...empty(), events: { e: event('e'), f: event('f') } };
    const source = { ...empty(), events: { e: event('e', { actor: 'x' }) } };
    const { changes } = merge(base, base, source, (key) => (key === 'event:f' ? 'keep-target' : undefined));
    expect(changes.deleted).toEqual([]);
    expect(changes.modified.map((each) => each.id)).toEqual(['e']);
  });

  it('writes a link from the source without the graph it came from', () => {
    const base = { ...empty(), events: { e: event('e'), f: event('f') } };
    const source = {
      ...base,
      relationships: { r: link('r', 'e', 'f', { causeGraphId: 'S', effectGraphId: 'elsewhere' }) },
    };
    expect(merge(base, base, source).changes.added[0].data).toEqual(
      link('r', 'e', 'f', { effectGraphId: 'elsewhere' })
    );
  });

  it('leaves a blended link that names a deleted event for the checks to refuse', () => {
    const base = {
      ...empty(),
      events: { e: event('e'), f: event('f'), g: event('g') },
      relationships: { r: link('r', 'e', 'f') },
    };
    const target = { ...base, relationships: { r: link('r', 'e', 'f', { weight: 0.1 }) } };
    const source = {
      ...base,
      events: { e: event('e'), f: event('f') },
      relationships: { r: link('r', 'e', 'f', { weight: 0.9 }) },
    };
    const result = merge(base, target, source, (key) =>
      key === 'relationship:r' ? { strategy: 'merged', value: { effect_event_id: 'g' } } : undefined
    );
    expect(result.merged.events.g).toBeUndefined();
    expect(result.merged.relationships.r.effect_event_id).toBe('g');
  });

  it('releases a pressure from what was deleted, and gives it back what is kept', () => {
    const pressure = (events: string[]): Entity => ({ id: 'p', evidence_event_ids: events, affected_arc_ids: [] });
    const base = { ...empty(), events: { e: event('e'), f: event('f') }, pressures: { p: pressure(['e', 'f']) } };
    const deleted = { ...base, events: { f: event('f') }, pressures: { p: pressure(['f']) } };
    expect(merge(base, base, deleted).merged.pressures.p.evidence_event_ids).toEqual(['f']);
    const edited = { ...base, events: { e: event('e', { actor: 'x' }), f: event('f') } };
    const kept = merge(base, edited, deleted, () => 'keep-target');
    expect(kept.conflicts.map((each) => each.entityId)).toEqual(['e']);
    expect(kept.changes).toEqual({ added: [], modified: [], deleted: [] });
  });

  /**
   * Random histories. Each side is edited as the app edits (a delete takes
   * with it what the app's does), and the merge is held to two rules: with no
   * conflicts it is what one side's edits followed by the other's would have
   * made; and whatever is chosen, nothing in it refers to what is not there.
   */
  describe('levels', () => {
    const arc = (id: string, parent: string | null, level: number, extra: Entity = {}): Entity => ({
      id,
      name: id,
      parent_arc_id: parent,
      level,
      ...extra,
    });
    const arcsOf = (...arcs: Entity[]): ResolvedGraphData => ({
      ...empty(),
      arcs: Object.fromEntries(arcs.map((each) => [String(each.id), each])),
    });
    const levels = ({ merged }: ReturnType<typeof merge>) =>
      Object.fromEntries(Object.values(merged.arcs).map((each) => [each.id, each.level]));

    it('lift a child added below a lifted arc once, not twice', () => {
      const base = arcsOf(arc('outer', null, 0), arc('inner', 'outer', 1));
      const lifted = arcsOf(arc('inner', null, 0), arc('kid', 'inner', 1));
      for (const [target, source] of [
        [base, lifted],
        [lifted, base],
      ]) {
        const result = merge(base, target, source);
        expect(result.conflicts).toEqual([]);
        expect(levels(result)).toEqual({ inner: 0, kid: 1 });
      }
      // Added on one side while the other deletes the arc above.
      const grown = arcsOf(arc('outer', null, 0), arc('inner', 'outer', 1), arc('deep', 'inner', 2));
      expect(levels(merge(base, grown, lifted))).toEqual({ inner: 0, kid: 1, deep: 1 });
    });

    it('follow an arc one side moved, for what the other added or edited below it', () => {
      const base = arcsOf(arc('top', null, 0), arc('a', null, 0), arc('kid', 'a', 1));
      const moved = arcsOf(arc('top', null, 0), arc('a', 'top', 1), arc('kid', 'a', 2));
      const edited = arcsOf(
        arc('top', null, 0),
        arc('a', null, 0),
        arc('kid', 'a', 1, { name: 'renamed' }),
        arc('new', 'a', 1)
      );
      for (const [target, source] of [
        [moved, edited],
        [edited, moved],
      ]) {
        const result = merge(base, target, source);
        expect(result.conflicts).toEqual([]);
        expect(levels(result)).toEqual({ top: 0, a: 1, kid: 2, new: 2 });
        expect(result.merged.arcs.kid.name).toBe('renamed');
      }
    });

    it('that were wrong in the target already are left as they are', () => {
      const base = arcsOf(arc('a', null, 0), arc('odd', 'a', 5));
      const source = { ...base, events: { e: event('e') } };
      const result = merge(base, base, source);
      expect(result.changes.modified).toEqual([]);
      expect(levels(result)).toEqual({ a: 0, odd: 5 });
    });
  });

  it('takes a deletion chosen where two common versions disagree, with what hangs on it', () => {
    const base = { ...empty(), events: { e: event('e') } };
    const other = {
      ...empty(),
      events: { e: event('e'), f: event('f') },
      relationships: { r: link('r', 'e', 'f') },
    };
    // `f` is in the second common version only, and is gone from the target.
    const source = { ...other, events: { ...other.events, f: event('f', { actor: 'edited' }) } };
    const { conflicts, merged } = merge(base, base, source, () => 'keep-target', { bases: [base, other] });
    expect(conflicts.map((each) => each.entityId)).toContain('f');
    expect(merged.relationships).toEqual({});
  });

  it('keeps a link’s own deletion when its event comes back, unless the other side changed the link', () => {
    const base = { ...empty(), events: { a: event('a'), b: event('b') }, relationships: { r: link('r', 'a', 'b') } };
    const target = { ...empty(), events: { a: event('a') } };
    const deletedLinks = { target: new Set(['r']), source: new Set<string>() };
    const edited = { ...base, events: { ...base.events, b: event('b', { actor: 'edited' }) } };
    const bringBack = (source: ResolvedGraphData, more = {}) =>
      Object.keys(
        merge(base, target, source, (key) => (key === 'event:b' ? 'keep-source' : undefined), more).merged.relationships
      );
    expect(bringBack(edited, { deletedLinks })).toEqual([]);
    expect(bringBack(edited)).toEqual(['r']);
    const relinked = { ...edited, relationships: { r: link('r', 'a', 'b', { weight: 0.9 }) } };
    // Deleted on one side and changed on the other: a choice of its own.
    const asked = merge(base, target, relinked, () => 'keep-source', { deletedLinks });
    expect(asked.conflicts.map(({ entityId, reason }) => [entityId, reason])).toContainEqual(['r', 'target-deleted']);
    expect(Object.keys(asked.merged.relationships)).toEqual(['r']);
  });

  it('matches edits made one after the other, and never leaves a loose end', () => {
    let seed = 20261223;
    const next = (below: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return (seed >>> 8) % below;
    };
    type Op = (graph: ResolvedGraphData) => void;
    const deleteEvent =
      (id: string): Op =>
      (graph) => {
        if (!graph.events[id]) return;
        delete graph.events[id];
        for (const [key, value] of Object.entries(graph.relationships)) {
          if (value.cause_event_id === id || value.effect_event_id === id) delete graph.relationships[key];
        }
        for (const pressure of Object.values(graph.pressures)) {
          pressure.evidence_event_ids = (pressure.evidence_event_ids as string[]).filter((each) => each !== id);
        }
      };
    const deleteArc =
      (id: string): Op =>
      (graph) => {
        const arc = graph.arcs[id];
        if (!arc) return;
        const below: string[] = [];
        const collect = (parent: string): void => {
          for (const child of Object.values(graph.arcs)) {
            if (parentOfArc(child) !== parent) continue;
            below.push(String(child.id));
            collect(String(child.id));
          }
        };
        collect(id);
        for (const child of below) graph.arcs[child].level = Number(graph.arcs[child].level) - 1;
        for (const child of below) {
          if (parentOfArc(graph.arcs[child]) === id) graph.arcs[child].parent_arc_id = parentOfArc(arc);
        }
        delete graph.arcs[id];
        for (const each of Object.values(graph.events)) if (arcOfEvent(each) === id) each.metadata = {};
        for (const pressure of Object.values(graph.pressures)) {
          pressure.affected_arc_ids = (pressure.affected_arc_ids as string[]).filter((each) => each !== id);
        }
      };

    const lineOf = (graph: ResolvedGraphData, id: string): string[] => {
      const line: string[] = [];
      for (let at: string | null = id; at && !line.includes(at); at = parentOfArc(graph.arcs[at])) line.push(at);
      return line;
    };
    const moved = new Set<string>();
    const moveArc = (id: string, under: string): Op => {
      // A move that did nothing on its own side is none on the other either.
      let made: boolean | undefined;
      return (graph) => {
        const there = !!graph.arcs[id] && !!graph.arcs[under];
        made ??= there && parentOfArc(graph.arcs[id]) !== under && !lineOf(graph, under).includes(id);
        if (!made || !there) return;
        moved.add(id);
        graph.arcs[id].parent_arc_id = under;
        for (const [each, arc] of Object.entries(graph.arcs)) arc.level = lineOf(graph, each).length - 1;
      };
    };
    /** Each side moved an arc below the other's: no order of the two edits gives both, and the merge is refused. */
    const loops = (graph: ResolvedGraphData): boolean =>
      Object.keys(graph.arcs).some((id) => parentOfArc(graph.arcs[lineOf(graph, id).pop()!]) !== null);

    let clean = 0;
    let conflicted = 0;
    for (let round = 0; round < 3000; round += 1) {
      const base = empty();
      for (let i = 0; i < 5; i += 1) {
        const parent = i > 0 && next(3) > 0 ? `a${next(i)}` : null;
        base.arcs[`a${i}`] = {
          id: `a${i}`,
          name: `a${i}`,
          parent_arc_id: parent,
          level: parent ? Number(base.arcs[parent].level) + 1 : 0,
        };
      }
      for (let i = 0; i < 5; i += 1) {
        base.events[`e${i}`] = event(`e${i}`, next(2) ? { metadata: { arcId: `a${next(5)}` } } : {});
      }
      for (let i = 0; i < 4; i += 1) {
        const cause = next(4);
        base.relationships[`r${i}`] = link(`r${i}`, `e${cause}`, `e${cause + 1}`);
      }
      base.pressures.p = { id: 'p', evidence_event_ids: ['e0', 'e1', 'e2'], affected_arc_ids: ['a0', 'a1'] };

      const opsOf = (side: string): Op[] =>
        Array.from({ length: 1 + next(3) }, (_, i): Op => {
          const [kind, at] = [next(8), next(5)];
          const under = `a${next(5)}`;
          const fresh = `${side}${round}-${i}`;
          if (kind === 0) return deleteEvent(`e${at}`);
          if (kind === 1) return deleteArc(`a${at}`);
          if (kind === 2) return (graph) => void (graph.events[`e${at}`] && (graph.events[`e${at}`].actor = fresh));
          if (kind === 3) return (graph) => void (graph.arcs[`a${at}`] && (graph.arcs[`a${at}`].name = fresh));
          if (kind === 4)
            return (graph) => {
              if (graph.events[`e${at}`] && graph.events.e0 && at > 0) {
                graph.relationships[fresh] = link(fresh, 'e0', `e${at}`);
              }
            };
          if (kind === 5)
            return (graph) => {
              const parent = graph.arcs[under] ? under : null;
              const level = parent ? Number(graph.arcs[parent].level) + 1 : 0;
              graph.arcs[fresh] = { id: fresh, name: fresh, parent_arc_id: parent, level };
            };
          if (kind === 6) return moveArc(`a${at}`, under);
          return (graph) => {
            graph.events[fresh] = event(fresh, graph.arcs[`a${at}`] ? { metadata: { arcId: `a${at}` } } : {});
          };
        });
      const apply = (graph: ResolvedGraphData, ops: Op[]): ResolvedGraphData => {
        const copy = structuredClone(graph);
        for (const op of ops) op(copy);
        return copy;
      };
      moved.clear();
      const [ours, theirs] = [opsOf('T'), opsOf('S')];
      const [target, source] = [apply(base, ours), apply(base, theirs)];
      const { conflicts, merged } = merge(base, target, source);
      if (loops(merged)) continue;
      // Moved, then deleted: its children were left where it had been moved to,
      // which a replay on a side without it does not do.
      if ([...moved].some((id) => !target.arcs[id] || !source.arcs[id])) continue;
      if (conflicts.length === 0) {
        clean += 1;
        const expected = apply(target, theirs);
        for (const [type, section] of [
          ['event', 'events'],
          ['arc', 'arcs'],
          ['relationship', 'relationships'],
          ['pressure', 'pressures'],
        ] as const) {
          expect(Object.keys(merged[section]).sort(), `round ${round}`).toEqual(Object.keys(expected[section]).sort());
          for (const [id, value] of Object.entries(merged[section])) {
            expect(sameRecord(type, value, expected[section][id]), `round ${round} ${id}`).toBe(true);
          }
        }
      } else conflicted += 1;

      for (const choice of ['keep-target', 'keep-source'] as const) {
        const result = merge(base, target, source, () => choice).merged;
        if (loops(result)) continue;
        for (const each of Object.values(result.relationships)) {
          expect(result.events[String(each.cause_event_id)], `round ${round}`).toBeDefined();
          expect(result.events[String(each.effect_event_id)], `round ${round}`).toBeDefined();
        }
        for (const each of Object.values(result.events)) {
          const arc = arcOfEvent(each);
          if (arc) expect(result.arcs[arc], `round ${round}`).toBeDefined();
        }
        for (const each of Object.values(result.arcs)) {
          const parent = parentOfArc(each);
          if (parent) expect(result.arcs[parent], `round ${round} ${choice}`).toBeDefined();
          expect(each.level, `round ${round} ${choice} ${String(each.id)}`).toBe(
            parent ? Number(result.arcs[parent].level) + 1 : 0
          );
        }
        for (const id of result.pressures.p.evidence_event_ids as string[]) expect(result.events[id]).toBeDefined();
        for (const id of result.pressures.p.affected_arc_ids as string[]) expect(result.arcs[id]).toBeDefined();
      }
    }
    expect(clean).toBeGreaterThan(500);
    expect(conflicted).toBeGreaterThan(100);
  });
});
