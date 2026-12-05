import { z } from 'zod';

import {
  ConfigFilePathSchema,
  ConfigItemCategory,
  ConfigItemIdSchema,
  ConfigMetadataSchema,
  ConfigRevisionSchema,
  ConfigRevisionManifestSchema,
  ConfigSnapshotSchema,
} from '@factory/common/api/config-sync';
import { PrincipalKindSchema } from '@factory/common/api/service-accounts';
import {
  MarketplaceSourceSchema,
  NpmMarketplacePluginSourceSchema,
} from '@factory/common/settings';

import { CONFIG_SYNC_BASE_SCHEMA_VERSION } from './constants';

/** V1 extensions are informational and round-trip unchanged; new behavior requires a new version. */
export const ConfigRuntimeMetadataSchema = ConfigMetadataSchema.pipe(
  z
    .object({
      schemaVersion: z.literal(1),
      name: z.string().trim().min(1).max(256),
      entrypoint: ConfigFilePathSchema,
    })
    .passthrough()
);

const pluginSourceSchema = z
  .union([MarketplaceSourceSchema, NpmMarketplacePluginSourceSchema])
  .superRefine((source, ctx) => {
    if (
      source.source === 'local' ||
      (source.source === 'npm'
        ? !source.version ||
          !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(
            source.version
          ) ||
          source.authTokenEnvVar !== undefined
        : !source.sha)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'An immutable, credential-free plugin source is required',
      });
    }
    if (source.source === 'url' || source.source === 'git-subdir') {
      if (!URL.canParse(source.url)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'A portable HTTPS source is required',
        });
        return;
      }
      const url = new URL(source.url);
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'Plugin source URLs cannot contain credentials or query data',
        });
      }
    }
  });

/** A reference never includes installed paths, auth, MCP settings, or bundled files. */
export const ConfigPluginReferenceSchema = z
  .object({
    pluginId: z.string().min(1).max(256),
    source: pluginSourceSchema,
    version: z.string().min(1).max(128),
    // An unpinned external plugin's own commit. The marketplace `sha` only
    // attests to which source it lists, and `version` names this commit.
    externalCommit: z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .optional(),
    enabled: z.boolean(),
  })
  .strict()
  .superRefine(({ source, version, externalCommit }, ctx) => {
    if (
      source.source === 'npm'
        ? version !== source.version || externalCommit !== undefined
        : source.source === 'local' ||
          !source.sha ||
          (externalCommit
            ? !/^[a-f0-9]{12}(?:-[a-f0-9]{8})?$/.test(version) ||
              !externalCommit.startsWith(version.slice(0, 12))
            : !/^(?:[a-f0-9]{12}|[a-f0-9]{40})$/i.test(version) ||
              !source.sha.toLowerCase().startsWith(version.toLowerCase()))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Plugin version must match its immutable source',
      });
    }
  });

/** The caller supplies the current authenticated authority, not a portable marker. */
export const ConfigInstallationSchema = z
  .object({
    authority: z.string().url().max(2048),
    organizationId: z.string().min(1).max(256),
    actorId: z.string().min(1).max(256),
    actorKind: PrincipalKindSchema,
    itemId: ConfigItemIdSchema,
    category: z.nativeEnum(ConfigItemCategory),
    location: z.string().min(1).max(4096),
  })
  .strict();

const itemStateSchema = z.discriminatedUnion('isDeleted', [
  z.object({ isDeleted: z.literal(true) }).strict(),
  z
    .object({
      isDeleted: z.literal(false),
      snapshot: ConfigSnapshotSchema,
    })
    .strict(),
]);

const sourceTargetSchema = z
  .object({
    kind: z.literal('source'),
    sourceId: z.string().regex(/^[a-f0-9]{64}$/),
    supportingFiles: z.array(ConfigFilePathSchema).max(256),
  })
  .strict();

/** Retained legacy observations are opaque to current operation callers. */
const sourceObservationSchema = z
  .object({
    target: sourceTargetSchema,
    filePath: z.string().min(1).max(4096),
    snapshot: ConfigSnapshotSchema,
  })
  .strict();

