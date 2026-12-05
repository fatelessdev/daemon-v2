import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { EnvironmentVariable } from '@factory/environment';
import { logException } from '@factory/logging';

import { ProfileEventKind, ProfilerMode } from '@/profiling/enums';
import {
  forceGarbageCollection,
  getBunVersion,
  getResourceSample,
} from '@/profiling/resourceSampling';
import type {
  InkCacheStatsProvider,
  InkRenderSample,
  LiveProfilerStats,
  ProfileEvent,
  ProfilerRunMetadata,
  ProfileRunSnapshot,
  ReactCommitSample,
  ResourceSample,
  StartupPhaseInput,
  StartupPhaseSample,
} from '@/profiling/types';
import {
  clearDisplayWidthCache,
  getDisplayWidthCacheStats,
} from '@/utils/displayWidth';
import {
  clearStaticRenderCache,
  getStaticRenderCacheStats,
  resetStaticRenderCacheStats,
} from '@/utils/staticRenderCache';

type Listener = () => void;

type ReactProfilerPhase = 'mount' | 'update' | 'nested-update';

const DISABLED_LIVE_STATS: LiveProfilerStats = Object.freeze({
  enabled: false,
  frames: 0,
});

interface StartRunOptions {
  mode: ProfilerMode;
  runId?: string;
  outputDir?: string;
  writeArtifacts?: boolean;
  includeJsc?: boolean;
}

const DEFAULT_INTERACTIVE_SAMPLE_INTERVAL_MS = 1000;

// Matches the StartupTraceRecorder pre-drain record cap; the buffer can
// never outgrow what the recorder is willing to replay.
const MAX_PRE_START_SAMPLES = 256;

function createRunId(mode: ProfilerMode): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  return `${mode}-${timestamp}-${process.pid}`;
}

function getDefaultProfileRoot(): string {
  return path.join(os.homedir(), '.factory-dev', 'profiles');
}

