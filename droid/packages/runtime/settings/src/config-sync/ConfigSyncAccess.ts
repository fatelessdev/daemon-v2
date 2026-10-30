import * as fs from 'node:fs';
import * as path from 'node:path';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { DaemonConfigSyncFailureReason as ConfigSyncFailureReason } from '@factory/droid-sdk-core/protocol/daemon';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logWarn } from '@factory/logging';
import { getFactoryApiConfig } from '@factory/utils/api';
import { getErrorCode } from '@factory/utils/errors';

import { ConfigSyncClient } from './ConfigSyncClient';
import { ConfigAccessIntent } from './enums';
import { ConfigSyncError } from './errors';
import { getConfigSyncFailure } from './utils';
import {
  getFlag,
  subscribeFeatureFlagChanges,
} from '../../../feature-flags/src';
import {
  bindCloudTransport,
  getCloudPrincipal,
  waitForCloudOperation,
} from '../cloudSync/CloudSyncAccess';
import { SETTINGS_FILE_NAME } from '../constants';
import { getManagedSettings } from '../getManagedSettings';
import {
  isCloudItemPullEnabled,
  shouldPullCloudItems,
} from '../SettingsResolver';

import type { ConfigAccess, ConfigAccessOptions } from './types';
import type { SettingsChangedEvent } from '../types';

function settingsFingerprint(file: string): string {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink())
      throw new ConfigSyncError(
        'Configuration consent requires a regular settings file',
        ConfigSyncFailureReason.UnsafePath
      );
    return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(
      ':'
    );
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return 'missing';
    if (error instanceof ConfigSyncError) throw error;
    throw new ConfigSyncError(
      'Configuration consent could not be checked',
      ConfigSyncFailureReason.StorageUnavailable
    );
  }
}

