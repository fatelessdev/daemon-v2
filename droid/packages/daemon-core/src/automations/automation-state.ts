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
 * fields.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import {
  AUTOMATION_MEMORY_DIR,
  AUTOMATION_RUN_RECORDS_FILE,
  AUTOMATION_STATE_FILE,
} from '@factory/common/automations';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import {
  AutomationRunOutcomeFileSchema,
  AutomationStateSchema,
} from './schemas';

import type { AutomationRunOutcomeRecord, AutomationState } from './schemas';
import type { AutomationModelFallback } from '@factory/droid-sdk-core/protocol/daemon';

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
 * Newest-first cap for `memory/runs.json`. Matches the visual snapshot
 * retention (VISUAL_RETENTION_COUNT) order of magnitude: enough for the run
 * history surface, small enough that the whole file rewrites cheaply.
 */
const RUN_OUTCOME_RETENTION_COUNT = 50;

/**
 * Type guard that narrows an unknown caught value to `{ code: string }`
 * (Node's errno shape) without relying on `as` type assertions.
 */
function hasErrnoCode(err: unknown): err is { code: string } {
  if (err === null || typeof err !== 'object' || !('code' in err)) {
    return false;
  }
  const code: unknown = err.code;
  return typeof code === 'string';
}

function extractErrnoCode(err: unknown): string | undefined {
  return hasErrnoCode(err) ? err.code : undefined;
}

/**
 * Resolve `fs.constants.O_NOFOLLOW` without an `as` cast. The constant is
 * defined on POSIX platforms but missing on Windows; when absent we fall
 * back to 0 (a no-op in the bitmask).
 */
function getONoFollow(): number {
  const constants: Record<string, number> = fs.constants;
  const value = constants.O_NOFOLLOW;
  return typeof value === 'number' ? value : 0;
}

// =============================================================================
// Core Functions
// =============================================================================

/**
 * Read automation state from disk.
 *
 * @param automationPath - Path to the automation directory
 * @returns Parsed automation state, or null if file is missing or unparseable
 */
