/**
 * The rules every write door applies to the text and link fields it is sent
 * (#86): the event, arc and link routes, `POST /api/batch/*` and the write
 * stream. `docs/api-integration.md` lists the limits.
 *
 * The limits are checked where a request enters, not in the models: a graph
 * rebuilt from its history, or an old export, must still load whatever it
 * holds.
 */

import { ValidationError } from './errors';
import type { CausalRelationshipType } from '../models/relationships';

/** The most characters each text field may hold. */
export const TEXT_LIMITS = {
  name: 1_000,
  actor: 1_000,
  target: 1_000,
  description: 50_000,
  evidence: 10_000,
} as const;

export type LimitedField = keyof typeof TEXT_LIMITS;

/** What is wrong with the given fields of `data`: one message for each string over its limit. */
export function overTextLimits(data: Record<string, unknown>, fields: readonly LimitedField[], prefix = ''): string[] {
  const problems: string[] = [];
  for (const field of fields) {
    const value = data[field];
    if (typeof value === 'string' && value.length > TEXT_LIMITS[field]) {
      problems.push(
        `${prefix}${field} is ${value.length} characters long; the most it may be is ${TEXT_LIMITS[field]}`
      );
    }
  }
  return problems;
}

/**
 * Text the server writes itself (a link's evidence built from a model's
 * reasoning or an event's description), cut to its field's limit with an
 * ellipsis, so that a generation does not stop part way on a limit no one
 * sent text over.
 */
export function fitText(value: string, field: LimitedField): string {
  const limit = TEXT_LIMITS[field];
  if (value.length <= limit) return value;
  // Counted in UTF-16 code units, as the limits are: a cut between the two
  // halves of a surrogate pair (an emoji, say) backs off one, so it never
  // leaves half a character.
  let cut = limit - 1;
  const last = value.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return `${value.slice(0, cut)}…`;
}

/** The most characters a counterfactual's prompt may hold, at every door (the route, the CLI, MCP). */
export const COUNTERFACTUAL_PROMPT_LIMIT = 2_000;

/** The longest text an event search (`GET /events?q=`, the CLI's `--search`) takes: as long as an actor or a target may be. */
export const SEARCH_TEXT_LIMIT = 1_000;

/** Refuse (400) a request whose text fields are over their limits. */
export function checkTextLimits(data: unknown, fields: readonly LimitedField[], prefix = ''): void {
  if (typeof data !== 'object' || data === null) return;
  const problems = overTextLimits(data as Record<string, unknown>, fields, prefix);
  if (problems.length > 0) {
    throw new ValidationError(problems.join('; '), `${prefix}${fields[0]}`, undefined, problems);
  }
}

/** The kinds of causal link there are. */
export const LINK_TYPES: readonly CausalRelationshipType[] = ['direct', 'indirect', 'contributory'];

/**
 * A link's `type` (or `relationship_type`) as sent: `direct` when none is
 * given, `undefined` when it is not one of {@link LINK_TYPES}. An unknown type
 * used to be stored as `direct` without a word (#86).
 */
export function readLinkType(value: unknown): CausalRelationshipType | undefined {
  if (value === undefined || value === null || value === '') return 'direct';
  return (LINK_TYPES as readonly unknown[]).includes(value) ? (value as CausalRelationshipType) : undefined;
}

export const LINK_TYPE_MESSAGE = `Relationship type must be one of: ${LINK_TYPES.join(', ')}`;
