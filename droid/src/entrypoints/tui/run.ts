/**
 * Self-contained entrypoint for interactive TUI mode and non-exec/daemon subcommands.
 *
 * Owns its entire bootstrap lifecycle. Handles: interactive mode (Ink/React),
 * and subcommands like mcp, plugin, search, update, computer, wiki-*.
 */
import '@/utils/patch-console';
import '@/embed-native-libs';

/* eslint-disable import/order */
import { BuiltInThemeName } from '@factory/common/theme/enums';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session/sources/enums';
import { logException, logInfo, logWarn } from '@factory/logging';
import {
  HttpStatusCode,
  isFetchErrorWithStatus,
} from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { UpdateOutcome } from '@factory/updater';
import {
  configureSessionIndexHost,
  flushSessionIndex,
} from '@factory/runtime/session-index';
import { expandTilde } from '@factory/runtime/shell';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import { initCustomerTelemetry } from '@/feature-flags/service';
import { primeStartupCommandCatalogFromDisk } from '@/commands/commandCatalogStartup';
import { toSessionId } from '@/commands/sessions';
import {
  resolveRipgrepPath,
  spawnSessionIndexRefresh,
} from '@/entrypoints/session-index-refresh/command';
import { failCurrentInProcessAgent } from '@/runtime/agent/AgentRuntimeScope';
import { initChangelog } from '@/services/ChangelogService';
import { getFolderTrustService } from '@/services/FolderTrustService';
import {
  configureDaemonAgentHostFactory,
  resolveDaemonAgentHostFactory,
} from '@/services/daemon/daemonAgentExecutionConfig';

import { getSessionService } from '@/services/SessionService';
import { settingsService } from '@/services/SettingsService';
import {
  runConditionalUpdate,
  scheduleTuiUpdate,
} from '@/services/update/UpdateService';
import { applyStartupTheme, getThemeEngine } from '@/theme/ThemeEngine';
import { StartupPhase } from '@factory/logging/tracing/startup';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { exitWithCode } from '@/utils/exitWithCode';
import { ShutdownReason } from '@/utils/enums';
import { SessionNotFoundError } from '@/utils/errors';
import { RemoteResumeError } from '@/entrypoints/tui/errors';
import { formatStartupError } from '@/utils/format';
import { restoreShellTerminalState } from '@/utils/interactiveTerminalState';
import { embeddedSqliteLibraryPath } from '@/utils/sqliteEmbedded';
import {
  isCustomerPremSelected,
  isDebugStackOutputEnabled,
  resolveForcedBlockingUpdateOverride,
} from '@/environment';
import {
  getShutdownCoordinator,
  initShutdownCoordinator,
} from '@/utils/shutdownCoordinator';
import { isBrokenTerminalWriteError } from '@/utils/terminalWriteErrors';
import { writeCriticalErrorBreadcrumb } from '@/utils/criticalErrorBreadcrumb';
import { isRequiredRuntimeSettingsOverlayError } from '@factory/runtime/settings';
import { getI18n, initI18n, loadLocale } from '@/i18n';
import { SupportedLocale } from '@factory/i18n';
import { detectLocaleWithConfig } from '@/i18n/localeDetection';
import { createSandboxAskCallback } from '@/sandbox/SandboxPermissionPrompt';
import { getSandboxService } from '@/services/SandboxService';
import { setupTuiWorktree } from '@/entrypoints/tui/worktree';

import { DroidInteractionMode } from '@factory/droid-sdk-core/protocol/shared';

import { parseAutonomyFlag } from '@/entrypoints/tui/autonomyFlag';
import { getForkSessionTitle } from '@/utils/sessionFork';
import {
  applyCwdOverride,
  changeSessionWorkingDirectory,
  createDirectoryPluginInstallPass,
  resolveWorkingDirectoryPath,
} from '@/utils/sessionCwd';
import {
  getPendingWindowsUpdateLabels,
  initializeStartupTelemetry,
  markStartupFailed,
  recordStartupPerfPluginSyncCompletion,
  recordStartupMilestone,
  runBlockingStartupPhase,
  setStartupAgentReadyGate,
  startBackgroundStartupOperation,
  waitForStartupBackgroundWindow,
  withStartupLatency,
} from '@/utils/startupLatency';

