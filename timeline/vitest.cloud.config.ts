import { defineConfig } from 'vitest/config';
import { aliases } from './vitest.aliases';

/**
 * Cloud integration test configuration.
 *
 * The default `vitest.config.ts` excludes the suites that need a real Neo4j
 * and Redis, because those services are not present on a developer machine or
 * in the default CI gate. This config does the opposite: it runs *only* those
 * suites, against the services named by the environment, so the cloud stack can
 * be verified for real.
 *
 * Run it through `scripts/run-cloud-tests.sh`, which starts a throwaway Neo4j
 * and Redis of its own (docker-compose.test.yml) and supplies them, or through
 * `npm run test:cloud` with NEO4J_URI/REDIS_HOST pointing at an empty instance.
 * The suites delete data, so the global setup refuses any database that holds
 * nodes they did not create.
 */
export default defineConfig({
  test: {
    globals: true,
    // Database drivers, not a browser: the jsdom environment the default config
    // uses would only add noise here.
    environment: 'node',
    include: [
      'src/utils/database.test.ts',
      'src/repositories/EventRepository.test.ts',
      'src/repositories/ArcRepository.test.ts',
      'src/services/GraphCopyService.test.ts',
      // #59: cross-graph isolation. Creates two graphs through the scoped
      // repositories and asserts neither can read, count or mutate the other.
      'src/tests/integration/graph-scoped-storage.test.ts',
      // Moments beyond a Date (docs/specs/deep-time.md, Req 13): +-300000 years through epochMillis.
      'src/repositories/DeepTime.neo4j.test.ts',
      // The live feed, stream tokens and generation jobs (issue 26): their
      // state is in the process, their entities in Neo4j. Boots the real app.
      'src/tests/integration/cloud-live-feed.test.ts',
      // The startup migration that names cloud links (issue 30), incl. 300k edges on a 1 GB heap.
      'src/tests/integration/cloud-link-migration.test.ts',
      // #35: an id is unique within a graph, so a branch holds its parent's ids; and the migration that scopes the constraints.
      'src/tests/integration/cloud-graph-scoped-ids.test.ts',
      'src/tests/integration/cloud-graph-id-constraint-migration.test.ts',
      'src/tests/integration/cloud-startup-migration.test.ts',
      // A 408 saves nothing (issue 44): the timed-out write is rolled back in Neo4j.
      'src/tests/integration/cloud-request-timeout.test.ts',
      // #106: search, list filters, actor summary and causal neighbourhoods in Neo4j, with their plans.
      'src/tests/integration/cloud-search-views.test.ts',
      // An arc's or a link's deletion taken back: from the version files into Neo4j, once.
      'src/tests/integration/cloud-restores.test.ts',
    ],
    // These suites share one Neo4j instance and each deletes every node with
    // its label in its own hooks, so running the files concurrently makes them
    // race. One file at a time also keeps the schema-drop suite
    // (database.test.ts) from pulling constraints out from under the others,
    // whichever order the runner picks.
    fileParallelism: false,
    testTimeout: 60000,
    hookTimeout: 60000,
    teardownTimeout: 60000,
    // Never silently pass by running nothing: an empty match is a failure.
    passWithNoTests: false,
    // Fail the run outright if these suites would talk to the local store
    // instead of Neo4j. They used to, and they still "passed" -- see
    // `src/test/cloud-guard.setup.ts`.
    setupFiles: ['./src/test/cloud-guard.setup.ts'],
    // Once, before any suite: refuse a database these suites did not create,
    // because they delete what they touch (issue #60; see
    // `src/test/cloud-database-guard.ts`).
    globalSetup: ['./src/test/cloud-database-guard.global.ts'],
  },
  resolve: {
    alias: aliases,
  },
});
