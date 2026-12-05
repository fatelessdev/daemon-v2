import { isDeepStrictEqual } from 'node:util';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  DaemonUserPreferencesApplyStatus,
  DaemonUserPreferencesStateStatus,
  DaemonUserPreferencesSyncStatus,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { assertNever, getErrorCode } from '@factory/utils/errors';

import { getCachedPremBaseHost } from '../../../auth/src';
import {
  getFlag,
  subscribeFeatureFlagChanges,
} from '../../../feature-flags/src';
import { FileLockTimeoutError, withFileLock } from '../../../file-lock/src';
import { waitForCloudOperation } from '../cloudSync/CloudSyncAccess';
import { isInvalidSettingsFileError } from '../FactorySettingsFolder';
import {
  isCloudConfigSyncEnabled,
  shouldSyncCloudConfig,
} from '../SettingsResolver';
import {
  CloudUserPreferencesPullOutcome,
  PublicationIntentKind,
} from './enums';
import { getUserPreferencesPrincipal } from './UserPreferencesAccess';
import {
  applyUserPreferences,
  getUserPreferencesState,
  pullCloudUserPreferences,
} from './UserPreferencesService';
import {
  getPullMarkerPath,
  readPullRelevantSettings,
} from './UserPreferencesStore';

import type { SettingsManager } from '../SettingsManager';
import type { SettingsChangedEvent } from '../types';
import type {
  CloudUserPreferencesPullResult,
  ReadUserPreferencesStateOptions,
  UserPreferencesAccessOptions,
  UserPreferencesRequestOptions,
  UserPreferencesSyncHandle,
  UserPreferencesSyncOptions,
  UserPreferencesSyncOwner,
  UserPreferencesSyncReconciliation,
  UserPreferencesSyncReport,
  UserPreferencesSyncSnapshot,
} from './types';
import type { Settings } from '@factory/common/settings';
import type { DaemonGetUserPreferencesStateResult } from '@factory/droid-sdk-core/protocol/daemon';

/** Mutable state one automatic cycle shares with its synchronize leg. */
interface AutomaticCycle {
  pulled: boolean;
  reconciliation?: UserPreferencesSyncReconciliation;
}

const owners = new WeakMap<SettingsManager, UserPreferencesSyncOwner>();
const ownerWaiters = new WeakMap<
  SettingsManager,
  Set<(owner: UserPreferencesSyncOwner) => void>
>();
const EDIT_DEBOUNCE_MS = 500;
const CYCLE_TIMEOUT_MS = 15_000;
// How long after the cooperative abort a cycle may keep running the leg it
// reached (the lock release and the history transaction ignore the signal)
// before the cycle is settled from outside.
const CYCLE_SETTLE_GRACE_MS = 3_000;

function syncStatusForState(
  state: DaemonGetUserPreferencesStateResult
): DaemonUserPreferencesSyncStatus {
  switch (state.status) {
    case DaemonUserPreferencesStateStatus.Ready:
      return state.localChanges
        ? DaemonUserPreferencesSyncStatus.Pending
        : DaemonUserPreferencesSyncStatus.Synced;
    case DaemonUserPreferencesStateStatus.Conflict:
      return DaemonUserPreferencesSyncStatus.Conflict;
    case DaemonUserPreferencesStateStatus.Disabled:
      return DaemonUserPreferencesSyncStatus.Disabled;
    case DaemonUserPreferencesStateStatus.Unauthenticated:
      return DaemonUserPreferencesSyncStatus.Unauthenticated;
    case DaemonUserPreferencesStateStatus.InvalidSettings:
      return DaemonUserPreferencesSyncStatus.InvalidSettings;
    case DaemonUserPreferencesStateStatus.Failed:
      return DaemonUserPreferencesSyncStatus.Unavailable;
    default:
      return assertNever(state);
  }
}

/** The terminal status of an attempt whose pull the server did not answer. */
function statusWithoutAnswer(
  outcome: Extract<
    CloudUserPreferencesPullResult,
    { answered: false }
  >['outcome']
):
  | DaemonUserPreferencesSyncStatus.Disabled
  | DaemonUserPreferencesSyncStatus.Unauthenticated
  | DaemonUserPreferencesSyncStatus.Unavailable
  | DaemonUserPreferencesSyncStatus.InvalidSettings {
  switch (outcome) {
    case CloudUserPreferencesPullOutcome.Disabled:
      return DaemonUserPreferencesSyncStatus.Disabled;
    case CloudUserPreferencesPullOutcome.Unauthenticated:
      return DaemonUserPreferencesSyncStatus.Unauthenticated;
    case CloudUserPreferencesPullOutcome.InvalidSettings:
      return DaemonUserPreferencesSyncStatus.InvalidSettings;
    case CloudUserPreferencesPullOutcome.PolicyUnavailable:
    case CloudUserPreferencesPullOutcome.Failed:
      return DaemonUserPreferencesSyncStatus.Unavailable;
    default:
      return assertNever(outcome);
  }
}

