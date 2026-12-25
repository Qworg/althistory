import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'

export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: './src/test/setup.ts',
    // Vitest's own 5 s is too short for the tests that draw a whole view, a form
    // or an axe audit in jsdom when the machine is busy: they need 1-3 s of
    // processor time, and wait for it. A test that hangs still fails.
    testTimeout: 30_000,
    coverage: {
      provider: 'v8',
      // `all` counts every source file that matches `include`, including ones
      // no test ever imports, so the baseline cannot be flattered by only
      // measuring files a test happened to touch.
      //
      // `ignoreEmptyLines` is not set here because Vitest 3 already defaults it
      // to true -- blank and comment-only lines are dropped from the
      // denominator. The backend is on Vitest 3 too, and
      // timeline/vitest.config.ts also sets it explicitly to true (it was on
      // Vitest 1, which defaulted it to false). If this default ever changes,
      // both configs must be re-checked together.
      //
      // Caveat: with `all: true`, a file that no test imports reports 0/0
      // branches and 0/0 functions, and v8 scores an empty or near-empty
      // denominator as 100%.
      // The branch and function percentages are therefore flattered upward by
      // every never-loaded file; statements and lines are not. This is inherent
      // to v8's all:true mode, not a config error.
      all: true,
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