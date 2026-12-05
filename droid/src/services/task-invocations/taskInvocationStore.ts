import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  AgentTurnCompletionReason,
  TaskInvocationStatus,
  TERMINAL_TASK_INVOCATION_STATUSES,
  type SubagentInvocationSummary,
} from '@factory/droid-sdk-core/protocol/droid';
import { EnvironmentVariable, resolveEnv } from '@factory/environment';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFactoryHomeOperationalPath } from '@factory/runtime/cli/home';
import {
  acquireFileLock,
  FileLockAbortedError,
  FileLockTimeoutError,
  getFileLockFamily,
  releaseFileLock,
  tryReclaimFileLock,
} from '@factory/runtime/file-lock';
import {
  loadJsonFileWithBackup,
  mutateJsonFileAtomic,
} from '@factory/runtime/json-store';
import { getErrorCode } from '@factory/utils/errors';

import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import type { TurnCompletion } from '@/exec/types';
import { getTaskCompletionCategoryFromReason } from '@/services/task-invocations/completion';
import {
  MAX_SUPPORTED_TASK_INVOCATION_DEPTH,
  MAX_TASK_INVOCATION_LINEAGE_EDGES,
  TASK_INVOCATION_PROCESS_LEASE_MS,
} from '@/services/task-invocations/constants';
import {
  TaskCompletionCategory,
  TaskGenerationCloseOutcome,
  TaskInvocationRecoveryApplication,
  TaskInvocationRejectionReason,
} from '@/services/task-invocations/enums';
import type {
  TaskInvocationPublishOptions,
  TaskInvocationRecoveryApplicationResult,
  TaskInvocationState,
  TaskInvocationUpsertInput,
} from '@/services/task-invocations/types';
import {
  isSameStoppedScriptCalls,
  projectAgentTurnStopReason,
  projectStoppedScriptCalls,
  toKnownAgentTurnCompletionReason,
} from '@/utils/agentTurnCompletion';
import { generateUUID } from '@/utils/uuid';

interface PersistedTaskInvocationState extends Omit<
  TaskInvocationState,
  'status' | 'completionReason' | 'stopReason' | 'stoppedScriptCalls'
> {
  status: string;
  completionReason?: string;
  /**
   * Whatever the binary that wrote the row recorded. Unlike the fields above,
   * a stop reason is not required to be a value this build models: it only
   * explains an already-terminal reason, every reader drops one it does not
   * recognise, and a newer binary's shape must not make the row unreadable.
   */
  stopReason?: unknown;
  /** Read like `stopReason`: a list this build cannot use names no call. */
  stoppedScriptCalls?: unknown;
}

/** The ledger file: one row per Task generation, in generation order. */
interface TaskInvocationStoreRoot {
  invocations: unknown[];
}

/**
 * The ledger as this version reads it. `invocations` are the rows it can
 * read, in ledger order; `rows` are all of the file's rows, including those a
 * newer version wrote in a shape this one cannot read. Mutators edit
 * `invocations`, and a write puts the edited rows back among the rest, so a
 * row this version cannot read is kept as the JSON value it was, in its
 * place. Rows are edited in place: a row object that leaves `invocations`
 * counts as removed, and one new to it as appended, which is how a resumed
 * generation moves behind the newer ones of its child.
 */
interface TaskInvocationLedger {
  invocations: PersistedTaskInvocationState[];
  rows: readonly unknown[];
}

interface CachedTaskInvocationStore {
  storePath: string;
  inode: number;
  modifiedAtMs: number;
  size: number;
  data: TaskInvocationLedger;
}

let cachedStore: CachedTaskInvocationStore | undefined;
const taskInvocationLockMaintenancePaths = new Set<string>();

