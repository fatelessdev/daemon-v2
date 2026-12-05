import { setTimeout as delay } from 'node:timers/promises';

import {
  clearFactoryInkCacheStats,
  getFactoryInkCacheStats,
  render,
  type RenderOptions,
} from 'ink';

import { TuiDisplay } from '@factory/common/cli';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { DroidMode } from '@factory/common/shared';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logException, logInfo, logWarn, Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import { StartupPhase } from '@factory/logging/tracing/startup';
import { getFlag } from '@factory/runtime/feature-flags';

import {
  ensureSlashCommandsReady,
  primeSlashCommandCatalogFromDisk,
} from '@/commands/commandCatalog';
import { isCliHostedActionAvailable } from '@/commands/deploymentAvailability';
import { TuiDisplayFallback } from '@/commands/enums';
import type { AppStartup } from '@/components/types';
import {
  KeypressProvider,
  waitForKeypressProviderShutdown,
} from '@/contexts/KeypressProvider';
import type { TuiMainOptions } from '@/entrypoints/tui/types';
import { getEnv, getRuntimeAuthConfig } from '@/environment';
import { isTuiFullscreenAvailable } from '@/feature-flags/service';
import {
  getCliProfilerService,
  shouldEnableCliProfilerFromEnv,
} from '@/profiling/CliProfilerService';
import { ProfilerMode } from '@/profiling/enums';
import { ProfiledRegion } from '@/profiling/ProfiledRegion';
import { startReactDevToolsIfEnabled } from '@/profiling/reactDevtools';
import { getAgentProcessHost } from '@/runtime/agent/AgentRuntimeScope';
import {
  getSettingsService,
  subscribeToSettingsAndFlags,
} from '@/services/SettingsService';
import {
  setAwaitingInputSoundPlayer,
  setCompletionSoundPlayer,
} from '@/services/soundCallbacks';
import { TuiDisplayLimit, TuiDisplaySource } from '@/telemetry/enums';
import {
  recordTuiDisplayExit,
  recordTuiDisplayLimit,
  recordTuiDisplayStartup,
} from '@/telemetry/tuiDisplayMetrics';
import { getThemeEngine } from '@/theme/ThemeEngine';
import { isBrowserVscode } from '@/utils/clipboard';
import {
  CliTelemetryClient,
  setToolOutputDisplayTag,
} from '@/utils/cliTelemetryClient';
import {
  ClientMode,
  ExitStage,
  ShutdownPhase,
  ShutdownTrigger,
  TerminalDisconnectReason,
} from '@/utils/enums';
import { exitWithCode } from '@/utils/exitWithCode';
import { resolveIncrementalRendering } from '@/utils/inkRendering';
import {
  isProcessHandoffInProgress,
  signalProcessHandoffExitComplete,
} from '@/utils/interactiveTerminalState';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';
import { playCompletionSound } from '@/utils/soundPlayer';
import {
  getCliRuntimeMetricLabels,
  getProcessCountBucket,
  initializeStartupTelemetry,
  recordStartupBoundary,
  recordStartupMilestone,
  runBlockingStartupPhase,
  startBackgroundStartupTask,
  waitForStartupBackgroundWindow,
  withStartupLatency,
} from '@/utils/startupLatency';
import { beginStartupPhaseUntilInputMounted } from '@/utils/startupTrace';
import { prefetchSystemInfo } from '@/utils/systemInfo';
import { setTerminalTabTitle } from '@/utils/terminalTitle';

// Bun can drain setImmediate before pending stdin, so use timer turns between
// cold module graphs. Prepare renderers before App so its import does not
// initialize them in one uninterrupted turn; Static still gets complete rows.
await delay(0);
await import('@/components/SyntaxHighlighter');
await delay(0);
await import('@/components/MermaidCodeBlock');
await delay(0);
const { App, displayResumeCommandIfNeeded, showFullScreenAnimation } =
  await import('@/app');
