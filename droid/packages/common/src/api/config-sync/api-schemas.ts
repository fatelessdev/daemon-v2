import { z } from 'zod';

import { filterInvalidArrayEntries } from '@factory/droid-sdk-core/protocol/shared';

import {
  CONFIG_SYNC_DEFAULT_PAGE_SIZE,
  CONFIG_SYNC_MAX_BATCH_ITEMS,
  CONFIG_SYNC_MAX_BATCH_FILES,
  CONFIG_SYNC_MAX_REQUEST_BYTES,
  CONFIG_SYNC_MAX_FILE_BYTES,
  CONFIG_SYNC_MAX_FILES,
  CONFIG_SYNC_MAX_METADATA_BYTES,
  CONFIG_SYNC_MAX_PAGE_SIZE,
} from './constants';
import { ConfigItemCategory, ConfigPublicationConflictReason } from './enums';
import {
  ConfigMergeInputHashesSchema,
  ConfigMergeInputHashesReadSchema,
  ConfigRevisionFileSchema,
  ConfigRevisionFileReadSchema,
  ConfigRevisionManifestSchema,
  ConfigRevisionSchema,
} from './schemas';

/** UUIDs are canonicalized before use as catalog or local-state keys. */
export const ConfigItemIdSchema = z
  .string()
  .uuid()
  .transform((id) => id.toLowerCase());

/** Bounded JSON metadata, separate from identity and payload bytes. */
export const ConfigMetadataSchema = z
  .record(z.unknown())
  .superRefine((value, ctx) => {
    const pending: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
    let visited = 0;
    while (pending.length > 0) {
      const entry = pending.pop();
      if (!entry) break;
      visited++;
      const node = entry.value;
      if (
        entry.depth > 16 ||
        visited > CONFIG_SYNC_MAX_METADATA_BYTES ||
        (typeof node === 'number' && !Number.isFinite(node)) ||
        !['string', 'number', 'boolean', 'object'].includes(typeof node) ||
        (node instanceof Object &&
          !Array.isArray(node) &&
          Object.getPrototypeOf(node) !== Object.prototype)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Metadata must be bounded JSON',
        });
        return;
      }
      if (node && typeof node === 'object') {
        for (const child of Object.values(node)) {
          pending.push({ value: child, depth: entry.depth + 1 });
        }
      }
    }
    if (
      new TextEncoder().encode(JSON.stringify(value)).length >
      CONFIG_SYNC_MAX_METADATA_BYTES
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Metadata exceeds the size limit',
      });
    }
  });

const payloadFile = ConfigRevisionFileReadSchema.extend({
  contentBase64: z.string(),
});

/** Exact bytes use canonical padded base64; the server verifies length and SHA-256. */
export const ConfigPayloadFileSchema = payloadFile.extend({
  ...ConfigRevisionFileSchema.shape,
  // One character class plus a length check: a repeated four-character group
  // backtracks far longer in JavaScriptCore than in V8 on megabyte inputs.
  contentBase64: z
    .string()
    .max(4 * Math.ceil(CONFIG_SYNC_MAX_FILE_BYTES / 3))
    .regex(/^[A-Za-z0-9+/]*={0,2}$/)
    .refine((value) => value.length % 4 === 0),
});

/** A publication always replaces the complete live item, never a file subset. */
export const ConfigSnapshotSchema = z
  .object({
    metadata: ConfigMetadataSchema,
    files: z.array(ConfigPayloadFileSchema).max(CONFIG_SYNC_MAX_FILES),
  })
  .superRefine(({ files }, ctx) => {
    const manifest = files.map(({ contentBase64: _content, ...file }) => file);
    if (!ConfigRevisionManifestSchema.safeParse(manifest).success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Invalid complete file inventory',
      });
    }
  });

/** Creates a new UUID with a complete snapshot; an existing UUID is a conflict. */
export const ConfigCreateRequestSchema = z.object({
  itemId: ConfigItemIdSchema,
  category: z.nativeEnum(ConfigItemCategory),
  snapshot: ConfigSnapshotSchema,
});

