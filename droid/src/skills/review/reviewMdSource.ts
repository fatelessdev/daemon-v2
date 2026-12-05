import * as path from 'path';

import { REVIEW_MD_FILE_NAMES } from '@factory/droid-core/core/constants';
import { logWarn } from '@factory/logging';
import { getFactoryHome } from '@factory/runtime/cli/home';
import { findGitRoot } from '@factory/runtime/shell';
import { isPathEqualOrDescendant } from '@factory/runtime/shell/path-comparison';

import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { getSandboxService } from '@/services/SandboxService';
import { REVIEW_MD_DENIED_DIR_NAMES } from '@/skills/review/constants';
import {
  getGuidelineDirectoryScope,
  getGuidelineProjectBoundary,
  getHomeDirSpellings,
  readGuidelineFile,
  resolveGuidelineFile,
} from '@/utils/agentsMdGuidelines';
import { GuidelineReadStatus, type GuidelineSkipReason } from '@/utils/enums';

type RootReviewMdRead =
  | { status: 'missing' }
  | { status: 'loaded'; filePath: string; content: string }
  | {
      status: 'skipped';
      filePath: string;
      fileName: string;
      reason: GuidelineSkipReason;
    };

/** True if any whole path segment in `relativeDir` matches the deny-list. */
export function isDeniedReviewGuidelineDir(relativeDir: string): boolean {
  if (!relativeDir || relativeDir === '.') return false;
  return relativeDir
    .split(/[\\/]+/)
    .some(
      (seg) =>
        seg.length > 0 &&
        seg !== '.' &&
        REVIEW_MD_DENIED_DIR_NAMES.has(seg.toLowerCase())
    );
}

/**
 * Resolves the repository root used for `REVIEW.md` lookup, or `null` when
 * running directly in the user's home directory.
 */
export function resolveReviewGuidelineRoot(
  cwd?: string,
  options?: { gitRoot?: string | null; homeDir?: string }
): string | null {
  const startDir = path.resolve(cwd ?? getAgentWorkingDirectory());
  const homeDir = path.resolve(options?.homeDir ?? getFactoryHome());
  const discoveredGitRoot =
    options?.gitRoot === undefined ? findGitRoot(startDir) : options.gitRoot;
  const gitRoot =
    discoveredGitRoot !== null &&
    isPathEqualOrDescendant(startDir, discoveredGitRoot)
      ? path.resolve(discoveredGitRoot)
      : null;
  const repoRoot = getGuidelineProjectBoundary(gitRoot, homeDir) ?? startDir;
  if (new Set(getHomeDirSpellings(homeDir)).has(repoRoot)) {
    return null;
  }
  return repoRoot;
}

function isSandboxReadAllowed(filePath: string): boolean {
  try {
    const { deniedEntries } = getSandboxService().checkDirectoryReadPolicy(
      path.dirname(filePath),
      [path.basename(filePath)],
      []
    );
    return deniedEntries.size === 0;
  } catch {
    return false;
  }
}

function isSandboxReadPolicyActive(): boolean {
  try {
    return getSandboxService().isEnabled();
  } catch {
    return true;
  }
}

/** Reads root `REVIEW.md` for the repo containing `cwd`. */
export async function readRootReviewMd(
  cwd?: string
): Promise<RootReviewMdRead> {
  try {
    const repoRoot = resolveReviewGuidelineRoot(cwd);
    if (!repoRoot) return { status: 'missing' };
    const scope = getGuidelineDirectoryScope({
      dir: repoRoot,
      isPersonal: false,
      levelDir: repoRoot,
      projectRoot: repoRoot,
    });
    if (!scope) return { status: 'missing' };

    const fileName = REVIEW_MD_FILE_NAMES[0];
    const filePath = path.join(repoRoot, fileName);
    const resolution = resolveGuidelineFile(filePath, scope);
    if (resolution.status === GuidelineReadStatus.Missing) {
      return { status: 'missing' };
    }
    const sandboxActive = isSandboxReadPolicyActive();
    if (resolution.status === GuidelineReadStatus.Skipped) {
      if (sandboxActive) {
        return { status: 'missing' };
      }
      return {
        status: 'skipped',
        filePath,
        fileName,
        reason: resolution.reason,
      };
    }
    if (!isSandboxReadAllowed(resolution.realPath)) {
      return { status: 'missing' };
    }

    const read = await readGuidelineFile(filePath, scope, resolution);
    if (read.status === GuidelineReadStatus.Loaded) {
      return { status: 'loaded', filePath, content: read.content };
    }
    if (read.status === GuidelineReadStatus.Skipped) {
      if (sandboxActive) {
        return { status: 'missing' };
      }
      return { status: 'skipped', filePath, fileName, reason: read.reason };
    }
    return { status: 'missing' };
  } catch (error) {
    logWarn('[reviewMdSource] Failed to read root REVIEW.md', {
      error,
      ...(cwd ? { cwd } : {}),
    });
    return { status: 'missing' };
  }
}
