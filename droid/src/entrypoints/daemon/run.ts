/**
 * Self-contained entrypoint for `droid daemon`.
 *
 * Owns its entire bootstrap lifecycle. Includes daemon-specific timeout
 * wrappers and progress logging for Electron-launched daemons.
 * Excluded from original: ink/React, kitty protocol, search cache warm,
 * tool manager (daemon spawns child processes that load their own).
 */
import '@/utils/patch-console';
import '@/embed-native-libs';

/* eslint-disable import/order */
import { getAuthToken, TokenSourceType } from '@factory/runtime/auth';
import {
  configureSessionIndexHost,
  flushSessionIndex,
  refreshSessionIndexInBackground,
} from '@factory/runtime/session-index';
import { startCatalogPreparation } from '@/entrypoints/bootstrap/startupBootstrap';
import {
  daemonBootstrapProgress,
  failDaemonHostOnStderrError,
} from '@/entrypoints/daemon/bootstrapProgress';
import {
  DAEMON_BOOTSTRAP_TIMEOUT_MS,
  DAEMON_IPC_DISCONNECTED_ERROR_CODE,
} from '@/entrypoints/daemon/constants';
import { DaemonListenMode } from '@/entrypoints/daemon/enums';
import { resolveRipgrepPath } from '@/entrypoints/session-index-refresh/command';
import { embeddedSqliteLibraryPath } from '@/utils/sqliteEmbedded';

/* eslint-disable import/order */
import {
  CliTelemetryClient,
  setFactoryTierProvider,
  setMissionIdProvider,
  setMissionV2IdentityProvider,
} from '@/utils/cliTelemetryClient';

