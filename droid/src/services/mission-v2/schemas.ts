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

/** A mission's stored previews by session id, each read on its own. */
export const MissionPreviewCacheFileSchema = z.object({
  version: z.number(),
  previews: z.record(z.string(), z.unknown()),
});