/** Ordinary local files tracked by Pull, not a session snapshot. */
const workingCopySchema = z.discriminatedUnion('isDeleted', [
  z.object({ isDeleted: z.literal(true) }).strict(),
  z
    .object({
      isDeleted: z.literal(false),
      directory: z.string().min(1).max(4096),
      metadata: ConfigRuntimeMetadataSchema,
      manifest: ConfigRevisionManifestSchema,
    })
    .strict(),
]);

/** Frozen known v1 layout. New checkpoint fields must not expand this compatibility reader. */
export const ConfigBaseRecordV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    installation: ConfigInstallationSchema,
    revision: ConfigRevisionSchema,
    state: itemStateSchema,
    working: workingCopySchema.optional(),
    source: sourceObservationSchema.optional(),
    installedHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();

/** Checkpoint structure is versioned independently from portable item metadata. */
const pendingActivationSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('plugin'),
    reference: ConfigPluginReferenceSchema,
  }),
  z.object({
    kind: z.literal('hooks'),
    directory: z.string(),
    fallbacks: z.object({
      settingsHash: z.string().optional(),
      legacyHash: z.string().optional(),
    }),
  }),
]);

export const ConfigBaseRecordSchema = ConfigBaseRecordV1Schema.omit({
  installedHash: true,
}).extend({
  schemaVersion: z.literal(CONFIG_SYNC_BASE_SCHEMA_VERSION),
  pendingActivation: pendingActivationSchema.optional(),
});

const legacyConfigBaseRecordV2Schema = ConfigBaseRecordV1Schema.omit({
  installedHash: true,
})
  .extend({ schemaVersion: z.literal(2) })
  .transform((record): z.infer<typeof ConfigBaseRecordSchema> => ({
    ...record,
    schemaVersion: CONFIG_SYNC_BASE_SCHEMA_VERSION,
  }));

/** Version-only probe; the original document is still validated by the strict read schema. */
export const ConfigBaseRecordVersionSchema = z.object({
  schemaVersion: z.number().int().positive().safe(),
});

/** Only known complete v1 records are upgraded, and only in memory until a guarded write. */
const legacyConfigBaseRecordSchema = ConfigBaseRecordV1Schema.transform(
  ({
    installedHash: _installedHash,
    ...record
  }): z.infer<typeof ConfigBaseRecordSchema> => ({
    ...record,
    schemaVersion: CONFIG_SYNC_BASE_SCHEMA_VERSION,
  })
);

export const ConfigBaseRecordReadSchema = z.union([
  ConfigBaseRecordSchema,
  legacyConfigBaseRecordV2Schema,
  legacyConfigBaseRecordSchema,
]);

/** An interrupted file install retains intended paths, not an acknowledged merge base. */
export const ConfigPendingInstallationSchema = z
  .object({
    schemaVersion: z.number(),
    directory: z.string(),
    recordHash: z.string(),
    manifest: z.array(
      z
        .object({
          path: z.string(),
          contentHash: z.string(),
          isExecutable: z.boolean(),
        })
        .passthrough()
    ),
  })
  .passthrough();

/** Following an item is device-local and never implies publication. */
export const ConfigFollowSchema = z.object({
  itemId: ConfigItemIdSchema,
  category: z.nativeEnum(ConfigItemCategory),
  pin: ConfigRevisionSchema.optional(),
  source: sourceTargetSchema.strip().optional(),
});

/** Preserve unfamiliar informational fields; operation admission handles unsupported versions/categories. */
export const ConfigFollowsReadSchema = z
  .object({
    schemaVersion: z.number(),
    items: z.array(
      z
        .object({
          itemId: z.string(),
          category: z.string(),
          pin: z.string().optional(),
          source: z
            .object({
              kind: z.literal('source'),
              sourceId: z.string(),
              supportingFiles: z.array(z.string()),
            })
            .passthrough()
            .optional(),
        })
        .passthrough()
    ),
  })
  .passthrough();
