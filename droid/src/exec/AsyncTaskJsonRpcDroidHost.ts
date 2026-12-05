import {
  DroidConnectionEndedError,
  ProcessExitError,
} from '@factory/droid-sdk';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { OtelTracing } from '@factory/logging/tracing';
import {
  getStartupTraceRecorder,
  SpanName,
  StartupOperationJoin,
  StartupPhase,
} from '@factory/logging/tracing/startup';

import { getRuntimeSettingsPathFromEnv } from '@/environment';
import { hostJsonRpcSession } from '@/exec/runStreamingJsonRpcExec';
import type { InProcessDroidAgentHostFactory } from '@/exec/types';
import { InMemoryWire } from '@/exec/wire/InMemoryWire';
import {
  AgentRuntimeScope,
  agentRuntimeIdentity,
  runInAgentRuntimeScope,
  runOutsideAgentRuntimeScope,
  runWithAgentRuntimeScope,
} from '@/runtime/agent/AgentRuntimeScope';
import { getAgentSettingsManager } from '@/runtime/agent/AgentRuntimeSettings';
import { AgentCrashSignal } from '@/runtime/agent/enums';
import { getOwnedProcessHost } from '@/runtime/agent/OwnedProcessHost';
import type { AgentRuntimeIdentityOptions } from '@/runtime/agent/types';
import { requiresSubprocessForSandbox } from '@/sandbox/wholeProcessSandboxSettings';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import { runSessionEndHooksAtAgentEnd } from '@/services/SessionService';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { ExitStage } from '@/utils/enums';
import { holdAgentWorkingDirectory } from '@/utils/sessionCwd';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';

import type {
  DroidAgentDaemonConnection,
  DroidAgentHost,
  DroidAgentHostOptions,
} from '@factory/daemon-core/same-process';
import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';

const IN_PROCESS_AGENT_SHUTDOWN_TIMEOUT_MS = 5_000;

const liveHosts = new Set<{ terminateForHostShutdown(): Promise<void> }>();

let liveHostShutdownHookRegistered = false;

/**
 * Host shutdown would otherwise end every in-process agent mid-turn without
 * running its teardown. Each agent ends the way a process-hosted child in the
 * same process group would under the host's signal (a SIGTERM exit its owner
 * observes, not a graceful close that lets the turn report completion),
 * bounded so a stuck agent cannot hold the process open.
 */
async function closeLiveHostsForShutdown(): Promise<void> {
  // The turn an exit interrupted records its cancellation only if the
  // interrupt reaches it first; its owner-loss path otherwise freezes it.
  await getShutdownCoordinator().waitForTurnCancellation();
  const hosts = [...liveHosts];
  let resolveTimeout: (value: undefined) => void = () => {};
  const timeout = new Promise<undefined>((resolve) => {
    resolveTimeout = resolve;
  });
  const timer = setTimeout(
    () => resolveTimeout(undefined),
    IN_PROCESS_AGENT_SHUTDOWN_TIMEOUT_MS
  );
  timer.unref?.();
  const results = await Promise.race([
    Promise.allSettled(hosts.map((host) => host.terminateForHostShutdown())),
    timeout,
  ]).finally(() => clearTimeout(timer));
  if (!results) {
    logWarn('[Daemon] In-process agents did not close', {
      count: liveHosts.size,
      timeout: IN_PROCESS_AGENT_SHUTDOWN_TIMEOUT_MS,
    });
    return;
  }
  for (const result of results) {
    if (result.status === 'rejected') {
      logWarn('[Daemon] In-process agent close failed', {
        cause: result.reason,
      });
    }
  }
}

/**
 * An in-process agent ending stands in for a process-hosted child exiting,
 * and an exiting process drains its system traces and logs on shutdown.
 * Without this, the agent's telemetry waits on the host's periodic exports
 * (twenty seconds for logs) and is lost if the host dies first. The flush
 * never delays the owner observing the end.
 */
function flushEndedAgentTelemetry(): void {
  void Promise.allSettled([
    Promise.resolve().then(() => OtelTracing.forceFlush()),
    Promise.resolve().then(() => CliTelemetryClient.getInstance().forceFlush()),
  ]);
}

