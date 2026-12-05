import * as path from 'node:path';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { DaemonConfigSyncFailureReason as ConfigSyncFailureReason } from '@factory/droid-sdk-core/protocol/daemon';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logWarn } from '@factory/logging';
import { getFactoryApiConfig } from '@factory/utils/api';

import {
  getFlag,
  subscribeFeatureFlagChanges,
} from '../../../feature-flags/src';
import {
  bindCloudTransport,
  getCloudPrincipal,
  pinLocalConsentInputs,
  waitForCloudOperation,
} from '../cloudSync/CloudSyncAccess';
import { SETTINGS_FILE_NAME } from '../constants';
import { getManagedSettings } from '../getManagedSettings';
import {
  isCloudItemPullEnabled,
  shouldPullCloudItems,
} from '../SettingsResolver';
import { ConfigSyncClient } from './ConfigSyncClient';
import { ConfigAccessIntent } from './enums';
import { ConfigSyncApiError, ConfigSyncError } from './errors';
import { getConfigSyncFailure } from './utils';

import type { SettingsChangedEvent } from '../types';
import type { ConfigAccess, ConfigAccessOptions } from './types';
import type { FactoryApiConfig } from '@factory/utils/api';

function throwConfigCancellation(signal: AbortSignal): void {
  if (
    signal.aborted &&
    (signal.reason instanceof ConfigSyncError ||
      signal.reason instanceof ConfigSyncApiError)
  )
    throw signal.reason;
}

export function assertConfigSyncLifetime(
  signal: AbortSignal,
  deadline: number
): void {
  throwConfigCancellation(signal);
  if (signal.aborted || Date.now() >= deadline)
    throw new ConfigSyncError(
      'Configuration operation deadline expired',
      ConfigSyncFailureReason.Expired
    );
}

function assertPullIntent(intent: ConfigAccessIntent): void {
  if (intent !== ConfigAccessIntent.Pull)
    throw new ConfigSyncError(
      'Pull authorization cannot be reused for publication',
      ConfigSyncFailureReason.InvalidInput
    );
}

/** A pull attempt may share one remote admission; other operations retain per-commit admission. */
export async function openConfigSyncAccess(
  options: ConfigAccessOptions,
  intent: ConfigAccessIntent,
  authorizationScope: 'commit' | 'pull' = 'commit'
): Promise<ConfigAccess> {
  if (authorizationScope === 'pull') assertPullIntent(intent);
  if (options.level !== 'user')
    throw new ConfigSyncError(
      'Cloud configuration sync supports user-level configurations only',
      ConfigSyncFailureReason.InvalidInput
    );
  const { settingsManager: manager, runtimeAuthConfig } = options;
  const controller = new AbortController();
  const signal = AbortSignal.any([options.signal, controller.signal]);
  const settingsFile = path.join(manager.getUserPath(), SETTINGS_FILE_NAME);
  const consent = pinLocalConsentInputs(manager, {
    admit: (file, stats, followed) => {
      if (
        stats.isFile() ||
        (!followed && file !== settingsFile && stats.isSymbolicLink())
      )
        return;
      throw new ConfigSyncError(
        followed
          ? 'Configuration consent requires a regular settings target'
          : 'Configuration consent requires a regular settings file',
        ConfigSyncFailureReason.UnsafePath
      );
    },
    unavailable: () =>
      new ConfigSyncError(
        'Configuration consent could not be checked',
        ConfigSyncFailureReason.StorageUnavailable
      ),
  });
  let consentFingerprint: string | undefined;
  const assertLifetime = () => {
    assertConfigSyncLifetime(signal, options.deadline);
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
  };
  const assertCanCommit = () => {
    assertLifetime();
    if (
      intent === ConfigAccessIntent.Pull &&
      consentFingerprint !== undefined &&
      consent.fingerprint() !== consentFingerprint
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
    const { inputs, raw, resolved } = await consent.observe(
      signal,
      authorizationScope === 'pull' ? consentFingerprint : undefined
    );
    if (
      !shouldPullCloudItems(raw.cloudItemPull, resolved.general?.cloudItemPull)
    ) {
      const failure = new ConfigSyncError(
        'Configuration pulls are disabled or consent changed',
        ConfigSyncFailureReason.ConsentRequired
      );
      if (authorizationScope === 'pull') controller.abort(failure);
      throw failure;
    }
    // Never accept a consent snapshot that changed while it was being read.
    if (inputs !== consent.fingerprint())
      throw new ConfigSyncError(
        'Configuration settings changed; pull consent must be checked again',
        ConfigSyncFailureReason.SettingsChanged
      );
    consentFingerprint = inputs;
  };
  await assertAllowed();
  const invalidate = (cause: unknown): never => {
    const failure = getConfigSyncFailure(cause);
    const error =
      cause instanceof ConfigSyncError || cause instanceof ConfigSyncApiError
        ? cause
        : failure.statusCode !== undefined
          ? new ConfigSyncApiError(failure.statusCode)
          : new ConfigSyncError(failure.message, failure.reason);
    controller.abort(error);
    throw error;
  };
  const authorize = async (requestConfig: FactoryApiConfig) => {
    try {
      const policy = await waitForCloudOperation(
        getManagedSettings({ signal }, requestConfig, {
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
    } catch (error) {
      const failure = getConfigSyncFailure(error);
      if (
        authorizationScope === 'pull' &&
        (failure.reason === ConfigSyncFailureReason.PolicyDenied ||
          failure.reason === ConfigSyncFailureReason.AuthenticationRequired)
      )
        invalidate(error);
      throw error;
    }
  };
  const transport = bindCloudTransport({
    apiConfig: config,
    authority,
    principal,
    runtimeAuthConfig,
    signal,
    assertCanCommit:
      authorizationScope === 'pull' ? assertLifetime : assertCanCommit,
    assertAllowed,
    ...(authorizationScope === 'pull' && {
      operationIdentity: {
        admit: authorize,
        invalidate: (cause?: unknown) => {
          invalidate(
            cause ??
              new ConfigSyncError(
                'Configuration operation scope changed',
                ConfigSyncFailureReason.ScopeChanged
              )
          );
        },
      },
    }),
  });
  const beforeCommit = async () => {
    try {
      if (authorizationScope === 'commit') {
        assertCanCommit();
        await authorize(transport.requestConfig);
      } else {
        assertLifetime();
      }
      await transport.assertCurrent();
    } catch (error) {
      throwConfigCancellation(signal);
      throw error;
    }
    assertCanCommit();
  };
  await beforeCommit();
  // User-folder watchers also report the ordinary configuration files Pull itself writes.
  // Consent-file changes and non-user policy/authority changes still cancel in-flight work.
  const cancel = (reason?: unknown) => controller.abort(reason);
  const settingsChanged = (event?: SettingsChangedEvent) => {
    if (authorizationScope === 'pull' && event?.level === SettingsLevel.User) {
      // Pull's own hook/plugin activation may update settings.json. Recheck
      // actual consent rather than treating every preference write as revocation.
      void assertAllowed().catch(cancel);
      return;
    }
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
    client: new ConfigSyncClient(
      transport.requestConfig,
      signal,
      authorizationScope === 'pull'
        ? (statusCode) => controller.abort(new ConfigSyncApiError(statusCode))
        : undefined
    ),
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
