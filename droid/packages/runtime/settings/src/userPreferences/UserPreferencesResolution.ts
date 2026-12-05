import {
  DaemonUserPreferencesResolution,
  DaemonUserPreferencesStateStatus,
} from '@factory/droid-sdk-core/protocol/daemon';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logWarn } from '@factory/logging';
import { isFetchErrorWithStatus } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors';

import { waitForCloudOperation } from '../cloudSync/CloudSyncAccess';
import { RawSettingsMutationRejection } from '../enums';
import { isInvalidSettingsFileError } from '../FactorySettingsFolder';
import { isCloudConfigSyncEnabled } from '../SettingsResolver';
import { UserPreferencesAcknowledgementKind } from './enums';
import { openUserPreferencesAccess } from './UserPreferencesAccess';
import {
  buildCloudUserPreferencesRawPatch,
  equalUserPreferences,
  preferenceConflictView,
  transactUserPreferencesHistory,
  projectUserPreferences,
} from './UserPreferencesStore';

import type { LocalUserPreferencesOptions } from './types';
import type {
  DaemonGetUserPreferencesStateResult,
  DaemonResolveUserPreferencesRequestParams,
  DaemonResolveUserPreferencesResult,
} from '@factory/droid-sdk-core/protocol/daemon';

/** Read the persisted conflict for this principal without making a cloud request. */
export async function readLocalPreferenceState(
  params: LocalUserPreferencesOptions,
  deadline: AbortSignal
): Promise<DaemonGetUserPreferencesStateResult> {
  try {
    const access = await openUserPreferencesAccess(params, deadline);
    if (access.status !== DaemonUserPreferencesStateStatus.Ready) return access;
    const raw = await access.assertCurrent();
    return await waitForCloudOperation(
      transactUserPreferencesHistory({
        scope: access.historyScope,
        operation: async (history) => {
          access.assertCanCommit();
          const local = projectUserPreferences(raw);
          if (!local)
            return { status: DaemonUserPreferencesStateStatus.InvalidSettings };
          if (
            history.pending?.kind === 'recovery' ||
            (history.firstComputerSync &&
              (!history.active || history.acknowledgedSettings !== null))
          ) {
            // Bootstrap needs an authoritative pull, not a user conflict
            // choice. Do not claim readiness before that pull is installed.
            return { status: DaemonUserPreferencesStateStatus.Failed };
          }
          if (
            history.pending?.kind === 'conflict' &&
            !equalUserPreferences(local, history.pending.cloud.settings)
          ) {
            return {
              status: DaemonUserPreferencesStateStatus.Conflict,
              conflict: preferenceConflictView({
                principalKey: history.principalKey,
                local,
                cloud: history.pending.cloud,
              }),
            };
          }
          return {
            status: DaemonUserPreferencesStateStatus.Ready,
            localChanges: !equalUserPreferences(
              local,
              history.pending && history.pending.kind !== 'keep-local'
                ? history.pending.cloud.settings
                : history.acknowledgedSettings
            ),
          };
        },
        waitMs: params.lockWaitMs ?? 2_000,
      }),
      deadline
    );
  } catch (error) {
    logWarn('Could not read local preference reconciliation state', {
      code: getErrorCode(error) ?? 'unknown',
    });
    return {
      status: isInvalidSettingsFileError(error)
        ? DaemonUserPreferencesStateStatus.InvalidSettings
        : DaemonUserPreferencesStateStatus.Failed,
    };
  }
}

