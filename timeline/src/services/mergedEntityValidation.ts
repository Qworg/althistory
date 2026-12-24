/**
 * Validation for a "harmonized compromise" merge payload.
 *
 * A manual merge resolves each conflict with one of three values: keep the
 * target, keep the source, or supply a blended payload. The blended payload
 * is applied as `{ ...target, ...payload, id }`, so it can change any field of
 * the entity -- which is the point, and also the risk: a payload that changes
 * a field's *type*, or that quietly drops one, produces a graph the rest of
 * the system cannot read.
 *
 * The rules below are deliberately narrow. They reject payloads that would
 * corrupt the entity; they do not demand fields the target never had, because
 * the merge is a blend of two existing versions, not a chance to invent one.
 */

import {
  type WorldCalendarSet,
  isoOfAxisTime,
  readWorldTimestamp,
  unreadDateReason,
  withDatePrecision,
} from '@althistory/calendar';
import { EntityType } from '../models/Graph';
import { LINK_TYPES, TEXT_LIMITS } from '../utils/inputLimits';

/** Keys that would reach `Object.prototype` rather than the entity. */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface MergedEntityProblem {
  /** The field at fault, or `id` for a payload that tries to rename the entity. */
  field: string;
  /** What is wrong with it, in words a caller can act on. */
  message: string;
}

/** A value that survives a JSON round trip. */
function isJsonValue(value: unknown): boolean {
  if (value === null) return true;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return true;
  if (type === 'number') return Number.isFinite(value as number);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (type === 'object') {
    return Object.values(value as Record<string, unknown>).every(isJsonValue);
  }
  return false;
}

/**
 * The kind of a stored value, for comparing a payload's field against the
 * field it replaces. `null` is its own kind: a nullable field may become
 * non-null, and a non-null field may become null.
 */
