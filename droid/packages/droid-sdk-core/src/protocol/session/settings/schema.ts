import { z } from 'zod';

import { TokenCountsScope, WorktreeLifecycle } from '../../droid/enums';

/**
 * Git worktree metadata persisted for a session, used to restore the sidebar
 * project hierarchy and to drive worktree cleanup long after the session that
 * made the checkout is gone: no session-lifecycle path removes it.
 */
export const SessionWorktreeMetadataSchema = z.object({
  branch: z.string().optional(),
  /**
   * Absent on a checkout Factory adopted rather than created, so a session
   * that reuses an existing checkout (`droid --worktree` on one it did not
   * make) records none. Only the user's choice at creation time records a
   * lifecycle, so nothing may presume an unset one is {@link
   * WorktreeLifecycle.Ephemeral} and spend it against the worktree limit.
   */
  lifecycle: z.nativeEnum(WorktreeLifecycle).optional(),
  /**
   * Absolute path to the worktree checkout itself, as opposed to `repoRoot`,
   * which is the main repository the checkout was cut from.
   */
  path: z.string().optional(),
  /**
   * Persistent linked checkout this worktree was created from. Lets clients
   * nest an ephemeral child under that checkout rather than the main repo.
   */
  parentWorktreePath: z.string().optional(),
  /**
   * When the worktree checkout was removed. Kept so a session outlives its
   * checkout with its parent project identity intact instead of degrading to an
   * unresolvable directory.
   */
  removedAt: z.string().optional(),
  repoRoot: z.string(),
  /** Setup profile used to create the worktree, retained for teardown cleanup. */
  setupProfileId: z.string().optional(),
});

export type SessionWorktreeMetadata = z.infer<
  typeof SessionWorktreeMetadataSchema
>;

const SystemPromptContentSchema = z.string().regex(/\S/, {
  message: 'System prompt content must not be empty',
});

/** Custom behavioral prompt configuration captured for a session. */
export const SystemPromptConfigSchema = z.union([
  SystemPromptContentSchema,
  z.preprocess(
    (value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? { ...value, type: 'preset', preset: 'droid' }
        : value,
    z
      .object({
        type: z.literal('preset'),
        preset: z.literal('droid'),
        append: SystemPromptContentSchema,
      })
      .strict()
  ),
]);

export type SystemPromptConfig = z.infer<typeof SystemPromptConfigSchema>;

/**
 * Token usage schema for session settings.
 * Tracks LLM token consumption for a session.
 */
export const TokenUsageSchema = z
  .object({
    inputTokens: z.number(),
    outputTokens: z.number(),
    cacheCreationTokens: z.number(),
    cacheReadTokens: z.number(),
    thinkingTokens: z.number(),
    factoryCredits: z.number().optional(),
    tokenCountsScope: z
      .nativeEnum(TokenCountsScope)
      .optional()
      .catch(undefined),
  })
  .strip();

export type TokenUsage = z.infer<typeof TokenUsageSchema>;
