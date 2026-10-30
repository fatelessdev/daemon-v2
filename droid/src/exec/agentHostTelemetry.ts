import { monitorEventLoopDelay } from 'node:perf_hooks';

import { logWarn, Metric, Metrics } from '@factory/logging';

import { AgentHostActivityCause, PostCloseMemoryContext } from '@/exec/enums';
import { getOwnedProcessHost } from '@/runtime/agent/OwnedProcessHost';
import { ProcessMemoryOutcome } from '@/services/enums';
import { getProcessOwnershipSnapshot } from '@/services/ProcessTracker';
import {
  recordProcessTreeAttribution,
  ResourceMonitorService,
} from '@/services/ResourceMonitorService';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';
import { isPrimaryDaemonHostProcess } from '@/utils/startupProcess';

import type { MetricLabels } from '@factory/logging/metrics/types';
import type { IntervalHistogram } from 'node:perf_hooks';

type AgentHostMode = NonNullable<MetricLabels['agentHostMode']>;

type AgentHostKind = 'in_process' | 'subprocess';

const SAMPLE_INTERVAL_MS = 60_000;
const IDLE_SAMPLE_INTERVAL_MS = 300_000;
const MEMORY_SAMPLE_INTERVAL_MS = 600_000;
const NS_PER_MS = 1_000_000;
const DIAGNOSTIC_SAMPLE_RATE = 0.01;
const DIAGNOSTIC_PROBE_BUDGET = 8;
const DIAGNOSTIC_BASELINE_MAX_AGE_MS = 60_000;
const FINAL_CLOSE_SETTLE_MS = 30_000;
const FINAL_CLOSE_PHASE = 'final_close';

type MemoryObservation = {
  startedAt: number;
  sequence: number;
  generation: number;
  activity: number;
  openedSessionCount: number;
  closedSessionCount: number;
  failedCloseCount: number;
  daemonLifetimeMs: number;
  liveHostCount: number;
  values: ReadonlyMap<string, number>;
};

type DiagnosticOutcomeReporter = (
  mode: AgentHostMode,
  phase: string,
  outcome: string,
  source?: AgentHostKind
) => void;

const liveHosts: Record<AgentHostKind, number> = {
  in_process: 0,
  subprocess: 0,
};
let lastMode: AgentHostMode | undefined;
let sessionGeneration = 0;
let activityGeneration = 0;
let activeTurns = 0;
// Hosts still starting or closing change memory outside any routed turn.
let transitioningSessions = 0;
let openedSessionCount = 0;
let closedSessionCount = 0;
let failedCloseCount = 0;
// Activity notes other than the one each host close makes for itself.
let nonCloseActivityCount = 0;
let lastCloseAt: number | undefined;
// Generations right after the last host released while none remain live.
let finalRelease: { generation: number; activity: number } | undefined;
let finalCloseTimer: NodeJS.Timeout | undefined;
let memorySampleSequence = 0;
let lastMemorySampleAt: number | undefined;
let memoryProbeInFlight = false;
let previousMemory:
  | {
      startedAt: number;
      sequence: number;
      openedSessionCount: number;
      closedSessionCount: number;
      failedCloseCount: number;
      nonCloseActivityCount: number;
      inProcessSessionCount: number;
      subprocessSessionCount: number;
      values: ReadonlyMap<string, number>;
    }
  | undefined;
let timer: NodeJS.Timeout | undefined;
let memoryTimer: NodeJS.Timeout | undefined;
let eventLoopDelay: IntervalHistogram | undefined;
const resourceMonitor = new ResourceMonitorService(
  undefined,
  undefined,
  undefined,
  () => getProcessOwnershipSnapshot()
);
let diagnosticsEnabled: boolean | undefined;
let diagnosticWindowStartedAt = 0;
let diagnosticProbes = 0;
let latestDiagnosticMemory: MemoryObservation | undefined;
let latestIdleMemory: MemoryObservation | undefined;
// Pinned when the first host opens from zero, so a zero-host probe between the
// last close and the pairing observation cannot replace the before side.
let idleBaseline: MemoryObservation | undefined;

function isExiting(): boolean {
  return getShutdownCoordinator().exitSignal.aborted;
}

