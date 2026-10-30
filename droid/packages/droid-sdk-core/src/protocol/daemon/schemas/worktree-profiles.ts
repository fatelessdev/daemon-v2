import { z } from 'zod';

import { DaemonDroidMethod } from './enums';
import {
  JsonRpcBaseRequestSchema,
  JsonRpcBaseResponseSuccessSchema,
  JsonRpcBaseResponseFailureSchema,
} from '../../shared';
import { filterInvalidArrayEntries } from '../../shared/schemas';

// ============================================================
// Worktree Setup Profiles
// ============================================================
//
// Schemas for the worktree setup-profile lifecycle: list, save, and delete
// profiles stored on the target daemon machine. Profiles are
// scoped per canonical-repo-hash and contain a setup script that the daemon
// runs in the newly created worktree before initializing the user session.

/**
 * A full setup script for a profile. The daemon runs it as a single shell
 * script (`bash -lc` on macOS/Linux, PowerShell on Windows) inside the new
 * worktree, so multi-line scripts, pipelines, and shell built-ins are all
 * supported. Scripts are always authored by the user, and the execution
 * environment is stripped of Factory credentials.
 */
export const WorktreeSetupScriptSchema = z.string().trim().max(100000);

/** Prompt sent to Droid before the task that starts a worktree session. */
const WorktreeSetupInitialPromptSchema = z.string().trim().max(100000);

/**
 * Where a profile file lives. `local` profiles live in the user's factory home
 * and are editable from the app; `repository` profiles are committed to
 * `<repo>/.factory/worktree-setups/` and shared with everyone working in the
 * repo, so the daemon exposes them read-only. Derived from the directory the
 * file was read from, never from the file itself.
 */
export const WorktreeSetupProfileSourceSchema = z.enum(['local', 'repository']);

const WorktreeSetupProfileContentSchema = z.object({
  /**
   * Setup script run in the worktree before the session starts. Omitted
   * when the profile only sends an initial prompt.
   */
  script: WorktreeSetupScriptSchema.optional(),
  /** Prompt sent before the task that starts a worktree session. */
  initialPrompt: WorktreeSetupInitialPromptSchema.optional(),
  /**
   * Script run in the worktree right before the worktree directory is
   * removed, for tearing down whatever the setup script started.
   */
  cleanupScript: WorktreeSetupScriptSchema.optional(),
});

/**
 * Summary of a setup profile, returned by the list RPC. Contains enough
 * information for the UI to populate a profile selector without reading
 * the full profile file.
 */
export const WorktreeSetupProfileSummarySchema =
  WorktreeSetupProfileContentSchema.extend({
    /** Daemon-generated UUID for the profile. */
    id: z.string().uuid(),
    /** User-provided display name. */
    name: z.string().trim().min(1).max(100),
    /**
     * Where the profile came from. The daemon always sets it; optional on the
     * wire so a payload without it is treated as `local`, the source that
     * needs no repository trust.
     */
    source: WorktreeSetupProfileSourceSchema.optional().catch(undefined),
    /** ISO timestamp of profile creation. */
    createdAt: z.string().datetime(),
    /** ISO timestamp of last profile update. */
    updatedAt: z.string().datetime(),
    // No `.strict()`: this is daemon-produced result data, so an older client
    // must tolerate (strip) fields a newer daemon adds instead of hard-failing.
  });

/**
 * A resolved profile: the file's contents plus the identity, timestamps, and
 * source the daemon derives for it. Returned by the save RPC.
 */
export { WorktreeSetupProfileSummarySchema as WorktreeSetupProfileFileSchema };

/**
 * Shape of a setup profile file on disk, in either location: the user's
 * factory home or `<repo>/.factory/worktree-setups/*.yaml`.
 *
 * The file only carries what a human writes. Identity (`id`), timestamps, and
 * `source` are all derived by the daemon from the file's path and contents, so
 * a profile can be authored by hand in a text editor and copied between
 * projects and machines without carrying dead metadata.
 */
export const WorktreeSetupProfileFileContentsSchema =
  WorktreeSetupProfileContentSchema.extend({
    /** Display name. Derived from the file name when omitted. */
    name: z.string().trim().min(1).max(100).optional(),
  }).strict();

