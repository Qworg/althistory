import { describe, expect, it } from 'vitest';
import { judgeCloudDatabase, refusalMessage } from './cloud-database-guard';

// Issue #60: the cloud suites wiped whatever database they were pointed at,
// production included. The guard lets them run only on an empty database or
// on one an earlier cloud run claimed.
describe('judgeCloudDatabase', () => {
  it('claims an empty database', () => {
    expect(judgeCloudDatabase({ nodes: 0, markers: 0 })).toBe('claim');
  });

  it('reuses a database an earlier run claimed, whatever it left behind', () => {
    expect(judgeCloudDatabase({ nodes: 1, markers: 1 })).toBe('reuse');
    expect(judgeCloudDatabase({ nodes: 5000, markers: 1 })).toBe('reuse');
  });

  it('refuses a database that holds nodes it did not create', () => {
    expect(judgeCloudDatabase({ nodes: 1, markers: 0 })).toBe('refuse');
    expect(judgeCloudDatabase({ nodes: 120_000, markers: 0 })).toBe('refuse');
  });

  it('says what it refused and how to get a throwaway database', () => {
    const message = refusalMessage('bolt://neo4j:7687 (database "neo4j")', 42);
    expect(message).toContain('bolt://neo4j:7687');
    expect(message).toContain('42 node(s)');
    expect(message).toContain('./scripts/run-cloud-tests.sh');
  });
});
