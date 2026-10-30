import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { StartupOperationOutcome } from '@factory/logging/tracing/startup';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFlag } from '@factory/runtime/feature-flags';
import {
  createUserConfigItems,
  ConfigSyncFailureReason,
  getConfigSyncFailure,
  isCloudItemPullEnabled,
  waitForCloudOperation,
  SettingsManager,
  CONFIG_SYNC_PULL_TIMEOUT_MS,
} from '@factory/runtime/settings';
import { sleep } from '@factory/utils';

import { getRuntimeAuthConfig } from '@/environment';
import { settingsService } from '@/services/SettingsService';
import {
  findAllAgentsMdGuidelines,
  isDirectGuidelinePath,
} from '@/utils/factoryPaths';

import type {
  ConfigInstructionSource,
  ConfigPullOptions,
  ConfigPullReceipt,
  ConfigItemManager,
} from '@factory/runtime/settings';

export async function discoverConfigInstructions(
  cwd: string
): Promise<readonly ConfigInstructionSource[]> {
  // An instruction file reached through a symlink stays local instead of
  // failing the sync, because capture refuses symlinked paths.
  return (await findAllAgentsMdGuidelines({ startPath: cwd }))
    .filter(isDirectGuidelinePath)
    .map(({ filePath, isPersonal }) => ({ path: filePath, isPersonal }));
}

/** Background user-level Pull bounded by its shared deadline, including local refresh. */
export async function pullConfigurations(
  isCurrent: () => boolean,
  {
    timeoutMs = CONFIG_SYNC_PULL_TIMEOUT_MS,
  }: Pick<ConfigPullOptions, 'timeoutMs'> = {}
): Promise<StartupOperationOutcome> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    throw new MetaError(
      'Configuration pull budget must be positive and finite'
    );
  const maxAttempts = 3;
  const deadline = Date.now() + timeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const completed = new Map<string, ConfigPullReceipt>();
  let failureAttempts = 0;
  let settingsRetryDelayMs = 1_000;
  const stoppedOutcome = (): StartupOperationOutcome | undefined => {
    if (!isCurrent()) return StartupOperationOutcome.Cancelled;
    if (controller.signal.aborted || Date.now() >= deadline)
      return StartupOperationOutcome.Timeout;
    if (!getFlag(FactoryFeatureFlags.ConfigItemSync))
      return StartupOperationOutcome.Skipped;
    return undefined;
  };
  try {
    for (let attempt = 1; ; attempt++) {
      const stopped = stoppedOutcome();
      if (stopped) return stopped;
      let retryDelayMs = 1_000;
      const attemptController = new AbortController();
      const signal = AbortSignal.any([
        controller.signal,
        attemptController.signal,
      ]);
      let pullCompleted = false;
      let pull: ReturnType<ConfigItemManager['pull']> | undefined;
      try {
        // Each attempt reopens the existing settings owner's consent and policy
        // admission. Aborted attempts cannot authorize later local writes.
        const manager = SettingsManager.getInstance();
        const raw = await waitForCloudOperation(
          manager.readUserSettingsJsonRaw(),
          signal
        );
        const afterRead = stoppedOutcome();
        if (afterRead) return afterRead;
        if (!isCloudItemPullEnabled(raw.cloudItemPull))
          return StartupOperationOutcome.Skipped;
        const canContinue = () => !signal.aborted && isCurrent();
        if (attempt > 1 && !manager.isOrgPolicyAuthoritative()) {
          // Joining completed hydration cannot recover a degraded policy snapshot.
          await waitForCloudOperation(manager.refetchOrgSettings(), signal);
          const afterRecovery = stoppedOutcome();
          if (afterRecovery) return afterRecovery;
          const refreshed = await waitForCloudOperation(
            manager.readUserSettingsJsonRaw(),
            signal
          );
          const afterConsentRead = stoppedOutcome();
          if (afterConsentRead) return afterConsentRead;
          if (!isCloudItemPullEnabled(refreshed.cloudItemPull))
            return StartupOperationOutcome.Skipped;
        }
        const cwd = getFactoryHome();
        pull = createUserConfigItems({
          settingsManager: manager,
          runtimeAuthConfig: getRuntimeAuthConfig(),
          cwd,
          signal,
          deadline,
          isCurrent: canContinue,
          discoverInstructions: discoverConfigInstructions,
        }).pull({ timeoutMs, completed });
        const report = await waitForCloudOperation(pull, signal);
        pullCompleted = true;
        const afterPull = stoppedOutcome();
        if (afterPull) return afterPull;
        // Bound the join without replaying a completed Pull if refresh stalls.
        await waitForCloudOperation(
          settingsService.refreshFromSettingsManager({ scope: 'local' }),
          signal
        );
        const afterRefresh = stoppedOutcome();
        if (afterRefresh) return afterRefresh;
        const failedCount = report.items.filter(
          (item) => item.status === 'conflict' || item.status === 'unavailable'
        ).length;
        if (failedCount > 0) {
          logWarn('Configuration Pull needs review', {
            count: report.items.length,
            errorCount: failedCount,
          });
          return StartupOperationOutcome.Error;
        }
        return report.items.length > 0
          ? StartupOperationOutcome.Success
          : StartupOperationOutcome.Skipped;
      } catch (error) {
        const afterFailure = stoppedOutcome();
        if (afterFailure) return afterFailure;
        const failure = getConfigSyncFailure(error);
        const reason = failure.reason;
        if (reason === ConfigSyncFailureReason.ConsentRequired)
          return StartupOperationOutcome.Skipped;
        const settingsChanged =
          reason === ConfigSyncFailureReason.SettingsChanged;
        if (!settingsChanged) failureAttempts++;
        const willRetry =
          !pullCompleted &&
          (settingsChanged ||
            (failureAttempts < maxAttempts &&
              (reason === ConfigSyncFailureReason.Expired ||
                reason === ConfigSyncFailureReason.SettingsUnavailable ||
                (reason === ConfigSyncFailureReason.RequestFailed &&
                  (failure.statusCode === undefined ||
                    failure.statusCode === 408 ||
                    failure.statusCode === 429 ||
                    (failure.statusCode >= 500 &&
                      failure.statusCode < 600))))));
        logWarn('Configuration Pull deferred; keeping local files', {
          reason,
          statusCode: failure.statusCode,
          attempt,
          outcome: willRetry ? 'retrying' : 'stopped',
        });
        if (!willRetry)
          return reason === ConfigSyncFailureReason.Expired
            ? StartupOperationOutcome.Timeout
            : StartupOperationOutcome.Error;
        if (settingsChanged) {
          retryDelayMs = settingsRetryDelayMs;
          settingsRetryDelayMs = Math.min(settingsRetryDelayMs * 2, 30_000);
        }
      } finally {
        attemptController.abort();
        // The manager drains entered writes, activation and acknowledgements.
        // The deadline may abort our join first; never overlap the next attempt.
        if (pull) await Promise.allSettled([pull]);
      }
      await sleep(Math.min(retryDelayMs, Math.max(0, deadline - Date.now())));
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
