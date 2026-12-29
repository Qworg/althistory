import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'

export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    environment: 'jsdom',
    // Vitest 4 keeps a spy's calls when a later test spies on the same method: a
    // test must not be satisfied, or failed, by the calls of the one before it.
    clearMocks: true,
    setupFiles: './src/test/setup.ts',
    // Vitest's own 5 s is too short for the tests that draw a whole view, a form
    // or an axe audit in jsdom when the machine is busy: they need 1-3 s of
    // processor time, and wait for it. A test that hangs still fails.
    testTimeout: 30_000,
    coverage: {
      provider: 'v8',
      // Every source file that matches `include` counts, including ones no
      // test ever imports (Vitest does so whenever `include` is set), so the
      // baseline cannot be flattered by only measuring files a test happened
      // to touch. The backend's config does the same.
      reporter: ['text', 'text-summary', 'json-summary', 'html'],
      // The flat ESLint config only ignores `dist`, so a generated `coverage/`
      // directory would be linted (the v8 HTML reporter ships .js files with
      // eslint-disable comments, which surface as new warnings). Keep the
      // report under node_modules, which both ESLint and git ignore.
      reportsDirectory: './node_modules/.cache/vitest-coverage',
      include: ['src/**/*.{ts,tsx}'],
      exclude: [
        'src/**/*.test.{ts,tsx}',
        'src/**/*.spec.{ts,tsx}',
        'src/**/*.d.ts',
        // Test scaffolding: setup, mocks, fixtures, generators, helpers.
        'src/test/**',
        // Build/config files are not application behaviour.
        '**/*.config.{ts,js,mts,cts}',
        '**/dist/**',
      ],
    },
  },
  resolve: {
    alias: {
      '@': resolve('./src'),
      '@/components': resolve('./src/components'),
      '@/hooks': resolve('./src/hooks'),
      '@/services': resolve('./src/services'),
      '@/types': resolve('./src/types'),
      '@/utils': resolve('./src/utils'),
      '@/stores': resolve('./src/stores'),
      '@/test': resolve('./src/test'),
      '@althistory/calendar': resolve('../calendar/src/index.ts'),
    },
  },
})