import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { cloudTargets, judgeCloudDatabase, refusalMessage } from './cloud-database-guard';
import { resolveCloudTargets, runGuarded, stoppedRunBanner } from './cloud-database-guard.global';

// Issue #60: the cloud suites wiped whatever database they were pointed at,
// production included. The guard lets them run only on an empty database or
// on one an earlier cloud run claimed and that nothing else has written to.
describe('judgeCloudDatabase', () => {
  it('claims an empty database', () => {
    expect(judgeCloudDatabase({ nodes: 0, markers: 0, leftByLastRun: null })).toBe('claim');
  });

  it('refuses a database that holds nodes it did not create', () => {
    expect(judgeCloudDatabase({ nodes: 1, markers: 0, leftByLastRun: null })).toBe('refuse');
    expect(judgeCloudDatabase({ nodes: 120_000, markers: 0, leftByLastRun: null })).toBe('refuse');
  });

  it('reuses a claimed database holding no more than the last run left', () => {
    expect(judgeCloudDatabase({ nodes: 1, markers: 1, leftByLastRun: 0 })).toBe('reuse');
    expect(judgeCloudDatabase({ nodes: 1, markers: 1, leftByLastRun: null })).toBe('reuse');
    expect(judgeCloudDatabase({ nodes: 41, markers: 1, leftByLastRun: 40 })).toBe('reuse');
  });

  it('refuses a claimed database that has grown since the last run', () => {
    // A deployment that was empty when a run claimed it, then got real data.
    expect(judgeCloudDatabase({ nodes: 5001, markers: 1, leftByLastRun: 0 })).toBe('refuse');
    expect(judgeCloudDatabase({ nodes: 42, markers: 1, leftByLastRun: 40 })).toBe('refuse');
    // Claimed, but no run finished to record what it left.
    expect(judgeCloudDatabase({ nodes: 2, markers: 1, leftByLastRun: null })).toBe('refuse');
  });

  it('says what it refused and how to get a throwaway database', () => {
    const message = refusalMessage('bolt://neo4j:7687 (database "neo4j")', {
      nodes: 42,
      markers: 0,
      leftByLastRun: null,
    });
    expect(message).toContain('bolt://neo4j:7687');
    expect(message).toContain('42 node(s)');
    expect(message).toContain('./scripts/run-cloud-tests.sh');
  });
});

describe('cloudTargets', () => {
  const app = { uri: 'bolt://app:7687', username: 'neo4j', password: 'p', database: 'neo4j' };

  it('includes the defaults an unset variable falls back to, not nothing', () => {
    const uris = cloudTargets({}, app).map((t) => `${t.uri}|${t.database}`);
    expect(uris).toContain('bolt://localhost:7687|test');
    expect(uris).toContain('bolt://app:7687|neo4j');
  });

  it('guards the `neo4j` database GraphCopyService.test.ts hard-codes, on NEO4J_URI', () => {
    // NEO4J_DATABASE unset: the other suites default to `test`, that one does not.
    const env = { NEO4J_URI: 'bolt://prod:7687', NEO4J_TEST_URI: 'bolt://throwaway:7687' };
    const uris = cloudTargets(env, app).map((t) => `${t.uri}|${t.database}`);
    expect(uris).toContain('bolt://prod:7687|neo4j');
    expect(cloudTargets({}, app).map((t) => `${t.uri}|${t.database}`)).toContain('bolt://localhost:7687|neo4j');
  });

  it('keeps each distinct database once', () => {
    const env = { NEO4J_URI: 'bolt://app:7687', NEO4J_TEST_URI: 'bolt://app:7687', NEO4J_TEST_DATABASE: 'neo4j' };
    expect(cloudTargets(env, app)).toHaveLength(1);
  });
});

// The guard runs in vitest's main process, where nothing had read
// timeline/.env; the workers did, and wiped the database only those files
// named. NEO4J_TEST_URI from the environment and NEO4J_URI only in .env must
// both be guarded.
describe('resolveCloudTargets', () => {
  const keys = [
    'NEO4J_URI',
    'NEO4J_USERNAME',
    'NEO4J_PASSWORD',
    'NEO4J_DATABASE',
    'NEO4J_TEST_URI',
    'NEO4J_TEST_DATABASE',
    'NODE_ENV',
  ];
  let saved: Record<string, string | undefined>;
  let dir: string;

  beforeEach(() => {
    saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    for (const key of keys) delete process.env[key];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-guard-'));
  });

  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('guards a NEO4J_URI that only .env gives, beside a NEO4J_TEST_URI from the environment', () => {
    process.env.NEO4J_TEST_URI = 'bolt://throwaway:7687';
    process.env.NEO4J_TEST_DATABASE = 'neo4j';
    fs.writeFileSync(path.join(dir, '.env'), 'NEO4J_URI=bolt://production.example:7687\nNEO4J_DATABASE=neo4j\n');

    const targets = resolveCloudTargets(path.join(dir, '.env'), path.join(dir, '.env.local')).map(
      (t) => `${t.uri}|${t.database}`
    );

    expect(targets).toContain('bolt://throwaway:7687|neo4j');
    expect(targets).toContain('bolt://production.example:7687|neo4j');
  });

  it('guards a URI that only .env.local gives', () => {
    fs.writeFileSync(path.join(dir, '.env.local'), 'NEO4J_TEST_URI=bolt://dev-box:7687\n');

    const targets = resolveCloudTargets(path.join(dir, '.env'), path.join(dir, '.env.local')).map((t) => t.uri);

    expect(targets).toContain('bolt://dev-box:7687');
  });
});

// Under vitest 3 a global setup that throws runs no file, and the report then
// says "No test files found" beside the error: a stopped run must say plainly
// that the guard stopped it, and still fail with the guard's own error.
describe('runGuarded', () => {
  it('prints the banner and rethrows the same error when the guard stops the run', async () => {
    const refusal = new Error('Refusing to run the cloud suites against bolt://prod:7687');
    const written: string[] = [];

    await expect(
      runGuarded(
        async () => {
          throw refusal;
        },
        (text) => written.push(text)
      )
    ).rejects.toBe(refusal);

    expect(written).toEqual([stoppedRunBanner(refusal)]);
    expect(written[0]).toContain('no test ran');
    expect(written[0]).toContain('scripts/run-cloud-tests.sh');
    expect(written[0]).toContain('Reason: Refusing to run the cloud suites against bolt://prod:7687');
  });

  it('prints nothing and passes the teardown through when the guard lets the run go', async () => {
    const teardown = async (): Promise<void> => {};
    const written: string[] = [];

    await expect(
      runGuarded(
        async () => teardown,
        (text) => written.push(text)
      )
    ).resolves.toBe(teardown);
    expect(written).toEqual([]);
  });
});
