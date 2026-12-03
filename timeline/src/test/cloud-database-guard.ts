/**
 * Refuse to run the cloud suites against a database that holds real data.
 *
 * The cloud suites delete what they touch: some `DETACH DELETE` every `:Event`
 * and `:Arc` node, and `database.test.ts` drops the schema. Pointed at a
 * deployment's Neo4j they would wipe it (issue #60). So before any suite runs,
 * each database the suites will use must be either
 *
 *  - empty, in which case it is claimed: a marker node is written, so later
 *    runs against the same throwaway instance (`run-cloud-tests.sh --keep`)
 *    know it is theirs even though earlier runs left rows behind; or
 *  - already claimed by that marker.
 *
 * Anything else is a database these suites did not create, and the run stops
 * before a single test touches it. There is deliberately no override: the fix
 * is to point the suites at a throwaway instance (`scripts/run-cloud-tests.sh`
 * starts one), not to tell the guard the data does not matter.
 */

/** Label of the one node that marks a database as the suites' own. */
export const THROWAWAY_MARKER_LABEL = 'AlthistoryThrowawayTestDatabase';

export type CloudDatabaseVerdict = 'claim' | 'reuse' | 'refuse';

/** What to do with a database, from what it holds. */
export function judgeCloudDatabase(counts: { nodes: number; markers: number }): CloudDatabaseVerdict {
  if (counts.markers > 0) return 'reuse';
  if (counts.nodes === 0) return 'claim';
  return 'refuse';
}

/** The message that stops the run; names the database and how to get a throwaway one. */
export function refusalMessage(target: string, nodes: number): string {
  return (
    `Refusing to run the cloud suites against ${target}: it holds ${nodes} node(s) and was not ` +
    'created by a cloud test run. These suites delete every :Event and :Arc node and drop the ' +
    'schema of the database they are pointed at. Run them with ./scripts/run-cloud-tests.sh, ' +
    'which starts a throwaway Neo4j of its own, or point NEO4J_URI and NEO4J_TEST_URI at an ' +
    'empty instance. If this is an old throwaway instance, remove it: ' +
    'docker compose -p althistory-test -f docker-compose.test.yml down -v'
  );
}
