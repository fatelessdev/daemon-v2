import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  AgentTurnCompletionReason,
  TaskInvocationStatus,
  type SubagentInvocationSummary,
} from '@factory/droid-sdk-core/protocol/droid';
import { EnvironmentVariable, resolveEnv } from '@factory/environment';
import { logWarn, Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import {
  acquireFileLock,
  FileLockAbortedError,
  FileLockTimeoutError,
  releaseFileLock,
  tryReclaimFileLock,
} from '@factory/runtime/auth';
import { getFactoryHomeOperationalPath } from '@factory/runtime/cli/home';
import {
  loadJsonFileWithBackup,
  mutateJsonFileAtomic,
} from '@factory/runtime/json-store';
import { getErrorCode } from '@factory/utils/errors';

import { getTaskCompletionCategoryFromReason } from '@/services/task-invocations/completion';
import {
  MAX_SUPPORTED_TASK_INVOCATION_DEPTH,
  MAX_TASK_INVOCATION_LINEAGE_EDGES,
  TASK_INVOCATION_PROCESS_LEASE_MS,
} from '@/services/task-invocations/constants';
import {
  TaskCompletionCategory,
  TaskInvocationRecoveryApplication,
  TaskInvocationRejectionReason,
} from '@/services/task-invocations/enums';
import type {
  TaskInvocationCapacity,
  TaskInvocationLimits,
  TaskInvocationLineage,
  TaskInvocationRecoveryApplicationResult,
  TaskInvocationState,
  TaskInvocationUpsertInput,
} from '@/services/task-invocations/types';
import { generateUUID } from '@/utils/uuid';

interface PersistedTaskInvocationState extends Omit<
  TaskInvocationState,
  'status' | 'completionReason'
> {
  status: string;
  completionReason?: string;
}

interface TaskInvocationStoreData {
  invocations: PersistedTaskInvocationState[];
}

interface CachedTaskInvocationStore {
  storePath: string;
  inode: number;
  modifiedAtMs: number;
  size: number;
  data: TaskInvocationStoreData;
}

let cachedStore: CachedTaskInvocationStore | undefined;
const taskInvocationLockMaintenancePaths = new Set<string>();
const taskInvocationCapacityEpoch = Date.now();

function emptyStore(): TaskInvocationStoreData {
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
    isOptionalNumber(value.toolUseCount) &&
    isOptionalNumber(value.durationMs) &&
    isOptionalString(value.finalOutput) &&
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
    typeof value.createdAt === 'number' &&
    typeof value.updatedAt === 'number'
  );
}

function isTaskInvocationStoreData(
  value: unknown
): value is TaskInvocationStoreData {
  if (!isRecord(value)) {
    return false;
  }
  const { invocations } = value;
  return (
    Array.isArray(invocations) &&
    invocations.every(isPersistedTaskInvocationState)
  );
}

