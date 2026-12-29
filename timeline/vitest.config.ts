import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { aliases } from './vitest.aliases';

export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    environment: 'jsdom',
    // Vitest 4 keeps a spy's calls when a later test spies on the same method: a
    // test must not be satisfied, or failed, by the calls of the one before it.
    clearMocks: true,
    setupFiles: ['./src/test-setup.ts'],
    coverage: {
      provider: 'v8',
      // Every source file that matches `include` counts, including ones no
      // test ever imports (Vitest does so whenever `include` is set), so the
      // baseline cannot be flattered by only measuring files a test happened
      // to touch. The frontend's config does the same.
      reporter: ['text', 'text-summary', 'json-summary', 'html'],
      reportsDirectory: './coverage',
      // Must cover `.tsx` as well as `.ts`: TimelineVisualization,
      // CausalGraphVisualization and the integrated containers are non-test
      // application code. A `.ts`-only glob silently omitted them and made this
      // figure incomparable to the frontend one (which already includes tsx).
      include: ['src/**/*.{ts,tsx}'],
      exclude: [
        'src/**/*.test.{ts,tsx}',
        'src/**/*.load.test.ts',
        'src/**/*.d.ts',
        // Test scaffolding.
        'src/test-setup.ts',
        'src/tests/**',
        'src/utils/test-utils.ts',
        // Build/config files are not application behaviour.
        '**/*.config.{ts,js,mts,cts}',
        '**/dist/**',
      ],
    },
    testTimeout: 30000, // Increase timeout for database operations
    hookTimeout: 30000, // Increase hook timeout
    teardownTimeout: 30000, // Increase teardown timeout
    // Integration and e2e suites run as part of the default test run. They
    // exercise local-execution mode (file-backed graph store) or boot the app
    // in-process via supertest, so they need no external services.
    //
    // Still excluded: suites that genuinely require a running Neo4j/Redis (the
    // database suite and the three repository/service suites that each have a
    // *.unit.test.ts sibling covering the same code), and the load tests, which
    // are run separately via `npm run test:load`.
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/*.load.test.ts', // Load tests: run via `npm run test:load`
      'src/utils/database.test.ts', // Requires Neo4j
      'src/repositories/EventRepository.test.ts', // Requires Neo4j; see EventRepository.unit.test.ts
      'src/repositories/ArcRepository.test.ts', // Requires Neo4j; see ArcRepository.unit.test.ts
      'src/services/GraphCopyService.test.ts', // Requires Neo4j; see GraphCopyService.unit.test.ts
      // Requires Neo4j (two graphs, one instance); run via `npm run test:cloud`.
      'src/tests/integration/graph-scoped-storage.test.ts',
      // Requires Neo4j and Redis (boots the app in cloud mode); run via `npm run test:cloud`.
      'src/tests/integration/cloud-live-feed.test.ts',
      'src/tests/integration/cloud-link-migration.test.ts',
      'src/tests/integration/cloud-graph-scoped-ids.test.ts',
      'src/tests/integration/cloud-graph-id-constraint-migration.test.ts',
      'src/tests/integration/cloud-startup-migration.test.ts',
      'src/tests/integration/cloud-request-timeout.test.ts',
      'src/tests/integration/cloud-search-views.test.ts',
      'src/tests/integration/cloud-restores.test.ts',
      // Requires Neo4j: moments beyond a Date through datetime({epochMillis}).
      'src/repositories/DeepTime.neo4j.test.ts',
    ],
  },
  resolve: {
    alias: {
      ...aliases,
    },
  },
});