/**
 * The one outcome policy shared by every pull an attempt makes: the terminal
 * status a pull result fixes for the attempt, or undefined when the attempt
 * continues to its local state read. A failure is retried by a fresh cycle,
 * never settled by a state read that cannot stand in for the reconciliation.
 */
function terminalStatusForPull(
  result: CloudUserPreferencesPullResult
): DaemonUserPreferencesSyncStatus | undefined {
  if (!result.answered) return statusWithoutAnswer(result.outcome);
  switch (result.outcome) {
    case CloudUserPreferencesPullOutcome.Failed:
    case CloudUserPreferencesPullOutcome.PolicyUnavailable:
      return DaemonUserPreferencesSyncStatus.Unavailable;
    case CloudUserPreferencesPullOutcome.Conflict:
      return DaemonUserPreferencesSyncStatus.Conflict;
    case CloudUserPreferencesPullOutcome.InvalidSettings:
      return DaemonUserPreferencesSyncStatus.InvalidSettings;
    case CloudUserPreferencesPullOutcome.None:
    case CloudUserPreferencesPullOutcome.Stale:
    case CloudUserPreferencesPullOutcome.Unchanged:
    case CloudUserPreferencesPullOutcome.Applied:
      return undefined;
    default:
      return assertNever(result);
  }
}

/**
 * The report for a finished attempt: `status` once the server answered its
 * pull, whatever happened afterwards; otherwise the status the unanswered
 * pull fixed.
 */
function reportForPull(
  result: CloudUserPreferencesPullResult,
  status: DaemonUserPreferencesSyncStatus
): UserPreferencesSyncReport {
  return result.answered
    ? { pulled: true, status }
    : { pulled: false, status: statusWithoutAnswer(result.outcome) };
}

/** Await the startup owner and join a current reconciliation or pull anew. */
async function refreshUserPreferences(
  ownerManager: SettingsManager,
  params: UserPreferencesRequestOptions
): Promise<DaemonGetUserPreferencesStateResult> {
  const controller = new AbortController();
  const expiresAt = Date.now() + CYCLE_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), CYCLE_TIMEOUT_MS);
  let ready: ((owner: UserPreferencesSyncOwner) => void) | undefined;
  try {
    if (!params.isCurrent())
      return { status: DaemonUserPreferencesStateStatus.Failed };
    let owner = owners.get(ownerManager);
    if (!owner) {
      // No owner is registered before its startup finishes or after its
      // service ends. Only a confirmed permission veto, never the missing
      // owner itself, disables.
      const raw = await waitForCloudOperation(
        params.settingsManager.readUserSettingsJsonRaw(),
        controller.signal
      );
      if (!isCloudConfigSyncEnabled(raw.cloudConfigSync)) {
        return { status: DaemonUserPreferencesStateStatus.Disabled };
      }
      params.settingsManager.invalidateResolvedCache();
      const settings = await waitForCloudOperation(
        params.settingsManager.getResolvedSettings(),
        controller.signal
      );
      if (
        params.settingsManager.isOrgPolicyAuthoritative() &&
        !isCloudConfigSyncEnabled(settings.general?.cloudConfigSync)
      ) {
        return { status: DaemonUserPreferencesStateStatus.Disabled };
      }
      owner = owners.get(ownerManager);
    }
    if (!owner) {
      const registration = new Promise<UserPreferencesSyncOwner>((resolve) => {
        ready = resolve;
        let waiters = ownerWaiters.get(ownerManager);
        if (!waiters) {
          waiters = new Set();
          ownerWaiters.set(ownerManager, waiters);
        }
        waiters.add(resolve);
      });
      owner = await waitForCloudOperation(registration, controller.signal);
    }
    return await waitForCloudOperation(
      owner.refresh({
        ...owner.bind(params),
        signal: controller.signal,
        expiresAt,
      }),
      controller.signal
    );
  } catch (error) {
    if (isInvalidSettingsFileError(error))
      return { status: DaemonUserPreferencesStateStatus.InvalidSettings };
    logWarn('Explicit preference refresh did not finish', {
      code: getErrorCode(error) ?? 'unknown',
    });
    return { status: DaemonUserPreferencesStateStatus.Failed };
  } finally {
    clearTimeout(timer);
    controller.abort();
    const waiters = ownerWaiters.get(ownerManager);
    if (ready) waiters?.delete(ready);
    if (waiters?.size === 0) ownerWaiters.delete(ownerManager);
  }
}

/** Bind an explicit request to the initialized owner, never to the target folder. */
export function bindUserPreferencesOperation(
  ownerManager: SettingsManager,
  request: UserPreferencesRequestOptions
): UserPreferencesAccessOptions {
  const owner = owners.get(ownerManager);
  if (!owner) throw new MetaError('User preference sync owner is unavailable');
  return owner.bind(request);
}

