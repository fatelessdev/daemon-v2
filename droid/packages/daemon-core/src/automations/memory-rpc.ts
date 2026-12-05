/**
 * The automation memory, skills, and file RPCs as the daemon serves them to
 * the backend (`AUTOMATION_MEMORY_LIST` / `_READ` / `_EDIT`,
 * `AUTOMATION_SKILLS_LIST`, `AUTOMATION_FILE_READ` / `_EDIT`,
 * `AUTOMATION_RUN_OUTCOME_SET`): a user elsewhere reading or changing the
 * files of an automation whose files live on this persistent computer. Each
 * call runs the disk store on the automation directory the request handler
 * resolved, so an edit from the web takes the same locked write path as an
 * edit from this machine, and answers in the protocol's result shapes: the
 * store's refusals become `success: false` with a code the backend maps to
 * its own status.
 *
 * The file read and edit serve either section by automation-relative path;
 * the memory read and edit are the same two served under the memory methods'
 * older wire shapes, which address a file relative to `memory/`. Which
 * section a route may reach is the route's rule, not the daemon's.
 *
 * A run of the automation on this computer edits through the in-process
 * store directly, never through the backend, so no request arriving here is
 * a run's.
 */

import {
  AUTOMATION_MEMORY_DIR,
  AUTOMATION_SKILLS_DIR,
} from '@factory/common/automations';
import { logWarn } from '@factory/logging';
import { describeAutomationLimitWarningsBounded } from '@factory/utils/automations';
import { assertNever } from '@factory/utils/errors';
import { truncateString } from '@factory/utils/text';

import {
  clearRunOutcomeOverride,
  describeRunRecordFailure,
  setRunOutcomeOverride,
} from './automation-state';
import { AUTOMATION_MEMORY_RPC_MAX_RESPONSE_BYTES } from './constants';
import {
  AutomationBinaryFileError,
  AutomationFileOverReadBoundError,
  AutomationFilePathError,
  AutomationFileTooLargeError,
  AutomationIdentityMismatchError,
  AutomationRunRecordError,
} from './errors';
import {
  applyAutomationFileOperation,
  listAutomationMemoryFiles,
  listAutomationSkills,
  memoryPathOf,
  memoryRelative,
  readAutomationFile,
  scanAutomationSectionLimitWarnings,
} from './file-store';

import type {
  AutomationFilePathRefusal,
  AutomationMemoryFileVersion,
} from './types';
import type {
  DaemonAutomationFileEditRequestParams,
  DaemonAutomationFileErrorCode,
  DaemonAutomationFileOperationKnownOutcomeSchema,
  DaemonAutomationFileReadResult,
  DaemonAutomationMemoryEditRequestParams,
  DaemonAutomationMemoryEditResult,
  DaemonAutomationMemoryErrorCode,
  DaemonAutomationMemoryListResult,
  DaemonAutomationMemoryReadResult,
  DaemonAutomationRunOutcomeSetRequestParams,
  DaemonAutomationRunOutcomeSetResult,
  DaemonAutomationSkillsListResult,
} from '@factory/droid-sdk-core/protocol/daemon';
import type { z } from 'zod';

const FILE_PATH_REFUSAL_CODES: Record<
  AutomationFilePathRefusal,
  DaemonAutomationFileErrorCode
> = {
  invalid: 'path_invalid',
  hidden: 'path_hidden',
  read_only: 'path_read_only',
  invalid_name: 'invalid_name',
  duplicate_path: 'duplicate_path',
};

interface FileRefusal {
  success: false;
  error: { code: DaemonAutomationFileErrorCode; message: string };
}

interface MemoryRefusal {
  success: false;
  error: { code: DaemonAutomationMemoryErrorCode; message: string };
}

type FileOperationKnownOutcome = z.infer<
  typeof DaemonAutomationFileOperationKnownOutcomeSchema
>;

/** A file edit as this daemon answers it: an outcome it produced, never the `unknown` a reader substitutes. */
type ServedFileEdit =
  | { success: true; outcome: FileOperationKnownOutcome }
  | FileRefusal;

