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
 * kept with the pair for whoever tunes the suggestions next. Taking the
 * rejection back keeps the rating and the comments; forgetting the pair
 * drops everything.
 *
 * Lifecycle: a branch or a full copy of a graph carries its feedback (the
 * events keep their ids); a partial copy, an export and an import do not.
 * Removing a graph for good removes its file, and no write queued before
 * then brings it back.
 */

import * as fs from 'fs';
import * as path from 'path';
import { writeFileAtomically } from '../utils/atomicWrite';
import { AppError, NotFoundError, ValidationError } from '../utils/errors';
import { createLogger } from '../utils/logger';

const logger = createLogger('SuggestionFeedback');

export const SUGGESTION_FEEDBACK_DIRECTORY = 'suggestion-feedback';

export const SUGGESTION_RATINGS = ['helpful', 'not_helpful', 'needs_improvement'] as const;
export type SuggestionRating = (typeof SUGGESTION_RATINGS)[number];

export function isSuggestionRating(value: unknown): value is SuggestionRating {
  return (SUGGESTION_RATINGS as readonly unknown[]).includes(value);
}

/**
 * The longest comment or improvement note kept, in characters (UTF-16 code
 * units, as JavaScript counts them). In the file one can take up to six bytes
 * (JSON writes a control character as `\u0000`), so each text is at most
 * 3,000 bytes there.
 */
export const SUGGESTION_FEEDBACK_TEXT_LIMIT = 500;

/** The most pairs a graph keeps feedback on. Past it, new feedback is refused (409). */
export const SUGGESTION_FEEDBACK_LIMIT = 10_000;

/** The graph already holds feedback on as many pairs as it keeps. */
export class SuggestionFeedbackFullError extends AppError {
  readonly statusCode = 409;
  readonly isOperational = true;