// ---------------------------------------------------------------------------
// Bootstrap + Run
// ---------------------------------------------------------------------------

import type {
  EarlyInputShellHandle,
  RemoteStartupResume,
  StartupResume,
  TuiBootstrap,
  TuiOptions,
} from '@/entrypoints/tui/types';
/* eslint-enable import/order */

// A function reference and a promise only: the library is located when the
// index first opens, and the session pre-created before the composer mounts
// must not open and migrate the index on the render thread during startup.
configureSessionIndexHost({
  sqliteLibrary: embeddedSqliteLibraryPath,
  startupSettled: waitForStartupBackgroundWindow(),
  // Never on this thread: a rebuild reads every transcript.
  requestRebuild: spawnSessionIndexRefresh,
  resolveRipgrepPath,
  refreshesAppendedSessions: true,
});

initShutdownCoordinator();
const shutdownCoordinator = getShutdownCoordinator();
shutdownCoordinator.registerHook(
  'theme-restore',
  async () => {
    getThemeEngine().restoreTheme();
  },
  { priority: SHUTDOWN_HOOK_PRIORITY.ThemeRestore }
);
shutdownCoordinator.registerHook(
  'session-index-flush',
  () => flushSessionIndex(),
  { priority: SHUTDOWN_HOOK_PRIORITY.SessionIndex }
);
// An exit that reaches its deadline may never have unmounted the UI, so
// the terminal is put back for the shell on every handed-off exit.
shutdownCoordinator.useExitHandoff({
  restoreTerminal: () => {
    getThemeEngine().restoreTheme();
    void restoreShellTerminalState();
  },
});
// Spools whose courier never ran (a crash, a failed spawn) or that a courier
// requeued wait for the next session.
void waitForStartupBackgroundWindow()
  .then(async () => {
    const { dispatchOrphanedExitSpools } =
      await import('@/services/exitCourier/ExitSpool');
    await dispatchOrphanedExitSpools();
  })
  .catch((error: unknown) => {
    logException(error, '[tui] Could not dispatch orphaned exit spools');
  });

/**
 * A session with no local file may be a droid on one of the user's remote
 * machines, which the Droids view opens, or a Missions 2.0 session on one,
 * which opens without the Droids view.
 */
