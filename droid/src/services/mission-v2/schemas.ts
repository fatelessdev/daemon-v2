import { z } from 'zod';

/**
 * An agent's stored preview. Read apart from the file holding it, so one
 * unreadable preview loses only itself.
 */
export const MissionPreviewCacheEntrySchema = z.object({
  updatedAt: z.number(),
  activityAt: z.number().optional(),
  preview: z.object({
    text: z.string(),
    toolName: z.string().nullable(),
    awaitingFirstStep: z.boolean(),
  }),
});

/** What the orchestrator knows about one agent's title. */
export const MissionAgentTitleRecordSchema = z.object({
  /** The title the orchestrator last set or saw listed. */
  title: z.string(),
  /**
   * Titles the orchestrator replaced since the roster last showed its own,
   * which a listing may still show until Cloud Sync catches up.
   */
  previousTitles: z.array(z.string()).optional(),
  /** Set once a person renamed the agent; the orchestrator keeps their title. */
  renamedByUser: z.literal(true).optional(),
});

/** A mission's agent title records by session id, each read on its own. */
export const MissionAgentTitlesFileSchema = z.object({
  version: z.number(),
  agents: z.record(z.string(), z.unknown()),
});

/** A mission's stored previews by session id, each read on its own. */
export const MissionPreviewCacheFileSchema = z.object({
  version: z.number(),
  previews: z.record(z.string(), z.unknown()),
});