// ============================================================
// List Worktree Setup Profiles
// ============================================================

export const DaemonListWorktreeSetupProfilesRequestParamsSchema = z
  .object({
    /** Working directory used to resolve the canonical repo root. */
    cwd: z.string(),
  })
  .strict();

// No `.strict()` on result schemas: an older client must tolerate (strip)
// fields a newer daemon adds instead of failing the whole response.
export const DaemonListWorktreeSetupProfilesResultSchema = z.object({
  profiles: filterInvalidArrayEntries(WorktreeSetupProfileSummarySchema),
  /** ID of the last-used profile for this project, if any. */
  lastUsedProfileId: z.string().uuid().optional(),
  /**
   * Canonical repo root `cwd` resolved to, so callers can scope per-project
   * state to the repository rather than to whichever checkout (worktree or
   * subdirectory) the request was made from. Absent when `cwd` is not in a
   * git repository.
   */
  repoRoot: z.string().optional(),
});

export const DaemonListWorktreeSetupProfilesRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.LIST_WORKTREE_SETUP_PROFILES),
    params: DaemonListWorktreeSetupProfilesRequestParamsSchema,
  });

export const DaemonListWorktreeSetupProfilesResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonListWorktreeSetupProfilesResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// ============================================================
// Save Worktree Setup Profile
// ============================================================

export const DaemonSaveWorktreeSetupProfileRequestParamsSchema = z
  .object({
    /** Working directory used to resolve the canonical repo root. */
    cwd: z.string(),
    /** User-provided display name for the profile. */
    name: z.string().trim().min(1).max(100),
    /** Setup script to store in the profile. */
    script: WorktreeSetupScriptSchema.optional(),
    /** Prompt sent before the task that starts a worktree session. */
    initialPrompt: WorktreeSetupInitialPromptSchema.optional(),
    /** Script run in the worktree before the worktree directory is removed. */
    cleanupScript: WorktreeSetupScriptSchema.optional(),
    /**
     * Optional existing profile ID to update. When omitted, a new profile
     * is created with a daemon-generated UUID.
     */
    profileId: z.string().uuid().optional(),
  })
  .strict()
  .refine(
    ({ script, initialPrompt, cleanupScript }) =>
      [script, initialPrompt, cleanupScript].some(
        (value) => (value?.length ?? 0) > 0
      ),
    {
      message:
        'A setup script, an initial prompt, or a cleanup script is required',
      path: ['script'],
    }
  );

// No `.strict()` on result schemas: an older client must tolerate (strip)
// fields a newer daemon adds instead of failing the whole response.
export const DaemonSaveWorktreeSetupProfileResultSchema = z.object({
  /** The saved profile with its daemon-derived id, source, and timestamps. */
  profile: WorktreeSetupProfileSummarySchema,
});

export const DaemonSaveWorktreeSetupProfileRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.SAVE_WORKTREE_SETUP_PROFILE),
    params: DaemonSaveWorktreeSetupProfileRequestParamsSchema,
  });

export const DaemonSaveWorktreeSetupProfileResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonSaveWorktreeSetupProfileResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// ============================================================
// Delete Worktree Setup Profile
// ============================================================

export const DaemonDeleteWorktreeSetupProfileRequestParamsSchema = z
  .object({
    /** Working directory used to resolve the canonical repo root. */
    cwd: z.string(),
    /** ID of the profile to delete. */
    profileId: z.string().uuid(),
  })
  .strict();

// No `.strict()` on result schemas: an older client must tolerate (strip)
// fields a newer daemon adds instead of failing the whole response.
export const DaemonDeleteWorktreeSetupProfileResultSchema = z.object({
  success: z.boolean(),
});

export const DaemonDeleteWorktreeSetupProfileRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.DELETE_WORKTREE_SETUP_PROFILE),
    params: DaemonDeleteWorktreeSetupProfileRequestParamsSchema,
  });

export const DaemonDeleteWorktreeSetupProfileResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonDeleteWorktreeSetupProfileResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);