/**
 * The answer for a failure of the store itself, already logged on this
 * machine with its cause: one fixed sentence, since a filesystem error
 * names the file's absolute path on this computer, which the caller off it
 * has no use for and the automation's other readers should not see. The
 * backend words its own refusal for the code; the sentence is for a reader
 * of the raw answer.
 */
function storeFailed(): {
  success: false;
  error: { code: 'store_failed'; message: string };
} {
  return {
    success: false,
    error: {
      code: 'store_failed',
      message:
        "The automation file store on the hosting computer failed; droid's log on that computer has the cause.",
    },
  };
}

/**
 * The answer for a failure under a file operation: the store's own refusals
 * of the file (too large to read or edit as text, or not text) are written
 * for the caller and travel as they are, under their own codes; anything
 * else is {@link storeFailed}.
 */
function storeFailure(error: unknown): {
  success: false;
  error: {
    code: 'too_large' | 'binary_file' | 'store_failed';
    message: string;
  };
} {
  if (
    error instanceof AutomationFileTooLargeError ||
    error instanceof AutomationFileOverReadBoundError
  ) {
    return {
      success: false,
      error: { code: 'too_large', message: error.message },
    };
  }
  if (error instanceof AutomationBinaryFileError) {
    return {
      success: false,
      error: { code: 'binary_file', message: error.message },
    };
  }
  return storeFailed();
}

function pathRefusal(error: AutomationFilePathError): FileRefusal {
  return {
    success: false,
    error: {
      code: FILE_PATH_REFUSAL_CODES[error.access],
      message: error.message,
    },
  };
}

/**
 * The answer for a directory that no longer records the id the operation
 * was addressed by (see `AutomationFileOperationRequest.expectedAutomationId`):
 * the same answer the request handler gives for an id it finds no directory
 * for, since that is what became true while the lock was waited for.
 */
function automationNotFound(): FileRefusal {
  return {
    success: false,
    error: {
      code: 'automation_not_found',
      message: 'Automation not found on this machine',
    },
  };
}

/** Whether `value` fits an answer once JSON-encoded, in the UTF-8 bytes the response limit counts. */
function fitsAnswer(value: unknown): boolean {
  return (
    Buffer.byteLength(JSON.stringify(value), 'utf8') <=
    AUTOMATION_MEMORY_RPC_MAX_RESPONSE_BYTES
  );
}

/** The refusal of an answer that would not fit, worded for the caller. */
function tooLarge(message: string): {
  success: false;
  error: { code: 'too_large'; message: string };
} {
  return { success: false, error: { code: 'too_large', message } };
}

/**
 * The length a text an outcome carries is cut to when the answer would not
 * fit: an eighth of the bound in code units, since a code unit encodes to at
 * most six bytes (`\u00XX`), so the prefix always fits.
 */
const OUTCOME_TEXT_CUT_LENGTH = Math.floor(
  AUTOMATION_MEMORY_RPC_MAX_RESPONSE_BYTES / 8
);

/**
 * The file an edit outcome carries, whole when it fits the answer and cut
 * and marked when it would not: the edit has landed by then, so the answer
 * cannot be refused. The sha256 stays the whole file's: it names the
 * version a write or delete redone on this answer is based on. The cut
 * falls on a grapheme boundary (`truncateString`), so the prefix never ends
 * in half a surrogate pair, which the relay's JSON could not carry.
 * `undefined` (a deleted or missing file) stays absent.
 */
function boundFile(file: AutomationMemoryFileVersion | undefined): {
  file?: AutomationMemoryFileVersion;
  truncated?: true;
} {
  if (file === undefined) return {};
  if (fitsAnswer(file.content)) return { file };
  return {
    file: {
      content: truncateString(file.content, OUTCOME_TEXT_CUT_LENGTH),
      sha256: file.sha256,
    },
    truncated: true,
  };
}

/**
 * The whole outcome of an operation that has landed, cut to the answer
 * bound when it would not fit and marked `truncated`, as {@link boundFile}
 * cuts the file's text (which it has already cut by now): a conflict's
 * `detail` is cut to the same length, then the directory's file stamps
 * (`files`, which a create or move of a skill with thousands of files can
 * run past the bound with) are dropped whole, since a listing names them
 * again. Never a refusal: the operation is already on disk.
 */
