import { findGitRoot } from '@factory/runtime/shell';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import {
  getCachedHintState,
  markGapHintShown,
  markNoReportHintShown,
} from '@/utils/getReadinessHint/shownCache';
import type {
  CachedReadinessHintState,
  GapReadinessHint,
  ReadinessHint,
} from '@/utils/getReadinessHint/types';
import { deferStartupWarning } from '@/utils/startupTrace';

function pickUnseenGapHint(
  gitRoot: string,
  cache: CachedReadinessHintState | null
): GapReadinessHint | null {
  const cached = cache?.lastSeenGaps;
  if (!cached || cached.length === 0) return null;
  const unseen = cached.filter((id) => cache.gapsShown[id] === undefined);
  if (unseen.length === 0) return null;
  const picked = unseen[Math.floor(Math.random() * unseen.length)];
  return { kind: 'gap', gitRoot, criterionId: picked };
}

/**
 * Resolves the readiness hint eligible for this launch from the persisted
 * per-git-root hint cache, without touching the network or full services:
 * safe for first-frame rendering. Returns null outside a repository, when
 * every hint was already shown, or when the cache is unreadable (fail-open
 * to no hint). Showing a hint must be recorded via
 * {@link markReadinessHintAsShown} or it stays eligible forever.
 */
export function getReadinessHintSync(
  gitRootInput?: string | null
): ReadinessHint | null {
  try {
    const gitRoot =
      gitRootInput === undefined
        ? findGitRoot(getAgentWorkingDirectory())
        : gitRootInput;
    if (!gitRoot) return null;
    const cache = getCachedHintState(gitRoot);
    const gapHint = pickUnseenGapHint(gitRoot, cache);
    if (gapHint !== null) return gapHint;
    if (cache?.hasPreviousReport === true) return null;
    if (cache?.noReportShown === true) return null;
    return { kind: 'no-report', gitRoot };
  } catch (error) {
    deferStartupWarning((warn) =>
      warn('getReadinessHintSync failed; falling back to no hint', {
        reason: getErrorKind(error),
      })
    );
    return null;
  }
}

/**
 * Persists the shown marker for a hint the UI actually committed to the
 * screen. Call once per surfaced hint (not per mount); a failed persist is
 * logged and the hint may resurface next launch.
 */
export function markReadinessHintAsShown(hint: ReadinessHint): void {
  try {
    if (hint.kind === 'no-report') {
      markNoReportHintShown(hint.gitRoot);
    } else {
      markGapHintShown(hint.gitRoot, hint.criterionId);
    }
  } catch (error) {
    deferStartupWarning((warn) =>
      warn('markReadinessHintAsShown failed to persist suppression marker', {
        reason: getErrorKind(error),
      })
    );
  }
}
