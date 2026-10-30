import { assertNever } from '@factory/utils/errors';

import { StatusLineFailureReason } from '@/services/enums';
import { getSettingsService } from '@/services/SettingsService';
import { getStatusLineService } from '@/services/StatusLineService';
import type {
  StatusLineProbeOutcome,
  StatusLineRunResult,
} from '@/services/types';
import { exitWithCode } from '@/utils/exitWithCode';

/** Keeps a runaway command from flooding the caller's context. */
const MAX_CAPTURED_CHARS = 2000;

/**
 * A command that finishes this close to the budget will cross it whenever
 * anything it depends on is slower than usual, and the resulting failure is
 * invisible. Passing once is not evidence that it passes reliably.
 */
const RISKY_FRACTION_OF_BUDGET = 0.5;

/**
 * The renderer's failure modes, plus three the probe alone can report: a
 * command that works but sits close enough to the budget to fail
 * intermittently, no configured status line at all, and an untrusted folder
 * whose command is deliberately not run.
 */
type ProbeReason =
  | StatusLineFailureReason
  | 'tooSlow'
  | 'notConfigured'
  | 'untrustedFolder';

interface ProbeReport {
  ok: boolean;
  reason: ProbeReason | null;
  explanation: string;
  budgetMs?: number;
  durationMs?: number;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
}

const TRUNCATION_MARKER = '… [truncated]';

function truncate(value: string): string {
  return value.length > MAX_CAPTURED_CHARS
    ? `${value.slice(0, MAX_CAPTURED_CHARS - TRUNCATION_MARKER.length)}${TRUNCATION_MARKER}`
    : value;
}

function buildReport(result: StatusLineRunResult): ProbeReport {
  const { timedOut, exitCode, durationMs, budgetMs, spawnError } = result;
  const stdout = result.stdout.trim();
  const base = {
    budgetMs,
    durationMs,
    exitCode,
    stdout: truncate(stdout),
    stderr: truncate(result.stderr.trim()),
  };

  if (spawnError) {
    return {
      ok: false,
      reason: StatusLineFailureReason.SpawnError,
      explanation: `The command could not be started: ${spawnError}`,
      ...base,
    };
  }

  if (timedOut) {
    return {
      ok: false,
      reason: StatusLineFailureReason.Timeout,
      explanation:
        `The command was killed after exceeding the ${budgetMs}ms budget. ` +
        'Droid discards the output of a command that exceeds the budget, including ' +
        'anything it had already written, and renders a timeout notice in the status ' +
        'line row instead. The command never observes this deadline itself, so running ' +
        'it by hand will appear to succeed. Make it finish well inside the budget, and ' +
        'give every network call an explicit client-side timeout.',
      ...base,
    };
  }

  if (exitCode !== 0) {
    return {
      ok: false,
      reason: StatusLineFailureReason.ExitCode,
      explanation:
        `The command exited ${exitCode}. Droid discards the output when the command ` +
        'exits non-zero and renders a notice naming the exit code instead. See stderr ' +
        'below.',
      ...base,
    };
  }

  if (!stdout) {
    return {
      ok: false,
      reason: StatusLineFailureReason.EmptyOutput,
      explanation:
        'The command exited 0 but wrote nothing to stdout, so there is nothing to ' +
        'render. Droid says so in the status line row rather than leaving it empty.',
      ...base,
    };
  }

  if (durationMs > budgetMs * RISKY_FRACTION_OF_BUDGET) {
    return {
      ok: false,
      reason: 'tooSlow',
      explanation:
        `The command succeeded but took ${durationMs}ms of a ${budgetMs}ms budget. ` +
        'That is close enough that it will intermittently exceed the budget, so the ' +
        'row will flip between the output and a timeout notice. Speed it up, and give ' +
        'every network call an explicit client-side timeout.',
      ...base,
    };
  }

  return {
    ok: true,
    reason: null,
    explanation: `The command succeeded in ${durationMs}ms of a ${budgetMs}ms budget.`,
    ...base,
  };
}

function buildOutcomeReport(outcome: StatusLineProbeOutcome): ProbeReport {
  switch (outcome.kind) {
    case 'notConfigured':
      return {
        ok: false,
        reason: 'notConfigured',
        explanation: 'No statusLine is configured in settings.',
      };
    case 'untrustedFolder':
      return {
        ok: false,
        reason: 'untrustedFolder',
        explanation:
          `A statusLine is configured, but ${outcome.trustRoot} is not a trusted ` +
          'folder, so Droid will not run it. A statusLine command can come from ' +
          "the project's own settings, and running one from an untrusted folder " +
          'would execute code this folder supplied. Droid renders no status line ' +
          'here for the same reason. Trust the folder first, then probe again.',
      };
    case 'ran':
      return buildReport(outcome.result);
    default:
      return assertNever(outcome);
  }
}

export async function run(): Promise<void> {
  await getSettingsService().initialize();

  const report = buildOutcomeReport(await getStatusLineService().probe());

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);

  // index.ts routes the natural-exit path through exitWithCode(0), so setting
  // process.exitCode here would be overwritten before the process leaves.
  if (!report.ok) {
    await exitWithCode(1);
  }
}
