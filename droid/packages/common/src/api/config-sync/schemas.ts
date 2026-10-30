import { z } from 'zod';

import {
  CONFIG_SYNC_MARKER_FILE_NAME,
  CONFIG_SYNC_MARKER_SCHEMA_VERSION,
  CONFIG_SYNC_MAX_FILE_BYTES,
  CONFIG_SYNC_MAX_FILES,
  CONFIG_SYNC_MAX_ITEM_BYTES,
  CONFIG_SYNC_MAX_PATH_BYTES,
  CONFIG_SYNC_MAX_PATH_SEGMENT_BYTES,
  CONFIG_SYNC_MAX_REVISION,
} from './constants';
import { ConfigItemCategory } from './enums';

/** PostgreSQL bigint revisions stay lossless across JSON boundaries. */
export const ConfigRevisionSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/, 'Expected a positive decimal revision')
  .refine(
    (value) =>
      value.length < CONFIG_SYNC_MAX_REVISION.length ||
      (value.length === CONFIG_SYNC_MAX_REVISION.length &&
        value <= CONFIG_SYNC_MAX_REVISION),
    'Revision exceeds PostgreSQL bigint'
  );

const ConfigItemCategorySchema = z.nativeEnum(ConfigItemCategory);
const ConfigContentHashSchema = z.string().regex(/^[a-f0-9]{64}$/);

/** Comparison only: keep the original spelling in manifests and markers. */
function configPathKey(path: string): string {
  return path.normalize('NFC').toUpperCase().toLowerCase();
}

/**
 * Portable regular-file paths. Reject unsafe names instead of silently
 * normalizing them into another file or the local identity marker.
 */
export const ConfigFilePathSchema = z
  .string()
  .min(1)
  .max(CONFIG_SYNC_MAX_PATH_BYTES)
  .superRefine((value, ctx) => {
    const segments = value.split('/');
    if (
      new TextEncoder().encode(value).length > CONFIG_SYNC_MAX_PATH_BYTES ||
      /[\\<>:"|?*\p{Cc}\p{Cs}]/u.test(value) ||
      segments.some(
        (segment) =>
          segment === '' ||
          segment === '.' ||
          segment === '..' ||
          new TextEncoder().encode(segment).length >
            CONFIG_SYNC_MAX_PATH_SEGMENT_BYTES ||
          /[. ]$/.test(segment) ||
          /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment) ||
          segment.toLowerCase() === CONFIG_SYNC_MARKER_FILE_NAME
      )
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Expected a portable relative path outside sync metadata',
      });
    }
  });

/** Peer data is shape-checked here; writes and installation enforce portable paths and bounds. */
export const ConfigRevisionFileReadSchema = z.object({
  path: z.string(),
  /**
   * Lowercase hexadecimal SHA-256 of the exact decoded file bytes, not the
   * base64 text. No newline, text-encoding, or Unicode normalization; path,
   * executable flag, and item metadata are not part of this file hash.
   */
  contentHash: z.string(),
  byteLength: z.number(),
  isExecutable: z.boolean(),
});

export const ConfigRevisionFileSchema = ConfigRevisionFileReadSchema.extend({
  path: ConfigFilePathSchema,
  contentHash: ConfigContentHashSchema,
  byteLength: z.number().int().min(0).max(CONFIG_SYNC_MAX_FILE_BYTES),
});

/** Complete file inventory for a revision, including unchanged files. */
export const ConfigRevisionManifestSchema = z
  .array(ConfigRevisionFileSchema)
  .max(CONFIG_SYNC_MAX_FILES)
  .superRefine((files, ctx) => {
    const paths = new Set<string>();
    let totalBytes = 0;
    for (const file of files) {
      const normalized = configPathKey(file.path);
      if (paths.has(normalized)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Manifest paths must be distinct on supported platforms',
        });
      }
      paths.add(normalized);
      totalBytes += file.byteLength;
    }
    for (const path of paths) {
      const segments = path.split('/');
      for (let index = 1; index < segments.length; index++) {
        if (paths.has(segments.slice(0, index).join('/'))) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'A manifest file cannot also be a directory',
          });
        }
      }
    }
    if (totalBytes > CONFIG_SYNC_MAX_ITEM_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Item exceeds the total payload limit',
      });
    }
  });

/**
 * Whole-item fingerprints for merge attribution, not file hashes or substitutes
 * for retained merge-base contents. Each is lowercase hexadecimal SHA-256 of
 * the UTF-8 encoded canonical JSON representation of its input state:
 *
 * - Deleted: { isDeleted: true }.
 * - Live: { isDeleted: false, metadata, files }, including all item metadata.
 *   Each file contains path, contentHash, byteLength, and isExecutable, without
 *   contentBase64. Sort files by their original path using JavaScript `<` / `>`
 *   code-unit comparison, without case folding or Unicode normalization.
 *
 * Recursively sort object keys using the same comparison, preserving array
 * order (except the sorted file inventory), then serialize with JSON.stringify
 * without whitespace. Its integer-key ordering and escaping rules still apply.
 * This is the canonicalJsonStringify algorithm in @factory/utils/json.
 * Item IDs, category, revisions, and attribution timestamps are not inputs.
 */
export const ConfigMergeInputHashesReadSchema = z.object({
  /** Whole-item state of the local input before reconciliation. */
  local: z.string(),
  /** Whole-item state of the remote revision used for reconciliation. */
  remote: z.string(),
});

export const ConfigMergeInputHashesSchema =
  ConfigMergeInputHashesReadSchema.extend({
    local: ConfigContentHashSchema,
    remote: ConfigContentHashSchema,
  });

const identityBindingSchema = z
  .object({
    itemId: z.string().uuid(),
    category: ConfigItemCategorySchema,
  })
  .strict();

/** A directory-backed item carries its identity through a directory rename. */
export const ConfigItemMarkerSchema = identityBindingSchema
  .extend({
    schemaVersion: z.literal(CONFIG_SYNC_MARKER_SCHEMA_VERSION),
  })
  .strict();

/** Loose files share a marker; their path bindings are updated on relink. */
export const ConfigDirectoryMarkerSchema = z
  .object({
    schemaVersion: z.literal(CONFIG_SYNC_MARKER_SCHEMA_VERSION),
    items: z.record(ConfigFilePathSchema, identityBindingSchema),
  })
  .strict()
  .superRefine(({ items }, ctx) => {
    const entries = Object.entries(items);
    const ids = new Set<string>();
    const paths = new Set<string>();
    for (const [path, item] of entries) {
      const normalizedPath = configPathKey(path);
      const id = item.itemId.toLowerCase();
      if (ids.has(id) || paths.has(normalizedPath)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Marker bindings must have distinct paths and item IDs',
        });
      }
      ids.add(id);
      paths.add(normalizedPath);
    }
    if (entries.length > CONFIG_SYNC_MAX_FILES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Too many marker bindings',
      });
    }
  });

/** Only these versioned shapes may be loaded from .factory-sync.json. */
export const ConfigSyncMarkerSchema = z.union([
  ConfigItemMarkerSchema,
  ConfigDirectoryMarkerSchema,
]);
