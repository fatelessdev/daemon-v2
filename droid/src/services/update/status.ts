import fs from 'fs';
import path from 'path';

import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { EnvironmentVariable } from '@factory/environment/constants';
import { logInfo, logWarn } from '@factory/logging';
import { hasConfiguredTokenSourceSync } from '@factory/runtime/auth';
import { SettingsManager } from '@factory/runtime/settings';
import { UPDATE_POLICY_FILE_NAME } from '@factory/runtime/settings/constants';
import { resolveUserSettingsFilePath } from '@factory/runtime/settings/user-settings-files';
import { UpdateErrorCategory, UpdateSkipReason } from '@factory/updater/enums';
import { getErrorCode } from '@factory/utils/errors';
import {
  isTimeoutError,
  raceWithAbort,
  withTimeout,
} from '@factory/utils/function';

import { getEnv, getRuntimeAuthConfig } from '@/environment';
import { isAutoUpdateCompiledOut } from '@/environmentResolution';
import { getAgentEnvironmentVariable } from '@/runtime/agent/AgentRuntimeScope';
import { settingsService } from '@/services/SettingsService';
import { AutoUpdateReason } from '@/services/update/enums';
import { UpdatePolicySnapshotSchema } from '@/services/update/schemas';
import type {
  AutoUpdateSettingsSource,
  AutoUpdateSnapshotSource,
  AutoUpdateStatus,
  NothingInstalledReason,
  UpdateReport,
  UpdateRunSnapshot,
} from '@/services/update/types';

const ORG_HYDRATION_JOIN_TIMEOUT_MS = 10_000;

const orgPolicyPending: AutoUpdateStatus = {
  state: 'unknown',
  reason: AutoUpdateReason.OrgPolicyPending,
  source: { kind: 'org-policy-pending' },
};

/**
 * The customer-Prem origin whose administrator distributes Droid to this
 * machine, or undefined when this CLI updates itself. Only computers Prem
 * provisions, which it pins with FACTORY_EXPECTED_PREM_ORIGIN, follow the
 * deployment's approved release from its mirror; anywhere else the Prem
 * customer's IT installs Droid.
 */
export function administratorDistributedOrigin(
  { deployment }: ReturnType<typeof getRuntimeAuthConfig>,
  expectedPremOrigin: string | undefined
): string | undefined {
  if (deployment?.kind !== 'customer-prem') return undefined;
  if (expectedPremOrigin !== undefined) return undefined;
  return deployment.origin;
}

/** {@link administratorDistributedOrigin} for this process. */
export function getAdministratorDistributedOrigin(): string | undefined {
  return administratorDistributedOrigin(
    getRuntimeAuthConfig(),
    getEnv().extras.expectedPremOrigin
  );
}

/** Location of the last-known org update policy (`update-policy.json`). */
export function getUpdatePolicySnapshotPath(): string {
  return resolveUserSettingsFilePath(UPDATE_POLICY_FILE_NAME);
}

/**
 * Reads the last authoritative org `disableAutoUpdate` decision. A snapshot
 * that exists but cannot be used reports a `problem`; callers treat that as
 * disabled, because the machine was governed at some point.
 */
function readLastKnownUpdatePolicy(): {
  disabled: boolean;
  problem?: AutoUpdateSnapshotSource['problem'];
} {
  let content: string;

  try {
    content = fs.readFileSync(getUpdatePolicySnapshotPath(), 'utf8');
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      // Never-governed machine: no snapshot defaults to enabled, matching a
      // fresh install.
      return { disabled: false };
    }

    logWarn(
      'Last-known update policy snapshot unreadable; treating auto-update as disabled until an authoritative refresh rewrites it',
      { cause: error }
    );

    return { disabled: false, problem: 'unreadable' };
  }

  try {
    const parsed = UpdatePolicySnapshotSchema.safeParse(JSON.parse(content));

    if (parsed.success) {
      return { disabled: parsed.data.disableAutoUpdate === true };
    }

    logWarn(
      'Last-known update policy snapshot failed validation; treating auto-update as disabled until an authoritative refresh rewrites it',
      { cause: parsed.error }
    );

    return { disabled: false, problem: 'invalid' };
  } catch (error) {
    logWarn(
      'Last-known update policy snapshot corrupt; treating auto-update as disabled until an authoritative refresh rewrites it',
      { cause: error }
    );

    return { disabled: false, problem: 'corrupt' };
  }
}

