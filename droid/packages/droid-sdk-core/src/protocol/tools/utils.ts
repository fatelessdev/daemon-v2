import {
  APPLY_PATCH_ADD_FILE_MARKER,
  APPLY_PATCH_DELETE_FILE_MARKER,
  APPLY_PATCH_END_MARKER,
  APPLY_PATCH_MOVE_TO_MARKER,
  APPLY_PATCH_UPDATE_FILE_MARKER,
  CLAUDE_CODE_MCP_TOOL_NAME_PREFIX,
  CLAUDE_CODE_MCP_TOOL_NAME_SEPARATOR,
  DROID_COMMAND_NAMES,
  DROID_RETIRED_TOOL_NAMES,
  DROID_TOOL_NAMES,
  MCP_TOOL_NAME_SEPARATOR,
  SHARED_COPY_MARKER_MESSAGE_ID_PREFIX,
  STOP_HOOK_CONTINUATION_MESSAGE_ID_PREFIX,
} from './constants';
import { SharedCopyMarkerKind } from './enums';

import type {
  ApplyPatchFileChange,
  ApplyPatchFileHeader,
  ApplyPatchFileOutcome,
  ApplyPatchHunk,
} from './types';

type ApplyPatchDisplayOperation = ApplyPatchFileHeader['operation'];

const GENERATE_IMAGE_SAVED_PATH_PATTERN = /^Saved to: (.+)$/gm;
const WINDOWS_DRIVE_PATH_PATTERN = /^[A-Za-z]:[\\/]/;

const APPLY_PATCH_FILE_HEADERS: readonly {
  marker: string;
  operation: ApplyPatchDisplayOperation;
}[] = [
  { marker: APPLY_PATCH_ADD_FILE_MARKER, operation: 'create' },
  { marker: APPLY_PATCH_UPDATE_FILE_MARKER, operation: 'update' },
  { marker: APPLY_PATCH_DELETE_FILE_MARKER, operation: 'delete' },
];

/**
 * Parses a column-zero ApplyPatch file header for display-only consumers.
 */
export function parseApplyPatchFileHeader(
  line: string
): ApplyPatchFileHeader | undefined {
  for (const { marker, operation } of APPLY_PATCH_FILE_HEADERS) {
    if (!line.startsWith(marker)) continue;

    const path = line.slice(marker.length).trim();
    return path.length > 0 ? { operation, path } : undefined;
  }

  return undefined;
}

/**
 * Splits ApplyPatch text into lenient display hunks without validating execution semantics.
 */
export function splitApplyPatchHunks(patchText: string): ApplyPatchHunk[] {
  const hunks: ApplyPatchHunk[] = [];
  let currentHunk: ApplyPatchHunk | undefined;
  let currentRawLines: string[] = [];

  const finishCurrentHunk = () => {
    if (currentHunk !== undefined) {
      currentHunk.hunkText = currentRawLines.join('\n');
      hunks.push(currentHunk);
      currentHunk = undefined;
    }
    currentRawLines = [];
  };

  for (const line of patchText.split('\n')) {
    const header = parseApplyPatchFileHeader(line);
    if (header !== undefined) {
      finishCurrentHunk();
      currentHunk = {
        filePath: header.path,
        hunkText: '',
        lines: [],
        operation: header.operation,
      };
      currentRawLines.push(line);
      continue;
    }

    if (line === APPLY_PATCH_END_MARKER) {
      finishCurrentHunk();
      continue;
    }

    if (currentHunk === undefined) continue;

    currentRawLines.push(line);

    if (line.startsWith(APPLY_PATCH_MOVE_TO_MARKER)) {
      const moveTo = line.slice(APPLY_PATCH_MOVE_TO_MARKER.length).trim();
      if (moveTo.length > 0) {
        currentHunk.moveTo = moveTo;
      }
      continue;
    }

    currentHunk.lines.push(line);
  }

  finishCurrentHunk();
  return hunks;
}

/**
 * Extracts every column-zero ApplyPatch file path in patch order for display consumers.
 */
export function extractApplyPatchFilePaths(patchText: string): string[] {
  return splitApplyPatchHunks(patchText).map(({ filePath }) => filePath);
}

/** The tool name of the `droid` subcommand `name`: its words joined by `_`. */
export function droidCommandLlmId(name: string): string {
  // A kebab-case word (`service-accounts`) is not a valid name segment.
  return name
    .split(' ')
    .map((word) => word.replaceAll('-', '_'))
    .join('_');
}

/** Fixed, command-derived and retired names, without importing client schemas. */
export function getDroidToolNames(): readonly string[] {
  return [
    ...Object.values(DROID_TOOL_NAMES),
    ...Object.values(DROID_COMMAND_NAMES).map(droidCommandLlmId),
    ...DROID_RETIRED_TOOL_NAMES,
  ];
}

/**
 * Reads a Claude Code MCP tool name (`mcp__<server>__<tool>`): the server is
 * the text between `mcp__` and the next `__`. Undefined for any other name,
 * including one with an MCP llmId's `___`, which never has this form.
 */
export function parseClaudeCodeMcpToolName(
  name: string
): { serverName: string; toolName: string } | undefined {
  if (
    !name.startsWith(CLAUDE_CODE_MCP_TOOL_NAME_PREFIX) ||
    name.includes(MCP_TOOL_NAME_SEPARATOR)
  ) {
    return undefined;
  }
  const rest = name.slice(CLAUDE_CODE_MCP_TOOL_NAME_PREFIX.length);
  const separatorIndex = rest.indexOf(CLAUDE_CODE_MCP_TOOL_NAME_SEPARATOR);
  if (separatorIndex <= 0) return undefined;
  return {
    serverName: rest.slice(0, separatorIndex),
    toolName: rest.slice(
      separatorIndex + CLAUDE_CODE_MCP_TOOL_NAME_SEPARATOR.length
    ),
  };
}