async function locateRemoteSession(
  sessionId: string,
  ensureFlagsWarm: () => Promise<unknown>
): Promise<StartupResume | null> {
  await ensureFlagsWarm();
  const [
    { latchDroidsViewFlag },
    { getRemoteDroidCatalog },
    { isMissionsV2TuiFlagEnabled },
  ] = await Promise.all([
    import('@/services/droids-view/droidState'),
    import('@/services/droids-view/RemoteDroidCatalog'),
    import('@/services/mission/missionV2Access'),
  ]);
  latchDroidsViewFlag();
  const droid = await getRemoteDroidCatalog()?.locate(sessionId);
  if (droid) return { kind: 'remote', droid };
  if (!isMissionsV2TuiFlagEnabled()) return null;
  const { locateRemoteMissionV2Session } =
    await import('@/services/mission-v2/agents');
  // An unknown id must still reach the not-found error, so a backend that
  // refuses the lookup (such as a 401) means no remote mission. A timeout or
  // a 5xx fails startup as itself, since the session may well exist.
  const machineId = await locateRemoteMissionV2Session(sessionId).catch(
    (error: unknown) => {
      if (
        !isFetchErrorWithStatus(error, [
          HttpStatusCode.Unauthorized,
          HttpStatusCode.Forbidden,
        ])
      ) {
        throw error;
      }
      logWarn('[tui-startup] Could not look up a remote mission session', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      return null;
    }
  );
  return machineId ? { kind: 'remoteMission', sessionId, machineId } : null;
}

let isHandlingCriticalError = false;

// patch-console redirects console.* to the log file in this entrypoint, so
// errors meant for the terminal must bypass it or the CLI exits silently.
function writeStderr(message: string): void {
  process.stderr.write(`${message}\n`);
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Opens a session resumed on another machine before the TUI mounts, waking
 * its computer when it is paused, and says on stderr what it waits on.
 * Resolves true once it opened; otherwise the launch is already exiting,
 * having said why the session didn't open, or on Ctrl+C, quietly: whatever
 * the interrupted open failed on is no news.
 */
async function openRemoteResumeBeforeMount(
  resume: RemoteStartupResume
): Promise<boolean> {
  // The TUI isn't up to take Ctrl+C yet, so it ends the launch like an
  // interrupted command, not a quit.
  const stopSignalExitCodes = shutdownCoordinator.useSignalExitCodes();
  let opened = false;
  let failure: unknown;
  try {
    // Waking a computer takes far longer than any startup, so startup
    // latency classifies these launches apart.
    recordStartupMilestone('remote_session_open');
    await runBlockingStartupPhase(StartupPhase.RemoteSessionOpen, async () => {
      const { openRemoteResume } =
        await import('@/entrypoints/tui/remoteResume');
      await openRemoteResume(resume);
    });
    opened = true;
  } catch (error) {
    failure = error;
  } finally {
    stopSignalExitCodes();
  }
  if (shutdownCoordinator.exitSignal.aborted) return false;
  if (opened) return true;
  writeStderr(`Error: ${getErrorMessage(failure)}`);
  markStartupFailed(
    failure instanceof RemoteResumeError ? failure.cause : failure
  );
  await exitWithCode(1);
  return false;
}

async function handleCriticalError(
  error: unknown,
  context: string
): Promise<void> {
  if (isHandlingCriticalError) {
    process.exit(isBrokenTerminalWriteError(error) ? 0 : 1);
  }
  isHandlingCriticalError = true;

  const errorObj = error instanceof Error ? error : new Error(String(error));
  if (isBrokenTerminalWriteError(error)) {
    logInfo('[TUI] Broken terminal write detected, exiting', {
      reason: context,
      errorMessage: getErrorMessage(error),
    });
    await shutdownCoordinator.requestExit({
      reason: ShutdownReason.Other,
      exitCode: 0,
    });
    return;
  }

  writeCriticalErrorBreadcrumb({
    context,
    message: formatStartupError(error),
    stack: errorObj.stack,
  });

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
    logException(error, '[tui] Uncaught exception in an in-process agent');
    return;
  }
  void handleCriticalError(error, 'Uncaught exception');
});
process.on('unhandledRejection', (reason) => {
  if (failCurrentInProcessAgent(reason)) {
    logException(
      reason,
      '[tui] Unhandled promise rejection in an in-process agent'
    );
    return;
  }
  void handleCriticalError(reason, 'Unhandled promise rejection');
});
process.stdout.on('error', (error) => {
  void handleCriticalError(error, 'process.stdout error');
});
process.stderr.on('error', (error) => {
  void handleCriticalError(error, 'process.stderr error');
});

/**
 * Runs the TUI after command-level bootstrap and capability probing settle.
 * Loaded through the command's concurrent dynamic-import boundary.
 *
 * @public
 */
