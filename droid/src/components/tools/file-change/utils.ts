import { normalizeToLF } from '@factory/droid-core/tools/utils';
import { splitPatchHunks } from '@factory/droid-core/tools/utils/apply-patch';
import {
  ApplyPatchToolResultSchema,
  TOOL_LLM_ID_APPLY_PATCH,
  TOOL_LLM_ID_CREATE,
  TOOL_LLM_ID_EDIT,
} from '@factory/droid-sdk-core/protocol/tools';
import { toolResultDisplayText, toolResultText } from '@factory/utils/messages';
import { generateUnifiedDiff, getDiffLineStats } from '@factory/utils/text';

import {
  FailedFileChangeSchema,
  LegacyPatchResultSchema,
} from '@/components/tools/file-change/schemas';
import type {
  FileChangeDisplayInput,
  FileChangePresentation,
} from '@/components/tools/file-change/types';
import { parseToolResultForDiff } from '@/utils/parse-diff-result';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import type { DiffLine } from '@/utils/types';

import type { PatchHunk } from '@factory/droid-core/tools/utils/types';
import type { ApplyPatchFileChange } from '@factory/droid-sdk-core/protocol/tools';

interface FileChangeSource extends FileChangePresentation {
  patchDiff?: string;
  editResult?: string;
  hunk?: PatchHunk;
  approvalFile?: NonNullable<FileChangeDisplayInput['approvalFiles']>[number];
}

function parseResult(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Legacy results and tool errors can be plain text. Never log payloads.
    return undefined;
  }
}

function parsePatchDiff(diff: string): DiffLine[] {
  const lines: DiffLine[] = [];
  let oldLine = 1;
  let newLine = 1;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('@@')) {
      const match = line.match(/@@ -(\d+),?\d* \+(\d+),?\d* @@/);
      if (match) {
        oldLine = Number(match[1]);
        newLine = Number(match[2]);
      }
    } else if (line.startsWith('+')) {
      lines.push({
        type: 'added',
        content: line.slice(1),
        lineNumber: { new: newLine++ },
      });
    } else if (line.startsWith('-')) {
      lines.push({
        type: 'removed',
        content: line.slice(1),
        lineNumber: { old: oldLine++ },
      });
    } else if (line !== '') {
      lines.push({
        type: 'unchanged',
        content: line.startsWith(' ') ? line.slice(1) : line,
        lineNumber: { old: oldLine++, new: newLine++ },
      });
    }
  }
  return lines;
}

function getHunkContent(hunk: PatchHunk | undefined): string | undefined {
  return hunk?.operation === 'create'
    ? hunk.hunkText
        .split('\n')
        .filter((line) => line.startsWith('+'))
        .map((line) => line.slice(1))
        .join('\n')
    : undefined;
}

function completedFile(file: ApplyPatchFileChange): FileChangeSource {
  return {
    operation: file.display_operation,
    filePath: file.file_path,
    moveTo: file.moved_to,
    content: file.content,
    patchDiff: file.diff,
    outcome: file.error ? 'failed' : 'succeeded',
    error: file.error,
  };
}

function getPatchText(input: FileChangeDisplayInput['input']): string {
  return typeof input.input === 'string'
    ? input.input
    : typeof input.patch === 'string'
      ? input.patch
      : '';
}

export function getPatchHunks(
  input: FileChangeDisplayInput['input']
): PatchHunk[] {
  try {
    return splitPatchHunks(normalizeToLF(getPatchText(input)), {
      strict: true,
    });
  } catch {
    // Invalid structural lines make the entire patch unclassifiable.
    // The parser error includes file content, so do not log it.
    return [];
  }
}

