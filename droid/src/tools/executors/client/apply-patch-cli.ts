import fs from 'fs/promises';
import path from 'path';

import { ToolExecutionErrorType } from '@factory/common/session';
import { ApplyPatchCliParams } from '@factory/droid-core/tools/definitions/cli';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { DraftToolFeedback } from '@factory/droid-core/tools/types';
import { normalizeToLF } from '@factory/droid-core/tools/utils';
import {
  PATCH_FILE_ENTRIES_PARSE_FAILURE_MESSAGE,
  processApplyPatch,
  splitPatchHunks,
} from '@factory/droid-core/tools/utils/apply-patch';
import { FileOperation } from '@factory/droid-core/tools/utils/enums';
import {
  ApplyPatchResult,
  PatchHunk,
} from '@factory/droid-core/tools/utils/types';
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
import { scrubSecrets } from '@factory/utils/secretScrubber';
import { getDiff } from '@factory/utils/text';

import { FileDiffFormat } from '@/agent/file-edit/enums';
import {
  failureKindToErrorType,
  observeFile,
  observeStat,
  readFileWithMetadata,
  transferTrackedFileState,
  untrackFile,
  validateFileForCreate,
  validateFileForEdit,
  writeFileContent,
} from '@/agent/file-edit/utils';
import type { IdeDiagnostic } from '@/hooks/types';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { getFileTimestampTracker } from '@/services/FileTimestampTracker';
import { getFileSnapshotService } from '@/services/snapshots/FileSnapshotService';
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

function resolveAbsolute(filePath: string): string {
  return path.resolve(getAgentWorkingDirectory(), filePath);
}

/**
 * Computes one hunk's file result in memory. `originalContent` is required
 * for updates and deletes; creates compute from the hunk text alone. Context
 * matching runs against the same secret-scrubbed view the model saw on
 * Read/Grep/shell output, while the splice lands in the original bytes.
 */
function computeHunk(
  hunk: PatchHunk,
  originalContent?: string
): ApplyPatchResult {
  const hasOriginal = originalContent !== undefined;
  return processApplyPatch({
    patchText: hunk.hunkText,
    fileContentRecord: hasOriginal ? { [hunk.filePath]: originalContent } : {},
    matchingContentRecord: hasOriginal
      ? { [hunk.filePath]: scrubSecrets(originalContent) }
      : undefined,
    includeDiff: false,
  });
}

/** One hunk's outcome: the persisted change entry, plus the rich error when it was not applied. */
interface HunkOutcome {
  change: ApplyPatchFileChange;
  failure?: ExecutorError;
}

interface HunkContext {
  hunk: PatchHunk;
  absPath: string;
  /** Resolved move destination; undefined for in-place operations */
  absMoveTo?: string;
  dependencies: CliClientToolDependencies;
  /** Pre-mutation diagnostics baselines, keyed by source path; first hunk touching a path wins. */
  diagnosticsBefore: Map<string, IdeDiagnostic[]>;
  failed: (failure: ExecutorError) => HunkOutcome;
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

