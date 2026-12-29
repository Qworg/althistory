import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/** ESLint for the backend: the same flat config form as `frontend/` and `calendar/`, with the backend's own rules. */
export default tseslint.config(
  { ignores: ['dist/', 'node_modules/', 'coverage/', '**/*.{js,cjs,mjs}'] },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ['**/*.{ts,tsx}'],
    languageOptions: { ecmaVersion: 2020, sourceType: 'module', globals: { ...globals.node, ...globals.es2020 } },
    rules: {
      // Unused code is a build error via tsc (noUnusedLocals/noUnusedParameters),
      // so the base rule is redundant here and noisy for intentionally-unused args.
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
      ],
      // The codebase uses `any` in places while it migrates; keep it visible but
      // non-blocking so it can be counted and reduced incrementally.
      '@typescript-eslint/no-explicit-any': 'warn',
      'no-console': 'off',
      // Empty catch blocks are intentional in several places (best-effort cleanup).
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    files: ['**/*.test.ts', '**/*.test.tsx'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unused-expressions': 'off',
    },
  }
);
