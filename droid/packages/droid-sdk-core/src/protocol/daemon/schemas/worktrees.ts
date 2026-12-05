import { z } from 'zod';

import { WorktreeLifecycle } from '../../droid';
import {
  JsonRpcBaseRequestSchema,
  JsonRpcBaseResponseSuccessSchema,
  JsonRpcBaseResponseFailureSchema,
} from '../../shared';
import { filterInvalidArrayEntries } from '../../shared/schemas';
import { DaemonDroidMethod } from './enums';

// ============================================================
// List Managed Worktrees
// ============================================================

export const DaemonManagedWorktreeSessionSchema = z.object({
  sessionId: z.string().min(1),
  title: z.string().min(1),
  /** Unix timestamp in seconds. */
  updatedAt: z.number(),
});

export const DaemonManagedWorktreeSchema = z.object({
  path: z.string().min(1),
  repoRoot: z.string().min(1),
  branch: z.string().optional(),
  lifecycle: z.nativeEnum(WorktreeLifecycle),
  sessions: z.array(DaemonManagedWorktreeSessionSchema),
  /**
   * Whether the daemon's removal would accept the checkout now: Factory
   * created it, and no Droid process holds it but the ones this daemon
   * hosts the checkout's sessions in, which a removal closes. The only
   * answer a client offers deletion on; one an older daemon omits counts as
   * false. Opening the checkout does not depend on it.
   */
  removable: z.boolean().optional(),
  /**
   * Whether the checkout has no uncommitted user work. Setup-profile output
   * covered by the setup snapshot does not make the checkout dirty.
   */
  isClean: z.boolean().optional(),
  /** Approximate allocated disk footprint, when explicitly requested. */
  sizeBytes: z.number().int().nonnegative().optional(),
});

export const DaemonListManagedWorktreesRequestParamsSchema = z
  .object({
    /**
     * Include disk-usage estimates. These are intentionally opt-in because
     * scanning a checkout can take several seconds.
     */
    includeSizes: z.boolean().optional(),
  })
  .strict();

export const DaemonListManagedWorktreesResultSchema = z.object({
  worktrees: filterInvalidArrayEntries(DaemonManagedWorktreeSchema),
  /**
   * True while background cleanliness checks are still filling the cache.
   * A follow-up request will carry the completed `isClean` values.
   */
  cleanlinessPending: z.boolean().optional(),
  /**
   * True when requested size estimates were still being measured when the
   * request's time budget lapsed. The daemon keeps measuring them into its
   * cache, so a follow-up request will carry more of them.
   */
  sizesPending: z.boolean().optional(),
});

export const DaemonListManagedWorktreesRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.LIST_MANAGED_WORKTREES),
    params: DaemonListManagedWorktreesRequestParamsSchema,
  });

export const DaemonListManagedWorktreesResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonListManagedWorktreesResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// ============================================================
// Cleanup Worktree
// ============================================================
//
// Tears down one Factory-managed worktree on the target daemon machine:
// archives every session that ran in it, runs the cleanup script of the setup
// profile the worktree was created with, removes the worktree directory, and
// optionally deletes the worktree branch locally and on the remote.

/**
 * Why a worktree directory survived a cleanup request. A cleanup request is
 * the user asking for the checkout to go, so the daemon forces it and reports
 * `removal_failed` for an outcome it could not help, or `in_use` when a
 * Droid process holds the checkout that the removal does not close: force
 * overrides a dirty tree, never an occupant. The
 * `uncommitted_changes` member mirrors the internal cleanup union, where the
 * unforced auto-delete and orphan sweeps do preserve a dirty checkout; a
 * cleanup response never carries it.
 */
export const DaemonWorktreePreservedReasonSchema = z.enum([
  'uncommitted_changes',
  'removal_failed',
  'in_use',
]);