/** Replaces the full snapshot only if the expected head still matches. */
export const ConfigPublishRequestSchema = z
  .object({
    expectedRevision: ConfigRevisionSchema,
    snapshot: ConfigSnapshotSchema,
    baseRevision: ConfigRevisionSchema.optional(),
    mergeInputHashes: ConfigMergeInputHashesSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (Boolean(value.baseRevision) !== Boolean(value.mergeInputHashes)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Merge provenance requires a base and both input hashes',
      });
    }
    if (
      value.baseRevision &&
      BigInt(value.baseRevision) > BigInt(value.expectedRevision)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Merge base must not follow the expected head',
      });
    }
  });

/** Appends a tombstone at the expected head without deleting retained history. */
export const ConfigDeleteRequestSchema = z
  .object({
    expectedRevision: ConfigRevisionSchema,
  })
  .strict();

/** Copies a retained source into a new revision, guarded by the expected head. */
export const ConfigRestoreRequestSchema = ConfigDeleteRequestSchema.extend({
  sourceRevision: ConfigRevisionSchema,
}).strict();

/** Canonical item identifier; ownership always comes from server authentication. */
export const ConfigItemParamsSchema = z
  .object({ itemId: ConfigItemIdSchema })
  .strict();
/** Pins a retained revision using a lossless decimal string. */
export const ConfigRevisionParamsSchema = ConfigItemParamsSchema.extend({
  revision: ConfigRevisionSchema,
}).strict();

const pageSizeSchema = z.coerce
  .number()
  .int()
  .min(1)
  .max(CONFIG_SYNC_MAX_PAGE_SIZE)
  .default(CONFIG_SYNC_DEFAULT_PAGE_SIZE);

/** UUID-ordered personal catalog, optionally filtered by category or deletion. */
export const ConfigListQuerySchema = z
  .object({
    category: z.nativeEnum(ConfigItemCategory).optional(),
    cursor: ConfigItemIdSchema.optional(),
    includeDeleted: z.enum(['true', 'false']).default('false'),
    limit: pageSizeSchema,
  })
  .strict();

/** Newest-first history; the revision cursor is exclusive. */
export const ConfigHistoryQuerySchema = z
  .object({
    beforeRevision: ConfigRevisionSchema.optional(),
    limit: pageSizeSchema,
  })
  .strict();