/** The highest-priority non-org settings level that disables auto-update. */
async function attributeSettingsDisable(): Promise<AutoUpdateSettingsSource> {
  try {
    const hierarchy =
      await SettingsManager.getInstance().getSettingsHierarchyWithAttribution();
    const entry = hierarchy.find(
      ({ level, settings }) =>
        level !== SettingsLevel.Org &&
        settings.general?.disableAutoUpdate === true
    );

    if (entry) {
      // Layers list settings.local.json before settings.json, so the first
      // layer that disables it is the one that won the merge.
      const deciding = entry.layers?.find(
        (layer) =>
          'settings' in layer &&
          layer.settings.general?.disableAutoUpdate === true
      );

      return {
        kind: 'settings',
        level: entry.level,
        path:
          deciding?.filePath ??
          (entry.folderPath
            ? path.join(entry.folderPath, 'settings.json')
            : undefined),
      };
    }
  } catch (error) {
    logWarn(
      'Could not attribute the settings level that disables auto-update',
      { cause: error }
    );
  }

  // The merged settings already decided; attribution only names the source.
  return { kind: 'settings' };
}

/** Allowed, crediting the variable when it re-enables a compiled-out build. */
function allowedStatus(value: string | undefined): AutoUpdateStatus {
  const overridesBuild =
    isAutoUpdateCompiledOut() && (value === 'true' || value === '1');

  return {
    state: 'on',
    reason: AutoUpdateReason.Allowed,
    source: overridesBuild
      ? {
          kind: 'env',
          variable: EnvironmentVariable.FACTORY_DROID_AUTO_UPDATE_ENABLED,
          value,
        }
      : { kind: 'default' },
  };
}

/**
 * The decision for a configured principal. Ordinary classification requires
 * a fresh authoritative org statement behind a bounded hydration join.
 * Break-glass recovery treats unavailable policy as unknown, but still honors
 * an explicit disable in the identity-scoped last-known snapshot. Every
 * decision that read authoritative policy carries it as `orgAuthority`.
 */
