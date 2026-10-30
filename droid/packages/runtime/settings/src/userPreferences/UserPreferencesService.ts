import { isDeepStrictEqual } from 'node:util';

import {
  PremUserPreferencesPath,
  UpdateUserPreferencesRequestSchema,
  UpdateUserPreferencesResponseSchema,
  USER_PREFERENCES_REQUEST_MAX_BYTES,
  USER_PREFERENCES_SCHEMA_VERSION,
} from '@factory/common/api/prem';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  DaemonUserPreferencesApplyStatus,
  DaemonUserPreferencesStateStatus,
} from '@factory/droid-sdk-core/protocol/daemon';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logInfo, logWarn } from '@factory/logging';
import { isFetchErrorWithStatus, ResponseError } from '@factory/logging/errors';
import { fetch } from '@factory/utils/api/fetch';
import { getErrorCode } from '@factory/utils/errors';
import {
  modelPreferenceChanges,
  settingsProvenance,
  type SettingsProvenanceFact,
} from '@factory/utils/settings';

import { RawSettingsMutationRejection } from '../enums';
import { isInvalidSettingsFileError } from '../FactorySettingsFolder';
import {
  isCloudConfigSyncEnabled,
  shouldSyncCloudConfig,
} from '../SettingsResolver';
import {
  CloudUserPreferencesPullOutcome,
  PublicationIntentKind,
  UserPreferencesAcknowledgementKind,
  UserPreferencesPullDecision,
} from './enums';
import {
  getUserPreferencesPrincipal,
  openUserPreferencesAccess,
} from './UserPreferencesAccess';
import {
  readLocalPreferenceState,
  resolveLocalPreferenceConflict,
} from './UserPreferencesResolution';
import {
  buildCloudUserPreferencesRawPatch,
  equalUserPreferences,
  transactUserPreferencesHistory,
  projectUserPreferences,
  readPullRelevantSettings,
} from './UserPreferencesStore';
import { getFlag } from '../../../feature-flags/src';
import { waitForCloudOperation } from '../cloudSync/CloudSyncAccess';

import type { SettingsManager } from '../SettingsManager';
import type {
  ApplyUserPreferencesOptions,
  CloudUserPreferencesPullResult,
  UserPreferencesAccessOptions,
} from './types';
import type { RuntimeAuthConfig } from '../../../auth/src';
import type { GetUserPreferencesResponse } from '@factory/common/api/prem';
import type { Settings } from '@factory/common/settings';
import type {
  DaemonApplyUserPreferencesResult,
  DaemonGetUserPreferencesStateResult,
  DaemonResolveUserPreferencesRequestParams,
  DaemonResolveUserPreferencesResult,
} from '@factory/droid-sdk-core/protocol/daemon';

// Standalone pulls must not retain startup-owned services on a black-holed
// connection. Background owners supply their own bounded cycle signal.
const CLOUD_PULL_TIMEOUT_MS = 2_000;
const CLOUD_APPLY_TIMEOUT_MS = 10_000;

let authGeneration = 0;
// Publishing supersedes detached pulls. Concurrent publishers are refused;
// the automatic owner reconciles afresh before attempting another upload.
let applyGeneration = 0;
let applyInFlight = false;

type JsonRecord = Record<string, unknown>;

/**
 * Invalidate pending operations on auth refresh without discarding snapshots.
 * The auth layer owns credential caches; the sync owner owns retry cadence.
 */
export function resetCloudUserPreferencesAuthState(): void {
  authGeneration += 1;
}

interface CloudUserPreferencesPullOptions {
  settingsManager: SettingsManager;
  getComputerIdentity: UserPreferencesAccessOptions['getComputerIdentity'];
  resolvedSettings: Settings;
  isCurrent: () => boolean;
  getAuthConfig: () => RuntimeAuthConfig;
  areWritesDisabled: () => boolean;
  /** Caller-owned deadline and cancellation; standalone pulls use the startup budget. */
  signal?: AbortSignal;
  /**
   * Fires the moment the result's `answered` becomes true, before the
   * history transaction whose lock release cannot observe `signal`. A caller
   * that must settle without the result still knows the server answered.
   */
  onAnswered?: () => void;
}

function pullOutcomeForRejection(reason: RawSettingsMutationRejection) {
  return reason === RawSettingsMutationRejection.PolicyUnavailable
    ? CloudUserPreferencesPullOutcome.PolicyUnavailable
    : CloudUserPreferencesPullOutcome.Failed;
}