function trackLiveHost(host: {
  terminateForHostShutdown(): Promise<void>;
}): void {
  liveHosts.add(host);
  if (liveHostShutdownHookRegistered) return;
  liveHostShutdownHookRegistered = true;
  // The owning process's host, not the calling agent's: this hook belongs to
  // the process that holds every in-process agent.
  getOwnedProcessHost().registerShutdownHook(
    'in-process-agents',
    closeLiveHostsForShutdown,
    {
      priority: SHUTDOWN_HOOK_PRIORITY.InProcessAgents,
      timeoutMs: IN_PROCESS_AGENT_SHUTDOWN_TIMEOUT_MS,
    }
  );
}

interface SpareHostClaim {
  daemonConnection: DroidAgentDaemonConnection;
  skipPermissionsUnsafe: boolean;
}

class AsyncTaskJsonRpcDroidHost implements DroidAgentHost {
  private readonly messageHandlers = new Set<
    (message: JsonRpcMessage) => void
  >();

  private readonly errorHandlers = new Set<(error: Error) => void>();

  private readonly wire = new InMemoryWire();

  private readonly readiness = Promise.withResolvers<void>();

  /** Settles when the hosted session does, before its scope is disposed. */
  private sessionEnded: Promise<void> | undefined;

  private runPromise: Promise<void> | undefined;

  private connectPromise: Promise<void> | undefined;

  private closePromise: Promise<void> | undefined;

  private connecting = false;

  private connected = false;

  private closed = false;

  private released = false;

  private startupError: Error | undefined;

  private exitError: ProcessExitError | undefined;

  constructor(
    private readonly runtimeScope: AgentRuntimeScope,
    private readonly skipPermissionsUnsafe = false
  ) {
    void this.readiness.promise.catch(() => {});
    trackLiveHost(this);
    runtimeScope.processHost.bindLifecycle({
      exit: (exitCode) => {
        this.terminateAsProcess(
          new ProcessExitError(
            `Droid process exited unexpectedly (exit code ${exitCode})`,
            { exitCode }
          )
        );
        return Promise.resolve();
      },
      crash: (signal) => {
        const processSignal =
          signal === AgentCrashSignal.Abort ? 'SIGABRT' : signal;
        this.terminateAsProcess(
          new ProcessExitError(`Droid process was killed (${processSignal})`, {
            signal: processSignal,
          })
        );
      },
    });
    this.wire.onOutbound((message) => {
      // A process that has exited cannot write anything more.
      if (this.exitError) return;
      runOutsideAgentRuntimeScope(() => {
        for (const handler of this.messageHandlers) {
          handler(message);
        }
      });
    });
  }

  connect(): Promise<void> {
    if (this.closed || this.released || this.connecting || this.runPromise) {
      return Promise.reject(
        new MetaError('Async-task Droid host is already started')
      );
    }

    this.connecting = true;
    this.connectPromise = this.connectOnce();
    return this.connectPromise;
  }

  private async connectOnce(): Promise<void> {
    try {
      if (this.closed) {
        this.releaseOnce();
        throw new MetaError('Async-task Droid host closed during startup');
      }
      runInAgentRuntimeScope(this.runtimeScope, () => {
        getExecRuntimeConfig().setSkipAllConfirmations(
          this.skipPermissionsUnsafe
        );
      });
      const session = hostJsonRpcSession({
        wire: this.wire,
        runtimeScope: this.runtimeScope,
        onReady: () => {
          if (this.closed) {
            this.wire.closeFromPeer();
            return;
          }
          this.connected = true;
          this.readiness.resolve();
        },
      });
      this.sessionEnded = session.then(
        () => undefined,
        () => undefined
      );
      this.runPromise = session
        .finally(async () => {
          this.connected = false;
          // A session can end with no close: its inactivity window runs out,
          // its transport is lost or replaced, the host exits, or the Task it
          // ran finishes. It still owes its SessionEnd hooks, which resolve
          // their services through the scope, so they run before it is
          // disposed. A close that already ran them leaves none owed. They
          // get what a host's shutdown gives its agents, the time an agent in
          // its own process has before its owner kills it.
          await runWithAgentRuntimeScope(this.runtimeScope, () =>
            runSessionEndHooksAtAgentEnd(IN_PROCESS_AGENT_SHUTDOWN_TIMEOUT_MS)
          );
        })
        .finally(async () => {
          try {
            await this.runtimeScope.dispose();
          } finally {
            this.releaseOnce();
            flushEndedAgentTelemetry();
          }
        })
        .catch((error) => {
          const hostError =
            error instanceof Error ? error : new MetaError(String(error));
          this.startupError = hostError;
          this.readiness.reject(hostError);
          runOutsideAgentRuntimeScope(() => {
            for (const handler of this.errorHandlers) {
              handler(hostError);
            }
          });
        });
    } finally {
      this.connecting = false;
    }

    await Promise.race([
      this.readiness.promise,
      this.runPromise.then(() => {
        throw (
          this.startupError ??
          new MetaError('Async-task Droid host stopped during startup')
        );
      }),
    ]);
  }

