import { exec } from 'child_process';
import { promisify } from 'util';

import {
  READINESS_CRITERIA,
  ReadinessLevel,
} from '@factory/common/agentReadiness';
import {
  fetchPreviousReadinessReportResult,
  getLocalReadinessReportPath,
} from '@factory/droid-core/api/readiness';
import { logWarn } from '@factory/logging';
import { findGitRoot } from '@factory/runtime/shell';
import {
  CriterionStatus,
  getCriterionStatus,
  sanitizeGitRemoteUrl,
} from '@factory/utils/agentReadiness';

import { isAirgapEnabled } from '@/environment';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { L1_HINT_COPY } from '@/utils/getReadinessHint/constants';
import {
  persistPrimeResult,
  wasPrimeResultRefreshedAfter,
} from '@/utils/getReadinessHint/shownCache';

import type { FactoryAgentReadinessReport } from '@factory/common/agentReadiness';

const execAsync = promisify(exec);

const GIT_REMOTE_TIMEOUT_MS = 2000;
const READINESS_HINT_PRIME_TTL_MS = 5 * 60 * 1000;

/** Resolves `origin` via `git remote get-url`; async, only used on the prime path. */
async function getOriginRemoteUrl(gitRoot: string): Promise<string | null> {
  try {
    const { stdout } = await execAsync('git remote get-url origin', {
      cwd: gitRoot,
      timeout: GIT_REMOTE_TIMEOUT_MS,
    });
    const sanitized = sanitizeGitRemoteUrl(stdout.trim());
    return sanitized || null;
  } catch {
    return null;
  }
}

/** L1 criteria that are Failed and have hardcoded hint copy, in canonical order. */
function getFailingL1CriterionIds(
  reportSignals: FactoryAgentReadinessReport['report']
): string[] {
  return READINESS_CRITERIA.filter((criterion) => {
    if (criterion.level !== ReadinessLevel.Level1) return false;
    if (L1_HINT_COPY[criterion.id as keyof typeof L1_HINT_COPY] === undefined)
      return false;
    const evaluation = reportSignals[criterion.id];
    if (!evaluation) return false;
    return getCriterionStatus(evaluation) === CriterionStatus.Failed;
  }).map((c) => c.id);
}

/**
 * Async startup prime: fetches the most recent readiness report and persists
 * failing L1 IDs so the NEXT cold-start can surface a gap hint synchronously.
 * Best-effort; never throws, never blocks startup.
 */
export async function primeReadinessHint(): Promise<void> {
  try {
    const gitRoot = findGitRoot(getAgentWorkingDirectory());
    if (!gitRoot) return;
    if (
      wasPrimeResultRefreshedAfter(
        gitRoot,
        Date.now() - READINESS_HINT_PRIME_TTL_MS
      )
    ) {
      return;
    }

    const repoUrl = await getOriginRemoteUrl(gitRoot);
    if (!repoUrl) return;

    const result = await fetchPreviousReadinessReportResult(repoUrl, {
      localReportPath: getLocalReadinessReportPath(gitRoot),
      skipRemote: isAirgapEnabled(),
    });
    if (!result.ok) return;

    const report = result.report;
    const hasPreviousReport = report !== null;
    const failingL1 =
      report === null ? [] : getFailingL1CriterionIds(report.report);
    persistPrimeResult(gitRoot, failingL1, hasPreviousReport);
  } catch (error) {
    logWarn('primeReadinessHint failed', { error });
  }
}
