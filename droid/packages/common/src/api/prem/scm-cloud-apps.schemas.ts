import { z } from 'zod';

import { filterInvalidArrayEntries } from '@factory/droid-sdk-core/protocol/shared';

import {
  ProviderReferencePropertySchema,
  ProviderReferenceValueSchema,
  ProviderSecretStoreKeyPolicySchema,
  ProviderSecretStoreSchema,
} from './provider-credentials.schemas';
import {
  ScmCloudAppManagedBy,
  ScmCloudAppManagementMode,
  ScmCloudAppProvider,
  ScmCloudAppState,
} from './scm-cloud-apps/enums';

export const ScmCloudAppParamsSchema = z.object({
  provider: z.nativeEnum(ScmCloudAppProvider),
});

/**
 * Only a vault reference crosses Prem; never a secret value. The store is not
 * strict, so a newer client's extra field is stripped instead of rejected.
 */
export const ScmCloudAppReferenceRequestSchema = z.object({
  store: z.object({
    name: ProviderSecretStoreSchema.shape.name,
    kind: ProviderSecretStoreSchema.shape.kind,
  }),
  key: ProviderReferenceValueSchema,
  property: ProviderReferencePropertySchema.optional(),
  version: ProviderReferenceValueSchema.optional(),
});

/** The public fields that identify an app; stale connections were issued by another. */
const ScmCloudAppIdentitySchema = z.object({
  clientId: z.string(),
  /** GitHub only. */
  appId: z.string().optional(),
});

/**
 * Required: without the confirmed app, a request served by an instance that
 * mounts a different app would disconnect connections the owner never saw.
 */
export const ScmCloudAppDisconnectStaleRequestSchema = z.object({
  /** The total the caller confirmed; a different current total is a 409. */
  expectedCount: z.number().int().nonnegative(),
  /** The `staleConnections.app` the caller confirmed; a different mounted app is a 409. */
  app: z.object({
    clientId: z.string().min(1),
    appId: z.string().min(1).optional(),
  }),
});

/** Not strict, so a reference with a store kind a newer writer added still reads. */
export const ScmCloudAppReferenceSchema = z.object({
  store: z.object({ name: z.string(), kind: z.string() }),
  key: z.string(),
  property: z.string().optional(),
  version: z.string().optional(),
});

const ScmCloudAppStaleConnectionsSchema = z.object({
  orgConnections: z.number().int().nonnegative(),
  installations: z.number().int().nonnegative(),
  personalGrants: z.number().int().nonnegative(),
});

/** Explicit allowlist; secrets, file contents and vault errors are never fields. */
export const ScmCloudAppStatusSchema = z.object({
  provider: z.nativeEnum(ScmCloudAppProvider),
  state: z.nativeEnum(ScmCloudAppState).catch(ScmCloudAppState.Invalid),
  invalidFields: z.array(z.string()),
  clientId: z.string().optional(),
  appId: z.string().optional(),
  slug: z.string().optional(),
  tenantId: z.string().optional(),
  oauthDuringInstall: z.boolean().optional(),
  /** Redirect URI by integration type, such as `github` and `github-personal`. */
  redirectUris: z.record(z.string(), z.string()),
  managedBy: z
    .nativeEnum(ScmCloudAppManagedBy)
    .catch(ScmCloudAppManagedBy.Helm),
  /** The fields below are present only for callers who can manage apps. */
  reference: ScmCloudAppReferenceSchema.optional(),
  sync: z
    .object({
      phase: z.string(),
      reason: z.string().optional(),
      syncedAt: z.string().optional(),
    })
    .optional(),
  approvedStores: z
    .array(
      ProviderSecretStoreKeyPolicySchema.extend({
        name: z.string(),
        kind: z.string(),
      })
    )
    .optional(),
  /** Counted against `app`, the app this instance had mounted. */
  staleConnections: ScmCloudAppStaleConnectionsSchema.extend({
    app: ScmCloudAppIdentitySchema,
  }).optional(),
  webhook: z
    .object({ url: z.string(), lastDeliveryAt: z.string().optional() })
    .optional(),
});

export const ScmCloudAppsStatusResponseSchema = z.object({
  managementMode: z
    .nativeEnum(ScmCloudAppManagementMode)
    .catch(ScmCloudAppManagementMode.Gitops),
  /** False when the operator predates `spec.scmApps`; writes are refused. */
  scmAppsEnabled: z.boolean(),
  canManage: z.boolean(),
  /**
   * Prem's public origin, including any path prefix, without a trailing
   * slash. Omitted when `PREM_PUBLIC_ORIGIN` is unset.
   */
  publicOrigin: z.string().optional(),
  providers: filterInvalidArrayEntries(ScmCloudAppStatusSchema),
});

export const ScmCloudAppDisconnectStaleResponseSchema = z.object({
  disconnected: ScmCloudAppStaleConnectionsSchema,
});
