import fs from 'fs';

import { SessionSummaryEventSchema } from '@factory/common/session/summary';
import { escapeJsonLineSeparators } from '@factory/droid-sdk-core/protocol/shared';
import { hasLegacySessionTitle } from '@factory/utils/session';

import { SummaryTypeSchema } from './schemas';
import { withFileLockSync, withFileLockSyncSection } from '../../../auth/src';
import { SessionPathReadError } from '../errors';

import type {
  SessionSummaryMutator,
  SessionSummaryRewriteOptions,
  SessionSummaryRewriteResult,
} from '../types';

function rewriteLocked(
  sessionPath: string,
  mutate: SessionSummaryMutator,
  options: SessionSummaryRewriteOptions
): SessionSummaryRewriteResult | undefined {
  const earlyStats = options.readStats?.(sessionPath);
  const lines = fs.readFileSync(sessionPath, 'utf-8').split('\n');
  let firstLine = -1;
  let raw: unknown;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    try {
      raw = JSON.parse(line);
    } catch (error) {
      if (options.allowPreamble) continue;
      throw error;
    }
    if (SummaryTypeSchema.safeParse(raw).success) {
      firstLine = index;
      break;
    }
    if (!options.allowPreamble) {
      throw new SessionPathReadError(
        'Invalid session file: first line is not session_start event'
      );
    }
  }
  if (firstLine === -1) return undefined;
  const parsed = SessionSummaryEventSchema.safeParse(raw);
  if (!parsed.success) {
    throw new SessionPathReadError(
      'Invalid session file: invalid session summary',
      { cause: parsed.error }
    );
  }
  const next = mutate(parsed.data, {
    hasLegacyTitle: hasLegacySessionTitle(raw),
  });
  if (next === undefined) return undefined;
  const originalStats = options.readStats
    ? earlyStats
    : fs.statSync(sessionPath);
  lines[firstLine] = escapeJsonLineSeparators(JSON.stringify(next));
  fs.writeFileSync(sessionPath, lines.join('\n'));
  options.afterWrite?.(next, originalStats);
  return {
    summary: next,
    messageCount: Math.max(
      lines.filter((line) => line.trim().length > 0).length - 1,
      0
    ),
    stats: options.readStats?.(sessionPath),
  };
}

/**
 * Read, mutate and replace a summary under the existing transcript append lock.
 * Returning undefined from mutate leaves the file untouched. The critical
 * section is synchronous, including the caller's metadata handling or moves.
 */
export function rewriteSessionSummaryLine(
  sessionPath: string,
  mutate: SessionSummaryMutator,
  options: SessionSummaryRewriteOptions = {}
): SessionSummaryRewriteResult | undefined {
  return withFileLockSync(`${sessionPath}.events.lock`, () =>
    rewriteLocked(sessionPath, mutate, options)
  );
}

/** Wait asynchronously for the same lock, without yielding while holding it. */
export function rewriteSessionSummaryLineAsync(
  sessionPath: string,
  mutate: SessionSummaryMutator,
  options: SessionSummaryRewriteOptions = {}
): Promise<SessionSummaryRewriteResult | undefined> {
  return withFileLockSyncSection(`${sessionPath}.events.lock`, () =>
    rewriteLocked(sessionPath, mutate, options)
  );
}
