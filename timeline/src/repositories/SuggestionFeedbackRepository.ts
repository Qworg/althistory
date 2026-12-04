/**
 * What people said about the causal links the graph suggested (Req 12.4).
 *
 * One JSON file per graph under `<dataDir>/suggestion-feedback/<graphId>.json`,
 * in every mode, like the jobs and the API keys: cloud mode keeps this state
 * in files too, which is why it runs as one replica (`CLOUD_SINGLE_REPLICA_STATE`).
 *
 * A record is kept per suggested pair (cause, effect). A pair someone rejected
 * is not suggested again in that graph, either way round (the graph's own
 * links are left out either way round too); a rating and its comments are
 * kept with the pair for whoever tunes the suggestions next. Removing the
 * record undoes it.
 *
 * Lifecycle: a branch or a full copy of a graph carries its feedback (the
 * events keep their ids); a partial copy, an export and an import do not.
 * Removing a graph for good removes its file.
 */

import * as fs from 'fs';
import * as path from 'path';
import { writeFileAtomically } from '../utils/atomicWrite';
import { AppError, ValidationError } from '../utils/errors';
import { createLogger } from '../utils/logger';

const logger = createLogger('SuggestionFeedback');

export const SUGGESTION_FEEDBACK_DIRECTORY = 'suggestion-feedback';

export const SUGGESTION_RATINGS = ['helpful', 'not_helpful', 'needs_improvement'] as const;
export type SuggestionRating = (typeof SUGGESTION_RATINGS)[number];

export function isSuggestionRating(value: unknown): value is SuggestionRating {
  return (SUGGESTION_RATINGS as readonly unknown[]).includes(value);
}

/** The longest comment or improvement note kept, in characters. */
export const SUGGESTION_FEEDBACK_TEXT_LIMIT = 2000;

/** The most pairs a graph keeps feedback on. Past it, new feedback is refused (409). */
export const SUGGESTION_FEEDBACK_LIMIT = 10_000;

/** The graph already holds feedback on as many pairs as it keeps. */
export class SuggestionFeedbackFullError extends AppError {
  readonly statusCode = 409;
  readonly isOperational = true;

  constructor(limit: number = SUGGESTION_FEEDBACK_LIMIT) {
    super(
      `This graph already holds feedback on ${limit} suggested links, the most it keeps. ` +
        'Remove some (DELETE /api/causal/suggestions/feedback) before adding more.'
    );
  }
}

/** What a person says about one suggested link. */
export interface SuggestionFeedbackInput {
  causeEventId: string;
  effectEventId: string;
  /** The suggestion was rejected: the pair is not suggested again, either way round. */
  rejected?: boolean;
  rating?: SuggestionRating;
  comment?: string;
  improvementSuggestion?: string;
}

/** What is kept for one suggested pair. */
export interface SuggestionFeedbackRecord {
  causeEventId: string;
  effectEventId: string;
  /** Once rejected, until the record is removed: a later rating does not bring the suggestion back. */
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
  /** The most pairs a graph keeps feedback on. Defaults to {@link SUGGESTION_FEEDBACK_LIMIT}. */
  maxRecords?: number;
}

const pairKey = (causeEventId: string, effectEventId: string): string =>
  `${causeEventId}\u0000${effectEventId}`;

/**
 * The rule `assertSafeGraphId` (utils/GraphContextStore) applies to a graph id
 * that names a file. Repeated rather than imported: that module reads the
 * configuration as it loads, which this one, loaded by GraphRepository, must not.
 */
const SAFE_FILE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function assertSafeGraphId(graphId: string): void {
  if (typeof graphId !== 'string' || !SAFE_FILE_ID.test(graphId)) {
    throw new ValidationError(`Unsafe graph id: ${JSON.stringify(graphId)}`, 'graphId', graphId);
  }
}

/** The file a graph's suggestion feedback is kept in. */
export function suggestionFeedbackFile(dataDir: string, graphId: string): string {
  assertSafeGraphId(graphId);
  return path.join(dataDir, SUGGESTION_FEEDBACK_DIRECTORY, `${graphId}.json`);
}