/** Independent admission for pull/activation and explicit publication, with no automatic writer. */
export async function openConfigSyncAccess(
  options: ConfigAccessOptions,
  intent: ConfigAccessIntent
): Promise<ConfigAccess> {
  if (options.level !== 'user')
    throw new ConfigSyncError(
      'Cloud configuration sync supports user-level configurations only',
      ConfigSyncFailureReason.InvalidInput
    );
  const { settingsManager: manager, runtimeAuthConfig } = options;
  const controller = new AbortController();
  const signal = AbortSignal.any([options.signal, controller.signal]);
  const settingsFile = path.join(manager.getUserPath(), SETTINGS_FILE_NAME);
  let consentFingerprint: string | undefined;
  const assertCanCommit = () => {
    if (signal.aborted || Date.now() >= options.deadline)
      throw new ConfigSyncError(
        'Configuration operation deadline expired',
        ConfigSyncFailureReason.Expired
      );
    if (
      runtimeAuthConfig.airgapEnabled ||
      !getFlag(FactoryFeatureFlags.ConfigItemSync)
    )
      throw new ConfigSyncError(
        'Configuration operation is unavailable',
        ConfigSyncFailureReason.Disabled
      );
    if (!options.isCurrent())
      throw new ConfigSyncError(
        'Configuration operation scope changed',
        ConfigSyncFailureReason.ScopeChanged
      );
    if (!manager.isOrgPolicyAuthoritative())
      throw new ConfigSyncError(
        'Configuration policy scope changed or is unavailable',
        ConfigSyncFailureReason.SettingsUnavailable
      );
    if (
      intent === ConfigAccessIntent.Pull &&
      consentFingerprint !== undefined &&
      settingsFingerprint(settingsFile) !== consentFingerprint
    )
      throw new ConfigSyncError(
        'Configuration settings changed; pull consent must be checked again',
        ConfigSyncFailureReason.SettingsChanged
      );
  };
  if (
    runtimeAuthConfig.airgapEnabled ||
    !getFlag(FactoryFeatureFlags.ConfigItemSync)
  )
    throw new ConfigSyncError(
      'Configuration sync is unavailable',
      ConfigSyncFailureReason.Disabled
    );
  if (intent === ConfigAccessIntent.Pull) {
    const raw = await waitForCloudOperation(
      manager.readUserSettingsJsonRaw(),
      signal
    );
    if (!isCloudItemPullEnabled(raw.cloudItemPull))
      throw new ConfigSyncError(
        'Configuration pulls are disabled',
        ConfigSyncFailureReason.ConsentRequired
      );
  }
  await waitForCloudOperation(manager.waitForOrgSettingsHydration(), signal);
  assertCanCommit();
  const config = getFactoryApiConfig();
  const authority = await waitForCloudOperation(
    config?.getPremBaseUrl?.(),
    signal
  );
  const principal = await waitForCloudOperation(
    getCloudPrincipal(runtimeAuthConfig),
    signal
  );
  if (!config || !authority || !principal)
    throw new ConfigSyncError(
      'Configuration sync requires an authenticated Prem connection',
      ConfigSyncFailureReason.AuthenticationRequired
    );
  if (
    options.principal &&
    (options.principal.userId !== principal.userId ||
      options.principal.orgId !== principal.orgId)
  )
    throw new ConfigSyncError(
      'Configuration caller does not match the authenticated connection',
      ConfigSyncFailureReason.ScopeChanged
    );
  const assertAllowed = async () => {
    if (intent !== ConfigAccessIntent.Pull) return;
    const before = settingsFingerprint(settingsFile);
    const raw = await waitForCloudOperation(
      manager.readUserSettingsJsonRaw(),
      signal
    );
    manager.invalidateResolvedCache();
    const resolved = await waitForCloudOperation(
      manager.getResolvedSettings(),
      signal
    );
    if (
      !shouldPullCloudItems(raw.cloudItemPull, resolved.general?.cloudItemPull)
    )
      throw new ConfigSyncError(
        'Configuration pulls are disabled or consent changed',
        ConfigSyncFailureReason.ConsentRequired
      );
    // Preference sync shares this file. A changed snapshot is not revoked
    // consent: stop this attempt and reopen all admission checks on retry.
    if (before !== settingsFingerprint(settingsFile))
      throw new ConfigSyncError(
        'Configuration settings changed; pull consent must be checked again',
        ConfigSyncFailureReason.SettingsChanged
      );
    consentFingerprint = before;
  };
  await assertAllowed();
  const transport = bindCloudTransport({
    apiConfig: config,
    authority,
    principal,
    runtimeAuthConfig,
    signal,
    assertCanCommit,
    assertAllowed,
  });
  const beforeCommit = async () => {
    await transport.assertCurrent();
    const policy = await waitForCloudOperation(
      getManagedSettings({ signal }, transport.requestConfig, {
        target: 'prem',
      }),
      signal
    );
    if (!policy.success)
      throw new ConfigSyncError(
        'Organization policy is unavailable',
        ConfigSyncFailureReason.SettingsUnavailable
      );
    if (policy.configItemSyncEnabled !== true || policy.cmekEnabled === true)
      throw new ConfigSyncError(
        'Organization policy does not allow configuration sync',
        ConfigSyncFailureReason.PolicyDenied
      );
    await transport.assertCurrent();
    assertCanCommit();
  };
  await beforeCommit();
  // User-folder watchers also report the ordinary configuration files Pull itself writes.
  // Consent-file changes and non-user policy/authority changes still cancel in-flight work.
  const cancel = (reason?: unknown) => controller.abort(reason);
  const settingsChanged = (event?: SettingsChangedEvent) => {
    try {
      assertCanCommit();
      if (event?.level !== SettingsLevel.User) cancel();
    } catch (error) {
      logWarn('Configuration admission changed during settings refresh', {
        reason: getConfigSyncFailure(error).reason,
      });
      cancel(error);
    }
  };
  manager.on('settings-changed', settingsChanged);
  const unsubscribeFlags = subscribeFeatureFlagChanges(() => {
    if (!getFlag(FactoryFeatureFlags.ConfigItemSync)) cancel();
  });
  return {
    scope: {
      authority,
      organizationId: principal.orgId,
      actorId: principal.userId,
      actorKind: principal.actorKind,
      ...(principal.issuer ? { actorIssuer: principal.issuer } : {}),
      cwd: path.resolve(options.cwd),
      level: options.level,
    },
    client: new ConfigSyncClient(transport.requestConfig, signal),
    guard: { beforeCommit, assertCanCommit, signal },
    close: () => {
      cancel();
      manager.off('settings-changed', settingsChanged);
      unsubscribeFlags();
    },
  };
}

/** Probe the same bound Prem admission as explicit operations, without Pull consent or local writes. */
export async function isConfigItemSyncAvailable(
  options: ConfigAccessOptions
): Promise<boolean> {
  if (
    options.runtimeAuthConfig.airgapEnabled ||
    !getFlag(FactoryFeatureFlags.ConfigItemSync)
  )
    return false;
  let access: ConfigAccess | undefined;
  try {
    access = await openConfigSyncAccess(options, ConfigAccessIntent.Publish);
    access.guard.assertCanCommit();
    return true;
  } catch (error) {
    const failure = getConfigSyncFailure(error);
    logWarn('Configuration discovery admission failed', {
      reason: failure.reason,
      statusCode: failure.statusCode,
      phase: 'admission',
    });
    return false;
  } finally {
    access?.close();
  }
}
