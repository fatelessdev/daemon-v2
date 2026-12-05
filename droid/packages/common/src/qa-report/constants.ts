/**
 * The QA report format: what `qa-pr-comment` writes and the pull request
 * review view reads back. The QA scripts run in CI without installed
 * dependencies and import this file by path, so it has no imports and only
 * TypeScript that Node can strip.
 */

/** Hidden marker emitted by the QA PR-comment workflow. */
export const QA_REPORT_MARKER = '<!-- qa-report -->';

/**
 * A test case's result, as its table row marks it and the Test cases list
 * spells it out. A row's first marker in this order decides its result.
 */
export const QA_REPORT_RESULTS = [
  { status: 'passed', marker: ':white_check_mark:', emoji: '✅', word: 'PASS' },
  { status: 'failed', marker: ':x:', emoji: '❌', word: 'FAIL' },
  { status: 'blocked', marker: ':no_entry:', emoji: '🚫', word: 'BLOCKED' },
  { status: 'flaky', marker: ':warning:', emoji: '⚠️', word: 'FLAKY' },
  {
    status: 'inconclusive',
    marker: ':grey_question:',
    emoji: '❔',
    word: 'INCONCLUSIVE',
  },
  {
    status: 'cannotTest',
    marker: ':speech_balloon:',
    emoji: '💬',
    word: 'CANNOT TEST',
  },
] as const;

/** A run's overall result, as the report title spells it out. */
export const QA_REPORT_VERDICTS = {
  passed: { emoji: '✅', word: 'PASSED' },
  partial: { emoji: '⚠️', word: 'PARTIAL' },
  failed: { emoji: '❌', word: 'FAILED' },
  blocked: { emoji: '🚫', word: 'BLOCKED' },
  skipped: { emoji: '⏭️', word: 'SKIPPED' },
} as const;

/**
 * The recordings a run can publish, in the order the comment shows them. The
 * comment puts each video's URL on its own line and its "On film" moment
 * index, under `filmTitle` as a level-three heading, right beneath it.
 */
export const QA_REPORT_RECORDINGS = {
  web: { app: 'Web', filmTitle: 'On film', video: 'qa-web-flow.mp4' },
  desktop: {
    app: 'Desktop',
    filmTitle: 'On film (desktop)',
    video: 'qa-desktop-flow.mp4',
  },
} as const;

/** A results table row's cells by position, counted after its leading pipe. */
export const QA_REPORT_TABLE_COLUMNS = {
  name: 1,
  app: 2,
  persona: 3,
  result: 4,
  notes: 5,
} as const;
