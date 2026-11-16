// Stryker, the mutation tool for Droid's TypeScript (AGENTS.md, "Testing rules").
// Run it through `bun scripts/mutation.ts changed|full --only droid` from the
// repo root, which picks what to mutate and passes it in MUTATION_MUTATE_FILE.
import { readFileSync } from 'node:fs';

const listFile = process.env.MUTATION_MUTATE_FILE;
const reportDir = process.env.MUTATION_REPORT_DIR ?? 'reports/mutation';

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  // `bun test` runs every test file; Stryker has no Bun runner, so each
  // mutant is tried against the whole suite.
  testRunner: 'command',
  commandRunner: { command: 'bun test' },
  mutate: listFile
    ? JSON.parse(readFileSync(listFile, 'utf8'))
    : ['src/**/*.{ts,tsx}', 'packages/*/src/**/*.{ts,tsx}', '!**/*.test.{ts,tsx}', '!**/*.d.ts'],
  // Bun's isolated install gives each workspace package its own node_modules,
  // which a sandbox copy would lose; mutate the files in place and restore them.
  inPlace: true,
  // `bun test` checks no types, and in place this would stamp `// @ts-nocheck`
  // into every source file for the length of the run.
  disableTypeChecks: false,
  reporters: ['clear-text', 'progress', 'html', 'json'],
  htmlReporter: { fileName: `${reportDir}/index.html` },
  jsonReporter: { fileName: `${reportDir}/mutation.json` },
  // Any surviving mutant fails the run.
  thresholds: { high: 100, low: 100, break: 100 },
  timeoutMS: 30000,
  concurrency: 1,
};