/** Give `toGraphId` the feedback `fromGraphId` has (a branch or a full copy). Nothing to copy is no error. */
export async function copySuggestionFeedback(dataDir: string, fromGraphId: string, toGraphId: string): Promise<void> {
  // A graph whose id is not safe in a file name never had feedback kept.
  if (!SAFE_FILE_ID.test(fromGraphId)) return;
  const from = suggestionFeedbackFile(dataDir, fromGraphId);
  const to = suggestionFeedbackFile(dataDir, toGraphId);
  let text: string;
  try {
    text = await fs.promises.readFile(from, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  await writeFileAtomically(to, text);
}

/** Remove a graph's feedback file (the graph is gone for good). */
export async function removeSuggestionFeedback(dataDir: string, graphId: string): Promise<void> {
  if (!SAFE_FILE_ID.test(graphId)) return;
  await fs.promises.rm(suggestionFeedbackFile(dataDir, graphId), { force: true });
}

interface LoadedFeedback {
  records: Map<string, SuggestionFeedbackRecord>;
  /** The file could not be read: it is moved aside before the next write. */
  corrupt: boolean;
}

export class SuggestionFeedbackRepository {
  private readonly dataDir: string;
  private readonly maxRecords: number;
  /** Each graph's writes, one after another, so two never interleave in the file. */
  private readonly writes = new Map<string, Promise<unknown>>();

  constructor(config: SuggestionFeedbackRepositoryConfig) {
    this.dataDir = config.dataDir;
    this.maxRecords = config.maxRecords ?? SUGGESTION_FEEDBACK_LIMIT;
  }

  /** The feedback given in a graph, one record per pair. */
  async list(graphId: string): Promise<SuggestionFeedbackRecord[]> {
    return [...(await this.recordsOf(graphId)).records.values()].map((record) => ({ ...record }));
  }

  /**
   * Whether a pair was rejected in a graph, either way round, as a function
   * the suggestion scan can ask for each pair it considers.
   */
  async rejectedPairs(graphId: string): Promise<(causeEventId: string, effectEventId: string) => boolean> {
    const { records } = await this.recordsOf(graphId);
    const rejected = new Set<string>();
    for (const record of records.values()) {
      if (!record.rejected) continue;
      rejected.add(pairKey(record.causeEventId, record.effectEventId));
      rejected.add(pairKey(record.effectEventId, record.causeEventId));
    }
    return (causeEventId, effectEventId) => rejected.has(pairKey(causeEventId, effectEventId));
  }

  /** Keep what was said about a pair, over what was said about it before. */
  async record(graphId: string, input: SuggestionFeedbackInput, now: Date = new Date()): Promise<SuggestionFeedbackRecord> {
    assertSafeGraphId(graphId);
    return this.serially(graphId, async () => {
      const loaded = await this.recordsOf(graphId);
      const key = pairKey(input.causeEventId, input.effectEventId);
      const previous = loaded.records.get(key);
      if (!previous && loaded.records.size >= this.maxRecords) {
        throw new SuggestionFeedbackFullError(this.maxRecords);
      }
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
      const updated = new Map(loaded.records);
      updated.set(key, next);
      await this.persist(graphId, loaded, updated);
      return { ...next };
    });
  }

  /**
   * Forget what was said about a pair, either way round: a rejected pair can
   * be suggested again. Answers whether there was anything to forget.
   */
  async remove(graphId: string, causeEventId: string, effectEventId: string): Promise<boolean> {
    assertSafeGraphId(graphId);
    return this.serially(graphId, async () => {
      const loaded = await this.recordsOf(graphId);
      const updated = new Map(loaded.records);
      const removed =
        updated.delete(pairKey(causeEventId, effectEventId)) ||
        updated.delete(pairKey(effectEventId, causeEventId));
      if (!removed) return false;
      await this.persist(graphId, loaded, updated);
      return true;
    });
  }

  private serially<T>(graphId: string, run: () => Promise<T>): Promise<T> {
    const previousWrite = this.writes.get(graphId) ?? Promise.resolve();
    const write = previousWrite.then(run, run);
    this.writes.set(graphId, write.catch(() => undefined));
    return write;
  }

  /**
   * A graph's records, read from its file each time: the file is small (at
   * most {@link SUGGESTION_FEEDBACK_LIMIT} records), and a graph's branch,
   * copy or removal changes the files without passing through here, so a
   * copy held in memory would go stale.
   */
  private async recordsOf(graphId: string): Promise<LoadedFeedback> {
    const records = new Map<string, SuggestionFeedbackRecord>();
    const file = suggestionFeedbackFile(this.dataDir, graphId);
    let text: string;
    try {
      text = await fs.promises.readFile(file, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { records, corrupt: false };
      throw error;
    }
    let parsed: Partial<FeedbackFile>;
    try {
      parsed = JSON.parse(text) as Partial<FeedbackFile>;
      if (typeof parsed !== 'object' || parsed === null) throw new Error('not an object');
    } catch (error) {
      // Not a reason to fail every suggestion request for the graph: it reads
      // as no feedback, and the file is kept (moved aside) at the next write.
      logger.warn('Suggestion feedback file could not be read; treating it as empty', {
        graphId,
        file,
        error: error instanceof Error ? error.message : String(error),
      });
      return { records, corrupt: true };
    }
    for (const record of Array.isArray(parsed.records) ? parsed.records : []) {
      if (typeof record?.causeEventId !== 'string' || typeof record?.effectEventId !== 'string') continue;
      records.set(pairKey(record.causeEventId, record.effectEventId), record);
    }
    return { records, corrupt: false };
  }

  private async persist(
    graphId: string,
    loaded: LoadedFeedback,
    records: Map<string, SuggestionFeedbackRecord>
  ): Promise<void> {
    const file = suggestionFeedbackFile(this.dataDir, graphId);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    if (loaded.corrupt) {
      // The unreadable file is evidence: it is kept beside, not overwritten.
      const aside = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      await fs.promises.rename(file, aside).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      logger.warn('Moved an unreadable suggestion feedback file aside', { graphId, aside });
    }
    const content: FeedbackFile = { version: 1, records: [...records.values()] };
    await writeFileAtomically(file, JSON.stringify(content, null, 2));
  }

  /** Give `toGraphId` the feedback `fromGraphId` has (a full copy of the graph). */
  async copyTo(fromGraphId: string, toGraphId: string): Promise<void> {
    await this.serially(toGraphId, () => copySuggestionFeedback(this.dataDir, fromGraphId, toGraphId));
  }
}
