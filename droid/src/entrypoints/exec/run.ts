/**
 * Self-contained entrypoint for `droid exec`.
 *
 * Owns its bootstrap lifecycle from the authenticated startup bootstrap
 * (identity, flags, org policy, and connector catalog requested in parallel) that
 * the command action opened before importing this module; the owner it
 * shares with the daemon.
 * Excluded from original: ink/React, kitty protocol, search cache warm,
 * auto-update (exec has its own dedicated entrypoint).
 */
import '@/utils/patch-console';
import '@/embed-native-libs';

/* eslint-disable import/order */
import { getAuthToken } from '@factory/runtime/auth';
import {
  configureSessionIndexHost,
  flushSessionIndex,
} from '@factory/runtime/session-index';
import { waitForFeatureFlagsRefresh } from '@factory/runtime/feature-flags';
import { startCatalogPreparation } from '@/entrypoints/bootstrap/startupBootstrap';
import { embeddedSqliteLibraryPath } from '@/utils/sqliteEmbedded';

/* eslint-disable import/order */
import {
  CliTelemetryClient,
  setFactoryTierProvider,
  setMissionIdProvider,
  setMissionV2IdentityProvider,
} from '@/utils/cliTelemetryClient';

import chalk from 'chalk';

import {
  ExecInputFormat as InputFormat,
  ExecOutputFormat as OutputFormat,
  JsonRpcErrorCode,
} from '@factory/droid-sdk-core/protocol/shared';
import { logException, logInfo, logWarn } from '@factory/logging';
import { AuthenticationError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { StartupPhase } from '@factory/logging/tracing/startup';
import {
  ExecProviderDiscoveryStatus,
  isRequiredRuntimeSettingsOverlayError,
  SettingsManager as RuntimeSettingsManager,
  startPeriodicConnectedModelProvidersRefresh,
  syncConnectedModelProviderAvailableModelsForExec,
  syncConnectedModelProvidersForExec,
} from '@factory/runtime/settings';
import { isDiskFullErrno } from '@factory/utils/errors/errorCode';
import { isTimeoutError, withTimeout } from '@factory/utils/function';
import { startExecMcpInitialization } from '@/entrypoints/exec/mcpStartup';
import {
  resolveRipgrepPath,
  spawnSessionIndexRefresh,
} from '@/entrypoints/session-index-refresh/command';
import {
  getInheritedAppendSystemPrompt,
  getMcpBlockingLoadTimeoutMs,
  getRuntimeSettingsPathFromEnv,
  isDebugStackOutputEnabled,
  setAppendSystemPromptForChildren,
  suppressAutomaticSettingsWrites,
} from '@/environment';

import { initCustomerTelemetry } from '@/feature-flags/service';
import { failCurrentInProcessAgent } from '@/runtime/agent/AgentRuntimeScope';
import { requestConnectedModelProviders } from '@/llm-proxy/utils';
import { initChangelog } from '@/services/ChangelogService';
import { abortActiveModelInit, initModel } from '@/services/modelInit';
import { initSentry } from '@/sentry.config';
import { getSessionService } from '@/services/SessionService';
import { dispatchOrphanedExitSpools } from '@/services/exitCourier/ExitSpool';
import { clearRuntimeSettingsStartupFailure } from '@/services/diagnostics/RuntimeSettingsFailureStore';
import { settingsService } from '@/services/SettingsService';
import { disableColorsForNonTtyOutput } from '@/utils/command-wrapper';
import { formatStartupError } from '@/utils/format';
import { exitWithCode } from '@/utils/exitWithCode';
import { ShutdownReason } from '@/utils/enums';
import { resolveAppendSystemPromptText } from '@/utils/appendSystemPromptArgs';
import { runRuntimeSettingsStartupPhase } from '@/utils/runtimeSettingsBootstrap';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import {
  getShutdownCoordinator,
  initShutdownCoordinator,
} from '@/utils/shutdownCoordinator';
import {
  isBrokenPipeWriteError,
  isBrokenTerminalWriteError,
} from '@/utils/terminalWriteErrors';
import { resolveActiveSessionModel } from '@/utils/modelResolution';
import { initI18n } from '@/i18n';
import { credentialRefusalMessage } from '@/i18n/authMessages';
import { credentialRefusalReason } from '@/commands/authHelpers';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import { createSandboxAskCallback } from '@/sandbox/SandboxPermissionPrompt';
import { getSandboxService } from '@/services/SandboxService';
import {
  initializeStartupTelemetry,
  markStartupFailed,
  recordStartupMilestone,
  runBlockingStartupPhase,
  withStartupLatency,
} from '@/utils/startupLatency';
import { runWithExecProfiler } from '@/profiling/CliProfilerService';
import { loadCliDotenv } from '@/utils/cliDotenv';

// ---------------------------------------------------------------------------
// Bootstrap + Run
// ---------------------------------------------------------------------------

import type { StartupBootstrap } from '@/entrypoints/bootstrap/types';
import type { ExecCommandOptions } from '@/commands/types';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';
import type { CredentialRefusalErrorData } from '@factory/droid-sdk-core/protocol/shared';

const HOST_IDENTITY_REGISTRATION_DRAIN_TIMEOUT_MS = 1_000;
const CONNECTOR_CATALOG_STARTUP_WAIT_MS = 2_500;
const CONNECTED_PROVIDERS_STARTUP_WAIT_MS = 1_500;

loadCliDotenv();
/* eslint-enable import/order */

/**
 * Whether this process serves an ACP client, which lists sessions; set by
 * `run` from the parsed options, before anything opens the index.
 */
let servesSessionList = false;
// A function reference only; the library is located when the index first
// opens. No interactive startup to protect, so the index may open at once.
configureSessionIndexHost({
  sqliteLibrary: embeddedSqliteLibraryPath,
  startupSettled: Promise.resolve(),
  // An ACP client lists sessions from the index alone once the listing gate
  // is on, and an editor may be the only thing on the host that ever lists,
  // so ACP starts the detached rebuild the TUI would. Nothing else an exec
  // runs lists sessions: whatever lists next asks for the rebuild when it
  // opens the file, and a detached rebuild per exec, and per worker the TUI
  // and daemon host, would only race the processes that read the index.
  requestRebuild: () => {
    if (servesSessionList) spawnSessionIndexRefresh();
  },
  resolveRipgrepPath,
  refreshesAppendedSessions: true,
});

await import('@/api/init');

try {
  const { SettingsManager } = await import('@factory/runtime/settings');
  setFactoryTierProvider(() => SettingsManager.getInstance().getOrgTier());
} catch {
  // Best-effort
}

// Construct SessionService eagerly so the provider never lazily builds it from
// inside the telemetry hot path (CliTelemetryClient.getAdditionalTags), which
// could re-enter logging during construction.
const missionTagSessionService = getSessionService();
setMissionIdProvider(() => missionTagSessionService.getActiveMissionStateId());
setMissionV2IdentityProvider(() =>
  missionTagSessionService.getMissionV2Identity()
);

void initSentry().catch(() => {});

const [{ initCliTracing }, { classifyCliClientSurface }] = await Promise.all([
  import('@/telemetry/system/initCliTracing'),
  import('@/telemetry/system/cliClientSurface'),
]);
await runBlockingStartupPhase(StartupPhase.TracingInit, () =>
  initCliTracing({ clientSurface: classifyCliClientSurface() })
);

initShutdownCoordinator();
const shutdownCoordinator = getShutdownCoordinator();
shutdownCoordinator.registerHook('active-model-init', () => {
  abortActiveModelInit();
  return Promise.resolve();
});
shutdownCoordinator.registerHook(
  'session-index-flush',
  () => flushSessionIndex(),
  { priority: SHUTDOWN_HOOK_PRIORITY.SessionIndex }
);
// Spools whose courier never ran or that a courier requeued wait for the next
// session, and a host that only runs exec may never start another kind.
void dispatchOrphanedExitSpools().catch((error: unknown) => {
  logException(error, '[exec] Could not dispatch orphaned exit spools');
});

let isHandlingCriticalError = false;

function writeStderr(message: string): void {
  process.stderr.write(`${message}\n`);
}

async function handleCriticalError(
  error: unknown,
  context: string
): Promise<void> {
  // A successful shutdown can race a late write from a drained background
  // task on Windows. Success was already chosen, so keep it instead of
  // promoting that disconnect to a crash; the chosen result may still be
  // queued behind a slow reader, so the exit goes through the draining path.
  if (process.exitCode === 0 && isBrokenPipeWriteError(error)) {
    await shutdownCoordinator.requestExit({
      reason: ShutdownReason.Other,
      exitCode: 0,
    });
    return;
  }
  if (isHandlingCriticalError) {
    process.exit(1);
  }
  isHandlingCriticalError = true;

  const errorObj = error instanceof Error ? error : new Error(String(error));
  writeStderr(`Critical error: ${formatStartupError(error)}`);
  logException(errorObj, context);
  // Close the startup root as failed before the exit request: a crash before
  // readiness must export an error outcome, not a bare exit_before_ready
  // backstop close. No-op when startup already completed.
  markStartupFailed(errorObj);
  await shutdownCoordinator.requestExit({
    reason: ShutdownReason.Other,
    exitCode: 1,
    error: errorObj,
  });
}

process.on('uncaughtException', (error) => {
  if (failCurrentInProcessAgent(error)) {
    logException(error, '[exec] Uncaught exception in an in-process agent');
    return;
  }
  void handleCriticalError(error, 'Uncaught exception');
});
process.on('unhandledRejection', (reason) => {
  if (failCurrentInProcessAgent(reason)) {
    logException(
      reason,
      '[exec] Unhandled promise rejection in an in-process agent'
    );
    return;
  }
  void handleCriticalError(reason, 'Unhandled promise rejection');
});

/**
 * A reader that went away ends the run quietly, unless the run already chose
 * to fail: whoever chose that still has it to report, and ends the run.
 */
function exitOnBrokenTerminal(): void {
  if (process.exitCode) return;
  void shutdownCoordinator.requestExit({
    reason: ShutdownReason.Other,
    exitCode: 0,
  });
}

process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (isBrokenTerminalWriteError(err)) {
    exitOnBrokenTerminal();
    return;
  }
  void handleCriticalError(err, 'process.stdout error');
});
process.stderr.on('error', (err: NodeJS.ErrnoException) => {
  // A full disk under a redirected stderr costs only the lost line; stdout
  // carries the result, so it gets no such pass.
  if (isDiskFullErrno(err)) return;
  if (isBrokenTerminalWriteError(err)) {
    exitOnBrokenTerminal();
    return;
  }
  process.exit(1);
});