/** A process-local view; the durable pending work is the raw file plus its acknowledgement. */
function getUserPreferencesSyncSnapshot(
  manager: SettingsManager,
  principal?: UserPreferencesAccessOptions['principal']
): UserPreferencesSyncSnapshot {
  const owner = owners.get(manager);
  return {
    status: owner?.getStatus() ?? DaemonUserPreferencesSyncStatus.Disabled,
    revision: owner?.getRevision() ?? 0,
    state: principal ? owner?.getState(principal) : undefined,
  };
}

/**
 * Read preference state for a request, reusing the owner cache only for the same
 * settings manager. Refresh joins an overlapping sync or reconciles anew, then
 * validates the requesting folder before attaching progress.
 */
export async function readUserPreferencesState({
  ownerManager,
  access,
  refresh,
  includeSyncStatus,
}: ReadUserPreferencesStateOptions): Promise<DaemonGetUserPreferencesStateResult> {
  const cachedSnapshot =
    includeSyncStatus && !refresh && access.settingsManager === ownerManager
      ? getUserPreferencesSyncSnapshot(ownerManager, access.principal)
      : undefined;
  const state: DaemonGetUserPreferencesStateResult = !getFlag(
    FactoryFeatureFlags.UserPreferencesSync
  )
    ? { status: DaemonUserPreferencesStateStatus.Disabled }
    : refresh
      ? await refreshUserPreferences(ownerManager, access)
      : (cachedSnapshot?.state ??
        (owners.has(ownerManager)
          ? await getUserPreferencesState(
              bindUserPreferencesOperation(ownerManager, access)
            )
          : { status: DaemonUserPreferencesStateStatus.Failed }));
  if (!includeSyncStatus) return state;
  const progress =
    cachedSnapshot ?? getUserPreferencesSyncSnapshot(ownerManager);
  return {
    ...state,
    syncStatus: progress.status,
    syncRevision: progress.revision,
  };
}

/**
 * One daemon-owned synchronizer per settings manager. Other processes sharing
 * the same home serialize complete reconciliation cycles through the file lock.
 */
