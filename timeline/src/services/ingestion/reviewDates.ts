/**
 * The dates of a review whose text was read with other calendars than the
 * graph it goes into has now (#177): the graph was given new calendars since,
 * or the review is approved into another graph. The review holds moments, and
 * what a reviewer saw and the text says is a date, so each date is read again
 * in the graph's calendars. One they do not have is taken off its row, for the
 * reviewer to write anew: never placed where it would read as another date.
 */

import {
  type ShownMoment,
  type WorldCalendarSet,
  calendarsAgree,
  isoOfAxisTime,
  sameDateIn,
  shownMoment,
  toAxisTime,
} from '@althistory/calendar';
import type { ExtractedArc, ExtractedEvent, ExtractionResult, ValidationIssue } from './types';

/** A date of the review that the graph's calendars do not have. */
export interface LostDate {
  tempId: string;
  type: 'event' | 'arc';
  field: 'timestamp' | 'start_time' | 'end_time';
  /** The date as it was read. */
  written: string;
  reason: string;
}

/**
 * The extraction with its dates in the calendars `to`. As it is when it was
 * read with none (its dates are moments of the plain calendar), or with
 * calendars that place each date alike.
 */
export function datedFor(
  extraction: ExtractionResult,
  from: WorldCalendarSet | undefined,
  to: WorldCalendarSet | undefined
): { extraction: ExtractionResult; lost: LostDate[] } {
  if (!from || calendarsAgree(from, to ?? null)) return { extraction, lost: [] };
  const lost: LostDate[] = [];
  const read = (
    row: Pick<LostDate, 'tempId' | 'type' | 'field'>,
    text: string,
    known: Omit<ShownMoment, 'at'>
  ): { iso: string; calendar?: string } => {
    const at = toAxisTime(text);
    if (at === null) return { iso: text };
    const moment = { at, ...known };
    const there = to
      ? sameDateIn(moment, from, to)
      : { ok: false as const, reason: 'the graph has no world calendar, so give the date as ISO 8601' };
    if (there.ok) return { iso: isoOfAxisTime(there.at), calendar: there.calendar };
    lost.push({ ...row, written: shownMoment(moment, from), reason: there.reason });
    return { iso: '' };
  };
  const event = (held: ExtractedEvent): ExtractedEvent => {
    const { iso, calendar } = read({ tempId: held.tempId, type: 'event', field: 'timestamp' }, held.timestamp, {
      precision: held.datePrecision,
      calendar: held.dateCalendar,
    });
    if (!iso) return { ...held, timestamp: '', datePrecision: undefined, dateCalendar: undefined };
    return { ...held, timestamp: iso, ...(held.dateCalendar ? { dateCalendar: calendar } : {}) };
  };
  const arc = (held: ExtractedArc): ExtractedArc => {
    const row = { tempId: held.tempId, type: 'arc' as const };
    return {
      ...held,
      start_time: read({ ...row, field: 'start_time' }, held.start_time, {}).iso,
      end_time: read({ ...row, field: 'end_time' }, held.end_time, { end: true }).iso,
    };
  };
  return { extraction: { ...extraction, events: extraction.events.map(event), arcs: extraction.arcs.map(arc) }, lost };
}

/** What the review says on the row of a date that was lost. */
export const lostDateIssue = ({ tempId, type, written, reason }: LostDate): ValidationIssue => ({
  entityTempId: tempId,
  entityType: type,
  severity: 'error',
  message: `Its date was read as “${written}”, which the graph's calendar does not have (${reason}). Write its date again to import it`,
});
