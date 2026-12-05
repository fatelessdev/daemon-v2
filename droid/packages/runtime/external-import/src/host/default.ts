import { homedir, userInfo } from 'node:os';

import { MetaError } from '@factory/common/errors';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { logWarn } from '@factory/logging';
import { CredentialAvailability } from '@factory/utils/api';
import { sleep } from '@factory/utils/time';

import { resolveActiveOrgVisibility } from '../../../auth/src/auth/active-organization';
import { resolveAuthedUser } from '../../../auth/src/auth/get';
import { getProcessEnvironmentVariable } from '../../../environment/src';
import { getFlag } from '../../../feature-flags/src';
import { allowsRuntimeFlagOverrides } from '../../../feature-flags/src/service';
import {
  getHostIdentityService,
  resolveDefaultFactoryConfigDir,
} from '../../../host/src/lifecycle';
import { noteSessionFilesReplaced } from '../../../session-index/src/access';
import { OrgPolicyAuthority } from '../../../settings/src/enums';
import { SettingsManager } from '../../../settings/src/SettingsManager';
import {
  IdentityProblem,
  LocalComputersPolicy,
  RecordOutcomeKind,
  SessionOpenState,
} from '../enums';
import { CLAUDE_CONFIG_DIR_ENV_VAR } from '../sources/claude-code/constants';
import { CODEX_HOME_ENV_VAR } from '../sources/codex/constants';
import {
  SOURCE_READ_POLICIES,
  TEST_ITEM_DELAY_ENV_VAR,
  TEST_ROOTS_ENV_VAR,
} from '../sources/constants';
import {
  CURSOR_CONFIG_DIR_ENV,
  CURSOR_DATA_DIR_ENV,
  XDG_CONFIG_HOME_ENV,
} from '../sources/cursor/constants';
import { createReadOnlySourceFs } from '../sources/read-fs';

import type { ImporterHost, ImporterIdentity } from '../types';
import type { DefaultImporterHostConfig } from './types';

const SOURCE_ENV_NAMES: ReadonlySet<string> = new Set([
  CLAUDE_CONFIG_DIR_ENV_VAR,
  CODEX_HOME_ENV_VAR,
  CURSOR_CONFIG_DIR_ENV,
  CURSOR_DATA_DIR_ENV,
  XDG_CONFIG_HOME_ENV,
  'APPDATA',
]);
const TEST_ENV_NAMES: ReadonlySet<string> = new Set([
  TEST_ROOTS_ENV_VAR,
  TEST_ITEM_DELAY_ENV_VAR,
]);
const MAX_TEST_ITEM_DELAY_MS = 10_000;

/**
 * Whether the `external_import` gate is on. A missing value reads as off.
 * The default host answers `isEnabled()` with it.
 */
export function isExternalImportEnabled(): boolean {
  return getFlag(FactoryFeatureFlags.ExternalImport) === true;
}

function sourceEnv(
  name: string,
  shell: DefaultImporterHostConfig['sourceEnv']
): string | undefined {
  if (TEST_ENV_NAMES.has(name)) {
    // The test variables follow the feature-flag override rule.
    if (!allowsRuntimeFlagOverrides()) return undefined;
    return getProcessEnvironmentVariable(name);
  }
  if (!SOURCE_ENV_NAMES.has(name)) return undefined;
  return shell?.[name] ?? getProcessEnvironmentVariable(name);
}

function testItemDelayMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 0;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.floor(value), MAX_TEST_ITEM_DELAY_MS);
}

