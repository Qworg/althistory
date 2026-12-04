/**
 * What people said about the causal links the graph suggested (Req 12.4).
 *
 * One JSON file per graph under `<dataDir>/suggestion-feedback/<graphId>.json`,
 * in every mode, like the jobs and the API keys: cloud mode keeps this state
 * in files too, which is why it runs as one replica (`CLOUD_SINGLE_REPLICA_STATE`).
 *
 * A record is kept per suggested pair (cause, effect). A pair someone rejected
 * is not suggested again in that graph; a rating and its comments are kept
 * with the pair for whoever tunes the suggestions next.
 */

import * as fs from 'fs';
import * as path from 'path';
import { writeFileAtomically } from '../utils/atomicWrite';
import { assertSafeGraphId } from '../utils/GraphContextStore';

export const SUGGESTION_FEEDBACK_DIRECTORY = 'suggestion-feedback';

export const SUGGESTION_RATINGS = ['helpful', 'not_helpful', 'needs_improvement'] as const;
export type SuggestionRating = (typeof SUGGESTION_RATINGS)[number];

export function isSuggestionRating(value: unknown): value is SuggestionRating {
  return (SUGGESTION_RATINGS as readonly unknown[]).includes(value);
}

/** The longest comment or improvement note kept, in characters. */
export const SUGGESTION_FEEDBACK_TEXT_LIMIT = 2000;

/** What a person says about one suggested link. */
export interface SuggestionFeedbackInput {
  causeEventId: string;
  effectEventId: string;
  /** The suggestion was rejected: it is not suggested again. */
  rejected?: boolean;
  rating?: SuggestionRating;
  comment?: string;
  improvementSuggestion?: string;
}

/** What is kept for one suggested pair. */
export interface SuggestionFeedbackRecord {
  causeEventId: string;
  effectEventId: string;
  /** Once rejected, always: a later rating does not bring the suggestion back. */
  rejected: boolean;
  rating?: SuggestionRating;
  comment?: string;
  improvementSuggestion?: string;
  /** ISO 8601: when the pair was first given feedback, and when last. */
  createdAt: string;
  updatedAt: string;
}

interface FeedbackFile {
  version: 1;
  records: SuggestionFeedbackRecord[];
}

export interface SuggestionFeedbackRepositoryConfig {
  dataDir: string;
}

const pairKey = (causeEventId: string, effectEventId: string): string =>
  `${causeEventId}\u0000${effectEventId}`;

export class SuggestionFeedbackRepository {
  private readonly directory: string;
  /** Each graph's records, read from its file once. */
  private readonly loaded = new Map<string, Promise<Map<string, SuggestionFeedbackRecord>>>();
  /** Each graph's writes, one after another, so two never interleave in the file. */
  private readonly writes = new Map<string, Promise<unknown>>();

  constructor(config: SuggestionFeedbackRepositoryConfig) {
    this.directory = path.join(config.dataDir, SUGGESTION_FEEDBACK_DIRECTORY);
  }

  /** The feedback given in a graph, one record per pair. */
  async list(graphId: string): Promise<SuggestionFeedbackRecord[]> {
    return [...(await this.recordsOf(graphId)).values()].map((record) => ({ ...record }));
  }

  /**
   * Whether a pair was rejected in a graph, as a function the suggestion scan
   * can ask for each pair it considers.
   */
  async rejectedPairs(graphId: string): Promise<(causeEventId: string, effectEventId: string) => boolean> {
    const records = await this.recordsOf(graphId);
    const rejected = new Set<string>();
    for (const [key, record] of records) if (record.rejected) rejected.add(key);
    return (causeEventId, effectEventId) => rejected.has(pairKey(causeEventId, effectEventId));
  }

  /** Keep what was said about a pair, over what was said about it before. */
  async record(graphId: string, input: SuggestionFeedbackInput, now: Date = new Date()): Promise<SuggestionFeedbackRecord> {
    assertSafeGraphId(graphId);
    const run = async (): Promise<SuggestionFeedbackRecord> => {
      const records = await this.recordsOf(graphId);
      const key = pairKey(input.causeEventId, input.effectEventId);
      const previous = records.get(key);
      const at = now.toISOString();
      // What is said now replaces what was said before, field by field.
      const rating = input.rating ?? previous?.rating;
      const comment = input.comment ?? previous?.comment;
      const improvementSuggestion = input.improvementSuggestion ?? previous?.improvementSuggestion;
      const next: SuggestionFeedbackRecord = {
        causeEventId: input.causeEventId,
        effectEventId: input.effectEventId,
        rejected: (previous?.rejected ?? false) || input.rejected === true,
        ...(rating !== undefined ? { rating } : {}),
        ...(comment !== undefined ? { comment } : {}),
        ...(improvementSuggestion !== undefined ? { improvementSuggestion } : {}),
        createdAt: previous?.createdAt ?? at,
        updatedAt: at,
      };
      const updated = new Map(records);
      updated.set(key, next);
      await this.persist(graphId, updated);
      // Only once it is on the disk does the answer change.
      this.loaded.set(graphId, Promise.resolve(updated));
      return { ...next };
    };
    const previousWrite = this.writes.get(graphId) ?? Promise.resolve();
    const write = previousWrite.then(run, run);
    this.writes.set(graphId, write.catch(() => undefined));
    return write;
  }

  private fileOf(graphId: string): string {
    assertSafeGraphId(graphId);
    return path.join(this.directory, `${graphId}.json`);
  }

  private recordsOf(graphId: string): Promise<Map<string, SuggestionFeedbackRecord>> {
    let records = this.loaded.get(graphId);
    if (!records) {
      records = this.read(graphId);
      this.loaded.set(graphId, records);
      // A read that failed is tried again next time rather than remembered.
      records.catch(() => this.loaded.delete(graphId));
    }
    return records;
  }

  private async read(graphId: string): Promise<Map<string, SuggestionFeedbackRecord>> {
    const records = new Map<string, SuggestionFeedbackRecord>();
    let text: string;
    try {
      text = await fs.promises.readFile(this.fileOf(graphId), 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return records;
      throw error;
    }
    const parsed = JSON.parse(text) as Partial<FeedbackFile>;
    for (const record of Array.isArray(parsed.records) ? parsed.records : []) {
      if (typeof record?.causeEventId !== 'string' || typeof record?.effectEventId !== 'string') continue;
      records.set(pairKey(record.causeEventId, record.effectEventId), record);
    }
    return records;
  }

  private async persist(graphId: string, records: Map<string, SuggestionFeedbackRecord>): Promise<void> {
    await fs.promises.mkdir(this.directory, { recursive: true });
    const file: FeedbackFile = { version: 1, records: [...records.values()] };
    await writeFileAtomically(this.fileOf(graphId), JSON.stringify(file, null, 2));
  }
}