/** Revalidate a local-only choice under the marker lock and user write queue. */
export async function resolveLocalPreferenceConflict(
  params: LocalUserPreferencesOptions & {
    choice: DaemonResolveUserPreferencesRequestParams;
  },
  deadline: AbortSignal
): Promise<DaemonResolveUserPreferencesResult> {
  try {
    const access = await openUserPreferencesAccess(params, deadline);
    if (access.status !== DaemonUserPreferencesStateStatus.Ready) return access;
    const { commitCheck } = access;
    const manager = params.settingsManager;
    return await transactUserPreferencesHistory({
      scope: access.historyScope,
      operation: async (history) => {
        const { principalKey } = history;
        await access.assertCurrent();
        if (history.pending?.kind !== 'conflict')
          return { status: DaemonUserPreferencesStateStatus.Stale };
        const cloud = await access.readSnapshot();
        if (!cloud) return { status: DaemonUserPreferencesStateStatus.Failed };
        await access.assertCurrent();
        if (history.isObsolete(cloud.updatedAt)) {
          return { status: DaemonUserPreferencesStateStatus.Stale };
        }
        history.remember(cloud);
        const { result, write } = await waitForCloudOperation(
          manager.mutateLevelSettingsJsonRaw<DaemonUserPreferencesStateStatus>(
            SettingsLevel.User,
            async (raw) => {
              await access.assertCurrent();
              const local = projectUserPreferences(raw);
              if (!local)
                return {
                  patch: {},
                  result: DaemonUserPreferencesStateStatus.InvalidSettings,
                };
              const currentView = preferenceConflictView({
                principalKey,
                local,
                cloud,
              });
              if (currentView.token !== params.choice.token) {
                return {
                  patch: {},
                  result: DaemonUserPreferencesStateStatus.Stale,
                };
              }
              const patch =
                params.choice.resolution ===
                DaemonUserPreferencesResolution.UseCloud
                  ? buildCloudUserPreferencesRawPatch(cloud.settings ?? {}, raw)
                  : {};
              if (!patch)
                return {
                  patch: {},
                  result: DaemonUserPreferencesStateStatus.InvalidSettings,
                };
              return {
                patch,
                result: DaemonUserPreferencesStateStatus.Resolved,
                beforeCommit: async () => {
                  if (commitCheck() === true) await access.assertCurrent();
                },
                commitCheck: () => {
                  const verdict = commitCheck();
                  if (verdict !== true) return verdict;
                  if (!isCloudConfigSyncEnabled(raw.cloudConfigSync))
                    return RawSettingsMutationRejection.Superseded;
                  history.invalidate();
                  return true;
                },
              };
            }
          ),
          deadline
        );
        if (
          result === DaemonUserPreferencesStateStatus.Stale ||
          result === DaemonUserPreferencesStateStatus.InvalidSettings
        )
          return { status: result };
        if (
          write.kind === 'rejected' &&
          write.reason === RawSettingsMutationRejection.SettingsChanged
        ) {
          return { status: DaemonUserPreferencesStateStatus.Stale };
        }
        if (write.kind === 'committed') {
          manager.emit('settings-changed', { level: SettingsLevel.User });
        }
        if (write.kind === 'rejected' || commitCheck() !== true) {
          return { status: DaemonUserPreferencesStateStatus.Failed };
        }
        await access.assertCurrent();
        const marker = history.acknowledge({
          cloud,
          disposition:
            params.choice.resolution ===
            DaemonUserPreferencesResolution.UseCloud
              ? 'adopted'
              : 'kept-local',
        });
        if (marker.kind !== UserPreferencesAcknowledgementKind.Committed)
          return { status: DaemonUserPreferencesStateStatus.Failed };
        if (write.kind !== 'committed') {
          // Keep local must also wake sync, even though no settings file changed.
          manager.emit('settings-changed', {
            level: SettingsLevel.User,
            userPreferencesReconciled: true,
          });
        }
        return {
          status: DaemonUserPreferencesStateStatus.Resolved,
          localSettingsChanged: write.kind === 'committed',
        };
      },
      waitMs: params.lockWaitMs ?? 10_000,
    });
  } catch (error) {
    if (isFetchErrorWithStatus(error, [401, 403])) {
      return { status: DaemonUserPreferencesStateStatus.Unauthenticated };
    }
    logWarn('Could not resolve local preference conflict', {
      code: getErrorCode(error) ?? 'unknown',
    });
    return {
      status: isInvalidSettingsFileError(error)
        ? DaemonUserPreferencesStateStatus.InvalidSettings
        : DaemonUserPreferencesStateStatus.Failed,
    };
  }
}
