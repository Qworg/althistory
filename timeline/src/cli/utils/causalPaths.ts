/**
 * Every causal path between two events, for both engines, with a bound on the
 * work that says when it was reached.
 */

import { ValidationErrorCLI } from './exitCodes';

/** The longest path searched for, in links, when the caller does not say. */
export const DEFAULT_PATH_DEPTH = 100;
/** The deepest search a caller may ask for, in links (the search recurses once per link). */
export const MAX_PATH_DEPTH = 1000;
/** The most paths one answer holds. */
export const MAX_PATHS = 1000;
/** The most links one search follows, so a densely linked graph cannot run it forever. */
const MAX_STEPS = 500_000;

export interface CausalPathsResult {
  paths: string[][];
  count: number;
  /** True when there may be paths that are not listed. */
  truncated: boolean;
  /** The longest path searched for, in links. */
  maxDepth: number;
  /** Why the search stopped early, and what to do about it. */
  note?: string;
}

export function findPaths(
  links: readonly { causeId: string; effectId: string }[],
  fromId: string,
  toId: string,
  maxDepth: number = DEFAULT_PATH_DEPTH
): CausalPathsResult {
  if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > MAX_PATH_DEPTH) {
    throw new ValidationErrorCLI(`maxDepth must be a whole number of links from 1 to ${MAX_PATH_DEPTH}`);
  }
  const effects = new Map<string, string[]>();
  const causes = new Map<string, string[]>();
  for (const { causeId, effectId } of links) {
    // Appended in place: copying the list per link was quadratic in one event's links.
    const out = effects.get(causeId);
    if (out) out.push(effectId);
    else effects.set(causeId, [effectId]);
    const into = causes.get(effectId);
    if (into) into.push(causeId);
    else causes.set(effectId, [causeId]);
  }

  // How many links each event is from the target, at the fewest. Events that
  // cannot reach it are never walked, so a cut-off means a path was missed.
  const distance = new Map<string, number>([[toId, 0]]);
  const queue = [toId];
  for (let i = 0; i < queue.length; i++) {
    for (const cause of causes.get(queue[i]) ?? []) {
      if (distance.has(cause)) continue;
      distance.set(cause, distance.get(queue[i])! + 1);
      queue.push(cause);
    }
  }

  const paths: string[][] = [];
  let tooDeep = false;
  let tooMany = false;
  let steps = 0;
  const path = [fromId];
  const visited = new Set(path);
  const walk = (current: string): void => {
    if (current === toId) {
      if (paths.length >= MAX_PATHS) tooMany = true;
      else paths.push([...path]);
      return;
    }
    for (const next of effects.get(current) ?? []) {
      // Every link looked at is work, the ones passed over too.
      if (++steps > MAX_STEPS) tooMany = true;
      if (tooMany) return;
      const left = distance.get(next);
      if (left === undefined || visited.has(next)) continue;
      // `path.length` is the number of links once `next` is added.
      if (path.length + left > maxDepth) {
        tooDeep = true;
        continue;
      }
      visited.add(next);
      path.push(next);
      walk(next);
      path.pop();
      visited.delete(next);
    }
  };
  walk(fromId);

  const notes = [
    tooDeep ? `Paths longer than ${maxDepth} links were not followed; search deeper with a larger maxDepth.` : '',
    tooMany ? `The search stopped at its limit, so there are more paths than these ${paths.length}.` : '',
  ].filter(Boolean);
  return {
    paths,
    count: paths.length,
    truncated: tooDeep || tooMany,
    maxDepth,
    ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
  };
}