function getStorePaths(): { storePath: string; backupPath: string } {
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
  const legacyPrefix = `${path.basename(storePath)}.`;
  if (fileName.startsWith(legacyPrefix)) {
    const legacyName = fileName.slice(legacyPrefix.length);
    return /^(?:[a-f0-9]{32}\.pending|[a-f0-9]{64}\.generation\.lock(?:\.reclaim|\.(?:[a-f0-9]{32}|[a-f0-9-]{36})\.pending)?)$/.test(
      legacyName
    );
  }
  return /^task-invocations\.[a-f0-9]{32}\.(?:lock(?:\.reclaim)?|pending)$/.test(
    fileName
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

function loadStore(): TaskInvocationStoreData {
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

  const data = loadJsonFileWithBackup(
    storePath,
    backupPath,
    isTaskInvocationStoreData,
    emptyStore,
    { throwOnError: true }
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

function isActiveTaskInvocationStatus(status: string): boolean {
  return (
    status === TaskInvocationStatus.Pending ||
    status === TaskInvocationStatus.Running
  );
}

function holdsTaskInvocationCapacity(
  invocation: PersistedTaskInvocationState,
  now: number
): boolean {
  if (!isActiveTaskInvocationStatus(invocation.status)) {
    return false;
  }
  const observedAt = invocation.processObservedAt ?? invocation.updatedAt;
  return (
    observedAt >= taskInvocationCapacityEpoch &&
    now - observedAt < TASK_INVOCATION_PROCESS_LEASE_MS
  );
}

function getTaskInvocationLineageFromInvocations(
  invocations: ReadonlyMap<string, PersistedTaskInvocationState>,
  sessionId: string
): TaskInvocationLineage {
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

function getTaskInvocationCapacityFromStore(
  store: TaskInvocationStoreData,
  parentSessionId: string,
  now = Date.now()
): TaskInvocationCapacity {
  const invocations = getLatestInvocationsByChildSessionId(store.invocations);
  const lineage = getTaskInvocationLineageFromInvocations(
    invocations,
    parentSessionId
  );
  let activeDescendantCount = 0;

  for (const invocation of invocations.values()) {
    if (!holdsTaskInvocationCapacity(invocation, now)) {
      continue;
    }
    const candidateLineage = getTaskInvocationLineageFromInvocations(
      invocations,
      invocation.childSessionId
    );
    if (candidateLineage.rootSessionId !== lineage.rootSessionId) {
      continue;
    }
    activeDescendantCount += 1;
  }

  return {
    lineage,
    activeDescendantCount,
  };
}

async function mutateStore(
  mutator: (store: TaskInvocationStoreData) => boolean,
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
    isTaskInvocationStoreData,
    emptyStore,
    mutator,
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
  store: TaskInvocationStoreData,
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
}: {
  store: TaskInvocationStoreData;
  next: TaskInvocationUpsertInput;
  now: number;
}): PersistedTaskInvocationState {
  const existingIndex = store.invocations.findIndex(
    (candidate) =>
      candidate.parentSessionId === next.parentSessionId &&
      candidate.parentToolUseId === next.parentToolUseId
  );
  const existing =
    existingIndex === -1 ? undefined : store.invocations[existingIndex];
  const invocation = {
    ...(existing ?? {
      taskInvocationId: next.taskInvocationId ?? generateUUID(),
      createdAt: next.createdAt ?? now,
    }),
    ...next,
    updatedAt: now,
  };

  if (existingIndex === -1) {
    store.invocations.push(invocation);
  } else {
    store.invocations[existingIndex] = invocation;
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
    ...metadata
  } = invocation;
  const completionReason = projectTaskInvocationCompletionReason(
    persistedCompletionReason
  );
  return {
    ...metadata,
    status: projectTaskInvocationStatus(status),
    ...(completionReason ? { completionReason } : {}),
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
 * Live delegation capacity for a session's root: lineage depth plus active
 * descendant count. May throw if the ledger lineage is cyclic or exceeds the
 * platform depth bound (fail closed).
 */
export function getTaskInvocationCapacity(
  parentSessionId: string
): TaskInvocationCapacity {
  return getTaskInvocationCapacityFromStore(loadStore(), parentSessionId);
}

/**
 * Root of a session's Task lineage, walking parent edges only. Throws like
 * `getTaskInvocationCapacity` when the lineage is cyclic or too deep.
 */
export function getTaskInvocationRootSessionId(sessionId: string): string {
  return getTaskInvocationLineageFromInvocations(
    indexInvocations(loadStore().invocations).latestByChild,
    sessionId
  ).rootSessionId;
}

/**
 * Active (Pending/Running) descendant child session ids under a parent,
 * ordered leaf-first, for cancellation. Throws if the descendant graph is
 * cyclic (fail closed) so a corrupt ledger cannot recurse indefinitely.
 */
export function getActiveTaskInvocationDescendantIds(
  parentSessionId: string
): string[] {
  const invocations = Array.from(
    indexInvocations(loadStore().invocations).latestByChild.values()
  ).filter((invocation) => isActiveTaskInvocationStatus(invocation.status));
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
      descendants.push(childSessionId);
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
 * Whether a row still represents a running process. Confirmed membership of
 * the asking daemon is decisive and outranks an expired lease, but only for
 * rows this daemon could be hosting: a row owned by another machine is never
 * classified from local membership and falls back to the lease alone.
 */
function isLiveTaskInvocationProcess(params: {
  invocation: PersistedTaskInvocationState;
  hostedSessionIds: ReadonlySet<string>;
  now: number;
}): boolean {
  const { invocation, hostedSessionIds, now } = params;
  if (
    invocation.machineId === undefined &&
    hostedSessionIds.has(invocation.childSessionId)
  ) {
    return true;
  }
  const observedAt = invocation.processObservedAt ?? invocation.updatedAt;
  return now - observedAt < TASK_INVOCATION_PROCESS_LEASE_MS;
}

/**
 * Whether any live Task invocation anywhere below `sessionId` still needs it
 * loaded, used to hold a silent ancestor open while its delegation tree works.
 *
 * Deliberately distinct from `getActiveTaskInvocationDescendantIds`, which
 * builds its edges from active rows only and therefore severs a running
 * grandchild from its ancestor as soon as the intermediate child goes
 * terminal. Here ancestry is walked over every latest-generation row, so a
 * terminal row contributes an edge but can never anchor retention itself.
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
    if (
      !isLiveTaskInvocationProcess({
        invocation,
        hostedSessionIds: params.hostedSessionIds,
        now,
      })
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
 * Record (or update) a Task invocation, keyed by parent session + tool-use id.
 * Call when a Task launches or its durable metadata changes; preserves the
 * existing invocation id and creation time on update.
 */
export async function upsertTaskInvocation(
  next: TaskInvocationUpsertInput
): Promise<TaskInvocationState> {
  const now = Date.now();
  let persistedInvocation!: PersistedTaskInvocationState;
  await withChildSessionGenerationLock(next.childSessionId, () =>
    mutateStore((store) => {
      persistedInvocation = upsertInvocationInStore({ store, next, now });
      return true;
    })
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
 * Atomically admit a new (or same-child idempotent) Task invocation against
 * the per-root depth and concurrency limits, persisting the record only if it
 * fits. Throws a `MetaError` carrying a
 * `TaskInvocationRejectionReason` and the numeric limit when capacity is
 * exhausted, so callers can render a localized message.
 */
export async function reserveTaskInvocation(
  next: TaskInvocationUpsertInput,
  limits: TaskInvocationLimits
): Promise<TaskInvocationState> {
  const now = Date.now();
  let persistedInvocation!: PersistedTaskInvocationState;
  let admittedCapacity: TaskInvocationCapacity | undefined;
  let admittedActiveDescendantCount: number | undefined;
  const runReservation = withChildSessionGenerationLock(
    next.childSessionId,
    () =>
      mutateStore((store) => {
        const existing = store.invocations.find(
          (candidate) =>
            candidate.parentSessionId === next.parentSessionId &&
            candidate.parentToolUseId === next.parentToolUseId
        );
        if (existing?.childSessionId === next.childSessionId) {
          persistedInvocation = upsertInvocationInStore({
            store,
            next,
            now,
          });
          return true;
        }

        const capacity = getTaskInvocationCapacityFromStore(
          store,
          next.parentSessionId,
          now
        );
        const maximumDepth = Math.min(
          limits.maxDepth,
          MAX_SUPPORTED_TASK_INVOCATION_DEPTH
        );
        const childDepth = capacity.lineage.depth + 1;
        if (childDepth > maximumDepth) {
          throw new MetaError(
            `Task depth limit reached (maximum: ${maximumDepth}). Complete the task yourself.`,
            {
              reason: TaskInvocationRejectionReason.DepthLimit,
              limit: maximumDepth,
              sessionId: next.parentSessionId,
            }
          );
        }
        const invocations = getLatestInvocationsByChildSessionId(
          store.invocations
        );
        const isReplacingActiveInvocation =
          existing !== undefined &&
          invocations.get(existing.childSessionId)?.taskInvocationId ===
            existing.taskInvocationId &&
          holdsTaskInvocationCapacity(existing, now);
        const currentChildInvocation = invocations.get(next.childSessionId);
        const isReattachingActiveChild =
          currentChildInvocation !== undefined &&
          currentChildInvocation.taskInvocationId !==
            existing?.taskInvocationId &&
          holdsTaskInvocationCapacity(currentChildInvocation, now) &&
          getTaskInvocationLineageFromInvocations(
            invocations,
            next.childSessionId
          ).rootSessionId === capacity.lineage.rootSessionId;
        const activeDescendantCount =
          capacity.activeDescendantCount -
          (isReplacingActiveInvocation ? 1 : 0) -
          (isReattachingActiveChild ? 1 : 0);
        if (activeDescendantCount >= limits.maxActiveDescendantsPerRoot) {
          throw new MetaError(
            `Task concurrency limit reached (${limits.maxActiveDescendantsPerRoot} active descendants). Wait for a running task to finish.`,
            {
              reason: TaskInvocationRejectionReason.ConcurrencyLimit,
              limit: limits.maxActiveDescendantsPerRoot,
              sessionId: next.parentSessionId,
            }
          );
        }

        if (
          existing &&
          existing.childSessionId !== next.childSessionId &&
          invocations.get(existing.childSessionId)?.taskInvocationId ===
            existing.taskInvocationId
        ) {
          invocations.delete(existing.childSessionId);
        }
        invocations.set(next.childSessionId, {
          ...(existing ?? {
            taskInvocationId: next.taskInvocationId ?? '',
            createdAt: next.createdAt ?? now,
          }),
          ...next,
          updatedAt: now,
        });
        getTaskInvocationLineageFromInvocations(
          invocations,
          next.childSessionId
        );

        admittedCapacity = capacity;
        admittedActiveDescendantCount = activeDescendantCount + 1;
        persistedInvocation = upsertInvocationInStore({
          store,
          next,
          now,
        });
        return true;
      })
  );
  try {
    await runReservation;
  } catch (error) {
    const reason =
      error instanceof MetaError && typeof error.metadata?.reason === 'string'
        ? error.metadata.reason
        : 'unknown';
    Metrics.addToCounter(Metric.TASK_INVOCATION_ADMISSION_COUNT, 1, {
      outcome: 'rejected',
      reason,
    });
    throw error;
  }
  if (admittedCapacity && admittedActiveDescendantCount !== undefined) {
    Metrics.addToCounter(Metric.TASK_INVOCATION_ADMISSION_COUNT, 1, {
      outcome: 'admitted',
    });
    Metrics.recordHistogram(
      Metric.TASK_INVOCATION_ACTIVE_DESCENDANT_COUNT,
      admittedActiveDescendantCount
    );
  }
  return toTaskInvocationState(persistedInvocation);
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
    invocation.hostPid =
      invocation.machineId === undefined ? hostPid : undefined;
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

type TaskInvocationResultUpdate = {
  completionReason?: AgentTurnCompletionReason;
  toolUseCount?: number;
  durationMs?: number;
  finalOutput?: string;
};

function applyTaskInvocationResultUpdate(
  invocation: PersistedTaskInvocationState,
  params: TaskInvocationResultUpdate
): boolean {
  let changed = false;

  if (
    params.completionReason !== undefined &&
    invocation.completionReason !== params.completionReason
  ) {
    invocation.completionReason = params.completionReason;
    changed = true;
  }
  if (params.completionReason !== undefined) {
    const status = getTaskInvocationStatusFromCompletionReason(
      params.completionReason
    );
    if (invocation.status !== status) {
      invocation.status = status;
      changed = true;
    }
  }
  if (
    params.toolUseCount !== undefined &&
    invocation.toolUseCount !== params.toolUseCount
  ) {
    invocation.toolUseCount = params.toolUseCount;
    changed = true;
  }
  if (
    params.durationMs !== undefined &&
    invocation.durationMs !== params.durationMs
  ) {
    invocation.durationMs = params.durationMs;
    changed = true;
  }
  if (
    params.finalOutput !== undefined &&
    invocation.finalOutput !== params.finalOutput
  ) {
    invocation.finalOutput = params.finalOutput;
    changed = true;
  }
  if (changed) {
    invocation.updatedAt = Date.now();
  }
  return changed;
}

/** Check ownership, close, and terminalize under the resume generation lock. */
async function closeTaskInvocationGenerationIfLatest(params: {
  taskInvocationId: string;
  childSessionId: string;
  closeChild: () => Promise<void>;
  completionReason: AgentTurnCompletionReason;
}): Promise<boolean> {
  return withChildSessionGenerationLock(params.childSessionId, async () => {
    let ownsLatestGeneration = false;
    await mutateStore((store) => {
      const index = findInvocationIndex(store, {
        taskInvocationId: params.taskInvocationId,
      });
      if (index === -1) {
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
        return false;
      }
      ownsLatestGeneration = true;
      return false;
    });
    if (!ownsLatestGeneration) {
      await mutateInvocation(
        { taskInvocationId: params.taskInvocationId },
        (invocation) =>
          applyTaskInvocationResultUpdate(invocation, {
            completionReason: params.completionReason,
          })
      );
      return false;
    }
    await params.closeChild();
    await mutateInvocation(
      { taskInvocationId: params.taskInvocationId },
      (invocation) =>
        applyTaskInvocationResultUpdate(invocation, {
          completionReason: params.completionReason,
        })
    );
    return true;
  });
}

/**
 * Close one exact Task generation without allowing a concurrent resume to
 * claim the same child between the ownership check and process termination.
 * Returns false when a newer generation already owns the child.
 */
export async function closeTaskInvocationIfLatest(params: {
  taskInvocationId: string;
  childSessionId: string;
  closeChild: () => Promise<void>;
  completionReason: AgentTurnCompletionReason;
}): Promise<void> {
  await closeTaskInvocationGenerationIfLatest(params);
}

/**
 * Close a failed first prompt. If the process exits before terminal metadata is
 * persisted, startup/admission process-membership reconciliation finishes it.
 */
export async function closeFailedTaskLaunchIfLatest(
  params: Omit<
    Parameters<typeof closeTaskInvocationGenerationIfLatest>[0],
    'completionReason'
  >
): Promise<boolean> {
  return closeTaskInvocationGenerationIfLatest({
    ...params,
    completionReason: AgentTurnCompletionReason.Error,
  });
}

/**
 * Persist a Task's completion metadata without marking it delivered to its
 * parent. Key by stable invocation id because one child session can have
 * overlapping resumed generations.
 */
export async function updateTaskInvocationResultById(
  params: TaskInvocationResultUpdate & { taskInvocationId: string }
): Promise<boolean> {
  const { taskInvocationId, ...update } = params;
  return mutateInvocation({ taskInvocationId }, (invocation) =>
    applyTaskInvocationResultUpdate(invocation, update)
  );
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
 * read, so a roster can list a parent's subagents on every redraw.
 */
export function getLatestTaskInvocationsForParent(
  parentSessionId: string
): TaskInvocationState[] {
  const { byParent, latestByChild } = indexInvocations(loadStore().invocations);
  return (byParent.get(parentSessionId) ?? [])
    .filter(
      (invocation) =>
        latestByChild.get(invocation.childSessionId) === invocation
    )
    .map(toTaskInvocationState);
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
 * Persisted subagent summaries for the newest Task invocation per child spawned
 * by a parent session, suitable for the loadSession `subagentInvocations`
 * field. Resuming a child appends a new record, so older records for the same
 * child are superseded; the collapse runs before the legacy filter so the
 * newest record decides. Legacy records predating subagent-type/description
 * capture are skipped: the summary requires both fields, and a partial summary
 * would render with empty labels.
 */
export function getSubagentInvocationSummariesForParent(
  parentSessionId: string
): SubagentInvocationSummary[] {
  return [
    ...getLatestInvocationsByChildSessionId(
      getTaskInvocationsForParent(parentSessionId)
    ).values(),
  ]
    .filter(
      (invocation) =>
        invocation.subagentType !== undefined &&
        invocation.description !== undefined
    )
    .map(toSubagentInvocationSummary);
}

/**
 * Finalize one exact invocation without replacing stronger durable evidence.
 * Exact callers may replace a lifecycle fallback discovered earlier; fallback
 * callers omit `exact` and preserve any reason already persisted by the
 * child turn.
 */
export async function reconcileTaskInvocationOutcome(params: {
  taskInvocationId: string;
  completionReason: AgentTurnCompletionReason;
  exact?: boolean;
  /** Recheck inferred evidence against the current row under the store lock. */
  shouldReconcile?: (current: TaskInvocationState) => boolean;
}): Promise<TaskInvocationState | undefined> {
  let result: TaskInvocationState | undefined;
  await mutateStore((store) => {
    const index = findInvocationIndex(store, {
      taskInvocationId: params.taskInvocationId,
    });
    if (index === -1) {
      return false;
    }
    const invocation = store.invocations[index];
    if (
      params.shouldReconcile &&
      !params.shouldReconcile(toTaskInvocationState(invocation))
    ) {
      return false;
    }
    const persistedReason = projectTaskInvocationCompletionReason(
      invocation.completionReason
    );
    const completionReason = params.exact
      ? params.completionReason
      : (persistedReason ?? params.completionReason);
    const status =
      getTaskInvocationStatusFromCompletionReason(completionReason);
    const changed =
      invocation.completionReason !== completionReason ||
      invocation.status !== status;
    if (changed) {
      invocation.completionReason = completionReason;
      invocation.status = status;
      invocation.updatedAt = Date.now();
    }
    result = toTaskInvocationState(invocation);
    return changed;
  });
  return result;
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
 *
 * `finalOutput` is written only when the caller has output that has nowhere
 * else to live (a remote child's transcript); a local child's transcript
 * stays its single source of truth.
 */
export async function applyRecoveredTaskInvocationOutcome(params: {
  taskInvocationId: string;
  childSessionId: string;
  promptMessageId: string;
  completionReason: AgentTurnCompletionReason;
  finalOutput?: string;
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
  if (!params.isOperationActive()) {
    return { application: TaskInvocationRecoveryApplication.Expired };
  }

  let application = TaskInvocationRecoveryApplication.NotFound;
  let invocation: TaskInvocationState | undefined;

  const lockOptions = { ...(params.signal && { signal: params.signal }) };
  try {
    await withChildSessionGenerationLock(
      params.childSessionId,
      async () => {
        if (!params.isOperationActive()) {
          application = TaskInvocationRecoveryApplication.Expired;
          return;
        }
        await mutateStore((store) => {
          if (!params.isOperationActive()) {
            application = TaskInvocationRecoveryApplication.Expired;
            return false;
          }
          const index = findInvocationIndex(store, {
            taskInvocationId: params.taskInvocationId,
          });
          if (index === -1) {
            application = TaskInvocationRecoveryApplication.NotFound;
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
            application = TaskInvocationRecoveryApplication.GenerationChanged;
            return false;
          }

          // An exact receipt settles an unfinished generation, and it replaces a
          // ProcessExit. The ledger does not distinguish an observed exit
          // notification from one merely inferred from the child's absence, and
          // an exact anchored receipt for this turn is the stronger statement
          // about the turn either way. Every other recorded failure or
          // cancellation stands: a recovered report is evidence about the turn's
          // text, never grounds to relabel a known failure a success.
          const persistedReason = projectTaskInvocationCompletionReason(
            record.completionReason
          );
          const preservesTerminalFailure =
            persistedReason !== undefined &&
            persistedReason !== AgentTurnCompletionReason.ProcessExit &&
            !isActiveTaskInvocationStatus(record.status) &&
            getTaskCompletionCategoryFromReason(persistedReason) !==
              TaskCompletionCategory.Completed;
          const completionReason = preservesTerminalFailure
            ? persistedReason
            : params.completionReason;

          // A recovery that produced no text is a valid answer, but it is not
          // grounds to destroy the cached copy of this same turn's remote report:
          // that copy is the last one once the owning machine is unreachable, and
          // the fence above has already established that the row is this turn's.
          // Mirrors the safeguard recover() applies to empty hydration.
          const retainsCachedOutput =
            params.finalOutput?.trim() === '' &&
            (record.finalOutput ?? '').trim() !== '';
          const changed = applyTaskInvocationResultUpdate(record, {
            completionReason,
            ...(params.finalOutput !== undefined &&
              !retainsCachedOutput && {
                finalOutput: params.finalOutput,
              }),
          });
          if (changed) {
            // The record was edited in the freshly loaded copy only; returning
            // false discards it without saving.
            if (!params.isOperationActive()) {
              application = TaskInvocationRecoveryApplication.Expired;
              return false;
            }
            params.onCommit?.();
          }
          application = TaskInvocationRecoveryApplication.Applied;
          invocation = toTaskInvocationState(record);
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
      return { application: TaskInvocationRecoveryApplication.Expired };
    }
    throw error;
  }

  return { application, ...(invocation && { invocation }) };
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
