import { ScriptFailureCategory } from '@factory/common/session';
import { raceWithAbort } from '@factory/daemon-sdk';
import { logWarn, Metrics } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import {
  getStartupTraceRecorder,
  SpanName,
  StartupOperationJoin,
  StartupPhase,
} from '@factory/logging/tracing/startup';
import { getErrorKind } from '@factory/utils/errors/errorCode';
import { nextRetryDelay } from '@factory/utils/function';

import type {
  ReplWorkerClient,
  ReplWorkerContent,
  ReplWorkerStartRecord,
} from '@/repl/protocol/types';
import { ScriptRunError } from '@/repl/worker/errors';
import {
  captureStartupGeneration,
  evaluateTranspiled,
  getReplWorkerExitDiagnostic,
  launchIdentity,
  settledLaunchIdentity,
  spawnReplWorkerClient,
  staleRuntimeMismatch,
  workerRuntimeError,
} from '@/repl/worker/processClient';
import type { ReplWorkerProcessClient } from '@/repl/worker/processClient';
import type { LaunchedWorker, LaunchIdentity } from '@/repl/worker/types';
import { getAgentRuntimeScope } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { getSandboxService } from '@/services/SandboxService';

import type { RetrySchedule } from '@factory/utils/function';

const WORKER_WARMUP_EVALUATION_TIMEOUT_MS = 5_000;

const WORKER_START_RETRY = {
  // The extracted runtime is resolved once per process, so a stale one fails
  // every later start the same way.
  retries: (error) => (staleRuntimeMismatch(error) ? 0 : Infinity),
  delay: 60_000,
  exponentialBackoff: true,
  backoffFactor: 2,
  maxDelay: 30 * 60_000,
  jitter: false,
} as const satisfies RetrySchedule;

/** A ready worker waiting for the next caller with its launch identity. */
interface ParkedWorker {
  readonly client: ReplWorkerProcessClient;
  /** Out of its slot, the process-wide set, and its TTL. */
  unpark(): void;
}

/**
 * One launch identity's workers, at most one parked and at most one
 * starting, and the record of its starts. Every round is 0 until a start
 * settles, so a session sees Script and its first setup warms.
 */
interface WorkerSlot {
  parked?: ParkedWorker;
  /**
   * The latest start here, which runs once the one before it settled.
   * Resolves true once a worker is parked here, false when it was refused
   * or failed.
   */
  starting?: Promise<boolean>;
  /** The round new starts are admitted to. */
  round: number;
  /** The round the latest success opened: each from it up to `round` failed. */
  failingSince: number;
  /** When a start may next be attempted: 0 unless the latest round failed. */
  retryAt: number;
  /** The number of the latest failed start here, 0 before any. */
  lastFailure: number;
}

/** Failed starts in this process, which number each one. */
let failedStarts = 0;

/**
 * Admit a start to its launch identity's current round, returning the one
 * writer of its outcome. Starts of one round ran together, so their failures
 * share a cause and one backoff step: the first failure ends the round, and
 * so does every success. Callers decide when a start succeeded: a probe only
 * after its check passed and the worker returned to idle. A cancelled start
 * publishes neither, and one whose scope moved on writes to a pool no caller
 * reads again.
 */
function admitStart(
  slot: WorkerSlot
): (succeeded: boolean, error?: unknown) => void {
  const round = slot.round;
  return (succeeded, error) => {
    if (error instanceof ToolAbortError) return;
    if (succeeded) {
      slot.round += 1;
      slot.failingSince = slot.round;
      slot.retryAt = 0;
      return;
    }
    // A success has settled since this start was admitted. Its failure
    // neither hides Script again nor restarts the backoff, and is not
    // numbered.
    if (round < slot.failingSince) return;
    failedStarts += 1;
    slot.lastFailure = failedStarts;
    slot.round = Math.max(slot.round, round + 1);
    // Passes the failed rounds before this one (0 for the first) so the
    // first wait is the base delay, although nextRetryDelay documents a
    // 1-based attempt count. A failure never shortens the wait: the starts
    // of a round settle in any order, and one that ends no retry must
    // outlast the others' finite waits.
    slot.retryAt = Math.max(
      slot.retryAt,
      Date.now() +
        (nextRetryDelay(WORKER_START_RETRY, error, round - slot.failingSince) ??
          Infinity)
    );
  };
}