import { CommanderError } from 'commander';
import { DAEMON_EXIT_UPDATED } from '@factory/droid-sdk-core/protocol/daemon';
import { FACTORY_PROTOCOL_VERSION } from '@factory/droid-sdk-core/protocol/droid/schemas/constants';
import {
  CredentialRefusalReason,
  isProtocolVersionAtLeast,
} from '@factory/droid-sdk-core/protocol/shared';
import { captureAndStripSystemdEnv } from '@factory/environment';
import { logException, logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { StartupPhase } from '@factory/logging/tracing/startup';
import { sanitizeDiagnosticText } from '@factory/runtime/diagnostics';
import {
  isRequiredRuntimeSettingsOverlayError,
  SettingsManager,
  startPeriodicConnectedModelProvidersRefresh,
  syncConnectedModelProviders,
} from '@factory/runtime/settings';
import { assertNever, isDiskFullErrno } from '@factory/utils/errors';

import { initCustomerTelemetry } from '@/feature-flags/service';
import { ApiKeyValidationFailureReason } from '@/commands/enums';
import { failCurrentInProcessAgent } from '@/runtime/agent/AgentRuntimeScope';
import { initChangelog } from '@/services/ChangelogService';
import { initSentry } from '@/sentry.config';
import { getSessionService } from '@/services/SessionService';
import { dispatchOrphanedExitSpools } from '@/services/exitCourier/ExitSpool';
import { clearRuntimeSettingsStartupFailure } from '@/services/diagnostics/RuntimeSettingsFailureStore';
import { settingsService } from '@/services/SettingsService';
import {
  describeUpdateRun,
  isPublishedRelease,
} from '@/services/update/status';
import { exitWithCode } from '@/utils/exitWithCode';
import { ShutdownReason } from '@/utils/enums';
import { formatStartupError } from '@/utils/format';

import {
  daemonInstallsScmCredentials,
  getCliVersion,
  getRuntimeSettingsPathFromEnv,
  isDebugStackOutputEnabled,
  resolveForcedBlockingUpdateOverride,
} from '@/environment';
import { runRuntimeSettingsStartupPhase } from '@/utils/runtimeSettingsBootstrap';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import {
  getShutdownCoordinator,
  initShutdownCoordinator,
} from '@/utils/shutdownCoordinator';
import { withBootstrapTimeout } from '@/utils/bootstrapTimeout';
import { writeCriticalErrorBreadcrumb } from '@/utils/criticalErrorBreadcrumb';
import { isBrokenTerminalWriteError } from '@/utils/terminalWriteErrors';
import { initI18n } from '@/i18n';

import {
  initializeStartupTelemetry,
  markStartupFailed,
  recordStartupMilestone,
  runBlockingStartupPhase,
} from '@/utils/startupLatency';
import { loadCliDotenv } from '@/utils/cliDotenv';

// ---------------------------------------------------------------------------
// Bootstrap + Run
// ---------------------------------------------------------------------------

import type {
  CatalogPreparation,
  StartupBootstrap,
} from '@/entrypoints/bootstrap/types';
import type {
  loadDaemonShellEnvironment,
  runDaemonAction,
} from '@/entrypoints/daemon/handler';
import type {
  DaemonHostIdentityStartup,
  DaemonOptions,
} from '@/entrypoints/daemon/types';
import type { UpdateReport, UpdateRunSnapshot } from '@/services/update/types';

loadCliDotenv();
/* eslint-enable import/order */

// Capture the systemd-injected vars (NOTIFY_SOCKET, WATCHDOG_*, LISTEN_*,
// INVOCATION_ID) into a private holder, then strip them from process.env before
// the daemon spawns anything. Every child (exec workers, terminals, git/gh,
// dashboards, auto-update) then inherits an env without these vars, so none can
// signal the host systemd on the daemon's behalf. The daemon's own
// sd_notify sender reads the captured NOTIFY_SOCKET. This is the
// sd_notify(unset_environment=1) idiom applied once at boot instead of scrubbing
// the env at every spawn site.
captureAndStripSystemdEnv();

// A function reference only; the library is located when the index first
// opens. No interactive startup to protect, so the index may open at once.
configureSessionIndexHost({
  sqliteLibrary: embeddedSqliteLibraryPath,
  startupSettled: Promise.resolve(),
  // The daemon's loop serves no renderer, so it rebuilds in-process.
  requestRebuild: () => {
    void refreshSessionIndexInBackground();
  },
  resolveRipgrepPath,
  refreshesAppendedSessions: true,
});

await import('@/api/init');

setFactoryTierProvider(() => SettingsManager.getInstance().getOrgTier());

// Construct SessionService eagerly so the provider never lazily builds it from
// inside the telemetry hot path (CliTelemetryClient.getAdditionalTags), which
// could re-enter logging during construction.
const missionTagSessionService = getSessionService();
setMissionIdProvider(() => missionTagSessionService.getActiveMissionStateId());
setMissionV2IdentityProvider(() =>
  missionTagSessionService.getMissionV2Identity()
);

void initSentry().catch(() => {});

// Daemon does NOT init CLI tracing here — it re-initializes inside its action
// with the resolved machine.type.

initShutdownCoordinator();
const shutdownCoordinator = getShutdownCoordinator();
shutdownCoordinator.registerHook(
  'session-index-flush',
  () => flushSessionIndex(),
  { priority: SHUTDOWN_HOOK_PRIORITY.SessionIndex }
);
// Spools whose courier never ran or that a courier requeued wait for the next
// session, and a host that only runs the daemon may never start another kind.
void dispatchOrphanedExitSpools().catch((error: unknown) => {
  logException(error, '[daemon] Could not dispatch orphaned exit spools');
});

// ---------------------------------------------------------------------------
// Daemon-specific helpers
// ---------------------------------------------------------------------------

function withDaemonTimeout<T>(
  stepName: string,
  fn: () => Promise<T>,
  fallback?: T
): Promise<T> {
  const hasFallback = arguments.length >= 3;
  return withBootstrapTimeout(fn, {
    stepName,
    timeoutMs: DAEMON_BOOTSTRAP_TIMEOUT_MS,
    ...(hasFallback ? { fallback } : {}),
    onProgress: daemonBootstrapProgress,
  });
}

// ---------------------------------------------------------------------------
// Error handling
// ---------------------------------------------------------------------------

let isHandlingCriticalError = false;

/** The handler's daemon teardown, bound once the handler has built the daemon. */
let stopDaemon: (() => Promise<void>) | undefined;

/**
 * A start below its minimum protocol, set before its first await: its lines
 * own stderr, and a fault that ended it is the reason it gives when its check
 * did not run or finish.
 */
let refusal: { report: UpdateReport; cause?: string } | undefined;

function writeStderr(message: string): void {
  try {
    process.stderr.write(`${message}\n`);
  } catch (error) {
    // A closed pipe can throw synchronously; swallow only broken-terminal
    // writes so unrelated failures still surface.
    if (!isBrokenTerminalWriteError(error)) throw error;
  }
}

async function handleCriticalError(
  error: unknown,
  context: string
): Promise<void> {
  if (isHandlingCriticalError) {
    return shutdownCoordinator.abandonExit();
  }
  isHandlingCriticalError = true;

  const errorObj = error instanceof Error ? error : new Error(String(error));
  writeCriticalErrorBreadcrumb({
    context,
    message: formatStartupError(error),
    stack: errorObj.stack,
  });

  // Recorded before the exit request, whose trigger writes the refusal's
  // first line.
  if (refusal) refusal.cause ??= formatStartupError(error);
  else writeStderr(`Critical error: ${formatStartupError(error)}`);
  logException(errorObj, context);
  // Close the startup root as failed before the exit request: a crash before
  // readiness must export an error outcome, not a bare exit_before_ready
  // backstop close. No-op when startup already completed.
  markStartupFailed(errorObj);
  // Requested before the daemon stops: its teardown ends in exitWithCode(0),
  // which joins this exit rather than replacing its code.
  const exit = shutdownCoordinator.requestExit({
    reason: ShutdownReason.Other,
    exitCode: 1,
    error: errorObj,
  });
  void stopDaemon?.();
  await exit;
}

// The daemon's crash policy: an in-process agent's error fails only that
// agent, and a full disk or quota costs a log line, because freeing space
// clears it while a restarted daemon would only hit it again. Every other
// uncaught error is a crash.
process.on('uncaughtException', (error) => {
  if (failCurrentInProcessAgent(error)) {
    logException(error, '[daemon] Uncaught exception in an in-process agent');
    return;
  }
  if (isDiskFullErrno(error)) {
    logException(error, '[daemon] Uncaught disk-full exception; staying up');
    return;
  }
  void handleCriticalError(error, 'Uncaught exception');
});
process.on('unhandledRejection', (reason) => {
  if (failCurrentInProcessAgent(reason)) {
    logException(
      reason,
      '[daemon] Unhandled promise rejection in an in-process agent'
    );
    return;
  }
  if (isDiskFullErrno(reason)) {
    logException(reason, '[daemon] Unhandled disk-full rejection; staying up');
    return;
  }
  void handleCriticalError(reason, 'Unhandled promise rejection');
});
failDaemonHostOnStderrError((error) => {
  void handleCriticalError(error, 'stderr stream error');
});

export async function run(
  daemonOptions: DaemonOptions,
  bootstrap: StartupBootstrap
): Promise<void> {
  const { minimumProtocol } = daemonOptions;
  // Below its starter's minimum the daemon never serves; what its refusal
  // needs is bound before the first await, ahead of any exit it can take.
  refusal =
    minimumProtocol !== undefined &&
    !isProtocolVersionAtLeast(FACTORY_PROTOCOL_VERSION, minimumProtocol)
      ? { report: {} }
      : undefined;
  const report = refusal?.report;
  // Bound once the update service is imported; until then no run can exist.
  let snapshotRun: (() => UpdateRunSnapshot) | undefined;
  let said: string | undefined;
  const sayRefusal = (line: string | undefined): void => {
    if (line === undefined || line === said) return;
    writeStderr(line);
    said = line;
  };
  const refusalLine = (ended: boolean): string | undefined => {
    const sentence = describeUpdateRun(
      snapshotRun?.() ?? { retained: false },
      ended,
      refusal?.cause
    );
    return sentence === undefined
      ? undefined
      : sanitizeDiagnosticText(
          `Startup failed: droid ${getCliVersion() ?? 'unknown'} reports protocol ${FACTORY_PROTOCOL_VERSION}; the program that started it needs ${minimumProtocol} or newer. ${sentence}`
        );
  };
  // At the update phase's end and the exit's trigger, until one has a reason.
  // It never throws: the trigger calls it from inside `abort()`, where Bun
  // reports a listener's exception as a crash before the exit being
  // requested exists. Nothing is logged: a logger can be what throws.
  const beginRefusal = (): void => {
    if (report === undefined || said !== undefined) return;
    try {
      markStartupFailed('minimum protocol not met');
      sayRefusal(refusalLine(false));
    } catch {
      // Left unwritten; the conclusion says the verdict.
    }
  };
  if (report) {
    shutdownCoordinator.exitSignal.addEventListener('abort', beginRefusal);
    shutdownCoordinator.concludeExitWith({
      code: () =>
        isPublishedRelease(report.finding) ? DAEMON_EXIT_UPDATED : 1,
      // The starter shows the last line that starts like this one, so the
      // verdict is said again only when it changed.
      say: () => sayRefusal(refusalLine(true)),
    });
    // A refusing start never succeeds, so a signal begins its exit as a
    // failure, as its telemetry reports it; the conclusion then picks 1 or 75.
    shutdownCoordinator.useSignalExitCodes();
    // Its starter may never read its stderr, connected or not, so the exit
    // bounds its output wait to the termination grace, which follows the
    // exit's protected work.
    shutdownCoordinator.requestTermination();
    // A starter that leaves ends the refusal at once; a start given no
    // channel has no starter to lose.
    if (typeof process.send === 'function') {
      const starterLeft = (): void => {
        void exitWithCode(1);
      };
      // Bun opens the inherited channel when the first 'disconnect' listener
      // registers, so connectedness is read only after registering: a
      // descriptor this process never inherited then reads as disconnected
      // with no event.
      process.once('disconnect', starterLeft);
      if (process.connected === false) {
        process.removeListener('disconnect', starterLeft);
        starterLeft();
      }
    }
  }
  const exitFailedStart = async (): Promise<void> => {
    beginRefusal();
    const { finishUpdateBeforeFailedStartExit } =
      await import('@/services/update/UpdateService');
    await finishUpdateBeforeFailedStartExit(report !== undefined);
    await exitWithCode(1);
  };
  try {
    initializeStartupTelemetry({ resume: false });
    recordStartupMilestone('bootstrap_complete');

    daemonBootstrapProgress('starting bootstrap');

    await runBlockingStartupPhase(StartupPhase.I18nDefault, async () =>
      initI18n()
    );

    clearRuntimeSettingsStartupFailure();

    await runRuntimeSettingsStartupPhase({
      entrypoint: 'daemon',
      hasExplicitSettingsFlag: daemonOptions.settings !== undefined,
      runtimeSettingsPathInput:
        daemonOptions.settings ?? getRuntimeSettingsPathFromEnv(),
    });

    // Agent-browser daemon cleanup
    void (async () => {
      try {
        const { cleanupAgentBrowserDaemons } =
          await import('@/utils/agentBrowserCleanup');
        await cleanupAgentBrowserDaemons();
      } catch (error) {
        logException(error, '[daemon-startup] agent-browser cleanup failed');
      }
    })();

    // Delete binaries that earlier updates left behind
    void import('@factory/updater')
      .then(({ cleanupStalePreservedBinaries }) =>
        cleanupStalePreservedBinaries()
      )
      .catch((error) => {
        logException(
          error,
          '[daemon-startup] cleanupStalePreservedBinaries failed'
        );
      });

    const computerContext = daemonOptions.remoteAccess
      ? Promise.withResolvers<
          Parameters<
            NonNullable<DaemonHostIdentityStartup['computerContext']>['resolve']
          >[0]
        >()
      : undefined;

    // The bootstrap request the command action opened verifies the daemon's
    // own credential and streams the flags, org policy, and connector
    // catalog the owners below claim instead of each opening a request of
    // their own. Local settings reads begin now; the org load waits only for
    // that request to be in flight, then claims its answer, and dynamic
    // config joins the root's flags load. Awaited in the finally below,
    // ahead of auto-update (which needs org-level disableAutoUpdate), so it
    // is started inside an async function: a synchronous throw from the
    // kickoff becomes the settings-init failure that finally handles instead
    // of escaping ahead of the update. The no-op catch prevents an early
    // rejection from tripping unhandledRejection before that await; the real
    // error still surfaces there.
    const settingsInitPromise = (async () =>
      settingsService.initialize({
        remoteReady: bootstrap.remoteReady,
        orgPolicy: bootstrap.managedSettings,
        flagsReady: bootstrap.featureFlags,
        computerContext: computerContext?.promise,
      }))();
    settingsInitPromise.catch(() => {});

    // The flags load began with the bootstrap request; its budget runs from
    // here, not from the join below, so the daemon start waits at most that
    // long for it however long settings and updates took.
    const featureFlagsWarmup = withDaemonTimeout(
      'feature flags warmup',
      () => bootstrap.featureFlags,
      undefined
    );

    // Handler import, catalog, auth + host identity (with daemon timeouts)
    // Wrapped in try/catch/finally so auto-update still runs even if any of
    // them fails: a release that cannot load its handler or verify its auth
    // is the one the update replaces.
    let preUpdateError: unknown = null;
    let daemonHandler:
      | {
          loadDaemonShellEnvironment: typeof loadDaemonShellEnvironment;
          runDaemonAction: typeof runDaemonAction;
        }
      | undefined;
    let catalog: CatalogPreparation | undefined;
    let hostIdentityStartup: DaemonHostIdentityStartup | undefined;
    let onScmCredentialsChanged: (() => void) | undefined;
    try {
      daemonHandler = await runBlockingStartupPhase(
        StartupPhase.DaemonHandlerImport,
        () => import('@/entrypoints/daemon/handler')
      );

      // Started at the identity boundary: the catalog claims the bootstrap's
      // catalog answer once the daemon's identity is verified, alongside flag
      // and org-policy hydration instead of behind settings finalize. Its
      // abort is owned by the shutdown coordinator from this tick on, so an
      // exit requested anywhere in the bootstrap (a signal, a critical error,
      // the startup failure below) cancels it; the handler takes the same
      // handle over for its own shutdown ordering.
      catalog = startCatalogPreparation(bootstrap, { entrypoint: 'daemon' });

      try {
        CliTelemetryClient.getInstance().setAuthTokenGetter(async () => {
          const { getRuntimeAuthConfig } = await import('@/environment');
          return getAuthToken(getRuntimeAuthConfig());
        });
      } catch {
        // Best-effort: telemetry client not initialized.
      }

      // The daemon's own identity is a diagnostic, not an auth gate:
      // warn-only (never aborts) in both plain and --remote-access modes,
      // since real enforcement lives elsewhere (authenticateUser for user
      // daemons; registration + the relay handshake, fail-closed, for remote
      // access). Awaited so the warning is ordered before the rest of startup
      // instead of interleaving with (or landing after) later boot logs; the
      // identity request is bounded, so a black-holed endpoint cannot strand
      // the box. It settles after the request is in flight, so this one
      // budget also covers the credential read.
      const identity = await runBlockingStartupPhase(
        StartupPhase.ApiKeyValidation,
        () =>
          withDaemonTimeout(
            'validateApiKey',
            () => bootstrap.identity,
            undefined
          )
      );
      // Settled before any identity; rejects only when the credential store
      // itself failed, which must abort startup rather than boot unauthenticated.
      if (identity) await bootstrap.remoteReady;
      if (!identity) {
        logWarn('[daemon-startup] Identity did not settle within the budget');
      } else if (identity.status === 'unauthenticated') {
        logWarn('[daemon-startup] Invalid auth');
      } else if (identity.status === 'verified') {
        logInfo('[daemon-startup] Valid auth');
      } else if (identity.status === 'unverifiable') {
        logInfo(
          '[daemon-startup] Credential present; not verified for this deployment'
        );
      } else if (identity.status === 'unverified') {
        logInfo(
          '[daemon-startup] Credential present; no identity request issued'
        );
      } else if (identity.credential !== TokenSourceType.ApiKey) {
        logWarn('[daemon-startup] Stored session could not be verified', {
          reason: 'identity_unverified',
        });
      } else {
        const { classifyApiKeyValidationFailure } =
          await import('@/commands/authHelpers');
        const apiKeyValidationFailure = classifyApiKeyValidationFailure(
          identity.outcome
        );
        // A refusal's lines own stderr; the warning below still logs why.
        if (!refusal) writeStderr(apiKeyValidationFailure.message);

        switch (apiKeyValidationFailure.reason) {
          case CredentialRefusalReason.ApiKeyRejected:
          case CredentialRefusalReason.AccessDenied:
            // No start under this key can finish its update check, so its
            // remedy is the refusal's reason.
            if (refusal) refusal.cause ??= apiKeyValidationFailure.message;
            logWarn('[daemon-startup] FACTORY_API_KEY validation failed', {
              reason: apiKeyValidationFailure.reason,
            });
            break;
          case ApiKeyValidationFailureReason.FactoryApiUnavailable: {
            const { getApiKeyValidationLogMetadata } =
              await import('@/commands/authHelpers');
            logWarn('[daemon-startup] Factory API is not accessible', {
              reason: 'api_key_validation_unavailable',
              ...getApiKeyValidationLogMetadata(
                apiKeyValidationFailure.diagnosticContext
              ),
            });
            break;
          }
          case ApiKeyValidationFailureReason.FactoryApiValidationFailed: {
            const { getApiKeyValidationLogMetadata } =
              await import('@/commands/authHelpers');
            logWarn(
              '[daemon-startup] FACTORY_API_KEY validation was inconclusive',
              {
                reason: 'api_key_validation_failed',
                ...getApiKeyValidationLogMetadata(
                  apiKeyValidationFailure.diagnosticContext
                ),
              }
            );
            break;
          }
          default:
            assertNever(apiKeyValidationFailure);
        }
      }

      // Join only the stable local host identity. Auth-scoped registration is
      // shared with the daemon handler: plain startup never joins it, while
      // --remote-access joins the exact operation before relay setup.
      const { initializeRegisteredCliHostIdentityTelemetry } =
        await import('@/utils/initializeCliHostIdentity');
      const { localIdentity, registration } =
        await initializeRegisteredCliHostIdentityTelemetry({
          entrypoint: 'daemon-startup',
          wrapCall: (name, call) => withDaemonTimeout(name, call),
        });
      hostIdentityStartup = {
        localIdentity,
        registration,
        computerContext,
      };
    } catch (error) {
      preUpdateError = error;
      throw error;
    } finally {
      // Settings init must complete before auto-update so org-level
      // disableAutoUpdate enterprise control is available.
      const updateService = await import('@/services/update/UpdateService');
      const { runDaemonConditionalUpdateRestart } = updateService;
      if (report) snapshotRun = () => updateService.snapshotUpdateRun(report);
      const { UpdateOutcome } = await import('@factory/updater');

      // No fallback argument: with a fallback, withDaemonTimeout resolves on
      // any failure and the .catch below would never observe the error.
      let settingsInitOk = true;
      await runBlockingStartupPhase(StartupPhase.DaemonSettingsFinalize, () =>
        withDaemonTimeout('settings init', async () => {
          await settingsInitPromise;
          getSessionService().initializeAutonomyFromGlobalDefaults();
        })
      )
        .catch((error) => {
          settingsInitOk = false;
          if (isRequiredRuntimeSettingsOverlayError(error)) {
            throw error;
          }
          logException(error, '[daemon-startup] Failed to initialize settings');
        })
        .finally(() => {
          if (settingsInitOk) {
            logInfo('[daemon-startup] Settings init completed');
          } else {
            logWarn('[daemon-startup] Settings init failed');
          }
        });
      // Keeps connected account providers in user settings in step with
      // their connections; desktop also asks for this on load. A daemon runs
      // for days, so it rechecks them and their models periodically, and the
      // member's user servers (cloud) with them.
      if (settingsInitOk) {
        void syncConnectedModelProviders();
        startPeriodicConnectedModelProvidersRefresh(async () => {
          await SettingsManager.getInstance().refreshUserCloudMcpServers();
          await syncConnectedModelProviders();
        });
      }

      // Sync configured marketplaces/plugins as a best-effort background task,
      // decoupled from the settings-init timeout. The sync does network/install
      // work, so running it inside the bootstrap timeout could mark settings
      // init failed on a slow sync while the uncancelled sync kept mutating
      // plugin state. Route through the shared airgap-aware, cwd-aware pass so
      // a session created meanwhile joins this sync instead of starting a
      // duplicate one. The sync only mutates local plugin state, so the
      // refresh keeps the org policy and dynamic config the startup bootstrap
      // just delivered instead of re-pulling them.
      if (settingsInitOk) {
        const syncPlugins = async (retryBackoff: boolean): Promise<void> => {
          const { retryPluginInstallPass, startPluginInstallPass } =
            await import('@/utils/sessionCwd');
          await (retryBackoff
            ? retryPluginInstallPass()
            : startPluginInstallPass());
          try {
            // Plugin files changed, not the shared policy authorizing startup Pull.
            await settingsService.refreshFromSettingsManager({
              scope: 'local',
            });
          } catch (error) {
            logException(
              error,
              '[daemon-startup] Failed to refresh settings after plugin sync'
            );
          }
        };
        if (daemonInstallsScmCredentials()) {
          // This daemon installs its own Git credentials after it starts, so
          // a pass run now would clone private marketplaces without them and
          // stand down on the access failure. The credential sync starts the
          // pass instead, and again whenever access changes.
          onScmCredentialsChanged = () => {
            void syncPlugins(true).catch((error: unknown) => {
              logException(
                error,
                '[daemon-startup] Failed to sync plugins after SCM credentials changed'
              );
            });
          };
        } else {
          void syncPlugins(false);
        }
      }

      // Update timing is owned by the DaemonUpdate phase operation; these
      // logs carry only the outcome.
      await runBlockingStartupPhase(StartupPhase.DaemonUpdate, async () => {
        if (!report && resolveForcedBlockingUpdateOverride() === false) {
          // Droid Computers: the boot-path check could only ever stage a
          // non-blocking update, and the idle updater (onIdleUpdate) owns
          // updates there. Skip the CDN round trip entirely, unless refusing.
          logInfo('[daemon-startup] Auto-update skipped', {
            reason: 'force_blocking_update_disabled',
          });
          return;
        }
        // A blocking install found at boot (a rollback, or the forced update
        // of a managed workspace) applies and restarts before the daemon
        // serves; one that outlives the startup deadline finishes without
        // restarting the daemon that already started. An IPC daemon never
        // restarts: its replacement cannot inherit the parent's channel, so
        // this process serves the parent and its next spawn runs the
        // installed binary.
        const updateOutcome = await runDaemonConditionalUpdateRestart({
          restartBlockingUpdate: daemonOptions.listen !== DaemonListenMode.Ipc,
          report,
          runWithTimeout: (fn, fallback) =>
            withDaemonTimeout('auto-update', fn, fallback),
        }).catch((error) => {
          logException(
            error,
            '[daemon-startup] Failed to restart daemon after auto-update'
          );
          return UpdateOutcome.Error;
        });
        logInfo('[daemon-startup] Auto-update completed', {
          outcome: updateOutcome,
        });
      });

      if (preUpdateError) {
        logWarn(
          'Unexpected error before auto-update could run, but attempted auto-update anyways',
          { cause: preUpdateError },
          { skipWebTelemetry: true }
        );
      }

      // Diagnostics
      void (async () => {
        try {
          const { getDiagnosticsService } =
            await import('@/services/diagnostics/DiagnosticsService');
          const diagnosticsService = getDiagnosticsService();
          diagnosticsService.attachSettingsListener();
          await diagnosticsService.refresh();
        } catch (error) {
          logException(
            error,
            '[daemon-startup] Failed to run startup diagnostics'
          );
        }
      })();
    }

    if (report) {
      await exitFailedStart();
      return;
    }

    // The login shell inherits process.env at spawn and terminals use its
    // settled result, so it must start after settings init has applied the
    // org-managed `general.env` block (the finally above), and it starts
    // past auto-update so its own throw cannot skip the update. It stays off
    // the ready path: only the first terminal spawn joins it, and the
    // shutdown coordinator kills it if startup fails first (the handler may
    // still reject the options).
    const shellEnvironment = daemonHandler.loadDaemonShellEnvironment();

    void initCustomerTelemetry();
    // Deliberate parity deviation from the TUI (which passes the resolved
    // hideChangelog setting): headless entrypoints never paint the header,
    // so they skip the changelog fetch entirely. Hosts that only ever run
    // daemon/exec refresh the changelog disk cache on their next TUI launch.
    initChangelog(true);

    // Sandbox
    try {
      await runBlockingStartupPhase(StartupPhase.SandboxInit, async () => {
        const { createSandboxAskCallback } =
          await import('@/sandbox/SandboxPermissionPrompt');
        const { getSandboxService } = await import('@/services/SandboxService');
        const sandboxSettings = settingsService.getSettings().general?.sandbox;
        const sandboxAskCallback = createSandboxAskCallback();
        await getSandboxService().initialize(
          sandboxSettings,
          sandboxAskCallback
        );
      });
    } catch (error) {
      const sandboxSettings = settingsService.getSettings().general?.sandbox;
      if (
        sandboxSettings?.enabled &&
        sandboxSettings.mode === 'whole-process'
      ) {
        throw error;
      }
      logWarn('[daemon-startup] Failed to initialize sandbox service', {
        cause: error instanceof Error ? error.message : String(error),
      });
    }

    daemonBootstrapProgress('bootstrap complete, starting daemon');
    await featureFlagsWarmup;

    // Register the spare's shutdown hook before the handler starts; launch
    // its detached build only once a client has authenticated, so the agent
    // runtime's module evaluation and the runner build sit neither on the
    // readiness announcements nor on the first authentication.
    const { warmDaemonAgentHost, disposeDaemonAgentHosts } =
      await import('@/services/daemon/daemonAgentExecutionConfig');
    shutdownCoordinator.registerHook('daemon-spare-agent-host', () =>
      disposeDaemonAgentHosts()
    );
    if (!hostIdentityStartup) {
      throw new MetaError('Daemon host identity was not initialized');
    }
    await daemonHandler.runDaemonAction(daemonOptions, {
      hostIdentity: hostIdentityStartup,
      shellEnvironment,
      catalog,
      onFatalError: (stop) => {
        stopDaemon = stop;
      },
      onAuthenticatedConnection: () => {
        void warmDaemonAgentHost().catch((error) => {
          logWarn('[daemon-startup] Failed to warm the spare Droid host', {
            cause: error,
          });
        });
      },
      onScmCredentialsChanged,
    });
  } catch (error) {
    // A start below its minimum gives a fault as the reason its check did not
    // run or finish, in its refusal line, never a line and stack of its own.
    if (refusal) {
      refusal.cause ??= formatStartupError(error);
    } else {
      writeStderr(`Startup failed: ${formatStartupError(error)}`);
      if (
        isDebugStackOutputEnabled() &&
        error instanceof Error &&
        error.stack
      ) {
        writeStderr(error.stack);
      }
    }
    const errorObj = error instanceof Error ? error : new Error(String(error));
    logException(errorObj, 'CLI daemon startup failed');
    markStartupFailed(error);
    // The wait lands the install for the restart that follows a failed start;
    // a daemon whose parent channel was already gone has no parent left to
    // start it again.
    if (
      error instanceof CommanderError &&
      error.code === DAEMON_IPC_DISCONNECTED_ERROR_CODE
    ) {
      await exitWithCode(1);
    } else {
      await exitFailedStart();
    }
  }
}
