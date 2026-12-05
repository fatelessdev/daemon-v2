import { closeSync, readSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

import { BuiltInThemeName } from '@factory/common/theme/enums';
import { EnvironmentVariable } from '@factory/environment/constants';
import {
  SpanAttribute,
  StartupOperationOutcome,
  type StartupOperationScope,
  type StartupPhase,
} from '@factory/logging/tracing/startup';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import { ANSI } from '@/components/chat/constants';
import type {
  EarlyInputShellHandle,
  TuiBootstrap,
  TuiOptions,
} from '@/entrypoints/tui/types';
import { SGR_RESET } from '@/utils/constants';
import { stripTerminalResponses } from '@/utils/earlyInput';
import { endProgramResume } from '@/utils/programResume';
import { TerminalAppearance } from '@/utils/terminalAppearanceDetector/enums';
import {
  feedTerminalInput,
  giveTerminalBack,
  openStdinTtyNonBlocking,
} from '@/utils/terminalGiveBack';

import type { SettingsHierarchyLevel } from '@factory/runtime/settings';
import type { Attributes } from '@opentelemetry/api';

const CTRL_C = 0x03;
// Undoes all that startup turns on while the tap can read a Ctrl+C:
// the truecolor probe's sentinel background, the startup shell's hidden
// cursor, the tap's bracketed paste.
const STARTUP_TERMINAL_RESTORE = `${SGR_RESET}${ANSI.SHOW_CURSOR}${ANSI.DISABLE_BRACKETED_PASTE}`;
// Fast terminals answer the appearance query well inside this; a slower one
// yields the first frame to the standard path rather than paint a theme the
// app would then flip.
const TERMINAL_APPEARANCE_FIRST_PAINT_BUDGET_MS = 150;
const TERMINAL_NUDGE_FIRST_PAINT_BUDGET_MS = 25;

interface TuiBootstrapStartup {
  phases: typeof import('@factory/logging/tracing/startup').StartupPhase;
  beginStartupOperation(phase: StartupPhase): StartupOperationScope;
  runStartupPhase<T>(
    phase: StartupPhase,
    operation: () => T | Promise<T>,
    options?: { attributes?: Attributes }
  ): Promise<T>;
}

/**
 * Marks a promise as observed so its rejection cannot surface as unhandled;
 * for promises whose failure is already reported where it is awaited.
 */
export function observeRejection(promise: Promise<unknown>): void {
  void promise.catch(() => undefined);
}

/** Resolves `undefined` when `promise` has not settled within `ms`. */
function withinBudget<T>(
  promise: Promise<T>,
  ms: number
): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/**
 * The startup frame is only correct for the folder and session the process
 * launched in: flags that change cwd, resume a transcript, overlay settings,
 * or submit a prompt each need the standard first frame.
 */
function isPlainInteractiveLaunch(
  tuiOptions: TuiOptions,
  hasPrompt: boolean
): boolean {
  return (
    !hasPrompt &&
    tuiOptions.settings === undefined &&
    tuiOptions.resume === undefined &&
    tuiOptions.fork === undefined &&
    tuiOptions.last !== true &&
    tuiOptions.cwd === undefined &&
    tuiOptions.worktree === undefined &&
    tuiOptions.worktreeDir === undefined
  );
}

interface BootInputTap {
  /**
   * Hands a copy of the captured bytes to the shell and stops capturing. The
   * tap keeps its own copy until `commit`, so a mount that throws after
   * taking the bytes still hands them back through `release`.
   */
  detach: () => Buffer[];
  /** The shell owns stdin now; the captured bytes are no longer ours. */
  commit: () => void;
  /**
   * Transfer the tap for launches that decide not to mount the shell: the
   * captured keystrokes go back to the head of the stream, which holds them
   * for the eventual raw input owner (login, trust prompt, animation, full
   * app) to read exactly as it would have without the tap. The transfer waits
   * for the probe window to close: a probe still awaiting its reply reads
   * through this tap, and dropping the tap beside a live probe listener would
   * flow the keystrokes into that probe instead. The replies that crossed the
   * tap were consumed by their probes and are not handed on.
   */
  release: () => void;
}

/**
 * Bytes typed before this process reached JS sit in the line discipline's
 * canonical buffer, already echoed by the kernel. Leaving canonical mode
 * releases them to the next read; taking that read synchronously through a
 * private non-blocking descriptor keeps them apart from anything typed
 * afterwards, which raw mode no longer echoes. Where the tty has no such
 * descriptor the drain yields `undefined`: nothing can be told apart there.
 */
function drainCanonicalTypedAhead(): Buffer | undefined {
  // Keep canonical echo erasure on the procfs path. Darwin's private
  // descriptor is for cancellation replies, not for estimating echo rows.
  if (process.platform === 'darwin') return undefined;
  const fd = openStdinTtyNonBlocking();
  if (fd === undefined) return undefined;
  try {
    const parts: Buffer[] = [];
    const buffer = Buffer.alloc(4096);
    for (;;) {
      let read: number;
      try {
        read = readSync(fd, buffer);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EAGAIN') break;
        throw error;
      }
      if (read === 0) break;
      parts.push(Buffer.from(buffer.subarray(0, read)));
    }
    return Buffer.concat(parts);
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/**
 * The sequence that erases what canonical mode echoed for `typedAhead`. Each
 * completed line (Enter arrives as LF after ICRNL) moved the echo down a row,
 * and lines wider than the terminal wrapped; the erase climbs back to the
 * first echoed row and clears from there down. Counting code points only
 * approximates columns: wide glyphs can leave echo behind, and combining
 * marks can erase rows above the echo. Without a drained buffer only the
 * launch line itself is known to be ours.
 */
function canonicalEchoErase(
  typedAhead: Buffer | undefined,
  columns: number | undefined
): string {
  if (typedAhead === undefined || typedAhead.length === 0) return '\r\u001b[K';
  const width = columns && columns > 0 ? columns : Number.POSITIVE_INFINITY;
  const rowsFor = (line: string): number =>
    Math.max(1, Math.ceil([...line].length / width));
  const lines = typedAhead.toString('utf8').split('\n');
  const tail = lines.pop() ?? '';
  const rowsAbove =
    lines.reduce((sum, line) => sum + rowsFor(line), 0) + rowsFor(tail) - 1;
  return rowsAbove > 0 ? `\u001b[${rowsAbove}A\r\u001b[J` : '\r\u001b[K';
}

/**
 * Owns stdin from the first tier of the boot. Raw mode stops the kernel's
 * canonical echo (typed-ahead bytes were painting on the launch line as
 * line-discipline junk) and one `readable` drain keeps every keystroke
 * through the probe window. The terminal probes start only after this tier
 * has decided (`bootInputReady`), hear their replies from every chunk this
 * drain reads, and leave raw mode alone because they did not set it. At
 * shell mount the buffer replays through the shell's parser, which swallows
 * the probe replies interleaved with the typing; on release the same
 * classification strips them before the keystrokes go back to stdin.
 *
 * The tap reads instead of flowing so that the stream never needs `pause()`:
 * once the drain is gone the stream simply stops reading and holds what it
 * has, and the next owner starts it with its own `readable` listener or
 * `resume()`. On Bun a `pause()` followed by that attach in the same turn can
 * leave the next owner without input.
 */
function startBootInputTap(probeWindowClosed: Promise<void>): BootInputTap {
  const stdin = process.stdin;
  const stdout = process.stdout;
  const chunks: Buffer[] = [];
  let state: 'capturing' | 'detached' | 'committed' | 'released' = 'capturing';
  let handedOff = false;
  let replies: ReturnType<typeof feedTerminalInput>;
  const onReadable = (): void => {
    for (
      let chunk: Buffer | null = stdin.read();
      chunk !== null;
      chunk = stdin.read()
    ) {
      const ctrlC = chunk.indexOf(CTRL_C);
      if (ctrlC !== -1) {
        // Raw mode disabled the kernel's SIGINT; give the terminal back first.
        const recognizedAt = performance.now();
        state = 'released';
        stdin.removeListener('readable', onReadable);
        try {
          // process.exit skips exitByUser, so the record ends here.
          endProgramResume();
          // The Ctrl+C is a key, never part of a reply in flight around it.
          replies.hear(chunk.subarray(0, ctrlC));
          giveTerminalBack(
            STARTUP_TERMINAL_RESTORE,
            recognizedAt,
            chunk.subarray(ctrlC + 1)
          );
        } finally {
          process.exit(130);
        }
      }
      replies.hear(chunk);
      chunks.push(chunk);
    }
  };
  const handOff = (): void => {
    if (handedOff) return;
    handedOff = true;
    stdin.removeListener('readable', onReadable);
    replies.stop();
    stdout.write(ANSI.DISABLE_BRACKETED_PASTE);
    if (chunks.length > 0) {
      const keystrokes = stripTerminalResponses(Buffer.concat(chunks));
      chunks.length = 0;
      if (keystrokes.length > 0) stdin.unshift(keystrokes);
    }
  };
  stdin.setRawMode?.(true);
  const typedAhead = drainCanonicalTypedAhead();
  stdout.write(canonicalEchoErase(typedAhead, stdout.columns));
  stdout.write(ANSI.ENABLE_BRACKETED_PASTE);
  replies = feedTerminalInput();
  stdin.on('readable', onReadable);
  // The drained bytes go back to the head of the stream so every listener
  // (this tap, anything already listening) sees the same bytes in the same
  // order it would have without the drain. The stream announces them on the
  // next tick; reading now puts them in the capture before anything else
  // can run.
  if (typedAhead !== undefined && typedAhead.length > 0) {
    stdin.unshift(typedAhead);
    onReadable();
  }
  return {
    detach: () => {
      if (state !== 'capturing') return [];
      state = 'detached';
      stdin.removeListener('readable', onReadable);
      replies.stop();
      return [...chunks];
    },
    commit: () => {
      if (state === 'released') return;
      state = 'committed';
      chunks.length = 0;
    },
    release: () => {
      if (state === 'committed' || state === 'released') return;
      state = 'released';
      void probeWindowClosed.then(handOff);
    },
  };
}

function closeStartupOperationOnFailure<T>(
  promise: Promise<T>,
  operation: StartupOperationScope
): Promise<T> {
  return promise.catch((error) => {
    operation.end({ outcome: StartupOperationOutcome.Error });
    throw error;
  });
}

/**
 * Startup is single-threaded: a dynamic import evaluates its whole module
 * graph on the same thread that must issue requests and echo typing. Shell
 * inputs load alongside the request chain; heavy app imports wait for remote
 * dispatch and the shell's input-idle window.
 */
export function startTuiBootstrap({
  tuiOptions,
  hasPrompt,
  truecolorReady,
  startup,
}: {
  tuiOptions: TuiOptions;
  hasPrompt: boolean;
  truecolorReady: Promise<void>;
  startup: TuiBootstrapStartup;
}): TuiBootstrap {
  const settingsLocalOperation = startup.beginStartupOperation(
    startup.phases.SettingsLocal
  );

  const dotenvReady = import('@/utils/cliDotenv').then(({ loadCliDotenv }) =>
    loadCliDotenv()
  );

  // --- Tier 0: stdin ownership for the startup shell ---

  const shellCandidate =
    isPlainInteractiveLaunch(tuiOptions, hasPrompt) &&
    process.stdin.isTTY === true &&
    process.stdout.isTTY === true &&
    process.env[EnvironmentVariable.FACTORY_DISABLE_EARLY_INPUT_SHELL] !==
      'true' &&
    process.env[EnvironmentVariable.DROID_FORCE_BLOCKING_UPDATE] !== 'true';

  // Closed once the last probe sharing the tap's stream has settled; the
  // appearance chain below resolves it, and the tap cannot hand the stream on
  // before then.
  const probeWindow = Promise.withResolvers<void>();
  // The router awaits whole-process enforcement before entering this action:
  // a re-exec supervisor never reaches here, and its child is already attested.
  const bootInputTapReady: Promise<BootInputTap | undefined> = shellCandidate
    ? dotenvReady
        .then(() => startBootInputTap(probeWindow.promise))
        .catch(() => undefined)
    : Promise.resolve(undefined);
  const bootInputReady = bootInputTapReady.then(() => undefined);

  // --- Remote settings request chain: environment -> certificates -> auth ---

  const environmentReady = (async () => {
    const [{ configureCredentialsStorage }, { getEmbeddedKeytar }] =
      await Promise.all([
        import('@factory/runtime/auth'),
        import('@/utils/keytarEmbedded'),
        dotenvReady,
      ]);
    configureCredentialsStorage({ keytarLoader: getEmbeddedKeytar });
    await import('@/api/init');
    // Every later phase logs. Until the telemetry client owns the sink, the
    // default console sink prints JSON records straight into the terminal.
    await startup.runStartupPhase(startup.phases.TelemetryInit, async () => {
      const { CliTelemetryClient } = await import('@/utils/cliTelemetryClient');
      CliTelemetryClient.initializeSync();
    });
  })();

  const startupLatencyReady = import('@/utils/startupLatency');
  observeRejection(startupLatencyReady);

  const runtimeSettingsReady = (async () => {
    await environmentReady;
    const [
      { MetaError },
      { clearRuntimeSettingsStartupFailure, setRuntimeSettingsStartupFailure },
      environment,
      { formatStartupError },
      { logInfo, logWarn },
      { getRuntimeSettingsPhaseAttributes, resolveRuntimeSettingsPath },
    ] = await Promise.all([
      import('@factory/logging/errors'),
      import('@/services/diagnostics/RuntimeSettingsFailureStore'),
      import('@/environment'),
      import('@/utils/format'),
      import('@factory/logging'),
      import('@/utils/runtimeSettingsBootstrap'),
    ]);

    clearRuntimeSettingsStartupFailure();
    const runtimeSettingsPathInput =
      tuiOptions.settings ?? environment.getRuntimeSettingsPathFromEnv();
    await startup.runStartupPhase(
      startup.phases.RuntimeSettingsPath,
      async () => {
        if (!runtimeSettingsPathInput) return;

        // The overlay path names a file on the user's machine: it goes to the
        // local diagnostics store and the terminal, never into telemetry.
        try {
          const resolvedRuntimeSettingsPath = await resolveRuntimeSettingsPath(
            runtimeSettingsPathInput
          );
          environment.setRuntimeSettingsPathOverride(
            resolvedRuntimeSettingsPath
          );
          clearRuntimeSettingsStartupFailure();
          logInfo('[tui-startup] Runtime settings overlay enabled');
        } catch (error) {
          environment.setRuntimeSettingsPathOverride(undefined);
          setRuntimeSettingsStartupFailure(
            error instanceof MetaError &&
              typeof error.metadata?.path === 'string'
              ? error.metadata.path
              : runtimeSettingsPathInput,
            formatStartupError(error)
          );
          logWarn('[tui-startup] Runtime settings overlay ignored', {
            reason: getErrorKind(error),
          });
        }
      },
      {
        attributes: getRuntimeSettingsPhaseAttributes({
          hasExplicitSettingsFlag: tuiOptions.settings !== undefined,
          runtimeSettingsPath: runtimeSettingsPathInput,
        }),
      }
    );
  })();

  // The phase opens once its prerequisite has settled, so it measures
  // certificate loading and not the environment and telemetry init before it.
  const certificatesReady = environmentReady.then(() =>
    startup.runStartupPhase(startup.phases.Certificates, async () => {
      const { loadSystemCertificates } =
        await import('@/utils/systemCertificates');
      await loadSystemCertificates();
    })
  );

  const authReady = certificatesReady.then(async () => {
    const [
      { getAuthToken },
      { registerOrgIdentityProviders },
      { getRuntimeAuthConfig },
      { Metric },
      { logInfo, logWarn },
      { withStartupLatency },
    ] = await Promise.all([
      import('@factory/runtime/auth'),
      import('@/entrypoints/bootstrap/auth'),
      import('@/environment'),
      import('@factory/logging/metrics/enums'),
      import('@factory/logging'),
      startupLatencyReady,
    ]);

    // Local-only: installs callbacks that resolve the identity lazily, so a
    // failed token read must not skip it.
    registerOrgIdentityProviders(getRuntimeAuthConfig);

    const token = await withStartupLatency(
      Metric.CLI_STARTUP_AUTH_TOKEN_LATENCY,
      () => getAuthToken(getRuntimeAuthConfig()),
      // Never export a digest of credential material; presence is enough.
      (result) => ({ status: result ? 'present' : 'missing' })
    );
    if (token) {
      logInfo('[tui-startup] Valid auth');
    } else {
      logWarn('[tui-startup] Invalid auth');
    }
  });

  const authSettled = authReady.then(
    () => undefined,
    () => undefined
  );

  const featureFlagsReady = authReady
    .then(async () => {
      const [
        { fetchFeatureFlags },
        { Metric },
        { logWarn },
        { withStartupLatency },
        { StartupOperationJoin },
      ] = await Promise.all([
        import('@factory/runtime/feature-flags'),
        import('@factory/logging/metrics/enums'),
        import('@factory/logging'),
        startupLatencyReady,
        import('@factory/logging/tracing/startup'),
      ]);
      return withStartupLatency(
        Metric.CLI_STARTUP_FEATURE_FLAGS_WARM_LATENCY,
        () => fetchFeatureFlags(),
        {},
        {
          join: StartupOperationJoin.Detached,
          phase: startup.phases.FeatureFlagsWarm,
          stateDigest: (flags) => flags,
        }
      ).catch((error) => {
        logWarn('[tui-startup] Failed to fetch feature flags', {
          reason: getErrorKind(error),
        });
      });
    })
    .catch(() => undefined);

  void featureFlagsReady
    .then(async () => {
      const { latchDroidsViewFlag } =
        await import('@/services/droids-view/droidState');
      latchDroidsViewFlag();
    })
    .catch(() => undefined);

  const settingsLocal = Promise.withResolvers<SettingsHierarchyLevel[]>();
  let skipTerminalAppearance = false;
  const settingsReady = closeStartupOperationOnFailure(
    Promise.all([environmentReady, runtimeSettingsReady]).then(async () => {
      const [
        { settingsService },
        { registerCustomerHostedDeploymentProvider },
        { getRuntimeAuthConfig },
      ] = await Promise.all([
        import('@/services/SettingsService'),
        import('@/entrypoints/bootstrap/auth'),
        import('@/environment'),
      ]);
      // Settings resolve here before the auth chain registers its providers.
      registerCustomerHostedDeploymentProvider(getRuntimeAuthConfig);
      await settingsService.initialize({
        remoteReady: authSettled,
        readinessGate: featureFlagsReady,
        localStartupOperation: settingsLocalOperation,
        onLocalHydrated: settingsLocal.resolve,
      });
      const savedTheme = settingsService.getSettings().general?.theme;
      skipTerminalAppearance = Boolean(
        savedTheme && savedTheme !== BuiltInThemeName.Auto
      );
    }),
    settingsLocalOperation
  );
  // A failure before the local reads finish never reaches the callback.
  void settingsReady.catch(settingsLocal.reject);
  const settingsLocalReady = settingsLocal.promise;

  // Keeps connected account providers in user settings in step with their
  // connections, and rechecks them, their models and the member's user
  // servers (cloud) while the TUI runs.
  void settingsReady
    .then(async () => {
      const {
        SettingsManager,
        startPeriodicConnectedModelProvidersRefresh,
        syncConnectedModelProviders,
      } = await import('@factory/runtime/settings');
      startPeriodicConnectedModelProvidersRefresh(async () => {
        await SettingsManager.getInstance().refreshUserCloudMcpServers();
        await syncConnectedModelProviders();
      });
      await syncConnectedModelProviders();
    })
    .catch(() => undefined);

  // Once auth has settled, every remote load's chain is running and one
  // macrotask turn lets each reach its first I/O. The flags and settings
  // chains re-read the credentials the auth tier just loaded; because
  // `CredentialsStorage` serves an unchanged file from memory those chains
  // stay microtask-only, so that turn brings each request to `fetch` (pinned
  // by runtime/auth's firstRequestDispatch test) and the module evaluation
  // below runs inside the flight rather than ahead of it. The gate is still
  // a timing heuristic, not a dispatch signal: processes that never dispatch
  // (airgap, snapshot flags, a stale-while-revalidate hit) release through
  // the same turn, so it is named for what it observes.
  const remoteLoadsStarted = authSettled.then(
    () =>
      new Promise<void>((resolve) => {
        setImmediate(resolve);
      })
  );
  // --- Terminal probe chain: stdin-bound, sequenced behind truecolor ---

  const terminalCapabilitiesReady = Promise.all([
    truecolorReady,
    bootInputReady,
  ]).then(() =>
    startup
      .runStartupPhase(startup.phases.TerminalCapabilityProbe, async () => {
        const { probeTerminalCapabilities } =
          await import('@/utils/terminalCapabilityProbe');
        await probeTerminalCapabilities();
      })
      .catch(() => undefined)
  );
  // `finally` runs before this promise settles, so the tap's handoff precedes
  // every consumer that joins the probes here (run.ts before it mounts input).
  const terminalAppearanceReady = terminalCapabilitiesReady
    .then(async () => {
      // Skip only when settings have already resolved a fixed theme. Otherwise
      // overlap the query with settings; run.ts still joins all probe cleanup.
      if (skipTerminalAppearance) {
        return TerminalAppearance.Unknown;
      }

      const operation = startup.beginStartupOperation(
        startup.phases.TerminalAppearance
      );
      try {
        const terminalAppearanceDetector =
          await import('@/utils/terminalAppearanceDetector');
        const appearance = await operation.runInContext(async () => {
          try {
            return await terminalAppearanceDetector.detectTerminalAppearance();
          } catch (error) {
            const { logWarn } = await import('@factory/logging');
            logWarn('[tui-startup] Terminal appearance detection failed', {
              reason: getErrorKind(error),
            });
            return TerminalAppearance.Unknown;
          }
        });
        operation.end({
          outcome: StartupOperationOutcome.Success,
          attributes: {
            [SpanAttribute.FACTORY_STARTUP_TERMINAL_APPEARANCE]: appearance,
          },
        });
        return appearance;
      } catch (error) {
        operation.end({ outcome: StartupOperationOutcome.Error });
        throw error;
      }
    })
    .finally(probeWindow.resolve);
  observeRejection(terminalAppearanceReady);

  // Translations are local shell input, not an auth consumer. Non-shell
  // launches keep this module work behind the remote request chain.
  const i18nReady = (
    shellCandidate ? environmentReady : remoteLoadsStarted
  ).then(() =>
    startup.runStartupPhase(startup.phases.I18nDefault, async () => {
      const { initI18n } = await import('@/i18n');
      initI18n();
    })
  );

  // Full-fidelity probe (tmux and parent-process inspection included), so a
  // completed setup is never nudged. It needs the kitty answer (a terminal
  // that speaks the protocol gets no tip) and i18n for the copy.
  const terminalNudgeTextReady: Promise<string | undefined> = Promise.all([
    terminalCapabilitiesReady,
    i18nReady,
  ])
    .then(() =>
      startup.runStartupPhase(startup.phases.TerminalSetupProbe, async () => {
        const { resolveTerminalSetupNudgeText } =
          await import('@/utils/terminalSetup');
        return resolveTerminalSetupNudgeText({ includeCtrlEnter: true });
      })
    )
    .catch(() => undefined);

  // --- Shell tier: paint the raw composer once its inputs are local-complete ---

  // Joins the probes (their replies travel through the tap), the local
  // settings hierarchy (theme, animation, trust), and i18n (placeholder and
  // header copy). Everything the shell paints is read from the same owners
  // the React header and composer read, so the handoff cannot move a cell.
  const earlyShellReady: Promise<EarlyInputShellHandle | undefined> =
    bootInputTapReady.then(async (tap) => {
      if (!tap) return undefined;
      try {
        const [levels] = await Promise.all([
          settingsLocalReady,
          terminalCapabilitiesReady,
          i18nReady,
        ]);
        const eligible = await startup.runStartupPhase(
          startup.phases.EarlyShellEligibility,
          async () => {
            const [
              { hasPersistedCredentialsSync },
              {
                isAgentMachine,
                isFolderTrustGranted,
                mergeHierarchyWithSessionDefaults,
              },
              { LogoAnimationMode },
              { getUserTrustedFoldersFromHierarchy, resolveLogoAnimation },
              { getFolderTrustService },
            ] = await Promise.all([
              import('@factory/runtime/auth/credentials/presence'),
              import('@factory/runtime/settings'),
              import('@factory/common/cli'),
              import('@/services/SettingsService'),
              import('@/services/FolderTrustService'),
            ]);
            const settings = mergeHierarchyWithSessionDefaults(levels);
            const logoAnimation = resolveLogoAnimation(settings);
            if (
              logoAnimation === LogoAnimationMode.Once ||
              logoAnimation === LogoAnimationMode.Always
            ) {
              return undefined;
            }
            // Narrower than the auth chain on purpose: an API key or a
            // persisted credential means login will not own the first frame.
            const apiKey =
              process.env[EnvironmentVariable.FACTORY_API_KEY]?.trim() ?? '';
            if (apiKey.length === 0 && !hasPersistedCredentialsSync()) {
              return undefined;
            }
            // The trust prompt owns the first frame of an untrusted folder.
            // User-level trust only (the project level is attacker-controlled
            // for this threat model); any uncertainty fails closed to the
            // standard path.
            const trustRoot = getFolderTrustService().getTrustRootForPath(
              process.cwd()
            );
            if (
              !isAgentMachine(process.env) &&
              !isFolderTrustGranted({
                trustRoot,
                trustedFolders: getUserTrustedFoldersFromHierarchy(levels),
              })
            ) {
              return undefined;
            }
            return settings;
          }
        );
        if (!eligible) {
          tap.release();
          return undefined;
        }

        const shellImports = await startup.runStartupPhase(
          startup.phases.EarlyShellImport,
          async () => {
            const [
              { resolveOverrideTerminalColors },
              { applyStartupTheme },
              { primeStartupCommandCatalogFromDisk },
              { startEarlyInputShell },
              { getEnv },
              { recordStartupBoundary },
            ] = await Promise.all([
              import('@/services/SettingsService'),
              import('@/theme/ThemeEngine'),
              import('@/commands/commandCatalogStartup'),
              import('@/components/RawEarlyInputShell'),
              import('@/environment'),
              startupLatencyReady,
            ]);
            return {
              resolveOverrideTerminalColors,
              applyStartupTheme,
              primeStartupCommandCatalogFromDisk,
              startEarlyInputShell,
              getEnv,
              recordStartupBoundary,
            };
          }
        );

        // Header skills count comes from the per-cwd catalog disk cache; the
        // launch cwd is final for every shell-eligible launch.
        const catalogPrimeReady = startup.runStartupPhase(
          startup.phases.CommandsSkillsPrime,
          shellImports.primeStartupCommandCatalogFromDisk
        );

        const theme = eligible.general?.theme;
        let appearance: Awaited<typeof terminalAppearanceReady> | undefined;
        if (!theme || theme === BuiltInThemeName.Auto) {
          appearance = await withinBudget(
            terminalAppearanceReady,
            TERMINAL_APPEARANCE_FIRST_PAINT_BUDGET_MS
          );
          // A pending probe can still change Auto's palette at handoff; a
          // completed Unknown uses the same canonical theme in both paints.
          if (appearance === undefined) {
            tap.release();
            return undefined;
          }
        }
        shellImports.applyStartupTheme({
          theme,
          overrideTerminalColors:
            shellImports.resolveOverrideTerminalColors(eligible),
          appearance,
        });

        await catalogPrimeReady;
        // A tip that arrives after this paints as a row the app adds later,
        // not as a handoff jump: the app's first commit repeats this decision.
        const terminalNudgeText = await withinBudget(
          terminalNudgeTextReady,
          TERMINAL_NUDGE_FIRST_PAINT_BUDGET_MS
        );

        // Ownership handover inside one synchronous section: the tap detaches
        // with its buffer and the shell replays that buffer through its parser
        // before attaching its own listener, so no chunk is double-applied and
        // the first painted frame already carries the typed-ahead draft.
        const shell = await startup.runStartupPhase(
          startup.phases.EarlyShellMount,
          () =>
            shellImports.startEarlyInputShell({
              queuedChunks: tap.detach(),
              terminalNudgeText,
              tuiDebug: shellImports.getEnv().extras.tuiDebug,
            })
        );
        shellImports.recordStartupBoundary('shell_paint');
        shell.commitBootInput();
        tap.commit();
        return shell;
      } catch (error) {
        tap.release();
        const { logWarn } = await import('@factory/logging');
        logWarn('[tui-startup] Startup shell skipped', { cause: error });
        return undefined;
      }
    });

  // --- Deferred module work: evaluated while the requests are in flight ---

  // Let the first keystrokes echo before heavy imports occupy the thread.
  // The shell owns the bounded idle window; skipped shells add no wait.
  const deferredModulesReady = remoteLoadsStarted
    .then(() => earlyShellReady)
    .then((shell) => shell?.inputIdle);

  // Provider wiring on the already-initialized client. The request chain has
  // evaluated every module below by the time it dispatches, so this is not a
  // traced phase. Every failure here degrades observability only, so each is
  // a warning with a bounded reason, never an exception report.
  const telemetryReady = deferredModulesReady.then(async () => {
    await environmentReady;
    const { logWarn } = await import('@factory/logging');
    try {
      const [
        {
          CliTelemetryClient,
          setFactoryTierProvider,
          setMissionIdProvider,
          setMissionV2IdentityProvider,
        },
        { getAuthToken },
        { SettingsManager },
        { getRuntimeAuthConfig },
        { getSessionService },
      ] = await Promise.all([
        import('@/utils/cliTelemetryClient'),
        import('@factory/runtime/auth'),
        import('@factory/runtime/settings'),
        import('@/environment'),
        import('@/services/SessionService'),
      ]);
      CliTelemetryClient.getInstance().setAuthTokenGetter(() =>
        getAuthToken(getRuntimeAuthConfig())
      );
      setFactoryTierProvider(() => SettingsManager.getInstance().getOrgTier());

      // Construct SessionService eagerly so telemetry tag resolution cannot
      // lazily build it while logging is already in progress.
      const sessionService = getSessionService();
      setMissionIdProvider(() => sessionService.getActiveMissionStateId());
      setMissionV2IdentityProvider(() => sessionService.getMissionV2Identity());
    } catch (error) {
      logWarn('[tui-startup] Failed to wire telemetry providers', {
        reason: getErrorKind(error),
      });
    }

    void import('@/sentry.config')
      .then(({ initSentry }) => initSentry())
      .catch((error: unknown) => {
        logWarn('[tui-startup] Sentry initialization skipped', {
          reason: getErrorKind(error),
        });
      });
    void import('@/telemetry/reactRenderWarningMonitor')
      .then(({ installReactRenderWarningTelemetry }) =>
        installReactRenderWarningTelemetry()
      )
      .catch((error: unknown) => {
        logWarn('[tui-startup] React render warning monitor not installed', {
          reason: getErrorKind(error),
        });
      });
  });

  const tracingReady = deferredModulesReady.then(() =>
    startup.runStartupPhase(startup.phases.TracingInit, async () => {
      await environmentReady;
      const [{ initCliTracing }, { classifyCliClientSurface }] =
        await Promise.all([
          import('@/telemetry/system/initCliTracing'),
          import('@/telemetry/system/cliClientSurface'),
        ]);
      await initCliTracing({ clientSurface: classifyCliClientSurface() });
    })
  );

  const appendSystemPromptReady = deferredModulesReady.then(() =>
    startup.runStartupPhase(startup.phases.AppendSystemPrompt, async () => {
      await environmentReady;
      const [
        { resolveAppendSystemPromptText },
        { getInheritedAppendSystemPrompt, setAppendSystemPromptForChildren },
        { getExecRuntimeConfig },
      ] = await Promise.all([
        import('@/utils/appendSystemPromptArgs'),
        import('@/environment'),
        import('@/services/ExecRuntimeConfigService'),
      ]);
      const appendSystemPromptText =
        (await resolveAppendSystemPromptText({
          appendSystemPrompt: tuiOptions.appendSystemPrompt ?? null,
          appendSystemPromptFile: tuiOptions.appendSystemPromptFile ?? null,
        })) ??
        getInheritedAppendSystemPrompt() ??
        null;
      if (!appendSystemPromptText) return;

      setAppendSystemPromptForChildren(appendSystemPromptText);
      getExecRuntimeConfig().setAppendSystemPrompt(appendSystemPromptText);
    })
  );

  const hostIdentityReady = deferredModulesReady.then(() => {
    const hostIdentityLocalOperation = startup.beginStartupOperation(
      startup.phases.HostIdentityLocal
    );
    return closeStartupOperationOnFailure(
      environmentReady.then(async () => {
        const { initializeRegisteredCliHostIdentityTelemetry } =
          await import('@/utils/initializeCliHostIdentity');
        await initializeRegisteredCliHostIdentityTelemetry({
          entrypoint: 'tui-startup',
          registrationReady: authReady,
          localStartupOperation: hostIdentityLocalOperation,
        });
      }),
      hostIdentityLocalOperation
    );
  });

  const localReady = Promise.all([
    telemetryReady,
    tracingReady,
    i18nReady,
    runtimeSettingsReady,
    appendSystemPromptReady,
    hostIdentityReady,
  ]).then(() => undefined);

  const toolsModuleReady = deferredModulesReady.then(async () => {
    // Keep the tool graph out of the same turn as local bootstrap imports.
    // The raw shell must get a chance to echo pending input between them.
    await localReady;
    await delay(0);
    return startup.runStartupPhase(
      startup.phases.ToolsModuleImport,
      () => import('@/tools/tui')
    );
  });
  observeRejection(toolsModuleReady);

  observeRejection(localReady);
  observeRejection(authReady);
  observeRejection(settingsLocalReady);
  observeRejection(settingsReady);

  return {
    localReady,
    authReady,
    settingsLocalReady,
    settingsReady,
    featureFlagsReady,
    deferredModulesReady,
    bootInputReady,
    terminalAppearanceReady,
    toolsModuleReady,
    terminalNudgeTextReady,
    earlyShellReady,
  };
}
