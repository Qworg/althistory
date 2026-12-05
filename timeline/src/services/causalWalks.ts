/**
 * Causal chains and cycles, computed from a graph's links in memory.
 *
 * Cloud mode asks Neo4j for these with variable-length Cypher
 * (`-[:CAUSES*1..n]->`). The local store's query interpreter has no such
 * pattern, and before #79 it answered those queries with no rows, so in local
 * mode every chain was empty and no cycle was ever found. Local mode now walks
 * the links here instead, with the semantics the Cypher has:
 *
 * - a **chain** is every path of 1 to `maxDepth` links leaving the start
 *   event, no link used twice in one path (Neo4j's relationship uniqueness),
 *   shortest first and, among paths of one length, the greatest total weight
 *   first;
 * - a **cycle** is a path that comes back to where it began with no event
 *   visited twice on the way, reported once, starting at its smallest event
 *   id. {@link canonicalCycles} brings the cloud query's answer -- which holds
 *   every rotation of each cycle -- to the same form, so both modes give the
 *   same list.
 *
 * Both walks are bounded ({@link CausalWalkBounds}): in results, in the hops
 * of all of them together, and a cycle in its length and in the steps taken.
 * They run on the server's event loop, and a dense graph has exponentially
 * many paths: the walk must not stall every other request while it lists
 * them, nor hand back an answer too big to send. A walk a bound stopped says
 * so (`complete: false`), and so do the routes.
 */

import type { CausalCycle, CausalRelationship, CausalRelationshipType } from '@/models/relationships';
import { isSimultaneous, isTemporalInversion } from '@/utils/causalOrder';

/** One link as the walks read it (the shape `CausalService.getAllRelationships` returns). */
export interface CausalWalkLink {
  id: string;
  cause_event_id: string;
  effect_event_id: string;
  weight: number;
  confidence: number;
  evidence: string;
  relationship_type: string;
}

/** A path the chain walk found: its events, and the link taken for each hop. */
export interface CausalWalkPath {
  events: string[];
  links: CausalWalkLink[];
}

/** The most chains or cycles one walk lists. */
export const MAX_CAUSAL_WALK_RESULTS = 10_000;

/**
 * The most hops one walk's answer holds, all its paths or cycles together.
 * A count alone does not bound an answer: 10,000 cycles of a thousand hops
 * each is hundreds of megabytes of JSON, built on the event loop and then
 * cached.
 */
export const MAX_CAUSAL_WALK_HOPS = 100_000;

/**
 * The longest cycle looked for, in hops. The cloud query asks for the same
 * (`-[:CAUSES*2..20]->`), so both modes give the same list: an unbounded
 * pattern is a walk of every path in the graph.
 */
export const MAX_CYCLE_LENGTH = 20;

/**
 * The most steps one cycle walk takes, dead ends and the search for them
 * included. Past this many the walk stops with what it has.
 */
export const MAX_CYCLE_WALK_STEPS = 2_000_000;

/** How far a walk may go; each defaults to the constant of its name. */
export interface CausalWalkBounds {
  /** The most results ({@link MAX_CAUSAL_WALK_RESULTS}). */
  limit?: number;
  /** The most hops in all the results together ({@link MAX_CAUSAL_WALK_HOPS}). */
  maxHops?: number;
  /** The longest cycle ({@link MAX_CYCLE_LENGTH}). */
  maxLength?: number;
  /** The most steps of a cycle walk ({@link MAX_CYCLE_WALK_STEPS}). */
  maxSteps?: number;
}

/**
 * What a walk found, and whether that is all there is. `complete` is false
 * when a bound stopped it: the list is then a part of the answer, and the
 * routes say so.
 */
export interface CausalWalkResult<T> {
  results: T[];
  complete: boolean;
}

function outgoingLinks(links: readonly CausalWalkLink[]): Map<string, CausalWalkLink[]> {
  const outgoing = new Map<string, CausalWalkLink[]>();
  for (const link of links) {
    const list = outgoing.get(link.cause_event_id);
    if (list) list.push(link);
    else outgoing.set(link.cause_event_id, [link]);
  }
  return outgoing;
}