export function startUserPreferencesSync(
  options: UserPreferencesSyncOptions
): UserPreferencesSyncHandle {
  const manager = options.settingsManager;
  let revision = (owners.get(manager)?.getRevision() ?? 0) + 1;
  owners.get(manager)?.stop();
  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cycleController: AbortController | undefined;
  let refreshController = new AbortController();
  let inFlight:
    | Promise<UserPreferencesSyncReconciliation | undefined>
    | undefined;
  let queued = false;
  let eventVersion = 0;
  let failures = 0;
  let status: DaemonUserPreferencesSyncStatus =
    DaemonUserPreferencesSyncStatus.Pending;
  let observed: Record<string, unknown> | undefined;
  // Consent as this owner last read it for its own manager. The status cannot
  // stand in for it: a scope's refresh settles that synced while this manager
  // has no consent.
  let consented = false;
  let activePrincipal: UserPreferencesAccessOptions['principal'] | undefined;
  let activePremHost: string | undefined;
  let latestState: DaemonGetUserPreferencesStateResult | undefined;
  let run: () => Promise<UserPreferencesSyncReconciliation | undefined>;
  const sessionDefaults = Promise.withResolvers<boolean>();
  // Work outside a cycle that can still end in one: settings reads that may
  // schedule a cycle, and explicit refreshes that report like one.
  let pendingWork = 0;
  const idleWaiters: Array<() => void> = [];
  const releaseIfIdle = () => {
    if (active && (inFlight || timer || pendingWork > 0)) return;
    for (const release of idleWaiters.splice(0)) release();
  };

  const observe = (raw: Record<string, unknown>): boolean => {
    const next = readPullRelevantSettings(raw);
    if (isDeepStrictEqual(observed, next)) return false;
    observed = next;
    revision += 1;
    return true;
  };

  // The one read failure settled instead of retried, from whichever raw read
  // of an attempt hit it: a malformed file stays broken until the user edits
  // it, so it is reported once and the owner waits for that edit.
  const warnIfMalformedSettings = (error: unknown): boolean => {
    if (!isInvalidSettingsFileError(error)) return false;
    logWarn('Automatic preference sync could not inspect local settings', {
      code: getErrorCode(error) ?? 'unknown',
    });
    return true;
  };

  const isCurrent = () =>
    active &&
    options.isCurrent() &&
    !options.areWritesDisabled() &&
    getFlag(FactoryFeatureFlags.UserPreferencesSync);

  const bind = (
    request: UserPreferencesRequestOptions
  ): UserPreferencesAccessOptions => ({
    ...request,
    getComputerIdentity: options.getComputerIdentity,
    isCurrent: () => active && options.isCurrent() && request.isCurrent(),
  });

  const schedule = (delayMs: number) => {
    if (!active) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, delayMs);
    timer.unref?.();
  };

  const pull = ({
    access,
    settings,
    signal,
    onAnswered,
  }: {
    access: UserPreferencesAccessOptions;
    settings: Settings;
    signal: AbortSignal;
    onAnswered?: () => void;
  }) =>
    pullCloudUserPreferences({
      settingsManager: access.settingsManager,
      getComputerIdentity: access.getComputerIdentity,
      resolvedSettings: settings,
      isCurrent: access.isCurrent,
      getAuthConfig: () => access.runtimeAuthConfig,
      areWritesDisabled: options.areWritesDisabled,
      signal,
      onAnswered,
    });

  // Separate from pull() so callers hold the pull's result before this can
  // throw or stall: a pull that may have written settings refreshes the
  // consumers and re-observes the raw file.
  const settlePull = async (
    { outcome }: CloudUserPreferencesPullResult,
    target: SettingsManager,
    signal: AbortSignal
  ) => {
    if (
      outcome === CloudUserPreferencesPullOutcome.Applied ||
      outcome === CloudUserPreferencesPullOutcome.Failed ||
      outcome === CloudUserPreferencesPullOutcome.PolicyUnavailable
    ) {
      await waitForCloudOperation(options.onPullSettled(), signal);
      observe(
        await waitForCloudOperation(target.readUserSettingsJsonRaw(), signal)
      );
    }
  };

  // `cycle.pulled` is owned by one cycle and written the moment the pull's
  // answer is established, not when the pull returns: run()'s catch path
  // reads it with no result to derive it from, the pull's own history-lock
  // release can stall past the backstop after the answer, and a leg that
  // outlives its cycle may still write it after a later cycle has started.
  const synchronize = async (
    signal: AbortSignal,
    cycle: AutomaticCycle
  ): Promise<UserPreferencesSyncReport> => {
    // A refresh that held the lock while this cycle waited for it wrote the
    // status it derived; the cycle is in flight again from here.
    status = DaemonUserPreferencesSyncStatus.Syncing;
    const current = () => isCurrent() && !signal.aborted;
    // A lost owner ends the cycle Disabled. A cycle cut short by its signal
    // (deadline, flag change, stop) ends through run()'s catch path instead,
    // which keeps the answer already recorded in `pulled` and retries while
    // the owner is current.
    const interrupted = () => {
      if (signal.aborted)
        throw new MetaError('Automatic preference sync was interrupted');
      return !isCurrent();
    };
    const disabled = {
      pulled: false,
      status: DaemonUserPreferencesSyncStatus.Disabled,
    } as const;
    if (interrupted()) return disabled;
    const raw = await waitForCloudOperation(
      manager.readUserSettingsJsonRaw(),
      signal
    );
    observe(raw);
    if (interrupted()) return disabled;
    if (!isCloudConfigSyncEnabled(raw.cloudConfigSync)) {
      consented = false;
      return disabled;
    }
    manager.invalidateResolvedCache();
    const settings = await waitForCloudOperation(
      manager.getResolvedSettings(),
      signal
    );
    consented = isCloudConfigSyncEnabled(settings.general?.cloudConfigSync);
    if (interrupted() || !consented) return disabled;
    const runtimeAuthConfig = options.getAuthConfig();
    const principal = await waitForCloudOperation(
      getUserPreferencesPrincipal(runtimeAuthConfig),
      signal
    );
    if (interrupted()) return disabled;
    if (!principal)
      return {
        pulled: false,
        status: DaemonUserPreferencesSyncStatus.Unauthenticated,
      };
    activePrincipal = principal;
    const premHost = getCachedPremBaseHost();
    activePremHost = premHost;
    const access = bind({
      settingsManager: manager,
      runtimeAuthConfig,
      principal,
      isCurrent: current,
    });
    const pullResult = await pull({
      access,
      settings,
      signal,
      onAnswered: () => {
        cycle.pulled = true;
      },
    });
    const disabledAfterPull = {
      pulled: cycle.pulled,
      status: DaemonUserPreferencesSyncStatus.Disabled,
    } as const;
    if (interrupted()) return disabledAfterPull;
    await settlePull(pullResult, manager, signal);
    // What the answered pull installed is now what this device runs on; the
    // state read and automatic publication below change cloud, not local
    // defaults. A Computer owner's first-use reconciliation (the Conflict
    // branch of the publication) can still replace them, so it releases with
    // the cycle.
    if (pullResult.answered && options.getComputerIdentity === undefined)
      sessionDefaults.resolve(true);
    if (interrupted()) return disabledAfterPull;
    const fixed = terminalStatusForPull(pullResult);
    if (fixed !== undefined) return reportForPull(pullResult, fixed);
    const afterPull = (terminal: DaemonUserPreferencesSyncStatus) => {
      if (
        terminal === DaemonUserPreferencesSyncStatus.Synced &&
        observed !== undefined &&
        premHost !== undefined
      ) {
        cycle.reconciliation = {
          principal,
          premHost,
          settings: observed,
          eventVersion,
        };
      }
      return { pulled: true, status: terminal } as const;
    };
    const stateVersion = eventVersion;
    const state = await waitForCloudOperation(
      getUserPreferencesState(access),
      signal
    );
    if (interrupted())
      return afterPull(DaemonUserPreferencesSyncStatus.Disabled);
    if (stateVersion !== eventVersion)
      return afterPull(DaemonUserPreferencesSyncStatus.Pending);
    latestState = state;
    if (
      state.status !== DaemonUserPreferencesStateStatus.Ready ||
      !state.localChanges
    )
      return afterPull(syncStatusForState(state));
    const result = await waitForCloudOperation(
      applyUserPreferences({
        ...access,
        intent: { kind: PublicationIntentKind.Automatic },
      }),
      signal
    );
    if (interrupted())
      return afterPull(DaemonUserPreferencesSyncStatus.Disabled);
    if (result.status === DaemonUserPreferencesApplyStatus.Applied) {
      queued ||= result.localSettingsChanged;
      latestState =
        stateVersion === eventVersion
          ? {
              status: DaemonUserPreferencesStateStatus.Ready,
              localChanges: result.localSettingsChanged,
            }
          : undefined;
      return afterPull(
        result.localSettingsChanged
          ? DaemonUserPreferencesSyncStatus.Pending
          : DaemonUserPreferencesSyncStatus.Synced
      );
    }
    switch (result.status) {
      case DaemonUserPreferencesApplyStatus.Failed:
        return afterPull(DaemonUserPreferencesSyncStatus.Unavailable);
      case DaemonUserPreferencesApplyStatus.Conflict: {
        if (options.getComputerIdentity === undefined)
          return afterPull(DaemonUserPreferencesSyncStatus.Conflict);
        // Reconcile before settling this cycle. The canonical pull decides
        // whether first-use replacement or an ordinary conflict applies.
        const reconciled = await pull({ access, settings, signal });
        if (interrupted())
          return afterPull(DaemonUserPreferencesSyncStatus.Disabled);
        await settlePull(reconciled, manager, signal);
        if (interrupted())
          return afterPull(DaemonUserPreferencesSyncStatus.Disabled);
        const settledAt = terminalStatusForPull(reconciled);
        if (settledAt !== undefined) return afterPull(settledAt);
        latestState = await waitForCloudOperation(
          getUserPreferencesState(access),
          signal
        );
        return afterPull(syncStatusForState(latestState));
      }
      case DaemonUserPreferencesApplyStatus.Disabled:
        return afterPull(DaemonUserPreferencesSyncStatus.Disabled);
      case DaemonUserPreferencesApplyStatus.Unauthenticated:
        return afterPull(DaemonUserPreferencesSyncStatus.Unauthenticated);
      case DaemonUserPreferencesApplyStatus.InvalidSettings:
        return afterPull(DaemonUserPreferencesSyncStatus.InvalidSettings);
      case DaemonUserPreferencesApplyStatus.TooLarge:
        return afterPull(DaemonUserPreferencesSyncStatus.TooLarge);
      default:
        return assertNever(result);
    }
  };

  run = () => {
    if (!active) return Promise.resolve(undefined);
    if (inFlight) {
      queued = true;
      return inFlight;
    }
    clearTimeout(timer);
    timer = undefined;
    queued = false;
    const controller = new AbortController();
    cycleController = controller;
    const deadline = setTimeout(() => controller.abort(), CYCLE_TIMEOUT_MS);
    const backstop = new AbortController();
    const backstopTimer = setTimeout(
      () => backstop.abort(),
      CYCLE_TIMEOUT_MS + CYCLE_SETTLE_GRACE_MS
    );
    const cycle: AutomaticCycle = { pulled: false };
    inFlight = Promise.resolve().then(async () => {
      let report: UserPreferencesSyncReport | undefined;
      try {
        if (!isCurrent()) {
          status = DaemonUserPreferencesSyncStatus.Disabled;
          report = { pulled: false, status };
          return;
        }
        // In flight from here, lock wait included, until the terminal write.
        status = DaemonUserPreferencesSyncStatus.Syncing;
        // Every leg of the cycle honours the signal, so a cancelled cycle ends
        // on the leg it reached, holding the answer that leg established, and
        // releases the lock. A race at the same deadline would win the abort
        // event first and discard that answer, so the backstop fires only
        // after the grace: it settles a cycle stalled on a leg that cannot
        // observe the signal, and the catch path still reports the answer.
        report = await waitForCloudOperation(
          withFileLock(
            `${getPullMarkerPath()}.sync.lock`,
            () => synchronize(controller.signal, cycle),
            { waitMs: CYCLE_TIMEOUT_MS, signal: controller.signal }
          ),
          backstop.signal
        );
        status = report.status;
        if (status === DaemonUserPreferencesSyncStatus.Unavailable)
          failures += 1;
        else failures = 0;
        if (!controller.signal.aborted && isCurrent())
          return cycle.reconciliation;
      } catch (error) {
        if (active) {
          status = !isCurrent()
            ? DaemonUserPreferencesSyncStatus.Disabled
            : warnIfMalformedSettings(error)
              ? DaemonUserPreferencesSyncStatus.InvalidSettings
              : DaemonUserPreferencesSyncStatus.Unavailable;
          report = { pulled: cycle.pulled, status };
          if (status === DaemonUserPreferencesSyncStatus.InvalidSettings) {
            failures = 0;
          } else {
            failures += 1;
            if (
              !controller.signal.aborted &&
              !(error instanceof FileLockTimeoutError)
            ) {
              logWarn('Automatic preference sync did not finish', {
                code: getErrorCode(error) ?? 'unknown',
              });
            }
          }
        }
      } finally {
        clearTimeout(deadline);
        clearTimeout(backstopTimer);
        controller.abort();
        cycleController = undefined;
        inFlight = undefined;
        sessionDefaults.resolve(cycle.pulled);
        if (
          active &&
          (queued || status === DaemonUserPreferencesSyncStatus.Unavailable)
        ) {
          const retryMs = Math.min(60_000, 1_000 * 2 ** Math.min(failures, 6));
          schedule(
            queued
              ? EDIT_DEBOUNCE_MS
              : Math.min(60_000, retryMs * (0.8 + Math.random() * 0.4))
          );
        }
        // Last, so a throwing listener cannot leave the cycle in flight.
        try {
          if (active && report) options.onSyncSettled?.(report);
        } finally {
          releaseIfIdle();
        }
      }
    });
    return inFlight;
  };

  const scheduleForSettingsChange = async () => {
    let raw: Record<string, unknown>;
    let settings: Settings;
    try {
      raw = await manager.readUserSettingsJsonRaw();
      settings = await manager.getResolvedSettings();
    } catch (error) {
      if (warnIfMalformedSettings(error)) {
        if (active) status = DaemonUserPreferencesSyncStatus.InvalidSettings;
        return;
      }
      logWarn(
        'Automatic preference sync will retry after a settings read failed',
        { code: getErrorCode(error) ?? 'unknown' }
      );
      schedule(EDIT_DEBOUNCE_MS);
      return;
    }
    if (!active) return;
    // A project or policy setting can withdraw or restore consent while the
    // raw projection stays the same, so a synced owner has nothing to do only
    // while its own consent holds.
    const wasConsented = consented;
    consented = shouldSyncCloudConfig(
      raw.cloudConfigSync,
      settings.general?.cloudConfigSync
    );
    if (
      !observe(raw) &&
      wasConsented &&
      consented &&
      status === DaemonUserPreferencesSyncStatus.Synced
    )
      return;
    status = consented
      ? DaemonUserPreferencesSyncStatus.Pending
      : DaemonUserPreferencesSyncStatus.Disabled;
    schedule(EDIT_DEBOUNCE_MS);
  };
  const onSettingsChanged = async () => {
    if (!active) return;
    if (inFlight) {
      queued = true;
      return;
    }
    pendingWork += 1;
    try {
      await scheduleForSettingsChange();
    } finally {
      pendingWork -= 1;
      releaseIfIdle();
    }
  };
  const onSettingsEvent = (event: SettingsChangedEvent) => {
    eventVersion += 1;
    // An unchanged raw projection can still hide a settings.local.json or
    // policy change. Never reuse the ready view across an unobserved event.
    latestState = event.userPreferencesReconciled
      ? {
          status: DaemonUserPreferencesStateStatus.Ready,
          localChanges: true,
        }
      : undefined;
    void onSettingsChanged();
  };
  manager.on('settings-changed', onSettingsEvent);
  const unsubscribeFlags = subscribeFeatureFlagChanges(() => {
    if (!getFlag(FactoryFeatureFlags.UserPreferencesSync)) {
      cycleController?.abort();
      refreshController.abort();
      refreshController = new AbortController();
    }
    schedule(0);
  });
  async function runRefresh({
    signal: deadline,
    expiresAt,
    ...params
  }: Parameters<
    UserPreferencesSyncOwner['refresh']
  >[0]): Promise<DaemonGetUserPreferencesStateResult> {
    const signal = AbortSignal.any([deadline, refreshController.signal]);
    // Capture only a cycle that overlaps this request, never an older cached
    // success. A failed cycle supplies no evidence and the refresh pulls anew.
    const reconciliation = inFlight
      ? await waitForCloudOperation(inFlight, signal)
      : undefined;
    let premHost: string | undefined;
    const current = () =>
      isCurrent() &&
      params.isCurrent() &&
      !signal.aborted &&
      getCachedPremBaseHost() === premHost;
    // One report per refresh. The lock callback can outlive the request on
    // a leg that cannot observe the signal (the pull's history-lock
    // release), so whichever of the callback and the request's deadline
    // settles first reports the answer already recorded, and the other
    // neither reports again nor writes a status a later attempt may own.
    const attempt = { answered: false, reported: false };
    const reportOnce = (report: UserPreferencesSyncReport) => {
      attempt.reported = true;
      options.onSyncSettled?.(report);
    };
    // The same lock covers the full automatic GET -> PUT cycle. Its
    // callback cannot start until an earlier GET and any publication settle.
    // Reuse that work only after validating this request's own scope.
    return await waitForCloudOperation(
      withFileLock(
        `${getPullMarkerPath()}.sync.lock`,
        async (): Promise<DaemonGetUserPreferencesStateResult> => {
          if (!active || !params.isCurrent() || signal.aborted) {
            throw new MetaError('Preference refresh was superseded');
          }
          if (!isCurrent()) {
            return { status: DaemonUserPreferencesStateStatus.Disabled };
          }
          const access = { ...params, isCurrent: current };
          const principal = await waitForCloudOperation(
            getUserPreferencesPrincipal(access.runtimeAuthConfig),
            signal
          );
          if (
            principal?.userId !== params.principal.userId ||
            principal.orgId !== params.principal.orgId
          ) {
            return {
              status: DaemonUserPreferencesStateStatus.Unauthenticated,
            };
          }
          premHost = getCachedPremBaseHost();
          await waitForCloudOperation(
            params.settingsManager.waitForOrgSettingsHydration(),
            signal
          );
          params.settingsManager.invalidateResolvedCache();
          const settings = await waitForCloudOperation(
            params.settingsManager.getResolvedSettings(),
            signal
          );
          const matchesReconciliation = async () => {
            const raw = await waitForCloudOperation(
              params.settingsManager.readUserSettingsJsonRaw(),
              signal
            );
            return (
              reconciliation?.eventVersion === eventVersion &&
              shouldSyncCloudConfig(
                raw.cloudConfigSync,
                settings.general?.cloudConfigSync
              ) &&
              isDeepStrictEqual(
                readPullRelevantSettings(raw),
                reconciliation.settings
              )
            );
          };
          if (
            reconciliation &&
            reconciliation.principal.userId === principal.userId &&
            reconciliation.principal.orgId === principal.orgId &&
            reconciliation.premHost === premHost &&
            params.settingsManager.isOrgPolicyAuthoritative() &&
            (await matchesReconciliation())
          ) {
            // RPCs use a distinct manager for the launch folder. Re-read its
            // consent, identity and persisted conflicts, not the automatic
            // owner's cached resolved state.
            const state = await waitForCloudOperation(
              getUserPreferencesState(access),
              signal
            );
            if (!current())
              throw new MetaError('Preference refresh was superseded');
            // The state read takes its own raw snapshot, and watcher events
            // lag edits (including the joined cycle's own write). Reuse the
            // verdict only when the file still matches afterwards; any change
            // in between gets the fresh pull below, which can see a conflict
            // the joined cycle could not.
            if (await matchesReconciliation()) return state;
            if (!current())
              throw new MetaError('Preference refresh was superseded');
          }
          latestState = undefined;
          const result = await pull({
            access,
            settings,
            signal,
            onAnswered: () => {
              attempt.answered = true;
            },
          });
          // SettingsService learns of the pull only through onSyncSettled,
          // so every exit after the pull reports it while the owner is
          // current, including a request that lost its deadline during the
          // GET. The one exception, on the success and the error path
          // alike: a Disabled answer for another folder says nothing about
          // the owner's cwd, so it neither reports nor writes the status.
          try {
            if (!current())
              throw new MetaError('Preference refresh was superseded');
            await settlePull(result, params.settingsManager, signal);
            if (!current())
              throw new MetaError('Preference refresh was superseded');
            const stateVersion = eventVersion;
            let state: DaemonGetUserPreferencesStateResult;
            switch (result.outcome) {
              case CloudUserPreferencesPullOutcome.Disabled:
                state = { status: DaemonUserPreferencesStateStatus.Disabled };
                break;
              case CloudUserPreferencesPullOutcome.Unauthenticated:
                state = {
                  status: DaemonUserPreferencesStateStatus.Unauthenticated,
                };
                break;
              case CloudUserPreferencesPullOutcome.Failed:
              case CloudUserPreferencesPullOutcome.PolicyUnavailable:
                state = { status: DaemonUserPreferencesStateStatus.Failed };
                break;
              case CloudUserPreferencesPullOutcome.InvalidSettings:
                state = {
                  status: DaemonUserPreferencesStateStatus.InvalidSettings,
                };
                break;
              default:
                state = await waitForCloudOperation(
                  getUserPreferencesState(access),
                  signal
                );
            }
            if (!current())
              throw new MetaError('Preference refresh was superseded');
            // A malformed file is settled as found; a further read of it
            // could only fail, and a transient failure there must not
            // replace that verdict.
            if (
              state.status !== DaemonUserPreferencesStateStatus.InvalidSettings
            ) {
              observe(
                await waitForCloudOperation(
                  params.settingsManager.readUserSettingsJsonRaw(),
                  signal
                )
              );
              if (!current())
                throw new MetaError('Preference refresh was superseded');
            }
            // A local edit that landed during the state read owns the
            // owner's status from here: its handler reads the status to
            // decide whether to schedule the push, and a stale Synced would
            // strand the edit. The attempt above still finished and is
            // reported with the status it settled at; the caller re-reads.
            const superseded = stateVersion !== eventVersion;
            if (
              state.status !== DaemonUserPreferencesStateStatus.Disabled ||
              params.settingsManager === manager
            ) {
              const settledStatus = syncStatusForState(state);
              if (!superseded) status = settledStatus;
              reportOnce(reportForPull(result, settledStatus));
            }
            if (superseded) {
              return { status: DaemonUserPreferencesStateStatus.Failed };
            }
            // Folder consent is not interchangeable with the owner's cwd.
            if (params.settingsManager === manager) {
              activePrincipal = params.principal;
              activePremHost = getCachedPremBaseHost();
              latestState = state;
            }
            return state;
          } catch (error) {
            if (
              !attempt.reported &&
              active &&
              isCurrent() &&
              (result.outcome !== CloudUserPreferencesPullOutcome.Disabled ||
                params.settingsManager === manager)
            ) {
              // A malformed file found after the pull outranks whatever the
              // unanswered pull fixed: it stays so until the user edits it.
              const report: UserPreferencesSyncReport =
                isInvalidSettingsFileError(error)
                  ? {
                      pulled: result.answered,
                      status: DaemonUserPreferencesSyncStatus.InvalidSettings,
                    }
                  : reportForPull(
                      result,
                      DaemonUserPreferencesSyncStatus.Unavailable
                    );
              status = report.status;
              reportOnce(report);
            }
            throw error;
          }
        },
        { waitMs: Math.max(0, expiresAt - Date.now()), signal }
      ),
      signal
    ).catch((error: unknown) => {
      // An answered pull is never a Disabled answer, so the folder
      // exception above cannot apply here.
      if (!attempt.reported && attempt.answered && active && isCurrent()) {
        status = DaemonUserPreferencesSyncStatus.Unavailable;
        reportOnce({ pulled: true, status });
      }
      throw error;
    });
  }
  const handle: UserPreferencesSyncOwner = {
    bind,
    getStatus: () => status,
    getRevision: () => revision,
    getState: (principal) =>
      isCurrent() &&
      options.getComputerIdentity === undefined &&
      manager.isOrgPolicyAuthoritative() &&
      (status === DaemonUserPreferencesSyncStatus.Syncing ||
        status === DaemonUserPreferencesSyncStatus.Synced ||
        status === DaemonUserPreferencesSyncStatus.Pending ||
        status === DaemonUserPreferencesSyncStatus.Unavailable ||
        status === DaemonUserPreferencesSyncStatus.TooLarge) &&
      activePremHost === getCachedPremBaseHost() &&
      activePrincipal?.userId === principal.userId &&
      activePrincipal.orgId === principal.orgId &&
      latestState?.status === DaemonUserPreferencesStateStatus.Ready
        ? latestState
        : undefined,
    requestSync: async () => {
      await run();
    },
    waitForSessionDefaults: () => sessionDefaults.promise,
    waitForIdle: () => {
      const idle = new Promise<void>((resolve) => {
        idleWaiters.push(resolve);
      });
      releaseIfIdle();
      return idle;
    },
    refresh: async (params) => {
      pendingWork += 1;
      try {
        return await runRefresh(params);
      } finally {
        pendingWork -= 1;
        releaseIfIdle();
      }
    },
    stop: () => {
      if (!active) return;
      active = false;
      clearTimeout(timer);
      timer = undefined;
      cycleController?.abort();
      refreshController.abort();
      sessionDefaults.resolve(false);
      manager.off('settings-changed', onSettingsEvent);
      unsubscribeFlags();
      if (owners.get(manager) === handle) owners.delete(manager);
      releaseIfIdle();
    },
  };
  owners.set(manager, handle);
  for (const ready of ownerWaiters.get(manager) ?? []) ready(handle);
  ownerWaiters.delete(manager);
  void run();
  return handle;
}