export async function run(
  tuiPromptParts: string[] | undefined,
  tuiOptions: TuiOptions,
  bootstrap: TuiBootstrap,
  runInteractive: typeof import('@/main').main
): Promise<void> {
  let earlyShell: EarlyInputShellHandle | undefined;
  try {
    initializeStartupTelemetry({ resume: tuiOptions.resume !== undefined });

    const hasPrompt = tuiPromptParts && tuiPromptParts.length > 0;
    const backgroundWindow = hasPrompt
      ? Promise.resolve()
      : waitForStartupBackgroundWindow();
    // A repository's settings can declare marketplaces and plugins, so the
    // startup plugin pass waits until the folder startup settles in (after
    // --cwd or a resumed session's saved cwd) is trusted; the trust gate
    // below prompts for that folder.
    const startupFolderSettled = Promise.withResolvers<void>();
    const startupFolderTrusted = Promise.all([
      backgroundWindow,
      startupFolderSettled.promise,
    ]).then(() => getFolderTrustService().waitForTrust());

    // Agent-browser daemon cleanup
    void (async () => {
      try {
        const { cleanupAgentBrowserDaemons } =
          await import('@/utils/agentBrowserCleanup');
        await cleanupAgentBrowserDaemons();
      } catch (error) {
        logException(error, '[agent-browser-cleanup] Startup cleanup failed');
      }
    })();

    // Windows pending update
    if (process.platform === 'win32') {
      const { Updater } = await import('@factory/updater');
      const pendingResult = await withStartupLatency(
        Metric.CLI_STARTUP_PENDING_UPDATE_APPLY_LATENCY,
        () => Updater.applyPendingWindowsUpdate(),
        getPendingWindowsUpdateLabels
      );
      if (pendingResult.applied) {
        logInfo('[tui-startup] Applied pending Windows update', {
          version: pendingResult.version,
        });
      } else if (pendingResult.error) {
        logWarn('[tui-startup] Failed to apply pending Windows update', {
          cause: pendingResult.error,
        });
      }
    } else {
      void import('@factory/updater')
        .then(({ cleanupStalePreservedBinaries }) =>
          cleanupStalePreservedBinaries()
        )
        .catch((error) => {
          logException(
            error,
            '[tui-startup] cleanupStalePreservedBinaries failed'
          );
        });
    }

    // Certs + auth + feature flags
    let preUpdateError: unknown = null;
    const ensureFlagsWarm = (): Promise<unknown> => bootstrap.featureFlagsReady;
    configureDaemonAgentHostFactory(
      ensureFlagsWarm()
        .catch((error) => {
          logWarn('[tui-startup] Failed to eagerly fetch feature flags', {
            cause: error,
          });
        })
        .then(() => resolveDaemonAgentHostFactory())
    );
    try {
      await bootstrap.authReady;
    } catch (error) {
      preUpdateError = error;
    }

    // Settings init must complete before auto-update so org-level
    // disableAutoUpdate enterprise control is available.
    await bootstrap.settingsReady
      .then(async () => {
        getSessionService().initializeAutonomyFromGlobalDefaults();
        const { ensureBuiltInDroids } =
          await import('@/services/droids/builtInDroids');
        await ensureBuiltInDroids();
      })
      .catch((error) => {
        if (isRequiredRuntimeSettingsOverlayError(error)) {
          throw error;
        }
        logException(error, '[tui-startup] Failed to initialize settings');
      });

    // Customer auth failures belong to the recovery menu, not a Factory update or exit.
    if (preUpdateError && !isCustomerPremSelected()) {
      const updateOutcome = await runConditionalUpdate({
        restartBlockingUpdate: true,
        breakGlass: true,
      }).catch((error) => {
        logException(error, 'Failed to run auto-update');
        return UpdateOutcome.Error;
      });
      logWarn(
        'Unexpected error before auto-update could run, but attempted auto-update anyways. Logging update outcome',
        { result: updateOutcome, cause: preUpdateError },
        { skipWebTelemetry: true }
      );
      throw preUpdateError;
    }

    const folderTrustReady = runBlockingStartupPhase(
      StartupPhase.FolderTrust,
      async () => {
        // Interactive TUI is the only mode that can show the trust prompt;
        // arm the fail-closed gate before session resolution or rendering.
        const folderTrustService = getFolderTrustService();
        folderTrustService.setInteractiveTuiContext(true);
        return folderTrustService.needsTrustPrompt();
      }
    );

    const i18nFinalReady = runBlockingStartupPhase(
      StartupPhase.I18nFinal,
      async () => {
        const configLocale = settingsService.getLanguagePreference() as
          | SupportedLocale
          | undefined;
        const locale = detectLocaleWithConfig(configLocale);
        await loadLocale(locale);
        initI18n(locale);
      }
    );

    const themeApplyReady = runBlockingStartupPhase(
      StartupPhase.ThemeApply,
      async () => {
        const savedTheme = settingsService.getSettings().general?.theme;
        applyStartupTheme({
          theme: savedTheme,
          overrideTerminalColors: settingsService.getOverrideTerminalColors(),
          appearance:
            !savedTheme || savedTheme === BuiltInThemeName.Auto
              ? await bootstrap.terminalAppearanceReady
              : undefined,
        });
      }
    );

    const sandboxInit = startBackgroundStartupOperation(
      StartupPhase.SandboxInit,
      async () => {
        const sandboxSettings = settingsService.getSettings().general?.sandbox;
        const sandboxAskCallback = createSandboxAskCallback();
        await getSandboxService().initialize(
          sandboxSettings,
          sandboxAskCallback
        );
      }
    );
    void sandboxInit.catch((error) => {
      logWarn('[tui-startup] Failed to initialize sandbox service', {
        reason: getErrorKind(error),
      });
    });

    // Tool hydration starts with the render: measured against the same
    // fixture, running it after the input mount lands it on the marker echo
    // (+130-170 ms), while running it beside the React mount costs the echo
    // nothing beyond its bare PTY latency. The rejection reaches the gate:
    // readiness on a failed catalog is recorded as degraded, not success,
    // and the first submission retries hydration itself.
    const toolsReady = withStartupLatency(
      Metric.CLI_STARTUP_TOOLS_READY_LATENCY,
      async () => {
        const { ensureTuiToolsReady } = await bootstrap.toolsModuleReady;
        await ensureTuiToolsReady({ flagsReady: ensureFlagsWarm() });
      },
      { source: hasPrompt ? 'with-prompt' : 'interactive' },
      {
        phase: StartupPhase.ToolsReady,
      }
    );
    setStartupAgentReadyGate(toolsReady);
    toolsReady.catch((error: unknown) => {
      logException(error, '[tui-startup] Failed to hydrate tool catalog');
    });

    if (resolveForcedBlockingUpdateOverride() === true) {
      const outcome = await runConditionalUpdate({
        restartBlockingUpdate: true,
      }).catch((error) => {
        logException(error, 'Failed to run forced auto-update');
        return UpdateOutcome.Error;
      });
      logInfo('[tui-startup] Forced auto-update classified', { outcome });
    } else {
      void scheduleTuiUpdate(backgroundWindow).then((outcome) => {
        logInfo('[tui-startup] Deferred auto-update classified', {
          outcome,
        });
      });
    }

    // Action handler — receives already-parsed options from Commander in
    // index.ts via the exported run() function. No second Commander instance
    // needed.
    const sessionResolution = await runBlockingStartupPhase(
      StartupPhase.SessionResolution,
      async () => {
        const promptArray = Array.isArray(tuiPromptParts)
          ? tuiPromptParts
          : typeof tuiPromptParts === 'string'
            ? [tuiPromptParts]
            : [];
        const initialPrompt = promptArray.join(' ').trim();
        const normalizedPrompt = initialPrompt.length
          ? initialPrompt
          : undefined;
        let effectivePrompt = normalizedPrompt;
        const options = tuiOptions;

        const autoFlag = parseAutonomyFlag(options.auto);
        if (!autoFlag.ok) {
          process.stderr.write(
            `${getI18n().t('commands:assertValidOptions.invalidAutoValue')}\n`
          );
          await exitWithCode(1);
          return;
        }

        // An explicit --fork <sessionId> conflicts with --resume; the boolean
        // form (`droid resume --last --fork`) forks the resolved last session.
        if (options.resume !== undefined && typeof options.fork === 'string') {
          process.stderr.write(
            `${getI18n().t('commands:assertValidOptions.resumeAndForkConflict')}\n`
          );
          await exitWithCode(1);
          return;
        }

        // --last only makes sense for bare resume (no explicit session id).
        if (options.last && options.resume !== true) {
          process.stderr.write(
            `${getI18n().t('commands:assertValidOptions.lastRequiresBareResume')}\n`
          );
          await exitWithCode(1);
          return;
        }

        // Boolean --fork (from the resume subcommand) needs --last to pick its
        // fork source; an explicit session id is rewritten to string form there.
        if (options.fork === true && !options.last) {
          process.stderr.write(
            `${getI18n().t('commands:assertValidOptions.forkRequiresTarget')}\n`
          );
          await exitWithCode(1);
          return;
        }

        if (options.fork !== undefined && options.worktree !== undefined) {
          process.stderr.write(
            `${getI18n().t('commands:assertValidOptions.forkWithWorktree')}\n`
          );
          await exitWithCode(1);
          return;
        }

        if (options.worktree !== undefined && options.cwd !== undefined) {
          process.stderr.write(
            'Error: --worktree and --cwd cannot be used together.\n'
          );
          await exitWithCode(1);
          return;
        }

        if (!(await setupTuiWorktree(options, ensureFlagsWarm))) {
          return;
        }

        // Handle session startup flags
        let resumeSessionId: string | undefined;
        let resume: StartupResume | undefined;
        let showSessionPickerOnStartup = false;
        let originalCwd: string | undefined;
        const sessionService = getSessionService();
        // The startup --fork and other direct SessionService creates bypass
        // SessionController, which normally records the origin; without this
        // they reach the backend with no platform.
        sessionService.setCurrentSessionOrigin(SessionOrigin.CliTui);
        // Startup cwd changes below only capture the final directory; the
        // pass itself waits for the background window and folder trust.
        const startupPluginInstallPass = createDirectoryPluginInstallPass(
          startupFolderTrusted.then(ensureFlagsWarm)
        );
        sessionService.setProcessDisableBuiltinSkills(
          options.disableBuiltinSkills ?? false
        );
        let startupCwdOverride: string | undefined;

        if (options.cwd) {
          try {
            startupCwdOverride = resolveWorkingDirectoryPath(options.cwd);
          } catch (error) {
            writeStderr(`Error: ${formatStartupError(error)}`);
            await exitWithCode(1);
            return;
          }
        }

        // Session to fork before resuming; either the explicit `--fork <id>`
        // or the resolved `--last` session when the boolean form is used.
        let forkSourceSessionId: string | undefined =
          typeof options.fork === 'string'
            ? toSessionId(options.fork)
            : undefined;

        if (options.resume !== undefined) {
          if (typeof options.resume === 'string') {
            resumeSessionId = toSessionId(options.resume);
          } else if (options.last) {
            // `--last`: auto-resume (or fork) the most recent session in the
            // current folder without showing the picker.
            const session = await sessionService.getMostRecentResumableSession(
              process.cwd()
            );
            if (!session) {
              writeStderr(getI18n().t('errors:noSessionsFound'));
              await exitWithCode(1);
              return;
            }
            if (options.fork === true) {
              forkSourceSessionId = session.id;
            } else {
              resumeSessionId = session.id;
            }
          } else {
            // Bare `droid resume` / `--resume`: start a fresh session and open
            // the session picker so the user chooses what to resume.
            showSessionPickerOnStartup = true;
          }
        }

        if (forkSourceSessionId !== undefined) {
          try {
            resumeSessionId = await sessionService.forkSession(
              forkSourceSessionId,
              { kind: 'wholeTranscript' },
              getForkSessionTitle(forkSourceSessionId),
              forkSourceSessionId,
              'fork',
              { cwdOverride: startupCwdOverride }
            );
          } catch (error) {
            const errorMessage =
              error instanceof Error ? error.message : String(error);
            writeStderr(`Error: ${errorMessage}`);
            await exitWithCode(1);
            return;
          }
        }

        let session:
          | Awaited<ReturnType<typeof sessionService.loadSession>>
          | undefined;
        if (resumeSessionId) {
          try {
            session = await sessionService.loadSession(resumeSessionId);
            resume = { kind: 'local', sessionId: resumeSessionId };
          } catch (error) {
            if (!(error instanceof SessionNotFoundError)) throw error;
            const remote = await locateRemoteSession(
              resumeSessionId,
              ensureFlagsWarm
            );
            if (!remote) {
              writeStderr(
                getI18n().t('errors:agent.sessionNotFound', {
                  sessionId: resumeSessionId,
                })
              );
              await exitWithCode(1);
              return;
            }
            resume = remote;
          }
        }

        if (session) {
          originalCwd = process.cwd();
          if (startupCwdOverride) {
            try {
              await changeSessionWorkingDirectory(
                startupCwdOverride,
                startupPluginInstallPass
              );
            } catch (error) {
              writeStderr(`Error: ${formatStartupError(error)}`);
              await exitWithCode(1);
              return;
            }
          } else {
            const effectiveSessionCwd = session.cwd;
            if (effectiveSessionCwd && effectiveSessionCwd !== originalCwd) {
              try {
                // Re-scope settings like the --cwd branch above: a bare chdir
                // leaves cwd-anchored singletons on the launch directory.
                await applyCwdOverride(
                  expandTilde(effectiveSessionCwd),
                  startupPluginInstallPass
                );
              } catch {
                writeStderr(
                  getI18n().t('errors:agent.warningSessionDir', {
                    dir: effectiveSessionCwd,
                  })
                );
              }
            }
          }
        } else if (startupCwdOverride) {
          try {
            await changeSessionWorkingDirectory(
              startupCwdOverride,
              startupPluginInstallPass
            );
          } catch (error) {
            writeStderr(`Error: ${formatStartupError(error)}`);
            await exitWithCode(1);
            return;
          }
        }

        // A prompt has no session to go to while the picker is open, and
        // would reach the local session a remote droid or mission opens over.
        if (
          (showSessionPickerOnStartup ||
            resume?.kind === 'remote' ||
            resume?.kind === 'remoteMission') &&
          effectivePrompt
        ) {
          writeStderr(getI18n().t('errors:agent.warningPromptIgnored'));
          effectivePrompt = undefined;
        }

        // Apply the explicit `--auto <level>` / `--use-spec` overrides after any
        // session resume/load so the flags win for both new and resumed sessions.
        // For a new session there is no current session yet, so this updates the
        // in-memory defaults that the pre-created/daemon session inherits.
        // Set the final interaction mode first so setAutonomyLevel() derives the
        // autonomy mode from it; `--use-spec` forces Spec while the level is
        // retained for when the user toggles back to Auto. Ordering this way
        // avoids persisting a transient mode when resuming a session whose
        // current interaction mode differs (e.g. resuming a Spec session with
        // only `--auto`).
        if (options.useSpec) {
          sessionService.setInteractionMode(DroidInteractionMode.Spec);
        } else if (autoFlag.level) {
          sessionService.setInteractionMode(DroidInteractionMode.Auto);
        }
        if (autoFlag.level) {
          sessionService.setAutonomyLevel(autoFlag.level);
        }

        return {
          effectivePrompt,
          startupPluginInstallPass,
          originalCwd,
          resume,
          showSessionPickerOnStartup,
        };
      }
    );
    if (!sessionResolution) return;
    const {
      effectivePrompt,
      startupPluginInstallPass,
      originalCwd,
      resume,
      showSessionPickerOnStartup,
    } = sessionResolution;

    // The shell tier primed the catalog for the launch cwd, which every
    // shell-eligible launch keeps; one read serves the header on both paths.
    earlyShell = await bootstrap.earlyShellReady;
    const commandsSkillsPrimeReady = earlyShell
      ? Promise.resolve()
      : runBlockingStartupPhase(
          StartupPhase.CommandsSkillsPrime,
          primeStartupCommandCatalogFromDisk
        );
    const [launchFolderTrustRequired] = await Promise.all([
      folderTrustReady,
      i18nFinalReady,
      themeApplyReady,
      bootstrap.localReady,
      commandsSkillsPrimeReady,
      // Probe cleanup must finish before input owns stdin, even with a fixed theme.
      bootstrap.terminalAppearanceReady,
    ]);
    // --worktree, --cwd or a resumed session may have moved startup to
    // another folder after the launch folder was checked, so the trust gate
    // must cover the folder startup entered too.
    const initialFolderTrustRequired =
      launchFolderTrustRequired || getFolderTrustService().needsTrustPrompt();
    startupFolderSettled.resolve();
    recordStartupMilestone('bootstrap_complete');
    if (
      resume &&
      resume.kind !== 'local' &&
      !(await openRemoteResumeBeforeMount(resume))
    ) {
      return;
    }
    // Both owners have a first-frame or first-turn obligation the render
    // reads synchronously (the header's cached changelog entry, the customer
    // event subscriber); their network and git work waits for the window.
    void initCustomerTelemetry(backgroundWindow);
    initChangelog(settingsService.getHideChangelog(), backgroundWindow);

    // Post-input warmups cannot contend with authoritative render or typing.
    void backgroundWindow
      .then(async () => {
        const [{ primeReadinessHint }, { getDiagnosticsService }] =
          await Promise.all([
            import('@/utils/getReadinessHint'),
            import('@/services/diagnostics/DiagnosticsService'),
          ]);
        const diagnosticsService = getDiagnosticsService();
        diagnosticsService.attachSettingsListener();
        await Promise.all([primeReadinessHint(), diagnosticsService.refresh()]);
      })
      .catch((error) => {
        logException(error, '[tui-startup] Background warmup failed');
      });

    // Plugin marketplace sync. Gated on the startup background window
    // (input readiness, or the post-paint fallback for parked sessions) so
    // plugin reconciliation cannot add main-thread contention while typing.
    // Starting the phase once the folder is trusted keeps the time the trust
    // prompt stays open out of it.
    const startupPluginPass = startupFolderTrusted.then(() =>
      startBackgroundStartupOperation(StartupPhase.PluginSync, async () => {
        await ensureFlagsWarm();
        await startupPluginInstallPass();
        const { getDiagnosticsService } =
          await import('@/services/diagnostics/DiagnosticsService');
        await getDiagnosticsService().refresh();
      })
    );
    void startupPluginPass
      .then(
        () => recordStartupPerfPluginSyncCompletion('success'),
        async (error: unknown) => {
          logException(error, '[tui-startup] Plugin sync failed');
          await recordStartupPerfPluginSyncCompletion('error');
        }
      )
      .catch((error) => {
        logException(
          error,
          '[tui-startup] Plugin sync completion marker failed'
        );
      });

    await runInteractive({
      initialPrompt: effectivePrompt,
      resume,
      originalCwd,
      initialFolderTrustRequired,
      showSessionPickerOnStartup,
      terminalNudgeTextReady: bootstrap.terminalNudgeTextReady,
      startup: earlyShell
        ? { kind: 'early-shell', shell: earlyShell }
        : { kind: 'standard' },
    });
  } catch (error) {
    await earlyShell?.dispose();
    writeStderr(`Startup failed: ${formatStartupError(error)}`);
    if (isDebugStackOutputEnabled() && error instanceof Error && error.stack) {
      writeStderr(error.stack);
    }
    const errorObj = error instanceof Error ? error : new Error(String(error));
    logException(errorObj, 'CLI startup failed');
    markStartupFailed(error);
    await exitWithCode(1);
  }
}