function totalWeight(path: CausalWalkPath): number {
  return path.links.reduce((sum, link) => sum + (typeof link.weight === 'number' ? link.weight : 0), 0);
}

/**
 * Every path of 1 to `maxDepth` links that leaves `startId`.
 *
 * Walked breadth first, one length at a time, so the shortest paths are
 * listed first and a walk that a bound stops keeps the shortest.
 */
export function walkCausalChains(
  startId: string,
  maxDepth: number,
  links: readonly CausalWalkLink[],
  bounds: CausalWalkBounds = {}
): CausalWalkResult<CausalWalkPath> {
  const limit = bounds.limit ?? MAX_CAUSAL_WALK_RESULTS;
  const maxHops = bounds.maxHops ?? MAX_CAUSAL_WALK_HOPS;
  const outgoing = outgoingLinks(links);
  const found: CausalWalkPath[] = [];
  let frontier: CausalWalkPath[] = [{ events: [startId], links: [] }];
  let hops = 0;
  let complete = true;

  for (let depth = 1; depth <= maxDepth && frontier.length > 0 && complete; depth++) {
    const next: CausalWalkPath[] = [];
    extend: for (const path of frontier) {
      const last = path.events[path.events.length - 1]!;
      for (const link of outgoing.get(last) ?? []) {
        // A link is used at most once in a path; an event may recur.
        if (path.links.includes(link)) continue;
        if (found.length + next.length >= limit || hops + depth > maxHops) {
          complete = false;
          break extend;
        }
        next.push({ events: [...path.events, link.effect_event_id], links: [...path.links, link] });
        hops += depth;
      }
    }
    // Among paths of one length, the strongest first (a stable sort, so
    // equal ones keep the order the links were made in).
    next.sort((a, b) => totalWeight(b) - totalWeight(a));
    found.push(...next);
    frontier = next;
  }

  return { results: found, complete };
}

/** Tarjan's strongly connected components, walked with an explicit stack. */
function stronglyConnectedComponents(nodes: readonly string[], successors: Map<string, string[]>): string[][] {
  const index = new Map<string, number>();
  const lowLink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];
  let counter = 0;

  for (const root of nodes) {
    if (index.has(root)) continue;
    const work: Array<{ node: string; next: number }> = [{ node: root, next: 0 }];
    index.set(root, counter);
    lowLink.set(root, counter);
    counter++;
    stack.push(root);
    onStack.add(root);

    while (work.length > 0) {
      const frame = work[work.length - 1]!;
      const targets = successors.get(frame.node) ?? [];
      if (frame.next < targets.length) {
        const target = targets[frame.next++]!;
        if (!index.has(target)) {
          index.set(target, counter);
          lowLink.set(target, counter);
          counter++;
          stack.push(target);
          onStack.add(target);
          work.push({ node: target, next: 0 });
        } else if (onStack.has(target)) {
          lowLink.set(frame.node, Math.min(lowLink.get(frame.node)!, index.get(target)!));
        }
        continue;
      }

      work.pop();
      const parent = work[work.length - 1];
      if (parent) {
        lowLink.set(parent.node, Math.min(lowLink.get(parent.node)!, lowLink.get(frame.node)!));
      }
      if (lowLink.get(frame.node) === index.get(frame.node)) {
        const component: string[] = [];
        let member: string;
        do {
          member = stack.pop()!;
          onStack.delete(member);
          component.push(member);
        } while (member !== frame.node);
        components.push(component);
      }
    }
  }

  return components;
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toRelationship(link: CausalWalkLink): CausalRelationship {
  return {
    weight: link.weight,
    evidence: link.evidence,
    confidence: link.confidence,
    relationship_type: link.relationship_type as CausalRelationshipType,
  };
}

/**
 * Whether a closed path (first event repeated at the end) has a hop that does
 * not move forward in time, and how many of its hops really go backwards: the
 * cloud query's `>=` filter and its severity count, with the project's one
 * rule for causal order. An event whose time cannot be read never makes a hop
 * count, as a null comparison does not in Cypher.
 */