  /**
   * Gives the agent's owner the same outcome a process host reports when its
   * child exits on its own: a sticky ProcessExitError, then teardown.
   */
  private terminateAsProcess(error: ProcessExitError): void {
    if (this.exitError || this.closed) return;
    this.exitError = error;
    this.connected = false;
    this.readiness.reject(error);
    runOutsideAgentRuntimeScope(() => {
      for (const handler of this.errorHandlers) {
        handler(error);
      }
    });
    runInAgentRuntimeScope(this.runtimeScope, () => {
      this.wire.closeFromPeer();
    });
  }

  async terminateForHostShutdown(): Promise<void> {
    if (!this.runPromise) {
      await this.close();
      return;
    }
    this.terminateAsProcess(
      new ProcessExitError('Droid process was killed (SIGTERM)', {
        signal: 'SIGTERM',
      })
    );
    await this.waitForSessionEnd(this.runPromise);
  }

  /**
   * The agent has ended once its session settles. Disposing its scope then
   * reaps what it owned, such as MCP servers and tool processes; a handed-off
   * exit leaves that to its courier, which reaps whatever is still running,
   * instead of waiting out a server that ignores SIGTERM.
   */
  private async waitForSessionEnd(run: Promise<void>): Promise<void> {
    await this.sessionEnded;
    await getShutdownCoordinator().withinExitStage(ExitStage.Trigger, run);
  }

  /**
   * Bind a host built ahead of its session to the session claiming it. The
   * runner is already idling on the wire; this attributes the scope and
   * applies the launch's permission mode.
   */
  claim({ daemonConnection, skipPermissionsUnsafe }: SpareHostClaim) {
    if (!this.connected || this.closed) {
      throw new MetaError('Async-task Droid host is not available to claim');
    }
    runInAgentRuntimeScope(this.runtimeScope, () => {
      getExecRuntimeConfig().setSkipAllConfirmations(skipPermissionsUnsafe);
      this.runtimeScope.bindDaemonConnection(daemonConnection);
    });
  }

  send(message: JsonRpcMessage): Promise<void> {
    if (this.exitError) {
      throw this.exitError;
    }
    if (!this.connected) {
      throw new DroidConnectionEndedError(
        'Async-task Droid host is not connected'
      );
    }
    runInAgentRuntimeScope(this.runtimeScope, () => {
      this.wire.deliverInbound(message);
    });
    return Promise.resolve();
  }

  onMessage(handler: (message: JsonRpcMessage) => void): void {
    this.messageHandlers.add(handler);
  }

  onError(handler: (error: Error) => void): void {
    this.errorHandlers.add(handler);
  }