async function getSignedInStatus({
  breakGlass,
  signal,
  value,
  decideAgain,
}: {
  breakGlass: boolean;
  signal: AbortSignal | undefined;
  value: string | undefined;
  /** Re-runs the whole decision from the live snapshot. */
  decideAgain: () => Promise<AutoUpdateStatus>;
}): Promise<AutoUpdateStatus> {
  const settingsManager = SettingsManager.getInstance();
  let hydrationTimedOut = false;

  try {
    await withTimeout(
      raceWithAbort(settingsManager.waitForOrgSettingsHydration(), signal),
      ORG_HYDRATION_JOIN_TIMEOUT_MS
    );
  } catch (error) {
    if (isTimeoutError(error)) {
      hydrationTimedOut = true;

      if (breakGlass) {
        logWarn(
          'Recovery auto-update proceeding: org settings hydration did not complete within the join cap'
        );
      }
    } else if (!breakGlass) {
      throw error;
    } else {
      logWarn(
        'Recovery auto-update proceeding after org settings hydration failed',
        { cause: error }
      );
    }
  }

  // The decision binds to the org-authority snapshot it read. Every
  // authority transition (re-authentication, a refetch that commits a
  // different policy, authority arriving late) advances the manager's
  // version, so a moved version means deciding again from the live
  // snapshot, never acting on a superseded one.
  const snapshot = settingsManager.getOrgAuthoritySnapshot();
  const authority =
    !hydrationTimedOut && settingsManager.isOrgPolicyAuthoritative()
      ? snapshot
      : undefined;

  if (authority === undefined && !breakGlass) {
    // Not authoritative yet (sticky 401 before sign-in, a degraded load
    // before its retry, a hydration join past its cap) is transient: the
    // decision waits for authority instead of concluding for the process
    // lifetime.
    return orgPolicyPending;
  }

  let settings;

  try {
    settings = await raceWithAbort(
      settingsManager.getResolvedSettings(),
      signal
    );
  } catch (error) {
    if (!breakGlass) throw error;
    logWarn(
      'Recovery auto-update proceeding without a readable org policy snapshot',
      { cause: error }
    );
  }

  if (settingsManager.getOrgAuthoritySnapshot().version !== snapshot.version) {
    if (breakGlass) return decideAgain();

    return orgPolicyPending;
  }

  // The updater persists the authority a decision read, so every return
  // reached with authority carries it.
  const withAuthority = (status: AutoUpdateStatus): AutoUpdateStatus => ({
    ...status,
    orgAuthority: authority,
  });

  // The merged read can fail under break-glass; the snapshot's explicit
  // disable binds on its own, authoritative or not.
  if (snapshot.orgSettings?.general?.disableAutoUpdate === true) {
    logInfo(
      'Auto-update disabled by organization enterprise controls (use npm update -g @factory/cli for manual updates)'
    );

    return withAuthority({
      state: 'off',
      reason: AutoUpdateReason.OrgDisabled,
      source: { kind: 'org', from: 'live' },
    });
  }

  if (settings?.general?.disableAutoUpdate === true) {
    logInfo(
      'Auto-update disabled by settings (use npm update -g @factory/cli for manual updates)'
    );

    return withAuthority({
      state: 'off',
      reason: AutoUpdateReason.UserSettingDisabled,
      source: await attributeSettingsDisable(),
    });
  }

  if (authority) return withAuthority(allowedStatus(value));

  const lastKnown = readLastKnownUpdatePolicy();
  const snapshotPath = getUpdatePolicySnapshotPath();

  if (lastKnown.problem || lastKnown.disabled) {
    logInfo(
      'Auto-update disabled by last-known organization policy while org authority is unavailable (use npm update -g @factory/cli for manual updates)'
    );
  }

  if (lastKnown.problem) {
    return {
      state: 'off',
      reason: AutoUpdateReason.LastKnownUnreadable,
      source: {
        kind: 'snapshot',
        path: snapshotPath,
        problem: lastKnown.problem,
      },
    };
  }

  if (lastKnown.disabled) {
    return {
      state: 'off',
      reason: AutoUpdateReason.OrgDisabled,
      source: { kind: 'org', from: 'last-known', path: snapshotPath },
    };
  }

  logWarn(
    'Recovery auto-update proceeding with no authoritative org policy for this run'
  );

  return allowedStatus(value);
}

/**
 * The auto-update decision, its reason, and the source of the deciding value.
 * Read-only: the updater persists the `orgAuthority` it returns, so doctor
 * can call this too.
 */