  constructor(limit: number = SUGGESTION_FEEDBACK_LIMIT) {
    super(
      `This graph already holds feedback on ${limit} suggested links, the most it keeps. ` +
        'Forget some (DELETE /api/causal/suggestions/feedback?what=all) before adding more.'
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
  /** Once rejected, until the rejection is taken back: a later rating does not bring the suggestion back. */
  rejected: boolean;
  rating?: SuggestionRating;
  comment?: string;
  improvementSuggestion?: string;
  /** ISO 8601: when the pair was first given feedback, and when last. */
  createdAt: string;
  updatedAt: string;
}

/** What to forget about a pair: its rejection only, or everything said about it. */
export type SuggestionFeedbackScope = 'rejection' | 'all';

/** What taking feedback back did. */
export interface SuggestionFeedbackRemoval {
  /** There was something to take back. */
  changed: boolean;
  /** What is still kept about the pair (either way round). */
  remaining: SuggestionFeedbackRecord[];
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

const pairKey = (causeEventId: string, effectEventId: string): string => `${causeEventId}\u0000${effectEventId}`;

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

/**
 * Each feedback file's changes, one after another, shared by every repository
 * and by the copy and the removal below, so none of them interleave.
 */
const fileQueues = new Map<string, Promise<unknown>>();

/** The files of graphs removed for good: a write queued before the removal finds the graph gone. */
const removedFiles = new Set<string>();

/**
 * How many times this process has written or removed each file. Part of what
 * a parsed file is known by, so a write here is never missed, even one that
 * leaves the file's size and modification time as they were.
 */
const generations = new Map<string, number>();

function changed(file: string): void {
  generations.set(file, (generations.get(file) ?? 0) + 1);
}

function serially<T>(file: string, run: () => Promise<T>): Promise<T> {
  const previous = fileQueues.get(file) ?? Promise.resolve();
  const next = previous.then(run, run);
  const settled = next.catch(() => undefined);
  fileQueues.set(file, settled);
  // Forget a queue once it is idle.
  void settled.then(() => {
    if (fileQueues.get(file) === settled) fileQueues.delete(file);
  });
  return next;
}

/**
 * Give `toGraphId` the feedback `fromGraphId` has (a branch or a full copy).
 * Nothing to copy is no error.
 */
export async function copySuggestionFeedback(dataDir: string, fromGraphId: string, toGraphId: string): Promise<void> {
  // A graph whose id is not safe in a file name never had feedback kept.
  if (!SAFE_FILE_ID.test(fromGraphId)) return;
  const from = suggestionFeedbackFile(dataDir, fromGraphId);
  const to = suggestionFeedbackFile(dataDir, toGraphId);
  const text = await serially(from, async () => {
    try {
      return await fs.promises.readFile(from, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  });
  if (text === null) return;
  await serially(to, async () => {
    if (removedFiles.has(to)) return;
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    try {
      await writeFileAtomically(to, text);
    } finally {
      changed(to);
    }
  });
}

/**
 * Remove a graph's feedback for good (the graph is gone), with any unreadable
 * copies kept aside, after the writes already queued for it.
 */
export async function removeSuggestionFeedback(dataDir: string, graphId: string): Promise<void> {
  if (!SAFE_FILE_ID.test(graphId)) return;
  const file = suggestionFeedbackFile(dataDir, graphId);
  removedFiles.add(file);
  await serially(file, async () => {
    try {
      await fs.promises.rm(file, { force: true });
    } finally {
      changed(file);
    }
    const directory = path.dirname(file);
    const aside = `${path.basename(file)}.corrupt-`;
    // A directory that is not there, or not readable, has nothing aside to remove.
    const names: unknown = await Promise.resolve()
      .then(() => fs.promises.readdir(directory))
      .catch(() => []);
    for (const name of Array.isArray(names) ? names : []) {
      if (typeof name === 'string' && name.startsWith(aside)) {
        await fs.promises.rm(path.join(directory, name), { force: true });
      }
    }
  });
}

interface LoadedFeedback {
  records: Map<string, SuggestionFeedbackRecord>;
  /** The file could not be read: it is moved aside before the next write. */
  corrupt: boolean;
}

/** The parsed records, if the text is a feedback file; `null` if it is not one. */
function parseFeedback(text: string): Map<string, SuggestionFeedbackRecord> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  // Valid JSON of another shape (`{}`, `[]`, `{"records":"x"}`) is not an empty
  // file: it is something else, kept aside like a file that does not parse.
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const records = (parsed as Partial<FeedbackFile>).records;
  if (!Array.isArray(records)) return null;
  const byPair = new Map<string, SuggestionFeedbackRecord>();
  for (const record of records as unknown[]) {
    const candidate = record as Partial<SuggestionFeedbackRecord> | null;
    if (typeof candidate?.causeEventId !== 'string' || typeof candidate?.effectEventId !== 'string') continue;
    byPair.set(pairKey(candidate.causeEventId, candidate.effectEventId), candidate as SuggestionFeedbackRecord);
  }
  return byPair;
}

export class SuggestionFeedbackRepository {
  private readonly dataDir: string;
  private readonly maxRecords: number;
  /**
   * Each file's parsed records, known by the writes this process has made to
   * the file and by its inode, size and modification time. A write, copy or
   * removal made in this process is always seen. A file replaced by another
   * process is seen when one of the three changes, which a same-size
   * replacement within the file system's timestamp resolution may not do.
   * An unchanged file is not parsed on every request.
   */
  private readonly parsed = new Map<string, { stamp: string; loaded: LoadedFeedback }>();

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
  async record(
    graphId: string,
    input: SuggestionFeedbackInput,
    now: Date = new Date()
  ): Promise<SuggestionFeedbackRecord> {
    const file = suggestionFeedbackFile(this.dataDir, graphId);
    for (const field of ['comment', 'improvementSuggestion'] as const) {
      const text = input[field];
      if (text !== undefined && text.length > SUGGESTION_FEEDBACK_TEXT_LIMIT) {
        throw new ValidationError(
          `${field} must be at most ${SUGGESTION_FEEDBACK_TEXT_LIMIT} characters`,
          field,
          text.length
        );
      }
    }
    return serially(file, async () => {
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
   * Take back what was said about a pair, either way round (both records, if
   * it was given feedback both ways). `rejection` takes back only the
   * rejection: the pair can be suggested again, and its rating and comments
   * stay (a record left with nothing in it goes). `all` forgets the pair.
   */
  async remove(
    graphId: string,
    causeEventId: string,
    effectEventId: string,
    scope: SuggestionFeedbackScope = 'rejection',
    now: Date = new Date()
  ): Promise<SuggestionFeedbackRemoval> {
    const file = suggestionFeedbackFile(this.dataDir, graphId);
    return serially(file, async () => {
      const loaded = await this.recordsOf(graphId);
      const updated = new Map(loaded.records);
      let changed = false;
      const remaining: SuggestionFeedbackRecord[] = [];
      for (const key of new Set([pairKey(causeEventId, effectEventId), pairKey(effectEventId, causeEventId)])) {
        const record = updated.get(key);
        if (!record) continue;
        if (scope === 'all') {
          updated.delete(key);
          changed = true;
          continue;
        }
        if (!record.rejected) {
          remaining.push({ ...record });
          continue;
        }
        changed = true;
        const kept: SuggestionFeedbackRecord = { ...record, rejected: false, updatedAt: now.toISOString() };
        if (kept.rating === undefined && kept.comment === undefined && kept.improvementSuggestion === undefined) {
          updated.delete(key);
        } else {
          updated.set(key, kept);
          remaining.push({ ...kept });
        }
      }
      if (changed) await this.persist(graphId, loaded, updated);
      return { changed, remaining };
    });
  }

  /** Give `toGraphId` the feedback `fromGraphId` has (a full copy of the graph). */
  async copyTo(fromGraphId: string, toGraphId: string): Promise<void> {
    await copySuggestionFeedback(this.dataDir, fromGraphId, toGraphId);
  }

  /** A graph's records: parsed again only when its file has changed. */
  private async recordsOf(graphId: string): Promise<LoadedFeedback> {
    const file = suggestionFeedbackFile(this.dataDir, graphId);
    let stamp: string;
    try {
      const stat = await fs.promises.stat(file);
      stamp = `${generations.get(file) ?? 0}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.parsed.delete(file);
      return { records: new Map(), corrupt: false };
    }
    const cached = this.parsed.get(file);
    if (cached?.stamp === stamp) return cached.loaded;

    let text: string;
    try {
      text = await fs.promises.readFile(file, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { records: new Map(), corrupt: false };
      throw error;
    }
    const records = parseFeedback(text);
    let loaded: LoadedFeedback;
    if (records) {
      loaded = { records, corrupt: false };
    } else {
      // Not a reason to fail every suggestion request for the graph: it reads
      // as no feedback, and the file is kept (moved aside) at the next write.
      logger.warn('Suggestion feedback file is not a feedback file; treating it as empty', { graphId, file });
      loaded = { records: new Map(), corrupt: true };
    }
    this.parsed.set(file, { stamp, loaded });
    return loaded;
  }

  private async persist(
    graphId: string,
    loaded: LoadedFeedback,
    records: Map<string, SuggestionFeedbackRecord>
  ): Promise<void> {
    const file = suggestionFeedbackFile(this.dataDir, graphId);
    // The graph was removed for good while this write waited: it is not brought back.
    if (removedFiles.has(file)) {
      throw new NotFoundError(`Graph ${graphId} was removed`, 'Graph', graphId);
    }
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
    try {
      await writeFileAtomically(file, JSON.stringify(content, null, 2));
    } finally {
      changed(file);
      this.parsed.delete(file);
    }
  }
}