  close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }

    this.closed = true;
    this.closePromise = this.closeOnce();
    return this.closePromise;
  }

  private async closeOnce(): Promise<void> {
    if (this.connectPromise && !this.runPromise) {
      await this.connectPromise.catch(() => undefined);
    }

    if (!this.runPromise) {
      this.wire.dispose();
      this.messageHandlers.clear();
      this.errorHandlers.clear();
      this.releaseOnce();
      await this.runtimeScope.dispose();
      return;
    }

    runInAgentRuntimeScope(this.runtimeScope, () => {
      this.wire.closeFromPeer();
    });
    await this.waitForSessionEnd(this.runPromise);
    this.wire.dispose();
    this.messageHandlers.clear();
    this.errorHandlers.clear();
  }

  get isConnected(): boolean {
    return this.connected;
  }

  private releaseOnce(): void {
    if (this.released) {
      return;
    }
    this.released = true;
    liveHosts.delete(this);
  }
}

/**
 * Module graph the hosted runner loads lazily on its first session. Evaluated
 * while the spare is built so the first session of a new daemon does no
 * module evaluation on its critical path. Imports only: tool hydration and
 * MCP startup stay with the session that owns them.
 */
function preloadHostedSessionModules(): Promise<unknown> {
  return Promise.all([
    import('@/tools/tui'),
    import('@/commands'),
    import('@/skills/builtin'),
  ]);
}

function runtimeIdentityOptions(
  options: AgentRuntimeIdentityOptions
): AgentRuntimeIdentityOptions {
  return {
    cwd: options.cwd,
    // A process host inherits the daemon's settings overlay through its env.
    runtimeSettingsPath:
      options.runtimeSettingsPath ??
      getRuntimeSettingsPathFromEnv() ??
      undefined,
    runtimeSettingsAuthority: options.runtimeSettingsAuthority,
    useSharedIdeContext: options.useSharedIdeContext,
  };
}

function admitsInProcess(scope: AgentRuntimeScope): Promise<boolean> {
  return runWithAgentRuntimeScope(scope, async () => {
    const requiresSubprocess = await requiresSubprocessForSandbox({
      cwd: scope.cwd,
      runtimeSettingsPathInput: scope.runtimeSettingsPath,
      persistRuntimeSettingsPathToEnvironment: false,
    });
    return !requiresSubprocess;
  });
}

/**
 * Releases a spare that will not be served. The failure that retired it is
 * the one the caller reports; a failure of the release itself is logged so
 * it is not lost behind that error.
 */
async function discardSpare(spare: {
  host?: AsyncTaskJsonRpcDroidHost;
  scope: AgentRuntimeScope;
}): Promise<void> {
  try {
    await (spare.host ? spare.host.close() : spare.scope.dispose());
  } catch (error) {
    logWarn('[Daemon] Failed to release a discarded spare Droid host', {
      cause: error,
    });
  }
}

/**
 * The runner's construction is main-thread CPU. Rebuilding the spare while
 * the session that just claimed it initializes would interleave that CPU
 * with the session's own startup, so rebuilds wait for the session to get
 * under way.
 */
const SPARE_REBUILD_DELAY_MS = 1_000;

interface SpareHost {
  host: AsyncTaskJsonRpcDroidHost;
  scope: AgentRuntimeScope;
  stopWatchingSettings: () => void;
}