const unanswered = (
  outcome: Extract<
    CloudUserPreferencesPullResult,
    { answered: false }
  >['outcome']
): CloudUserPreferencesPullResult => ({ answered: false, outcome });

const answered = (
  outcome: Extract<
    CloudUserPreferencesPullResult,
    { answered: true }
  >['outcome']
): CloudUserPreferencesPullResult => ({ answered: true, outcome });

async function doPullCloudUserPreferences(
  params: CloudUserPreferencesPullOptions,
  deadline: AbortSignal
): Promise<CloudUserPreferencesPullResult> {
  const generation = authGeneration;
  const currentApplyGeneration = applyGeneration;
  if (applyInFlight) {
    return unanswered(CloudUserPreferencesPullOutcome.Failed);
  }
  if (!params.settingsManager.isOrgPolicyAuthoritative()) {
    return unanswered(CloudUserPreferencesPullOutcome.PolicyUnavailable);
  }
  if (
    !getFlag(FactoryFeatureFlags.UserPreferencesSync) ||
    !isCloudConfigSyncEnabled(
      params.resolvedSettings.general?.cloudConfigSync
    ) ||
    params.areWritesDisabled()
  ) {
    return unanswered(CloudUserPreferencesPullOutcome.Disabled);
  }
  // The usable snapshot once the server returned one. Failures after this
  // point, the catch path included, still report an answered pull.
  let received: GetUserPreferencesResponse | undefined;
  try {
    const principal = await waitForCloudOperation(
      getUserPreferencesPrincipal(params.getAuthConfig()),
      deadline
    );
    if (!principal) {
      return unanswered(CloudUserPreferencesPullOutcome.Unauthenticated);
    }
    const beforeFetch = readPullRelevantSettings(
      await waitForCloudOperation(
        params.settingsManager.readUserSettingsJsonRaw(),
        deadline
      )
    );
    if (!isCloudConfigSyncEnabled(beforeFetch.cloudConfigSync)) {
      return unanswered(CloudUserPreferencesPullOutcome.Disabled);
    }
    const access = await openUserPreferencesAccess(
      {
        settingsManager: params.settingsManager,
        getComputerIdentity: params.getComputerIdentity,
        runtimeAuthConfig: params.getAuthConfig(),
        principal,
        isCurrent: () =>
          generation === authGeneration &&
          currentApplyGeneration === applyGeneration &&
          params.isCurrent() &&
          !params.areWritesDisabled(),
      },
      deadline
    );
    if (access.status === DaemonUserPreferencesStateStatus.Disabled) {
      if (!getFlag(FactoryFeatureFlags.UserPreferencesSync)) {
        return unanswered(CloudUserPreferencesPullOutcome.Failed);
      }
      return unanswered(
        params.settingsManager.isOrgPolicyAuthoritative()
          ? CloudUserPreferencesPullOutcome.Disabled
          : CloudUserPreferencesPullOutcome.PolicyUnavailable
      );
    }
    if (access.status === DaemonUserPreferencesStateStatus.Unauthenticated) {
      return unanswered(CloudUserPreferencesPullOutcome.Failed);
    }
    await access.assertCurrent();
    received = await access.readSnapshot();
    if (!received) {
      logWarn('Invalid Prem user preferences response; skipping');
      return unanswered(CloudUserPreferencesPullOutcome.Failed);
    }
    params.onAnswered?.();
    const cloud = received;
    const cloudSettings = cloud.settings;
    const recordUpdatedAt = cloud.updatedAt;
    await access.assertCurrent();

    const { commitCheck } = access;
    // A response superseded by Apply must not wait behind that Apply's PUT.
    if (
      deadline.aborted ||
      generation !== authGeneration ||
      currentApplyGeneration !== applyGeneration
    ) {
      return answered(CloudUserPreferencesPullOutcome.Failed);
    }
    return await transactUserPreferencesHistory({
      scope: access.historyScope,
      operation: async (history) => {
        const lockVerdict = commitCheck();
        if (lockVerdict !== true) {
          return answered(pullOutcomeForRejection(lockVerdict));
        }
        if (!history.canReconcile)
          return answered(CloudUserPreferencesPullOutcome.Failed);
        if (history.isObsolete(recordUpdatedAt)) {
          return answered(CloudUserPreferencesPullOutcome.Stale);
        }
        if (
          recordUpdatedAt !== null &&
          history.active &&
          !history.firstComputerSync &&
          history.updatedAt === recordUpdatedAt &&
          history.acknowledgedSettings !== undefined &&
          !history.pending &&
          equalUserPreferences(history.acknowledgedSettings, cloudSettings)
        ) {
          return answered(CloudUserPreferencesPullOutcome.Stale);
        }

        interface CloudPreferencesMutationEvaluation {
          applied: boolean;
          adopted: boolean;
          blockedByMalformed: boolean;
          earlyRejection: RawSettingsMutationRejection | undefined;
          conflict: boolean;
        }
        let pullFacts: SettingsProvenanceFact[] = [];
        const { result: mutation, write } = await waitForCloudOperation(
          params.settingsManager.mutateLevelSettingsJsonRaw<CloudPreferencesMutationEvaluation>(
            SettingsLevel.User,
            async (raw) => {
              if (commitCheck() === true) await access.assertCurrent();
              const verdict = commitCheck();
              const earlyRejection =
                verdict !== true
                  ? verdict
                  : !isDeepStrictEqual(
                        beforeFetch,
                        readPullRelevantSettings(raw)
                      )
                    ? RawSettingsMutationRejection.Superseded
                    : undefined;
              if (earlyRejection !== undefined) {
                return {
                  patch: {},
                  result: {
                    applied: false,
                    adopted: false,
                    blockedByMalformed: false,
                    earlyRejection,
                    conflict: false,
                  },
                };
              }
              const local = projectUserPreferences(raw);
              const decision = local
                ? history.decidePull(local, cloudSettings)
                : undefined;
              const patch =
                decision === UserPreferencesPullDecision.Replace
                  ? buildCloudUserPreferencesRawPatch(cloudSettings ?? {}, raw)
                  : {};
              if (patch && Object.keys(patch).length)
                pullFacts = modelPreferenceChanges(
                  local?.sessionDefaultSettings,
                  cloudSettings?.sessionDefaultSettings,
                  'user'
                );
              return {
                patch: patch ?? {},
                result: {
                  applied: patch !== undefined && Object.keys(patch).length > 0,
                  adopted:
                    decision === UserPreferencesPullDecision.Replace ||
                    equalUserPreferences(local, cloudSettings),
                  blockedByMalformed:
                    local === undefined || patch === undefined,
                  earlyRejection: undefined,
                  conflict: decision === UserPreferencesPullDecision.Conflict,
                },
                beforeCommit: async () => {
                  if (commitCheck() === true) await access.assertCurrent();
                },
                commitCheck: () => {
                  const finalVerdict = commitCheck();
                  if (finalVerdict !== true) return finalVerdict;
                  history.invalidate();
                  return true;
                },
              };
            }
          ),
          deadline
        );
        const mutationRejection =
          mutation.earlyRejection ??
          (write.kind === 'rejected' ? write.reason : undefined);
        if (mutationRejection !== undefined) {
          return answered(pullOutcomeForRejection(mutationRejection));
        }
        if (mutation.blockedByMalformed) {
          logWarn(
            'Malformed local preference container; skipping cloud snapshot'
          );
          return answered(CloudUserPreferencesPullOutcome.InvalidSettings);
        }
        const afterWrite = commitCheck();
        if (afterWrite !== true) {
          return answered(pullOutcomeForRejection(afterWrite));
        }
        if (mutation.conflict) {
          history.remember(cloud);
          return answered(CloudUserPreferencesPullOutcome.Conflict);
        }
        // Acknowledge only after successful reconciliation. Inactive markers
        // retain an unknown baseline until equality or an explicit local choice.
        const previousUpdatedAt = history.updatedAt;
        const markerResult = history.acknowledge({
          cloud,
          disposition: mutation.adopted ? 'adopted' : 'observed',
        });
        if (markerResult.kind === UserPreferencesAcknowledgementKind.Failed) {
          return answered(CloudUserPreferencesPullOutcome.Failed);
        }
        if (markerResult.kind === UserPreferencesAcknowledgementKind.Rejected) {
          return answered(pullOutcomeForRejection(markerResult.reason));
        }
        if (!mutation.applied) {
          return answered(
            cloudSettings === null
              ? CloudUserPreferencesPullOutcome.None
              : previousUpdatedAt === recordUpdatedAt
                ? CloudUserPreferencesPullOutcome.Stale
                : CloudUserPreferencesPullOutcome.Unchanged
          );
        }

        logInfo('Pulled cloud user preferences', {
          count: Object.keys(cloudSettings ?? {}).length,
          operation: 'cloud-pull',
          userId: access.historyScope.principal.userId,
          orgId: access.historyScope.principal.orgId,
          version: recordUpdatedAt,
          hostId: access.historyScope.computer?.hostId,
          computerId:
            access.historyScope.computer?.computerRegistration.computerId,
          ...settingsProvenance(pullFacts),
        });
        return answered(CloudUserPreferencesPullOutcome.Applied);
      },
      waitMs: CLOUD_PULL_TIMEOUT_MS,
      signal: deadline,
    });
  } catch (error) {
    // Any raw read of the pull can find the local file malformed. That is
    // not a transient failure: it stays so until the user edits the file.
    if (isInvalidSettingsFileError(error)) {
      return received
        ? answered(CloudUserPreferencesPullOutcome.InvalidSettings)
        : unanswered(CloudUserPreferencesPullOutcome.InvalidSettings);
    }
    if (
      isFetchErrorWithStatus(error, [401, 403]) ||
      (error instanceof ResponseError && [401, 403].includes(error.statusCode))
    ) {
      logWarn('Cloud user preferences pull rejected by auth');
      // Credentials revoked after the server answered do not undo the answer;
      // the next attempt's principal check reports the unauthenticated state.
      return received
        ? answered(CloudUserPreferencesPullOutcome.Failed)
        : unanswered(CloudUserPreferencesPullOutcome.Unauthenticated);
    }
    // Fetch bodies, schema errors, and filesystem errors may contain settings
    // values or local paths. Retain only the error classification.
    logWarn('Cloud user preferences pull is temporarily unavailable', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    return received
      ? answered(CloudUserPreferencesPullOutcome.Failed)
      : unanswered(CloudUserPreferencesPullOutcome.Failed);
  }
}

/**
 * Pulls within the caller's deadline (the startup budget by default), preserving
 * local edits when both sides changed or the baseline is unknown. Never uploads.
 */
export async function pullCloudUserPreferences(
  params: CloudUserPreferencesPullOptions
): Promise<CloudUserPreferencesPullResult> {
  // Every await of the pull races this deadline or takes it as the lock
  // signal (the fetch wrapper resolves region and headers before the
  // abortable native fetch, so `readSnapshot` races the whole call). An
  // expiry therefore surfaces on the leg it interrupted, where
  // `doPullCloudUserPreferences` reports it against the snapshot already in
  // hand; a race around the whole pull would win the same abort event first
  // and discard that answer.
  const deadline = params.signal ?? AbortSignal.timeout(CLOUD_PULL_TIMEOUT_MS);
  const result = await doPullCloudUserPreferences(params, deadline);
  // Every pull emits exactly one finish event, Failed included, so outcome
  // distributions in telemetry are complete.
  logInfo('Cloud user preferences pull finished', { outcome: result.outcome });
  return result;
}

async function doApplyUserPreferences(
  params: ApplyUserPreferencesOptions,
  deadline: AbortSignal
): Promise<DaemonApplyUserPreferencesResult> {
  const generation = authGeneration;
  const manager = params.settingsManager;
  try {
    const access = await openUserPreferencesAccess(
      {
        ...params,
        isCurrent: () => generation === authGeneration && params.isCurrent(),
      },
      deadline
    );
    if (access.status === DaemonUserPreferencesStateStatus.Disabled) {
      return { status: DaemonUserPreferencesApplyStatus.Disabled };
    }
    if (access.status === DaemonUserPreferencesStateStatus.Unauthenticated) {
      return { status: DaemonUserPreferencesApplyStatus.Unauthenticated };
    }
    const { assertCanCommit, assertCurrent, requestConfig } = access;
    const acknowledgement =
      params.intent.kind === PublicationIntentKind.Explicit
        ? params.intent.conflict
        : undefined;
    // Keep another process's pull from installing a different principal's
    // snapshot between this raw read and the Apply marker commit.
    return await transactUserPreferencesHistory({
      scope: access.historyScope,
      operation: async (history) => {
        const { principalKey } = history;
        if (acknowledgement && acknowledgement.scope !== principalKey)
          return { status: DaemonUserPreferencesApplyStatus.Failed };
        assertCanCommit();
        let raw: JsonRecord;
        try {
          // Join any settings mutation already holding the user-file lock, including
          // a startup pull that crossed its final guard just before this click.
          const snapshot = await waitForCloudOperation(
            manager.mutateLevelSettingsJsonRaw(
              SettingsLevel.User,
              (settings) => ({ patch: {}, result: settings })
            ),
            deadline
          );
          raw = snapshot.result;
        } catch (error) {
          if (deadline.aborted || isInvalidSettingsFileError(error))
            throw error;
          logWarn('Could not read user preferences for Apply', {
            code: getErrorCode(error) ?? 'unknown',
          });
          return { status: DaemonUserPreferencesApplyStatus.Failed };
        }
        assertCanCommit();
        manager.invalidateResolvedCache();
        const resolved = await waitForCloudOperation(
          manager.getResolvedSettings(),
          deadline
        );
        assertCanCommit();
        if (
          !shouldSyncCloudConfig(
            raw.cloudConfigSync,
            resolved.general?.cloudConfigSync
          )
        ) {
          return { status: DaemonUserPreferencesApplyStatus.Disabled };
        }
        const settings = projectUserPreferences(raw);
        if (!settings)
          return { status: DaemonUserPreferencesApplyStatus.InvalidSettings };
        if (params.intent.kind === PublicationIntentKind.Automatic) {
          // Automatic writes may only publish against a reconciled baseline.
          // Another process can change the shared marker between pull and push.
          if (!history.active || history.acknowledgedSettings === undefined) {
            return { status: DaemonUserPreferencesApplyStatus.Failed };
          }
          if (
            history.pending?.kind === 'conflict' &&
            !equalUserPreferences(settings, history.pending.cloud.settings)
          ) {
            return {
              status: DaemonUserPreferencesApplyStatus.Conflict,
              conflict: {
                scope: principalKey,
                updatedAt: history.pending.cloud.updatedAt,
              },
            };
          }
        }
        const expectedUpdatedAt = acknowledgement
          ? acknowledgement.updatedAt
          : (history.updatedAt ?? null);
        const previous =
          history.pending &&
          'cloud' in history.pending &&
          history.pending.cloud.updatedAt === expectedUpdatedAt
            ? history.pending.cloud.settings
            : history.updatedAt === expectedUpdatedAt
              ? history.acknowledgedSettings
              : undefined;
        const publishFacts = modelPreferenceChanges(
          previous?.sessionDefaultSettings,
          settings.sessionDefaultSettings,
          'user'
        );
        const request = {
          schemaVersion: USER_PREFERENCES_SCHEMA_VERSION,
          settings,
          expectedUpdatedAt,
        };
        const body = JSON.stringify(request);
        if (
          Buffer.byteLength(body, 'utf8') > USER_PREFERENCES_REQUEST_MAX_BYTES
        ) {
          return { status: DaemonUserPreferencesApplyStatus.TooLarge };
        }
        if (!UpdateUserPreferencesRequestSchema.safeParse(request).success) {
          return { status: DaemonUserPreferencesApplyStatus.InvalidSettings };
        }
        assertCanCommit();
        let response: Response;
        try {
          response = await waitForCloudOperation(
            fetch(
              PremUserPreferencesPath.Current,
              {
                method: 'PUT',
                body,
                headers: { 'Content-Type': 'application/json' },
                signal: deadline,
              },
              requestConfig
            ),
            deadline
          );
        } catch (error) {
          if (!isFetchErrorWithStatus(error, [409])) throw error;
          const firstComputerCreation =
            params.intent.kind === PublicationIntentKind.Automatic &&
            history.firstComputerSync;
          if (firstComputerCreation) {
            // The successful absence read is no longer authoritative. State
            // readers must wait for reconciliation, even if the next GET fails.
            await assertCurrent();
            assertCanCommit();
            history.invalidate();
            logInfo(
              'Cloud user preferences first creation raced; reconciling winner'
            );
          } else {
            logWarn(
              'Cloud user preferences Apply requires conflict acknowledgement'
            );
          }
          // Preserve the winner without accepting its version. The bootstrap
          // owner reconciles it; other writers retain explicit conflict policy.
          assertCanCommit();
          const cloud = await access.readSnapshot();
          await assertCurrent();
          if (!cloud)
            return { status: DaemonUserPreferencesApplyStatus.Failed };
          history.remember(
            cloud,
            firstComputerCreation ? 'recovery' : 'conflict'
          );
          return {
            status: DaemonUserPreferencesApplyStatus.Conflict,
            conflict: {
              scope: principalKey,
              updatedAt: cloud.updatedAt,
            },
          };
        }
        const parsed = UpdateUserPreferencesResponseSchema.safeParse(
          await waitForCloudOperation(response.json(), deadline)
        );
        if (
          !parsed.success ||
          !isDeepStrictEqual(parsed.data.settings, settings) ||
          (expectedUpdatedAt !== null &&
            parsed.data.updatedAt <= expectedUpdatedAt)
        ) {
          return { status: DaemonUserPreferencesApplyStatus.Failed };
        }
        await assertCurrent();
        if (publishFacts.length)
          logInfo('Published cloud model preferences', {
            operation: params.intent.kind,
            userId: access.historyScope.principal.userId,
            orgId: access.historyScope.principal.orgId,
            version: parsed.data.updatedAt,
            hostId: access.historyScope.computer?.hostId,
            computerId:
              access.historyScope.computer?.computerRegistration.computerId,
            ...settingsProvenance(publishFacts),
          });
        const marker = history.acknowledge({
          cloud: parsed.data,
          disposition: 'adopted',
        });
        if (marker.kind !== UserPreferencesAcknowledgementKind.Committed)
          return { status: DaemonUserPreferencesApplyStatus.Failed };
        const currentSettings = projectUserPreferences(
          await waitForCloudOperation(
            manager.readUserSettingsJsonRaw(),
            deadline
          )
        );
        return {
          status: DaemonUserPreferencesApplyStatus.Applied,
          localSettingsChanged: !isDeepStrictEqual(settings, currentSettings),
        };
      },
      waitMs: CLOUD_APPLY_TIMEOUT_MS,
    });
  } catch (error) {
    // Any raw read of the operation, not only the first, can find the file
    // malformed. It stops the remaining work, but a PUT and its acknowledgement
    // may already have completed.
    if (isInvalidSettingsFileError(error))
      return { status: DaemonUserPreferencesApplyStatus.InvalidSettings };
    if (
      isFetchErrorWithStatus(error, [401, 403]) ||
      (error instanceof ResponseError && [401, 403].includes(error.statusCode))
    ) {
      return { status: DaemonUserPreferencesApplyStatus.Unauthenticated };
    }
    if (isFetchErrorWithStatus(error, [413])) {
      return { status: DaemonUserPreferencesApplyStatus.TooLarge };
    }
    // A lost response may follow a committed PUT. Do not retry or claim that
    // nothing changed remotely, and never surface response bodies or raw JSON.
    logWarn('Runtime could not confirm the Prem preference Apply', {
      code: getErrorCode(error) ?? 'unknown',
    });
    return { status: DaemonUserPreferencesApplyStatus.Failed };
  }
}

/**
 * Publishes the raw user's safe snapshot after explicit intent or reconciliation.
 * Conflict acknowledgements are bound to the authenticated principal and host.
 */
export async function applyUserPreferences(
  params: ApplyUserPreferencesOptions
): Promise<DaemonApplyUserPreferencesResult> {
  if (applyInFlight) return { status: DaemonUserPreferencesApplyStatus.Failed };
  applyInFlight = true;
  applyGeneration += 1;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      doApplyUserPreferences(params, controller.signal),
      new Promise<DaemonApplyUserPreferencesResult>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ status: DaemonUserPreferencesApplyStatus.Failed });
        }, CLOUD_APPLY_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
    applyInFlight = false;
  }
}