/** Whether `filePath` is an absolute path on a Windows drive, such as `C:\out`. */
export function isWindowsDrivePath(filePath: string): boolean {
  return WINDOWS_DRIVE_PATH_PATTERN.test(filePath);
}

/**
 * The key two absolute paths share when they name the same file. Windows
 * treats `c:\` and `C:\` as one drive, so the drive letter is folded; the
 * rest keeps its case because directories can be case-sensitive.
 */
export function getFilePathIdentity(filePath: string): string {
  return isWindowsDrivePath(filePath)
    ? `${filePath.charAt(0).toUpperCase()}${filePath.slice(1)}`
    : filePath;
}

/**
 * What an ApplyPatch result left at each file it touched, in patch order, each
 * named by the path the patch last wrote it as. The patch applies its
 * operations one after another, so a later delete or move removes a file an
 * earlier one wrote, and a move writes its destination. A failed operation did
 * nothing. A file the patch created stays created through its later edits. A
 * path that held no file before the patch and none after it is left out, while
 * one that held a file before reports its removal even if the patch re-added
 * it in between.
 */
export function getApplyPatchFileOutcomes(
  files: readonly ApplyPatchFileChange[]
): ApplyPatchFileOutcome[] {
  // Keyed by path identity.
  const outcomes = new Map<string, ApplyPatchFileOutcome>();
  // Paths that held no file before the patch. An add or a move only lands on
  // a free path, so its first touch there means the path was free.
  const fresh = new Set<string>();
  // Fresh paths whose file the patch wrote from nothing, rather than moved in.
  const created = new Set<string>();
  for (const change of files) {
    if (change.error !== undefined) continue;
    const source = getFilePathIdentity(change.file_path);
    const targetPath = change.moved_to ?? change.file_path;
    const target = getFilePathIdentity(targetPath);
    if (change.display_operation === 'create' && !outcomes.has(source)) {
      fresh.add(source);
      created.add(source);
    }
    const wasCreated = created.has(source);
    if (change.display_operation === 'delete' || target !== source) {
      if (fresh.delete(source)) outcomes.delete(source);
      else
        outcomes.set(source, {
          filePath: change.file_path,
          operation: 'delete',
        });
      created.delete(source);
    }
    if (change.display_operation === 'delete') continue;
    if (target !== source && !outcomes.has(target)) fresh.add(target);
    if (wasCreated && fresh.has(target)) created.add(target);
    outcomes.set(target, {
      filePath: targetPath,
      operation: created.has(target) ? 'create' : 'update',
    });
  }
  return [...outcomes.values()];
}

/** The id of a shared copy's marker message, unique per copy. */
export function getSharedCopyMarkerMessageId(
  kind: SharedCopyMarkerKind,
  uniqueId: string
): string {
  return `${SHARED_COPY_MARKER_MESSAGE_ID_PREFIX}${kind}:${uniqueId}`;
}

/** Whether a message is the marker that ends a shared copy's history. */
export function isSharedCopyMarkerMessageId(messageId: string): boolean {
  return messageId.startsWith(SHARED_COPY_MARKER_MESSAGE_ID_PREFIX);
}

export function getStopHookContinuationMessageId(uniqueId: string): string {
  return `${STOP_HOOK_CONTINUATION_MESSAGE_ID_PREFIX}${uniqueId}`;
}

/** Whether a message is a Stop hook's continuation of the turn. */
export function isStopHookContinuationMessageId(messageId: string): boolean {
  return messageId.startsWith(STOP_HOOK_CONTINUATION_MESSAGE_ID_PREFIX);
}

/**
 * The copy kind a shared copy marker's id names, or undefined for an id that
 * is not a marker or names a kind this build does not know.
 */
export function getSharedCopyMarkerKind(
  messageId: string
): SharedCopyMarkerKind | undefined {
  if (!isSharedCopyMarkerMessageId(messageId)) return undefined;
  const kind = messageId
    .slice(SHARED_COPY_MARKER_MESSAGE_ID_PREFIX.length)
    .split(':', 1)[0];
  return Object.values(SharedCopyMarkerKind).find((value) => value === kind);
}

/**
 * The path a GenerateImage result's `Saved to:` line names. The executor
 * collapses the echoed prompt to one line, so only its own line can match at
 * a line start; the last match wins for older results whose echoed prompt
 * could still span lines.
 */
export function getGenerateImageSavedPath(
  resultText: string
): string | undefined {
  const filePath = [...resultText.matchAll(GENERATE_IMAGE_SAVED_PATH_PATTERN)]
    .at(-1)?.[1]
    ?.trim();
  return filePath || undefined;
}

/**
 * The tools an initialize enables beyond the defaults: its `enabledToolIds`
 * with the `additionalToolIds` enabled alongside them, or undefined when it
 * names neither.
 */
export function mergeAdditionalToolIds(params: {
  additionalToolIds?: string[];
  enabledToolIds?: string[];
}): string[] | undefined {
  if (
    params.additionalToolIds === undefined &&
    params.enabledToolIds === undefined
  ) {
    return undefined;
  }
  return Array.from(
    new Set([
      ...(params.enabledToolIds ?? []),
      ...(params.additionalToolIds ?? []),
    ])
  );
}