function emptyStore(): TaskInvocationStoreRoot {
  return { invocations: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isOptionalNumber(value: unknown): value is number | undefined {
  return value === undefined || typeof value === 'number';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isPersistedTaskInvocationState(
  value: unknown
): value is PersistedTaskInvocationState {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.taskInvocationId === 'string' &&
    typeof value.parentSessionId === 'string' &&
    typeof value.parentToolUseId === 'string' &&
    typeof value.childSessionId === 'string' &&
    typeof value.runInBackground === 'boolean' &&
    isNonEmptyString(value.status) &&
    isOptionalString(value.subagentType) &&
    isOptionalString(value.description) &&
    isOptionalString(value.cwd) &&
    isOptionalString(value.parentTranscriptPath) &&
    isOptionalString(value.parentCwd) &&
    isOptionalString(value.parentAutonomyMode) &&
    isOptionalString(value.machineId) &&
    isOptionalString(value.automationRunSessionId) &&
    isOptionalNumber(value.toolUseCount) &&
    isOptionalNumber(value.durationMs) &&
    isOptionalString(value.promptMessageId) &&
    isOptionalNumber(value.daemonReapedAt) &&
    isOptionalNumber(value.processObservedAt) &&
    isOptionalNumber(value.hostPid) &&
    (value.completionReason === undefined ||
      isNonEmptyString(value.completionReason)) &&
    (value.completionEvidenceVersion === undefined ||
      (typeof value.completionEvidenceVersion === 'number' &&
        Number.isInteger(value.completionEvidenceVersion) &&
        value.completionEvidenceVersion >= 1)) &&
    isOptionalNumber(value.subagentStopHookClaimedAt) &&
    isOptionalNumber(value.stoppedByUserAt) &&
    isOptionalNumber(value.publishedAt) &&
    typeof value.createdAt === 'number' &&
    typeof value.updatedAt === 'number'
  );
}

/**
 * The check handed to the JSON store loader, which serves and restores the
 * backup when it fails. It ignores rows: a row written by a newer version
 * must not make the loader roll the whole ledger back to its backup.
 */
function isTaskInvocationStoreRoot(
  value: unknown
): value is TaskInvocationStoreRoot {
  return isRecord(value) && Array.isArray(value.invocations);
}

function readLedger(root: TaskInvocationStoreRoot): TaskInvocationLedger {
  const invocations = root.invocations.filter(isPersistedTaskInvocationState);
  if (invocations.length < root.invocations.length) {
    logWarn(
      '[Agent] Task invocation ledger holds rows this version cannot read',
      {
        count: root.invocations.length - invocations.length,
      }
    );
  }
  return { invocations, rows: root.invocations };
}

/** The file's rows after a mutation, per the `TaskInvocationLedger` rule. */
function toLedgerRows({ invocations, rows }: TaskInvocationLedger): unknown[] {
  const kept = new Set<unknown>(invocations);
  const loaded = new Set<unknown>(rows);
  return [
    ...rows.filter(
      (row) => kept.has(row) || !isPersistedTaskInvocationState(row)
    ),
    ...invocations.filter((invocation) => !loaded.has(invocation)),
  ];
}

export function getStorePaths(): { storePath: string; backupPath: string } {
  const vitestWorkerId = resolveEnv({
    name: EnvironmentVariable.VITEST_WORKER_ID,
  });
  if (vitestWorkerId !== undefined) {
    // The worker id is part of the name because the thread pool runs test
    // files concurrently inside one process: pid alone would hand every
    // store-backed suite the same ledger file.
    const storePath = path.join(
      os.tmpdir(),
      `factory-task-invocations-${process.pid}-${vitestWorkerId}.json`
    );
    return { storePath, backupPath: `${storePath}.bak` };
  }

  const storePath = getFactoryHomeOperationalPath(
    'state',
    'task-invocations.json'
  );
  return { storePath, backupPath: `${storePath}.bak` };
}

function getTaskInvocationLockFamilyPath(filePath: string): string {
  return path.join(path.dirname(filePath), 'task-invocations');
}

export function getTaskInvocationGenerationLockPath(
  childSessionId: string
): string {
  const { storePath } = getStorePaths();
  const childKey = createHash('sha256')
    .update(storePath)
    .update('\0')
    .update(childSessionId)
    .digest('hex')
    .slice(0, 32);
  return `${getTaskInvocationLockFamilyPath(storePath)}.${childKey}.lock`;
}

function isTaskInvocationLockArtifact(
  fileName: string,
  storePath: string
): boolean {
  const family = getFileLockFamily(fileName);
  if (family === undefined) return false;
  const storeName = path.basename(storePath);
  return (
    family === 'task-invocations' ||
    family === storeName ||
    (family.startsWith(`${storeName}.`) &&
      /^[a-f0-9]{64}\.generation$/.test(family.slice(storeName.length + 1)))
  );
}

async function sweepTaskInvocationLockArtifacts(
  storePath: string
): Promise<void> {
  const directory = path.dirname(storePath);
  let entries: string[];
  try {
    entries = await fs.promises.readdir(directory);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return;
    }
    logWarn('[Agent] Failed to scan Task invocation lock artifacts', {
      cause: error,
    });
    return;
  }

  const artifacts = entries.filter((fileName) =>
    isTaskInvocationLockArtifact(fileName, storePath)
  );
  const failures: unknown[] = [];
  let reclaimedCount = 0;
  for (const fileName of artifacts) {
    try {
      if (await tryReclaimFileLock(path.join(directory, fileName))) {
        reclaimedCount += 1;
      }
    } catch (error) {
      failures.push(error);
    }
  }
  if (reclaimedCount > 0) {
    logWarn('[Agent] Reclaimed stale Task invocation lock artifacts', {
      count: reclaimedCount,
    });
  }
  if (failures.length > 0) {
    logWarn('[Agent] Failed to clean up Task invocation lock artifacts', {
      count: failures.length,
      cause: failures[0],
    });
  }
}

function startTaskInvocationLockMaintenance(storePath: string): void {
  if (taskInvocationLockMaintenancePaths.has(storePath)) {
    return;
  }
  taskInvocationLockMaintenancePaths.add(storePath);
  setTimeout(() => {
    void sweepTaskInvocationLockArtifacts(storePath)
      .catch((error) => {
        logWarn('[Agent] Task invocation lock maintenance failed', {
          cause: error,
        });
      })
      .finally(() => {
        taskInvocationLockMaintenancePaths.delete(storePath);
      });
  }, 0).unref();
}

async function withChildSessionGenerationLock<T>(
  childSessionId: string,
  operation: () => Promise<T>,
  options?: { signal?: AbortSignal }
): Promise<T> {
  const lockPath = getTaskInvocationGenerationLockPath(childSessionId);
  let ownerToken: string;
  try {
    ownerToken = await acquireFileLock(lockPath, {
      ...(options?.signal && { signal: options.signal }),
    });
  } catch (error) {
    // A caller that abandoned its wait must not fall through to the
    // unfenced degraded path below: it asked to stop, not to run without
    // the generation fence.
    if (
      error instanceof FileLockTimeoutError ||
      error instanceof FileLockAbortedError
    ) {
      throw error;
    }
    logWarn(
      '[Agent] Task generation file locks unavailable; continuing without fence',
      {
        code: getErrorCode(error) ?? 'unknown',
      }
    );
    return await operation();
  }
  try {
    return await operation();
  } finally {
    await releaseFileLock(lockPath, ownerToken);
  }
}

function loadStore({
  readOnly = false,
}: { readOnly?: boolean } = {}): TaskInvocationLedger {
  const { storePath, backupPath } = getStorePaths();
  let observedStats: fs.Stats | undefined;
  try {
    const stats = fs.statSync(storePath);
    observedStats = stats;
    if (
      cachedStore?.storePath === storePath &&
      cachedStore.inode === stats.ino &&
      cachedStore.modifiedAtMs === stats.mtimeMs &&
      cachedStore.size === stats.size
    ) {
      return cachedStore.data;
    }
  } catch {
    cachedStore = undefined;
  }

  const data = readLedger(
    loadJsonFileWithBackup(
      storePath,
      backupPath,
      isTaskInvocationStoreRoot,
      emptyStore,
      { throwOnError: true, readOnly }
    )
  );
  try {
    const stats = fs.statSync(storePath);
    cachedStore =
      observedStats &&
      observedStats.ino === stats.ino &&
      observedStats.mtimeMs === stats.mtimeMs &&
      observedStats.size === stats.size
        ? {
            storePath,
            inode: stats.ino,
            modifiedAtMs: stats.mtimeMs,
            size: stats.size,
            data,
          }
        : undefined;
  } catch {
    cachedStore = undefined;
  }
  return data;
}

function getLatestInvocationsByChildSessionId<
  T extends { childSessionId: string },
>(allInvocations: readonly T[]): Map<string, T> {
  const invocations = new Map<string, T>();
  for (const invocation of allInvocations) {
    invocations.set(invocation.childSessionId, invocation);
  }
  return invocations;
}

/** One ledger version's invocations by parent, and each child's latest. */
interface TaskInvocationIndex {
  byParent: ReadonlyMap<string, readonly PersistedTaskInvocationState[]>;
  latestByChild: ReadonlyMap<string, PersistedTaskInvocationState>;
}

// Keyed by the parsed invocations: a write parses its own copy and drops the
// cached store, so a cached parse is never edited and its index never goes
// stale.
const invocationIndexes = new WeakMap<
  readonly PersistedTaskInvocationState[],
  TaskInvocationIndex
>();

function indexInvocations(
  invocations: readonly PersistedTaskInvocationState[]
): TaskInvocationIndex {
  const cached = invocationIndexes.get(invocations);
  if (cached) return cached;
  const byParent = new Map<string, PersistedTaskInvocationState[]>();
  for (const invocation of invocations) {
    const siblings = byParent.get(invocation.parentSessionId);
    if (siblings) siblings.push(invocation);
    else byParent.set(invocation.parentSessionId, [invocation]);
  }
  const index = {
    byParent,
    latestByChild: getLatestInvocationsByChildSessionId(invocations),
  };
  invocationIndexes.set(invocations, index);
  return index;
}

export function isActiveTaskInvocationStatus(status: string): boolean {
  return (
    status === TaskInvocationStatus.Pending ||
    status === TaskInvocationStatus.Running
  );
}

/**
 * Whether a row's hosting process was observed within the lease window.
 * The one lease-expiry rule: admission reads it here, and outcome recovery
 * settles a child whose lease ran out by its negation.
 */
export function holdsTaskInvocationProcessLease(
  invocation: Pick<TaskInvocationState, 'processObservedAt' | 'updatedAt'>,
  now: number
): boolean {
  const observedAt = invocation.processObservedAt ?? invocation.updatedAt;
  return now - observedAt < TASK_INVOCATION_PROCESS_LEASE_MS;
}

/** A session's Task root and its parent-edge depth below it (0 for a root). */
function getTaskInvocationLineageFromInvocations(
  invocations: ReadonlyMap<string, PersistedTaskInvocationState>,
  sessionId: string
): { rootSessionId: string; depth: number } {
  const visited = new Set<string>();
  let currentSessionId = sessionId;
  let depth = 0;

  while (true) {
    if (visited.has(currentSessionId)) {
      throw new MetaError('Task invocation lineage contains a cycle', {
        sessionId,
        reason: TaskInvocationRejectionReason.LineageCycle,
      });
    }
    visited.add(currentSessionId);

    const invocation = invocations.get(currentSessionId);
    if (!invocation) {
      return { rootSessionId: currentSessionId, depth };
    }
    // A well-formed lineage never exceeds the depth limit. Stop following
    // parent edges past the platform ceiling and fail closed so a corrupt or
    // acyclic-but-malformed ledger cannot force an unbounded walk.
    if (depth >= MAX_TASK_INVOCATION_LINEAGE_EDGES) {
      throw new MetaError(
        'Task invocation lineage exceeds the maximum supported depth',
        {
          sessionId,
          reason: TaskInvocationRejectionReason.LineageTooDeep,
        }
      );
    }

    currentSessionId = invocation.parentSessionId;
    depth += 1;
  }
}

async function mutateStore(
  mutator: (store: TaskInvocationLedger) => boolean,
  options?: { signal?: AbortSignal }
): Promise<void> {
  const { storePath, backupPath } = getStorePaths();
  const dir = path.dirname(storePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  await mutateJsonFileAtomic(
    storePath,
    backupPath,
    isTaskInvocationStoreRoot,
    emptyStore,
    (root) => {
      const ledger = readLedger(root);
      if (!mutator(ledger)) return false;
      root.invocations = toLedgerRows(ledger);
      return true;
    },
    {
      throwOnError: true,
      ...(options?.signal && { lock: { signal: options.signal } }),
    }
  ).finally(() => {
    cachedStore = undefined;
  });
}

type InvocationSelector =
  | { taskInvocationId: string }
  | { parentSessionId: string; parentToolUseId: string }
  | { childSessionId: string }
  | { childSessionId: string; promptMessageId: string };

function findInvocationIndex(
  store: TaskInvocationLedger,
  selector: InvocationSelector
): number {
  if ('taskInvocationId' in selector) {
    return store.invocations.findIndex(
      (invocation) => invocation.taskInvocationId === selector.taskInvocationId
    );
  }
  if ('parentSessionId' in selector) {
    return store.invocations.findIndex(
      (invocation) =>
        invocation.parentSessionId === selector.parentSessionId &&
        invocation.parentToolUseId === selector.parentToolUseId
    );
  }
  if ('promptMessageId' in selector) {
    return store.invocations.findLastIndex(
      (invocation) =>
        invocation.childSessionId === selector.childSessionId &&
        invocation.promptMessageId === selector.promptMessageId
    );
  }
  return store.invocations.findLastIndex(
    (invocation) => invocation.childSessionId === selector.childSessionId
  );
}

async function mutateInvocation(
  selector: InvocationSelector,
  apply: (invocation: PersistedTaskInvocationState) => boolean
): Promise<boolean> {
  let found = false;
  await mutateStore((store) => {
    const index = findInvocationIndex(store, selector);
    if (index === -1) {
      return false;
    }
    found = true;
    return apply(store.invocations[index]);
  });
  return found;
}

function upsertInvocationInStore({
  store,
  next,
  now,
  asLatestGeneration = false,
}: {
  store: TaskInvocationLedger;
  next: TaskInvocationUpsertInput;
  now: number;
  asLatestGeneration?: boolean;
}): PersistedTaskInvocationState {
  const existingIndex = store.invocations.findIndex(
    (candidate) =>
      candidate.parentSessionId === next.parentSessionId &&
      candidate.parentToolUseId === next.parentToolUseId
  );
  const existing =
    existingIndex === -1 ? undefined : store.invocations[existingIndex];
  // Generation order is array order, so a republished record moves behind
  // the newer generations of its child instead of being updated in place.
  const moves =
    existing !== undefined &&
    asLatestGeneration &&
    findInvocationIndex(store, { childSessionId: next.childSessionId }) !==
      existingIndex;
  // Only an ending writes the Script calls a turn's close stopped. A publish
  // leaves the row the list it held, or none when it gives it another prompt.
  const stoppedScriptCalls =
    (next.promptMessageId ?? existing?.promptMessageId) ===
    existing?.promptMessageId
      ? existing?.stoppedScriptCalls
      : undefined;
  const invocation: PersistedTaskInvocationState = Object.assign(
    existing && !moves
      ? existing
      : {
          ...(existing ?? {
            taskInvocationId: next.taskInvocationId ?? generateUUID(),
            createdAt: next.createdAt ?? now,
          }),
        },
    next,
    { publishedAt: now, updatedAt: now, stoppedScriptCalls }
  );
  // A republish outside any run clears the field by passing undefined; the
  // merge above would otherwise keep the persisted run.
  if (invocation.automationRunSessionId === undefined) {
    delete invocation.automationRunSessionId;
  }

  if (moves) {
    store.invocations.splice(existingIndex, 1);
  }
  if (invocation !== existing) {
    store.invocations.push(invocation);
  }
  return invocation;
}

function projectTaskInvocationStatus(status: string): TaskInvocationStatus {
  switch (status) {
    case TaskInvocationStatus.Pending:
    case TaskInvocationStatus.Running:
    case TaskInvocationStatus.Completed:
    case TaskInvocationStatus.Failed:
    case TaskInvocationStatus.Cancelled:
      return status;
    default:
      // Unknown newer states must never be presented as resumable by an older
      // binary. Failed is the conservative protocol/UI projection.
      return TaskInvocationStatus.Failed;
  }
}

/**
 * Narrow a persisted or externally supplied reason string to the known
 * protocol enum. An unrecognized value is not a reason at all.
 */
export function projectTaskInvocationCompletionReason(
  completionReason: string | undefined
): AgentTurnCompletionReason | undefined {
  return Object.values(AgentTurnCompletionReason).find(
    (reason) => reason === completionReason
  );
}

function toTaskInvocationState(
  invocation: PersistedTaskInvocationState
): TaskInvocationState {
  const {
    status,
    completionReason: persistedCompletionReason,
    stopReason: persistedStopReason,
    stoppedScriptCalls: persistedStoppedScriptCalls,
    ...metadata
  } = invocation;
  const completionReason = projectTaskInvocationCompletionReason(
    persistedCompletionReason
  );
  const stopReason = projectAgentTurnStopReason(persistedStopReason);
  const stoppedScriptCalls = projectStoppedScriptCalls(
    persistedStoppedScriptCalls
  );
  return {
    ...metadata,
    status: projectTaskInvocationStatus(status),
    ...(completionReason ? { completionReason } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(stoppedScriptCalls ? { stoppedScriptCalls } : {}),
  };
}

function readTaskInvocation(
  selector: InvocationSelector
): TaskInvocationState | undefined {
  const store = loadStore();
  const index = findInvocationIndex(store, selector);
  return index === -1
    ? undefined
    : toTaskInvocationState(store.invocations[index]);
}

/**
 * Look up the durable Task invocation record for a parent's Task tool use.
 * Use when a parent session needs to re-attach to (or reason about) a child
 * it previously launched, keyed by the launching tool-use id.
 */
export function getTaskInvocation(params: {
  parentSessionId: string;
  parentToolUseId: string;
}): TaskInvocationState | undefined {
  return readTaskInvocation(params);
}

/** Look up one exact durable Task invocation by its stable invocation id. */
export function getTaskInvocationById(
  taskInvocationId: string
): TaskInvocationState | undefined {
  return readTaskInvocation({ taskInvocationId });
}

/**
 * Look up the durable Task invocation record by the child session it spawned.
 * Use on paths that only know the child (e.g. a child terminal notification)
 * and need the owing parent or invocation metadata.
 */
export function getTaskInvocationByChildSessionId(
  childSessionId: string
): TaskInvocationState | undefined {
  const invocation = indexInvocations(
    loadStore().invocations
  ).latestByChild.get(childSessionId);
  return invocation && toTaskInvocationState(invocation);
}

/** Look up the exact invocation associated with one child prompt turn. */
export function getTaskInvocationForChildTurn(params: {
  childSessionId: string;
  promptMessageId: string;
}): TaskInvocationState | undefined {
  return readTaskInvocation(params);
}

/**
 * Reject a Task call from a session that is itself a Task child: its child
 * would sit deeper than {@link MAX_SUPPORTED_TASK_INVOCATION_DEPTH}. Also
 * throws, failing closed, when the caller's ledger lineage is cyclic or
 * over-deep.
 */
export function assertTaskDepthLimit(parentSessionId: string): void {
  const { depth: parentDepth } = getTaskInvocationLineageFromInvocations(
    indexInvocations(loadStore().invocations).latestByChild,
    parentSessionId
  );
  if (parentDepth >= MAX_SUPPORTED_TASK_INVOCATION_DEPTH) {
    throw new MetaError(
      'Nested Task delegation has reached its maximum depth. Complete this work in the current subagent instead of delegating further.',
      {
        reason: TaskInvocationRejectionReason.DepthLimit,
        sessionId: parentSessionId,
      }
    );
  }
}

// A session's root changes only when a Task is published on its lineage,
// which clears this. Bounded because a daemon hosts sessions for its whole
// lifetime.
const MAX_CACHED_ROOT_SESSION_IDS = 256;
const rootSessionIds = new Map<string, string>();

/**
 * Root of a session's Task lineage, walking parent edges only. Throws like
 * {@link assertTaskDepthLimit} when the lineage is cyclic or too deep. Runs
 * on inference requests outside the writer lock, so it never repairs the
 * ledger it reads.
 */
export function getTaskInvocationRootSessionId(sessionId: string): string {
  const cached = rootSessionIds.get(sessionId);
  if (cached !== undefined) return cached;
  const { rootSessionId } = getTaskInvocationLineageFromInvocations(
    indexInvocations(loadStore({ readOnly: true }).invocations).latestByChild,
    sessionId
  );
  if (rootSessionIds.size >= MAX_CACHED_ROOT_SESSION_IDS) {
    const oldest = rootSessionIds.keys().next().value;
    if (oldest !== undefined) rootSessionIds.delete(oldest);
  }
  rootSessionIds.set(sessionId, rootSessionId);
  return rootSessionId;
}

/**
 * Descendant child session ids under a parent whose status `includes` keeps,
 * every one by default, ordered leaf-first. Edges come from every
 * latest-generation row, so a running grandchild under a child that already
 * finished is still reached. Throws if the descendant graph is cyclic (fail
 * closed) so a corrupt ledger cannot recurse indefinitely.
 */
export function getTaskInvocationDescendantIds(
  parentSessionId: string,
  includes: (status: string) => boolean = () => true
): string[] {
  const invocations = Array.from(
    indexInvocations(loadStore().invocations).latestByChild.values()
  );
  const included = new Set(
    invocations
      .filter((invocation) => includes(invocation.status))
      .map((invocation) => invocation.childSessionId)
  );
  const childrenByParent = new Map<string, string[]>();
  for (const invocation of invocations) {
    const children = childrenByParent.get(invocation.parentSessionId) ?? [];
    children.push(invocation.childSessionId);
    childrenByParent.set(invocation.parentSessionId, children);
  }

  const descendants: string[] = [];
  const visited = new Set<string>();
  const visit = (sessionId: string): void => {
    if (visited.has(sessionId)) {
      throw new MetaError('Task invocation descendants contain a cycle', {
        sessionId: parentSessionId,
      });
    }
    visited.add(sessionId);
    for (const childSessionId of childrenByParent.get(sessionId) ?? []) {
      visit(childSessionId);
      if (included.has(childSessionId)) descendants.push(childSessionId);
    }
    visited.delete(sessionId);
  };
  visit(parentSessionId);
  return descendants;
}

/**
 * Whether one session is an ancestor of another over parent edges, walked
 * across every latest-generation row regardless of status. A cyclic or
 * over-deep chain throws rather than returning a guessed answer, leaving the
 * policy for an unanswerable ledger to each caller.
 */
function isTaskInvocationAncestorSession(params: {
  invocations: ReadonlyMap<string, PersistedTaskInvocationState>;
  startSessionId: string;
  ancestorSessionId: string;
}): boolean {
  const { invocations, startSessionId, ancestorSessionId } = params;
  const visited = new Set<string>();
  let currentSessionId = startSessionId;
  let depth = 0;

  while (true) {
    if (currentSessionId === ancestorSessionId) {
      return true;
    }
    if (visited.has(currentSessionId)) {
      throw new MetaError('Task invocation lineage contains a cycle', {
        sessionId: startSessionId,
        reason: TaskInvocationRejectionReason.LineageCycle,
      });
    }
    visited.add(currentSessionId);

    const invocation = invocations.get(currentSessionId);
    if (!invocation) {
      return false;
    }
    if (depth >= MAX_TASK_INVOCATION_LINEAGE_EDGES) {
      throw new MetaError(
        'Task invocation lineage exceeds the maximum supported depth',
        {
          sessionId: startSessionId,
          reason: TaskInvocationRejectionReason.LineageTooDeep,
        }
      );
    }

    currentSessionId = invocation.parentSessionId;
    depth += 1;
  }
}

/**
 * Whether any live Task invocation anywhere below `sessionId` still needs it
 * loaded, used to hold a silent ancestor open while its delegation tree works.
 *
 * Like `getTaskInvocationDescendantIds`, ancestry is walked over every
 * latest-generation row, so a terminal row contributes an edge but can never
 * anchor retention itself.
 *
 * Throws on a cyclic or over-deep ledger so callers fail closed.
 */
export function hasLiveTaskInvocationDescendant(params: {
  sessionId: string;
  hostedSessionIds: ReadonlySet<string>;
  now?: number;
}): boolean {
  const invocations = indexInvocations(loadStore().invocations).latestByChild;
  const now = params.now ?? Date.now();

  for (const invocation of invocations.values()) {
    if (!isActiveTaskInvocationStatus(invocation.status)) {
      continue;
    }
    // Confirmed membership of the asking daemon outranks an expired lease.
    if (
      !params.hostedSessionIds.has(invocation.childSessionId) &&
      !holdsTaskInvocationProcessLease(invocation, now)
    ) {
      continue;
    }
    if (
      isTaskInvocationAncestorSession({
        invocations,
        startSessionId: invocation.parentSessionId,
        ancestorSessionId: params.sessionId,
      })
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Child session ids of durable Task invocations whose id starts with the
 * given prefix. Used to resolve truncated task ids echoed back by the model.
 */
export function findTaskInvocationChildSessionIdsByPrefix(
  prefix: string
): string[] {
  return loadStore()
    .invocations.filter((invocation) =>
      invocation.childSessionId.startsWith(prefix)
    )
    .map((invocation) => invocation.childSessionId);
}

/**
 * Let the publisher refuse on the child's latest generation. Runs inside the
 * generation lock and before the store changes, so a refusal writes nothing.
 */
function admitTaskInvocation(
  store: TaskInvocationLedger,
  next: TaskInvocationUpsertInput,
  now: number,
  options: TaskInvocationPublishOptions | undefined
): void {
  if (!options?.admit) {
    return;
  }
  const latestIndex = findInvocationIndex(store, {
    childSessionId: next.childSessionId,
  });
  const latest =
    latestIndex === -1 ? undefined : store.invocations[latestIndex];
  options.admit({
    latestChildInvocation: latest && toTaskInvocationState(latest),
    latestChildInvocationLeaseHeld:
      latest !== undefined && holdsTaskInvocationProcessLease(latest, now),
  });
}

/**
 * Record (or update) a Task invocation, keyed by parent session + tool-use id.
 * Call when a Task launches or its durable metadata changes; preserves the
 * existing invocation id and creation time on update.
 */
export async function upsertTaskInvocation(
  next: TaskInvocationUpsertInput,
  options?: TaskInvocationPublishOptions
): Promise<TaskInvocationState> {
  let persistedInvocation!: PersistedTaskInvocationState;
  await withChildSessionGenerationLock(next.childSessionId, () =>
    mutateStore((store) => {
      // Taken once both locks are held: the publish time starts the handoff
      // grace the admission fence measures against the wall clock, so time
      // spent waiting for the locks must not count against it.
      const now = Date.now();
      admitTaskInvocation(store, next, now, options);
      persistedInvocation = upsertInvocationInStore({
        store,
        next,
        now,
        asLatestGeneration: options?.asLatestGeneration,
      });
      // Walks the lineage this write would persist; a cycle or over-deep
      // chain throws out of the mutator before the store is saved.
      getTaskInvocationLineageFromInvocations(
        getLatestInvocationsByChildSessionId(store.invocations),
        next.childSessionId
      );
      return true;
      // Before the lock is released: a failed release follows a commit.
    }).finally(() => rootSessionIds.clear())
  );
  return toTaskInvocationState(persistedInvocation);
}

/** Map a durable turn outcome onto the Task invocation lifecycle. */
function getTaskInvocationStatusFromCompletionReason(
  completionReason: AgentTurnCompletionReason
): TaskInvocationStatus {
  switch (getTaskCompletionCategoryFromReason(completionReason)) {
    case TaskCompletionCategory.Completed:
      return TaskInvocationStatus.Completed;
    case TaskCompletionCategory.Cancelled:
      return TaskInvocationStatus.Cancelled;
    case TaskCompletionCategory.Failed:
    default:
      return TaskInvocationStatus.Failed;
  }
}

/**
 * Tell the parent's clients that a Task child settled. A client connected
 * only to the parent's computer never receives the child's own terminal
 * notifications when the child runs on another computer.
 *
 * The status is the invocation's, or the one `completionReason` maps to when
 * the caller learned the outcome before the ledger records it. Returns the
 * status announced, or undefined when it is not terminal.
 */
export function announceTaskChildSettled({
  invocation,
  completionReason,
}: {
  invocation: TaskInvocationState | undefined;
  completionReason?: AgentTurnCompletionReason;
}): TaskInvocationStatus | undefined {
  if (!invocation) {
    return undefined;
  }
  const status =
    completionReason === undefined
      ? invocation.status
      : getTaskInvocationStatusFromCompletionReason(completionReason);
  if (!TERMINAL_TASK_INVOCATION_STATUSES.has(status)) {
    return undefined;
  }
  agentEventBus.emit(AgentEvent.ChildSessionSettled, {
    parentSessionId: invocation.parentSessionId,
    childSessionId: invocation.childSessionId,
    toolUseId: invocation.parentToolUseId,
    status,
  });
  return status;
}

/**
 * Mark one exact child prompt accepted without erasing terminal evidence that
 * may have raced the daemon response. A late acceptance must also never revive
 * an invocation already marked terminal. `hostPid` is the pid of the local
 * daemon hosting the child, when known.
 */
export async function markTaskInvocationPromptAccepted(
  taskInvocationId: string,
  hostPid?: number
): Promise<void> {
  await mutateInvocation({ taskInvocationId }, (invocation) => {
    const completionReason = projectTaskInvocationCompletionReason(
      invocation.completionReason
    );
    if (completionReason) {
      const terminalStatus =
        getTaskInvocationStatusFromCompletionReason(completionReason);
      if (invocation.status === terminalStatus) {
        return false;
      }
      invocation.status = terminalStatus;
      invocation.updatedAt = Date.now();
      return true;
    }
    if (
      projectTaskInvocationStatus(invocation.status) !==
      TaskInvocationStatus.Pending
    ) {
      return false;
    }
    invocation.status = TaskInvocationStatus.Running;
    invocation.completionEvidenceVersion ??= 1;
    invocation.hostPid = hostPid;
    invocation.processObservedAt = Date.now();
    invocation.updatedAt = invocation.processObservedAt;
    return true;
  });
}

/** Renew one active generation's process-membership lease. */
export async function markTaskInvocationProcessObserved(
  taskInvocationId: string,
  observedAt = Date.now()
): Promise<void> {
  const current = readTaskInvocation({ taskInvocationId });
  if (
    !current ||
    !isActiveTaskInvocationStatus(current.status) ||
    observedAt - (current.processObservedAt ?? current.updatedAt) <
      TASK_INVOCATION_PROCESS_LEASE_MS / 2
  ) {
    return;
  }
  await mutateInvocation({ taskInvocationId }, (invocation) => {
    if (!isActiveTaskInvocationStatus(invocation.status)) {
      return false;
    }
    const previousObservedAt =
      invocation.processObservedAt ?? invocation.updatedAt;
    if (
      observedAt - previousObservedAt <
      TASK_INVOCATION_PROCESS_LEASE_MS / 2
    ) {
      return false;
    }
    invocation.processObservedAt = observedAt;
    invocation.updatedAt = Math.max(invocation.updatedAt, observedAt);
    return true;
  });
}

/** A Task row's terminal outcome, and the receipt fields that may come with it. */
type TaskInvocationEnding = {
  completion: TurnCompletion;
  /**
   * The prompt `completion` answers. The Script calls its turn's close
   * stopped describe that turn alone, so only a row holding this prompt
   * takes them.
   */
  promptMessageId?: string;
  toolUseCount?: number;
  durationMs?: number;
};

/**
 * A finished turn, completed or failed, outranks a stopped one, and a stop
 * outranks a lost child: a ProcessExit no process explained with a stop
 * reason. Whether an ending is explained is read from the stored field, so a
 * stop reason only a newer binary knows still counts as witnessed. A
 * persistence failure outranks everything: the child's runner reports it once
 * per turn, after it could not write the turn's ending or could not record
 * the outcome of the ending it wrote, so it is that turn's last word and keeps
 * the Task failing closed.
 */
function rankEnding(
  completionReason: AgentTurnCompletionReason,
  explained: boolean
): number {
  if (
    completionReason === AgentTurnCompletionReason.CompletionPersistenceFailed
  ) {
    return 3;
  }
  if (
    completionReason === AgentTurnCompletionReason.ProcessExit &&
    !explained
  ) {
    return 0;
  }
  return getTaskCompletionCategoryFromReason(completionReason) ===
    TaskCompletionCategory.Cancelled
    ? 1
    : 2;
}

/**
 * The ending a stored reason reads as in this binary beside what its row
 * holds: a reason it does not know reads as the Error it ranks as, with the
 * row's stop reason when this protocol knows that too, and the Script calls
 * the row says the turn's close stopped.
 */
function toStandingEnding(
  completionReason: string,
  row: Pick<PersistedTaskInvocationState, 'stopReason' | 'stoppedScriptCalls'>
): TurnCompletion {
  const stopReason = projectAgentTurnStopReason(row.stopReason);
  const stoppedScriptCalls = projectStoppedScriptCalls(row.stoppedScriptCalls);
  return {
    reason: toKnownAgentTurnCompletionReason(completionReason),
    ...(stopReason !== undefined && { stopReason }),
    ...(stoppedScriptCalls !== undefined && { stoppedScriptCalls }),
  };
}

/**
 * The rule every terminal write of a Task row goes through. The first ending
 * stands unless a later one outranks it, so an inferred loss never replaces a
 * witnessed stop and a stop never replaces a finished turn. An equal ending
 * may still name the stop reason the first one lacked. Receipt fields are
 * recorded either way, and so are the Script calls the turn's close stopped
 * while the row holds the prompt the ending answers: they describe the turn,
 * not how it ended. Returns whether the row changed and the ending it stands
 * on after the write.
 */
export function applyEnding(
  invocation: PersistedTaskInvocationState,
  ending: TaskInvocationEnding
): { changed: boolean; standing: TurnCompletion } {
  const {
    completion: { reason: completionReason, stopReason, stoppedScriptCalls },
    promptMessageId,
    toolUseCount,
    durationMs,
  } = ending;
  let changed = false;
  const rank = rankEnding(completionReason, stopReason !== undefined);
  const saved =
    invocation.completionReason === undefined
      ? undefined
      : {
          reason: invocation.completionReason,
          rank: rankEnding(
            toKnownAgentTurnCompletionReason(invocation.completionReason),
            invocation.stopReason !== undefined
          ),
        };
  let standingReason: string = completionReason;
  let settledReason: AgentTurnCompletionReason | undefined = completionReason;

  if (saved === undefined || rank > saved.rank) {
    invocation.completionReason = completionReason;
    if (stopReason === undefined) {
      delete invocation.stopReason;
    } else {
      invocation.stopReason = stopReason;
    }
    changed = true;
  } else {
    standingReason = saved.reason;
    // A reason this binary does not know keeps the status its writer chose.
    settledReason = projectTaskInvocationCompletionReason(saved.reason);
    if (
      rank === saved.rank &&
      invocation.stopReason === undefined &&
      stopReason !== undefined
    ) {
      invocation.stopReason = stopReason;
      changed = true;
    }
  }
  if (settledReason !== undefined) {
    const status = getTaskInvocationStatusFromCompletionReason(settledReason);
    if (invocation.status !== status) {
      invocation.status = status;
      changed = true;
    }
  }
  if (toolUseCount !== undefined && invocation.toolUseCount !== toolUseCount) {
    invocation.toolUseCount = toolUseCount;
    changed = true;
  }
  if (durationMs !== undefined && invocation.durationMs !== durationMs) {
    invocation.durationMs = durationMs;
    changed = true;
  }
  if (
    stoppedScriptCalls !== undefined &&
    invocation.promptMessageId === promptMessageId &&
    !isSameStoppedScriptCalls(
      projectStoppedScriptCalls(invocation.stoppedScriptCalls),
      stoppedScriptCalls
    )
  ) {
    invocation.stoppedScriptCalls = stoppedScriptCalls;
    changed = true;
  }
  if (changed) {
    invocation.updatedAt = Date.now();
  }
  return {
    changed,
    standing: toStandingEnding(standingReason, invocation),
  };
}

/** The ending the row with this id stands on now; undefined until it ends. */
export function getTaskInvocationStandingEnding(
  taskInvocationId: string
): TurnCompletion | undefined {
  const store = loadStore();
  const index = findInvocationIndex(store, { taskInvocationId });
  const row = index === -1 ? undefined : store.invocations[index];
  return row?.completionReason === undefined
    ? undefined
    : toStandingEnding(row.completionReason, row);
}

/**
 * End one exact Task invocation, keyed by its stable id because one child
 * session can have overlapping resumed generations. A child ending a prompt
 * of its own names the prompt instead, and the row ended is the newest
 * generation that owns the prompt when the write runs: its parent may resume
 * it again at any moment before that. Resolves with the ending the row then
 * stands on, which is an earlier ending when this one did not outrank it, or
 * undefined when no row matches or `shouldEnd` refused. Ending a row does not
 * mark it delivered to its parent.
 */
export async function endTaskInvocation(
  params: TaskInvocationEnding &
    (
      | { taskInvocationId: string }
      | { childSessionId: string; promptMessageId: string }
    ) & {
      /** Recheck inferred evidence against the current row under the store lock. */
      shouldEnd?: (current: TaskInvocationState) => boolean;
    }
): Promise<TurnCompletion | undefined> {
  const { shouldEnd } = params;
  let result: TurnCompletion | undefined;
  await mutateStore((store) => {
    const index = findInvocationIndex(store, params);
    if (index === -1) {
      return false;
    }
    const invocation = store.invocations[index];
    if (shouldEnd && !shouldEnd(toTaskInvocationState(invocation))) {
      return false;
    }
    const { changed, standing } = applyEnding(invocation, params);
    result = standing;
    return changed;
  });
  return result;
}

/**
 * Close one exact Task generation and end it, holding the resume generation
 * lock so a concurrent resume cannot claim the child between the ownership
 * check and process termination. Only a latest, still-active generation is
 * closed; a replaced one is ended with `completionReason` only while it has
 * no ending, since this caller did not see how its turn ended. A user stop is
 * stamped before the child closes, since closing it can deliver its
 * completion to the parent first.
 */
export async function closeTaskInvocationIfLatest(params: {
  taskInvocationId: string;
  childSessionId: string;
  closeChild: () => Promise<void>;
  completionReason: AgentTurnCompletionReason;
  stoppedByUser?: boolean;
}): Promise<TaskGenerationCloseOutcome> {
  return await withChildSessionGenerationLock(
    params.childSessionId,
    async () => {
      const ending = { completion: { reason: params.completionReason } };
      let outcome!: TaskGenerationCloseOutcome;
      await mutateStore((store) => {
        const index = findInvocationIndex(store, {
          taskInvocationId: params.taskInvocationId,
        });
        if (index === -1) {
          outcome = TaskGenerationCloseOutcome.Superseded;
          return false;
        }
        const invocation = store.invocations[index];
        const latestIndex = findInvocationIndex(store, {
          childSessionId: params.childSessionId,
        });
        if (
          invocation.childSessionId !== params.childSessionId ||
          latestIndex !== index
        ) {
          outcome = TaskGenerationCloseOutcome.Superseded;
          return (
            isActiveTaskInvocationStatus(invocation.status) &&
            applyEnding(invocation, ending).changed
          );
        }
        if (!isActiveTaskInvocationStatus(invocation.status)) {
          outcome = TaskGenerationCloseOutcome.Finished;
          return false;
        }
        outcome = TaskGenerationCloseOutcome.Closed;
        if (!params.stoppedByUser) return false;
        invocation.stoppedByUserAt = Date.now();
        invocation.updatedAt = invocation.stoppedByUserAt;
        return true;
      });
      if (outcome !== TaskGenerationCloseOutcome.Closed) return outcome;
      await params.closeChild();
      await endTaskInvocation({
        taskInvocationId: params.taskInvocationId,
        ...ending,
      });
      return outcome;
    }
  );
}

/**
 * Close a failed first prompt. If the process exits before terminal metadata is
 * persisted, startup/admission process-membership reconciliation finishes it.
 */
export async function closeFailedTaskLaunchIfLatest(
  params: Omit<
    Parameters<typeof closeTaskInvocationIfLatest>[0],
    'completionReason'
  >
): Promise<void> {
  await closeTaskInvocationIfLatest({
    ...params,
    completionReason: AgentTurnCompletionReason.Error,
  });
}

/** Persist daemon-reap provenance before its trailing process exit arrives. */
export async function markTaskInvocationDaemonReaped(
  taskInvocationId: string
): Promise<void> {
  await mutateInvocation({ taskInvocationId }, (invocation) => {
    if (invocation.daemonReapedAt !== undefined) {
      return false;
    }
    invocation.daemonReapedAt = Date.now();
    invocation.updatedAt = Date.now();
    return true;
  });
}

/** Clear daemon-reap provenance after its trailing process exit is consumed. */
export async function clearTaskInvocationDaemonReaped(
  taskInvocationId: string
): Promise<void> {
  await mutateInvocation({ taskInvocationId }, (invocation) => {
    if (invocation.daemonReapedAt === undefined) {
      return false;
    }
    delete invocation.daemonReapedAt;
    invocation.updatedAt = Date.now();
    return true;
  });
}

/** Atomically claim one Task invocation's SubagentStop hook execution. */
export async function claimTaskInvocationSubagentStopHook(
  taskInvocationId: string
): Promise<boolean> {
  let claimed = false;
  const found = await mutateInvocation({ taskInvocationId }, (invocation) => {
    if (invocation.subagentStopHookClaimedAt !== undefined) {
      return false;
    }
    claimed = true;
    invocation.subagentStopHookClaimedAt = Date.now();
    invocation.updatedAt = Date.now();
    return true;
  });
  return found && claimed;
}

/**
 * All Task invocations spawned by a parent session, regardless of status. Use
 * to ferry persisted subagent summaries into a session's client state on load.
 */
export function getTaskInvocationsForParent(
  parentSessionId: string
): TaskInvocationState[] {
  return (
    indexInvocations(loadStore().invocations).byParent.get(parentSessionId) ??
    []
  ).map(toTaskInvocationState);
}

/**
 * A parent's Task invocations whose child it launched last, in ledger order:
 * a child resumed from another parent belongs to that parent now. One ledger
 * read, so a roster can list a parent's subagents on every redraw. Runs
 * outside the writer lock (the roster, the daemon's subagent listing), so it
 * never repairs the ledger it reads.
 */
export function getLatestTaskInvocationsForParent(
  parentSessionId: string
): TaskInvocationState[] {
  const { byParent, latestByChild } = indexInvocations(
    loadStore({ readOnly: true }).invocations
  );
  return (byParent.get(parentSessionId) ?? [])
    .filter(
      (invocation) =>
        latestByChild.get(invocation.childSessionId) === invocation
    )
    .map(toTaskInvocationState);
}

/** The sessions whose latest Task invocation is the parent's, in ledger order. */
export function getTaskSubagentSessionIds(parentSessionId: string): string[] {
  return getLatestTaskInvocationsForParent(parentSessionId).map(
    ({ childSessionId }) => childSessionId
  );
}

/**
 * A Task invocation is resumable only while its child execution is in flight.
 * Parent completion delivery is a separate obligation proved by the stable
 * completion turn outcome, so terminal execution status does not imply that a
 * completion message has already reached the parent.
 */
export function isResumableTaskInvocationStatus(
  status: TaskInvocationStatus
): boolean {
  return isActiveTaskInvocationStatus(status);
}

/**
 * Map a persisted Task invocation to the protocol summary ferried to the client
 * via loadSession so the Task renderer can show real subagent tool-use counts.
 */
function toSubagentInvocationSummary(
  invocation: TaskInvocationState
): SubagentInvocationSummary {
  return {
    childSessionId: invocation.childSessionId,
    ...(invocation.toolUseCount !== undefined && {
      toolUseCount: invocation.toolUseCount,
    }),
    ...(invocation.durationMs !== undefined && {
      durationMs: invocation.durationMs,
    }),
    status: invocation.status,
    subagentType: invocation.subagentType ?? '',
    description: invocation.description ?? '',
  };
}

/**
 * Persisted Task invocation summaries for a session's loadSession result, from
 * one ledger read. `subagentInvocations` is the newest invocation per child
 * this session spawned, suitable for the parent's Task renderer after child
 * sessions close or the parent reloads. `taskInvocation` is the session's own
 * newest invocation when it is itself a Task child: a client that attaches to
 * the child after its turn ended (a resume raced the attach, or the client
 * reconnected) settles the child's status from it instead of waiting for a
 * completion notification it never received. Resuming a child appends a new
 * record, so older records for the same child are superseded; the collapse
 * runs before the legacy filter so the newest record decides. Legacy records
 * predating subagent-type/description capture are skipped: the summary
 * requires both fields, and a partial summary would render with empty labels.
 */
export function getLoadSessionInvocationSummaries(sessionId: string): {
  subagentInvocations: SubagentInvocationSummary[];
  taskInvocation: SubagentInvocationSummary | undefined;
} {
  const { byParent, latestByChild } = indexInvocations(loadStore().invocations);
  const summarize = (
    invocation: PersistedTaskInvocationState
  ): SubagentInvocationSummary | undefined =>
    invocation.subagentType !== undefined &&
    invocation.description !== undefined
      ? toSubagentInvocationSummary(toTaskInvocationState(invocation))
      : undefined;
  const own = latestByChild.get(sessionId);
  return {
    subagentInvocations: [
      ...getLatestInvocationsByChildSessionId(
        byParent.get(sessionId) ?? []
      ).values(),
    ].flatMap((invocation) => summarize(invocation) ?? []),
    taskInvocation: own && summarize(own),
  };
}

/**
 * Durably apply exact recovered turn evidence to one Task generation.
 *
 * The lifetime and generation checks run again inside the atomic mutator
 * because that is where the store file is re-read under its own lock: a
 * recovery that queued behind a concurrent resume, or whose caller expired
 * while waiting, only becomes detectable at that point, and must leave the
 * ledger byte-identical.
 *
 * The lifetime is checked a final time after the update is computed, right
 * before the mutator hands the store to the synchronous atomic save. Past
 * that gate nothing can yield, so `onCommit` tells the caller the write is
 * durable even if its deadline elapses during the save itself.
 */
export async function applyRecoveredTaskInvocationOutcome(params: {
  taskInvocationId: string;
  childSessionId: string;
  promptMessageId: string;
  completion: TurnCompletion;
  isOperationActive: () => boolean;
  /** Runs synchronously once the write passed its final lifetime gate. */
  onCommit?: () => void;
  /**
   * Ends this application's wait for either lock. `isOperationActive` alone
   * cannot: an expired caller would keep its place in both queues, win them,
   * and perform a fresh read before the first gate could refuse it.
   */
  signal?: AbortSignal;
}): Promise<TaskInvocationRecoveryApplicationResult> {
  const expired: TaskInvocationRecoveryApplicationResult = {
    application: TaskInvocationRecoveryApplication.Expired,
  };
  if (!params.isOperationActive()) {
    return expired;
  }

  let result: TaskInvocationRecoveryApplicationResult = {
    application: TaskInvocationRecoveryApplication.NotFound,
  };

  const lockOptions = { ...(params.signal && { signal: params.signal }) };
  try {
    await withChildSessionGenerationLock(
      params.childSessionId,
      async () => {
        if (!params.isOperationActive()) {
          result = expired;
          return;
        }
        await mutateStore((store) => {
          if (!params.isOperationActive()) {
            result = expired;
            return false;
          }
          const index = findInvocationIndex(store, {
            taskInvocationId: params.taskInvocationId,
          });
          if (index === -1) {
            return false;
          }
          const record = store.invocations[index];
          const latestIndex = findInvocationIndex(store, {
            childSessionId: params.childSessionId,
          });
          if (
            record.childSessionId !== params.childSessionId ||
            record.promptMessageId !== params.promptMessageId ||
            latestIndex !== index
          ) {
            result = {
              application: TaskInvocationRecoveryApplication.GenerationChanged,
            };
            return false;
          }

          const { changed, standing: ending } = applyEnding(record, {
            completion: params.completion,
          });
          if (changed) {
            // The record was edited in the freshly loaded copy only; returning
            // false discards it without saving.
            if (!params.isOperationActive()) {
              result = expired;
              return false;
            }
            params.onCommit?.();
          }
          result = {
            application: TaskInvocationRecoveryApplication.Applied,
            standing: { invocation: toTaskInvocationState(record), ending },
          };
          return changed;
        }, lockOptions);
      },
      lockOptions
    );
  } catch (error) {
    // Abandoning either lock wait is this operation's own lifetime ending,
    // not a storage failure: it is the same answer the gates below the lock
    // would have given, reached before any further read.
    if (error instanceof FileLockAbortedError) {
      return expired;
    }
    throw error;
  }

  return result;
}

/**
 * A parent's still-in-flight Task invocations (foreground and background).
 * Use for recovery paths that re-attach a reloaded parent to children it is
 * still waiting on.
 */
export function getUnfinishedTaskInvocationsForParent(
  parentSessionId: string
): TaskInvocationState[] {
  return getTaskInvocationsForParent(parentSessionId).filter((invocation) =>
    isResumableTaskInvocationStatus(invocation.status)
  );
}

/** Whether all rows are readable and the session's latest own Task has ended. */
export function isFinishedTask(sessionId: string): boolean {
  const { invocations, rows } = loadStore();
  const own = indexInvocations(invocations).latestByChild.get(sessionId);
  const reason = projectTaskInvocationCompletionReason(own?.completionReason);
  return (
    invocations.length === rows.length &&
    reason !== undefined &&
    // The exit of a process the daemon reaped is not how its turn ended.
    (reason !== AgentTurnCompletionReason.ProcessExit ||
      own?.daemonReapedAt === undefined)
  );
}

/**
 * Background invocations that may still need execution observation or parent
 * delivery. Terminal children remain candidates until their stable parent-turn
 * outcome proves delivery; the Task status alone is not that receipt.
 */
export function getBackgroundTaskCompletionCandidatesForParent(
  parentSessionId: string
): TaskInvocationState[] {
  return getTaskInvocationsForParent(parentSessionId).filter(
    (invocation) =>
      invocation.runInBackground &&
      (isResumableTaskInvocationStatus(invocation.status) ||
        invocation.completionReason !== undefined)
  );
}

/**
 * Keep only the latest generation for each durable child turn. Store order is
 * generation order: updates replace a row in place, while a resumed Task
 * appends its successor.
 */
export function getNewestTaskInvocationsByChildTurn(
  invocations: TaskInvocationState[]
): TaskInvocationState[] {
  const newestInvocations: TaskInvocationState[] = [];
  const indexByChildTurn = new Map<string, Map<string | undefined, number>>();
  for (const invocation of invocations) {
    let indexByTurn = indexByChildTurn.get(invocation.childSessionId);
    if (!indexByTurn) {
      indexByTurn = new Map();
      indexByChildTurn.set(invocation.childSessionId, indexByTurn);
    }
    const existingIndex = indexByTurn.get(invocation.promptMessageId);
    if (existingIndex === undefined) {
      indexByTurn.set(invocation.promptMessageId, newestInvocations.length);
      newestInvocations.push(invocation);
    } else {
      newestInvocations[existingIndex] = invocation;
    }
  }
  return newestInvocations;
}

/**
 * Create an empty store file if one does not already exist. Best-effort and
 * safe under concurrency: the exclusive 'wx' flag leaves an existing file (or
 * one written by a racing creator) untouched. Call from a process entry point
 * so the store is always present; reads already tolerate a missing file.
 */
export function ensureTaskInvocationStoreExists(): void {
  const { storePath } = getStorePaths();
  startTaskInvocationLockMaintenance(storePath);
  if (fs.existsSync(storePath)) {
    return;
  }
  try {
    const dir = path.dirname(storePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(storePath, JSON.stringify(emptyStore(), null, 2), {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    if (fs.existsSync(storePath)) {
      return;
    }
    logWarn('[Agent] Failed to initialize Task invocation store', {
      path: storePath,
      cause: error,
    });
  }
}
