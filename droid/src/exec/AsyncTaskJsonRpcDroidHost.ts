import { ProcessExitError } from '@factory/droid-sdk';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { OtelTracing } from '@factory/logging/tracing';

import { RoutingDroidAgentHost } from '@/exec/RoutingDroidAgentHost';
import { hostJsonRpcSession } from '@/exec/runStreamingJsonRpcExec';
import { InMemoryWire } from '@/exec/wire/InMemoryWire';
import {
  AgentRuntimeScope,
  runInAgentRuntimeScope,
  runOutsideAgentRuntimeScope,
} from '@/runtime/agent/AgentRuntimeScope';
import { AgentCrashSignal } from '@/runtime/agent/enums';
import { getOwnedProcessHost } from '@/runtime/agent/OwnedProcessHost';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { ExitStage } from '@/utils/enums';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';

import type { DroidAgentHostOptions } from '@factory/daemon-core/same-process';
import type { DroidClientTransport } from '@factory/droid-sdk-core/protocol/droid';
import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';

const MAX_CONCURRENT_ASYNC_TASK_HOSTS = 50;

const IN_PROCESS_AGENT_SHUTDOWN_TIMEOUT_MS = 5_000;

type HostKind = 'root' | 'descendant';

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

class AsyncTaskJsonRpcDroidHost implements DroidClientTransport {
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
    private readonly release: () => void,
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

  send(message: JsonRpcMessage): Promise<void> {
    if (this.exitError) {
      throw this.exitError;
    }
    if (!this.connected) {
      throw new MetaError('Async-task Droid host is not connected');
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
    this.release();
  }
}

export function createDroidAgentHostFactory(
  maxConcurrentHosts = MAX_CONCURRENT_ASYNC_TASK_HOSTS
): (options: DroidAgentHostOptions) => RoutingDroidAgentHost {
  if (!Number.isInteger(maxConcurrentHosts) || maxConcurrentHosts <= 0) {
    throw new MetaError('Droid agent host capacity must be a positive integer');
  }
  const activeHostKinds = new Map<symbol, HostKind>();
  const capacityLimit = Math.min(
    maxConcurrentHosts,
    MAX_CONCURRENT_ASYNC_TASK_HOSTS
  );
  const rootCapacityLimit =
    capacityLimit === 1 ? capacityLimit : capacityLimit - 1;

  const canAdmit = (kind: HostKind): boolean =>
    activeHostKinds.size < capacityLimit &&
    (kind === 'descendant' ||
      Array.from(activeHostKinds.values()).filter(
        (activeKind) => activeKind === 'root'
      ).length < rootCapacityLimit);

  return (options) =>
    new RoutingDroidAgentHost(options, async (runtimeScope, signal) => {
      signal.throwIfAborted();
      const lease = Symbol('in-process-agent-host');
      const kind: HostKind = options.isDescendant ? 'descendant' : 'root';
      if (!canAdmit(kind)) {
        // The caller's request timeout does not cancel daemon-side startup.
        // Queuing here can therefore launch an orphan after the caller leaves.
        throw new MetaError(
          'Droid agent host capacity is exhausted; retry after an active session closes'
        );
      }
      activeHostKinds.set(lease, kind);
      return new AsyncTaskJsonRpcDroidHost(
        runtimeScope,
        () => {
          activeHostKinds.delete(lease);
        },
        options.skipPermissionsUnsafe
      );
    });
}
