import fs from 'fs/promises';
import path from 'path';

import { ToolExecutionErrorType } from '@factory/common/session';
import { ApplyPatchCliParams } from '@factory/droid-core/tools/definitions/cli';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { DraftToolFeedback } from '@factory/droid-core/tools/types';
import {
  PATCH_FILE_ENTRIES_PARSE_FAILURE_MESSAGE,
  splitPatchHunks,
} from '@factory/droid-core/tools/utils/apply-patch';
import { FileOperation } from '@factory/droid-core/tools/utils/enums';
import { PatchHunk } from '@factory/droid-core/tools/utils/types';
import {
  ToolConfirmationType,
  type ApplyPatchFileConfirmation,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  ApplyPatchFileChange,
  ApplyPatchToolResult,
  TOOL_LLM_ID_APPLY_PATCH,
} from '@factory/droid-sdk-core/protocol/tools';
import {
  getNameAndMessage,
  logWarn,
  MetaError,
  OutcomeRecorder,
} from '@factory/logging';
import { ToolAbortError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { getErrorCode } from '@factory/utils/errors/errorCode';
import { getDiff } from '@factory/utils/text';

import { FileDiffFormat } from '@/agent/file-edit/enums';
import { computeHunk } from '@/agent/file-edit/patch';
import type {
  ApprovedWrite,
  DecidedFile,
  Destination,
} from '@/agent/file-edit/types';
import {
  approvedWriteError,
  approvedWriteOf,
  createMissingDirectories,
  decidedFileMismatch,
  failureKindToErrorType,
  observeFile,
  observeStat,
  peekDestination,
  readFileWithMetadata,
  renamedInto,
  resolveAgentPath,
  transferTrackedFileState,
  untrackFile,
  validateFileForCreate,
  validateFileForEdit,
  writeFileContent,
} from '@/agent/file-edit/utils';
import type { IdeDiagnostic } from '@/hooks/types';
import { getFileTimestampTracker } from '@/services/FileTimestampTracker';
import { PendingCommitWithheld } from '@/services/snapshots/enums';
import { getFileSnapshotService } from '@/services/snapshots/FileSnapshotService';
import type { ToolFileChange } from '@/services/snapshots/types';
import type { FileObservation } from '@/services/types';
import {
  compareDiagnostics,
  fetchDiagnostics,
  formatDiagnosticsForSystemReminder,
} from '@/tools/executors/client/file-tools/diagnostics-utils';
import {
  APPLY_PATCH_INCOMPLETE_INPUT_LLM_ERROR,
  APPLY_PATCH_INCOMPLETE_INPUT_USER_ERROR,
} from '@/tools/executors/client/utils/constants';
import { checkProtectedWritePath } from '@/tools/executors/client/utils/protectedWritePath';
import {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';
import { queueDynamicContext } from '@/utils/dynamicContextDiscovery';
import { validateMissionFileContent } from '@/utils/missionFileValidation';

import type { ClientToolExecutor } from '@factory/droid-core/tools/types';

/**
 * Persisted ApplyPatch result: the shared `files[]` contract plus a
 * projection of the first applied file at top level, so renderers that
 * predate multi-file support keep displaying single-file patches.
 */
type PersistedApplyPatchResult = ApplyPatchToolResult &
  Partial<ApplyPatchFileChange>;

/** Metric label domain for ApplyPatch outcome recording. */
type ApplyPatchMetricOperation = FileOperation | 'multi' | 'unknown';

type ExecutorError = {
  llmError: string;
  userError: string;
  errorType: ToolExecutionErrorType;
};

function executorError(
  llmError: string,
  userError: string,
  errorType = ToolExecutionErrorType.InvalidParameterLLMError
): ExecutorError {
  return { llmError, userError, errorType };
}

/**
 * What the confirmation showed for the hunk at `index`, when one was shown:
 * its preview, provided it describes this same hunk (a patch rewritten
 * between prompt and execution previewed nothing for it).
 */
function approvedHunk(
  dependencies: CliClientToolDependencies,
  index: number,
  hunk: Pick<ApplyPatchFileConfirmation, 'filePath' | 'operation' | 'moveTo'>
): ApprovedWrite | null | undefined {
  const approved = dependencies.approvedConfirmation;
  if (approved?.type !== ToolConfirmationType.ApplyPatch) {
    return undefined;
  }
  const preview = approved.files?.[index];
  return preview &&
    preview.filePath === hunk.filePath &&
    preview.operation === hunk.operation &&
    preview.moveTo === hunk.moveTo
    ? approvedWriteOf(preview)
    : null;
}

function approvalError(refusal: string): ExecutorError {
  return executorError(refusal, 'Not applied: differs from what was approved');
}

/** What the model is told about a landed change whose recovery record rewind will not offer. */
const RECOVERY_WITHHELD: Readonly<Record<PendingCommitWithheld, string>> = {
  [PendingCommitWithheld.Evicted]: 'was evicted',
  [PendingCommitWithheld.Unidentified]: 'was replaced',
  [PendingCommitWithheld.Dropped]:
    'was dropped by another CLI sharing this session',
};

/** One hunk's outcome: the persisted change entry, plus the rich error when it was not applied. */
interface HunkOutcome {
  change: ApplyPatchFileChange;
  failure?: ExecutorError;
}

/** The outcome of a hunk that was not applied, carrying any model-only guidance earned before it failed. */
type FailHunk = (
  failure: ExecutorError,
  guidance?: Pick<ApplyPatchFileChange, 'systemReminder'>
) => HunkOutcome;

/**
 * The model's text for a failed hunk: its error, followed by the guidance
 * its change entry carries. An error result has no field of its own for
 * guidance, so there it rides with the error text.
 */
function llmErrorWithGuidance({ change, failure }: HunkOutcome): string {
  return change.systemReminder
    ? `${failure!.llmError}\n\n${change.systemReminder}`
    : failure!.llmError;
}

interface HunkContext {
  hunk: PatchHunk;
  absPath: string;
  /** Resolved move destination; undefined for in-place operations */
  absMoveTo?: string;
  /**
   * What the confirmation showed for this hunk: `null` when it showed
   * nothing this hunk can execute under, absent when none was shown.
   */
  approved?: ApprovedWrite | null;
  dependencies: CliClientToolDependencies;
  /** Pre-mutation diagnostics baselines, keyed by source path; first hunk touching a path wins. */
  diagnosticsBefore: Map<string, IdeDiagnostic[]>;
  failed: FailHunk;
}

export class ApplyPatchCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  PersistedApplyPatchResult,
  never,
  ApplyPatchCliParams
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: ApplyPatchCliParams
  ): AsyncGenerator<DraftToolFeedback<PersistedApplyPatchResult>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    const outcomeRecorder = new OutcomeRecorder(
      dependencies.toolMessageId,
      Metric.DROID_MODE_APPLY_PATCH_SUCCESS_COUNT,
      Metric.DROID_MODE_APPLY_PATCH_ERROR_COUNT,
      'applyPatchSuccess'
    );

    const fail = (
      error: ExecutorError,
      operationType: ApplyPatchMetricOperation,
      counts?: { fileCount: number; failedCount: number }
    ): DraftToolFeedback<PersistedApplyPatchResult> => {
      outcomeRecorder.recordOutcome(false, {
        operationType,
        ...(counts
          ? {
              fileCount: String(counts.fileCount),
              appliedCount: String(counts.fileCount - counts.failedCount),
              failedCount: String(counts.failedCount),
            }
          : {}),
      });
      return {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: error.errorType,
        llmError: error.llmError,
        userError: error.userError,
      };
    };

    if (parameters.input.trim().length === 0) {
      yield fail(
        executorError(
          APPLY_PATCH_INCOMPLETE_INPUT_LLM_ERROR,
          APPLY_PATCH_INCOMPLETE_INPUT_USER_ERROR
        ),
        'unknown'
      );
      return;
    }

    let hunks: PatchHunk[];
    try {
      hunks = splitPatchHunks(parameters.input, { strict: true });
    } catch (error) {
      const parseError = getNameAndMessage(error);
      yield fail(
        executorError(
          `${PATCH_FILE_ENTRIES_PARSE_FAILURE_MESSAGE}\n${parseError}`,
          'Failed to parse file entries from patch'
        ),
        'unknown'
      );
      return;
    }
    if (hunks.length === 0) {
      yield fail(
        executorError(
          PATCH_FILE_ENTRIES_PARSE_FAILURE_MESSAGE,
          'Failed to parse file entries from patch'
        ),
        'unknown'
      );
      return;
    }

    const operationType: ApplyPatchMetricOperation =
      hunks.length > 1 ? 'multi' : hunks[0]!.operation;

    // Hunks execute strictly in patch order, each one observing the disk
    // state its predecessors produced (Codex sequential semantics). A failed
    // hunk records a per-file error and the loop continues, so independent
    // later hunks still land and the model retries only what failed.
    const diagnosticsBefore = new Map<string, IdeDiagnostic[]>();
    const outcomes: HunkOutcome[] = [];
    for (const [index, hunk] of hunks.entries()) {
      outcomes.push(
        await this.applyHunk(hunk, index, dependencies, diagnosticsBefore)
      );
    }

    const applied = outcomes.filter((outcome) => !outcome.failure);
    const failedCount = outcomes.length - applied.length;

    if (applied.length === 0) {
      if (outcomes.length === 1) {
        const [outcome] = outcomes;
        yield fail(
          { ...outcome!.failure!, llmError: llmErrorWithGuidance(outcome!) },
          operationType,
          { fileCount: 1, failedCount: 1 }
        );
        return;
      }
      const toLines = (select: (outcome: HunkOutcome) => string): string =>
        outcomes
          .map((outcome) => `${outcome.change.file_path}: ${select(outcome)}`)
          .join('\n');
      yield fail(
        executorError(
          `Failed to apply patch to all files:\n${toLines(llmErrorWithGuidance)}`,
          `Failed to apply patch to all files:\n${toLines((outcome) => outcome.failure!.userError)}`,
          ToolExecutionErrorType.ToolInternalError
        ),
        operationType,
        { fileCount: outcomes.length, failedCount }
      );
      return;
    }

    await this.attachDiagnostics(outcomes, diagnosticsBefore, dependencies);

    // Write-target discovery: the written directories' rules ride with the
    // patch result, so the model sees them before acting further in them.
    await queueDynamicContext({
      touchedDirs: [
        ...new Set(
          applied.flatMap((outcome) => [
            path.dirname(outcome.change.file_path),
            ...(outcome.change.moved_to
              ? [path.dirname(outcome.change.moved_to)]
              : []),
          ])
        ),
      ],
      scopedAllowReadPaths: dependencies.sandboxScopedReadPaths,
    });

    const firstApplied = applied[0]!.change;
    yield {
      type: DraftToolFeedbackType.Result,
      isError: false,
      value: {
        success: true,
        files: outcomes.map((outcome) => outcome.change),
        ...firstApplied,
      },
    };
    outcomeRecorder.recordOutcome(true, {
      operationType,
      fileCount: String(outcomes.length),
      appliedCount: String(applied.length),
      failedCount: String(failedCount),
    });
  }

  private async applyHunk(
    hunk: PatchHunk,
    index: number,
    dependencies: CliClientToolDependencies,
    diagnosticsBefore: Map<string, IdeDiagnostic[]>
  ): Promise<HunkOutcome> {
    const absPath = resolveAgentPath(hunk.filePath);
    const resolvedMoveTo = hunk.moveTo
      ? resolveAgentPath(hunk.moveTo)
      : undefined;
    // A move-to-self is an in-place update; taking the move path would
    // rename the file onto itself and then try to reconcile a no-op.
    const absMoveTo = resolvedMoveTo === absPath ? undefined : resolvedMoveTo;

    const changeStub: ApplyPatchFileChange = {
      file_path: absPath,
      display_operation: hunk.operation,
      ...(absMoveTo ? { moved_to: absMoveTo } : {}),
    };
    const failed: FailHunk = (failure, guidance) => ({
      change: { ...changeStub, error: failure.llmError, ...guidance },
      failure,
    });

    for (const guardPath of [absPath, ...(absMoveTo ? [absMoveTo] : [])]) {
      const guardError = checkProtectedWritePath(
        guardPath,
        dependencies,
        'modify'
      );
      if (guardError) {
        return failed(executorError(guardError.llmError, guardError.userError));
      }
    }

    const context: HunkContext = {
      hunk,
      absPath,
      absMoveTo,
      approved: approvedHunk(dependencies, index, {
        filePath: absPath,
        operation: hunk.operation,
        moveTo: absMoveTo,
      }),
      dependencies,
      diagnosticsBefore,
      failed,
    };

    switch (hunk.operation) {
      case FileOperation.Create:
        return this.applyCreateHunk(context);
      case FileOperation.Delete:
        return this.applyDeleteHunk(context);
      case FileOperation.Update:
        return this.applyUpdateHunk(context);
      default: {
        const unreachableOperation: never = hunk.operation;
        throw new MetaError(
          `Unsupported patch operation "${String(unreachableOperation)}"`,
          { toolName: 'ApplyPatch' }
        );
      }
    }
  }

  private async applyCreateHunk({
    hunk,
    absPath,
    approved,
    dependencies,
    failed,
  }: HunkContext): Promise<HunkOutcome> {
    const createValidation = await validateFileForCreate(absPath);
    if (!createValidation.success) {
      return failed(
        executorError(createValidation.message, createValidation.message)
      );
    }

    const computed = computeHunk(hunk);
    if (!computed.success) {
      return failed(
        executorError(
          `Failed to apply patch: ${getNameAndMessage(computed.error)}`,
          'Failed to apply patch',
          ToolExecutionErrorType.ToolInternalError
        )
      );
    }
    const content = computed.files[0]!.content!;

    const missionValidation = validateMissionFileContent(absPath, content);
    if (!missionValidation.ok) {
      return failed(
        executorError(
          missionValidation.llmError ?? 'Mission artifact validation failed.',
          'Mission artifact validation failed'
        )
      );
    }

    const writeResult = await writeFileContent({
      filePath: absPath,
      content,
      toolCallId: dependencies.toolCallId,
      diffFormat: FileDiffFormat.Patch,
      toolName: TOOL_LLM_ID_APPLY_PATCH,
      approved,
    });
    if (!writeResult.success) {
      return failed(
        executorError(
          writeResult.message,
          writeResult.message,
          failureKindToErrorType(writeResult.failureKind)
        )
      );
    }

    // On overwrite, stash the prior content so rewind restores it.
    if (writeResult.diffFormat !== FileDiffFormat.Patch) {
      throw new MetaError('ApplyPatch requires a unified patch diff');
    }

    // On a fresh create, track the creation so rewind deletes the file.
    const toolCallId = dependencies.toolCallId || 'unknown';
    void this.captureSnapshotBestEffort(
      writeResult.wasNewFile
        ? {
            filePath: absPath,
            target: writeResult.target,
            toolCallId,
            operation: 'create',
          }
        : {
            filePath: absPath,
            content:
              writeResult.oldContentBuffer ?? writeResult.oldContent ?? '',
            target: writeResult.target,
            toolCallId,
            operation: 'apply-patch',
          }
    );

    // A create over an existing file displays as an update with a diff.
    if (writeResult.wasNewFile) {
      return {
        change: {
          file_path: absPath,
          display_operation: FileOperation.Create,
          content,
        },
      };
    }
    return {
      change: {
        file_path: absPath,
        display_operation: FileOperation.Update,
        diff: writeResult.diff,
      },
    };
  }

  private async applyDeleteHunk({
    hunk,
    absPath,
    approved,
    dependencies,
    failed,
  }: HunkContext): Promise<HunkOutcome> {
    const readResult = await readFileWithMetadata(absPath);
    if (readResult.error) {
      return failed(
        executorError(
          readResult.error,
          'Error reading file content',
          ToolExecutionErrorType.ToolInternalError
        )
      );
    }
    const decided = readResult.decided!;
    const refusal = approvedWriteError(approved, { newContent: '', decided });
    if (refusal) {
      return failed(approvalError(refusal));
    }

    // Deleting is unrecoverable without the snapshot, so it must land first.
    const snapshot = await this.captureSnapshotRequired({
      filePath: absPath,
      source: decided,
      toolCallId: dependencies.toolCallId,
    });
    if ('error' in snapshot) {
      return failed(
        executorError(
          `Cannot delete ${hunk.filePath}: failed to record a recovery snapshot (${snapshot.error})`,
          'Failed to record a recovery snapshot before deleting',
          ToolExecutionErrorType.ToolInternalError
        )
      );
    }

    // Resolves to the mark taken before the unlink once it has landed, so a
    // look that found the file gone untracks at it. Every other way out
    // deleted nothing.
    const unlink = async (): Promise<number | HunkOutcome> => {
      try {
        // The capture took time: the path must still lead to the entry and
        // file the delete was decided against, holding its bytes, as a
        // move's source must before its rename. The unlink removes that
        // entry, a symlink included.
        if (await decidedFileMismatch(absPath, decided)) {
          return failed(
            executorError(
              `Error: File "${hunk.filePath}" changed on disk since it was read. Please read it again before deleting.`,
              'File changed on disk since it was read',
              ToolExecutionErrorType.ToolInternalError
            )
          );
        }
        const observedAt = getFileTimestampTracker().mark();
        await observeFile(absPath, () => fs.unlink(decided.entry), observedAt);
        return observedAt;
      } catch (error) {
        return failed(
          executorError(
            getNameAndMessage(error),
            'Failed to delete file',
            ToolExecutionErrorType.ToolInternalError
          )
        );
      }
    };
    const unlinked = await unlink();
    const landed = typeof unlinked === 'number';
    const recovery = await snapshot.settle(landed);
    if (!landed) return unlinked;
    untrackFile(absPath, unlinked);

    return {
      change: {
        file_path: absPath,
        display_operation: FileOperation.Delete,
        ...recovery,
      },
    };
  }

  private async applyUpdateHunk({
    hunk,
    absPath,
    absMoveTo,
    approved,
    dependencies,
    diagnosticsBefore,
    failed,
  }: HunkContext): Promise<HunkOutcome> {
    const fileValidation = await validateFileForEdit(
      absPath,
      dependencies.toolCallId
    );
    if (!fileValidation.success) {
      return failed(
        executorError(
          `Error reading file content: ${fileValidation.message}`,
          'Error reading file content',
          ToolExecutionErrorType.ToolInternalError
        )
      );
    }

    const readResult = await readFileWithMetadata(absPath);
    if (readResult.error) {
      return failed(
        executorError(
          readResult.error,
          'Error reading file content',
          ToolExecutionErrorType.ToolInternalError
        )
      );
    }
    const originalContent = readResult.content!;
    const decided = readResult.decided!;

    const computed = computeHunk(hunk, originalContent);
    if (!computed.success) {
      return failed(
        executorError(
          `Failed to apply patch: ${getNameAndMessage(computed.error)}`,
          'Failed to apply patch',
          ToolExecutionErrorType.ToolInternalError
        )
      );
    }
    const fileResult = computed.files[0]!;
    const newContent = fileResult.content!;

    const missionValidation = validateMissionFileContent(
      absMoveTo ?? absPath,
      newContent
    );
    if (!missionValidation.ok) {
      return failed(
        executorError(
          missionValidation.llmError ?? 'Mission artifact validation failed.',
          'Mission artifact validation failed'
        )
      );
    }

    // Baseline diagnostics before the first mutation of this source file so
    // post-edit reminders only surface newly introduced problems.
    if (!diagnosticsBefore.has(absPath)) {
      diagnosticsBefore.set(
        absPath,
        await fetchDiagnostics(dependencies.ideClient, absPath)
      );
    }

    if (absMoveTo) {
      return this.applyMove({
        hunk,
        absPath,
        absMoveTo,
        decided,
        originalContent,
        newContent,
        approved,
        dependencies,
        failed,
      });
    }

    const writeResult = await writeFileContent({
      filePath: absPath,
      content: newContent,
      toolCallId: dependencies.toolCallId,
      decided,
      diffFormat: FileDiffFormat.Patch,
      toolName: TOOL_LLM_ID_APPLY_PATCH,
      approved,
    });
    if (!writeResult.success) {
      return failed(
        executorError(
          writeResult.message,
          writeResult.message,
          failureKindToErrorType(writeResult.failureKind)
        )
      );
    }

    const snapshotContent =
      writeResult.oldContentBuffer ?? writeResult.oldContent;
    if (writeResult.diffFormat !== FileDiffFormat.Patch) {
      throw new MetaError('ApplyPatch requires a unified patch diff');
    }
    if (snapshotContent !== undefined) {
      void this.captureSnapshotBestEffort({
        filePath: absPath,
        content: snapshotContent,
        target: writeResult.target,
        toolCallId: dependencies.toolCallId || 'unknown',
        operation: 'apply-patch',
      });
    }

    return {
      change: {
        file_path: absPath,
        display_operation: FileOperation.Update,
        diff: writeResult.diff,
      },
    };
  }

  /**
   * Renames the source before touching content: fs.rename atomically
   * preserves mode/xattrs and the file's exact bytes (so a follow-up
   * content write restores encoding/BOM/line endings from those bytes), and
   * it handles case-only renames on case-insensitive filesystems without the
   * write-then-unlink pattern that would delete the just-written file.
   */
  private async applyMove({
    hunk,
    absPath,
    absMoveTo,
    decided,
    originalContent,
    newContent,
    approved,
    dependencies,
    failed,
  }: {
    hunk: PatchHunk;
    absPath: string;
    absMoveTo: string;
    /** The source file the hunk was computed against. */
    decided: DecidedFile & { exists: true };
    originalContent: string;
    newContent: string;
    approved?: ApprovedWrite | null;
    dependencies: CliClientToolDependencies;
    failed: FailHunk;
  }): Promise<HunkOutcome> {
    const admission = await this.admitMove({
      hunk,
      source: absPath,
      destination: absMoveTo,
      decided,
    });
    if ('llmError' in admission) {
      return failed(admission);
    }
    // Where the moved file lands, decided once: its record, its missing
    // directories, the rename and the content update all use this entry,
    // never the path again. A moved symlink still names its referent.
    const { destination } = admission;
    const moved = renamedInto(decided, destination);

    // The rename cannot be taken back by the writer's own check, so a hunk
    // whose file, destination or content already differs from its preview
    // is refused before it.
    const refusal = approvedWriteError(approved, {
      newContent,
      decided,
      moveTo: destination,
    });
    if (refusal) {
      return failed(approvalError(refusal));
    }

    // Rename destroys the source path entry, so the source preimage that
    // restores it on rewind must land first, together with the destination
    // marker that removes the moved copy; both stay pending until the rename
    // lands. A case-only rename keeps one file under both names, so there is
    // no new path to delete on rewind.
    const snapshot = await this.captureSnapshotRequired({
      filePath: absPath,
      source: decided,
      toolCallId: dependencies.toolCallId,
      createsPath: destination.exists ? undefined : destination.entry,
    });
    if ('error' in snapshot) {
      return failed(
        executorError(
          `Cannot move ${hunk.filePath}: failed to record a recovery snapshot (${snapshot.error})`,
          'Failed to record a recovery snapshot before moving',
          ToolExecutionErrorType.ToolInternalError
        )
      );
    }

    const destinationChanged = () =>
      failed(
        executorError(
          `Failed to move ${hunk.filePath} to ${hunk.moveTo}: the destination changed while the move was being recorded`,
          'Failed to move file',
          ToolExecutionErrorType.ToolInternalError
        )
      );
    // Resolves to the source's look from before the rename once the rename
    // has landed, so a later replacement is not the baseline; the source
    // untrack is ordered at that look. Every other way out moved nothing.
    const rename = async (): Promise<FileObservation | HunkOutcome> => {
      try {
        if (
          !destination.exists &&
          (await createMissingDirectories(destination))
        ) {
          return destinationChanged();
        }
        // The capture took time: admit again against the disk as it is now.
        // Nothing portable makes this check and the rename one step, so the
        // rename call itself is the window that remains.
        const readmission = await this.admitMove({
          hunk,
          source: absPath,
          destination: absMoveTo,
          decided,
        });
        if ('llmError' in readmission) {
          return failed(readmission);
        }
        // The pending record was shaped by the destination decided above;
        // one that leads elsewhere now, or became the source's own entry
        // meanwhile, would leave that record undoing another file.
        if (
          readmission.destination.entry !== destination.entry ||
          readmission.destination.exists !== destination.exists
        ) {
          return destinationChanged();
        }
        const look = await observeStat(absPath);
        await fs.rename(decided.entry, destination.entry);
        return look;
      } catch (error) {
        // ENOENT may be the source gone or only the destination's parent;
        // one more look settles which, untracking the source only if it is
        // gone.
        if (getErrorCode(error) === 'ENOENT') {
          await observeStat(absPath).catch(() => undefined);
        }
        return failed(
          executorError(
            `Failed to move ${hunk.filePath} to ${hunk.moveTo}: ${getNameAndMessage(error)}`,
            'Failed to move file',
            ToolExecutionErrorType.ToolInternalError
          )
        );
      }
    };
    const renamed = await rename();
    const landed = !('change' in renamed);
    const recovery = await snapshot.settle(landed);
    if (!landed) return renamed;
    const { mtime, observedAt } = renamed;
    transferTrackedFileState(absPath, absMoveTo, observedAt);
    await getFileTimestampTracker().trackFileWrite(
      absMoveTo,
      dependencies.toolCallId || 'unknown',
      'edit',
      { mtime, observedAt: getFileTimestampTracker().mark() }
    );

    let diff = getDiff({ originalContent, editedContent: originalContent });
    if (newContent !== originalContent) {
      const writeResult = await writeFileContent({
        filePath: absMoveTo,
        content: newContent,
        toolCallId: dependencies.toolCallId,
        // The approval was checked before the rename, against the path the
        // preview resolved; the moved file now has a real path of its own.
        decided: moved,
        diffFormat: FileDiffFormat.Patch,
        toolName: TOOL_LLM_ID_APPLY_PATCH,
      });
      if (!writeResult.success) {
        // The rename stands, so its recovery outcome rides with this entry.
        return failed(
          executorError(
            `Moved ${hunk.filePath} to ${hunk.moveTo} but failed to update its content: ${writeResult.message}`,
            `Moved the file but failed to update its content: ${writeResult.message}`,
            failureKindToErrorType(writeResult.failureKind)
          ),
          recovery
        );
      }
      if (writeResult.diffFormat !== FileDiffFormat.Patch) {
        throw new MetaError('ApplyPatch requires a unified patch diff');
      }
      diff = writeResult.diff;
    }

    return {
      change: {
        file_path: absPath,
        display_operation: FileOperation.Update,
        moved_to: absMoveTo,
        diff,
        ...recovery,
      },
    };
  }

  /**
   * Admits the move against the disk as it is now: the destination must be
   * absent or the source's own entry and creatable, and the source must
   * still lead to the file the hunk was computed against and hold its bytes.
   * Resolves to where the destination leads (see Destination).
   * Only ENOENT on the destination means absent; a source that is gone, or
   * any other lookup failure, refuses, since identity cannot be established
   * without both entries.
   */
  private async admitMove({
    hunk,
    source,
    destination,
    decided,
  }: {
    hunk: PatchHunk;
    /** The source and destination as the executor resolved them. */
    source: string;
    destination: string;
    /** The source file the hunk was computed against. */
    decided: DecidedFile;
  }): Promise<{ destination: Destination } | ExecutorError> {
    try {
      // lstat: a symlink must name its own entry, not its referent.
      const statEntry = (target: string) => fs.lstat(target, { bigint: true });
      const [sourceStat, destinationStat] = await Promise.all([
        observeFile(source, statEntry),
        observeFile(destination, statEntry).catch((error: unknown) => {
          if (getErrorCode(error) !== 'ENOENT') throw error;
          return undefined;
        }),
      ]);
      // One inode is the source's own entry (case-only rename, or two paths
      // to one entry) when it has no other link or both paths name it in one
      // directory; otherwise it is another hard link the rename would keep.
      const destinationIsSameFile =
        destinationStat !== undefined &&
        sourceStat.ino === destinationStat.ino &&
        sourceStat.dev === destinationStat.dev &&
        (sourceStat.nlink === 1n ||
          (path.basename(source) === path.basename(destination) &&
            (await Promise.all(
              [source, destination].map((p) => fs.realpath(path.dirname(p)))
            ).then(
              ([from, to]) => from === to,
              () => false
            ))));
      if (destinationStat !== undefined && !destinationIsSameFile) {
        return executorError(
          `Move destination already exists: ${hunk.moveTo}. Delete it first (earlier in the same patch works) if it should be replaced.`,
          'Move destination already exists'
        );
      }

      const destinationValidation = await validateFileForCreate(destination);
      if (!destinationValidation.success) {
        return executorError(
          destinationValidation.message,
          destinationValidation.message
        );
      }

      // Pin the source to the file and bytes the hunk was computed against;
      // the rename moves whatever is on disk by then.
      if (await decidedFileMismatch(source, decided)) {
        return executorError(
          `Error: File "${hunk.filePath}" changed on disk since it was read. Please read it again before moving.`,
          'File changed on disk since it was read',
          ToolExecutionErrorType.ToolInternalError
        );
      }
      return { destination: await peekDestination(destination) };
    } catch (error) {
      return executorError(
        `Failed to move ${hunk.filePath} to ${hunk.moveTo}: ${getNameAndMessage(error)}`,
        'Failed to move file',
        ToolExecutionErrorType.ToolInternalError
      );
    }
  }

  /**
   * Fetches post-edit diagnostics concurrently for every touched file
   * (deduped to each path's final state) and attaches per-file reminders.
   */
  private async attachDiagnostics(
    outcomes: HunkOutcome[],
    diagnosticsBefore: Map<string, IdeDiagnostic[]>,
    dependencies: CliClientToolDependencies
  ): Promise<void> {
    const lastChangeByFinalPath = new Map<string, ApplyPatchFileChange>();
    for (const outcome of outcomes) {
      if (outcome.failure || outcome.change.display_operation === 'delete') {
        continue;
      }
      lastChangeByFinalPath.set(
        outcome.change.moved_to ?? outcome.change.file_path,
        outcome.change
      );
    }

    await Promise.all(
      Array.from(lastChangeByFinalPath, async ([finalPath, change]) => {
        const diagnosticsAfter = await fetchDiagnostics(
          dependencies.ideClient,
          finalPath,
          1, // maxRetries
          500 // delayMs
        );
        const newDiagnostics = compareDiagnostics(
          diagnosticsBefore.get(change.file_path) ?? [],
          diagnosticsAfter
        );
        const systemReminder = formatDiagnosticsForSystemReminder(
          newDiagnostics,
          finalPath
        );
        if (systemReminder) {
          change.systemReminder = [change.systemReminder, systemReminder]
            .filter(Boolean)
            .join('\n\n');
        }
      })
    );
  }

  /** Best-effort rewind snapshot for recoverable operations; failures are logged, never fatal. */
  private async captureSnapshotBestEffort(
    change: ToolFileChange
  ): Promise<void> {
    try {
      await getFileSnapshotService().captureToolFileChange(change);
    } catch (error) {
      logWarn('[Tool] Failed to capture rewind snapshot', { cause: error });
    }
  }

  /**
   * Awaited rewind snapshot for destructive operations (delete, move),
   * recorded pending with the creation of `createsPath` when the mutation
   * produces that file, and settled once by whether the mutation landed:
   * rewind offers it only once it has, and one that definitely has not
   * leaves no creation to withhold later changes there. The source's bytes
   * are put back at the entry the mutation removes, a symlink's own entry
   * rather than the file it names. Returns the failure message so the caller
   * can refuse the mutation rather than destroy data it cannot restore. A
   * commit that fails or finds the record withheld leaves the landed change
   * outside rewind's reach, which the returned reminder tells the model,
   * with the reason; a cancellation that fails keeps the creation withheld.
   */
  private async captureSnapshotRequired({
    filePath,
    source,
    toolCallId,
    createsPath,
  }: {
    filePath: string;
    /** The file the mutation was decided against, restored on rewind. */
    source: DecidedFile & { exists: true };
    toolCallId: string | undefined;
    /** The file the mutation creates, deleted on rewind; absent for a delete or a case-only rename. */
    createsPath?: string;
  }): Promise<
    | { error: string }
    | {
        settle: (
          landed: boolean
        ) => Promise<Pick<ApplyPatchFileChange, 'systemReminder'>>;
      }
  > {
    const service = getFileSnapshotService();
    const capture = await service
      .captureToolFileChange({
        filePath,
        content: source.bytes,
        target: source.entry,
        toolCallId: toolCallId || 'unknown',
        operation: 'apply-patch',
        pending: { createsPath },
      })
      .catch((error: unknown) => ({ error: getNameAndMessage(error) }));
    if (capture && 'error' in capture) return capture;
    return {
      settle: async (landed) => {
        if (!capture) return {};
        if (!landed) {
          await service
            .cancelToolFileChange(capture)
            .catch((error: unknown) => {
              logWarn('[Tool] Failed to cancel rewind snapshot', {
                cause: error,
              });
            });
          return {};
        }
        const outcome = await service
          .commitToolFileChange(capture)
          .catch((error: unknown) => {
            logWarn('[Tool] Failed to commit rewind snapshot', {
              cause: error,
            });
            return undefined;
          });
        if (outcome?.offered) return {};
        const why = outcome
          ? RECOVERY_WITHHELD[outcome.withheld]
          : 'could not be written';
        return {
          systemReminder: `<system-reminder>\nRewind cannot restore ${filePath}: its recovery record ${why}.\n</system-reminder>`,
        };
      },
    };
  }
}