/** Read this connection's pending local choice without fetching or uploading cloud settings. */
export async function getUserPreferencesState(
  params: UserPreferencesAccessOptions
): Promise<DaemonGetUserPreferencesStateResult> {
  const generation = authGeneration;
  return await readLocalPreferenceState(
    {
      ...params,
      isCurrent: () => generation === authGeneration && params.isCurrent(),
    },
    AbortSignal.timeout(CLOUD_PULL_TIMEOUT_MS)
  );
}

/** Explicitly keep the local or cloud snapshot locally. This operation never PUTs. */
export async function resolveUserPreferences(
  params: UserPreferencesAccessOptions & {
    choice: DaemonResolveUserPreferencesRequestParams;
  }
): Promise<DaemonResolveUserPreferencesResult> {
  if (applyInFlight) return { status: DaemonUserPreferencesStateStatus.Failed };
  applyInFlight = true;
  applyGeneration += 1;
  const generation = authGeneration;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLOUD_APPLY_TIMEOUT_MS);
  try {
    return await waitForCloudOperation(
      resolveLocalPreferenceConflict(
        {
          ...params,
          isCurrent: () => generation === authGeneration && params.isCurrent(),
        },
        controller.signal
      ),
      controller.signal
    );
  } catch (error) {
    logWarn('Local preference choice did not finish before its deadline', {
      code: getErrorCode(error) ?? 'unknown',
    });
    return { status: DaemonUserPreferencesStateStatus.Failed };
  } finally {
    clearTimeout(timer);
    controller.abort();
    applyInFlight = false;
  }
}