export async function getAutoUpdateStatus(
  options: { breakGlass?: boolean; signal?: AbortSignal } = {}
): Promise<AutoUpdateStatus> {
  options.signal?.throwIfAborted();
  const variable = EnvironmentVariable.FACTORY_DROID_AUTO_UPDATE_ENABLED;
  const value = getAgentEnvironmentVariable(variable);

  // Skip if auto-update is disabled via env var or build-time constant
  // (e.g., npm package distributions, bundled in desktop app).
  if (!getEnv().extras.autoUpdateEnabled) {
    logInfo(
      'Auto-update disabled via environment (use npm update -g @factory/cli for npm installs)'
    );

    // The resolved gate decides; the variable only says which source closed
    // it, mirroring resolveAutoUpdateEnabled's precedence.
    if (value === 'false' || value === '0') {
      const setBy = getAgentEnvironmentVariable(
        EnvironmentVariable.FACTORY_UPSTREAM_CLIENT_TYPE
      );

      return {
        state: 'off',
        reason: AutoUpdateReason.EnvDisabled,
        source: { kind: 'env', variable, value, setBy },
      };
    }

    return {
      state: 'off',
      reason: AutoUpdateReason.BuildDisabled,
      source: { kind: 'build' },
    };
  }

  const runtimeAuthConfig = getRuntimeAuthConfig();

  // Auto-update reaches Factory CDN / backend to fetch LATEST and binaries;
  // airgap mode forbids any Factory-controlled outbound traffic.
  if (runtimeAuthConfig.airgapEnabled) {
    logInfo('Auto-update skipped: Airgap Mode is enabled');

    return {
      state: 'off',
      reason: AutoUpdateReason.Airgap,
      source: { kind: 'airgap' },
    };
  }

  const administratorOrigin = getAdministratorDistributedOrigin();
  if (administratorOrigin !== undefined) {
    logInfo(
      'Auto-update disabled: the customer Prem administrator distributes Droid'
    );

    return {
      state: 'off',
      reason: AutoUpdateReason.AdministratorDistributed,
      source: { kind: 'deployment', origin: administratorOrigin },
    };
  }

  if (hasConfiguredTokenSourceSync(runtimeAuthConfig)) {
    return getSignedInStatus({
      breakGlass: options.breakGlass ?? false,
      signal: options.signal,
      value,
      decideAgain: () => getAutoUpdateStatus(options),
    });
  }

  // No principal, so org authority is unknowable this run. Any locally
  // resolved disable and the last authoritative org decision remain binding;
  // only never-governed machines proceed by default. The decision stays
  // bounded: an in-memory snapshot read, then a tiny local-file read, never a
  // hydration join. Attribution reads the hierarchy only after a disable.
  const loggedOutOff = (
    status: Extract<AutoUpdateStatus, { state: 'off' }>
  ): AutoUpdateStatus => {
    logInfo(
      'Auto-update disabled by local settings or last-known organization policy while logged out (use npm update -g @factory/cli for manual updates)'
    );

    return status;
  };

  if (settingsService.getSettings().general?.disableAutoUpdate === true) {
    return loggedOutOff({
      state: 'off',
      reason: AutoUpdateReason.UserSettingDisabled,
      source: await attributeSettingsDisable(),
    });
  }

  const lastKnown = readLastKnownUpdatePolicy();
  const snapshotPath = getUpdatePolicySnapshotPath();

  if (lastKnown.problem) {
    return loggedOutOff({
      state: 'off',
      reason: AutoUpdateReason.LastKnownUnreadable,
      source: {
        kind: 'snapshot',
        path: snapshotPath,
        problem: lastKnown.problem,
      },
    });
  }

  if (lastKnown.disabled) {
    return loggedOutOff({
      state: 'off',
      reason: AutoUpdateReason.OrgDisabled,
      source: { kind: 'org', from: 'last-known', path: snapshotPath },
    });
  }

  logInfo(
    'Auto-update proceeding without org policy: no authentication source is configured'
  );

  return allowedStatus(value);
}

/**
 * A status in words, how the reader can change it, and whether it needs the
 * reader's attention: doctor's `updates.auto` row and a daemon that refuses to
 * serve because it could not update.
 */
export function describeAutoUpdateStatus(status: AutoUpdateStatus): {
  detail: string;
  remediation?: string;
  needsAttention: boolean;
} {
  switch (status.reason) {
    case AutoUpdateReason.Allowed:
      return {
        detail:
          status.source.kind === 'env'
            ? `on (${status.source.variable} overrides a build that disables it)`
            : 'on',
        needsAttention: false,
      };
    case AutoUpdateReason.BuildDisabled:
      return { detail: 'off; disabled in this build', needsAttention: true };
    case AutoUpdateReason.EnvDisabled: {
      const { setBy, variable, value } = status.source;
      return setBy
        ? {
            detail: `off for this process; the Droid app (${setBy}) manages updates`,
            needsAttention: false,
          }
        : {
            detail: `off; forced off by ${variable}=${value}`,
            remediation: `Unset ${variable}`,
            needsAttention: true,
          };
    }
    case AutoUpdateReason.Airgap:
      return {
        detail: 'off; Airgap Mode forbids update downloads',
        needsAttention: false,
      };
    case AutoUpdateReason.OrgDisabled:
      return {
        detail: "off by your organization's policy",
        needsAttention: false,
      };
    case AutoUpdateReason.UserSettingDisabled: {
      const { level, path: settingsPath } = status.source;
      const label = level ? `your ${level} settings` : 'your settings';
      const where = settingsPath ? `${label} (${settingsPath})` : label;
      return {
        detail: `off; turned off in ${where}`,
        remediation: 'Remove disableAutoUpdate from your settings file',
        needsAttention: true,
      };
    }
    case AutoUpdateReason.LastKnownUnreadable:
      return {
        detail: `off; the saved organization policy at ${status.source.path} is ${status.source.problem}`,
        remediation: 'It is rewritten on the next signed-in launch',
        needsAttention: true,
      };
    case AutoUpdateReason.AdministratorDistributed:
      return {
        detail: `off; the administrator of ${status.source.origin} distributes Droid updates`,
        needsAttention: false,
      };
    case AutoUpdateReason.OrgPolicyPending:
      return {
        detail: "Organization policy not loaded yet; can't tell",
        needsAttention: true,
      };
    default:
      return status satisfies never;
  }
}

