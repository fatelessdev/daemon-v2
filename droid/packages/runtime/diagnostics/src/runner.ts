import { homedir } from 'os';

import { logException } from '@factory/logging';
import { sanitizeTerminalText } from '@factory/utils/text';

import { DiagnosticStatus } from './enums';

import type {
  DiagnosticContext,
  DiagnosticDataValue,
  DiagnosticProbe,
  DiagnosticResult,
  DiagnosticSummary,
  RunDiagnosticProbesOptions,
} from './types';

/** Removes terminal controls and normalizes a value for one-line reports. */
export function sanitizeDiagnosticText(value: string): string {
  return sanitizeTerminalText(value, { stripSgr: true })
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Replaces home-directory path segments with `~` for report safety. */
export function redactDiagnosticPath(
  value: string,
  homeDirectory: string = homedir()
): string {
  if (!homeDirectory) {
    return value;
  }
  return value.replace(
    new RegExp(`${escapeRegExp(homeDirectory)}(?=$|[/\\\\])`, 'g'),
    '~'
  );
}

function sanitizeDataValue(value: DiagnosticDataValue): DiagnosticDataValue {
  if (typeof value === 'string') {
    return redactDiagnosticPath(sanitizeDiagnosticText(value));
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeDataValue);
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        sanitizeDiagnosticText(key),
        sanitizeDataValue(entry),
      ])
    );
  }
  return value;
}

/** Sanitizes all user- or environment-derived strings in a result. */
export function sanitizeDiagnosticResult(
  result: DiagnosticResult
): DiagnosticResult {
  return {
    ...result,
    id: sanitizeDiagnosticText(result.id),
    category: sanitizeDiagnosticText(result.category),
    label: redactDiagnosticPath(sanitizeDiagnosticText(result.label)),
    detail:
      result.detail === undefined
        ? undefined
        : redactDiagnosticPath(sanitizeDiagnosticText(result.detail)),
    remediation:
      result.remediation === undefined
        ? undefined
        : redactDiagnosticPath(sanitizeDiagnosticText(result.remediation)),
    data: result.data
      ? Object.fromEntries(
          Object.entries(result.data).map(([key, value]) => [
            sanitizeDiagnosticText(key),
            sanitizeDataValue(value),
          ])
        )
      : undefined,
  };
}

function timeoutResult<TContext extends DiagnosticContext>(
  probe: DiagnosticProbe<TContext>,
  durationMs: number
): DiagnosticResult {
  return {
    id: probe.id,
    category: probe.category,
    label: probe.label,
    status: DiagnosticStatus.Fail,
    detail: `did not complete within ${durationMs}ms`,
    remediation: 'Retry the diagnostic or inspect the application logs.',
    durationMs,
  };
}

function describeThrownValue(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  try {
    return String(error);
  } catch (stringificationError) {
    logException(
      stringificationError,
      'Failed to stringify diagnostic probe rejection'
    );
    return 'Probe failed with an unprintable value';
  }
}

async function runProbe<TContext extends DiagnosticContext>(
  probe: DiagnosticProbe<TContext>,
  context: TContext
): Promise<DiagnosticResult[]> {
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timedOut = Symbol('diagnostic-timeout');
    const outcome = await Promise.race([
      Promise.resolve(probe.run(context)),
      new Promise<typeof timedOut>((resolvePromise) => {
        timer = setTimeout(() => resolvePromise(timedOut), context.timeoutMs);
      }),
    ]);
    if (outcome === timedOut) {
      return [
        sanitizeDiagnosticResult(timeoutResult(probe, context.timeoutMs)),
      ];
    }
    const results = Array.isArray(outcome) ? outcome : [outcome];
    const elapsedMs = Math.round(performance.now() - started);
    return results.map((result) =>
      sanitizeDiagnosticResult({
        ...result,
        durationMs: result.durationMs ?? elapsedMs,
      })
    );
  } catch (error) {
    logException(error, 'Diagnostic probe failed');
    return [
      sanitizeDiagnosticResult({
        id: probe.id,
        category: probe.category,
        label: probe.label,
        status: DiagnosticStatus.Fail,
        detail: describeThrownValue(error),
        remediation: 'Retry the diagnostic or inspect the application logs.',
        durationMs: Math.round(performance.now() - started),
      }),
    ];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs independent probes concurrently while preserving their declared order.
 */
export async function runDiagnosticProbes<TContext extends DiagnosticContext>({
  probes,
  context,
}: RunDiagnosticProbesOptions<TContext>): Promise<DiagnosticResult[]> {
  const resultGroups = await Promise.all(
    probes.map(async (probe) => await runProbe(probe, context))
  );
  return resultGroups.flat();
}

/** Returns whether a result requires user attention. */
export function isDiagnosticIssue(result: DiagnosticResult): boolean {
  return (
    result.status === DiagnosticStatus.Warn ||
    result.status === DiagnosticStatus.Fail
  );
}

/** Counts canonical results by status. */
export function summarizeDiagnostics(
  results: readonly DiagnosticResult[]
): DiagnosticSummary {
  const summary: DiagnosticSummary = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const result of results) {
    summary[result.status]++;
  }
  return summary;
}

/** Builds a canonical result for a probe excluded by runtime policy. */
export function skippedDiagnostic({
  id,
  category,
  label,
  detail,
}: {
  id: string;
  category: string;
  label: string;
  detail: string;
}): DiagnosticResult {
  return {
    id,
    category,
    label,
    status: DiagnosticStatus.Skip,
    detail,
  };
}
