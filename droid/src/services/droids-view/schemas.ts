import { z } from 'zod';

import { DROIDS_SEEN_FORMAT_VERSION } from '@/services/droids-view/constants';

/*
 * The seen droids file is shared by every TUI build on the machine, older
 * and newer. Compatibility rules for changing it:
 * - Add fields only as optional, without raising
 *   `DROIDS_SEEN_FORMAT_VERSION`. Readers ignore fields they don't know, and
 *   writers keep them, at the top level and in each session's entry.
 * - Never change what an existing field means. A change older builds can't
 *   read safely raises the version; builds that don't know the new version
 *   then never write the file, and read it only if it still parses here. A
 *   different layout altogether gets a new file name.
 */
export const SeenFileSchema = z
  .object({
    version: z.number(),
    /** Droids without an entry count as seen up to this; epoch milliseconds. */
    baselineAt: z.number(),
    /** Session id → entry; entries this build can't read are kept as they are. */
    sessions: z.record(z.string(), z.unknown()),
  })
  .passthrough();

export const SeenEntrySchema = z
  .object({
    /** The droid counts as seen through this; epoch milliseconds. */
    at: z.number(),
  })
  .passthrough();

/** A file a newer build wrote, whatever its layout; never written here. */
const NewerSeenFileSchema = z
  .object({ version: z.number().gt(DROIDS_SEEN_FORMAT_VERSION) })
  .passthrough();

/** What may sit on disk: a newer build's file, or one this build reads. */
export const StoredSeenFileSchema = z.union([
  NewerSeenFileSchema,
  SeenFileSchema,
]);

/**
 * Environment names saved from the last environment list. Only a cache: a
 * file that doesn't parse is ignored, and the next list replaces it.
 */
export const EnvironmentNamesFileSchema = z.object({
  /** Environment id → name. */
  names: z.record(z.string(), z.string()),
});
