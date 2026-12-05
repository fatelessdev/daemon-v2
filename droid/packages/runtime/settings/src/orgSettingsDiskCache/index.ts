/**
 * Identity-keyed stale-while-revalidate disk cache for org managed settings.
 *
 * Lives apart from SettingsManager so the persisted-cache logic (schema,
 * identity scoping, atomic write, quarantine) is reviewable and testable
 * independently of hierarchy orchestration. The cache stores the raw
 * managed-settings payload, schema-validated on read; it is served and
 * persisted only under a resolved org identity so one principal's policy
 * (which can carry managed env values and custom-model keys) is never served
 * to another.
 *
 * The snapshot also feeds the whole-process sandbox seal before auth, so it
 * sits on the sandbox deny-write floor. A sealed child therefore cannot write
 * it directly: the child installs a writer that forwards each mutation to its
 * supervisor over the control channel, and the supervisor applies it here.
 * Both of those pre-auth consumers import this module through its own
 * package export, so it must stay a leaf: no hierarchy, resolver, or manager
 * imports.
 */
import * as fs from 'fs';
import { isDeepStrictEqual } from 'node:util';
import * as path from 'path';

import { logWarn } from '@factory/logging';
import { CredentialAvailability } from '@factory/utils/api';
import { getFactoryDirName } from '@factory/utils/environment';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import { IdentityAvailability } from '../../../auth/src/auth/common/enums';
import { getFactoryHome } from '../../../cli/src';
import {
  loadJsonFileWithBackup,
  saveJsonFileAtomic,
} from '../../../json-store/src';
import {
  LEGACY_ORG_SETTINGS_DISK_CACHE_RELATIVE_PATHS,
  ORG_SETTINGS_DISK_CACHE_RELATIVE_PATHS,
} from '../constants';
import { PrincipalMatch } from '../enums';
import { OrgSettingsDiskCacheSchema } from '../schemas';

import type { IdentityResolution } from '../../../auth/src';
import type {
  OrgSettingsDiskCachePayload,
  OrgSettingsDiskCacheWrite,
  OrgSettingsIdentity,
  OrgSettingsIdentityProvider,
} from '../types';
import type {
  SandboxSettings,
  TelemetrySettings,
} from '@factory/common/settings';

type OrgSettingsDiskCacheWriter = (write: OrgSettingsDiskCacheWrite) => void;

function resolveOrgSettingsDiskCachePaths(
  factoryHome: string = getFactoryHome()
): [primary: string, backup: string] {
  const factoryDir = path.join(factoryHome, getFactoryDirName());
  const [primary, backup] = ORG_SETTINGS_DISK_CACHE_RELATIVE_PATHS;
  return [path.join(factoryDir, ...primary), path.join(factoryDir, ...backup)];
}

function readStoredOrgSettingsDiskCachePayload(
  factoryHome?: string
): OrgSettingsDiskCachePayload | null {
  const [primary, backup] = resolveOrgSettingsDiskCachePaths(factoryHome);
  // A repair here would put back what a clear in another process is removing.
  return loadJsonFileWithBackup<OrgSettingsDiskCachePayload | null>(
    primary,
    backup,
    (value): value is OrgSettingsDiskCachePayload | null =>
      OrgSettingsDiskCacheSchema.safeParse(value).success,
    () => null,
    { readOnly: true }
  );
}

function applyOrgSettingsDiskCacheWrite(
  write: OrgSettingsDiskCacheWrite
): void {
  switch (write.op) {
    case 'persist':
      saveJsonFileAtomic(...resolveOrgSettingsDiskCachePaths(), write.cache);
      return;
    case 'clear': {
      const factoryDir = path.join(getFactoryHome(), getFactoryDirName());
      // An older build run on this home still adopts an old-location pair
      // into the current paths on its next read, so that pair is removed too.
      // It is removed first, so that whatever such a build adopts from that
      // pair between the removals, the later removals take.
      for (const relative of [
        ...LEGACY_ORG_SETTINGS_DISK_CACHE_RELATIVE_PATHS,
        ...ORG_SETTINGS_DISK_CACHE_RELATIVE_PATHS,
      ]) {
        try {
          fs.rmSync(path.join(factoryDir, ...relative), { force: true });
        } catch (error) {
          logWarn('[SettingsManager] Failed to clear org settings disk cache', {
            reason: getErrorKind(error),
          });
        }
      }
      return;
    }
    default: {
      const exhaustive: never = write;
      return exhaustive;
    }
  }
}

let orgSettingsIdentityProvider: OrgSettingsIdentityProvider | null = null;

let orgSettingsDiskCacheWriter: OrgSettingsDiskCacheWriter =
  applyOrgSettingsDiskCacheWrite;

/**
 * Register the provider resolving the current principal's org id (feature-
 * flags `setPrincipalProvider` precedent). The disk SWR snapshot is served and
 * persisted only under a present identity; hosts that never register one
 * (tests, embedded consumers) run the bounded cold race instead.
 */
export function setOrgSettingsIdentityProvider(
  provider: OrgSettingsIdentityProvider
): void {
  orgSettingsIdentityProvider = provider;
}

/**
 * Route snapshot mutations somewhere other than this process's filesystem.
 * The sealed whole-process child installs the supervisor-forwarding writer
 * here before any settings load can persist.
 */