/** Whether the latest start here failed and its backoff has not ended. */
function startBackedOff(slot: WorkerSlot): boolean {
  return Date.now() < slot.retryAt;
}

/** Spawn a worker for `identity`, recording the start's outcome in `slot`. */
async function startReplWorker(
  identity: LaunchIdentity,
  source: 'script' | 'oracle',
  slot: WorkerSlot
): Promise<LaunchedWorker> {
  const record = admitStart(slot);
  try {
    const worker = await spawnReplWorkerClient(identity, source);
    record(true);
    return worker;
  } catch (error) {
    record(false, error);
    throw error;
  }
}

/**
 * Check that a worker evaluates `text(1 + 1)` and returns to idle, recording
 * the start only then: the parked worker given, else a new one. The probe is
 * the one start that also proves an evaluation, so a host whose workers
 * start but cannot run offers direct tools, and one whose worker is parked
 * still learns that Script runs again.
 */
async function probeReplWorker(
  identity: LaunchIdentity,
  parked: LaunchedWorker | undefined,
  slot: WorkerSlot
): Promise<LaunchedWorker> {
  const record = admitStart(slot);
  try {
    return await getStartupTraceRecorder().runOperation(
      {
        name: SpanName.CLI_STARTUP_PHASE,
        phase: StartupPhase.ScriptWorkerWarm,
        join: StartupOperationJoin.Detached,
      },
      async () => {
        const worker =
          parked ?? (await spawnReplWorkerClient(identity, 'prewarm'));
        const { client } = worker;
        const abort = new AbortController();
        const output: ReplWorkerContent[] = [];
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            abort.abort();
            reject(new MetaError('Script worker warmup timed out'));
          }, WORKER_WARMUP_EVALUATION_TIMEOUT_MS);
          timeout.unref?.();
        });
        try {
          const evaluation = evaluateTranspiled(client, {
            code: 'text(1 + 1)',
            bindings: [],
            abortSignal: abort.signal,
            onContent: async (content) => {
              output.push(content);
            },
            // The probe binds no tool, so the client fails the transport on
            // any call before it reaches here.
            onToolCall: async () => {
              throw new MetaError(
                'Unexpected tool call during Script worker warmup'
              );
            },
          });
          await Promise.race([
            Promise.all([evaluation.started, evaluation.result]),
            deadline,
          ]);
          // The worker discards a program's trailing value (its result is
          // always null), so the probe checks the text() output instead.
          const [content] = output;
          if (
            output.length !== 1 ||
            content?.type !== 'text' ||
            content.value !== '2'
          )
            throw new MetaError('Invalid Script worker warmup result');
          if (!client.release()) {
            throw new MetaError('Script worker did not return to idle');
          }
        } catch (error) {
          await client.kill();
          throw error;
        } finally {
          clearTimeout(timeout);
        }
        record(true);
        return worker;
      }
    );
  } catch (error) {
    record(false, error);
    throw error;
  }
}

/** How long a parked worker waits for its next caller before it is closed. */
const IDLE_WORKER_TTL_MS = 2 * 60_000;
/**
 * Parked workers across every pool in the process. A daemon hosts many
 * sessions, each in its own pool, and an idle worker keeps the heap its
 * largest evaluation grew, so idle memory needs a bound no single pool sees.
 */
const PARKED_WORKER_LIMIT = 4;

/** Every parked worker in the process, oldest first. */
const parkedWorkers = new Set<ParkedWorker>();

/** Stop a worker no caller waits on; a worker that will not stop is logged, never thrown. */
function stopWorker(
  client: ReplWorkerProcessClient,
  verb: 'close' | 'kill'
): Promise<void> {
  return client[verb]().catch((error: unknown) => {
    logWarn('[Script] Worker did not stop', {
      errorName: getErrorKind(error),
      pid: client.pid,
    });
  });
}