function boundOutcome(
  outcome: FileOperationKnownOutcome
): FileOperationKnownOutcome {
  if (outcome.kind === 'unchanged' || fitsAnswer(outcome)) return outcome;
  const detailCut =
    outcome.kind === 'conflict' && outcome.detail !== undefined
      ? {
          ...outcome,
          detail: truncateString(outcome.detail, OUTCOME_TEXT_CUT_LENGTH),
          truncated: true as const,
        }
      : outcome;
  if (fitsAnswer(detailCut)) return detailCut;
  const { files: _dropped, ...withoutFiles } = detailCut;
  return { ...withoutFiles, truncated: true };
}

// =============================================================================
// Files, either section, by automation-relative path
// =============================================================================

/**
 * One file of the automation at `automationPath`, by automation-relative
 * path, whole, with the digest of the skill directory it sits in for a file
 * of one; no `file` when there is none at the path, and a refusal for one
 * that would not fit the answer. The disk store's read refuses a symlink at
 * the path or among its ancestors under the section, so a link planted
 * there cannot serve a file from elsewhere on this machine to a caller off
 * it; and it refuses a file over its read bound
 * (MAX_AUTOMATION_MEMORY_FILE_READ_BYTES) from its size alone, so the daemon
 * never loads a file whole for an answer it refuses.
 */
export function serveAutomationFileRead(
  automationPath: string,
  path: string
): DaemonAutomationFileReadResult {
  try {
    const read = readAutomationFile(automationPath, path);
    if (read === undefined) {
      return { success: true };
    }
    if (!fitsAnswer(read.content)) {
      return tooLarge(
        `${read.path} is ${Math.ceil(read.sizeBytes / (1024 * 1024))} MiB, too large to read from off this computer; split it, or read it on the computer itself.`
      );
    }
    return {
      success: true,
      file: {
        path: read.path,
        content: read.content,
        sha256: read.sha256,
        sizeBytes: read.sizeBytes,
        access: read.access,
        ...(read.directorySha256 === undefined
          ? {}
          : { directorySha256: read.directorySha256 }),
      },
    };
  } catch (error) {
    if (error instanceof AutomationFilePathError) {
      return pathRefusal(error);
    }
    logWarn(
      '[Automation] File read RPC failed in the disk store',
      describeRunRecordFailure(error)
    );
    return storeFailure(error);
  }
}

/**
 * Apply one operation to an automation-relative path under the store's
 * lock: a file edit, or a create, move, or delete of a skill directory
 * whole. `params.automationId` is the id the caller resolved
 * `automationPath` from; the store checks it again under the lock and the
 * operation is answered as the automation not being hosted when the
 * directory no longer records it. The outcome is cut to the answer bound
 * when it would not fit ({@link boundOutcome}).
 */
export async function serveAutomationFileEdit(
  automationPath: string,
  params: DaemonAutomationFileEditRequestParams
): Promise<ServedFileEdit> {
  try {
    const result = await applyAutomationFileOperation({
      automationPath,
      path: params.path,
      operation: params.operation,
      expectedAutomationId: params.automationId,
    });
    switch (result.kind) {
      case 'applied':
        return {
          success: true,
          outcome: boundOutcome({
            kind: 'applied',
            path: result.path,
            ...boundFile(result.file),
            ...(result.files === undefined ? {} : { files: result.files }),
            warnings: describeAutomationLimitWarningsBounded(result.warnings),
          }),
        };
      case 'unchanged':
        return {
          success: true,
          outcome: { kind: 'unchanged', path: result.path },
        };
      case 'conflict':
        return {
          success: true,
          outcome: boundOutcome({
            kind: 'conflict',
            path: result.path,
            reason: result.reason,
            ...(result.matches === undefined
              ? {}
              : { matches: result.matches }),
            ...(result.detail === undefined ? {} : { detail: result.detail }),
            ...boundFile(result.file),
            ...(result.files === undefined ? {} : { files: result.files }),
          }),
        };
      default:
        return assertNever(result);
    }
  } catch (error) {
    if (error instanceof AutomationFilePathError) {
      return pathRefusal(error);
    }
    if (error instanceof AutomationIdentityMismatchError) {
      return automationNotFound();
    }
    // A file over the read bound is refused before the operation touches
    // anything; an edit of a file that is not text is a conflict outcome,
    // not an error.
    logWarn(
      '[Automation] File edit RPC failed in the disk store',
      describeRunRecordFailure(error)
    );
    return storeFailure(error);
  }
}