export function createDroidAgentHostFactory(): InProcessDroidAgentHostFactory {
  // At most one connected, unclaimed host, built for one runtime identity.
  let keepSpare = false;
  let spare: SpareHost | undefined;
  let spareBuild: Promise<void> | undefined;
  let rebuildTimer: NodeJS.Timeout | undefined;
  // The identity the latest request asked a spare for. A parked spare that a
  // settings edit retires rebuilds this, not its own: a launch elsewhere may
  // have asked for another since it was built.
  let wanted: AgentRuntimeIdentityOptions | undefined;

  const hasSpare = (identity: string): boolean =>
    spare !== undefined &&
    agentRuntimeIdentity(spare.scope) === identity &&
    spare.host.isConnected;

  const forgetSpare = (): SpareHost | undefined => {
    const forgotten = spare;
    spare = undefined;
    forgotten?.stopWatchingSettings();
    return forgotten;
  };

  const retireSpare = async (): Promise<void> => {
    await forgetSpare()?.host.close();
  };

  const buildSpareHost = async (
    options: AgentRuntimeIdentityOptions,
    onSettingsChanged: () => void
  ): Promise<void> => {
    const scope = new AgentRuntimeScope({
      ...options,
      daemonConnection: 'pending',
    });
    let host: AsyncTaskJsonRpcDroidHost | undefined;
    try {
      if (!(await admitsInProcess(scope))) {
        await scope.dispose();
        return;
      }
      host = new AsyncTaskJsonRpcDroidHost(scope);
      await host.connect();
      await preloadHostedSessionModules();
      if (!host.isConnected || !keepSpare) {
        await host.close();
        return;
      }
      // Trust and sandbox policy resolve through this scope's settings
      // manager; a spare built under the previous resolution is replaced.
      const settingsManager = runInAgentRuntimeScope(scope, () =>
        getAgentSettingsManager()
      );
      const onChanged = () => {
        if (spare?.host !== host) return;
        void retireSpare().catch((error) => {
          logWarn('[Daemon] Failed to retire spare Droid host', {
            cause: error,
          });
        });
        onSettingsChanged();
      };
      // Nothing else subscribes this manager before a session initializes,
      // and it only emits once its folder watcher invalidates the cache.
      settingsManager.enableWatching();
      settingsManager.on('settings-changed', onChanged);
      spare = {
        host,
        scope,
        stopWatchingSettings: () =>
          settingsManager.off('settings-changed', onChanged),
      };
      logInfo('[Daemon] Spare Droid host ready');
    } catch (error) {
      await discardSpare({ host, scope });
      throw error;
    }
  };

  const buildSpare = async (
    options: AgentRuntimeIdentityOptions,
    onSettingsChanged: () => void
  ): Promise<void> => {
    if (hasSpare(agentRuntimeIdentity(options))) return;
    await retireSpare();
    await getStartupTraceRecorder().runOperation(
      {
        name: SpanName.CLI_STARTUP_PHASE,
        phase: StartupPhase.DaemonSpareHostWarm,
        join: StartupOperationJoin.Detached,
      },
      () => buildSpareHost(options, onSettingsChanged)
    );
  };

  /**
   * Keep one spare for this identity. Builds run one at a time and a request
   * for the identity already held is a no-op. With a delay, the build waits
   * for the requesting session to get under way (and a later request within
   * the delay supersedes it).
   */
  const scheduleSpare = (
    options: AgentRuntimeIdentityOptions,
    delayMs = 0
  ): Promise<void> => {
    if (!keepSpare) return Promise.resolve();
    wanted = options;
    // Requests arrive inside the requesting launch's scope, or the retiring
    // spare's (its settings manager emits in the context it was built in);
    // the build must not inherit either.
    return runOutsideAgentRuntimeScope(() => {
      if (delayMs > 0) {
        clearTimeout(rebuildTimer);
        rebuildTimer = setTimeout(() => {
          rebuildTimer = undefined;
          scheduleSpare(options).catch((error) => {
            logWarn('[Daemon] Failed to rebuild spare Droid host', {
              cause: error,
            });
          });
        }, delayMs);
        rebuildTimer.unref();
        return Promise.resolve();
      }
      const build = (spareBuild ?? Promise.resolve()).then(() =>
        buildSpare(options, () => {
          void scheduleSpare(wanted ?? options, SPARE_REBUILD_DELAY_MS);
        })
      );
      spareBuild = build.catch(() => undefined);
      return build;
    });
  };

  /**
   * Hand the spare to a launch with the same runtime identity. Resolves
   * undefined whenever the launch has to build instead: no matching spare,
   * a spare that died underneath the claim, or a sandbox policy that now
   * admits only a subprocess (the fresh path re-decides that on its own
   * scope, exactly as it would without a spare).
   */
  const claimSpare = async (
    launch: AgentRuntimeIdentityOptions,
    options: DroidAgentHostOptions & {
      daemonConnection: DroidAgentDaemonConnection;
    },
    signal: AbortSignal
  ): Promise<DroidAgentHost | undefined> => {
    const claimed = hasSpare(agentRuntimeIdentity(launch))
      ? forgetSpare()
      : undefined;
    if (!claimed) return undefined;
    // Sandbox admission is decided per launch, as for a fresh host; the
    // spare's already-hydrated settings manager makes the decision cheap.
    let admitted: boolean;
    try {
      // An idle spare holds no checkout: nothing runs in its folder, and a
      // hold would keep the last launch's checkout from being removed. The
      // launch that claims it holds the folder from here, for the scope's
      // life.
      await runWithAgentRuntimeScope(claimed.scope, holdAgentWorkingDirectory);
      // A process-hosted child would inherit this launch's environment.
      // Apply it before sandbox admission (the settings it resolves read the
      // scope's environment) and before binding the session, whose startup
      // callbacks can read it synchronously.
      for (const [name, value] of Object.entries(options.environment ?? {})) {
        claimed.scope.setEnvironmentVariable(name, value);
      }
      claimed.scope.requireOrgPolicy = options.requireOrgPolicy ?? false;
      // The spare's settings were resolved at its build. Its watcher retires
      // it on edits it can see, but a .factory or .agents directory that did
      // not exist then was cached as absent with nothing to watch, so a launch
      // after the directory appeared would start on settings and skills a
      // fresh host would not. Re-read the local settings at claim, as a fresh
      // host does (a repository root that appeared or vanished meanwhile
      // rebinds the project level and trust root). The org authority the
      // spare hydrated is kept, except policy that local files decide:
      // nothing watches those, so they are re-read as a fresh host reads them.
      await runWithAgentRuntimeScope(claimed.scope, async () => {
        const settingsManager = getAgentSettingsManager();
        settingsManager.invalidateResolvedCache();
        await settingsManager.refreshLocalOrgPolicy();
      });
      admitted = await admitsInProcess(claimed.scope);
    } catch (error) {
      await discardSpare(claimed);
      throw error;
    }
    if (signal.aborted) {
      await claimed.host.close();
      throw new MetaError('Droid agent host closed during startup');
    }
    if (!admitted || !claimed.host.isConnected) {
      await claimed.host.close();
      return undefined;
    }
    try {
      claimed.host.claim({
        daemonConnection: options.daemonConnection,
        skipPermissionsUnsafe: options.skipPermissionsUnsafe ?? false,
      });
    } catch (error) {
      await discardSpare(claimed);
      throw error;
    }
    void scheduleSpare(launch, SPARE_REBUILD_DELAY_MS);
    return claimed.host;
  };

  const acquire = async (
    options: DroidAgentHostOptions,
    signal: AbortSignal
  ): Promise<DroidAgentHost | undefined> => {
    signal.throwIfAborted();
    const cwd = options.cwd;
    if (!cwd) {
      throw new MetaError('In-process Droid agent host requires a cwd');
    }
    const daemonConnection = options.daemonConnection;
    const launch = runtimeIdentityOptions({ ...options, cwd });

    if (daemonConnection) {
      const claimed = await claimSpare(
        launch,
        { ...options, daemonConnection },
        signal
      );
      if (claimed) return claimed;
    }

    const scope = new AgentRuntimeScope({
      ...launch,
      daemonConnection,
      environment: options.environment,
      requireOrgPolicy: options.requireOrgPolicy,
    });
    let admitted: boolean;
    try {
      // Held for the scope's life, released by its disposal.
      await runWithAgentRuntimeScope(scope, holdAgentWorkingDirectory);
      admitted = await admitsInProcess(scope);
    } catch (error) {
      await scope.dispose();
      throw error;
    }
    if (signal.aborted) {
      await scope.dispose();
      throw new MetaError('Droid agent host closed during startup');
    }
    if (!admitted) {
      await scope.dispose();
      return undefined;
    }
    void scheduleSpare(launch, SPARE_REBUILD_DELAY_MS);
    return new AsyncTaskJsonRpcDroidHost(scope, options.skipPermissionsUnsafe);
  };

  return {
    acquire,
    warmSpare: (options: AgentRuntimeIdentityOptions) => {
      if (keepSpare) return Promise.resolve();
      keepSpare = true;
      return scheduleSpare(runtimeIdentityOptions(options));
    },
    dispose: async () => {
      keepSpare = false;
      clearTimeout(rebuildTimer);
      rebuildTimer = undefined;
      await spareBuild;
      await retireSpare();
    },
  };
}
