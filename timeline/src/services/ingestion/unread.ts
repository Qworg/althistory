import type { ExtractionResult } from './types';

/** Text that became no event, and why, for a caller with no review screen. */
export interface UnreadText {
  sentences: number;
  reason: string;
  impossibleDates?: Array<{ date: string; sentence: string }>;
}

export function describeUnread(extraction: Partial<ExtractionResult>): UnreadText | undefined {
  const undated = (extraction.events ?? []).filter((event) => !event.timestamp).length;
  const sentences = (extraction.skippedSentences ?? 0) + undated;
  if (sentences === 0) return undefined;
  const reason = undated
    ? "No date could be read. The pattern reader reads only dates written in the world's notation: add them, or configure a language model."
    : 'No date could be read in these sentences. Add dates, or configure a language model.';
  const impossible = extraction.impossibleDates;
  return { sentences, reason, ...(impossible?.length ? { impossibleDates: impossible } : {}) };
}