function cycleSeverity(
  events: readonly string[],
  timeOf: (eventId: string) => Date | null
): number | null {
  let backwardsOrLevel = false;
  let severity = 0;
  for (let i = 0; i < events.length - 1; i++) {
    const cause = timeOf(events[i]!);
    const effect = timeOf(events[i + 1]!);
    if (!cause || !effect) continue;
    if (isTemporalInversion(cause, effect)) {
      severity++;
      backwardsOrLevel = true;
    } else if (isSimultaneous(cause, effect)) {
      backwardsOrLevel = true;
    }
  }
  return backwardsOrLevel ? severity : null;
}

/** Most severe first; equal ones in the order of their events' ids. */
function orderCycles(cycles: CausalCycle[]): CausalCycle[] {
  return cycles.sort(
    (a, b) => b.paradox_severity - a.paradox_severity || compareIds(a.events.join('\u0000'), b.events.join('\u0000'))
  );
}

/**
 * Every causal cycle among `links` of at most `maxLength` hops, each once.
 *
 * Only the strongly connected parts of the graph can hold a cycle, so a graph
 * that is acyclic -- every graph the link-creation rule alone produced -- is
 * answered in one linear pass. Within a part, the cycles through each event
 * are listed with that event as the smallest id on the cycle, so each cycle is
 * found exactly once, already in its canonical rotation. Two links between the
 * same two events make one hop; the older link stands for it.
 *
 * Before the cycles through an event are walked, a breadth-first pass back
 * from it finds how many hops each event needs to return to it. The walk
 * never enters an event that cannot return within the hops left, so its steps
 * go to cycles and not to dead ends: before, a sparse tangle could spend the
 * whole step budget in dead ends and report no cycle at all.
 *
 * Bounded by {@link CausalWalkBounds}: the number of cycles, the hops in all
 * of them, the length of each, and the steps taken (the passes back
 * included). `complete` is false when one of them stopped the walk.
 */
export function findCausalCycles(
  links: readonly CausalWalkLink[],
  timeOf: (eventId: string) => Date | null,
  bounds: CausalWalkBounds = {}
): CausalWalkResult<CausalCycle> {
  const limit = bounds.limit ?? MAX_CAUSAL_WALK_RESULTS;
  const maxHops = bounds.maxHops ?? MAX_CAUSAL_WALK_HOPS;
  const maxLength = bounds.maxLength ?? MAX_CYCLE_LENGTH;
  const maxSteps = bounds.maxSteps ?? MAX_CYCLE_WALK_STEPS;

  // The first link of each ordered pair; links arrive oldest first.
  const hop = new Map<string, CausalWalkLink>();
  const successors = new Map<string, string[]>();
  const predecessors = new Map<string, string[]>();
  const nodes: string[] = [];
  const seen = new Set<string>();
  const append = (map: Map<string, string[]>, key: string, value: string): void => {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
  };
  for (const link of links) {
    for (const id of [link.cause_event_id, link.effect_event_id]) {
      if (!seen.has(id)) {
        seen.add(id);
        nodes.push(id);
      }
    }
    // A link from an event to itself is a path of one hop; the cloud query
    // looks for two or more.
    if (link.cause_event_id === link.effect_event_id) continue;
    const key = `${link.cause_event_id}\u0000${link.effect_event_id}`;
    if (hop.has(key)) continue;
    hop.set(key, link);
    append(successors, link.cause_event_id, link.effect_event_id);
    append(predecessors, link.effect_event_id, link.cause_event_id);
  }

  const cycles: CausalCycle[] = [];
  let steps = 0;
  let hops = 0;
  let complete = true;

  walk: for (const component of stronglyConnectedComponents(nodes, successors)) {
    if (component.length < 2) continue;
    const members = [...component].sort(compareIds);
    const rank = new Map(members.map((id, position) => [id, position]));
    // A link that leaves the part never comes back: not walked at all.
    const within = new Map(members.map((id) => [id, (successors.get(id) ?? []).filter((target) => rank.has(target))]));

    for (const start of members) {
      const startRank = rank.get(start)!;
      const allowed = (id: string): boolean => {
        const position = rank.get(id);
        return position !== undefined && position > startRank;
      };

      // Hops from each allowed event back to `start`, through allowed events.
      const toStart = new Map<string, number>([[start, 0]]);
      let layer = [start];
      for (let distance = 1; distance < maxLength && layer.length > 0; distance++) {
        const nextLayer: string[] = [];
        for (const node of layer) {
          for (const source of predecessors.get(node) ?? []) {
            if (++steps > maxSteps) {
              complete = false;
              break walk;
            }
            if (!allowed(source) || toStart.has(source)) continue;
            toStart.set(source, distance);
            nextLayer.push(source);
          }
        }
        layer = nextLayer;
      }

      const path: string[] = [start];
      const onPath = new Set<string>([start]);
      const work: Array<{ node: string; next: number }> = [{ node: start, next: 0 }];

      while (work.length > 0) {
        if (++steps > maxSteps) {
          complete = false;
          break walk;
        }
        const frame = work[work.length - 1]!;
        const targets = within.get(frame.node) ?? [];
        if (frame.next >= targets.length) {
          work.pop();
          onPath.delete(path.pop()!);
          continue;
        }
        const target = targets[frame.next++]!;
        if (target === start) {
          const events = [...path, start];
          const severity = cycleSeverity(events, timeOf);
          if (severity === null) continue;
          if (cycles.length >= limit || hops + path.length > maxHops) {
            complete = false;
            break walk;
          }
          const relationships: CausalRelationship[] = [];
          for (let i = 0; i < events.length - 1; i++) {
            relationships.push(toRelationship(hop.get(`${events[i]}\u0000${events[i + 1]}`)!));
          }
          cycles.push({ events, relationships, paradox_severity: severity });
          hops += path.length;
          continue;
        }
        if (!allowed(target) || onPath.has(target)) continue;
        // `path.length` hops reach the target; it needs at least this many back.
        const back = toStart.get(target);
        if (back === undefined || path.length + back > maxLength) continue;
        path.push(target);
        onPath.add(target);
        work.push({ node: target, next: 0 });
      }
    }
  }

  return { results: orderCycles(cycles), complete };
}