export async function run(
  execPrompt: string | undefined,
  execOptions: Omit<ExecCommandOptions, 'tag'> & { tag?: string[] },
  bootstrap: StartupBootstrap
): Promise<void> {
  servesSessionList =
    execOptions.outputFormat === OutputFormat.Acp ||
    execOptions.outputFormat === OutputFormat.AcpDaemon;
  // A run with no input format that does not serve ACP takes one prompt and
  // exits, so its caller can only tell an interrupted run from a finished one
  // by the exit code. Chosen before the first await: the signal handlers are
  // installed when this module loads.
  if (execOptions.inputFormat === undefined && !servesSessionList) {
    shutdownCoordinator.useSignalExitCodes();
  }
  const servesProtocol =
    execOptions.outputFormat === OutputFormat.StreamJsonrpc ||
    execOptions.outputFormat === OutputFormat.Acp ||
    execOptions.outputFormat === OutputFormat.AcpDaemon ||
    execOptions.inputFormat === InputFormat.StreamJsonrpc;
  try {
    // `droid exec` (all served modes: one-shot, stream-jsonrpc, acp,
    // acp-daemon) must never mutate ~/.factory/settings.json as a side
    // effect of run configuration. Suppress automatic writes before settings
    // init so even the startup cloud session-defaults pull cannot write
    // settings.json, and never restore: the suppression is process-lifetime.
    // The external prohibition is captured inside the call, so explicit user
    // intent (Allow-always sandbox grants) still persists — the TUI hosts
    // every turn in a `droid exec --input-format` child, and grants answered
    // through it must reach settings.json. renderlessExecRunner's per-run
    // suppression stays as defense for non-exec-entrypoint callers.
    suppressAutomaticSettingsWrites();
    // Before the credential warmup below snapshots process.env; see
    // bootstrapOwnsWarmup.
    disableColorsForNonTtyOutput();

    initializeStartupTelemetry({
      resume: Boolean(execOptions.sessionId ?? execOptions.fork),
    });
    recordStartupMilestone('bootstrap_complete');

    await runBlockingStartupPhase(StartupPhase.I18nDefault, async () =>
      initI18n()
    );

    // Resolve --settings and --append-system-prompt from already-parsed options
    clearRuntimeSettingsStartupFailure();

    const appendSystemPromptText =
      (await runBlockingStartupPhase(StartupPhase.AppendSystemPrompt, () =>
        resolveAppendSystemPromptText({
          appendSystemPrompt: execOptions.appendSystemPrompt ?? null,
          appendSystemPromptFile: execOptions.appendSystemPromptFile ?? null,
        })
      )) ??
      getInheritedAppendSystemPrompt() ??
      null;
    if (appendSystemPromptText) {
      setAppendSystemPromptForChildren(appendSystemPromptText);
      getExecRuntimeConfig().setAppendSystemPrompt(appendSystemPromptText);
    }

    await runRuntimeSettingsStartupPhase({
      entrypoint: 'exec',
      hasExplicitSettingsFlag: execOptions.settings !== undefined,
      runtimeSettingsPathInput:
        execOptions.settings ?? getRuntimeSettingsPathFromEnv(),
    });

    // Agent-browser daemon cleanup
    void (async () => {
      try {
        const { cleanupAgentBrowserDaemons } =
          await import('@/utils/agentBrowserCleanup');
        await cleanupAgentBrowserDaemons();
      } catch (error) {
        logException(error, '[exec-startup] agent-browser cleanup failed');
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
          '[exec-startup] cleanupStalePreservedBinaries failed'
        );
      });

    CliTelemetryClient.getInstance().setAuthTokenGetter(async () => {
      const { getRuntimeAuthConfig } = await import('@/environment');
      return getAuthToken(getRuntimeAuthConfig());
    });

    // The bootstrap request the command action opened verifies this
    // process's own credential and streams the flags, org policy, and
    // connector catalog the owners below claim instead of each opening a
    // request of their own. It is the first identity populate in the
    // process, so everything that resolves identity (host registration, the
    // catalog scope) starts behind `remoteReady`.
    //
    // Local reads begin now; the org load waits only for the bootstrap
    // request to be in flight, then claims its answer, and dynamic config
    // joins the root's flags load. Joined below, after identity. The no-op
    // catch prevents an early rejection from tripping unhandledRejection
    // before that join; the real error still surfaces there.
    const settingsInitialized = settingsService.initialize({
      remoteReady: bootstrap.remoteReady,
      orgPolicy: bootstrap.managedSettings,
      flagsReady: bootstrap.featureFlags,
    });
    settingsInitialized.catch(() => {});

    // Discovery needs the verified identity, not a session or flags: the
    // preparation claims the bootstrap's catalog answer alongside flag and
    // org-policy hydration, and skips itself when unauthenticated or
    // airgapped. Joined before execution readiness below.
    const catalog = startCatalogPreparation(bootstrap, { entrypoint: 'exec' });

    // A credential Factory refused ends a non-ACP run below; otherwise this
    // process's own identity is a diagnostic here, and the handler owns its
    // user-facing auth errors.
    const identity = await runBlockingStartupPhase(
      StartupPhase.ApiKeyValidation,
      () => bootstrap.identity
    );
    // Settled before the identity; rejects only when the credential store
    // itself failed, which must abort startup rather than run unauthenticated.
    await bootstrap.remoteReady;
    if (identity.status === 'unauthenticated') {
      logWarn('[exec-startup] Invalid auth');
    } else if (identity.status === 'verified') {
      logInfo('[exec-startup] Valid auth');
    } else if (identity.status === 'unverifiable') {
      logInfo(
        '[exec-startup] Credential present; not verified for this deployment'
      );
    } else if (identity.status === 'unverified') {
      logInfo('[exec-startup] Credential present; no identity request issued');
    } else {
      logWarn('[exec-startup] Credential could not be verified', {
        reason: 'identity_unverified',
        ...('statusCode' in identity.outcome
          ? { statusCode: identity.outcome.statusCode }
          : { cause: identity.outcome.cause }),
      });
    }

    // Commander already parsed the flags in index.ts. They are validated once,
    // here, before anything acts on them, the credential refusal below
    // included: an invocation that was always going to be rejected opens no
    // wire, spawns no server and creates no worktree (its cleanup preserves
    // the branch). The imports are deferred to keep the tool registry and
    // model catalog off the run module's import graph.
    const { collectTags } = await import('@/entrypoints/exec/parseTagFlag');
    const { normalizeToolSelectionOptions } =
      await import('@/commands/resolveToolSelection');
    const {
      assertValidOptions,
      assertNoPromptInStreamingInput,
      resolveModelOptions,
    } = await import('@/entrypoints/exec/assertValidOptions');
    const options = normalizeToolSelectionOptions({
      ...execOptions,
      tag: (execOptions.tag ?? []).reduce<SessionTag[]>(
        (acc, raw) => collectTags(raw, acc),
        []
      ),
    });
    // `--workstream` is admitted by a gate, read once flags have committed
    // rather than from a disk snapshot still being refreshed.
    if (options.workstream) {
      await bootstrap.featureFlags;
      await waitForFeatureFlagsRefresh();
    }
    // A rejected invocation is the user's input: it is reported as its own
    // message and no exception is logged. The startup still ended without
    // reaching ready, so its trace closes as failed rather than being left
    // to the shutdown backstop.
    const rejectInvocation = async (error: unknown): Promise<void> => {
      writeStderr(chalk.red(formatStartupError(error)));
      markStartupFailed(error);
      await exitWithCode(1);
    };
    try {
      await assertValidOptions(options);
      assertNoPromptInStreamingInput(execPrompt, options);
    } catch (error) {
      await rejectInvocation(error);
      return;
    }

    // The ACP host process does not exit here: exiting cannot give an ACP
    // client the protocol's auth-required error. Of its sessions, only one
    // it runs in a worker process is refused, when that worker starts; one
    // it hosts in-process has no exec start. `--list-tools` starts no session
    // either: the handler prints the catalog and returns.
    const reason =
      identity.status === 'rejected' &&
      !servesSessionList &&
      !execOptions.listTools &&
      'statusCode' in identity.outcome
        ? credentialRefusalReason(
            identity.credential,
            identity.outcome.statusCode
          )
        : undefined;
    if (reason) {
      // A reader with no catalog of its own shows the refusal as sent, so it
      // is written in the user's language: the one saved in the user's
      // settings, then the locale environment. Settings are not loaded yet.
      const { initI18nFromLocalSettings } =
        await import('@/i18n/localeDetection');
      await initI18nFromLocalSettings();
      const refusal = credentialRefusalMessage(reason);
      const error = new AuthenticationError(refusal);
      markStartupFailed(error);
      // Published before the refusal is written: a client that reads only
      // stdout may have closed stderr, and that failed write must not end
      // the run before its first request is answered.
      shutdownCoordinator.publishExitCode(1);
      // Print the refusal as a failed run in the run's output format, so a
      // caller that parses stdout (json, stream-json) reads it there. One-shot
      // stream-jsonrpc has no frame for a run that never started, so it gets
      // only the stderr line, as every other startup failure does. The
      // printer reads the structured formats' `auth_error` code off the error.
      const { printErrorOutput } =
        await import('@/exec/streamJsonEventHelpers');
      printErrorOutput(
        execOptions.outputFormat,
        '',
        Date.now(),
        error,
        refusal
      );
      if (execOptions.inputFormat === InputFormat.StreamJsonrpc) {
        const { refuseFirstRequest } = await import('@/exec/wire/StdioWire');
        await refuseFirstRequest({
          code: JsonRpcErrorCode.AUTHENTICATION_ERROR,
          // `message` is for a reader with no catalog of its own; `reason`
          // is what a client with one renders from.
          message: refusal,
          data: { reason } satisfies CredentialRefusalErrorData,
        });
      }
      await exitWithCode(1);
      return;
    }

    // Join only the stable local host identity. Auth-scoped registration may
    // require the identity, so the shared helper resolves it in the background
    // (attaching to the bootstrap's populate) and its provider exposes
    // computerId as soon as it arrives; exec keeps only its drain specifics.
    const { initializeRegisteredCliHostIdentityTelemetry } =
      await import('@/utils/initializeCliHostIdentity');
    const { registrationSettled: hostIdentityRegistrationSettled } =
      await initializeRegisteredCliHostIdentityTelemetry({
        entrypoint: 'exec-startup',
      });
    shutdownCoordinator.registerHook(
      'exec-host-registration',
      async () => {
        try {
          await withTimeout(
            hostIdentityRegistrationSettled,
            HOST_IDENTITY_REGISTRATION_DRAIN_TIMEOUT_MS
          );
        } catch (error) {
          if (!isTimeoutError(error)) throw error;
          logWarn('[exec-shutdown] Host registration drain timed out', {
            timeout: HOST_IDENTITY_REGISTRATION_DRAIN_TIMEOUT_MS,
          });
        }
      },
      { timeoutMs: HOST_IDENTITY_REGISTRATION_DRAIN_TIMEOUT_MS }
    );

    // Settings init (no auto-update for exec)
    await (async () => {
      await settingsInitialized;
      const availableModelsSource = async (signal: AbortSignal) =>
        await requestConnectedModelProviders({
          signal,
          useCachedFlags: true,
          includeAvailableModels: true,
        });
      const refreshAvailableModels = async (bypassCache: boolean) => {
        if (
          await syncConnectedModelProviderAvailableModelsForExec({
            source: availableModelsSource,
            bypassCache,
            requestedModel: execOptions.model,
          })
        ) {
          await settingsService.refreshFromSettingsManager({ scope: 'local' });
        }
      };
      // Starts beside discovery and is not bounded by its budget: an answer
      // that lands after startup still narrows the models of the run.
      const availableModelsStartup = refreshAvailableModels(false).catch(
        (error: unknown) => {
          logInfo('[exec-startup] Connected-provider models sync skipped', {
            cause: error,
          });
        }
      );
      try {
        // Read the flags/account already loaded by startup. Discovery and
        // local propagation share one budget; never hold a protocol client
        // on a slow connection or rewrite its user's settings.json.
        await runBlockingStartupPhase(
          StartupPhase.ExecConnectedProviders,
          async () =>
            await withTimeout(
              (async () => {
                await Promise.all([
                  (async () => {
                    const discovery = await syncConnectedModelProvidersForExec({
                      requestedModel: execOptions.model,
                      source: async (signal) =>
                        (
                          await requestConnectedModelProviders({
                            signal,
                            useCachedFlags: true,
                          })
                        )?.map(({ provider }) => provider),
                    });
                    if (
                      discovery.status === ExecProviderDiscoveryStatus.Connected
                    ) {
                      await settingsService.refreshFromSettingsManager({
                        scope: 'local',
                      });
                    }
                  })(),
                  availableModelsStartup,
                ]);
              })(),
              CONNECTED_PROVIDERS_STARTUP_WAIT_MS
            )
        );
      } catch (error) {
        logInfo('[exec-startup] Connected-provider startup sync skipped', {
          cause: error,
        });
      }
      // A protocol client keeps the process up for as long as it is
      // connected, so its models and user servers (cloud) are rechecked like
      // a daemon's.
      if (servesProtocol) {
        startPeriodicConnectedModelProvidersRefresh(async () => {
          await RuntimeSettingsManager.getInstance().refreshUserCloudMcpServers();
          await refreshAvailableModels(true);
        });
      }
      getSessionService().initializeAutonomyFromGlobalDefaults();
      // Warmup and foreground hooks must capture the same environment and
      // getAgentWorkingDirectory(). This unscoped bootstrap uses process cwd,
      // so --worktree runs defer to the handler. Finish startup env writes
      // before warming to avoid splitting the credential cache key.
      const bootstrapOwnsWarmup =
        execOptions.worktree === undefined &&
        !servesProtocol &&
        !process.argv.some((arg) =>
          ['stream-jsonrpc', 'acp', 'acp-daemon'].includes(arg)
        );
      if (bootstrapOwnsWarmup) {
        initModel(execOptions.model ?? resolveActiveSessionModel().modelId);
      }
    })().catch((error) => {
      // A sandboxed child with a required runtime-settings overlay that failed
      // to load must fail closed (exit non-zero) rather than boot on defaults.
      if (isRequiredRuntimeSettingsOverlayError(error)) {
        throw error;
      }
      logException(error, '[exec-startup] Failed to initialize settings');
    });

    // Diagnostics
    void (async () => {
      try {
        const { getDiagnosticsService } =
          await import('@/services/diagnostics/DiagnosticsService');
        const diagnosticsService = getDiagnosticsService();
        diagnosticsService.attachSettingsListener();
        await diagnosticsService.refresh();
      } catch (error) {
        logException(error, '[exec-startup] Failed to run startup diagnostics');
      }
    })();

    void initCustomerTelemetry();
    // Deliberate parity deviation from the TUI (which passes the resolved
    // hideChangelog setting): headless entrypoints never paint the header,
    // so they skip the changelog fetch entirely. Hosts that only ever run
    // daemon/exec refresh the changelog disk cache on their next TUI launch.
    initChangelog(true);

    // Sandbox
    try {
      const sandboxSettings = settingsService.getSettings().general?.sandbox;
      const sandboxAskCallback = createSandboxAskCallback();
      await getSandboxService().initialize(sandboxSettings, sandboxAskCallback);
    } catch (error) {
      const sandboxSettings = settingsService.getSettings().general?.sandbox;
      if (
        sandboxSettings?.enabled &&
        sandboxSettings.mode === 'whole-process'
      ) {
        throw error;
      }
      logWarn('[exec-startup] Failed to initialize sandbox service', {
        cause: error instanceof Error ? error.message : String(error),
      });
    }

    // `--cwd` was entered at dispatch, so this bootstrap already runs in the
    // run's directory. `--worktree` moves the process after it, and MCP
    // servers and the run's settings resolve relative to the final directory,
    // so only runs that stay put can start MCP or decide the catalog wait
    // here. The process worker inherits its final cwd from spawn.
    const finalCwdKnownAtBootstrap = execOptions.worktree === undefined;
    const handCatalogReadyToWorker =
      execOptions.inputFormat === InputFormat.StreamJsonrpc &&
      finalCwdKnownAtBootstrap;

    // The model flags resolve in place against the run directory's settings
    // (custom models, model policy), loaded above, so only a run that stays
    // put resolves them here; the handler resolves them for `--worktree` once
    // it has moved and rescoped.
    if (finalCwdKnownAtBootstrap) {
      try {
        await resolveModelOptions(options);
      } catch (error) {
        await rejectInvocation(error);
        return;
      }
    }

    // A run that stays put holds its directory for its whole life from
    // here, before anything of it starts there: a server spawned first would
    // run in a checkout a removal can still take. A `--worktree` run holds
    // the checkout it moves into.
    if (finalCwdKnownAtBootstrap) {
      const { holdAgentWorkingDirectory } = await import('@/utils/sessionCwd');
      await holdAgentWorkingDirectory();
    }

    // Every configured server is one connect or spawn away; start them now
    // so their handshakes overlap the tools-ready and catalog joins instead of
    // queueing behind them.
    const mcpStartup = finalCwdKnownAtBootstrap
      ? startExecMcpInitialization(options)
      : undefined;
    // The handler joins and reports the start; this only keeps a rejection in
    // the gap until then from surfacing as unhandled.
    mcpStartup?.catch(() => {});

    // Tool manager
    await withStartupLatency(
      Metric.CLI_STARTUP_TOOLS_READY_LATENCY,
      async () => {
        const { ensureTuiToolsReady } = await import('@/tools/tui');
        await ensureTuiToolsReady();
      },
      { source: 'subcommand' },
      { phase: StartupPhase.ToolsReady }
    );

    const { runExecAction } = await runBlockingStartupPhase(
      StartupPhase.HandlerImport,
      () => import('@/entrypoints/exec/handler')
    );
    // Neither the preparation nor the flags load rejects; only the bounded
    // wait can, on timeout. Unfinished discovery leaves the existing bounded
    // first-turn fallback, and every later flag reader still joins the one
    // committed flags result. A slow prerequisite must not leave exec or a
    // protocol worker unable to start serving. A protocol worker keeps the
    // short join whatever the settings say: its handlers are not installed
    // yet, and a session that blocks on the full catalog waits at the
    // runner's pre-turn gate, where its own initialize_session override is
    // known. One-shot exec has no later gate, so the opt-in widens this join
    // to the gate's bound, never past it. That opt-in is the run directory's
    // setting, so it is read when the wait starts, not when it is defined.
    // Exceeding the bound is recorded as `catalog_ready`'s timeout outcome
    // and does not fail startup.
    const awaitCatalogReady = async (): Promise<void> => {
      try {
        await runBlockingStartupPhase(StartupPhase.CatalogReady, () =>
          withTimeout(
            Promise.all([catalog.prepared, bootstrap.featureFlags]),
            !servesProtocol && settingsService.getBlockOnStartupLoad()
              ? getMcpBlockingLoadTimeoutMs()
              : CONNECTOR_CATALOG_STARTUP_WAIT_MS
          )
        );
      } catch (error) {
        if (!isTimeoutError(error)) throw error;
      }
    };
    // The handler joins the wait before any catalog read or readiness event.
    // A `--worktree` run starts it only after re-anchoring its settings
    // there; the worker's runner is already listening on its wire
    // when the handler runs, so its wait starts now and is handed over to
    // overlap the rest of its setup.
    let handedCatalogReady: (() => Promise<void>) | undefined;
    if (!finalCwdKnownAtBootstrap) {
      handedCatalogReady = awaitCatalogReady;
    } else if (handCatalogReadyToWorker) {
      const started = awaitCatalogReady();
      handedCatalogReady = () => started;
    } else {
      await awaitCatalogReady();
    }
    // Startup readiness is marked inside runExecAction right before
    // renderless execution, where session setup is actually complete.
    await runWithExecProfiler(() =>
      runExecAction({
        prompt: execPrompt,
        options,
        ...(handedCatalogReady
          ? { awaitCatalogReady: handedCatalogReady }
          : {}),
        ...(mcpStartup ? { mcpStartup } : {}),
      })
    );
  } catch (error) {
    writeStderr(`Startup failed: ${formatStartupError(error)}`);
    if (isDebugStackOutputEnabled() && error instanceof Error && error.stack) {
      writeStderr(error.stack);
    }
    const errorObj = error instanceof Error ? error : new Error(String(error));
    logException(errorObj, 'CLI exec startup failed');
    markStartupFailed(error);
    await exitWithCode(1);
  }
}