await delay(0);
await import('@/commands');
await delay(0);

setAwaitingInputSoundPlayer(() => {
  const settings = getSettingsService();
  const sound = settings.getAwaitingInputSound();
  if (sound === 'off') return;
  const focusMode = settings.getSoundFocusMode();
  playCompletionSound(sound, {}, focusMode).catch((error) => {
    logWarn('[AskUser] Failed to play awaiting input sound', { cause: error });
  });
});

setCompletionSoundPlayer(() => {
  const settings = getSettingsService();
  const sound = settings.getCompletionSound();
  if (sound === 'off') return;
  const focusMode = settings.getSoundFocusMode();
  playCompletionSound(sound, {}, focusMode).catch(() => {
    // Silently ignore sound playback errors
  });
});

export async function main({
  initialPrompt,
  resume,
  originalCwd,
  initialFolderTrustRequired,
  showSessionPickerOnStartup,
  tuiDisplay,
  terminalNudgeTextReady,
  startup,
}: TuiMainOptions) {
  const earlyShell = startup.kind === 'early-shell' ? startup.shell : undefined;
  logInfo('[Main] Starting Factory CLI TUI application');
  initializeStartupTelemetry({ resume: resume !== undefined });

  setTerminalTabTitle(null);

  // Set Sentry tag and telemetry to indicate the droid mode
  CliTelemetryClient.getInstance().setDroidMode(DroidMode.TerminalUI);
  CliTelemetryClient.getInstance().setClientMode(ClientMode.TUI);

  const profiler = getCliProfilerService();
  profiler.registerInkCacheStatsProvider({
    getStats: getFactoryInkCacheStats,
    clearStats: clearFactoryInkCacheStats,
  });
  if (shouldEnableCliProfilerFromEnv()) {
    profiler.startRun({ mode: ProfilerMode.Interactive });
    profiler.startResourceSampling();
    void startReactDevToolsIfEnabled();
  }

  // On Windows, defer systemInfo collection until the user sends the first
  // message. AV-scanned cold module loads + git probes here would contend
  // with first-paint and the user typing. AgentLoop's cache-miss path
  // collects on demand. POSIX fires-and-forgets so the work overlaps with
  // i18n / theme / feature-flag fetches.
  if (!resume && process.platform !== 'win32') {
    void prefetchSystemInfo().catch(() => undefined);
  }

  const settingsService = getSettingsService();
  // Show full-screen animation if enabled (before TUI renders)
  // Only show for fresh sessions, not when resuming. A painted shell also
  // wins: the shell tier already yielded to a local Once/Always, so only the
  // remote levels can still ask for it, and unmounting a live composer for
  // the animation is the double transition the shell exists to prevent.
  const shouldShowAnimation =
    !resume &&
    earlyShell === undefined &&
    settingsService.shouldShowLogoAnimation();

  if (shouldShowAnimation) {
    await runBlockingStartupPhase(
      StartupPhase.LogoAnimation,
      showFullScreenAnimation
    );
    // Mark animation as shown (auto-toggles ONCE -> OFF)
    settingsService.markLogoAnimationShown();
  }

  const idleRssTimer = setTimeout(() => {
    // By now remote flags and every settings level have loaded.
    settingsService.recordToolOutputDisplayState();
    settingsService.logRoutedModelVisibilityState();
    Metrics.addToCounter(
      Metric.CLI_STARTUP_IDLE_RSS_MB,
      getAgentProcessHost().memoryUsage().rss / 1024 / 1024,
      getCliRuntimeMetricLabels()
    );
    void import('@/services/getResourceMonitorService')
      .then(({ getResourceMonitorService }) =>
        getResourceMonitorService().getProcessTreeRss()
      )
      .then((sample) => {
        if (!sample) return;
        Metrics.addToCounter(
          Metric.CLI_STARTUP_IDLE_TREE_RSS_MB,
          sample.treeRssMb,
          {
            ...getCliRuntimeMetricLabels(),
            processCountBucket: getProcessCountBucket(sample.processCount),
          }
        );
      })
      .catch((error) => {
        logWarn('[Main] Failed to emit process tree RSS metric', {
          cause: error,
        });
      });
  }, 20_000);
  idleRssTimer.unref?.();

  // The cached slash menu is display-only and costs one bounded file read, so
  // it loads now instead of in the quiet window below: every keystroke defers
  // that window, so a user typing in the menu would never see the cache.
  void primeSlashCommandCatalogFromDisk().catch((error) => {
    logException(error, '[Main] Failed to prime slash command catalog');
  });

  // Full command and skill discovery is start-or-join work for the first
  // nameable slash submission or slash menu open. Warm it only after input
  // has had a quiet window (or the post-paint fallback for sessions parked
  // before input readiness) so discovery cannot delay typing or the first
  // frame. The diagnostics below share the window: none of them gates a
  // frame, and the process-tree walk and permission sweep otherwise land on
  // the main thread exactly while the composer mounts.
  void waitForStartupBackgroundWindow().then(() => {
    startBackgroundStartupTask(
      StartupPhase.CommandsSkillsFull,
      ensureSlashCommandsReady
    );

    if (isCliHostedActionAvailable(getRuntimeAuthConfig)) {
      void (async () => {
        try {
          const { refreshConnectedConnectorsCount } =
            await import('@/tools/executors/client/connectors/connected-count');
          await refreshConnectedConnectorsCount();
        } catch (error) {
          logException(
            error,
            '[Main] Failed to start the connected connectors count refresh'
          );
        }
      })();
    }

    void (async () => {
      try {
        const { startResourceMonitoring } =
          await import('@/services/getResourceMonitorService');
        startResourceMonitoring();
      } catch (error) {
        logException(error, '[Main] Failed to start resource monitoring');
      }
    })();

    void (async () => {
      try {
        const { getValidatedWholeProcessChildLaunch } =
          await import('@/sandbox/wholeProcessSandboxState');
        // The supervisor secures the deny-write floor before sealing; the
        // child cannot chmod it.
        if (getValidatedWholeProcessChildLaunch()) {
          return;
        }
        const { ensureAllSecurePermissions } =
          await import('@/utils/filePermissions');
        await ensureAllSecurePermissions();
      } catch (error) {
        logException(
          error,
          '[Security] Failed to secure file permissions on startup',
          {}
        );
      }
    })();

    void (async () => {
      try {
        const { logTerminalCapabilities } =
          await import('@/utils/terminalCapabilities');
        await logTerminalCapabilities();
      } catch (error) {
        logException(error, '[Main] Failed to log terminal capabilities');
      }
    })();
  });

  const incrementalRendering = resolveIncrementalRendering({
    disabled: getEnv().extras.disableIncrementalRendering,
    featureFlagEnabled: getFlag(FactoryFeatureFlags.CliIncrementalRendering),
  });

  // A flag commit can change the mode without a settings change.
  const tagToolOutputDisplay = () =>
    setToolOutputDisplayTag(settingsService.getToolOutputDisplay());
  tagToolOutputDisplay();
  subscribeToSettingsAndFlags(tagToolOutputDisplay);

  const fullscreenAvailable = isTuiFullscreenAvailable();
  // Loaded with App, which imports it, after the cold graphs above.
  const { resolveTuiDisplay } = await import('@/commands/tui');
  // A refused fullscreen leaves the saved setting as it is.
  const resolved = resolveTuiDisplay(
    fullscreenAvailable
      ? (tuiDisplay ?? settingsService.getTuiDisplay())
      : TuiDisplay.Scrollback
  );
  const initialTuiDisplay = resolved.display;
  let fullscreenFallback = resolved.fallback;
  if (!fullscreenAvailable && tuiDisplay === TuiDisplay.Fullscreen) {
    fullscreenFallback = TuiDisplayFallback.Unavailable;
  }
  if (fullscreenAvailable) {
    recordTuiDisplayStartup(
      initialTuiDisplay,
      tuiDisplay
        ? TuiDisplaySource.Flag
        : settingsService.hasUserTuiDisplay()
          ? SettingsLevel.User
          : SettingsLevel.BuiltIn
    );
    // After the launch display, so the limit carries its tag.
    if (fullscreenFallback === TuiDisplayFallback.NoMouse) {
      recordTuiDisplayLimit(TuiDisplayLimit.NoMouse);
    }
    if (initialTuiDisplay === TuiDisplay.Fullscreen && isBrowserVscode()) {
      recordTuiDisplayLimit(TuiDisplayLimit.BrowserVscode);
    }
    // A hook, since an exit owner can start shutdown before Ink unmounts.
    getShutdownCoordinator().registerHook('tui-display-time', async () => {
      recordTuiDisplayExit();
    });
  }

  recordStartupBoundary('discovery_complete');

  // `render_called` also projects the total pre-render startup latency metric.
  recordStartupMilestone('render_called');
  const appStartup: AppStartup =
    startup.kind === 'early-shell'
      ? {
          kind: 'early-shell',
          handoff: startup.shell.handoff,
          appFrameVisible: startup.shell.appFrameVisible,
        }
      : { kind: 'standard', initialPrompt };
  const renderOptions: RenderOptions = {
    concurrent: earlyShell !== undefined,
    exitOnCtrlC: false, // Prevent TTY suspension when spawning shell subprocesses
    incrementalRendering: incrementalRendering.enabled,
    patchConsole: false,
    // Ink calls this before it writes the frame, so the bridge learns which
    // input generation the coming bytes render.
    onRender: () => {
      earlyShell?.markAppRenderCommitted();
      recordStartupMilestone('first_react_commit');
    },
    onFrame: (metrics) => {
      profiler.recordInkRender(metrics);
    },
  };
  if (earlyShell) {
    // Ink renders into the bridge while the raw shell keeps the terminal and
    // stdin; the App claims both in the commit that mounts its composer.
    renderOptions.stdout = earlyShell.prepareForAppRender();
  }
  const app = await withStartupLatency(
    Metric.CLI_TUI_RENDER_CALL_LATENCY,
    async () => {
      if (isProcessHandoffInProgress()) {
        // A blocking restart claimed this process before first paint. Park
        // rather than rendering over the child that inherited the terminal.
        await new Promise<never>(() => {});
      }
      return render(
        <KeypressProvider>
          <ProfiledRegion id="AppRoot">
            <App
              startup={appStartup}
              terminalNudgeTextReady={terminalNudgeTextReady}
              resume={resume}
              originalCwd={originalCwd}
              daemonStartupFailed={false}
              incrementalRenderingEnabled={incrementalRendering.enabled}
              initialTuiDisplay={initialTuiDisplay}
              fullscreenFallback={fullscreenFallback}
              initialFolderTrustRequired={initialFolderTrustRequired}
              showSessionPickerOnStartup={showSessionPickerOnStartup}
            />
          </ProfiledRegion>
        </KeypressProvider>,
        renderOptions
      );
    },
    {
      incrementalRendering: String(incrementalRendering.enabled),
      incrementalRenderingReason: incrementalRendering.reason,
    }
  );
  beginStartupPhaseUntilInputMounted(StartupPhase.ReactMount);

  let exitNoticeShown = false;
  const showExitNotice = () => {
    if (exitNoticeShown) return;
    exitNoticeShown = true;
    displayResumeCommandIfNeeded();
  };
  // Runs before every handed-off terminal restore. A signal or the exit
  // deadline skips the quit path below, so Ink stops drawing here; its own
  // unmount at process exit would paint a frame on the restored main screen.
  getShutdownCoordinator().useUiExit(() => {
    if (exitNoticeShown || isProcessHandoffInProgress()) return;
    app.unmount();
    showExitNotice();
  });

  let disconnectCleanup: (() => void) | null = null;
  let forceExitTimer: ReturnType<typeof setTimeout> | null = null;
  let exiting = false;

  const handleTerminalDisconnect = (reason: TerminalDisconnectReason) => {
    if (exiting) return;
    exiting = true;

    logInfo('[Main] Terminal disconnected, exiting', { reason });

    getShutdownCoordinator().markExitTriggered(
      ShutdownTrigger.TerminalDisconnect
    );
    // The disconnected terminal will never read pending output, so the exit
    // may stop waiting for it whether Ink unmounts promptly or stalls.
    getShutdownCoordinator().requestTermination();

    // Pausing the mission holds the exit until the handoff stage ends, as it
    // does for every TUI exit.
    getShutdownCoordinator().deferExit(
      getShutdownCoordinator()
        .withinExitStage(
          ExitStage.Handoff,
          import('@/services/mission/gracefulMissionExit').then(
            ({ gracefulMissionExit }) => gracefulMissionExit()
          )
        )
        .catch((error: unknown) => {
          logException(error, '[Main] Failed to gracefully exit mission');
        })
    );

    // Restore terminal palette before unmount (best-effort)
    getThemeEngine().restoreTheme();

    // Try to unmount Ink cleanly first.
    try {
      app.unmount();
    } catch (error) {
      logException(error, '[Main] Failed to unmount Ink app');
    }

    // Ensure we don't hang forever if Ink can't unmount due to a broken PTY.
    // The termination demand above already bounds this exit's stdio drain.
    forceExitTimer = setTimeout(() => {
      void exitWithCode(0);
    }, 2000);

    if (typeof forceExitTimer.unref === 'function') {
      forceExitTimer.unref();
    }
  };

  const { registerExitOnTerminalDisconnect } =
    await import('@/utils/exitOnTerminalDisconnect');
  disconnectCleanup = registerExitOnTerminalDisconnect({
    enabled: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    onDisconnect: handleTerminalDisconnect,
  });

  await app.waitUntilExit();
  const shutdownCoordinator = getShutdownCoordinator();
  // An exit owner unmounts the UI before its steps finish; teardown still
  // starts after them.
  await shutdownCoordinator.waitForOwnerSteps();
  shutdownCoordinator.endExitPhase(ShutdownPhase.InkUnmount);
  // Input still arriving would land in the shell, so the exit waits for the
  // quarantine, while shutdown runs alongside it rather than after it.
  shutdownCoordinator.deferExit(
    shutdownCoordinator.withinExitStage(
      ExitStage.Handoff,
      waitForKeypressProviderShutdown()
    )
  );

  if (disconnectCleanup) {
    disconnectCleanup();
    disconnectCleanup = null;
  }
  if (forceExitTimer) {
    clearTimeout(forceExitTimer);
    forceExitTimer = null;
  }

  try {
    const { stopResourceMonitoring } =
      await import('@/services/getResourceMonitorService');
    stopResourceMonitoring();
  } catch (error) {
    logException(error, '[Main] Failed to stop resource monitoring');
  }
  await profiler.stopRun().catch((error) => {
    logException(error, '[Profiler] Failed to stop profiler cleanly');
  });

  if (isProcessHandoffInProgress()) {
    // The preparer restored the terminal and called Ink exit. Resolve its
    // handshake after main's local cleanup, then park this parent as the TTY
    // shim. Returning would reach exitWithCode() and tear down the child.
    getThemeEngine().restoreTheme();
    signalProcessHandoffExitComplete();
    await new Promise<never>(() => {});
  }

  // The shell's terminal modes come back with the exit handoff, after the
  // input quarantine above stops owning them.

  // Display resume message after Ink has stopped rendering
  showExitNotice();
  shutdownCoordinator.endExitPhase(ShutdownPhase.TuiTeardown);

  // Exit process after flushing logs
  await exitWithCode(0);
}