/**
 * The cloud query's cycles in the form {@link findCausalCycles} gives.
 *
 * `MATCH path = (start)-[:CAUSES*2..]->(start)` matches each cycle once per
 * event on it (every rotation), and also a path that passes its start more
 * than once. This keeps each cycle once -- the rotation that starts at its
 * smallest event id, through the first link the query returned for it -- and
 * drops the paths that are two cycles joined end to end, which are listed on
 * their own.
 */
export function canonicalCycles(cycles: readonly CausalCycle[]): CausalCycle[] {
  return canonicalForm(cycles);
}

/**
 * The first of `items`, in their order, that fit the walk's bounds on results
 * and hops: for an answer a database gave, so the cloud routes are bounded
 * as the local walks are. `complete` is false when some did not fit.
 */
export function withinBounds<T>(
  items: readonly T[],
  hopsOf: (item: T) => number,
  bounds: CausalWalkBounds = {}
): CausalWalkResult<T> {
  const limit = bounds.limit ?? MAX_CAUSAL_WALK_RESULTS;
  const maxHops = bounds.maxHops ?? MAX_CAUSAL_WALK_HOPS;
  const results: T[] = [];
  let hops = 0;
  for (const item of items) {
    if (results.length >= limit || hops + hopsOf(item) > maxHops) return { results, complete: false };
    results.push(item);
    hops += hopsOf(item);
  }
  return { results, complete: true };
}

function canonicalForm(cycles: readonly CausalCycle[]): CausalCycle[] {
  const kept = new Map<string, CausalCycle>();
  for (const cycle of cycles) {
    const open = cycle.events.slice(0, -1);
    if (open.length < 2 || new Set(open).size !== open.length) continue;
    const smallest = open.reduce((min, id) => (compareIds(id, min) < 0 ? id : min), open[0]!);
    if (open[0] !== smallest) continue;
    const key = open.join('\u0000');
    if (!kept.has(key)) kept.set(key, cycle);
  }
  return orderCycles([...kept.values()]);
}
