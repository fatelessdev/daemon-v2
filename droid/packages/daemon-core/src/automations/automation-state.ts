/**
 * Automation state management for persistent per-automation state.
 *
 * This module provides persistent state tracking for automations that
 * survives daemon restarts. State lives at `./memory/state.json` inside
 * each automation directory and is daemon-owned: the CLI file-write tools
 * refuse the path so agents cannot rewrite it (see AutomationStateSchema in
 * ./schemas.ts for the shape, and AUTOMATION_STATE_FILE in
 * `@factory/common/automations` for the ownership contract).
 *
 * Writes are merge-read-modify-write so concurrent daemon-side writers
 * (sync service, run registration, discovery) do not clobber each other's
 * fields, and go through the memory store's atomic writer.
 *
 * The per-run outcome records (`./memory/runs.json`) are daemon-written too.
 * A run never writes them; a user's change to a run's outcome is stored as
 * an `override` next to the recorded outcome (`setRunOutcomeOverride`), and
 * every read-modify-write of the file runs under the automation's memory
 * lock, the one the memory edit engine takes.
 */

import * as fs from 'fs';
import * as path from 'path';

import {
  AUTOMATION_MEMORY_DIR,
  AUTOMATION_RUN_RECORDS_FILE,
  AUTOMATION_RUN_RECORDS_RETENTION_COUNT,
  AUTOMATION_STATE_FILE,
  MAX_AUTOMATION_MEMORY_FILE_READ_BYTES,
} from '@factory/common/automations';
import { parseAutomationIdFromState } from '@factory/droid-core/automations';
import { logWarn } from '@factory/logging';
import { withFileLockSync } from '@factory/runtime/file-lock';
import { automationRunRecordKey } from '@factory/utils/automations';
import { getErrorCode } from '@factory/utils/errors/errorCode';
import { isRecord } from '@factory/utils/json';

import { AutomationRunRecordErrorCode } from './enums';
import {
  AutomationFileOverReadBoundError,
  AutomationFileTooLargeError,
  AutomationRunRecordError,
} from './errors';
import {
  getAutomationMemoryLockPath,
  readRegularFileNoFollow,
  writeAutomationMemoryFileAtomic,
} from './memory-files';
import {
  AutomationRunOutcomeFileSchema,
  AutomationStateSchema,
  AutomationStateTemplateMarkSchema,
  isAutomationRunOutcomeStatus,
} from './schemas';

import type { AutomationRunOutcomeRecord, AutomationState } from './schemas';
import type {
  EffectiveRunOutcome,
  LoadedAutomationState,
  RunOutcomeOverrideInput,
  RunRecordKey,
} from './types';
import type { AutomationModelFallback } from '@factory/droid-sdk-core/protocol/daemon';
import type { HeldFileLock } from '@factory/runtime/file-lock';

// =============================================================================
// Path Helper
// =============================================================================

function getStateFilePath(automationPath: string): string {
  return path.join(
    automationPath,
    AUTOMATION_MEMORY_DIR,
    AUTOMATION_STATE_FILE
  );
}

function getRunRecordsFilePath(automationPath: string): string {
  return path.join(
    automationPath,
    AUTOMATION_MEMORY_DIR,
    AUTOMATION_RUN_RECORDS_FILE
  );
}

/**
 * How long a `runs.json` writer waits for the automation's memory lock. The
 * wait parks the daemon's event loop (`withFileLockSync`), so it is kept
 * short: every holder's critical section is synchronous and takes
 * milliseconds, so a wait this long is only ever spent on a wedged holder,
 * and failing the write then (FileLockTimeoutError) beats freezing the
 * daemon for the lock's stale horizon.
 */
const RUN_RECORDS_LOCK_WAIT_MS = 2_000;

// =============================================================================
// Core Functions
// =============================================================================

/**
 * The state file's JSON value, read as `readAutomationState` reads it:
 * `missing` when there is no file, `unreadable` (logged) when it cannot be
 * read or is not JSON. Older writers persisted absent run bookkeeping as
 * explicit nulls (e.g. `lastRunAt: null`), which the schema's `.optional()`
 * fields reject. Top-level nulls are dropped so those files stay readable;
 * writeAutomationState fails closed on unreadable files, and a legacy file
 * must not freeze bookkeeping forever.
 */
