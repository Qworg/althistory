/**
 * Refuse to run the cloud suites against a database that holds real data.
 *
 * The cloud suites delete what they touch: some `DETACH DELETE` every `:Event`
 * and `:Arc` node, and `database.test.ts` drops the schema. Pointed at a
 * deployment's Neo4j they would wipe it (issue #60). So before any suite runs,
 * every database the suites can reach must be either
 *
 *  - empty, in which case it is claimed: a marker node is written; or
 *  - claimed by that marker, and holding no more nodes than the last cloud run
 *    left behind when it finished (the run records that count on the marker).
 *    A claimed database that has grown since is one something else has
 *    written to -- a throwaway instance someone started using, or a
 *    deployment that was empty when a run first claimed it -- and is refused.
 *
 * Anything else is a database these suites did not create, and the run stops
 * before a single test touches it. A run that crashed before recording its
 * count is refused too, until the throwaway instance is removed: that costs a
 * restart of the test stack, never data. There is deliberately no override:
 * the fix is to point the suites at a throwaway instance
 * (`scripts/run-cloud-tests.sh` starts one), not to tell the guard the data
 * does not matter.
 */

/** Label of the one node that marks a database as the suites' own. */
export const THROWAWAY_MARKER_LABEL = 'AlthistoryThrowawayTestDatabase';

export type CloudDatabaseVerdict = 'claim' | 'reuse' | 'refuse';

export interface CloudDatabaseCounts {
  /** Every node, the marker included. */
  nodes: number;
  /** Marker nodes. */
  markers: number;
  /**
   * Nodes other than the marker that the last finished cloud run left behind,
   * as recorded on the marker; null when no run has finished since the claim.
   */
  leftByLastRun: number | null;
}

/** What to do with a database, from what it holds. */
export function judgeCloudDatabase(counts: CloudDatabaseCounts): CloudDatabaseVerdict {
  if (counts.markers === 0) return counts.nodes === 0 ? 'claim' : 'refuse';
  const others = counts.nodes - counts.markers;
  return others <= (counts.leftByLastRun ?? 0) ? 'reuse' : 'refuse';
}

/** One Neo4j database a suite or the code under test can reach. */
export interface CloudTarget {
  uri: string;
  username: string;
  password: string;
  database: string;
}

/**
 * Every database the cloud suites can reach, worked out the way each of them
 * works it out -- defaults included, so an unset variable does not hide one:
 *
 *  - the repository suites (`EventRepository.test.ts` and its siblings):
 *    NEO4J_TEST_*, else localhost and the `test` database;
 *  - `utils/test-utils.ts`: NEO4J_TEST_*, else NEO4J_*, else the same defaults;
 *  - `GraphCopyService.test.ts`: NEO4J_* (not the TEST ones), else localhost,
 *    and always the `neo4j` database, whatever NEO4J_DATABASE says;
 *  - the code under test (`getDatabaseManager()`): the application's own
 *    configuration, passed in as `app` (from `loadConfig()`, after the .env
 *    files are read).
 */
export function cloudTargets(env: NodeJS.ProcessEnv, app: CloudTarget): CloudTarget[] {
  const all: CloudTarget[] = [
    {
      uri: env.NEO4J_TEST_URI || 'bolt://localhost:7687',
      username: env.NEO4J_TEST_USERNAME || 'neo4j',
      password: env.NEO4J_TEST_PASSWORD || 'password',
      database: env.NEO4J_TEST_DATABASE || 'test',
    },
    {
      uri: env.NEO4J_TEST_URI || env.NEO4J_URI || 'bolt://localhost:7687',
      username: env.NEO4J_TEST_USERNAME || env.NEO4J_USERNAME || 'neo4j',
      password: env.NEO4J_TEST_PASSWORD || env.NEO4J_PASSWORD || 'password',
      database: env.NEO4J_TEST_DATABASE || env.NEO4J_DATABASE || 'test',
    },
    {
      uri: env.NEO4J_URI || 'bolt://localhost:7687',
      username: env.NEO4J_USERNAME || 'neo4j',
      password: env.NEO4J_PASSWORD || 'password',
      database: 'neo4j',
    },
    app,
  ];
  const seen = new Set<string>();
  return all.filter((target) => {
    const key = `${target.uri}|${target.database}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The message that stops the run; names the database and how to get a throwaway one. */
export function refusalMessage(target: string, counts: CloudDatabaseCounts): string {
  const what =
    counts.markers === 0
      ? `it holds ${counts.nodes} node(s) and was not created by a cloud test run`
      : `it holds ${counts.nodes - counts.markers} node(s) besides the test marker, more than the ` +
        `${counts.leftByLastRun ?? 0} the last finished cloud run left, so something else has written to it ` +
        '(or a run crashed before recording what it left)';
  return (
    `Refusing to run the cloud suites against ${target}: ${what}. These suites delete every ` +
    ':Event and :Arc node and drop the schema of the database they are pointed at. Run them ' +
    'with ./scripts/run-cloud-tests.sh, which starts a throwaway Neo4j of its own, or point ' +
    'NEO4J_URI and NEO4J_TEST_URI (in the environment or in timeline/.env and .env.local) at ' +
    'an empty instance. If this is an old throwaway instance, remove it: ' +
    'docker compose -p <its project> -f docker-compose.test.yml down -v'
  );
}
