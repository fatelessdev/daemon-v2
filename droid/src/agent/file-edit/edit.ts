import {
  validateChange,
  applyChangeByOffset,
  preserveNewlineEnding,
} from '@factory/droid-core/tools/utils/file-tools-utils';
import { FileEditChange } from '@factory/droid-core/tools/utils/types';
import { TOOL_LLM_ID_EDIT } from '@factory/droid-sdk-core/protocol/tools';
import { MetaError } from '@factory/logging';
import { scrubSecrets } from '@factory/utils/secretScrubber';

import { FileDiffFormat, FileEditFailureKind } from '@/agent/file-edit/enums';
import type { EditFileWithDiffResult } from '@/agent/file-edit/types';
import {
  validateFileForEdit,
  readFileWithMetadata,
  writeFileContent,
} from '@/agent/file-edit/utils';

type PreparedEdit =
  | { success: false; message: string; oldContent?: string }
  | {
      success: true;
      file: Awaited<ReturnType<typeof readFileWithMetadata>>;
      oldContent: string;
      newContent: string;
      changesApplied: number;
    };

/**
 * Computes the exact content an Edit would write, without writing it. The
 * confirmation prompt shows this so that what the user approves is what
 * {@link editFileWithDiff} then writes.
 */
export async function prepareEdit(params: {
  filePath: string;
  oldStr: string;
  newStr: string;
  changeAll?: boolean;
}): Promise<PreparedEdit> {
  const { filePath, oldStr, newStr, changeAll = false } = params;

  const file = await readFileWithMetadata(filePath);
  if (file.error) {
    return { success: false, message: file.error };
  }

  const oldContent = file.content!;
  const change: FileEditChange = {
    old_str: oldStr,
    new_str: newStr,
    change_all: changeAll,
  };

  // The model's view of the file is filtered through scrubSecrets, so
  // oldStr may contain `*` runs that aren't on disk. Match against the
  // scrubbed view; splice into the original.
  const matchingContent = scrubSecrets(oldContent);

  const validation = validateChange(matchingContent, change);
  if (!validation.success) {
    return { success: false, message: validation.message, oldContent };
  }

  const newContent = applyChangeByOffset(oldContent, matchingContent, change);

  return {
    success: true,
    file,
    oldContent,
    newContent: preserveNewlineEnding(oldContent, newContent),
    changesApplied: validation.changesApplied!,
  };
}

export async function editFileWithDiff(params: {
  filePath: string;
  oldStr: string;
  newStr: string;
  changeAll?: boolean;
  toolCallId?: string;
  /**
   * Optional post-apply validator. Runs against the fully-applied new file
   * content BEFORE it's written to disk. If it returns `{ ok: false }`, the
   * edit is aborted, the original file on disk is left untouched, and
   * `message` is the caller-supplied `llmError` so the surrounding tool
   * executor can forward an actionable error to the LLM.
   */
  validateContent?: (content: string) => { ok: boolean; llmError?: string };
}): Promise<EditFileWithDiffResult> {
  const { filePath, oldStr, newStr, changeAll, toolCallId, validateContent } =
    params;

  try {
    // Validate file for editing (includes external change detection)
    const validation = await validateFileForEdit(filePath, toolCallId);
    if (!validation.success) {
      return {
        success: false,
        message: validation.message,
        filePath,
      };
    }

    const prepared = await prepareEdit({ filePath, oldStr, newStr, changeAll });
    if (!prepared.success) {
      return { ...prepared, filePath };
    }

    const { file, oldContent, newContent, changesApplied } = prepared;

    // Post-apply validation hook: used by tool executors to block writes
    // that would corrupt a structured on-disk artifact (e.g. mission
    // features.json). Runs against the fully-applied content, so the
    // original file stays untouched if validation fails. Tag the failure
    // with `failureKind: 'validation'` so callers can classify this as an
    // LLM-fixable `InvalidParameterLLMError` rather than a `ToolInternalError`.
    if (validateContent) {
      const postApplyValidation = validateContent(newContent);
      if (!postApplyValidation.ok) {
        return {
          success: false,
          message:
            postApplyValidation.llmError ??
            'Edit aborted: post-apply validation failed.',
          oldContent,
          newContent,
          filePath,
          failureKind: FileEditFailureKind.Validation,
        };
      }
    }

    // Write the file with toolCallId for timestamp tracking.
    // Pass encoding metadata so the original encoding, line endings,
    // and BOM are preserved on disk. Pin the bytes we read so the write
    // aborts if the file changed on disk in the meantime (TOCTOU guard).
    const writeResult = await writeFileContent({
      filePath,
      content: newContent,
      toolCallId,
      encoding: file.encoding,
      legacyEncoding: file.legacyEncoding,
      lineEndings: file.lineEndings,
      hadBOM: file.hadBOM,
      expectedOldContentBuffer: file.rawBuffer,
      toolName: TOOL_LLM_ID_EDIT,
    });
    if (!writeResult.success) {
      return {
        success: false,
        message: writeResult.message,
        oldContent,
        newContent,
        filePath,
        failureKind: writeResult.failureKind,
      };
    }

    if (writeResult.diffFormat !== FileDiffFormat.Lines) {
      throw new MetaError('Edit requires a structured line diff');
    }

    const message = `${writeResult.message}\nReplaced ${changesApplied} occurrence${changesApplied > 1 ? 's' : ''} of the specified text.`;

    return {
      success: true,
      message,
      oldContent,
      oldContentBuffer: writeResult.oldContentBuffer,
      newContent,
      filePath,
      changesApplied,
      diffLines: writeResult.diffLines,
    };
  } catch (error) {
    return {
      success: false,
      message: `Error editing file: ${error instanceof Error ? error.message : 'Unknown error'}`,
      filePath,
    };
  }
}
