import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  SUGGESTION_FEEDBACK_DIRECTORY,
  SuggestionFeedbackFullError,
  SuggestionFeedbackRepository,
  copySuggestionFeedback,
  removeSuggestionFeedback,
} from './SuggestionFeedbackRepository';

describe('SuggestionFeedbackRepository', () => {
  let dataDir: string;
  const fileOf = (graphId: string) => path.join(dataDir, SUGGESTION_FEEDBACK_DIRECTORY, `${graphId}.json`);

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'suggestion-feedback-'));
  });

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  it('holds a rejection either way round, and forgets it either way round', async () => {
    const repository = new SuggestionFeedbackRepository({ dataDir });
    await repository.record('g', { causeEventId: 'a', effectEventId: 'b', rejected: true });
    const rejected = await repository.rejectedPairs('g');
    expect(rejected('a', 'b')).toBe(true);
    expect(rejected('b', 'a')).toBe(true);
    expect(rejected('a', 'c')).toBe(false);

    expect(await repository.remove('g', 'b', 'a')).toBe(true);
    expect((await repository.rejectedPairs('g'))('a', 'b')).toBe(false);
    expect(await repository.remove('g', 'a', 'b')).toBe(false);
  });

  it('keeps no more pairs than its limit, but still updates a pair it holds', async () => {
    const repository = new SuggestionFeedbackRepository({ dataDir, maxRecords: 2 });
    await repository.record('g', { causeEventId: 'a', effectEventId: 'b', rejected: true });
    await repository.record('g', { causeEventId: 'a', effectEventId: 'c', rating: 'helpful' });
    await expect(repository.record('g', { causeEventId: 'b', effectEventId: 'c', rejected: true })).rejects.toBeInstanceOf(
      SuggestionFeedbackFullError
    );
    await expect(repository.record('g', { causeEventId: 'a', effectEventId: 'c', rejected: true })).resolves.toMatchObject({
      rejected: true,
      rating: 'helpful',
    });
    // Another graph has its own room.
    await expect(repository.record('h', { causeEventId: 'b', effectEventId: 'c', rejected: true })).resolves.toBeDefined();
  });

  it('reads a file it cannot parse as empty, and moves it aside before writing over it', async () => {
    await fs.mkdir(path.dirname(fileOf('g')), { recursive: true });
    await fs.writeFile(fileOf('g'), 'not json');
    const repository = new SuggestionFeedbackRepository({ dataDir });
    expect(await repository.list('g')).toEqual([]);
    expect((await repository.rejectedPairs('g'))('a', 'b')).toBe(false);

    await repository.record('g', { causeEventId: 'a', effectEventId: 'b', rejected: true });
    const names = await fs.readdir(path.dirname(fileOf('g')));
    const aside = names.filter((name) => name.startsWith('g.json.corrupt-'));
    expect(aside).toHaveLength(1);
    expect(await fs.readFile(path.join(path.dirname(fileOf('g')), aside[0]!), 'utf-8')).toBe('not json');
    expect((await repository.rejectedPairs('g'))('a', 'b')).toBe(true);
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
});
