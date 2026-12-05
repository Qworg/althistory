/**
 * Global setup for the cloud suites (`vitest.cloud.config.ts`): runs once,
 * before any suite, and stops the run if a database the suites can reach holds
 * data they did not create. Its teardown records, on each database's marker,
 * how many nodes the run left. See `cloud-database-guard.ts` for the rule.
 *
 * It runs in vitest's main process, where nothing has read timeline/.env or
 * .env.local yet -- but the workers do (importing `utils/config` reads them),
 * so a URI that only those files give is one the suites will use. The targets
 * are therefore worked out after the same files are read, the same way the
 * suites and the code under test work them out, defaults included. A database
 * the guard cannot check stops the run (fail closed).
 */

import neo4j, { type Record as Neo4jRecord } from 'neo4j-driver';
import * as path from 'path';
import { loadConfig, loadDotEnvFiles } from '../utils/config';
import {
  THROWAWAY_MARKER_LABEL,
  cloudTargets,
  judgeCloudDatabase,
  refusalMessage,
  type CloudDatabaseCounts,
  type CloudTarget,
} from './cloud-database-guard';

/**
 * Every database the cloud suites can reach, after reading the .env files the
 * workers will read. Exported for its test.
 */
export function resolveCloudTargets(
  envPath: string = path.resolve(process.cwd(), '.env'),
  envLocalPath: string = path.resolve(process.cwd(), '.env.local')
): CloudTarget[] {
  loadDotEnvFiles(envPath, envLocalPath);
  // The workers run with NODE_ENV=test (vitest sets it when it is unset), and
  // the application's defaults depend on it; decide as they will.
  const nodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = nodeEnv || 'test';
  try {
    const { neo4j: app } = loadConfig().database;
    return cloudTargets(process.env, {
      uri: app.uri,
      username: app.username,
      password: app.password,
      database: app.database ?? 'neo4j',
    });
  } finally {
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
  }
}

function describeTarget(target: CloudTarget): string {
  return `${target.uri} (database "${target.database}")`;
}

async function withSession<T>(
  target: CloudTarget,
  work: (run: (query: string) => Promise<Neo4jRecord[]>) => Promise<T>
): Promise<T> {
  const driver = neo4j.driver(target.uri, neo4j.auth.basic(target.username, target.password));
  const session = driver.session({ database: target.database });
  try {
    return await work(async (query) => (await session.run(query)).records);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Refusing to run the cloud suites')) throw error;
    throw new Error(
      `The cloud suites' database guard could not check ${describeTarget(target)}, so the run stops: ` +
        `${error instanceof Error ? error.message : String(error)}`
    );
  } finally {
    await session.close();
    await driver.close();
  }
}

const COUNT_QUERY = `
  OPTIONAL MATCH (m:${THROWAWAY_MARKER_LABEL})
  WITH count(m) AS markers, max(m.leftByLastRun) AS leftByLastRun
  OPTIONAL MATCH (n)
  RETURN markers, leftByLastRun, count(n) AS nodes`;

function readCounts(records: Neo4jRecord[]): CloudDatabaseCounts {
  const record = records[0];
  const toNumber = (value: unknown): number | null =>
    value === null || value === undefined ? null : neo4j.integer.toNumber(value as number);
  return {
    markers: toNumber(record.get('markers')) ?? 0,
    nodes: toNumber(record.get('nodes')) ?? 0,
    leftByLastRun: toNumber(record.get('leftByLastRun')),
  };
}

async function guard(target: CloudTarget): Promise<void> {
  await withSession(target, async (run) => {
    const counts = readCounts(await run(COUNT_QUERY));
    const verdict = judgeCloudDatabase(counts);
    if (verdict === 'refuse') throw new Error(refusalMessage(describeTarget(target), counts));
    if (verdict === 'claim') {
      await run(`CREATE (:${THROWAWAY_MARKER_LABEL} {claimedAt: datetime(), leftByLastRun: 0})`);
    }
  });
}

/** Record what this run left, so the next run can tell its leftovers from someone else's data. */
async function record(target: CloudTarget): Promise<void> {
  await withSession(target, async (run) => {
    await run(`
      OPTIONAL MATCH (n) WHERE NOT n:${THROWAWAY_MARKER_LABEL}
      WITH count(n) AS left
      MATCH (m:${THROWAWAY_MARKER_LABEL})
      SET m.leftByLastRun = left, m.lastRunEndedAt = datetime()`);
  });
}

/**
 * What a stopped run prints before vitest's own report. When a global setup
 * throws, vitest runs no file and reports "No test files found" beside the
 * error, which reads as a wrong `include` rather than a refused database.
 */
export function stoppedRunBanner(error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  const rule = '='.repeat(78);
  return [
    '',
    rule,
    'The cloud database guard stopped this run: no test ran.',
    '',
    'The test files were found; vitest reports "No test files found" below only',
    'because the run stopped before any file started. These suites need a',
    'throwaway Neo4j and Redis: run them with scripts/run-cloud-tests.sh, which',
    'starts its own, or point NEO4J_URI/REDIS_HOST at an empty instance.',
    '',
    `Reason: ${reason}`,
    rule,
    '',
    '',
  ].join('\n');
}

/** Run `work`; if it throws, print the banner to stderr and rethrow the same error. Exported for its test. */
export async function runGuarded<T>(
  work: () => Promise<T>,
  write: (text: string) => void = (text) => process.stderr.write(text)
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    write(stoppedRunBanner(error));
    throw error;
  }
}

export default async function setup(): Promise<() => Promise<void>> {
  return runGuarded(async () => {
    const targets = resolveCloudTargets();
    for (const target of targets) {
      await guard(target);
    }
    return async () => {
      for (const target of targets) {
        await record(target);
      }
    };
  });
}
