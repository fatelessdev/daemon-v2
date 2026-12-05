import { z } from 'zod';

import {
  WorktreeBranchMode,
  WorktreeLifecycle,
} from '@factory/droid-sdk-core/protocol/droid';

/** Persisted snapshot of setup-script output in a worktree. */
export const SetupOutputSnapshotSchema = z.object({
  entries: z.array(
    z.object({
      path: z.string(),
      fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    })
  ),
  createdAt: z.string(),
  /** HEAD after Factory finished setup, used as a baseline for local commits. */
  headSha: z.string().optional(),
  /**
   * Written only after a newly created ephemeral checkout finishes setup.
   * Older snapshots deliberately have neither field and are not recovery
   * candidates.
   */
  lifecycle: z.literal(WorktreeLifecycle.Ephemeral).optional(),
  setupCompletedAt: z.string().datetime().optional(),
});

/** Runtime-validated options for setting up a git worktree. */
export const WorktreeSetupOptionsSchema = z.object({
  /**
   * The Factory-managed worktrees root the checkout is created under, already
   * resolved from the user's worktree directory setting.
   */
  worktreesRoot: z.string().optional(),
  /** Directory name for this worktree beneath the configured worktrees root. */
  worktreeName: z.string().optional(),
  /** Working directory to start git-root discovery from. */
  cwd: z.string().optional(),
  /** Collision guard appended when the derived branch is already checked out. */
  uniqueSuffix: z.string().optional(),
  /** Selected base branch for Desktop worktree sessions. */
  selectedBaseBranch: z.string().optional(),
  /** Whether to copy or directly attach to the selected base branch. */
  branchMode: z.nativeEnum(WorktreeBranchMode).optional(),
  /** Explicit branch name requested by the user. */
  newBranch: z.string().optional(),
  /** Slug used to derive a generated branch name. */
  promptSlug: z.string().optional(),
  /** Whether a new checkout should be seeded from `.worktreeinclude`. */
  seedWorktreeIncludes: z.boolean().optional(),
  /** Remote-tracking ref used to materialize an origin-only existing branch. */
  existingBranchStartRef: z
    .string()
    .regex(/^refs\/remotes\/[^/]+\/.+/)
    .optional(),
  /**
   * Remote-tracking ref to cut a new branch copy from.
   */
  newBranchStartRef: z.string().optional(),
  /**
   * Another machine's workspace, checked out over a newly created checkout
   * before its gitignored files are seeded. The checkout must be cut at the
   * snapshot's HEAD, and the repository must already hold its commits.
   */
  workspaceSnapshot: z
    .object({
      workingTreeSha: z.string(),
      /** The index to restore. */
      indexTreeSha: z.string(),
      /** The directory the snapshot was taken in, created if missing. */
      relativeCwd: z.string(),
    })
    .optional(),
});