/** Catalog heads contain metadata only, never payload bytes. */
export const ConfigItemSummarySchema = z.object({
  itemId: z.string(),
  category: z.nativeEnum(ConfigItemCategory),
  revision: z.string(),
  metadata: z.record(z.unknown()),
  isDeleted: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** Immutable history entry. Merge provenance describes inputs, not request replay. */
export const ConfigRevisionRecordSchema = z.object({
  revision: z.string(),
  metadata: z.record(z.unknown()),
  manifest: z.array(ConfigRevisionFileReadSchema),
  isDeleted: z.boolean(),
  baseRevision: z.string().optional(),
  mergeInputHashes: ConfigMergeInputHashesReadSchema.optional(),
  createdAt: z.string(),
  createdBy: z.string(),
  createdByPrincipalKind: z.string(),
});

/** A visible head and possibly older snapshot. Reconciliation validates identity and payload integrity. */
export const ConfigReadResponseSchema = z.object({
  item: ConfigItemSummarySchema,
  snapshot: ConfigRevisionRecordSchema.extend({
    files: z.array(payloadFile),
  }),
});

/** Metadata-only catalog page; the next cursor continues after its last item. */
export const ConfigListResponseSchema = z.object({
  items: filterInvalidArrayEntries(ConfigItemSummarySchema),
  nextCursor: z.string().optional(),
});

/** Immutable revision metadata and manifests, without file payload bytes. */
export const ConfigHistoryResponseSchema = z.object({
  revisions: z.array(ConfigRevisionRecordSchema),
  nextCursor: z.string().optional(),
});

/** Committed head after a create or expected-head write, not a replay receipt. */
export const ConfigWriteResponseSchema = z.object({
  itemId: z.string(),
  revision: z.string(),
});

/** Safe machine-readable details appended to Prem's ordinary 409 response. */
export const ConfigConflictSchema = z.object({
  reason: z.string(),
  revision: z.string().optional(),
});

/** Production writers use known reasons; readers above tolerate future reasons. */
export const ConfigConflictWriteSchema = ConfigConflictSchema.extend({
  reason: z.nativeEnum(ConfigPublicationConflictReason),
});

export const ConfigConflictResponseSchema = z
  .object({
    status: z.literal(409),
    conflict: ConfigConflictSchema,
  })
  .passthrough();

const snapshotReference = z.object({
  itemId: z.string(),
  revision: z.string().optional(),
});

/** A revision is immutable; an omitted revision selects the current head. */
export const ConfigSnapshotReferenceSchema = snapshotReference.extend({
  itemId: ConfigItemIdSchema,
  revision: ConfigRevisionSchema.optional(),
});

/** The owner is always derived from authentication, never from the batch. */
export const ConfigBatchReadRequestSchema = z
  .object({
    items: z
      .array(ConfigSnapshotReferenceSchema)
      .min(1)
      .max(CONFIG_SYNC_MAX_BATCH_ITEMS),
  })
  .refine(
    ({ items }) =>
      new Set(
        items.map(({ itemId, revision }) => `${itemId}:${revision ?? 'head'}`)
      ).size === items.length,
    'Snapshot references must be distinct'
  );

/** Continue remaining references when a response reaches its byte limit. */
export const ConfigBatchReadResponseSchema = z.object({
  items: filterInvalidArrayEntries(ConfigReadResponseSchema),
  missing: z.array(snapshotReference),
  remaining: z.array(snapshotReference),
  /** A retained snapshot failed integrity checks; it is not an absent item. */
  unavailable: z.array(snapshotReference).optional(),
});

/** A single item remains an atomic, expected-head operation inside a batch. */
export const ConfigBatchPublicationSchema = z.discriminatedUnion('kind', [
  ConfigCreateRequestSchema.extend({ kind: z.literal('create') }),
  z.object({
    kind: z.literal('publish'),
    itemId: ConfigItemIdSchema,
    publication: ConfigPublishRequestSchema,
  }),
]);

export const ConfigBatchPublishRequestSchema = z
  .object({
    items: z
      .array(ConfigBatchPublicationSchema)
      .min(1)
      .max(CONFIG_SYNC_MAX_BATCH_ITEMS),
  })
  .superRefine((value, context) => {
    if (
      new Set(value.items.map((item) => item.itemId)).size !==
        value.items.length ||
      value.items.reduce(
        (count, item) =>
          count +
          (item.kind === 'create' ? item.snapshot : item.publication.snapshot)
            .files.length,
        0
      ) > CONFIG_SYNC_MAX_BATCH_FILES ||
      new TextEncoder().encode(JSON.stringify(value)).length >
        CONFIG_SYNC_MAX_REQUEST_BYTES
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Publication batch exceeds its bounds or repeats an item',
      });
    }
  });

const publicationResults = [
  ConfigWriteResponseSchema.extend({ kind: z.literal('published') }),
  ConfigWriteResponseSchema.extend({ kind: z.literal('unchanged') }),
  z.object({ kind: z.literal('unavailable'), itemId: z.string() }),
] as const;

const publicationConflict = z.object({
  kind: z.literal('conflict'),
  itemId: z.string(),
  conflict: ConfigConflictSchema,
});

export const ConfigBatchPublicationResultSchema = z.discriminatedUnion('kind', [
  ...publicationResults,
  publicationConflict,
]);

export const ConfigBatchPublishResponseSchema = z.object({
  results: filterInvalidArrayEntries(ConfigBatchPublicationResultSchema),
});

/** Strict producer contract, separate from forward-compatible response parsing. */
export const ConfigBatchPublishResponseWriteSchema = z.object({
  results: z.array(
    z.discriminatedUnion('kind', [
      ...publicationResults,
      publicationConflict.extend({ conflict: ConfigConflictWriteSchema }),
    ])
  ),
});