export const DaemonCleanupWorktreeRequestParamsSchema = z
  .object({
    /** Absolute path of the worktree to tear down. */
    worktreePath: z.string().min(1),
    /**
     * Delete the worktree's branch in the parent repository. Skipped when
     * the worktree directory could not be removed, because git refuses to
     * delete a branch that is still checked out somewhere.
     */
    deleteLocalBranch: z.boolean().optional(),
    /** Delete the worktree's branch on its tracking remote. */
    deleteRemoteBranch: z.boolean().optional(),
    /**
     * Remove the worktree even when it holds uncommitted changes. Vestigial:
     * the daemon does not read it, because a cleanup request is a deletion the
     * user asked for and is honored either way. Clients still send it so the
     * intent stays on the wire if deletion is ever gated on it again.
     */
    force: z.boolean().optional(),
  })
  .strict();

export const DaemonCleanupWorktreeResultSchema = z.object({
  /** Path of the worktree the daemon acted on. */
  worktreePath: z.string(),
  /** Branch that was checked out in the worktree, when resolvable. */
  branch: z.string().optional(),
  /** Sessions archived by this request (already-archived ones excluded). */
  archivedSessionIds: z.array(z.string()),
  /** True when the worktree directory is gone after this request. */
  worktreeRemoved: z.boolean(),
  /** Set when the worktree directory was intentionally kept. */
  preservedReason:
    DaemonWorktreePreservedReasonSchema.optional().catch(undefined),
  /** True when the local branch was deleted. */
  localBranchDeleted: z.boolean(),
  /** True when the remote branch was deleted. */
  remoteBranchDeleted: z.boolean(),
  /**
   * Human-readable notes about steps that were skipped or failed. Cleanup
   * is best-effort, so partial failures are reported here instead of
   * failing the whole request.
   */
  warnings: z.array(z.string()),
  // No `.strict()`: this is daemon-produced result data, so an older client
  // must tolerate (strip) fields a newer daemon adds instead of hard-failing
  // the whole response.
});

export const DaemonCleanupWorktreeRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.CLEANUP_WORKTREE),
    params: DaemonCleanupWorktreeRequestParamsSchema,
  });

// ============================================================
// Inspect Worktree Deletion
// ============================================================
//
// Read-only companion to cleanup: what the user stands to lose by deleting
// one worktree. Asked for when the confirmation opens, so the dialog can name
// the work in the checkout and the commits each branch deletion would take
// with it, rather than making the user guess.

export const DaemonInspectWorktreeDeletionRequestParamsSchema = z
  .object({
    /** Absolute path of the worktree the confirmation is about. */
    worktreePath: z.string().min(1),
  })
  .strict();

/** The most relevant pull request for the worktree branch. */
export const DaemonWorktreeBranchPullRequestSchema = z.object({
  state: z.enum(['open', 'merged', 'closed']),
  /** Omitted when the provider answered with a URL that failed validation. */
  url: z.string().optional(),
  title: z.string().optional(),
});

export const DaemonInspectWorktreeDeletionResultSchema = z.object({
  /** Path the daemon inspected. */
  worktreePath: z.string(),
  /** Branch checked out in the worktree; absent on a detached HEAD. */
  branch: z.string().optional(),
  /** Tracked files carrying staged or unstaged changes. */
  changedFiles: z.number(),
  /** Lines added across those tracked files. */
  additions: z.number(),
  /** Lines removed across those tracked files. */
  deletions: z.number(),
  /** Untracked files git would not preserve. */
  untrackedFiles: z.number(),
  /** Commits beyond the remote or setup baseline; omitted if neither resolves. */
  localOnlyCommits: z.number().optional(),
  /** Omitted when no pull request was found or the lookup could not answer. */
  pullRequest:
    DaemonWorktreeBranchPullRequestSchema.optional().catch(undefined),
  /** Whether the remote still has a branch of this name to delete. */
  hasRemoteBranch: z.boolean(),
  /** Whether commit counts used cached refs after the remote could not refresh. */
  remoteRefsStale: z.boolean(),
  // No `.strict()`: this is daemon-produced result data, so an older client
  // must tolerate (strip) fields a newer daemon adds instead of hard-failing
  // the whole response.
});

export const DaemonInspectWorktreeDeletionRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.INSPECT_WORKTREE_DELETION),
    params: DaemonInspectWorktreeDeletionRequestParamsSchema,
  });

export const DaemonInspectWorktreeDeletionResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonInspectWorktreeDeletionResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const DaemonCleanupWorktreeResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonCleanupWorktreeResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);
