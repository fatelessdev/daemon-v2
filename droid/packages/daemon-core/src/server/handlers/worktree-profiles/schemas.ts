import { z } from 'zod';

/**
 * Persisted index stored beside a project's local worktree setup profiles.
 * Deliberately not strict: a field added by a newer daemon must not make an
 * older one discard the whole index.
 */
export const WorktreeSetupProfileIndexSchema = z.object({
  repoRoot: z.string(),
  lastUsedProfileId: z.string().uuid().optional(),
  retiredFileNames: z.array(z.string()).optional(),
});

export type WorktreeSetupProfileIndex = z.infer<
  typeof WorktreeSetupProfileIndexSchema
>;