// =============================================================================
// Memory
// =============================================================================
/**
 * The memory files of the automation at `automationPath`, every one in
 * path order, with the sync warnings of the whole tree; a tree whose
 * listing would not fit the answer is refused as too large. The warnings
 * come from the store's own scan, not from the listed files: the listing
 * hides `secrets.json`, which the sync counts toward the file cap, and does
 * not know which files are binary, which the sync never charges to the
 * content budget.
 */
export function serveAutomationMemoryList(
  automationPath: string
): DaemonAutomationMemoryListResult {
  try {
    const files = listAutomationMemoryFiles(automationPath);
    if (!fitsAnswer(files)) {
      return tooLarge(
        `${AUTOMATION_MEMORY_DIR}/ holds ${files.length} files, more than can be listed from off this computer; prune it on the computer itself.`
      );
    }
    return {
      success: true,
      files,
      warnings: describeAutomationLimitWarningsBounded(
        scanAutomationSectionLimitWarnings(
          automationPath,
          AUTOMATION_MEMORY_DIR
        )
      ),
    };
  } catch (error) {
    logWarn(
      '[Automation] Memory list RPC failed in the disk store',
      describeRunRecordFailure(error)
    );
    return storeFailure(error);
  }
}

/**
 * The memory methods' refusal for a file refusal: their codes are the file
 * codes without the two only a skill directory can raise, which a memory
 * path never does, so those read as an invalid path if ever answered.
 */
function memoryRefusal(refusal: FileRefusal): MemoryRefusal {
  const { code } = refusal.error;
  return {
    success: false,
    error: {
      code:
        code === 'invalid_name' || code === 'duplicate_path'
          ? 'path_invalid'
          : code,
      message: refusal.error.message,
    },
  };
}

/** The automation-relative path of a memory method's `path`, or the memory refusal for one that is no memory path. */
function resolveMemoryPath(
  memoryPath: string
): { path: string } | MemoryRefusal {
  try {
    return { path: memoryPathOf(memoryPath) };
  } catch (error) {
    if (error instanceof AutomationFilePathError) {
      return memoryRefusal(pathRefusal(error));
    }
    throw error;
  }
}

/**
 * {@link serveAutomationFileRead} under the memory method's wire shape: the
 * path is relative to `memory/` in the request and the answer, and a memory
 * file sits in no skill directory, so no directory digest.
 */
export function serveAutomationMemoryRead(
  automationPath: string,
  memoryPath: string
): DaemonAutomationMemoryReadResult {
  const resolved = resolveMemoryPath(memoryPath);
  if ('error' in resolved) return resolved;
  const result = serveAutomationFileRead(automationPath, resolved.path);
  if (!result.success) return memoryRefusal(result);
  if (result.file === undefined) return { success: true };
  const { file } = result;
  return {
    success: true,
    file: {
      path: memoryRelative(file.path),
      content: file.content,
      sha256: file.sha256,
      sizeBytes: file.sizeBytes,
      access: file.access,
    },
  };
}

/**
 * {@link serveAutomationFileEdit} under the memory method's wire shape: the
 * path is relative to `memory/` in the request and the outcome, the
 * operation one of the four file edits, and the outcome the memory one,
 * which carries no directory stamps or detail (a memory file sits in no
 * defined directory, so the engine answers only the memory reasons for it).
 */