function getDefaultOutputDir(mode: ProfilerMode, runId: string): string {
  if (mode === ProfilerMode.Benchmark) {
    return path.join(process.cwd(), '.perf-results', runId);
  }
  return path.join(getDefaultProfileRoot(), runId);
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

// Random-pivot Hoare quickselect: expected linear time on any input, and
// equal frame times split across the pivot instead of degrading the scan.
// Reorders `values` in place to place the requested rank; callers pass an
// array they own.
function selectRankInPlace(values: number[], rank: number): number {
  let left = 0;
  let right = values.length - 1;
  while (left < right) {
    const pivot =
      values[left + Math.floor(Math.random() * (right - left + 1))]!;
    let i = left;
    let j = right;
    while (i <= j) {
      while (values[i]! < pivot) i++;
      while (values[j]! > pivot) j--;
      if (i <= j) {
        const swap = values[i]!;
        values[i] = values[j]!;
        values[j] = swap;
        i++;
        j--;
      }
    }
    if (rank <= j) right = j;
    else if (rank >= i) left = i;
    else return values[rank]!;
  }
  return values[rank]!;
}

/**
 * Nearest-rank percentile of `project` over `items`, which stay as read. The
 * projector's values go into the one array this builds and reorders, so no
 * caller-owned collection is written.
 */
function nearestRankPercentile<T>(
  items: readonly T[],
  project: (item: T) => number,
  p: number
): number {
  if (items.length === 0) {
    return 0;
  }
  const values = items.map(project);
  const index = Math.min(
    values.length - 1,
    Math.max(0, Math.ceil((p / 100) * values.length) - 1)
  );
  return Number(selectRankInPlace(values, index).toFixed(3));
}

export class CliProfilerService {
  private metadata: ProfilerRunMetadata | null = null;

  private writeArtifacts = false;

  private includeJsc = false;

  private currentPhase: string | undefined;

  private startedAtMs = 0;

  private resourceSamples: ResourceSample[] = [];

  private inkRenderSamples: InkRenderSample[] = [];

  private reactCommitSamples: ReactCommitSample[] = [];

  private startupPhaseSamples: StartupPhaseSample[] = [];

  // Startup projections replay before the run starts (bootstrap and
  // dispatch phases complete pre-render); buffer them so startRun can
  // admit them into the run instead of dropping pre-main coverage. Only
  // valid before the first run: later disabled-time samples belong to no
  // run and must not leak into a subsequent one.
  private preStartStartupPhaseSamples: StartupPhaseSample[] = [];

  private hasEverStarted = false;

  private pendingEvents: ProfileEvent[] = [];

  private eventFlushTimer: NodeJS.Timeout | null = null;

  private exitFlushRegistered = false;

  private listeners = new Set<Listener>();

  private resourceIntervalId: NodeJS.Timeout | null = null;

  private lastResourceSample: ResourceSample | undefined;

  private lastResourceSampleAt: number | undefined;

  private liveStatsSnapshot: LiveProfilerStats | undefined;

  private inkCacheStatsProvider: InkCacheStatsProvider | undefined;

  // Ink-aware surfaces (TUI bootstrap, benchmark scripts, tests) register the
  // provider; the service itself must stay ink-free so non-interactive
  // entrypoints can import it (see noInkInNonInteractiveImportGraph.test.ts).
  registerInkCacheStatsProvider(provider: InkCacheStatsProvider): void {
    this.inkCacheStatsProvider = provider;
  }

  isEnabled(): boolean {
    return this.metadata !== null;
  }

  getMetadata(): ProfilerRunMetadata | null {
    return this.metadata;
  }

  startRun(options: StartRunOptions): ProfilerRunMetadata {
    if (this.isEnabled()) {
      return this.metadata!;
    }

    const runId = options.runId ?? createRunId(options.mode);
    // Artifacts are appended until the run stops, and the process may change
    // directory in between (`droid exec --worktree` enters its checkout
    // inside the run), so the directory is fixed against the cwd at start.
    const outputDir = path.resolve(
      options.outputDir ?? getDefaultOutputDir(options.mode, runId)
    );
    this.writeArtifacts = options.writeArtifacts ?? true;
    this.includeJsc = options.includeJsc ?? true;
    this.startedAtMs = Date.now();
    this.resourceSamples = [];
    this.inkRenderSamples = [];
    this.reactCommitSamples = [];
    this.startupPhaseSamples = [];
    this.inkCacheStatsProvider?.clearStats();
    clearDisplayWidthCache();
    clearStaticRenderCache();
    resetStaticRenderCacheStats();
    this.lastResourceSample = undefined;
    this.lastResourceSampleAt = undefined;

    this.metadata = {
      runId,
      mode: options.mode,
      startedAt: new Date(this.startedAtMs).toISOString(),
      outputDir,
      pid: process.pid,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      bunVersion: getBunVersion(),
      ci: process.env.CI === 'true',
    };

    if (this.writeArtifacts) {
      fs.mkdirSync(outputDir, { recursive: true });
      writeJson(path.join(outputDir, 'metadata.json'), this.metadata);
    }

    this.recordEvent({
      kind: ProfileEventKind.RunStart,
      timestamp: Date.now(),
      runId,
      metadata: this.metadata,
    });
    for (const sample of this.preStartStartupPhaseSamples.splice(0)) {
      this.startupPhaseSamples.push(sample);
      this.recordEvent({
        kind: ProfileEventKind.StartupPhase,
        timestamp: sample.timestamp,
        runId,
        sample,
      });
    }
    this.hasEverStarted = true;
    this.notify();
    return this.metadata;
  }

  async stopRun(
    options: { takeFinalSample?: boolean } = {}
  ): Promise<ProfileRunSnapshot | null> {
    if (!this.isEnabled()) {
      return null;
    }

    this.stopResourceSampling();
    if (options.takeFinalSample ?? true) {
      await this.takeResourceSample('final', { forceGc: true });
    }
    const snapshot = this.getRunSnapshot();
    if (!snapshot) {
      return null;
    }

    this.recordEvent({
      kind: ProfileEventKind.RunStop,
      timestamp: Date.now(),
      runId: snapshot.metadata.runId,
      endedAt: snapshot.endedAt,
      durationMs: snapshot.durationMs,
    });

    if (this.writeArtifacts) {
      writeJson(
        path.join(snapshot.metadata.outputDir, 'snapshot.json'),
        snapshot
      );
    }

    // Queued JSONL events reference this run's output dir; write them out
    // before the run metadata is cleared.
    this.flushPendingEvents();
    this.metadata = null;
    this.currentPhase = undefined;
    this.notify();
    return snapshot;
  }

  getRunSnapshot(): ProfileRunSnapshot | null {
    if (!this.isEnabled()) {
      return null;
    }

    return {
      metadata: this.metadata!,
      endedAt: new Date().toISOString(),
      durationMs: Date.now() - this.startedAtMs,
      resourceSamples: [...this.resourceSamples],
      inkRenderSamples: [...this.inkRenderSamples],
      reactCommitSamples: [...this.reactCommitSamples],
      startupPhaseSamples: [...this.startupPhaseSamples],
      staticRenderCacheStats: getStaticRenderCacheStats(),
      displayWidthCacheStats: getDisplayWidthCacheStats(),
      inkCacheStats: this.inkCacheStatsProvider?.getStats(),
    };
  }

  startPhase(phase: string): void {
    if (!this.isEnabled()) return;
    this.currentPhase = phase;
    this.recordEvent({
      kind: ProfileEventKind.PhaseStart,
      timestamp: Date.now(),
      runId: this.metadata!.runId,
      phase,
    });
  }

  stopPhase(phase = this.currentPhase): void {
    if (!this.isEnabled() || !phase) return;
    this.recordEvent({
      kind: ProfileEventKind.PhaseStop,
      timestamp: Date.now(),
      runId: this.metadata!.runId,
      phase,
    });
    if (this.currentPhase === phase) {
      this.currentPhase = undefined;
    }
  }

  startResourceSampling(
    intervalMs = DEFAULT_INTERACTIVE_SAMPLE_INTERVAL_MS,
    options: { takeInitialSample?: boolean } = {}
  ): void {
    if (!this.isEnabled() || this.resourceIntervalId) {
      return;
    }

    if (options.takeInitialSample ?? true) {
      void this.takeResourceSample('initial', {
        forceGc: false,
        includeJsc: this.includeJsc,
      });
    }
    this.resourceIntervalId = setInterval(() => {
      void this.takeResourceSample('periodic', {
        forceGc: false,
        includeJsc: false,
      });
    }, intervalMs);
    this.resourceIntervalId.unref?.();
  }

  stopResourceSampling(): void {
    if (!this.resourceIntervalId) return;
    clearInterval(this.resourceIntervalId);
    this.resourceIntervalId = null;
  }

  async takeResourceSample(
    reason: string,
    options: { forceGc?: boolean; includeJsc?: boolean } = {}
  ): Promise<ResourceSample | null> {
    if (!this.isEnabled()) return null;

    const runId = this.metadata!.runId;

    if (options.forceGc) {
      forceGarbageCollection();
    }

    const now = Date.now();
    const intervalMs = this.lastResourceSampleAt
      ? now - this.lastResourceSampleAt
      : undefined;
    const sample = await getResourceSample({
      reason,
      phase: this.currentPhase,
      previousSample: this.lastResourceSample,
      intervalMs,
      includeJsc: options.includeJsc ?? this.includeJsc,
    });

    // Sampling is fired without awaiting (initial fire and unref'd interval),
    // so stopRun() can clear or replace the run while a sample is in flight;
    // a stale sample must not mutate state or record events for another run.
    if (this.metadata?.runId !== runId) {
      return null;
    }

    this.resourceSamples.push(sample);
    this.lastResourceSample = sample;
    this.lastResourceSampleAt = sample.timestamp;
    this.recordEvent({
      kind: ProfileEventKind.Resource,
      timestamp: sample.timestamp,
      runId,
      sample,
    });
    this.notify();
    return sample;
  }

  recordInkRender(metrics: {
    renderTime?: number;
    writeTime?: number;
    totalTime?: number;
  }): void {
    if (!this.isEnabled()) return;
    const sample: InkRenderSample = {
      timestamp: Date.now(),
      phase: this.currentPhase,
      renderTime: Number((metrics.renderTime ?? 0).toFixed(3)),
      writeTime:
        metrics.writeTime === undefined
          ? undefined
          : Number(metrics.writeTime.toFixed(3)),
      totalTime:
        metrics.totalTime === undefined
          ? undefined
          : Number(metrics.totalTime.toFixed(3)),
    };
    this.inkRenderSamples.push(sample);
    this.invalidateLiveStatsIfUnsubscribed();
    this.recordEvent({
      kind: ProfileEventKind.InkRender,
      timestamp: sample.timestamp,
      runId: this.metadata!.runId,
      sample,
    });
  }

  recordReactCommit = (
    id: string,
    phase: ReactProfilerPhase,
    actualDuration: number,
    baseDuration: number,
    startTime: number,
    commitTime: number
  ): void => {
    if (!this.isEnabled()) return;
    const sample: ReactCommitSample = {
      timestamp: Date.now(),
      phase: this.currentPhase,
      id,
      commitPhase: phase,
      actualDuration: Number(actualDuration.toFixed(3)),
      baseDuration: Number(baseDuration.toFixed(3)),
      startTime: Number(startTime.toFixed(3)),
      commitTime: Number(commitTime.toFixed(3)),
    };
    this.reactCommitSamples.push(sample);
    this.invalidateLiveStatsIfUnsubscribed();
    this.recordEvent({
      kind: ProfileEventKind.ReactCommit,
      timestamp: sample.timestamp,
      runId: this.metadata!.runId,
      sample,
    });
  };

  recordStartupPhase(input: StartupPhaseInput): void {
    const sample: StartupPhaseSample = {
      ...input,
      timestamp: Date.now(),
    };
    if (!this.isEnabled()) {
      if (
        !this.hasEverStarted &&
        this.preStartStartupPhaseSamples.length < MAX_PRE_START_SAMPLES
      ) {
        this.preStartStartupPhaseSamples.push(sample);
      }
      return;
    }
    this.startupPhaseSamples.push(sample);
    this.recordEvent({
      kind: ProfileEventKind.StartupPhase,
      timestamp: sample.timestamp,
      runId: this.metadata!.runId,
      sample,
    });
    this.notify();
  }

  getLiveStats(): LiveProfilerStats {
    if (this.liveStatsSnapshot) {
      return this.liveStatsSnapshot;
    }

    if (!this.isEnabled()) {
      this.liveStatsSnapshot = DISABLED_LIVE_STATS;
      return this.liveStatsSnapshot;
    }

    const latestResource =
      this.resourceSamples[this.resourceSamples.length - 1];
    const latestInk = this.inkRenderSamples[this.inkRenderSamples.length - 1];
    const recentByRegion = new Map<string, number>();
    for (const sample of this.reactCommitSamples.slice(-50)) {
      recentByRegion.set(
        sample.id,
        Math.max(recentByRegion.get(sample.id) ?? 0, sample.actualDuration)
      );
    }
    const hottest = [...recentByRegion.entries()].sort(
      (a, b) => b[1] - a[1]
    )[0];

    this.liveStatsSnapshot = {
      enabled: true,
      runId: this.metadata!.runId,
      mode: this.metadata!.mode,
      outputDir: this.metadata!.outputDir,
      frames: this.inkRenderSamples.length,
      rss: latestResource?.rss,
      heapUsed: latestResource?.heapUsed,
      external: latestResource?.external,
      arrayBuffers: latestResource?.arrayBuffers,
      cpuUtilization: latestResource?.cpuUtilization,
      inkRenderP95: nearestRankPercentile(
        this.inkRenderSamples,
        (sample) => sample.renderTime,
        95
      ),
      inkRenderLast: latestInk?.renderTime,
      hottestReactRegion: hottest?.[0],
      hottestReactCommitMs: hottest?.[1],
      staticRenderCacheStats: getStaticRenderCacheStats(),
      displayWidthCacheStats: getDisplayWidthCacheStats(),
      inkCacheStats: this.inkCacheStatsProvider?.getStats(),
    };
    return this.liveStatsSnapshot;
  }

  subscribe(listener: Listener): () => void {
    const listeners = this.listeners;
    let isSubscribed = true;

    listeners.add(listener);
    return () => {
      if (!isSubscribed) {
        return;
      }

      isSubscribed = false;
      listeners.delete(listener);
      if (listeners.size === 0) {
        this.invalidateLiveStats();
      }
    };
  }

  resetForTesting(): void {
    this.stopResourceSampling();
    if (this.eventFlushTimer) {
      clearTimeout(this.eventFlushTimer);
      this.eventFlushTimer = null;
    }
    this.pendingEvents = [];
    this.preStartStartupPhaseSamples = [];
    this.hasEverStarted = false;
    this.metadata = null;
    this.currentPhase = undefined;
    this.startedAtMs = 0;
    this.resourceSamples = [];
    this.inkRenderSamples = [];
    this.reactCommitSamples = [];
    this.startupPhaseSamples = [];
    clearDisplayWidthCache();
    clearStaticRenderCache();
    resetStaticRenderCacheStats();
    this.lastResourceSample = undefined;
    this.lastResourceSampleAt = undefined;
    this.writeArtifacts = false;
    this.includeJsc = false;
    this.notify();
  }

  /**
   * Queues a JSONL event and flushes on the next timer tick. Startup
   * projections call into the profiler synchronously from instrumented
   * operations, so serialization and disk appends must stay off the
   * measured path.
   */
  private recordEvent(event: ProfileEvent): void {
    if (!this.isEnabled() || !this.writeArtifacts) {
      return;
    }
    this.pendingEvents.push(event);
    if (this.eventFlushTimer) return;
    if (!this.exitFlushRegistered) {
      this.exitFlushRegistered = true;
      process.once('exit', () => this.flushPendingEvents());
    }
    this.eventFlushTimer = setTimeout(() => {
      this.eventFlushTimer = null;
      this.flushPendingEvents();
    }, 0);
    this.eventFlushTimer.unref?.();
  }

  private flushPendingEvents(): void {
    if (this.eventFlushTimer) {
      clearTimeout(this.eventFlushTimer);
      this.eventFlushTimer = null;
    }
    if (this.pendingEvents.length === 0) return;
    const events = this.pendingEvents;
    this.pendingEvents = [];
    if (!this.metadata || !this.writeArtifacts) return;
    fs.appendFileSync(
      path.join(this.metadata.outputDir, 'profile.jsonl'),
      `${events.map((event) => JSON.stringify(event)).join('\n')}\n`
    );
  }

  private notify(): void {
    this.invalidateLiveStats();
    for (const listener of this.listeners) {
      listener();
    }
  }

  private invalidateLiveStats(): void {
    this.liveStatsSnapshot = undefined;
  }

  private invalidateLiveStatsIfUnsubscribed(): void {
    // useSyncExternalStore requires getSnapshot() to stay referentially stable
    // until the store notifies subscribers. Resource samples provide that
    // notification cadence for the overlay; render callbacks only accumulate
    // data between ticks.
    if (this.listeners.size === 0) {
      this.invalidateLiveStats();
    }
  }
}

const cliProfilerService = new CliProfilerService();

export function getCliProfilerService(): CliProfilerService {
  return cliProfilerService;
}

export function shouldEnableCliProfilerFromEnv(): boolean {
  return (
    process.env.DROID_PROFILE === '1' ||
    process.env.DROID_PROFILE === 'true' ||
    process.env.DROID_PROFILE_OVERLAY === '1' ||
    process.env.DROID_PROFILE_OVERLAY === 'true' ||
    process.env.DROID_REACT_DEVTOOLS === '1' ||
    process.env.DROID_REACT_DEVTOOLS === 'true'
  );
}

export function shouldShowProfilerOverlayFromEnv(): boolean {
  return (
    process.env.DROID_PROFILE_OVERLAY === '1' ||
    process.env.DROID_PROFILE_OVERLAY === 'true'
  );
}

/**
 * Runs `fn` with the in-process profiler active when profiling is enabled via
 * env. Unlike the TUI (main.tsx), the headless `droid exec` path has no profiler
 * wiring, so this is what lets the evals harness collect a per-run snapshot.
 * A no-op passthrough when profiling is disabled. The snapshot is flushed in a
 * finally so it survives task failures; the output dir comes from
 * FACTORY_PROFILE_DIR so the harness can read a deterministic path.
 */
export async function runWithExecProfiler<T>(fn: () => Promise<T>): Promise<T> {
  if (!shouldEnableCliProfilerFromEnv()) {
    return fn();
  }
  const profiler = getCliProfilerService();
  profiler.startRun({
    mode: ProfilerMode.Interactive,
    outputDir: process.env[EnvironmentVariable.FACTORY_PROFILE_DIR],
    writeArtifacts: true,
    includeJsc: true,
  });
  profiler.startResourceSampling();
  try {
    return await fn();
  } finally {
    await profiler.stopRun().catch((error) => {
      logException(error, '[exec] Failed to flush CLI profiler snapshot');
    });
  }
}