export function setOrgSettingsDiskCacheWriter(
  writer: OrgSettingsDiskCacheWriter
): void {
  orgSettingsDiskCacheWriter = writer;
}

/**
 * Test-only helper restoring the unregistered identity provider and the
 * local filesystem writer. Module state survives across suites in one
 * worker, so a suite that registers either must restore the defaults in
 * afterEach.
 */
export function _resetOrgSettingsDiskCacheForTests(): void {
  orgSettingsIdentityProvider = null;
  orgSettingsDiskCacheWriter = applyOrgSettingsDiskCacheWrite;
}

/**
 * The current principal as the registered provider answers it. A missing
 * provider, or one that throws, answers unavailable: never absent, since
 * nothing says the principal signed out, and not unreadable, so a load takes
 * the unshared path as it does for an identity the backend has not answered
 * for. Unavailable here therefore does not say the credential was read.
 */
export async function resolveOrgSettingsIdentity(): Promise<
  IdentityResolution<OrgSettingsIdentity>
> {
  if (!orgSettingsIdentityProvider) {
    return { availability: CredentialAvailability.Unavailable };
  }
  try {
    return await orgSettingsIdentityProvider();
  } catch (error) {
    logWarn('[SettingsManager] Failed to resolve org settings identity', {
      reason: getErrorKind(error),
    });
    return { availability: CredentialAvailability.Unavailable };
  }
}

/** Whether `resolved` is still `principal`; see {@link PrincipalMatch}. */
export function matchPrincipal(
  principal: OrgSettingsIdentity,
  resolved: IdentityResolution<OrgSettingsIdentity>
): PrincipalMatch {
  switch (resolved.availability) {
    case CredentialAvailability.Present:
      return isDeepStrictEqual(principal, resolved.user)
        ? PrincipalMatch.Same
        : PrincipalMatch.Ended;
    case CredentialAvailability.Absent:
      return PrincipalMatch.Ended;
    case CredentialAvailability.Unavailable:
    case IdentityAvailability.Unreadable:
      return PrincipalMatch.Unknown;
    default: {
      const exhaustive: never = resolved;
      return exhaustive;
    }
  }
}

/**
 * Serves the schema-validated snapshot only when it belongs to the current
 * principal (org AND user: the response is per-user resolved). Use on
 * startup before the remote managed-settings refresh commits.
 */
export function loadOrgSettingsDiskCache(
  identity: OrgSettingsIdentity
): OrgSettingsDiskCachePayload | null {
  const stored = readStoredOrgSettingsDiskCachePayload();
  if (
    stored === null ||
    stored.orgId !== identity.orgId ||
    stored.userId !== identity.userId ||
    stored.origin !== identity.origin
  ) {
    // Cold/invalid cache and another principal's snapshot both fall through
    // to the fresh load; neither is authoritative for this identity.
    return null;
  }
  return stored;
}

/**
 * The org sandbox policy in the persisted snapshot, for the pre-auth
 * whole-process sandbox seal: it must predict — never grant — the policy the
 * identity-checked resolver later enforces from this same file, so the seal
 * hash matches the merged policy. Identity-blind is safe because the
 * projection is the sandbox subtree only (never env values or model keys)
 * and the file sits on the sandbox deny-write floor, so a confined command
 * cannot forge it. A stale or cross-principal snapshot yields a policy-hash
 * mismatch that fails closed and converges after one restart, because the
 * identity-checked refresh rewrites this cache during the mismatched run.
 */
export function loadCachedOrgSandboxPolicy(
  factoryHome: string
): SandboxSettings | undefined {
  return readStoredOrgSettingsDiskCachePayload(factoryHome)?.managedSettings
    ?.sandbox;
}

/**
 * The org `telemetry` block in the persisted snapshot, or `null` without
 * one. Identity-blind so it can be read synchronously: the snapshot may
 * belong to another principal (a credential switch without logout), so it
 * must not allow anything until
 * {@link loadCachedOrgTelemetrySettingsForCurrentPrincipal} confirms it.
 */
export function loadCachedOrgTelemetrySettings(): TelemetrySettings | null {
  const stored = readStoredOrgSettingsDiskCachePayload();
  return stored ? (stored.managedSettings?.telemetry ?? {}) : null;
}

/**
 * The org `telemetry` block of the snapshot read under the current
 * principal's identity: `null` when no snapshot belongs to that principal,
 * and `undefined` while no principal is present (no identity provider
 * registered yet, a failed lookup, or no org).
 */
export async function loadCachedOrgTelemetrySettingsForCurrentPrincipal(): Promise<
  TelemetrySettings | null | undefined
> {
  const identity = await resolveOrgSettingsIdentity();
  if (identity.availability !== CredentialAvailability.Present) {
    return undefined;
  }
  const stored = loadOrgSettingsDiskCache(identity.user);
  return stored ? (stored.managedSettings?.telemetry ?? {}) : null;
}

/**
 * Applies a snapshot mutation through the installed writer. `persist` commits
 * the latest authoritative managed-settings response atomically, so call it
 * only after a successful identity-matched remote org-policy load; `clear`
 * removes the principal-scoped snapshot on auth rejection or logout, before
 * another credential can resolve or persist org policy.
 */
export function writeOrgSettingsDiskCache(
  write: OrgSettingsDiskCacheWrite
): void {
  orgSettingsDiskCacheWriter(write);
}
