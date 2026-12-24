import { describe, expect, it } from 'vitest';
import type { VersionRef } from '../models/Graph';
import { versionMatches } from './versionSearch';

const link = (id: string) => ({ type: 'relationship' as const, id, hash: id });
const version: VersionRef = {
  graphId: 'g',
  version: 12,
  timestamp: '2026-01-01T00:00:00Z',
  parentVersion: 11,
  operation: 'rollback',
  description: 'Rollback to version 3',
  label: 'Before the strike',
  changes: { added: [link('a'), link('b')], modified: [], deleted: [{ type: 'event', id: 'e', hash: 'e' }] },
  treeHash: 't',
};

describe('versionMatches', () => {
  it.each([
    '12',
    'v12',
    'Version 12',
    'before the STRIKE',
    ' rollback ',
    'restored',
    '2 links added',
    '1 event deleted',
  ])('finds it by %j', (query) => expect(versionMatches(version, query)).toBe(true));

  it.each([
    ['Imported 4 events, 0 arcs, 2 relationships', 'imported 4 events and 2 links from a file'],
    ['Imported 1 events, 0 arcs, 0 relationships (deleted 3 entities)', '1 event in it; 1 event removed'],
    ['Merged from The Engine Age', 'merged “the engine age”'],
    ['Rollback to version 3', 'restored version 3'],
    ['create relationship local_17', 'added a link'],
    ['', 'an earlier version'],
  ])('finds %j by what the app shows for it', (description, query) =>
    expect(versionMatches({ ...version, description }, query)).toBe(true)
  );

  it.each(['v13', 'merged', 'from a file', '1 link added', 'treaty'])('does not find it by %j', (query) =>
    expect(versionMatches(version, query)).toBe(false)
  );
});
