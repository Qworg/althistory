import { defineConfig } from 'vitest/config';
import cloud from './vitest.cloud.config';

/**
 * Load tests (`*.load.test.ts`): `npm run test:load`.
 *
 * They time queries against a real Neo4j, so they need the cloud stack exactly
 * as the cloud suites do, and run behind the same guards: they fail outright
 * under local execution (`src/test/cloud-guard.setup.ts`), and refuse a
 * database they did not create (`src/test/cloud-database-guard.global.ts`).
 * Point them at a throwaway Neo4j and Redis as for `npm run test:cloud`
 * (docs/production-deployment.md section 6).
 *
 * The default config excludes these files, and a filter on the command line
 * cannot bring back an excluded file, so they need a config of their own.
 */
export default defineConfig({
  ...cloud,
  test: {
    ...cloud.test,
    include: ['src/**/*.load.test.ts'],
  },
});