function loadStateFileValue(
  stateFilePath: string
): { kind: 'value'; value: unknown } | { kind: 'missing' | 'unreadable' } {
  try {
    if (!fs.existsSync(stateFilePath)) {
      return { kind: 'missing' };
    }

    const content = fs.readFileSync(stateFilePath, 'utf-8');
    const raw: unknown = JSON.parse(content);
    const value =
      raw !== null && typeof raw === 'object' && !Array.isArray(raw)
        ? Object.fromEntries(
            Object.entries(raw).filter(([, entry]) => entry !== null)
          )
        : raw;
    return { kind: 'value', value };
  } catch (err) {
    logWarn('[Automation] Failed to read state file', {
      path: stateFilePath,
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    return { kind: 'unreadable' };
  }
}

/**
 * The state file, or why there is none: `missing` when there is no file,
 * `unreadable` when it exists but cannot be read or parsed (logged). The two
 * differ for a reader that acts on the file's absence: a missing file is a
 * known state (nothing written yet), an unreadable one is unknown.
 */
export function loadAutomationState(
  automationPath: string
): LoadedAutomationState {
  const stateFilePath = getStateFilePath(automationPath);
  const loaded = loadStateFileValue(stateFilePath);
  if (loaded.kind !== 'value') {
    return { kind: loaded.kind };
  }
  const parsed = AutomationStateSchema.safeParse(loaded.value);
  if (!parsed.success) {
    logWarn('[Automation] Failed to parse state file', {
      path: stateFilePath,
      errorMessage: parsed.error.message,
    });
    return { kind: 'unreadable' };
  }
  return { kind: 'state', state: parsed.data };
}

/**
 * Whether the state file marks this copy of the automation as written onto
 * a Computer provisioned from an execution template for one run
 * (`hostedOnExecutionTemplate`), where the cloud copy of `memory/` and
 * `skills/` is the one that survives. The mark is read on its own, not
 * through `readAutomationState`: that reads a file with one malformed
 * bookkeeping field (a `runCount` written as a string) as no state at all,
 * which would read the copy as a local one, and an edit routed by that
 * lands on the disk that is discarded after the run while the cloud copy
 * never sees it. A file that is missing, not a JSON object, or whose mark
 * is not a boolean reads as unmarked, the way the identity readers read it.
 */
export function isAutomationHostedOnExecutionTemplate(
  automationPath: string
): boolean {
  const loaded = loadStateFileValue(getStateFilePath(automationPath));
  if (loaded.kind !== 'value') {
    return false;
  }
  const parsed = AutomationStateTemplateMarkSchema.safeParse(loaded.value);
  if (!parsed.success) {
    logWarn('[Automation] Failed to read the template mark', {
      count: parsed.error.issues.length,
    });
    return false;
  }
  return parsed.data.hostedOnExecutionTemplate === true;
}
/**
 * The automation's id from the state file, read the way discovery reads
 * identity (`parseAutomationIdFromState`), so a malformed bookkeeping field
 * does not hide it. For a directory discovery could not load, whose
 * descriptor carries no id. Such a directory's contents are unvetted, so
 * the file is read the way the memory store reads one: a symlink, a FIFO or
 * a device at the path is refused rather than followed or waited on, and a
 * file over the read bound is refused from its size. Undefined when there
 * is no file, it cannot be read, or it carries no id.
 */
export function readAutomationStateId(
  automationPath: string
): string | undefined {
  let bytes: Buffer | undefined;
  try {
    bytes = readRegularFileNoFollow(
      getStateFilePath(automationPath),
      MAX_AUTOMATION_MEMORY_FILE_READ_BYTES
    );
  } catch (err) {
    logWarn('[Automation] Failed to read the automation id from state file', {
      errnoCode: getErrorCode(err),
    });
    return undefined;
  }
  if (bytes === undefined) {
    return undefined;
  }
  const parsed = parseAutomationIdFromState(bytes.toString('utf-8'));
  return parsed.kind === 'id' ? parsed.id : undefined;
}

/**
 * Read automation state from disk.
 *
 * @param automationPath - Path to the automation directory
 * @returns Parsed automation state, or null if file is missing or unparseable
 */
export function readAutomationState(
  automationPath: string
): AutomationState | null {
  const loaded = loadAutomationState(automationPath);
  return loaded.kind === 'state' ? loaded.state : null;
}

/**
 * Write automation state to disk atomically.
 *
 * Merges the provided partial state with any existing file contents so the
 * dispatch-time writer (AutomationSyncService.registerAutomationRun, which
 * seeds runCount + lastRunAt + lastRunId + lastRunSessionId at run-session
 * registration), the completion-time writer (AutomationSyncService, which sets
 * lastRunStatus when the run finishes), and the poller (lastRunAt anchor +
 * pre-session dispatch-failure status) don't clobber each other's fields.
 *
 * Uses a write-to-temp-then-rename strategy to avoid partial writes.
 *
 * @param automationPath - Path to the automation directory
 * @param state - Partial state to merge into the persisted file
 */
export function writeAutomationState(
  automationPath: string,
  state: AutomationState
): void {
  // Merge with existing state so concurrent daemon-side writers preserve
  // each other's fields (agent writes are refused by the CLI tool guards).
  const stateFilePath = getStateFilePath(automationPath);
  let existing = readAutomationState(automationPath);
  if (existing === null && fs.existsSync(stateFilePath)) {
    // Either the file exists but could not be read, or another process
    // created it between the read above and this existence check. Re-read
    // once to tell them apart before failing closed, so a concurrent
    // first-create is merged with rather than dropped.
    existing = readAutomationState(automationPath);
    if (existing === null) {
      // Genuinely unreadable (unparseable JSON, wrong-typed field, transient
      // fs error). Writing through that would replace the whole file with
      // only this writer's fields — most catastrophically erasing the
      // automation's identity (`id`), which the next discovery pass would
      // then re-mint as a duplicate cloud registration. Fail closed:
      // preserve the file and drop this bookkeeping write.
      logWarn(
        '[Automation] Automation state skipping state write because the existing state file is unreadable',
        { path: stateFilePath }
      );
      return;
    }
  }
  const merged: AutomationState = { ...(existing ?? {}), ...state };
  writeAutomationMemoryFileAtomic(
    automationPath,
    AUTOMATION_STATE_FILE,
    JSON.stringify(merged, null, 2)
  );
}

/**
 * The state file as the JSON object on disk, nothing of it read as state:
 * `{}` when there is no file, `undefined` when it cannot be read or is not
 * a JSON object. The writers that set a field whatever the file's
 * bookkeeping parses as (the template mark, a scaffold build's identity)
 * merge into it, so the file's other fields stay as they are.
 */
function loadStateFileObject(
  automationPath: string
): Record<string, unknown> | undefined {
  const loaded = loadStateFileValue(getStateFilePath(automationPath));
  return loaded.kind === 'missing'
    ? {}
    : loaded.kind === 'value' && isRecord(loaded.value)
      ? loaded.value
      : undefined;
}

/**
 * Write the fields `changes` picks for the state file as it is on disk
 * (`loadStateFileObject`) over it, keeping every other field; nothing is
 * written when it picks none. `false` when the file cannot be read or is
 * not a JSON object, which is left as it is: replacing it would erase the
 * automation's identity.
 */
function patchStateFileObject(
  automationPath: string,
  changes: (existing: Record<string, unknown>) => Record<string, unknown>
): boolean {
  const existing = loadStateFileObject(automationPath);
  if (existing === undefined) {
    return false;
  }
  const patch = changes(existing);
  if (Object.keys(patch).length > 0) {
    writeAutomationMemoryFileAtomic(
      automationPath,
      AUTOMATION_STATE_FILE,
      JSON.stringify({ ...existing, ...patch }, null, 2)
    );
  }
  return true;
}

/**
 * Set or clear the template mark of `memory/state.json` from a run
 * dispatch, keeping every other field of the file as it is on disk. The
 * mark is set from the backend's explicit word on every dispatch and from
 * nothing else, so a `true` restored from an earlier flagged run's upload
 * is cleared when this dispatch does not say so; a mark already as the
 * dispatch says is left unwritten, and an absent mark reads as cleared, so
 * only `true` is written over it. A stored value that is not a boolean is
 * written over too, so every reader sees the mark as the dispatch gave it.
 * The mark routes the run's edits of `memory/` and `skills/` to the backend
 * and makes the run's upload withhold both (`resolveSyncModes`).
 *
 * The mark is written on its own, not through `writeAutomationState`: that
 * fails closed on a file with one malformed bookkeeping field (the one
 * `isAutomationHostedOnExecutionTemplate` reads past), and a mark dropped
 * that way routes the run's edits to the disk that is discarded after the
 * run, or, for a restored mark the dispatch does not confirm, to a backend
 * without the edit endpoints.
 *
 * Returns whether the file carries the mark as given afterwards. It does
 * not when the file cannot be read or is not a JSON object, whatever the
 * dispatch says: the file may well carry a mark this dispatch would clear,
 * and it is left as it is (`patchStateFileObject`). A dispatch must treat
 * that as a failure: a run started without its mark would edit the
 * cloud-owned sections on this disk, and the upload, which cannot read the
 * state either, would not carry the edits, so they would go with the
 * Computer.
 */
export function setAutomationStateTemplateMark(
  automationPath: string,
  marked: boolean
): boolean {
  return patchStateFileObject(automationPath, (existing) => {
    const stored = existing.hostedOnExecutionTemplate;
    const needsWrite = stored === undefined ? marked : stored !== marked;
    return needsWrite ? { hostedOnExecutionTemplate: marked } : {};
  });
}

/**
 * Set the backend-owned identifiers a scaffold build persists (the stable
 * `id`, the Software Factory workstream linkage) in `memory/state.json`,
 * keeping every other field of the file as it is on disk. Written on their
 * own, not through `writeAutomationState`, for the reason the mark is:
 * that fails closed on a restored file with one malformed bookkeeping
 * field, and the identity dropped that way would leave the scaffold
 * published under the id the restored file carries, which discovery reads
 * past such a field (`parseAutomationIdFromState`), so the dispatched id
 * never finds it and no later build touches the published directory.
 *
 * Returns whether the file carries the identifiers afterwards. It does not
 * when the file cannot be read or is not a JSON object, which is left as it
 * is (`patchStateFileObject`); a build must fail on that, unpublished,
 * rather than publish without them.
 */
export function writeAutomationStateIdentity(
  automationPath: string,
  identity: Pick<
    AutomationState,
    'id' | 'workstreamId' | 'workstreamLifecyclePaused'
  >
): boolean {
  return patchStateFileObject(automationPath, () => identity);
}
// =============================================================================
// Run outcome records (memory/runs.json)
// =============================================================================

/**
 * The file's records, or why there are none: `missing` when there is no
 * file, `unreadable` when it exists but cannot be read as the daemon's
 * record list (logged by code, never naming the file or its content),
 * `too_large` when it is over the store's read bound. Read the way the
 * memory store reads a file: a symlink, a FIFO or a device at the path is
 * refused rather than followed or waited on (a remote outcome change must
 * not park the daemon on a FIFO an agent left there), and a file over the
 * read bound is refused from its size alone.
 */
function loadRunOutcomeRecords(
  automationPath: string
):
  | { kind: 'records'; records: AutomationRunOutcomeRecord[] }
  | { kind: 'missing' }
  | { kind: 'unreadable' }
  | { kind: 'too_large' } {
  const filePath = getRunRecordsFilePath(automationPath);
  let bytes: Buffer | undefined;
  try {
    bytes = readRegularFileNoFollow(
      filePath,
      MAX_AUTOMATION_MEMORY_FILE_READ_BYTES
    );
  } catch (err) {
    if (err instanceof AutomationFileOverReadBoundError) {
      logWarn('[Automation] Run records file is over the read bound', {
        size: err.metadata?.size,
      });
      return { kind: 'too_large' };
    }
    logWarn('[Automation] Failed to read run records file', {
      errnoCode: getErrorCode(err),
    });
    return { kind: 'unreadable' };
  }
  if (bytes === undefined) return { kind: 'missing' };
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf-8'));
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    logWarn('[Automation] Run records file is not JSON');
    return { kind: 'unreadable' };
  }
  const parsed = AutomationRunOutcomeFileSchema.safeParse(raw);
  if (!parsed.success) {
    logWarn('[Automation] Failed to parse run records file', {
      count: parsed.error.issues.length,
    });
    return { kind: 'unreadable' };
  }
  return { kind: 'records', records: parsed.data };
}

/**
 * Read the daemon-owned per-run terminal outcomes for an automation
 * (`memory/runs.json`), newest first. Returns an empty array when the file is
 * missing or unparseable; run history falls back to its legacy defaults.
 */
export function readRunOutcomeRecords(
  automationPath: string
): AutomationRunOutcomeRecord[] {
  const loaded = loadRunOutcomeRecords(automationPath);
  return loaded.kind === 'records' ? loaded.records : [];
}

/**
 * The file's records for a rewrite from what was read. A missing file reads
 * as no records. A file over the read bound fails the write: its records are
 * intact and merely unread, so rewriting it from an empty read would replace
 * every retained outcome and override with this one entry. An unparseable
 * file reads as no records for the daemon's own bookkeeping (an outcome, a
 * note, a model fallback), the way `readRunOutcomeRecords` reads it, but
 * fails a user's change, which must apply to the current file and must not
 * replace one that cannot be read (like `writeAutomationState` fails
 * closed).
 */
function loadRunOutcomeRecordsForRewrite(
  automationPath: string,
  unreadable: 'empty' | 'fail'
): AutomationRunOutcomeRecord[] {
  const loaded = loadRunOutcomeRecords(automationPath);
  switch (loaded.kind) {
    case 'records':
      return loaded.records;
    case 'missing':
      return [];
    case 'unreadable':
      if (unreadable === 'empty') return [];
      throw new AutomationRunRecordError(
        AutomationRunRecordErrorCode.Unreadable
      );
    case 'too_large':
      throw new AutomationRunRecordError(
        AutomationRunRecordErrorCode.Unreadable
      );
    default: {
      const exhaustive: never = loaded;
      return exhaustive;
    }
  }
}

/**
 * Rewrite `runs.json` under the lock `fn` of {@link withRunRecordsLock} was
 * given. The lock is reclaimable by age even from a live holder, so a writer
 * paused since its read confirms it still holds the lock first; otherwise
 * the rewrite would undo whatever the reclaimer wrote. A rewrite the bounded
 * reader could not read back is refused before it lands: the next writer
 * would otherwise find the file unreadable and the readers show no runs.
 */
function writeRunOutcomeRecords(
  lock: HeldFileLock,
  automationPath: string,
  records: AutomationRunOutcomeRecord[]
): void {
  lock.assertHeld();
  const serialized = JSON.stringify(records, null, 2);
  const sizeBytes = Buffer.byteLength(serialized);
  if (sizeBytes > MAX_AUTOMATION_MEMORY_FILE_READ_BYTES) {
    throw new AutomationFileTooLargeError(
      `${AUTOMATION_MEMORY_DIR}/${AUTOMATION_RUN_RECORDS_FILE}`,
      sizeBytes,
      `The ${AUTOMATION_RUN_RECORDS_FILE} file would be ${Math.ceil(sizeBytes / (1024 * 1024))} MiB with this change, over the ${MAX_AUTOMATION_MEMORY_FILE_READ_BYTES / (1024 * 1024)} MiB a memory file can be read as, so it was left untouched.`
    );
  }
  writeAutomationMemoryFileAtomic(
    automationPath,
    AUTOMATION_RUN_RECORDS_FILE,
    serialized
  );
}

/**
 * Run `fn` holding the automation's memory lock: the lock the memory edit
 * engine takes around its own read-apply-write, so a run editing a memory
 * file and the daemon rewriting `runs.json` never interleave. Synchronous,
 * because every writer here is; see RUN_RECORDS_LOCK_WAIT_MS for the wait.
 */
function withRunRecordsLock<T>(
  automationPath: string,
  fn: (lock: HeldFileLock) => T
): T {
  return withFileLockSync(getAutomationMemoryLockPath(automationPath), fn, {
    waitMs: RUN_RECORDS_LOCK_WAIT_MS,
    // Every holder's critical section is synchronous and takes milliseconds,
    // so a lock older than the stale horizon is wedged even when its pid is
    // alive (a crashed daemon's pid can be reused by the restarted one).
    reclaimStaleWhileAlive: true,
  });
}

/**
 * Upsert one run record into `memory/runs.json`, keyed by sessionId (by runId
 * for a shared-session run), newest first, capped at
 * AUTOMATION_RUN_RECORDS_RETENTION_COUNT. Merges over any existing entry for
 * the run so a spawn-time field (a model fallback) or a user's `override`
 * survives the terminal outcome landing later.
 */
function upsertRunRecord(
  automationPath: string,
  record: Pick<AutomationRunOutcomeRecord, 'sessionId'> &
    Partial<AutomationRunOutcomeRecord>
): void {
  withRunRecordsLock(automationPath, (lock) => {
    const records = loadRunOutcomeRecordsForRewrite(automationPath, 'empty');
    const key = automationRunRecordKey(record);
    const previous = records.find(
      (entry) => automationRunRecordKey(entry) === key
    );
    const updated = [
      { ...previous, ...record },
      ...records.filter((entry) => automationRunRecordKey(entry) !== key),
    ].slice(0, AUTOMATION_RUN_RECORDS_RETENTION_COUNT);
    writeRunOutcomeRecords(lock, automationPath, updated);
  });
}

/**
 * Record a run's terminal outcome. The outcome writers are once-per-session
 * (AutomationSyncService guards via runFailedSessions/runOutcomeEmitted), so
 * this runs at most once per run.
 */
export function recordRunOutcome(
  automationPath: string,
  record: AutomationRunOutcomeRecord &
    Required<Pick<AutomationRunOutcomeRecord, 'status' | 'completedAt'>>
): void {
  upsertRunRecord(automationPath, record);
}

/**
 * Add a note to existing shared-session run records in place. Unlike an
 * upsert, the records keep their position, so old runs do not jump to the top
 * of run history.
 */
export function noteRunRecords(
  automationPath: string,
  runIds: ReadonlySet<string>,
  note: string
): void {
  withRunRecordsLock(automationPath, (lock) => {
    let changed = false;
    const updated = loadRunOutcomeRecordsForRewrite(
      automationPath,
      'empty'
    ).map((entry) => {
      if (!entry.runId || !runIds.has(entry.runId)) {
        return entry;
      }
      changed = true;
      return {
        ...entry,
        errorMessage: entry.errorMessage
          ? `${entry.errorMessage} ${note}`
          : note,
      };
    });
    if (changed) {
      writeRunOutcomeRecords(lock, automationPath, updated);
    }
  });
}

/**
 * What a failed run-record write is logged with. The failure is a lock wait
 * (`FileLockTimeoutError`, or the reclaimed-lock `MetaError`) or a storage
 * error, and either carries the lock file or memory file under the user's
 * automation directory in its metadata, which logging it as `cause` would
 * hoist into telemetry; its name and errno code describe it without the path.
 */
export function describeRunRecordFailure(error: unknown): {
  errorName: string | undefined;
  errnoCode: string | undefined;
} {
  return {
    errorName: error instanceof Error ? error.name : undefined,
    errnoCode: getErrorCode(error),
  };
}

/**
 * Record that a run's configured model did not resolve on this machine, so the
 * run used the default instead. Written at spawn time: a scheduled run has no
 * one watching it, and the substitution has to be there when its owner opens
 * run history. Best-effort, like the outcome writers: bookkeeping must never
 * fail the run's launch, so a lock timeout or write failure is logged.
 */
export function recordRunModelFallback(
  automationPath: string,
  sessionId: string,
  modelFallback: AutomationModelFallback
): void {
  try {
    upsertRunRecord(automationPath, { sessionId, modelFallback });
  } catch (error) {
    logWarn('[Automation] Failed to record run model fallback', {
      sessionId,
      ...describeRunRecordFailure(error),
    });
  }
}

// =============================================================================
// User changes to run records
// =============================================================================

/**
 * Replace the record `key` names with what `change` returns for it, under the
 * lock, keeping its position. Throws `not_found` when no record matches.
 */
function changeRunRecord(
  automationPath: string,
  key: RunRecordKey,
  change: (record: AutomationRunOutcomeRecord) => AutomationRunOutcomeRecord
): AutomationRunOutcomeRecord {
  return withRunRecordsLock(automationPath, (lock) => {
    const records = loadRunOutcomeRecordsForRewrite(automationPath, 'fail');
    const wanted = automationRunRecordKey(key);
    const index = records.findIndex(
      (entry) => automationRunRecordKey(entry) === wanted
    );
    const current = records[index];
    if (current === undefined) {
      throw new AutomationRunRecordError(AutomationRunRecordErrorCode.NotFound);
    }
    const changed = change(current);
    writeRunOutcomeRecords(
      lock,
      automationPath,
      records.map((entry, position) => (position === index ? changed : entry))
    );
    return changed;
  });
}

/**
 * Only a run with a terminal `status` can have its outcome changed or the
 * change removed: an in-flight run's outcome is still to come, and a
 * record a model fallback created before the run ended has no verdict
 * anybody has seen yet.
 */
function assertRunFinished(record: AutomationRunOutcomeRecord): void {
  if (record.status === undefined) {
    throw new AutomationRunRecordError(AutomationRunRecordErrorCode.InProgress);
  }
}

/**
 * Whether a change numbered `revision` by the backend still applies to
 * `record`: a record already projected under a higher or equal number holds
 * a later change (or this one), so the older one is skipped. A change with
 * no number (an automation without a cloud record, or a backend that
 * predates the numbering) always applies, as does any change to a record
 * never numbered.
 */
function isOverrideRevisionCurrent(
  record: Pick<AutomationRunOutcomeRecord, 'overrideRevision'>,
  revision: number | undefined
): boolean {
  return (
    revision === undefined ||
    record.overrideRevision === undefined ||
    revision > record.overrideRevision
  );
}

/**
 * Set a user's outcome override on a finished run. The recorded outcome is
 * untouched (see `override` on the record schema). With `revision`, the
 * change is a projection of the backend's and lands only while the record
 * holds no later one (`isOverrideRevisionCurrent`); the record is then
 * returned as it stands, and the caller tells the two apart by its
 * `overrideRevision`.
 */
export function setRunOutcomeOverride(
  automationPath: string,
  key: RunRecordKey,
  override: RunOutcomeOverrideInput,
  revision?: number
): AutomationRunOutcomeRecord {
  return changeRunRecord(automationPath, key, (record) => {
    assertRunFinished(record);
    if (!isOverrideRevisionCurrent(record, revision)) return record;
    return {
      ...record,
      override: {
        ...override,
        changedAt: new Date().toISOString(),
      },
      ...(revision === undefined ? {} : { overrideRevision: revision }),
    };
  });
}

/**
 * Remove a finished run's outcome override, restoring the recorded outcome.
 * `revision` orders the clear like a set (see `setRunOutcomeOverride`); the
 * number is kept on the record so a set that crossed the clear in flight
 * cannot bring the override back.
 */
export function clearRunOutcomeOverride(
  automationPath: string,
  key: RunRecordKey,
  revision?: number
): AutomationRunOutcomeRecord {
  return changeRunRecord(automationPath, key, (record) => {
    assertRunFinished(record);
    if (!isOverrideRevisionCurrent(record, revision)) return record;
    const { override: _override, ...rest } = record;
    return revision === undefined
      ? rest
      : { ...rest, overrideRevision: revision };
  });
}

/**
 * The outcome a run's readers (run history, the memory tools) should show:
 * the user's override when there is one on a finished run and this build
 * knows its status, otherwise the recorded outcome. The override carries no
 * failure detail of its own: a failure override keeps the recorded reason
 * and message when the run failed too, and a success override drops them.
 */
export function getEffectiveRunOutcome(
  record: Pick<
    AutomationRunOutcomeRecord,
    'status' | 'failureReason' | 'errorMessage' | 'override'
  >
): EffectiveRunOutcome {
  const recorded = {
    status: record.status,
    failureReason: record.failureReason,
    errorMessage: record.errorMessage,
    override: undefined,
  };
  const { override } = record;
  if (
    override === undefined ||
    record.status === undefined ||
    !isAutomationRunOutcomeStatus(override.status)
  ) {
    return recorded;
  }
  if (override.status === 'failure' && record.status === 'failure') {
    return { ...recorded, override };
  }
  return {
    status: override.status,
    failureReason: undefined,
    errorMessage: undefined,
    override,
  };
}
