import { logWarn } from '@factory/logging';
import { pickDefaultBranch } from '@factory/runtime/git';

import type { BranchInfo, ReviewRemoteTarget } from '@/components/review/types';
import { getI18n } from '@/i18n';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import {
  getAllBranches,
  getCurrentBranch,
  getDefaultBaseBranch,
} from '@/services/git-operations';
import { BranchFetchResult } from '@/services/review/types';

/** Current first, then the suggested base, then alphabetical. */
function sortBranches(
  branches: BranchInfo[],
  suggestedBaseBranch: string | null
): BranchInfo[] {
  return branches.sort((a, b) => {
    if (a.isCurrent) return -1;
    if (b.isCurrent) return 1;

    if (a.name === suggestedBaseBranch) return -1;
    if (b.name === suggestedBaseBranch) return 1;

    return a.name.localeCompare(b.name);
  });
}

function toBranchFetchError(error: string): BranchFetchResult {
  return {
    branches: [],
    currentBranch: null,
    suggestedBaseBranch: null,
    error,
  };
}

/**
 * Fetch and prepare local branch data for the branch selection screen
 */
export async function fetchBranchData(): Promise<BranchFetchResult> {
  try {
    // Fetch all git data in parallel for better performance
    const [branches, currentBranch, suggestedBaseBranch] = await Promise.all([
      getAllBranches(),
      getCurrentBranch(),
      getDefaultBaseBranch(),
    ]);

    return {
      branches: sortBranches(branches, suggestedBaseBranch),
      currentBranch,
      suggestedBaseBranch,
      error: null,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logWarn('Failed to fetch branch data', { error: errorMessage });

    return toBranchFetchError(errorMessage);
  }
}

/**
 * Branch data for a droid on another machine, from its daemon's view of the
 * droid's folder.
 */
export async function fetchRemoteBranchData({
  machineId,
  cwd,
}: ReviewRemoteTarget): Promise<BranchFetchResult> {
  const t = getI18n().t;
  if (!cwd) {
    return toBranchFetchError(t('common:review.failedToLoadBranches'));
  }
  try {
    const controller =
      await getTuiDaemonAdapter().controllerForMachine(machineId);
    const result = await controller.listGitBranches(cwd);
    if (!result.isGitRepository) {
      return toBranchFetchError(t('common:review.notGitRepository'));
    }
    const suggestedBaseBranch =
      pickDefaultBranch(result.branches, result.defaultBranch) ?? null;
    return {
      branches: sortBranches(
        result.branches.map((name) => ({
          name,
          isRemote: false,
          isCurrent: name === result.currentBranch,
        })),
        suggestedBaseBranch
      ),
      currentBranch: result.currentBranch,
      suggestedBaseBranch,
      error: null,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logWarn('Failed to fetch remote branch data', { error: errorMessage });
    return toBranchFetchError(errorMessage);
  }
}

/**
 * Filter branches based on search query
 */
export function filterBranches(
  branches: BranchInfo[],
  query: string
): BranchInfo[] {
  if (!query.trim()) {
    return branches;
  }

  const lowerQuery = query.toLowerCase();
  return branches.filter((branch) =>
    branch.name.toLowerCase().includes(lowerQuery)
  );
}