export async function serveAutomationMemoryEdit(
  automationPath: string,
  params: DaemonAutomationMemoryEditRequestParams
): Promise<DaemonAutomationMemoryEditResult> {
  const resolved = resolveMemoryPath(params.path);
  if ('error' in resolved) return resolved;
  const result = await serveAutomationFileEdit(automationPath, {
    automationId: params.automationId,
    path: resolved.path,
    operation: params.edit,
  });
  if (!result.success) return memoryRefusal(result);
  const { outcome } = result;
  const truncated = outcome.kind !== 'unchanged' && outcome.truncated === true;
  switch (outcome.kind) {
    case 'applied':
      return {
        success: true,
        outcome: {
          kind: 'applied',
          path: memoryRelative(outcome.path),
          ...(outcome.file === undefined ? {} : { file: outcome.file }),
          ...(truncated ? { truncated } : {}),
          warnings: outcome.warnings,
        },
      };
    case 'unchanged':
      return {
        success: true,
        outcome: { kind: 'unchanged', path: memoryRelative(outcome.path) },
      };
    case 'conflict':
      return {
        success: true,
        outcome: {
          kind: 'conflict',
          path: memoryRelative(outcome.path),
          reason: outcome.reason,
          ...(outcome.matches === undefined
            ? {}
            : { matches: outcome.matches }),
          ...(outcome.file === undefined ? {} : { file: outcome.file }),
          ...(truncated ? { truncated } : {}),
        },
      };
    default:
      return assertNever(outcome);
  }
}

// =============================================================================
// Skills
// =============================================================================

/**
 * The skills of the automation at `automationPath`, each text file with its
 * digest and the skill with its own (the base a move or delete names), in
 * name order, with the sync warnings of the whole section from the store's
 * own scan (the one an edit result carries); a tree whose listing would not
 * fit the answer is refused as too large, as a memory listing is.
 */
export function serveAutomationSkillsList(
  automationPath: string
): DaemonAutomationSkillsListResult {
  try {
    const skills = listAutomationSkills(automationPath);
    if (!fitsAnswer(skills)) {
      const files = skills.reduce((sum, skill) => sum + skill.files.length, 0);
      return tooLarge(
        `${AUTOMATION_SKILLS_DIR}/ holds ${files} files across ${skills.length} skills, more than can be listed from off this computer; prune it on the computer itself.`
      );
    }
    return {
      success: true,
      skills,
      warnings: describeAutomationLimitWarningsBounded(
        scanAutomationSectionLimitWarnings(
          automationPath,
          AUTOMATION_SKILLS_DIR
        )
      ),
    };
  } catch (error) {
    logWarn(
      '[Automation] Skills list RPC failed in the disk store',
      describeRunRecordFailure(error)
    );
    return storeFailed();
  }
}

// =============================================================================
// Run records
// =============================================================================
/**
 * Set or clear a user's outcome override on one record of the automation's
 * `memory/runs.json`. The run-record refusals (`not_found`, `in_progress`,
 * `unreadable`) come back by code, so the backend can answer them as the
 * disk store would have on the machine itself. The rewritten record is not
 * answered: the backend's own record is what the caller sees.
 */
export function serveAutomationRunOutcomeSet(
  automationPath: string,
  params: Pick<
    DaemonAutomationRunOutcomeSetRequestParams,
    'automationId' | 'runId' | 'override' | 'changedBy'
  >
): DaemonAutomationRunOutcomeSetResult {
  try {
    // The store matches the key against a record's run id or, failing
    // that, its session id, so the run id named reaches either.
    const key = { runId: params.runId };
    const { override } = params;
    if (override === null) {
      clearRunOutcomeOverride(automationPath, key);
    } else {
      setRunOutcomeOverride(automationPath, key, {
        status: override.status,
        ...(override.note === undefined ? {} : { note: override.note }),
        changedBy: params.changedBy,
      });
    }
    return { success: true };
  } catch (error) {
    if (error instanceof AutomationRunRecordError) {
      return {
        success: false,
        error: { code: error.code, message: error.message },
      };
    }
    logWarn(
      '[Automation] Run outcome RPC failed in the run records',
      describeRunRecordFailure(error)
    );
    return storeFailed();
  }
}