function isHostIdle(): boolean {
  return activeTurns === 0 && transitioningSessions === 0;
}

function liveHostCount(): number {
  return liveHosts.in_process + liveHosts.subprocess;
}

export function getAgentHostMetricLabels(): MetricLabels {
  const count = liveHostCount();
  return {
    inProcessSessionCount: liveHosts.in_process,
    subprocessSessionCount: liveHosts.subprocess,
    agentHostCountBucket:
      count === 0
        ? '0'
        : count === 1
          ? '1'
          : count === 2
            ? '2'
            : count <= 5
              ? '3_5'
              : count <= 10
                ? '6_10'
                : count <= 20
                  ? '11_20'
                  : '21_plus',
  };
}

/** OTel histograms reject negative values, so `direction` carries the sign. */
function emitSignedDeltas(
  metric: Metric,
  before: ReadonlyMap<string, number>,
  after: ReadonlyMap<string, number>,
  labels: MetricLabels
): void {
  for (const [type, value] of after) {
    const original = before.get(type);
    if (original === undefined) continue;
    const delta = value - original;
    Metrics.recordHistogram(metric, Math.abs(delta), {
      ...labels,
      type,
      direction: delta < 0 ? 'decrease' : delta > 0 ? 'increase' : 'unchanged',
    });
  }
}

function idleBaselineOutcome(
  mode: AgentHostMode,
  phase: string,
  outcome: string
): void {
  Metrics.addToCounter(
    Metric.DAEMON_AGENT_HOST_IDLE_BASELINE_OBSERVATION_COUNT,
    1,
    {
      ...getAgentHostMetricLabels(),
      agentHostMode: mode,
      phase,
      outcome,
    }
  );
}

/**
 * Pairs an idle zero-host observation after the last close with the idle
 * zero-host observation pinned when those hosts began opening. The pair spans
 * each host's whole lifetime plus cleanup, not cleanup alone. Returns false
 * when no pinned baseline precedes `after`.
 */
function completeIdleBaseline(
  mode: AgentHostMode,
  after: MemoryObservation,
  phase: string
): boolean {
  const before = idleBaseline;
  if (!before || before.closedSessionCount >= after.closedSessionCount) {
    return false;
  }
  idleBaseline = undefined;
  // Whichever quiet zero-host observation comes first owns the pair.
  clearTimeout(finalCloseTimer);
  finalCloseTimer = undefined;
  emitSignedDeltas(
    Metric.DAEMON_AGENT_HOST_IDLE_BASELINE_MEMORY_DELTA_MB,
    before.values,
    after.values,
    {
      ...getAgentHostMetricLabels(),
      agentHostMode: mode,
      phase,
      memorySampleSequence: after.sequence,
      previousMemorySampleSequence: before.sequence,
      memorySampleIntervalMs: after.startedAt - before.startedAt,
      daemonLifetimeMs: after.daemonLifetimeMs,
      previousDaemonLifetimeMs: before.daemonLifetimeMs,
      intervalCloseCount: after.closedSessionCount - before.closedSessionCount,
      intervalFailedCloseCount:
        after.failedCloseCount - before.failedCloseCount,
      sinceLastSessionCloseMs:
        lastCloseAt === undefined ? undefined : after.startedAt - lastCloseAt,
    }
  );
  idleBaselineOutcome(mode, phase, 'complete');
  return true;
}