function normalizeFileChanges({
  toolName,
  input,
  result,
  isError,
  approvalFiles,
}: FileChangeDisplayInput): FileChangeSource[] | undefined {
  if (
    toolName !== TOOL_LLM_ID_APPLY_PATCH &&
    toolName !== TOOL_LLM_ID_EDIT &&
    toolName !== TOOL_LLM_ID_CREATE
  ) {
    return undefined;
  }

  // Parsers read the payload as written; only the prose fallback is display text.
  const text = toolResultText(result);
  const parsed = parseResult(text);
  const failure = FailedFileChangeSchema.safeParse(parsed);
  const failed = isError || failure.success;
  const error = failed
    ? ((failure.success ? failure.data.error : undefined) ??
      toolResultDisplayText(result))
    : undefined;
  const outcome = failed
    ? 'failed'
    : result === undefined
      ? 'pending'
      : 'succeeded';

  if (toolName !== TOOL_LLM_ID_APPLY_PATCH) {
    return [
      {
        operation: toolName === TOOL_LLM_ID_CREATE ? 'create' : 'update',
        filePath:
          typeof input.file_path === 'string' ? input.file_path : undefined,
        content: typeof input.content === 'string' ? input.content : undefined,
        editResult: toolName === TOOL_LLM_ID_EDIT && !failed ? text : undefined,
        replaceAll: input.change_all === true || input.replace_all === true,
        outcome,
        error,
      },
    ];
  }

  if (!failed && result !== undefined) {
    const completed = ApplyPatchToolResultSchema.safeParse(parsed);
    if (completed.success) {
      return completed.data.files.map(completedFile);
    }
    const legacy = LegacyPatchResultSchema.safeParse(parsed);
    if (legacy.success) {
      return [
        completedFile({
          ...legacy.data,
          display_operation:
            legacy.data.display_operation ??
            (legacy.data.diff === undefined ? 'create' : 'update'),
        }),
      ];
    }
  }

  const hunks = getPatchHunks(input);
  if (!failed && approvalFiles?.length) {
    return approvalFiles.map((file, index) => ({
      operation:
        hunks[index]?.operation === 'create'
          ? 'unknown'
          : (hunks[index]?.operation ?? 'unknown'),
      filePath: file.filePath,
      moveTo: file.moveTo,
      outcome: 'pending',
      approvalFile: file,
    }));
  }

  // A call-level error has no trustworthy per-file outcomes. Show it once,
  // retaining a single known operation/path, rather than inventing outcomes.
  if (failed || hunks.length === 0) {
    const hunk = hunks.length === 1 ? hunks[0] : undefined;
    const first = hunks[0];
    const operation =
      first && hunks.every((entry) => entry.operation === first.operation)
        ? first.operation
        : 'unknown';
    return [
      {
        operation: operation === 'create' ? 'unknown' : operation,
        filePath: hunk?.filePath,
        fileCount: hunks.length > 1 ? hunks.length : undefined,
        moveTo: hunk?.moveTo,
        outcome: failed
          ? 'failed'
          : result === undefined
            ? 'pending'
            : 'unknown',
        error,
      },
    ];
  }

  return hunks.map((hunk) => ({
    // Add File is also the overwrite instruction. Without result/preflight
    // metadata, neither Create nor Edit is a trustworthy classification.
    operation: hunk.operation === 'create' ? 'unknown' : hunk.operation,
    filePath: hunk.filePath,
    moveTo: hunk.moveTo,
    hunk,
    outcome: result === undefined ? 'pending' : 'unknown',
  }));
}

/** Pure TUI projection. Tool identity and persisted/LLM-facing results stay intact. */
export function getFileChangePresentation(
  props: FileChangeDisplayInput
): FileChangePresentation[] | undefined {
  const sanitize = (text: string | undefined) =>
    text === undefined ? undefined : sanitizeTerminalDisplayText(text);
  let completedHunks: PatchHunk[] | undefined;
  return normalizeFileChanges(props)?.map(
    ({ patchDiff, editResult, hunk, approvalFile, ...change }, index) => {
      let content = change.content ?? getHunkContent(hunk);
      if (
        content === undefined &&
        change.operation === 'create' &&
        props.toolName === TOOL_LLM_ID_APPLY_PATCH
      ) {
        completedHunks ??= getPatchHunks(props.input);
        content = getHunkContent(completedHunks[index]);
      }
      const editDiff =
        editResult === undefined
          ? undefined
          : parseToolResultForDiff(editResult);
      const diffLines =
        approvalFile &&
        typeof approvalFile.oldContent === 'string' &&
        typeof approvalFile.newContent === 'string'
          ? generateUnifiedDiff(
              approvalFile.oldContent,
              approvalFile.newContent,
              Math.max(
                approvalFile.oldContent.split('\n').length,
                approvalFile.newContent.split('\n').length
              )
            )
          : patchDiff === undefined
            ? editDiff?.diffLines
            : parsePatchDiff(patchDiff);
      return {
        ...change,
        filePath: sanitize(change.filePath),
        moveTo: sanitize(change.moveTo),
        content: sanitize(content),
        error: sanitize(change.error),
        diffStats:
          editDiff?.diffStats ??
          (diffLines ? getDiffLineStats(diffLines) : undefined),
        diffLines: diffLines?.map((line) => ({
          ...line,
          content: sanitizeTerminalDisplayText(line.content),
        })),
      };
    }
  );
}

/**
 * Maps one normalized file operation to its TUI header; deletes and unknowns
 * use Edit. Use for per-file rows, not a whole tool invocation.
 */
export function getFileChangeLabel(
  operation: FileChangePresentation['operation']
): string {
  switch (operation) {
    case 'create':
      return 'Create';
    case 'update':
    case 'delete':
    case 'unknown':
      return 'Edit';
    default: {
      const exhaustive: never = operation;
      return exhaustive;
    }
  }
}

/** Compact surfaces share classification without interpreting patch syntax themselves. */
export function getFileChangeLabels(
  props: FileChangeDisplayInput
): string[] | undefined {
  return normalizeFileChanges(props)?.map((entry) =>
    getFileChangeLabel(entry.operation)
  );
}

/**
 * Collapses a file-tool invocation to one compact header, using Edit for mixed
 * or unknown operations. Non-file tools return undefined.
 */
export function getFileChangeToolLabel(
  props: FileChangeDisplayInput
): string | undefined {
  if (props.toolName === TOOL_LLM_ID_CREATE)
    return getFileChangeLabel('create');
  if (props.toolName === TOOL_LLM_ID_EDIT) return getFileChangeLabel('update');
  const entries = normalizeFileChanges(props);
  if (!entries) return undefined;
  const first = entries[0];
  return getFileChangeLabel(
    first && entries.every((entry) => entry.operation === first.operation)
      ? first.operation
      : 'unknown'
  );
}