export function readAutomationState(
  automationPath: string
): AutomationState | null {
  const stateFilePath = getStateFilePath(automationPath);

  try {
    if (!fs.existsSync(stateFilePath)) {
      return null;
    }

    const content = fs.readFileSync(stateFilePath, 'utf-8');
    const raw: unknown = JSON.parse(content);
    // Older writers persisted absent run bookkeeping as explicit nulls
    // (e.g. `lastRunAt: null`), which the schema's `.optional()` fields
    // reject. Treat top-level nulls as absent so those files stay readable;
    // writeAutomationState fails closed on unreadable files, and a legacy
    // file must not freeze bookkeeping forever.
    const withoutNulls =
      raw !== null && typeof raw === 'object' && !Array.isArray(raw)
        ? Object.fromEntries(
            Object.entries(raw).filter(([, value]) => value !== null)
          )
        : raw;
    const parsed = AutomationStateSchema.safeParse(withoutNulls);

    if (!parsed.success) {
      logWarn('[Automation] Automation state failed to parse state file', {
        path: stateFilePath,
        errorMessage: parsed.error.message,
      });
      return null;
    }

    return parsed.data;
  } catch (err) {
    logWarn('[Automation] Automation state failed to read state file', {
      path: stateFilePath,
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Atomically write a JSON value to a file inside the automation's memory/
 * directory. Shared by the state and run-records writers so both get the
 * same symlink refusal and temp-then-rename semantics.
 */
function writeMemoryJsonFile(filePath: string, value: unknown): void {
  const memoryDir = path.dirname(filePath);

  // Ensure memory directory exists so the write does not fail on a fresh
  // automation that hasn't been scaffolded yet.
  fs.mkdirSync(memoryDir, { recursive: true });

  // Refuse to write through a symlinked memory/ directory: a malicious
  // automation directory could otherwise redirect the temp write and cause
  // arbitrary file overwrite with the daemon's privileges.
  try {
    const dirStat = fs.lstatSync(memoryDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new MetaError(
        'Refusing to write automation state through non-regular directory',
        { path: memoryDir }
      );
    }
  } catch (lstatError) {
    const code = extractErrnoCode(lstatError);
    if (code !== 'ENOENT') {
      logWarn('[Automation] Automation state lstat on memory/ failed', {
        path: memoryDir,
        cause: lstatError,
      });
      throw lstatError;
    }
  }

  // UUID-suffixed temp name avoids concurrent-writer collisions; O_EXCL +
  // O_NOFOLLOW refuse pre-existing files / symlinks at the temp path.
  const tempPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  const O_NOFOLLOW = getONoFollow();
  /* eslint-disable no-bitwise */
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    O_NOFOLLOW;
  /* eslint-enable no-bitwise */

  let fd: number | undefined;
  try {
    fd = fs.openSync(tempPath, flags, 0o644);
    fs.writeFileSync(fd, JSON.stringify(value, null, 2), 'utf-8');
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (closeError) {
        logWarn(
          '[Automation] Automation state failed to close temp fd during cleanup',
          {
            cause: closeError,
          }
        );
      }
    }
    // Clean up temp file if exists
    try {
      fs.unlinkSync(tempPath);
    } catch (cleanupError) {
      const code = extractErrnoCode(cleanupError);
      if (code !== 'ENOENT') {
        logWarn('[Automation] Automation state failed to clean up temp file', {
          cause: cleanupError,
        });
      }
    }
    throw err;
  }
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
  writeMemoryJsonFile(stateFilePath, merged);
}

/**
 * Read the daemon-owned per-run terminal outcomes for an automation
 * (`memory/runs.json`), newest first. Returns an empty array when the file is
 * missing or unparseable; run history falls back to its legacy defaults.
 */
export function readRunOutcomeRecords(
  automationPath: string
): AutomationRunOutcomeRecord[] {
  const filePath = getRunRecordsFilePath(automationPath);
  try {
    if (!fs.existsSync(filePath)) {
      return [];
    }
    const parsed = AutomationRunOutcomeFileSchema.safeParse(
      JSON.parse(fs.readFileSync(filePath, 'utf-8'))
    );
    if (!parsed.success) {
      logWarn(
        '[Automation] Automation state failed to parse run records file',
        {
          path: filePath,
          errorMessage: parsed.error.message,
        }
      );
      return [];
    }
    return parsed.data;
  } catch (err) {
    logWarn('[Automation] Automation state failed to read run records file', {
      path: filePath,
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

function runRecordKey(
  record: Pick<AutomationRunOutcomeRecord, 'sessionId' | 'runId'>
): string {
  return record.runId ?? record.sessionId;
}

/**
 * Upsert one run record into `memory/runs.json`, keyed by sessionId (by runId
 * for a shared-session run), newest first, capped at
 * RUN_OUTCOME_RETENTION_COUNT. Merges over any existing entry for the run so
 * a spawn-time field (a model fallback) survives the terminal outcome landing
 * later.
 */
function upsertRunRecord(
  automationPath: string,
  record: Pick<AutomationRunOutcomeRecord, 'sessionId'> &
    Partial<AutomationRunOutcomeRecord>
): void {
  const records = readRunOutcomeRecords(automationPath);
  const key = runRecordKey(record);
  const previous = records.find((entry) => runRecordKey(entry) === key);
  const updated = [
    { ...previous, ...record },
    ...records.filter((entry) => runRecordKey(entry) !== key),
  ].slice(0, RUN_OUTCOME_RETENTION_COUNT);
  writeMemoryJsonFile(getRunRecordsFilePath(automationPath), updated);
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
  let changed = false;
  const updated = readRunOutcomeRecords(automationPath).map((entry) => {
    if (!entry.runId || !runIds.has(entry.runId)) {
      return entry;
    }
    changed = true;
    return {
      ...entry,
      errorMessage: entry.errorMessage ? `${entry.errorMessage} ${note}` : note,
    };
  });
  if (changed) {
    writeMemoryJsonFile(getRunRecordsFilePath(automationPath), updated);
  }
}

/**
 * Record that a run's configured model did not resolve on this machine, so the
 * run used the default instead. Written at spawn time: a scheduled run has no
 * one watching it, and the substitution has to be there when its owner opens
 * run history.
 */
export function recordRunModelFallback(
  automationPath: string,
  sessionId: string,
  modelFallback: AutomationModelFallback
): void {
  upsertRunRecord(automationPath, { sessionId, modelFallback });
}