async function sampleAgentHostMemory({
  phase = 'periodic',
  mode = lastMode,
  source,
}: {
  phase?: string;
  mode?: AgentHostMode;
  source?: AgentHostKind;
} = {}): Promise<MemoryObservation | undefined> {
  if (!mode) return;
  if (memoryProbeInFlight) {
    Metrics.addToCounter(Metric.DAEMON_AGENT_HOST_MEMORY_OBSERVATION_COUNT, 1, {
      agentHostMode: lastMode,
      outcome: ProcessMemoryOutcome.Skipped,
    });
    return;
  }
  memoryProbeInFlight = true;
  const generation = sessionGeneration;
  const activity = activityGeneration;
  const nonCloseActivity = nonCloseActivityCount;
  const failedCloses = failedCloseCount;
  const released = finalRelease;
  const startInProcess = liveHosts.in_process;
  const startSubprocess = liveHosts.subprocess;
  const idle = isHostIdle();
  const probeStartedAt = performance.now();
  const daemonLifetimeMs = getOwnedProcessHost().uptimeMs();
  const labels: MetricLabels = {
    agentHostMode: mode,
    ...getAgentHostMetricLabels(),
    phase,
    source,
    memorySampleSequence: ++memorySampleSequence,
    memorySampleIntervalMs:
      phase !== 'periodic' || lastMemorySampleAt === undefined
        ? undefined
        : probeStartedAt - lastMemorySampleAt,
    daemonLifetimeMs,
    count: closedSessionCount,
    sinceLastSessionCloseMs:
      lastCloseAt === undefined ? undefined : probeStartedAt - lastCloseAt,
  };
  if (phase === 'periodic') lastMemorySampleAt = probeStartedAt;
  // The final-close follow-up emits nothing once the process commits to exiting.
  const abandoned = () => phase === FINAL_CLOSE_PHASE && isExiting();
  try {
    // V8 counters are process-wide even when many agents share this process.
    const runtime = getOwnedProcessHost().memoryUsage();
    const tree = await resourceMonitor.getProcessTreeMemory();
    if (abandoned()) return;
    const sessionsChanged = generation !== sessionGeneration;
    const memoryLabels: MetricLabels = {
      ...labels,
      processTreeProcessCount: tree.processCount,
      footprintProcessCount: tree.footprintProcessCount,
      status: sessionsChanged
        ? ProcessMemoryOutcome.SessionChanged
        : tree.outcome,
    };
    // Preserve the original table-probe outcome; status describes full validity.
    Metrics.recordHistogram(
      Metric.DAEMON_AGENT_HOST_TREE_PROBE_DURATION_MS,
      performance.now() - probeStartedAt,
      {
        ...memoryLabels,
        outcome: !tree.processCount
          ? 'error'
          : sessionsChanged
            ? 'session_changed'
            : 'success',
      }
    );
    Metrics.addToCounter(Metric.DAEMON_AGENT_HOST_MEMORY_OBSERVATION_COUNT, 1, {
      ...memoryLabels,
      outcome: memoryLabels.status,
    });
    for (const [type, count] of [
      ['attempted', tree.processCount],
      ['measured', tree.footprintProcessCount],
      ['identity_uncertain', tree.identityUncertainCount],
    ] as const) {
      Metrics.recordHistogram(
        Metric.DAEMON_AGENT_HOST_MEMORY_PROCESS_COUNT,
        count,
        { ...memoryLabels, type }
      );
    }
    if (tree.processCount > 0) {
      Metrics.recordHistogram(
        Metric.DAEMON_AGENT_HOST_TREE_FOOTPRINT_COVERAGE,
        tree.footprintProcessCount / tree.processCount,
        memoryLabels
      );
    }
    if (sessionsChanged) {
      if (phase === 'periodic') previousMemory = undefined;
      return;
    }
    if (tree.treeRssMb !== undefined) {
      Metrics.recordHistogram(
        Metric.DAEMON_AGENT_HOST_TREE_RSS_MB,
        tree.treeRssMb,
        memoryLabels
      );
    }
    if (tree.treeFootprintMb !== undefined) {
      Metrics.recordHistogram(
        Metric.DAEMON_AGENT_HOST_TREE_FOOTPRINT_MB,
        tree.treeFootprintMb,
        memoryLabels
      );
    }
    const values = new Map<string, number>();
    for (const [type, value] of [
      ['host_rss', tree.hostRssMb],
      ['descendant_rss', tree.descendantRssMb],
      ['host_footprint', tree.hostFootprintMb],
      ['descendant_footprint', tree.descendantFootprintMb],
      ['heap_used', runtime.heapUsed / (1024 * 1024)],
      ['heap_total', runtime.heapTotal / (1024 * 1024)],
      ['external', runtime.external / (1024 * 1024)],
      ['array_buffers', runtime.arrayBuffers / (1024 * 1024)],
    ] as const) {
      if (value === undefined) continue;
      values.set(type, value);
      Metrics.recordHistogram(Metric.DAEMON_AGENT_HOST_MEMORY_MB, value, {
        ...memoryLabels,
        type,
      });
    }
    recordProcessTreeAttribution(tree.attribution, memoryLabels);
    if (tree.outcome !== ProcessMemoryOutcome.Complete) {
      if (phase === 'periodic') previousMemory = undefined;
      return;
    }
    const observation: MemoryObservation = {
      startedAt: probeStartedAt,
      sequence: memorySampleSequence,
      generation,
      activity,
      openedSessionCount,
      closedSessionCount,
      failedCloseCount: failedCloses,
      daemonLifetimeMs,
      liveHostCount: startInProcess + startSubprocess,
      values,
    };
    const quiet = idle && activity === activityGeneration;
    if (quiet) latestDiagnosticMemory = observation;
    if (quiet && observation.liveHostCount === 0)
      latestIdleMemory = observation;
    if (phase !== 'periodic') return quiet ? observation : undefined;
    const quietSinceRelease =
      quiet &&
      released?.generation === generation &&
      released.activity === activity;
    if (quietSinceRelease) completeIdleBaseline(mode, observation, phase);
    if (
      previousMemory &&
      previousMemory.openedSessionCount === openedSessionCount &&
      previousMemory.closedSessionCount < closedSessionCount &&
      probeStartedAt - previousMemory.startedAt <= MEMORY_SAMPLE_INTERVAL_MS * 2
    ) {
      const intervalFailedCloseCount =
        failedCloses - previousMemory.failedCloseCount;
      const context =
        observation.liveHostCount > 0
          ? PostCloseMemoryContext.OthersLive
          : quietSinceRelease && intervalFailedCloseCount === 0
            ? PostCloseMemoryContext.FinalCloseQuiet
            : PostCloseMemoryContext.FinalClose;
      const deltaLabels: MetricLabels = {
        ...memoryLabels,
        context,
        previousMemorySampleSequence: previousMemory.sequence,
        previousInProcessSessionCount: previousMemory.inProcessSessionCount,
        previousSubprocessSessionCount: previousMemory.subprocessSessionCount,
        intervalCloseCount:
          closedSessionCount - previousMemory.closedSessionCount,
        intervalFailedCloseCount,
        intervalActivityCount:
          nonCloseActivity - previousMemory.nonCloseActivityCount,
      };
      emitSignedDeltas(
        Metric.DAEMON_AGENT_HOST_POST_CLOSE_MEMORY_DELTA_MB,
        previousMemory.values,
        values,
        deltaLabels
      );
    }
    previousMemory = {
      startedAt: probeStartedAt,
      sequence: observation.sequence,
      openedSessionCount,
      closedSessionCount,
      failedCloseCount: failedCloses,
      nonCloseActivityCount: nonCloseActivity,
      inProcessSessionCount: startInProcess,
      subprocessSessionCount: startSubprocess,
      values,
    };
    return observation;
  } catch (error) {
    if (phase === 'periodic') previousMemory = undefined;
    if (abandoned()) return;
    Metrics.addToCounter(Metric.DAEMON_AGENT_HOST_MEMORY_OBSERVATION_COUNT, 1, {
      ...labels,
      outcome: ProcessMemoryOutcome.Unavailable,
    });
    Metrics.recordHistogram(
      Metric.DAEMON_AGENT_HOST_TREE_PROBE_DURATION_MS,
      performance.now() - probeStartedAt,
      { ...labels, outcome: 'error', status: ProcessMemoryOutcome.Unavailable }
    );
    logWarn('[Daemon] Memory observation failed', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
  } finally {
    memoryProbeInFlight = false;
  }
}

function diagnosticOutcome(
  mode: AgentHostMode,
  phase: string,
  outcome: string,
  source?: AgentHostKind
): void {
  Metrics.addToCounter(
    Metric.DAEMON_AGENT_HOST_SESSION_MEMORY_OBSERVATION_COUNT,
    1,
    {
      ...getAgentHostMetricLabels(),
      agentHostMode: mode,
      phase,
      outcome,
      source,
    }
  );
}

async function diagnosticSample(
  mode: AgentHostMode,
  phase: string,
  source?: AgentHostKind,
  report: DiagnosticOutcomeReporter = diagnosticOutcome
): Promise<MemoryObservation | undefined> {
  const now = performance.now();
  if (now - diagnosticWindowStartedAt >= MEMORY_SAMPLE_INTERVAL_MS) {
    diagnosticWindowStartedAt = now;
    diagnosticProbes = 0;
  }
  if (memoryProbeInFlight || diagnosticProbes >= DIAGNOSTIC_PROBE_BUDGET) {
    report(
      mode,
      phase,
      memoryProbeInFlight ? 'probe_in_flight' : 'probe_budget',
      source
    );
    return undefined;
  }
  diagnosticProbes += 1;
  const sample = await sampleAgentHostMemory({ phase, mode, source });
  if (!sample) report(mode, phase, 'invalid_observation', source);
  return sample;
}

async function observeFinalClose(
  mode: AgentHostMode,
  expected: { generation: number; activity: number }
): Promise<void> {
  if (isExiting()) return;
  const unchanged = () =>
    sessionGeneration === expected.generation &&
    activityGeneration === expected.activity;
  if (!isHostIdle() || !unchanged()) {
    idleBaselineOutcome(mode, FINAL_CLOSE_PHASE, 'concurrent_activity');
    return;
  }
  const sample = await diagnosticSample(
    mode,
    FINAL_CLOSE_PHASE,
    undefined,
    (reportedMode, phase, outcome) => {
      if (!isExiting()) idleBaselineOutcome(reportedMode, phase, outcome);
    }
  );
  if (!sample || isExiting()) return;
  if (!unchanged()) {
    idleBaselineOutcome(mode, FINAL_CLOSE_PHASE, 'concurrent_activity');
    return;
  }
  if (!completeIdleBaseline(mode, sample, FINAL_CLOSE_PHASE)) {
    idleBaselineOutcome(mode, FINAL_CLOSE_PHASE, 'missing_idle_baseline');
  }
}

function armFinalCloseFollowUp(mode: AgentHostMode): void {
  if (!diagnosticsEnabled || isExiting()) return;
  clearTimeout(finalCloseTimer);
  const expected = {
    generation: sessionGeneration,
    activity: activityGeneration,
  };
  finalCloseTimer = setTimeout(() => {
    finalCloseTimer = undefined;
    void observeFinalClose(mode, expected).catch((error: unknown) => {
      logWarn('[Daemon] Final-close probe failed', {
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    });
  }, FINAL_CLOSE_SETTLE_MS);
  finalCloseTimer.unref?.();
}

function cancelFinalCloseFollowUp(mode: AgentHostMode): void {
  if (!finalCloseTimer) return;
  clearTimeout(finalCloseTimer);
  finalCloseTimer = undefined;
  idleBaselineOutcome(mode, FINAL_CLOSE_PHASE, 'concurrent_activity');
}

/** Prime an opportunistic zero-host baseline; never wait for it on startup. */
export function startAgentHostMemoryDiagnostics(mode: AgentHostMode): void {
  if (!isPrimaryDaemonHostProcess() || diagnosticsEnabled !== undefined) return;
  const override = getOwnedProcessHost().getEnv(
    'FACTORY_AGENT_HOST_MEMORY_DIAGNOSTICS'
  );
  diagnosticsEnabled =
    override === '1' ||
    (override !== '0' && Math.random() < DIAGNOSTIC_SAMPLE_RATE);
  if (!diagnosticsEnabled) return;
  if (openedSessionCount !== 0) return;
  void diagnosticSample(mode, 'baseline')
    .then((sample) => {
      if (sample) diagnosticOutcome(mode, 'baseline', 'complete');
    })
    .catch((error: unknown) => {
      logWarn('[Daemon] Baseline probe failed', {
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    });
}

/** Invalidates attribution across routed turns or a shutdown in progress. */
export function noteAgentHostActivity(
  activeDelta = 0,
  cause = AgentHostActivityCause.Turn
): void {
  if (!isPrimaryDaemonHostProcess()) return;
  activityGeneration += 1;
  if (cause !== AgentHostActivityCause.Close) nonCloseActivityCount += 1;
  activeTurns = Math.max(0, activeTurns + activeDelta);
}

/** Owns one session's optional paired observations, without retaining the host. */
export function beginAgentHostSession(mode: AgentHostMode) {
  const primary = isPrimaryDaemonHostProcess();
  const before = latestDiagnosticMemory;
  const startGeneration = primary ? ++sessionGeneration : sessionGeneration;
  const startActivity = activityGeneration;
  const startOpened = openedSessionCount;
  const startClosed = closedSessionCount;
  let kind: AgentHostKind | undefined;
  let initialized: MemoryObservation | undefined;
  let firstTurnBefore: MemoryObservation | undefined;
  let firstTurnActivity = 0;
  let firstTurnGeneration = 0;
  let firstTurnWasIdle = false;
  let cancelled = false;
  let starting = primary;
  let closing = false;
  let transitioning = false;
  const sessionPhase =
    startOpened === 0 ? 'first_session' : 'additional_session';

  function updateTransition(): void {
    const next = starting || closing;
    if (next === transitioning) return;
    transitioning = next;
    transitioningSessions += next ? 1 : -1;
  }
  updateTransition();

  function emitDelta(
    previous: MemoryObservation | undefined,
    after: MemoryObservation,
    phase: string
  ): void {
    if (
      !previous ||
      after.startedAt - previous.startedAt > DIAGNOSTIC_BASELINE_MAX_AGE_MS
    ) {
      diagnosticOutcome(mode, phase, 'missing_fresh_baseline', kind);
      return;
    }
    emitSignedDeltas(
      Metric.DAEMON_AGENT_HOST_SESSION_MEMORY_DELTA_MB,
      previous.values,
      after.values,
      {
        ...getAgentHostMetricLabels(),
        agentHostMode: mode,
        phase,
        source: kind,
        memorySampleSequence: after.sequence,
        previousMemorySampleSequence: previous.sequence,
        memorySampleIntervalMs: after.startedAt - previous.startedAt,
        count: phase === 'first_turn' ? 0 : 1,
      }
    );
    diagnosticOutcome(mode, phase, 'complete', kind);
  }

  async function observe(phase: 'initialize' | 'first_turn'): Promise<void> {
    if (!primary || !diagnosticsEnabled || cancelled || !kind) return;
    const label = phase === 'initialize' ? sessionPhase : phase;
    const expectedGeneration =
      phase === 'initialize' ? startGeneration + 1 : firstTurnGeneration;
    const expectedActivity =
      phase === 'initialize' ? startActivity : firstTurnActivity + 2;
    if (
      !isHostIdle() ||
      (phase === 'first_turn' && !firstTurnWasIdle) ||
      sessionGeneration !== expectedGeneration ||
      activityGeneration !== expectedActivity ||
      openedSessionCount !== startOpened + 1 ||
      closedSessionCount !== startClosed
    ) {
      diagnosticOutcome(mode, label, 'concurrent_activity', kind);
      return;
    }
    const sample = await diagnosticSample(mode, label, kind);
    if (!sample) return;
    if (
      cancelled ||
      sessionGeneration !== expectedGeneration ||
      activityGeneration !== expectedActivity
    ) {
      diagnosticOutcome(mode, label, 'concurrent_activity', kind);
      return;
    }
    if (phase === 'initialize') {
      initialized = sample;
      const validBefore =
        before &&
        before.generation === startGeneration - 1 &&
        before.activity === startActivity &&
        before.openedSessionCount === startOpened &&
        before.closedSessionCount === startClosed;
      emitDelta(validBefore ? before : undefined, sample, label);
    } else {
      emitDelta(firstTurnBefore, sample, label);
    }
  }

  function observeSafely(phase: 'initialize' | 'first_turn'): void {
    void observe(phase).catch((error: unknown) => {
      logWarn('[Daemon] Session probe failed', {
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    });
  }

  return {
    connected(hostKind: AgentHostKind) {
      kind = hostKind;
    },
    initialized(success: boolean) {
      starting = false;
      updateTransition();
      if (success) observeSafely('initialize');
    },
    startFailed() {
      starting = false;
      updateTransition();
    },
    firstTurnStarted() {
      firstTurnWasIdle = isHostIdle();
      firstTurnGeneration = sessionGeneration;
      firstTurnActivity = activityGeneration;
      firstTurnBefore =
        initialized?.generation === sessionGeneration &&
        initialized.activity === activityGeneration
          ? initialized
          : undefined;
    },
    firstTurnCompleted(success: boolean) {
      if (success) observeSafely('first_turn');
    },
    cancel() {
      cancelled = true;
      closing = primary;
      updateTransition();
    },
    closed() {
      starting = false;
      closing = false;
      updateTransition();
    },
  };
}

function sampleAgentHosts(): void {
  if (!lastMode) return;
  const labels: MetricLabels = {
    agentHostMode: lastMode,
  };
  const counts = getAgentHostMetricLabels();
  Metrics.setGauge(
    Metric.DAEMON_AGENT_IN_PROCESS_SESSION_COUNT,
    liveHosts.in_process,
    labels
  );
  Metrics.setGauge(
    Metric.DAEMON_AGENT_SUBPROCESS_SESSION_COUNT,
    liveHosts.subprocess,
    labels
  );
  if (eventLoopDelay && liveHostCount() > 0 && eventLoopDelay.count > 0) {
    Metrics.recordHistogram(
      Metric.DAEMON_EVENT_LOOP_DELAY_P99_MS,
      eventLoopDelay.percentile(99) / NS_PER_MS,
      { ...labels, ...counts }
    );
    eventLoopDelay.reset();
  }
}

function setSampleInterval(intervalMs: number): void {
  if (timer) clearInterval(timer);
  timer = setInterval(() => {
    try {
      sampleAgentHosts();
    } catch (error: unknown) {
      logWarn('[Daemon] Failed to sample agent hosts', { error });
    }
  }, intervalMs);
  timer.unref?.();
}

/**
 * Counts a live agent session, including a Task descendant, for the daemon's
 * periodic sample and returns an idempotent release. Only the primary daemon
 * host samples: worker processes are already inside its process tree.
 */
export function trackAgentHost(
  mode: AgentHostMode,
  kind: AgentHostKind
): (outcome?: 'success' | 'error') => void {
  if (!isPrimaryDaemonHostProcess()) return () => {};
  lastMode = mode;
  sessionGeneration += 1;
  openedSessionCount += 1;
  finalRelease = undefined;
  cancelFinalCloseFollowUp(mode);
  if (!memoryTimer) {
    // Keep expensive probes on one cadence across session churn and idle.
    memoryTimer = setInterval(() => {
      sampleAgentHostMemory().catch((error: unknown) => {
        logWarn('[Daemon] Failed to sample agent host memory', {
          error,
        });
      });
    }, MEMORY_SAMPLE_INTERVAL_MS);
    memoryTimer.unref?.();
  }
  if (liveHostCount() === 0) {
    idleBaseline = latestIdleMemory;
    // The monitor runs its own timer at this resolution, so it only runs
    // while sessions are live to keep an idle daemon from waking the CPU.
    eventLoopDelay ??= monitorEventLoopDelay({ resolution: 20 });
    eventLoopDelay.reset();
    eventLoopDelay.enable();
    setSampleInterval(SAMPLE_INTERVAL_MS);
  }
  liveHosts[kind] += 1;

  let released = false;
  return (outcome = 'success') => {
    if (released) return;
    released = true;
    sessionGeneration += 1;
    liveHosts[kind] -= 1;
    closedSessionCount += 1;
    if (outcome === 'error') failedCloseCount += 1;
    lastCloseAt = performance.now();
    Metrics.addToCounter(Metric.DAEMON_AGENT_HOST_CLOSE_COUNT, 1, {
      agentHostMode: mode,
      type: kind,
      outcome,
    });
    if (liveHostCount() === 0) {
      eventLoopDelay?.disable();
      setSampleInterval(IDLE_SAMPLE_INTERVAL_MS);
      finalRelease = {
        generation: sessionGeneration,
        activity: activityGeneration,
      };
      armFinalCloseFollowUp(mode);
    }
  };
}