function evict(parked: ParkedWorker): void {
  parked.unpark();
  void stopWorker(parked.client, 'close');
}

/**
 * A pool start is a warm nobody waits on, so it is refused while starts here
 * back off. After a failed start it also waits while the caller's sandbox
 * stays unavailable: that start is known to fail until the sandbox is
 * reinitialized. Before any start here has settled the sandbox is not
 * consulted, so a first warm under an unavailable sandbox runs and fails at
 * sandbox wrapping.
 */
function poolStartRefused(slot: WorkerSlot): boolean {
  return (
    startBackedOff(slot) ||
    (slot.round !== slot.failingSince && getSandboxService().isUnavailable())
  );
}

/**
 * The warm workers of one launch owner: an agent scope's cwd generation, or
 * the process outside every scope. A worker returns here only from a caller
 * that finished with it cleanly, and only if it proves it is idle again. It
 * leaves the moment it retires, so a worker that exits while parked is
 * cleaned up as it exits.
 */
interface ReplWorkerPool {
  /** The slot for `key`, holding its start record; made by the first start there. */
  slot(key: string): WorkerSlot;
  /** The slot for `key` if a start made one; never makes one. */
  peek(key: string): WorkerSlot | undefined;
  take(key: string): ReplWorkerProcessClient | undefined;
  starting(key: string): Promise<boolean> | undefined;
  /**
   * Have a worker parked for `key`, once the start in flight there settled:
   * `launch` is given the worker parked there then, if any, and what it
   * returns, launched for `key`, is parked. True once a worker is parked
   * there. Without a parked worker, a start the backoff here refuses is not
   * attempted.
   */
  start(
    key: string,
    launch: (parked: LaunchedWorker | undefined) => Promise<LaunchedWorker>
  ): Promise<boolean>;
  /** Park a worker its caller finished with cleanly, if it is idle again; otherwise let it go. */
  park(worker: LaunchedWorker): Promise<void>;
  dispose(): void;
}

function createWorkerPool(): ReplWorkerPool {
  const slots = new Map<string, WorkerSlot>();
  let disposed = false;

  // Only starts make slots, and they are kept for the pool's life: a pool is
  // one scope's cwd generation, whose launching identities are few, and a
  // dropped slot would forget its start record.
  const slotFor = (key: string): WorkerSlot => {
    let slot = slots.get(key);
    if (!slot) {
      slot = { round: 0, failingSince: 0, retryAt: 0, lastFailure: 0 };
      slots.set(key, slot);
    }
    return slot;
  };

  const park = ({ key, client }: LaunchedWorker): Promise<void> => {
    if (!client.release()) return stopWorker(client, 'kill');
    const slot = disposed ? undefined : slotFor(key);
    if (!slot || slot.parked) return stopWorker(client, 'close');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const parking = new AbortController();
    const parked: ParkedWorker = {
      client,
      unpark: () => {
        clearTimeout(timer);
        parking.abort();
        parkedWorkers.delete(parked);
        slot.parked = undefined;
      },
    };
    client.retired.addEventListener('abort', () => evict(parked), {
      once: true,
      signal: parking.signal,
    });
    timer = setTimeout(() => evict(parked), IDLE_WORKER_TTL_MS);
    timer.unref?.();
    slot.parked = parked;
    parkedWorkers.add(parked);
    const [oldest] = parkedWorkers;
    if (oldest && parkedWorkers.size > PARKED_WORKER_LIMIT) evict(oldest);
    return Promise.resolve();
  };

  const take = (key: string): ReplWorkerProcessClient | undefined => {
    const parked = slots.get(key)?.parked;
    parked?.unpark();
    return parked?.client;
  };

  return {
    slot: slotFor,
    peek: (key) => slots.get(key),
    take,
    starting: (key) => slots.get(key)?.starting,
    start(key, launch) {
      const slot = slotFor(key);
      const run = async (): Promise<boolean> => {
        const parked = take(key);
        // A start queued behind another runs only while its pool is live: a
        // pool is its scope's cwd generation, which may have moved on.
        if (disposed || (!parked && poolStartRefused(slot))) return false;
        try {
          await park(await launch(parked && { key, client: parked }));
          return slot.parked !== undefined;
        } catch (error) {
          const exit = getReplWorkerExitDiagnostic(error);
          logWarn('[Script] Worker warmup failed', {
            errorName: getErrorKind(error),
            ...(exit && {
              exitCode: exit.exitCode,
              signal: exit.signal,
              reason: exit.stderrClassification,
            }),
          });
          return false;
        }
      };
      // A start never answers for another: each runs its own launch on what
      // the one before it parked, so a prewarm that follows an oracle start
      // still probes that worker and records the outcome.
      const starting = (slot.starting ?? Promise.resolve(false))
        .then(run)
        .finally(() => {
          if (slot.starting === starting) slot.starting = undefined;
        });
      slot.starting = starting;
      return starting;
    },
    park,
    dispose() {
      disposed = true;
      for (const { parked } of slots.values()) {
        if (parked) evict(parked);
      }
    },
  };
}

