import { z } from 'zod';

import { GeneralSettingsSchema } from '../settings/schema';

/**
 * Schema for a resolved binary download plan.
 * Contains a version and fully-qualified URLs for the binary and its checksum.
 * Used by both the backend API response and internal provisioning.
 */
export const BinaryDownloadPlanSchema = z.object({
  version: z.string(),
  binaryUrl: z.string(),
  checksumUrl: z.string(),
});

/** A saved desktop automatic-update preference crossing the IPC bridge. */
export const DesktopAutoUpdateEnabledSchema =
  GeneralSettingsSchema.shape.desktopAutoUpdateEnabled.unwrap();

/** Request body of `updates:setAutoUpdateEnabled`. */
export const SetDesktopAutoUpdateEnabledRequestSchema = z.object({
  enabled: DesktopAutoUpdateEnabledSchema,
});
