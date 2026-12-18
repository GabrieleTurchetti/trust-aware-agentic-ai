/**
 * ESLint, for two type-aware checks only; `tsc --strict` stays the main check.
 *
 * - `no-floating-promises`: a promise whose result nobody awaits. An async
 *   check called without `await` lets the action go ahead before the check
 *   has run, and the compiler accepts it.
 * - `no-misused-promises`: a promise where a value is expected, e.g. an async
 *   function passed as a condition or as a callback whose result is ignored.
 *
 * No style rule is enabled. Both the library and examples/trip_planner are
 * linted, each file with the tsconfig.json of its own package.
 *
 * `describe`, `it`, `test` and `suite` of `node:test` return promises that the
 * test runner itself awaits: they are the only calls exempted.
 */
import { defineConfig } from 'eslint/config'
import tseslint from 'typescript-eslint'

export default defineConfig(
  {
    ignores: ['**/node_modules/**', 'artifacts/**', 'cache/**', 'examples/trip_planner/data/**', 'examples/trip_planner/reports/**'],
  },
  {
    files: ['**/*.ts'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    plugins: { '@typescript-eslint': tseslint.plugin },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    rules: {
      '@typescript-eslint/no-floating-promises': [
        'error',
        { allowForKnownSafeCalls: [{ from: 'package', package: 'node:test', name: ['describe', 'it', 'test', 'suite'] }] },
      ],
      '@typescript-eslint/no-misused-promises': 'error',
    },
  },
)
