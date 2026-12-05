import { z } from 'zod';

import { FactoryTier } from '@factory/common/organization';
import {
  ManagedSettingsSchema,
  TelemetrySettingsSchema,
} from '@factory/common/settings';

import { USER_SETTINGS_FILE_NAMES } from '../constants';

/**
 * Persisted principal-scoped snapshot of the last successful org managed
 * settings response. Keyed by (orgId, userId) because the endpoint resolves
 * the payload per user; adding `userId` also invalidates every org-keyed
 * snapshot written before this shape existed (schema parse failure reads as
 * a cold cache). `revision` retains the server's statement identity for
 * observability beside `cachedAt`, which is when the server's response
 * arrived: other processes skip a re-pull that a load this recent confirms.
 * `cmekEnabled` and `quarantinedStrictMarketplaceCount` are kept only for
 * that comparison and are never adopted from disk; a snapshot written
 * before they existed confirms nothing.
 */
export const OrgSettingsDiskCacheSchema = z.object({
  orgId: z.string(),
  userId: z.string(),
  origin: z.string().optional(),
  managedSettings: ManagedSettingsSchema.nullable(),
  factoryTier: z.nativeEnum(FactoryTier).nullable(),
  revision: z.number().nullable(),
  cachedAt: z.number(),
  cmekEnabled: z.boolean().optional(),
  quarantinedStrictMarketplaceCount: z.number().int().nonnegative().optional(),
});

/**
 * The two mutations the snapshot supports. Doubles as the wire payload a
 * sealed whole-process child sends its supervisor, since the snapshot sits on
 * the sandbox deny-write floor; the supervisor validates the frame with this
 * schema before applying it.
 */
export const OrgSettingsDiskCacheWriteSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('persist'), cache: OrgSettingsDiskCacheSchema }),
  z.object({ op: z.literal('clear') }),
]);

/**
 * One committed user-level configuration file: the wire payload a sealed
 * whole-process child sends its supervisor because the file sits on the
 * sandbox deny-write floor. The file is named, never pathed, so the
 * supervisor alone decides where it lands. This request replaces the file
 * unconditionally.
 */
export const UserSettingsFileWriteRequestSchema = z.object({
  file: z.enum(USER_SETTINGS_FILE_NAMES),
  content: z.string(),
});

/**
 * The same commit prepared from a snapshot: `expected` is the text the file
 * held then (null when it was absent), and the commit is refused unless the
 * destination still holds those bytes. It is a request of its own rather
 * than an optional field because a supervisor that predates it must refuse
 * it, not strip the field and commit unconditionally.
 */
export const GuardedUserSettingsFileWriteRequestSchema =
  UserSettingsFileWriteRequestSchema.extend({
    expected: z.string().nullable(),
  });

/**
 * The user-level `telemetry` projection read before settings load. Only
 * `enabled` is honored below the org level, so an invalid sibling key must
 * not hide a user's opt-out.
 */
export const UserTelemetryEnabledSchema = TelemetrySettingsSchema.pick({
  enabled: true,
});

/**
 * Persisted principal-scoped snapshot of the integrations a read-only exec
 * last found connected. Stored under a hash of (orgId, userId), so the file
 * itself carries no identity; a schema parse failure reads as a cold cache.
 */
export const ExecConnectionCacheSchema = z.object({
  checkedAt: z.number().finite(),
  connections: z.array(z.string()),
});

/**
 * Persisted principal-scoped snapshot of the upstream models each connected
 * provider's account reported to a read-only exec, keyed by provider type.
 * Stored and parsed like `ExecConnectionCacheSchema`.
 */
export const ExecAvailableModelsCacheSchema = z.object({
  checkedAt: z.number().finite(),
  availableModels: z.record(z.string(), z.array(z.string())),
});

/**
 * The identity fields of one authored `modelProviders` entry, read to decide
 * whether a connected provider may claim its reserved id before the entry is
 * validated in full. A field that is not a string is no identity, so an entry
 * of an unknown type still reports its id.
 */
export const ModelProviderIdentitySchema = z.object({
  id: z.string().optional().catch(undefined),
  type: z.string().optional().catch(undefined),
});

export { ModelProviderConfigurationSchema as ProviderSchema } from '@factory/droid-sdk-core/protocol/settings';

export type { ManagedByokProvider } from '../types';