    const patchText = normalizeToLF(parameters.input);
    let hunks: PatchHunk[];
    try {
      hunks = splitPatchHunks(patchText, { strict: true });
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
    for (const hunk of hunks) {
      outcomes.push(
        await this.applyHunk(hunk, dependencies, diagnosticsBefore)
      );
    }

    const applied = outcomes.filter((outcome) => !outcome.failure);
    const failedCount = outcomes.length - applied.length;

    if (applied.length === 0) {
      if (outcomes.length === 1) {
        yield fail(outcomes[0]!.failure!, operationType, {
          fileCount: 1,
          failedCount: 1,
        });
        return;
      }
      const toLines = (select: (failure: ExecutorError) => string): string =>
        outcomes
          .map(
            (outcome) =>
              `${outcome.change.file_path}: ${select(outcome.failure!)}`
          )
          .join('\n');
      yield fail(
        executorError(
          `Failed to apply patch to all files:\n${toLines((failure) => failure.llmError)}`,
          `Failed to apply patch to all files:\n${toLines((failure) => failure.userError)}`,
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
    dependencies: CliClientToolDependencies,
    diagnosticsBefore: Map<string, IdeDiagnostic[]>
  ): Promise<HunkOutcome> {
    const absPath = resolveAbsolute(hunk.filePath);
    const resolvedMoveTo = hunk.moveTo
      ? resolveAbsolute(hunk.moveTo)
      : undefined;
    // A move-to-self is an in-place update; taking the move path would
    // rename the file onto itself and then try to reconcile a no-op.
    const absMoveTo = resolvedMoveTo === absPath ? undefined : resolvedMoveTo;

    const changeStub: ApplyPatchFileChange = {
      file_path: absPath,
      display_operation: hunk.operation,
      ...(absMoveTo ? { moved_to: absMoveTo } : {}),
    };
    const failed = (failure: ExecutorError): HunkOutcome => ({
      change: { ...changeStub, error: failure.llmError },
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
    void this.captureSnapshotBestEffort(
      absPath,
      writeResult.wasNewFile
        ? ''
        : (writeResult.oldContentBuffer ?? writeResult.oldContent ?? ''),
      writeResult.wasNewFile ? 'create' : 'apply-patch',
      dependencies.toolCallId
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
    const preimage = readResult.rawBuffer!;

    // Deleting is unrecoverable without the snapshot, so it must land first.
    const snapshotError = await this.captureSnapshotRequired(
      absPath,
      preimage,
      'apply-patch',
      dependencies.toolCallId
    );
    if (snapshotError) {
      return failed(
        executorError(
          `Cannot delete ${hunk.filePath}: failed to record a recovery snapshot (${snapshotError})`,
          'Failed to record a recovery snapshot before deleting',
          ToolExecutionErrorType.ToolInternalError
        )
      );
    }

    // If the unlink finds the file gone, untrack at the mark taken before it.
    let observedAt: number;
    try {
      // Preimage pin: abort if the file changed since it was read, mirroring
      // the compare-before-write guard on in-place updates.
      const currentBytes = await observeFile<Buffer>(absPath, fs.readFile);
      if (!currentBytes.equals(preimage)) {
        return failed(
          executorError(
            `Error: File "${hunk.filePath}" changed on disk since it was read. Please read it again before deleting.`,
            'File changed on disk since it was read',
            ToolExecutionErrorType.ToolInternalError
          )
        );
      }
      observedAt = getFileTimestampTracker().mark();
      await observeFile(absPath, fs.unlink, observedAt);
    } catch (error) {
      return failed(
        executorError(
          getNameAndMessage(error),
          'Failed to delete file',
          ToolExecutionErrorType.ToolInternalError
        )
      );
    }
    untrackFile(absPath, observedAt);

    return {
      change: { file_path: absPath, display_operation: FileOperation.Delete },
    };
  }

  private async applyUpdateHunk({
    hunk,
    absPath,
    absMoveTo,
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
    const preimage = readResult.rawBuffer!;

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
        preimage,
        originalContent,
        newContent,
        dependencies,
        failed,
      });
    }

    const writeResult = await writeFileContent({
      filePath: absPath,
      content: newContent,
      toolCallId: dependencies.toolCallId,
      expectedOldContentBuffer: preimage,
      diffFormat: FileDiffFormat.Patch,
      toolName: TOOL_LLM_ID_APPLY_PATCH,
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
      void this.captureSnapshotBestEffort(
        absPath,
        snapshotContent,
        'apply-patch',
        dependencies.toolCallId
      );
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
    preimage,
    originalContent,
    newContent,
    dependencies,
    failed,
  }: {
    hunk: PatchHunk;
    absPath: string;
    absMoveTo: string;
    preimage: Buffer;
    originalContent: string;
    newContent: string;
    dependencies: CliClientToolDependencies;
    failed: (failure: ExecutorError) => HunkOutcome;
  }): Promise<HunkOutcome> {
    let destinationIsSameFile = false;
    try {
      // lstat: a symlink must name its own entry, not its referent.
      const statEntry = (target: string) => fs.lstat(target, { bigint: true });
      const [sourceStat, destinationStat] = await Promise.all([
        observeFile(absPath, statEntry),
        observeFile(absMoveTo, statEntry),
      ]);
      // One inode is the source's own entry (case-only rename, or two paths
      // to one entry) when it has no other link or both paths name it in one
      // directory; otherwise it is another hard link the rename would keep.
      destinationIsSameFile =
        sourceStat.ino === destinationStat.ino &&
        sourceStat.dev === destinationStat.dev &&
        (sourceStat.nlink === 1n ||
          (path.basename(absPath) === path.basename(absMoveTo) &&
            (await Promise.all(
              [absPath, absMoveTo].map((p) => fs.realpath(path.dirname(p)))
            ).then(
              ([from, to]) => from === to,
              () => false
            ))));
      if (!destinationIsSameFile) {
        return failed(
          executorError(
            `Move destination already exists: ${hunk.moveTo}. Delete it first (earlier in the same patch works) if it should be replaced.`,
            'Move destination already exists'
          )
        );
      }
    } catch {
      // Destination does not exist: the normal move case.
    }

    const destinationValidation = await validateFileForCreate(absMoveTo);
    if (!destinationValidation.success) {
      return failed(
        executorError(
          destinationValidation.message,
          destinationValidation.message
        )
      );
    }

    // Pin the source to the hunk's bytes before any recovery record claims
    // the move; the rename still moves whatever is on disk by then.
    try {
      if (!(await observeFile<Buffer>(absPath, fs.readFile)).equals(preimage)) {
        return failed(
          executorError(
            `Error: File "${hunk.filePath}" changed on disk since it was read. Please read it again before moving.`,
            'File changed on disk since it was read',
            ToolExecutionErrorType.ToolInternalError
          )
        );
      }
    } catch (error) {
      return failed(
        executorError(
          `Failed to move ${hunk.filePath} to ${hunk.moveTo}: ${getNameAndMessage(error)}`,
          'Failed to move file',
          ToolExecutionErrorType.ToolInternalError
        )
      );
    }

    // Rename destroys the source path entry, so the source preimage that
    // restores it on rewind must land first. The destination create-marker
    // is recorded only after the rename succeeds: recorded before a rename
    // that then fails, it would make a rewind delete whatever someone later
    // puts at that path.
    const snapshotError = await this.captureSnapshotRequired(
      absPath,
      preimage,
      'apply-patch',
      dependencies.toolCallId
    );
    if (snapshotError) {
      return failed(
        executorError(
          `Cannot move ${hunk.filePath}: failed to record a recovery snapshot (${snapshotError})`,
          'Failed to record a recovery snapshot before moving',
          ToolExecutionErrorType.ToolInternalError
        )
      );
    }

    // Source mtime from before the rename, so a later replacement is not the
    // baseline, published at a mark taken after the rename; the source
    // untrack is ordered at the earlier look that read that mtime.
    let mtime: Date;
    let observedAt: number;
    try {
      await fs.mkdir(path.dirname(absMoveTo), { recursive: true });
      ({ mtime, observedAt } = await observeStat(absPath));
      await fs.rename(absPath, absMoveTo);
    } catch (error) {
      // ENOENT may be the source gone or only the destination's parent; one
      // more look settles which, untracking the source only if it is gone.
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
    transferTrackedFileState(absPath, absMoveTo, observedAt);
    await getFileTimestampTracker().trackFileWrite(
      absMoveTo,
      dependencies.toolCallId || 'unknown',
      'edit',
      { mtime, observedAt: getFileTimestampTracker().mark() }
    );
    // A case-only rename keeps one file under both names, so there is no new
    // path to delete on rewind. A marker that fails to record leaves a copy
    // at the destination on rewind, which destroys nothing, so the move stands.
    if (!destinationIsSameFile) {
      await this.captureSnapshotBestEffort(
        absMoveTo,
        '',
        'create',
        dependencies.toolCallId
      );
    }

    let diff = getDiff({ originalContent, editedContent: originalContent });
    if (newContent !== originalContent) {
      const writeResult = await writeFileContent({
        filePath: absMoveTo,
        content: newContent,
        toolCallId: dependencies.toolCallId,
        // The renamed destination carries the source's exact bytes, so the
        // preimage pin still detects a concurrent edit between read and write.
        expectedOldContentBuffer: preimage,
        diffFormat: FileDiffFormat.Patch,
        toolName: TOOL_LLM_ID_APPLY_PATCH,
      });
      if (!writeResult.success) {
        return failed(
          executorError(
            `Moved ${hunk.filePath} to ${hunk.moveTo} but failed to update its content: ${writeResult.message}`,
            `Moved the file but failed to update its content: ${writeResult.message}`,
            failureKindToErrorType(writeResult.failureKind)
          )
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
      },
    };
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
          change.systemReminder = systemReminder;
        }
      })
    );
  }

  /** Best-effort rewind snapshot for recoverable operations; failures are logged, never fatal. */
  private captureSnapshotBestEffort(
    filePath: string,
    content: string | Buffer,
    operation: 'create' | 'apply-patch',
    toolCallId: string | undefined
  ): Promise<void> {
    return getFileSnapshotService()
      .captureToolFileChange({
        filePath,
        content,
        toolCallId: toolCallId || 'unknown',
        operation,
      })
      .catch((error) => {
        logWarn('[Tool] Failed to capture rewind snapshot', {
          cause: error,
        });
      });
  }

  /**
   * Awaited rewind snapshot for destructive operations (delete, move).
   * Returns the failure message so the caller can refuse the mutation rather
   * than destroy data it cannot restore.
   */
  private async captureSnapshotRequired(
    filePath: string,
    content: string | Buffer,
    operation: 'create' | 'apply-patch',
    toolCallId: string | undefined
  ): Promise<string | undefined> {
    try {
      await getFileSnapshotService().captureToolFileChange({
        filePath,
        content,
        toolCallId: toolCallId || 'unknown',
        operation,
      });
      return undefined;
    } catch (error) {
      return getNameAndMessage(error);
    }
  }
}
