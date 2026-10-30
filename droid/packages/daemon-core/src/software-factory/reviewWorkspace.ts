import * as fs from 'fs';
import * as path from 'path';

import { z } from 'zod';

import { SESSION_TAG_SOFTWARE_FACTORY_REVIEW } from '@factory/common/session';
import {
  SOFTWARE_FACTORY_ACTIVITY_BRANCH_PREFIX,
  SOFTWARE_FACTORY_REPOS_SUBDIR,
  SOFTWARE_FACTORY_REVIEW_SESSIONS_SUBDIR,
} from '@factory/common/software-factory';
import { MetaError } from '@factory/logging/errors';
import {
  branchExists,
  createDetachedWorktree,
  listWorktrees,
} from '@factory/runtime/git';
import { ensureWorkstreamDirOwnership } from '@factory/software-factory-db';
import { isErrnoException } from '@factory/utils/errors';

import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

const SafePathSegmentSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\w-]+$/);
const ReviewSessionMetadataSchema = z.object({
  activityId: SafePathSegmentSchema,
  changeId: SafePathSegmentSchema,
  workstreamId: SafePathSegmentSchema,
  workstreamSlug: SafePathSegmentSchema,
});

function canonicalPath(value: string): string {
  try {
    return fs.realpathSync.native(value);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return path.resolve(value);
    }
    throw error;
  }
}

function getReviewSessionMetadata(tags: readonly SessionTag[] | undefined) {
  const tag = tags?.find(
    (candidate) => candidate.name === SESSION_TAG_SOFTWARE_FACTORY_REVIEW
  );
  if (!tag) return undefined;

  const parsed = ReviewSessionMetadataSchema.safeParse(tag.metadata);
  if (!parsed.success) {
    throw new MetaError('Invalid Software Factory review session metadata');
  }
  return parsed.data;
}

async function ensureOwnedDirectory(
  directoryPath: string,
  label: string
): Promise<void> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(directoryPath);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      await fs.promises.mkdir(directoryPath, { recursive: true });
      return;
    }
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new MetaError('Software Factory workspace path must be a directory', {
      path: directoryPath,
      reason: label,
    });
  }
}

async function ensureReviewRepoWorktree({
  activityBranch,
  repoDir,
  targetPath,
}: {
  activityBranch: string;
  repoDir: string;
  targetPath: string;
}): Promise<void> {
  const canonicalTargetPath = canonicalPath(targetPath);
  const registered = (await listWorktrees(repoDir)).find(
    (worktree) => canonicalPath(worktree.path) === canonicalTargetPath
  );
  if (registered) {
    if (!fs.existsSync(path.join(targetPath, '.git'))) {
      throw new MetaError('Registered review worktree is missing', {
        path: targetPath,
      });
    }
    return;
  }
  if (fs.existsSync(targetPath)) {
    const entries = await fs.promises.readdir(targetPath);
    if (entries.length > 0) {
      throw new MetaError(
        'Review workspace path is not a registered worktree',
        {
          path: targetPath,
        }
      );
    }
  } else {
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
  }

  const sourceRef = (await branchExists(repoDir, activityBranch))
    ? activityBranch
    : 'HEAD';
  await createDetachedWorktree(repoDir, targetPath, sourceRef);
}

/**
 * Creates stable, activity-scoped detached worktrees for an interactive
 * review session. This namespace is separate from the worker pool's slot
 * directories, so opening or restarting a review cannot consume or mutate a
 * worker checkout.
 */
export async function setupSoftwareFactoryReviewWorkspace({
  tags,
  workstreamDir,
}: {
  tags: readonly SessionTag[] | undefined;
  workstreamDir: string;
}): Promise<string | undefined> {
  const metadata = getReviewSessionMetadata(tags);
  if (!metadata) return undefined;
  if (path.basename(workstreamDir) !== metadata.workstreamSlug) {
    throw new MetaError(
      'Software Factory review session workstream does not match its cwd'
    );
  }
  const ownership = ensureWorkstreamDirOwnership(workstreamDir, {
    workstreamId: metadata.workstreamId,
    slug: metadata.workstreamSlug,
  });
  if (ownership === 'mismatch') {
    throw new MetaError(
      'Software Factory review session workstream does not match its cwd'
    );
  }

  const canonicalWorkstreamDir = await fs.promises.realpath(workstreamDir);
  const reviewSessionsDir = path.join(
    canonicalWorkstreamDir,
    SOFTWARE_FACTORY_REVIEW_SESSIONS_SUBDIR
  );
  const reviewRoot = path.join(reviewSessionsDir, metadata.activityId);
  const reviewReposRoot = path.join(reviewRoot, SOFTWARE_FACTORY_REPOS_SUBDIR);
  const reposRoot = path.join(
    canonicalWorkstreamDir,
    SOFTWARE_FACTORY_REPOS_SUBDIR
  );
  await ensureOwnedDirectory(reviewSessionsDir, 'review sessions directory');
  await ensureOwnedDirectory(reviewRoot, 'review activity directory');
  await ensureOwnedDirectory(reviewReposRoot, 'review repositories directory');
  await ensureOwnedDirectory(reposRoot, 'base repositories directory');

  const repoEntries = await fs.promises.readdir(reposRoot, {
    withFileTypes: true,
  });
  const activityBranch = `${SOFTWARE_FACTORY_ACTIVITY_BRANCH_PREFIX}${metadata.workstreamSlug}/${metadata.changeId}`;
  await Promise.all(
    repoEntries
      .filter(
        (entry) =>
          entry.isDirectory() &&
          !entry.isSymbolicLink() &&
          fs.existsSync(path.join(reposRoot, entry.name, '.git'))
      )
      .map(async (entry) => {
        const targetPath = path.join(reviewReposRoot, entry.name);
        await ensureReviewRepoWorktree({
          activityBranch,
          repoDir: path.join(reposRoot, entry.name),
          targetPath,
        });
        return targetPath;
      })
  );

  return reviewRoot;
}
