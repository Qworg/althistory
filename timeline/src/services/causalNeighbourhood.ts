/**
 * Parts of a large causal graph, read on the server (#106).
 *
 * The causal graph view used to draw the first thousand events (by time) and
 * every link between them, so in a larger graph most events and their links
 * could not be reached there at all. It now asks for one of two parts:
 *
 * - a **neighbourhood**: the events within `depth` links of one or more focus
 *   events, either way along each link, at most `limit` of them, nearest
 *   first (and, among the events one link further out, those reached by the
 *   strongest link first);
 * - an **overview**: the `limit` events with the most links (then the
 *   earliest), for a graph with nothing in focus.
 *
 * Each comes with the links between its events, and, for each of its events,
 * how many of that event's links lead to an event left out, so a client can
 * say what is not drawn and offer to expand it.
 *
 * The walk is here, once; {@link NeighbourhoodSource} is how it reads the
 * graph: from the links in memory in local mode, and by bounded, indexed
 * Cypher (one query a hop) in cloud mode. A neighbourhood never reads more
 * than `limit + 1` new events a hop, whatever the graph's size.
 */

import type { CausalWalkLink } from './causalWalks';

/** The most events one neighbourhood or overview holds: a page of the event list. */
export const MAX_NEIGHBOURHOOD_EVENTS = 1000;
/** How many events a neighbourhood or overview holds when the request does not say. */
export const DEFAULT_NEIGHBOURHOOD_EVENTS = 200;
/** The most links out a neighbourhood reaches. */
export const MAX_NEIGHBOURHOOD_DEPTH = 5;
/** How many links out a neighbourhood reaches when the request does not say. */
export const DEFAULT_NEIGHBOURHOOD_DEPTH = 2;
/** The most focus events one neighbourhood takes. */
export const MAX_NEIGHBOURHOOD_FOCUS = 50;

/** An event one link further out, and the strongest link that reaches it. */
export interface Neighbour {
  id: string;
  weight: number;
}

/** How the walk reads a graph. */
export interface NeighbourhoodSource {
  /**
   * The events one link from any of `frontier` (either way) that are not in
   * `known`: strongest link first, then by id, at most `max`.
   */
  neighbours(frontier: readonly string[], known: ReadonlySet<string>, max: number): Promise<Neighbour[]>;
  /** The `max` events with the most links, then the earliest, then by id. */
  mostLinked(max: number): Promise<string[]>;
  /** Every link whose two events are both among `ids`. */
  linksAmong(ids: readonly string[]): Promise<CausalWalkLink[]>;
  /** For each of `ids` with any, how many of its links lead to an event not among them. */
  linksOut(ids: readonly string[]): Promise<Map<string, number>>;
}

/** A part of the graph: its events (ids), the links between them, and what is left out. */
export interface CausalGraphPart {
  eventIds: string[];
  links: CausalWalkLink[];
  /** By event, the links that lead to an event not in this part (events with none are left out). */
  linksOut: Record<string, number>;
  /**
   * A neighbourhood: every event within `depth` links of the focus is in it
   * (false when `limit` cut it short). An overview: it holds every event.
   */
  complete: boolean;
}

async function withLinks(source: NeighbourhoodSource, eventIds: string[], complete: boolean): Promise<CausalGraphPart> {
  const [links, out] = await Promise.all([source.linksAmong(eventIds), source.linksOut(eventIds)]);
  const linksOut: Record<string, number> = {};
  for (const [id, count] of out) if (count > 0) linksOut[id] = count;
  return { eventIds, links, linksOut, complete };
}

/**
 * The events within `depth` links of `focus` (which must be events of the
 * graph), at most `limit` of them, hop by hop.
 */
export async function causalNeighbourhood(
  source: NeighbourhoodSource,
  focus: readonly string[],
  depth: number,
  limit: number
): Promise<CausalGraphPart> {
  const included = [...new Set(focus)].slice(0, limit);
  const known = new Set(included);
  let complete = included.length === new Set(focus).size;
  let frontier = included;
  for (let hop = 0; hop < depth && complete && frontier.length > 0; hop++) {
    const room = limit - included.length;
    // One more than there is room for says whether the hop was cut short.
    const found = await source.neighbours(frontier, known, room + 1);
    const taken = found.slice(0, room);
    if (found.length > room) complete = false;
    frontier = taken.map((neighbour) => neighbour.id);
    for (const id of frontier) known.add(id);
    included.push(...frontier);
  }
  return withLinks(source, included, complete);
}

/** The `limit` most linked events, and whether that is every event (`total` of them). */
export async function causalOverview(
  source: NeighbourhoodSource,
  limit: number,
  total: number
): Promise<CausalGraphPart> {
  const eventIds = await source.mostLinked(limit);
  return withLinks(source, eventIds, eventIds.length >= total);
}

/** Strongest first, then by id: the order a hop's events are taken in. */
function byStrength(a: Neighbour, b: Neighbour): number {
  return b.weight - a.weight || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * A source over links held in memory (local mode): `links` are the graph's
 * links between two of its events, `times` each event's moment, as an
 * exactly ordered number (an epoch-ms `bigint`, or null when it has none).
 */
export function inMemoryNeighbourhoodSource(
  links: readonly CausalWalkLink[],
  times: ReadonlyMap<string, bigint | null>
): NeighbourhoodSource {
  const byEvent = new Map<string, CausalWalkLink[]>();
  const add = (id: string, link: CausalWalkLink) => {
    const list = byEvent.get(id);
    if (list) list.push(link);
    else byEvent.set(id, [link]);
  };
  for (const link of links) {
    add(link.cause_event_id, link);
    if (link.effect_event_id !== link.cause_event_id) add(link.effect_event_id, link);
  }
  const other = (link: CausalWalkLink, id: string) =>
    link.cause_event_id === id ? link.effect_event_id : link.cause_event_id;

  return {
    async neighbours(frontier, known, max) {
      const best = new Map<string, number>();
      for (const id of frontier) {
        for (const link of byEvent.get(id) ?? []) {
          const next = other(link, id);
          if (known.has(next)) continue;
          best.set(next, Math.max(best.get(next) ?? -Infinity, link.weight));
        }
      }
      return [...best]
        .map(([id, weight]) => ({ id, weight }))
        .sort(byStrength)
        .slice(0, max);
    },
    async mostLinked(max) {
      const time = (id: string) => times.get(id) ?? null;
      return [...times.keys()]
        .map((id) => ({ id, degree: byEvent.get(id)?.length ?? 0, at: time(id) }))
        .sort((a, b) => {
          if (a.degree !== b.degree) return b.degree - a.degree;
          // Undated last, as Neo4j orders a null after every moment.
          if (a.at !== b.at) {
            if (a.at === null) return 1;
            if (b.at === null) return -1;
            return a.at < b.at ? -1 : 1;
          }
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        })
        .slice(0, max)
        .map(({ id }) => id);
    },
    async linksAmong(ids) {
      const set = new Set(ids);
      return links.filter((link) => set.has(link.cause_event_id) && set.has(link.effect_event_id));
    },
    async linksOut(ids) {
      const set = new Set(ids);
      const out = new Map<string, number>();
      for (const id of ids) {
        const count = (byEvent.get(id) ?? []).filter((link) => !set.has(other(link, id))).length;
        if (count > 0) out.set(id, count);
      }
      return out;
    },
  };
}