async function resolveIdentity(
  getRuntimeAuthConfig: DefaultImporterHostConfig['getRuntimeAuthConfig']
): Promise<ImporterIdentity | IdentityProblem> {
  try {
    const config = getRuntimeAuthConfig();
    const resolution = await resolveAuthedUser(config);
    if (resolution.availability === CredentialAvailability.Absent) {
      return IdentityProblem.Absent;
    }
    if (resolution.availability !== CredentialAvailability.Present) {
      return IdentityProblem.Unavailable;
    }

    const visibility = await resolveActiveOrgVisibility(config);
    const { activeOrganizationId, additionalOrganizationIds, airgapEnabled } =
      visibility;
    // An ordinary no-selection result still has an additional-orgs list.
    // The visibility resolver omits it when the scope read failed.
    if (
      activeOrganizationId === undefined &&
      additionalOrganizationIds === undefined &&
      !airgapEnabled
    ) {
      return IdentityProblem.Unavailable;
    }
    const ownerName = userInfo().username;
    const { hostId } = await getHostIdentityService().getHostIdentity();
    return {
      userId: resolution.user.userId,
      ...(activeOrganizationId === undefined
        ? {}
        : { organizationId: activeOrganizationId }),
      ownerName,
      hostId,
    };
  } catch (error) {
    logWarn('[ExternalImport] Could not resolve importer identity', {
      reason: error instanceof Error ? 'identity_unavailable' : 'unknown',
    });
    return IdentityProblem.Unavailable;
  }
}

/**
 * Rules on the organisation's own level, not the merged settings, so a
 * member's own settings cannot switch local computers back on. A policy that
 * cannot be read (a failed load with no saved copy, or a rejected credential)
 * is unverified, never allowed. The first org load is waited for; a stale
 * snapshot is re-pulled behind the answer, so a request never waits on a
 * managed-settings round trip once policy is known.
 */
async function localComputersPolicy(): Promise<LocalComputersPolicy> {
  const settings = SettingsManager.getInstance();
  if (
    settings.getOrgAuthoritySnapshot().authority !== OrgPolicyAuthority.Pending
  ) {
    settings.ensureFreshOrgSettings().catch((error: unknown) => {
      logWarn(
        '[ExternalImport] Background organisation policy re-pull failed',
        {
          cause: error,
        }
      );
    });
  }
  const access = await settings.readOrgAccessSettings();
  if (!access.verified) return LocalComputersPolicy.Unverified;
  return access.localComputersEnabled === false
    ? LocalComputersPolicy.Disabled
    : LocalComputersPolicy.Allowed;
}

export function createDefaultImporterHost(
  options: DefaultImporterHostConfig
): ImporterHost {
  const host: ImporterHost = {
    kind: options.kind,
    isEnabled: isExternalImportEnabled,
    identity: () => resolveIdentity(options.getRuntimeAuthConfig),
    now: Date.now,
    homeDir: homedir,
    factoryHome: resolveDefaultFactoryConfigDir,
    env: (name) => sourceEnv(name, options.sourceEnv),
    readSource: createReadOnlySourceFs({ policies: SOURCE_READ_POLICIES }),
    sessionOpenState:
      options.sessionOpenState ?? (() => SessionOpenState.Unknown),
    async noteSessionFilesChanged(transcriptPath, signal) {
      const delayMs = testItemDelayMs(
        sourceEnv(TEST_ITEM_DELAY_ENV_VAR, options.sourceEnv)
      );
      if (delayMs > 0) await sleep(delayMs, signal);
      // The importer replaces a pair whole and never appends to it.
      await noteSessionFilesReplaced(transcriptPath);
    },
    noteSessionFilesRemoved: noteSessionFilesReplaced,
    localComputersPolicy,
    onSessionsChanged: options.onSessionsChanged ?? (() => undefined),
    // The default host is local-only until cloud record registration is
    // wired: nothing is sent, so registrations stay pending and a deletion
    // never lands (the entry stays delete_pending and is sent later).
    syncImportedSessionRecords: async (requests) =>
      requests.map(({ factorySessionId }) => ({
        factorySessionId,
        outcome: RecordOutcomeKind.Skipped,
      })),
    deleteImportedSessionRecord: async () => {
      throw new MetaError('External import cloud record was not deleted', {
        reason: 'cloud_record_not_sent',
      });
    },
  };
  return host;
}
