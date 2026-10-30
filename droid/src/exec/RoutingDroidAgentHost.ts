import {
  AddUserMessageRequestParamsSchema,
  AgentTurnCompletionReason,
  DroidClientMethod,
  DroidServerMethod,
  DroidWorkingState,
  InitializeSessionResultSchema,
  LoadSessionRequestParamsSchema,
  SessionNotificationSchema,
  SessionNotificationType,
} from '@factory/droid-sdk-core/protocol/droid';
import { logInfo, Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';

import { getRuntimeSettingsPathFromEnv } from '@/environment';
import {
  beginAgentHostSession,
  getAgentHostMetricLabels,
  noteAgentHostActivity,
  trackAgentHost,
} from '@/exec/agentHostTelemetry';
import { AgentHostActivityCause } from '@/exec/enums';
import {
  AgentRuntimeScope,
  runWithAgentRuntimeScope,
} from '@/runtime/agent/AgentRuntimeScope';
import { requiresSubprocessForSandbox } from '@/sandbox/wholeProcessSandboxSettings';
import { ProcessSource } from '@/services/enums';
import { processTracker } from '@/services/ProcessTracker';
import { recordRuntimeLatency } from '@/utils/startupLatency';
import { isPrimaryDaemonHostProcess } from '@/utils/startupProcess';

import type {
  DroidAgentHost,
  DroidAgentHostOptions,
} from '@factory/daemon-core/same-process';
import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';
import type { MetricLabels } from '@factory/logging/metrics/types';

const SESSION_START_METHODS: ReadonlySet<string> = new Set([
  DroidServerMethod.INITIALIZE_SESSION,
  DroidServerMethod.LOAD_SESSION,
]);
const SessionIdentitySchema = InitializeSessionResultSchema.pick({
  sessionId: true,
});
const TurnStartOptionsSchema = AddUserMessageRequestParamsSchema.pick({
  skipAgentLoop: true,
});

export class RoutingDroidAgentHost implements DroidAgentHost {
  private readonly messageHandlers = new Set<
    (message: JsonRpcMessage) => void
  >();

  private readonly errorHandlers = new Set<(error: Error) => void>();

  private selectedHost: DroidAgentHost | undefined;

  private candidateHost: DroidAgentHost | undefined;

  private connectPromise: Promise<void> | undefined;

  private closePromise: Promise<void> | undefined;

  private closed = false;

  private readonly startupAbortController = new AbortController();

  private connectStartedAt = 0;

  private sessionStartRequest: { id: string; method: string } | undefined;

  private sessionStartRecorded = false;

  private sessionTelemetry:
    | ReturnType<typeof beginAgentHostSession>
    | undefined;

  private hostKind: 'in_process' | 'subprocess' | undefined;

  private initializationLabels: MetricLabels = {};

  private turnActive = false;

  private activeTurnRequestId: string | undefined;

  private sessionId: string | undefined;

  private firstTurn:
    | {
        startedAt: number;
        labels: MetricLabels;
        outputRecorded: boolean;
        completed: boolean;
      }
    | undefined;

  private releaseAgentHostTracking:
    | ReturnType<typeof trackAgentHost>
    | undefined;

  /** Releases the subprocess host's attribution-only ownership record. */
  private releaseOwnership: (() => void) | undefined;

  private readonly options: DroidAgentHostOptions;

  private readonly acquireInProcessHost: (
    scope: AgentRuntimeScope,
    signal: AbortSignal
  ) => Promise<DroidAgentHost>;

  constructor(
    options: DroidAgentHostOptions,
    acquireInProcessHost: (
      scope: AgentRuntimeScope,
      signal: AbortSignal
    ) => Promise<DroidAgentHost>,
    private readonly forceProcess = false
  ) {
    this.options = options;
    this.acquireInProcessHost = acquireInProcessHost;
  }

  connect(): Promise<void> {
    if (this.closed || this.connectPromise || this.selectedHost) {
      return Promise.reject(
        new MetaError('Droid agent host is already started')
      );
    }
    this.connectStartedAt = performance.now();
    const sessionTelemetry = beginAgentHostSession(this.mode);
    this.sessionTelemetry = sessionTelemetry;
    this.connectPromise = this.connectOnce();
    this.connectPromise.catch(() => sessionTelemetry.startFailed());
    return this.connectPromise;
  }

  private async connectOnce(): Promise<void> {
    if (this.forceProcess) {
      await this.connectProcessHost();
      return;
    }

    const cwd = this.options.cwd;
    if (!cwd) {
      throw new MetaError('In-process Droid agent host requires a cwd');
    }

    const runtimeScope = new AgentRuntimeScope({
      cwd,
      // A process host inherits this process's overlay through its env, so
      // an in-process host must fall back to the same path.
      runtimeSettingsPath:
        this.options.runtimeSettingsPath ??
        getRuntimeSettingsPathFromEnv() ??
        undefined,
      runtimeSettingsAuthority: this.options.runtimeSettingsAuthority,
      useSharedIdeContext: this.options.useSharedIdeContext,
      daemonConnection: this.options.daemonConnection,
      environment: this.options.environment,
    });

    let requiresSubprocess: boolean;
    try {
      requiresSubprocess = await runWithAgentRuntimeScope(runtimeScope, () =>
        requiresSubprocessForSandbox({
          // The host process's argv belongs to the daemon, not this agent.
          argv: [],
          cwd: runtimeScope.cwd,
          runtimeSettingsPathInput: runtimeScope.runtimeSettingsPath,
          persistRuntimeSettingsPathToEnvironment: false,
        })
      );
    } catch (error) {
      await runtimeScope.dispose();
      throw error;
    }
    if (this.closed) {
      await runtimeScope.dispose();
      throw new MetaError('Droid agent host closed during startup');
    }
    if (requiresSubprocess) {
      await runtimeScope.dispose();
      await this.connectProcessHost();
      return;
    }

    let inProcessHost: DroidAgentHost;
    try {
      inProcessHost = await this.acquireInProcessHost(
        runtimeScope,
        this.startupAbortController.signal
      );
    } catch (error) {
      await runtimeScope.dispose();
      throw error;
    }

    this.candidateHost = inProcessHost;
    try {
      await inProcessHost.connect();
      if (this.closed) {
        await inProcessHost.close();
        throw new MetaError('Droid agent host closed during startup');
      }
      this.selectHost(inProcessHost, 'in_process');
      logInfo('[Daemon] Hosting Droid agent in process');
    } catch (error) {
      try {
        await inProcessHost.close();
      } catch (cleanupError) {
        throw new MetaError(
          'Failed to retire in-process Droid agent host before fallback',
          {
            cause: new AggregateError([error, cleanupError]),
          }
        );
      }
      this.candidateHost = undefined;
      throw error;
    }
  }

  private async connectProcessHost(): Promise<void> {
    if (this.closed) {
      throw new MetaError('Droid agent host closed during startup');
    }
    // Sandbox launch material (guard path, control fd, onSpawned attestation)
    // is already baked into the process host by the daemon's spawn helper, so
    // this path only selects and connects it.
    const processHost = this.options.createProcessHost();
    this.candidateHost = processHost;
    try {
      await (this.options.connectProcessHost?.(processHost) ??
        processHost.connect());
    } catch (error) {
      this.candidateHost = undefined;
      try {
        await processHost.close();
      } catch (cleanupError) {
        throw new MetaError(
          'Failed to retire daemon worker after connect failure',
          { cause: new AggregateError([error, cleanupError]) }
        );
      }
      throw error;
    }
    if (this.closed) {
      await processHost.close();
      throw new MetaError('Droid agent host closed during startup');
    }
    this.selectHost(processHost, 'subprocess');
    logInfo('[Daemon] Hosting Droid agent in a subprocess', {
      reason: this.forceProcess ? 'in_process_disabled' : 'sandbox',
    });
  }

  private get mode(): 'shared_process' | 'subprocess' {
    return this.forceProcess ? 'subprocess' : 'shared_process';
  }

  private selectHost(
    host: DroidAgentHost,
    kind: 'in_process' | 'subprocess'
  ): void {
    this.hostKind = kind;
    this.sessionTelemetry?.connected(kind);
    this.selectedHost = host;
    this.candidateHost = undefined;
    // ProcessTransport keeps only its last onMessage handler, so the selected
    // host gets one dispatcher that fans out to every registered handler.
    host.onMessage(this.dispatchMessage);
    for (const handler of this.errorHandlers) host.onError(handler);
    this.releaseAgentHostTracking = trackAgentHost(this.mode, kind);
    const child =
      kind === 'subprocess'
        ? host.getManagedProcess?.()?.childProcess
        : undefined;
    if (
      child?.pid !== undefined &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      const release = processTracker.recordOwnership(
        ProcessSource.AgentSubprocess,
        child.pid
      );
      this.releaseOwnership = release;
      child.once('exit', release);
    }
  }

  private readonly dispatchMessage = (message: JsonRpcMessage): void => {
    const start = this.sessionStartRequest;
    if (
      start &&
      !this.sessionStartRecorded &&
      message.type === 'response' &&
      message.id === start.id
    ) {
      this.sessionStartRecorded = true;
      const identity = SessionIdentitySchema.safeParse(message.result);
      if (identity.success) this.sessionId = identity.data.sessionId;
      recordRuntimeLatency(
        Metric.DAEMON_AGENT_SESSION_START_DURATION_MS,
        this.connectStartedAt,
        {
          agentHostMode: this.mode,
          method: start.method,
          outcome: message.error ? 'error' : 'success',
          ...this.initializationLabels,
        }
      );
      this.recordSessionLatency(
        'initialize',
        this.connectStartedAt,
        this.initializationLabels,
        message.error ? 'error' : 'success'
      );
      this.sessionTelemetry?.initialized(!message.error);
    }
    if (
      message.type === 'response' &&
      message.id === this.activeTurnRequestId &&
      message.error
    ) {
      this.finishFirstTurn('error');
    }
    if (
      message.type === 'notification' &&
      message.method === DroidClientMethod.SESSION_NOTIFICATION &&
      this.isTelemetryNotification(message.params)
    ) {
      const parsed = SessionNotificationSchema.safeParse(message);
      if (
        parsed.success &&
        (parsed.data.params.sessionId === undefined ||
          parsed.data.params.sessionId === this.sessionId)
      ) {
        const notification = parsed.data.params.notification;
        const first = this.firstTurn;
        if (
          first &&
          !first.completed &&
          !first.outputRecorded &&
          notification.type === SessionNotificationType.ASSISTANT_TEXT_DELTA &&
          notification.textDelta.length > 0
        ) {
          first.outputRecorded = true;
          this.recordSessionLatency(
            'first_output',
            first.startedAt,
            first.labels,
            'success'
          );
        }
        if (
          notification.type ===
          SessionNotificationType.DROID_WORKING_STATE_CHANGED
        ) {
          // Covers turns that never pass through send(): pending tools resumed
          // after a load and background-task completions.
          if (notification.newState === DroidWorkingState.Idle)
            this.releaseTurnActivity();
          else if (!this.turnActive) {
            this.turnActive = true;
            noteAgentHostActivity(1);
          }
        }
        if (
          notification.type === SessionNotificationType.AGENT_TURN_COMPLETED
        ) {
          const outcome =
            notification.reason === AgentTurnCompletionReason.Completed
              ? 'success'
              : notification.reason === AgentTurnCompletionReason.SpecHandoff
                ? 'spec_handoff'
                : notification.reason === AgentTurnCompletionReason.Cancelled
                  ? 'cancelled'
                  : 'error';
          this.finishFirstTurn(outcome);
        }
      }
    }
    for (const handler of this.messageHandlers) handler(message);
  };

  private isTelemetryNotification(params: unknown): boolean {
    if (!params || typeof params !== 'object' || !('notification' in params))
      return false;
    const notification = params.notification;
    if (
      !notification ||
      typeof notification !== 'object' ||
      !('type' in notification)
    )
      return false;
    return (
      notification.type === SessionNotificationType.AGENT_TURN_COMPLETED ||
      notification.type ===
        SessionNotificationType.DROID_WORKING_STATE_CHANGED ||
      (notification.type === SessionNotificationType.ASSISTANT_TEXT_DELTA &&
        this.firstTurn !== undefined &&
        !this.firstTurn.completed &&
        !this.firstTurn.outputRecorded)
    );
  }

  private recordSessionLatency(
    phase: string,
    startedAt: number,
    labels: MetricLabels,
    outcome: string
  ): void {
    if (!isPrimaryDaemonHostProcess()) return;
    Metrics.recordHistogram(
      Metric.DAEMON_AGENT_HOST_SESSION_LATENCY_MS,
      performance.now() - startedAt,
      {
        ...labels,
        agentHostMode: this.mode,
        source: this.hostKind,
        phase,
        outcome,
      }
    );
  }

  private releaseTurnActivity(): void {
    if (!this.turnActive) return;
    this.turnActive = false;
    this.activeTurnRequestId = undefined;
    noteAgentHostActivity(-1);
  }

  private finishFirstTurn(
    outcome: 'success' | 'spec_handoff' | 'error' | 'cancelled'
  ): void {
    this.releaseTurnActivity();
    const first = this.firstTurn;
    if (!first || first.completed) return;
    first.completed = true;
    this.recordSessionLatency(
      'first_turn',
      first.startedAt,
      first.labels,
      outcome
    );
    // A spec handoff completes only after the implementation session runs, so
    // its memory change is not a first-turn delta.
    this.sessionTelemetry?.firstTurnCompleted(outcome === 'success');
  }

  async send(message: JsonRpcMessage): Promise<void> {
    if (!this.selectedHost) {
      throw new MetaError('Droid agent host is not connected');
    }
    if (
      !this.sessionStartRequest &&
      message.type === 'request' &&
      SESSION_START_METHODS.has(message.method)
    ) {
      this.sessionStartRequest = { id: message.id, method: message.method };
      if (message.method === DroidServerMethod.LOAD_SESSION) {
        // The load response carries no top-level sessionId, so keep the
        // validated ID from the request for telemetry attribution.
        const load = LoadSessionRequestParamsSchema.safeParse(message.params);
        if (load.success) this.sessionId = load.data.sessionId;
      }
      this.initializationLabels = {
        ...getAgentHostMetricLabels(),
        method: message.method,
        source: this.hostKind,
      };
    }
    if (
      message.type === 'request' &&
      message.method === DroidServerMethod.ADD_USER_MESSAGE
    ) {
      const options = TurnStartOptionsSchema.safeParse(message.params ?? {});
      if (options.success && options.data.skipAgentLoop) {
        noteAgentHostActivity();
      } else {
        if (!this.firstTurn) {
          this.firstTurn = {
            startedAt: performance.now(),
            labels: getAgentHostMetricLabels(),
            outputRecorded: false,
            completed: false,
          };
          this.sessionTelemetry?.firstTurnStarted();
        }
        noteAgentHostActivity(this.turnActive ? 0 : 1);
        if (!this.turnActive) this.activeTurnRequestId = message.id;
        this.turnActive = true;
      }
    }
    try {
      await this.selectedHost.send(message);
    } catch (error) {
      if (message.type === 'request' && message.id === this.activeTurnRequestId)
        this.finishFirstTurn('error');
      throw error;
    }
  }

  onMessage(handler: (message: JsonRpcMessage) => void): void {
    this.messageHandlers.add(handler);
  }

  onError(handler: (error: Error) => void): void {
    this.errorHandlers.add(handler);
    this.selectedHost?.onError(handler);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.sessionTelemetry?.cancel();
    noteAgentHostActivity(0, AgentHostActivityCause.Close);
    this.finishFirstTurn('cancelled');
    this.startupAbortController.abort();
    this.closePromise = (async () => {
      let outcome: 'success' | 'error' = 'error';
      try {
        const startup = this.connectPromise?.catch(() => undefined);
        const candidate = this.selectedHost ?? this.candidateHost;
        const candidateClose = candidate
          ? Promise.resolve().then(() => candidate.close())
          : undefined;
        const [candidateCloseResult] = await Promise.allSettled([
          candidateClose,
          startup,
        ]);
        const selectedAfterStartup = this.selectedHost;
        if (selectedAfterStartup && selectedAfterStartup !== candidate) {
          await selectedAfterStartup.close();
        }
        if (candidateCloseResult.status === 'rejected') {
          throw candidateCloseResult.reason;
        }
        outcome = 'success';
      } finally {
        this.releaseAgentHostTracking?.(outcome);
        this.releaseOwnership?.();
        this.sessionTelemetry?.closed();
        this.messageHandlers.clear();
        this.errorHandlers.clear();
      }
    })();
    return this.closePromise;
  }

  get isConnected(): boolean {
    return this.selectedHost?.isConnected ?? false;
  }

  getManagedProcess(): ReturnType<
    NonNullable<DroidAgentHost['getManagedProcess']>
  > {
    return this.selectedHost?.getManagedProcess?.() ?? null;
  }
}

/**
 * Forces subprocess hosting while retaining trusted sandbox propagation.
 */
export function createProcessDroidAgentHostFactory(
  options: DroidAgentHostOptions
): DroidAgentHost {
  return new RoutingDroidAgentHost(
    options,
    () =>
      Promise.reject(
        new MetaError(
          'Process-only Droid host cannot acquire an in-process host'
        )
      ),
    true
  );
}