const workerPoolDescriptor = createAgentServiceDescriptor({
  name: 'ScriptWorkerPool',
  lifecycle: 'cwd',
  create: createWorkerPool,
  dispose: (pool: ReplWorkerPool) => pool.dispose(),
});
const processWorkerPool = createWorkerPool();

/** The current scope's pool, the process's outside every scope; none for a scope that is closing. */
function workerPool(): ReplWorkerPool | undefined {
  const scope = getAgentRuntimeScope();
  if (!scope) return processWorkerPool;
  return scope.isActive ? scope.getService(workerPoolDescriptor) : undefined;
}

/**
 * One caller's use of a pooled worker. Its dispose is one-shot, so a caller
 * that disposes twice, or late, never reaches the worker once it serves
 * someone else: `'complete'` parks it if it is idle again, `'abort'` kills
 * its process tree.
 */
function lease(pool: ReplWorkerPool, worker: LaunchedWorker): ReplWorkerClient {
  let ended: Promise<void> | undefined;
  return {
    pid: worker.client.pid,
    evaluate: (request) => {
      if (ended) throw workerRuntimeError('Script worker has been released');
      return evaluateTranspiled(worker.client, request);
    },
    dispose: (reason) => {
      ended ??=
        reason === 'complete' ? pool.park(worker) : worker.client.kill();
      return ended;
    },
  };
}

/**
 * The worker for a Script run, or for an oracle dry run: the one parked for
 * its session and cwd, else the one the start in flight for them parks, else
 * one of its own. A warm worker is not a start, so it is served even inside
 * the backoff. Inside the backoff a spawn is refused and records nothing: the
 * failure it follows is already recorded. An oracle dry run's spawn is the
 * Script run's own, started early, so it records the same way; only its
 * latency is not a Script run's. Once `signal` aborts, the acquisition
 * rejects with its reason and takes no worker: one still waiting for the
 * sandbox or a start starts none, and one starting its own leaves that
 * worker to be parked once it is ready.
 */