function valueKind(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

const KIND_NAMES: Record<string, string> = {
  string: 'a string',
  number: 'a number',
  boolean: 'a boolean',
  array: 'an array',
  object: 'an object',
};

/**
 * Check a blended payload against the entity it will be applied to.
 *
 * Returns an empty array when the payload is safe to apply.
 */
export function validateMergedEntity(
  entityType: EntityType,
  targetEntity: Record<string, unknown>,
  payload: Record<string, unknown>,
  /**
   * The source entity the payload was blended from. A field may be cleared to
   * null only where either side has null for it or the source does not have
   * it. Without this, a payload could clear a relationship's
   * `cause_event_id` and leave a link pointing at nothing.
   */
  sourceEntity?: Record<string, unknown>
): MergedEntityProblem[] {
  const problems: MergedEntityProblem[] = [];

  if ('id' in payload && payload.id !== targetEntity.id) {
    problems.push({
      field: 'id',
      message:
        `a merged ${entityType} keeps its own id ('${String(targetEntity.id)}'); ` +
        `the payload tried to set it to '${String(payload.id)}'`,
    });
  }

  for (const [field, value] of Object.entries(payload)) {
    if (field === 'id') continue;

    if (FORBIDDEN_KEYS.has(field)) {
      // `__proto__` in a spread writes the prototype rather than a field, and
      // `constructor` shadows the object's own constructor.
      problems.push({
        field,
        message: 'is not a field name an entity may carry',
      });
      continue;
    }

    if (value === undefined) {
      // `{ ...target, ...payload }` would leave the key present with an
      // undefined value, which is not the same as the field being absent: the
      // field is lost, and the entity is no longer readable.
      problems.push({
        field,
        message: 'must not be set to undefined; that would drop the field',
      });
      continue;
    }

    if (!isJsonValue(value)) {
      problems.push({
        field,
        message: `must be a JSON value`,
      });
      continue;
    }

    if (!Object.prototype.hasOwnProperty.call(targetEntity, field)) {
      // A field the target does not have is a new one. That is allowed (the
      // source side may have introduced it), and it is the payload's own
      // business what it contains.
      continue;
    }

    const targetValue = targetEntity[field];

    const targetKind = valueKind(targetValue);
    const payloadKind = valueKind(value);

    if (payloadKind === 'null') {
      // Clearing a field is only allowed where the data has a null to clear, or
      // the source lacks the field: taking its side of it is to clear it.
      const cleared = sourceEntity !== undefined && (sourceEntity[field] === null || sourceEntity[field] === undefined);
      if (targetKind !== 'null' && !cleared) {
        problems.push({
          field,
          message: 'must not be cleared to null; the field has no null in the graph',
        });
      }
      continue;
    }

    // A field that is null in the graph may take any value.
    if (targetKind === 'null') continue;
    if (targetKind !== payloadKind) {
      problems.push({
        field,
        message:
          `must stay ${KIND_NAMES[targetKind] ?? targetKind} (the graph has ` +
          `${KIND_NAMES[targetKind] ?? targetKind} here, the payload has ` +
          `${KIND_NAMES[payloadKind] ?? payloadKind})`,
      });
    }
  }

  return problems;
}

/**
 * Format the problems of one conflict into a message naming the conflict and
 * every field at fault.
 */
export function describeMergedEntityProblems(
  entityType: EntityType,
  entityId: string,
  problems: MergedEntityProblem[]
): string {
  const details = problems.map((problem) => `${problem.field} ${problem.message}`).join('; ');
  return `The merged ${entityType} '${entityId}' is not usable: ${details}`;
}

/** Text an entity cannot be without. */
const REQUIRED_TEXT: Partial<Record<EntityType, readonly string[]>> = {
  event: ['description', 'actor', 'target'],
  arc: ['name'],
};

const DATES: Partial<Record<EntityType, ReadonlyArray<readonly [string, 'start' | 'end']>>> = {
  event: [['timestamp', 'start']],
  arc: [
    ['start_time', 'start'],
    ['end_time', 'end'],
  ],
};

/**
 * Read the values a person wrote into a blended payload, as the routes read
 * them: a date by the one rule every door applies (the graph's own notation,
 * then ISO 8601), stored as ISO with the precision it was given in; the text
 * an entity needs, not blank and within its limit; a link's figures in range.
 * A value taken from either side as it is stands: it is already stored.
 */
export function readMergedPayload(
  entityType: EntityType,
  targetEntity: Record<string, unknown>,
  sourceEntity: Record<string, unknown>,
  payload: Record<string, unknown>,
  calendar: WorldCalendarSet | undefined
): { value: Record<string, unknown>; problems: MergedEntityProblem[] } {
  const value = { ...payload };
  const problems: MergedEntityProblem[] = [];
  const written = (field: string): boolean =>
    Object.prototype.hasOwnProperty.call(payload, field) &&
    payload[field] !== targetEntity[field] &&
    payload[field] !== sourceEntity[field];

  for (const [field, edge] of DATES[entityType] ?? []) {
    const text = payload[field];
    if (!written(field) || typeof text !== 'string') continue;
    const read = readWorldTimestamp(calendar, text, edge);
    if (!read) {
      problems.push({ field, message: `is not a date: ${unreadDateReason(calendar, text)}` });
      continue;
    }
    value[field] = isoOfAxisTime(read.time);
    if (entityType !== 'event') continue;
    const metadata = (payload.metadata ?? targetEntity.metadata) as Record<string, unknown> | undefined;
    // An ISO day beside a stated precision keeps it, as an edit does: the app sends the two together.
    const stated = payload.metadata !== undefined && !!metadata && 'datePrecision' in metadata;
    if (stated && read.precision === 'day' && !read.calendar) continue;
    const dated = withDatePrecision(metadata, read);
    if (metadata !== undefined || Object.keys(dated).length > 0) value.metadata = dated;
  }
  for (const field of REQUIRED_TEXT[entityType] ?? []) {
    if (written(field) && typeof payload[field] === 'string' && (payload[field] as string).trim() === '') {
      problems.push({ field, message: 'must not be blank' });
    }
  }
  for (const [field, limit] of Object.entries(TEXT_LIMITS)) {
    const text = payload[field];
    if (written(field) && typeof text === 'string' && text.length > limit) {
      problems.push({ field, message: `is longer than ${limit} characters` });
    }
  }
  if (entityType === 'relationship') {
    for (const field of ['weight', 'confidence']) {
      const figure = payload[field];
      if (written(field) && typeof figure === 'number' && (figure < 0 || figure > 1)) {
        problems.push({ field, message: 'must be between 0 and 1' });
      }
    }
    if (written('relationship_type') && !(LINK_TYPES as readonly unknown[]).includes(payload.relationship_type)) {
      problems.push({ field: 'relationship_type', message: `must be one of ${LINK_TYPES.join(', ')}` });
    }
  }
  if (
    entityType === 'arc' &&
    written('level') &&
    !(Number.isInteger(payload.level) && (payload.level as number) >= 0)
  ) {
    problems.push({ field: 'level', message: 'must be a whole number, 0 or more' });
  }
  return { value, problems };
}