/** Whether a run's finding is a release its updater published at its path. */
export function isPublishedRelease(finding: UpdateReport['finding']): boolean {
  return finding !== undefined && 'published' in finding && finding.published;
}

/** Why an update run installed nothing, as a daemon below its minimum says it. */
const NOTHING_INSTALLED: Record<NothingInstalledReason, string> = {
  noRelease: 'Its update source offers no other release.',
  checkFailed: 'Its update check failed. Start it again to retry.',
  checkTimedOut: 'Its update check timed out. Start it again to retry.',
  unpublished: 'Its deployment publishes no approved droid release.',
  decisionFailed:
    'It could not determine whether auto-update was allowed. Start it again to retry.',
  [UpdateSkipReason.Rollback]:
    'Its update source offers only an older release, and rollbacks are off.',
  [UpdateSkipReason.NotWritable]: 'Its install directory is not writable.',
  [UpdateSkipReason.InProgress]:
    'The update lock for this home was unavailable. Start it again later to retry.',
  [UpdateSkipReason.NotInstalled]:
    'It is not running as an installed droid binary, so it cannot update itself.',
};

const RETRY = ' Start it again to retry.';

/**
 * What a reader must do after a failed update. A release that failed
 * verification fails it again, so its advice is not a retry.
 */
const FAILED_UPDATE_ADVICE: Partial<Record<UpdateErrorCategory, string>> = {
  [UpdateErrorCategory.DiskFull]: ` Free up disk space.${RETRY}`,
  [UpdateErrorCategory.PermissionDenied]: ` Ask the install owner to restore the updater's access.${RETRY}`,
  [UpdateErrorCategory.VerificationFailed]:
    ' Report this verification failure to the release provider. Do not run the downloaded file.',
};

/**
 * What a start below its minimum says of its update run, in one sentence.
 * `ended`: the exit's conclusion is asking. `cause`: what failed its start.
 * A check still held has no sentence: the policy it waits on may yet deny
 * the update, and a refusal's first line is always its reason.
 */
export function describeUpdateRun(
  { finding, retained, failed }: UpdateRunSnapshot,
  ended: boolean,
  cause?: string
): string | undefined {
  const inFlight = retained && !ended;
  if (finding === undefined) {
    return cause === undefined
      ? 'It did not check for an update.'
      : `It did not check for an update: ${cause}`;
  }
  if ('checking' in finding) {
    if (inFlight) return undefined;
    return cause === undefined
      ? 'It did not finish checking for an update. Start it again to retry.'
      : `It did not finish checking for an update: ${cause}`;
  }
  if ('status' in finding) {
    const { detail, remediation } = describeAutoUpdateStatus(finding.status);
    return `Auto-update: ${detail}.${remediation ? ` ${remediation}.` : ''}`;
  }
  if ('nothing' in finding) return NOTHING_INSTALLED[finding.nothing];
  if (finding.published) {
    return `This file held droid ${finding.release} during this start.`;
  }
  if (failed !== undefined) {
    const reason =
      failed === UpdateErrorCategory.Unknown
        ? ''
        : ` (${failed.replaceAll('_', ' ')})`;
    const advice = FAILED_UPDATE_ADVICE[failed] ?? RETRY;
    return `Its update to droid ${finding.release} failed${reason}.${advice}`;
  }
  if (inFlight) {
    return `Its update to droid ${finding.release} has not finished yet.`;
  }
  return `Its update to droid ${finding.release} did not finish. Start it again to retry.`;
}