export async function acquireReplWorker({
  sessionId,
  cwd,
  signal,
  source = 'script',
}: {
  sessionId: string;
  cwd: string;
  signal?: AbortSignal;
  source?: 'script' | 'oracle';
}): Promise<ReplWorkerClient> {
  const isCurrent = captureStartupGeneration();
  const pool = workerPool();
  if (!pool || !isCurrent()) throw new ToolAbortError();
  signal?.throwIfAborted();
  const acquiredAt = performance.now();
  // Set as each way of acquiring is entered: one refused before any
  // acquires nothing, so it records no latency.
  let acquisition: 'warm' | 'joined' | 'spawned' | undefined;
  const recordAcquisition = (outcome: 'success' | 'error' | 'cancelled') => {
    if (!acquisition || source !== 'script') return;
    Metrics.recordHistogram(
      Metric.CLI_SCRIPT_WORKER_ACQUIRE_LATENCY,
      performance.now() - acquiredAt,
      {
        os: process.platform,
        arch: process.arch,
        startType: acquisition,
        outcome,
      }
    );
  };
  const currentIdentity = () =>
    raceWithAbort(settledLaunchIdentity(sessionId, cwd, isCurrent), signal);
  try {
    let identity = await currentIdentity();
    let warm = pool.take(identity.key);
    if (warm) {
      acquisition = 'warm';
    } else {
      const starting = pool.starting(identity.key);
      if (starting) {
        acquisition = 'joined';
        await raceWithAbort(starting, signal);
        // The start parked under the identity it launched under, which a
        // sandbox reinitialization meanwhile may have moved on from.
        identity = await currentIdentity();
        warm = pool.take(identity.key);
      }
    }
    if (warm) {
      recordAcquisition('success');
      return lease(pool, { key: identity.key, client: warm });
    }
    const slot = pool.slot(identity.key);
    if (startBackedOff(slot)) {
      throw new ScriptRunError(
        'Script worker could not start. Use direct tools instead.',
        ScriptFailureCategory.WorkerStartup
      );
    }
    acquisition = 'spawned';
    const spawning = startReplWorker(identity, source, slot);
    const worker = await raceWithAbort(spawning, signal).catch(
      (error: unknown) => {
        if (signal?.aborted) {
          void spawning.then(
            (late) => pool.park(late),
            () => {}
          );
        }
        throw error;
      }
    );
    recordAcquisition('success');
    return lease(pool, worker);
  } catch (error) {
    recordAcquisition(
      error instanceof ToolAbortError || signal?.aborted ? 'cancelled' : 'error'
    );
    throw error;
  }
}

/**
 * The start record of this session's workers in this cwd, under the launch
 * identity they have now; another session's starts never reach it. A
 * SessionService adopts it only when a turn's loop starts and, failures
 * only, at each request (`SessionService.isScriptWorkerAvailable`), so a
 * start that succeeds mid-turn does not switch that turn's tools to Script.
 */
export function getReplWorkerStartRecord(
  sessionId: string,
  cwd: string
): ReplWorkerStartRecord {
  // A read makes no slot, so a session that never starts a worker leaves
  // nothing in the pool.
  const slot = workerPool()?.peek(launchIdentity(sessionId, cwd).key);
  return {
    available: !slot || slot.round === slot.failingSince,
    lastFailure: slot?.lastFailure ?? 0,
  };
}

/** The worker parked for this session and cwd, if one is; never waits or spawns. */
export function takeReplWorker({
  sessionId,
  cwd,
}: {
  sessionId: string;
  cwd: string;
}): ReplWorkerClient | undefined {
  const pool = workerPool();
  if (!pool) return undefined;
  const { key } = launchIdentity(sessionId, cwd);
  const client = pool.take(key);
  return client && lease(pool, { key, client });
}

/**
 * Park a worker for this session and cwd ahead of its next caller; true once
 * one is parked. Never blocks a turn and never rejects. A prewarm also
 * probes the worker with an evaluation, so a session learns early whether
 * Script can run. The start is registered, joined, and launched under the
 * identity read once the sandbox has initialized.
 */
export async function warmReplWorker({
  sessionId,
  cwd,
  source,
}: {
  sessionId: string;
  cwd: string;
  source: 'prewarm' | 'oracle';
}): Promise<boolean> {
  const pool = workerPool();
  if (!pool) return false;
  let identity: LaunchIdentity;
  // An acquisition asked for after this warm must find its start
  // registered, so this awaits no more before registering than an
  // acquisition does before its lookup.
  try {
    identity = await settledLaunchIdentity(sessionId, cwd);
  } catch {
    // Only a scope that moved on rejects, and it starts nothing.
    return false;
  }
  const slot = pool.slot(identity.key);
  if (source === 'prewarm') {
    return await pool.start(identity.key, (parked) =>
      probeReplWorker(identity, parked, slot)
    );
  }
  // An oracle start only needs a worker parked, which the start in flight
  // provides; queueing behind it would re-park that worker once per dry run.
  return await (pool.starting(identity.key) ??
    pool.start(
      identity.key,
      async (parked) =>
        parked ?? (await startReplWorker(identity, source, slot))
    ));
}
