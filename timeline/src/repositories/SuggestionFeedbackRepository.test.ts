import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as nodeFs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  SUGGESTION_FEEDBACK_DIRECTORY,
  SUGGESTION_FEEDBACK_TEXT_LIMIT,
  SuggestionFeedbackFullError,
  SuggestionFeedbackRepository,
  copySuggestionFeedback,
  removeSuggestionFeedback,
} from './SuggestionFeedbackRepository';
import { NotFoundError, ValidationError } from '@/utils/errors';

describe('SuggestionFeedbackRepository', () => {
  let dataDir: string;
  const fileOf = (graphId: string) => path.join(dataDir, SUGGESTION_FEEDBACK_DIRECTORY, `${graphId}.json`);
  const directory = () => path.join(dataDir, SUGGESTION_FEEDBACK_DIRECTORY);

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'suggestion-feedback-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  it('holds a rejection either way round, and takes it back either way round', async () => {
    const repository = new SuggestionFeedbackRepository({ dataDir });
    await repository.record('g', { causeEventId: 'a', effectEventId: 'b', rejected: true });
    const rejected = await repository.rejectedPairs('g');
    expect(rejected('a', 'b')).toBe(true);
    expect(rejected('b', 'a')).toBe(true);
    expect(rejected('a', 'c')).toBe(false);

    expect(await repository.remove('g', 'b', 'a')).toEqual({ changed: true, remaining: [] });
    expect((await repository.rejectedPairs('g'))('a', 'b')).toBe(false);
    // A record with nothing left in it goes.
    expect(await repository.list('g')).toEqual([]);
    expect(await repository.remove('g', 'a', 'b')).toEqual({ changed: false, remaining: [] });
  });

  it('takes back only the rejection, keeping the rating and the comments; `all` forgets the pair', async () => {
    const repository = new SuggestionFeedbackRepository({ dataDir });
    await repository.record('g', {
      causeEventId: 'a',
      effectEventId: 'b',
      rating: 'needs_improvement',
      comment: 'Close',
    });
    await repository.record('g', { causeEventId: 'a', effectEventId: 'b', rejected: true });

    const undone = await repository.remove('g', 'a', 'b');
    expect(undone.changed).toBe(true);
    expect(undone.remaining).toEqual([
      expect.objectContaining({
        causeEventId: 'a',
        effectEventId: 'b',
        rejected: false,
        rating: 'needs_improvement',
        comment: 'Close',
      }),
    ]);
    expect((await repository.rejectedPairs('g'))('a', 'b')).toBe(false);
    // Nothing more to take back, but the rating is still there.
    expect(await repository.remove('g', 'a', 'b')).toMatchObject({
      changed: false,
      remaining: [expect.objectContaining({ rating: 'needs_improvement' })],
    });

    expect(await repository.remove('g', 'a', 'b', 'all')).toEqual({ changed: true, remaining: [] });
    expect(await repository.list('g')).toEqual([]);
  });

  it('takes back a pair given feedback both ways round in both records', async () => {
    const repository = new SuggestionFeedbackRepository({ dataDir });
    await repository.record('g', { causeEventId: 'a', effectEventId: 'b', rejected: true });
    await repository.record('g', { causeEventId: 'b', effectEventId: 'a', rejected: true });
    expect((await repository.remove('g', 'a', 'b')).changed).toBe(true);
    expect((await repository.rejectedPairs('g'))('b', 'a')).toBe(false);
    expect(await repository.list('g')).toEqual([]);

    await repository.record('g', { causeEventId: 'a', effectEventId: 'b', rating: 'helpful' });
    await repository.record('g', { causeEventId: 'b', effectEventId: 'a', rating: 'helpful' });
    await repository.remove('g', 'b', 'a', 'all');
    expect(await repository.list('g')).toEqual([]);
  });

  it('keeps no more pairs than its limit, but still updates a pair it holds', async () => {
    const repository = new SuggestionFeedbackRepository({ dataDir, maxRecords: 2 });
    await repository.record('g', { causeEventId: 'a', effectEventId: 'b', rejected: true });
    await repository.record('g', { causeEventId: 'a', effectEventId: 'c', rating: 'helpful' });
    await expect(
      repository.record('g', { causeEventId: 'b', effectEventId: 'c', rejected: true })
    ).rejects.toBeInstanceOf(SuggestionFeedbackFullError);
    await expect(
      repository.record('g', { causeEventId: 'a', effectEventId: 'c', rejected: true })
    ).resolves.toMatchObject({
      rejected: true,
      rating: 'helpful',
    });
    // Another graph has its own room.
    await expect(
      repository.record('h', { causeEventId: 'b', effectEventId: 'c', rejected: true })
    ).resolves.toBeDefined();
  });

  it.each([['not json'], ['{}'], ['[]'], ['{"records":"x"}'], ['null']])(
    'reads %s as empty, and moves it aside before writing over it',
    async (content) => {
      await fs.mkdir(directory(), { recursive: true });
      await fs.writeFile(fileOf('g'), content);
      const repository = new SuggestionFeedbackRepository({ dataDir });
      expect(await repository.list('g')).toEqual([]);
      expect((await repository.rejectedPairs('g'))('a', 'b')).toBe(false);

      await repository.record('g', { causeEventId: 'a', effectEventId: 'b', rejected: true });
      const aside = (await fs.readdir(directory())).filter((name) => name.startsWith('g.json.corrupt-'));
      expect(aside).toHaveLength(1);
      expect(await fs.readFile(path.join(directory(), aside[0]!), 'utf-8')).toBe(content);
      expect((await repository.rejectedPairs('g'))('a', 'b')).toBe(true);
    }
  );

  it('parses a file once while it is unchanged, and again when it is replaced beside it', async () => {
    const repository = new SuggestionFeedbackRepository({ dataDir });
    await repository.record('g', { causeEventId: 'a', effectEventId: 'b', rejected: true });
    const reads = vi.spyOn(nodeFs.promises, 'readFile');
    await repository.rejectedPairs('g');
    await repository.rejectedPairs('g');
    await repository.list('g');
    expect(reads).toHaveBeenCalledTimes(1);

    // Another repository (or a copy) writes it.
    await new SuggestionFeedbackRepository({ dataDir }).record('g', {
      causeEventId: 'c',
      effectEventId: 'd',
      rejected: true,
    });
    expect((await repository.rejectedPairs('g'))('c', 'd')).toBe(true);
  });

  it('sees a write made beside it in this process even when the file looks the same from outside', async () => {
    const repository = new SuggestionFeedbackRepository({ dataDir });
    await repository.record('g', { causeEventId: 'a', effectEventId: 'b', rejected: true });
    // A file system whose inode, size and time do not show the replacement.
    const stat = await fs.stat(fileOf('g'));
    vi.spyOn(nodeFs.promises, 'stat').mockResolvedValue(stat);
    expect((await repository.rejectedPairs('g'))('a', 'b')).toBe(true);

    await new SuggestionFeedbackRepository({ dataDir }).remove('g', 'a', 'b');
    expect((await repository.rejectedPairs('g'))('a', 'b')).toBe(false);
    await new SuggestionFeedbackRepository({ dataDir }).record('h', {
      causeEventId: 'c',
      effectEventId: 'd',
      rejected: true,
    });
    await copySuggestionFeedback(dataDir, 'h', 'g');
    expect((await repository.rejectedPairs('g'))('c', 'd')).toBe(true);
  });

  it('keeps no longer a text than the limit, whoever calls it', async () => {
    const repository = new SuggestionFeedbackRepository({ dataDir });
    const long = 'x'.repeat(SUGGESTION_FEEDBACK_TEXT_LIMIT + 1);
    await expect(
      repository.record('g', { causeEventId: 'a', effectEventId: 'b', comment: long })
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      repository.record('g', { causeEventId: 'a', effectEventId: 'b', improvementSuggestion: long })
    ).rejects.toBeInstanceOf(ValidationError);
    expect(await repository.list('g')).toEqual([]);
    await expect(
      repository.record('g', {
        causeEventId: 'a',
        effectEventId: 'b',
        comment: 'x'.repeat(SUGGESTION_FEEDBACK_TEXT_LIMIT),
      })
    ).resolves.toBeDefined();
  });

  it('sees a copy or a removal made beside it', async () => {
    const repository = new SuggestionFeedbackRepository({ dataDir });
    await repository.record('g', { causeEventId: 'a', effectEventId: 'b', rejected: true });
    expect((await repository.rejectedPairs('copy'))('a', 'b')).toBe(false);
    await copySuggestionFeedback(dataDir, 'g', 'copy');
    expect((await repository.rejectedPairs('copy'))('a', 'b')).toBe(true);
    await removeSuggestionFeedback(dataDir, 'g');
    expect(await repository.list('g')).toEqual([]);
    // Nothing to copy or remove is no error.
    await copySuggestionFeedback(dataDir, 'none', 'other');
    await removeSuggestionFeedback(dataDir, 'none');
    await expect(fs.access(fileOf('other'))).rejects.toThrow();
  });

  it('removes a graph for good: its copies kept aside go too, and a write queued before is not let back', async () => {
    const repository = new SuggestionFeedbackRepository({ dataDir });
    await repository.record('g', { causeEventId: 'a', effectEventId: 'b', rejected: true });
    await fs.writeFile(`${fileOf('g')}.corrupt-2026-01-01T00-00-00-000Z`, 'old');
    await fs.writeFile(`${fileOf('gx')}.corrupt-2026-01-01T00-00-00-000Z`, 'another graph');

    // Two writes queued, then the graph removed before they run.
    const first = expect(
      repository.record('g', { causeEventId: 'c', effectEventId: 'd', rejected: true })
    ).rejects.toBeInstanceOf(NotFoundError);
    const second = expect(repository.remove('g', 'a', 'b')).rejects.toBeInstanceOf(NotFoundError);
    await removeSuggestionFeedback(dataDir, 'g');
    await first;
    await second;
    await expect(
      repository.record('g', { causeEventId: 'e', effectEventId: 'f', rejected: true })
    ).rejects.toBeInstanceOf(NotFoundError);

    expect((await fs.readdir(directory())).sort()).toEqual(['gx.json.corrupt-2026-01-01T00-00-00-000Z']);
    // Nor does a copy into it bring it back.
    await repository.record('h', { causeEventId: 'a', effectEventId: 'b', rejected: true });
    await copySuggestionFeedback(dataDir, 'h', 'g');
    await expect(fs.access(fileOf('g'))).rejects.toThrow();
  });
});
