import { MessageContentBlockType } from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  ApplyPatchToolResultSchema,
  CreateToolResultSchema,
  getApplyPatchFileOutcomes,
  getFilePathIdentity,
  splitApplyPatchHunks,
} from '@factory/droid-sdk-core/protocol/tools';
import { logWarn } from '@factory/logging';

import { getErrorKind } from '../errors';
import { isPendingToolResultMarker } from './contentBlocks';

import type { ToolResultFilePaths } from './types';
import type {
  FactoryDroidMessage,
  ToolResultBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import type {
  ApplyPatchFileChange,
  ApplyPatchFileOutcome,
  ApplyPatchToolResult,
} from '@factory/droid-sdk-core/protocol/tools';

/** A tool result paired with the tool call that produced it. */
interface ToolCallResult {
  input: unknown;
  message: FactoryDroidMessage;
  result: ToolResultBlock;
  toolName: string;
}

const FILE_EDIT_TOOL_NAMES = new Set(['Create', 'Edit', 'ApplyPatch']);

/** Returns whether a tool can change workspace file contents. */
export function isFileEditToolName(name: string | undefined): boolean {
  return name !== undefined && FILE_EDIT_TOOL_NAMES.has(name);
}

function getStringProperty(input: unknown, key: string): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Extracts the paths and tree-shape impact of a file-edit tool input. ApplyPatch
 * is parsed once so moves include both their source and destination paths.
 */
export function getFileEditToolChange(
  toolName: string | undefined,
  input: unknown
): { canChangeListing: boolean; filePaths: string[] } {
  if (!toolName || typeof input !== 'object' || input === null) {
    return {
      canChangeListing: toolName === 'Create' || toolName === 'ApplyPatch',
      filePaths: [],
    };
  }

  if (toolName === 'Create' || toolName === 'Edit') {
    const filePath = getStringProperty(input, 'file_path')?.trim();
    return {
      canChangeListing: toolName === 'Create',
      filePaths: filePath ? [filePath] : [],
    };
  }

  if (toolName === 'ApplyPatch') {
    const patchText =
      getStringProperty(input, 'patch') ?? getStringProperty(input, 'input');
    if (patchText !== undefined) {
      const hunks = splitApplyPatchHunks(patchText);
      if (hunks.length > 0) {
        return {
          canChangeListing: hunks.some(
            ({ moveTo, operation }) =>
              operation !== 'update' || moveTo !== undefined
          ),
          filePaths: hunks.flatMap(({ filePath, moveTo }) =>
            moveTo ? [filePath, moveTo] : [filePath]
          ),
        };
      }
    }

    const filePath = getStringProperty(input, 'file_path')?.trim();
    return {
      canChangeListing: true,
      filePaths: filePath ? [filePath] : [],
    };
  }

  return { canChangeListing: false, filePaths: [] };
}

/**
 * The file paths a tool call names in its input, as the tool received them
 * (absolute or relative to the session working directory): the file a Read
 * reads, or the files a file-edit tool writes.
 */
export function getToolInputFilePaths(
  toolName: string | undefined,
  input: unknown
): string[] {
  if (toolName === 'Read') {
    const filePath = getStringProperty(input, 'file_path')?.trim();
    return filePath ? [filePath] : [];
  }
  return getFileEditToolChange(toolName, input).filePaths;
}

/**
 * Visits, in transcript order, every tool result whose tool call appears
 * earlier in `messages`. Failed and pending results are included so each
 * caller decides whether they count.
 */
export function forEachToolCallResult(
  messages: readonly FactoryDroidMessage[],
  visit: (call: ToolCallResult) => void
): void {
  const toolUses = new Map<string, { input: unknown; name: string }>();
  for (const message of messages) {
    for (const block of message.content ?? []) {
      if (block.type === MessageContentBlockType.ToolUse) {
        toolUses.set(block.id, { input: block.input, name: block.name });
        continue;
      }
      if (block.type !== MessageContentBlockType.ToolResult) continue;
      if (!block.toolUseId) continue;
      const toolUse = toolUses.get(block.toolUseId);
      if (!toolUse) continue;
      visit({
        input: toolUse.input,
        message,
        result: block,
        toolName: toolUse.name,
      });
    }
  }
}

/** Whether a tool result finished without an error. */
export function isSuccessfulToolResult(result: ToolResultBlock): boolean {
  return result.isError !== true && !isPendingToolResultMarker(result);
}

function getToolResultText(
  content: ToolResultBlock['content']
): string | undefined {
  if (typeof content === 'string') return content;
  return content
    ?.map((block) =>
      block.type === MessageContentBlockType.Text ? block.text : ''
    )
    .join('');
}

type PersistedApplyPatchRecord = Pick<
  ApplyPatchToolResult['files'][number],
  'error'
>;

/**
 * The per-file records of an ApplyPatch result as persisted, and the ones
 * this version can read: the schema drops a record whose operation it does
 * not know. Undefined when the text is not an ApplyPatch result. A text that
 * starts as JSON and does not parse is warned about only for a reader that
 * asks once per result: a row asks again each time it is drawn.
 */
function parseApplyPatchResult(
  resultText: string | undefined,
  { warnUnparsed }: { warnUnparsed: boolean }
):
  | {
      persisted: readonly PersistedApplyPatchRecord[];
      readable: ApplyPatchToolResult['files'];
    }
  | undefined {
  const trimmed = resultText?.trim();
  if (trimmed === undefined || !trimmed.startsWith('{')) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(trimmed);
  } catch (error) {
    if (warnUnparsed) {
      // Never log the raw parse error: V8 SyntaxError messages embed a
      // snippet of the payload, which is user content.
      logWarn('Failed to parse ApplyPatch result', {
        reason: getErrorKind(error),
      });
    }
    return undefined;
  }
  const parsed = ApplyPatchToolResultSchema.safeParse(json);
  if (!parsed.success) return undefined;
  // The schema keeps the list only when each dropped record failed on its
  // operation alone, so every persisted `error` holds its schema type.
  return {
    persisted: (json as { files: PersistedApplyPatchRecord[] }).files,
    readable: parsed.data.files,
  };
}

/**
 * The records to read file paths from, or undefined unless the result holds
 * every one: a dropped entry still names a file the patch touched, so a
 * filtered list is not complete provenance.
 */
function getApplyPatchResultFiles(
  toolName: string | undefined,
  result: ToolResultBlock
): ApplyPatchToolResult['files'] | undefined {
  if (toolName !== 'ApplyPatch' || result.isError) return undefined;
  const parsed = parseApplyPatchResult(getToolResultText(result.content), {
    warnUnparsed: true,
  });
  if (parsed === undefined) return undefined;
  return parsed.readable.length === parsed.persisted.length
    ? parsed.readable
    : undefined;
}

/** Whether an ApplyPatch file record is one the patch did not apply. */
export function isFailedApplyPatchFile(
  file: PersistedApplyPatchRecord
): boolean {
  return file.error !== undefined;
}

/** Whether a successful ApplyPatch result records a file the patch did not apply. */
export function hasFailedApplyPatchFile(
  content: ToolResultBlock['content']
): boolean {
  const resultText = getToolResultText(content);
  // Only a record with an `error` key marks a file failed, so a result
  // without one is not parsed: call-state classification runs on every
  // render of every call in a live edit group.
  if (resultText?.includes('"error"') !== true) return false;
  return (
    parseApplyPatchResult(resultText, { warnUnparsed: false })?.persisted.some(
      isFailedApplyPatchFile
    ) === true
  );
}

/**
 * What a tool result says about the paths its call named in its input. A
 * failed result failed on every input path. An ApplyPatch result's per-file
 * record wins over the input patch: a hunk may delete a file or move it
 * (the source is removed, a destination reached), or fail on its file while
 * sibling hunks apply. A result that does not parse, a legacy sentence or
 * one with a record this version cannot read, leaves every input path
 * reached.
 */
export function getToolResultFilePaths(
  toolName: string | undefined,
  inputFilePaths: readonly string[],
  result: ToolResultBlock
): ToolResultFilePaths {
  if (result.isError) {
    return { reached: [], failed: inputFilePaths, removed: new Map() };
  }
  const files = getApplyPatchResultFiles(toolName, result);
  if (files === undefined) {
    return { reached: inputFilePaths, failed: [], removed: new Map() };
  }
  // Hunks apply in order, so a path a later hunk touches again ends the
  // patch the way that hunk left it.
  const reached = new Set<string>();
  const failed: string[] = [];
  const removed = new Map<string, string | undefined>();
  const reach = (filePath: string) => {
    removed.delete(filePath);
    reached.add(filePath);
  };
  const remove = (filePath: string, destination: string | undefined) => {
    reached.delete(filePath);
    removed.set(filePath, destination);
  };
  for (const file of files) {
    if (file.error !== undefined) {
      failed.push(file.file_path);
      if (file.moved_to !== undefined) failed.push(file.moved_to);
    } else if (file.display_operation === 'delete') {
      remove(file.file_path, undefined);
    } else if (file.moved_to !== undefined) {
      remove(file.file_path, file.moved_to);
      reach(file.moved_to);
    } else {
      reach(file.file_path);
    }
  }
  return { reached: [...reached], failed, removed };
}

/**
 * Paths a file-edit tool call wrote and left in place, from its input and
 * result. An ApplyPatch record goes through `getApplyPatchFileOutcomes`,
 * which also treats Windows paths that differ only in drive-letter case as
 * one file.
 */
export function getAppliedFilePaths(
  toolName: string | undefined,
  input: unknown,
  result: ToolResultBlock
): readonly string[] {
  const files = getApplyPatchResultFiles(toolName, result);
  if (files !== undefined) {
    return getApplyPatchFileOutcomes(files).flatMap(
      ({ filePath, operation }) => (operation === 'delete' ? [] : [filePath])
    );
  }
  return getToolResultFilePaths(
    toolName,
    getFileEditToolChange(toolName, input).filePaths,
    result
  ).reached;
}

/**
 * Whether a successful Create result says the call replaced a file that was
 * already there: such a result reports its diff the way an Edit does. A
 * result without that record, a legacy sentence included, reads as a new
 * file.
 */
function createReplacedFile(result: ToolResultBlock): boolean {
  const resultText = getToolResultText(result.content)?.trim();
  if (resultText === undefined || !resultText.startsWith('{')) return false;
  let json: unknown;
  try {
    json = JSON.parse(resultText);
  } catch (error) {
    // Never log the raw parse error: V8 SyntaxError messages embed a snippet
    // of the payload, which is user content.
    logWarn('Failed to parse Create result', { reason: getErrorKind(error) });
    return false;
  }
  const parsed = CreateToolResultSchema.safeParse(json);
  return parsed.success && parsed.data.diffLines !== undefined;
}

/** The file operations an ApplyPatch input asks for, in patch order. */
function getApplyPatchInputFiles(input: unknown): ApplyPatchFileChange[] {
  const patchText =
    getStringProperty(input, 'patch') ?? getStringProperty(input, 'input');
  const hunks = patchText === undefined ? [] : splitApplyPatchHunks(patchText);
  if (hunks.length > 0) {
    return hunks.map(({ filePath, moveTo, operation }) => ({
      display_operation: operation,
      file_path: filePath,
      ...(moveTo !== undefined && { moved_to: moveTo }),
    }));
  }
  const filePath = getStringProperty(input, 'file_path')?.trim();
  return filePath ? [{ display_operation: 'update', file_path: filePath }] : [];
}

/**
 * What a successful file-edit call left at each file it wrote, through
 * `getApplyPatchFileOutcomes`: a file it created, one it updated, or one it
 * removed (deleted or moved away), in the order of each file's last
 * successful write. Each path goes through `resolvePath`
 * first, so callers can make spellings of one file agree. The result wins
 * over the input: a Create or an ApplyPatch Add File that replaced an
 * existing file is an update, and a failed ApplyPatch hunk did nothing. Only
 * a result without per-file records falls back to what the input asked for.
 * A failed or pending call left nothing.
 */
export function getFileEditOutcomes(
  toolName: string | undefined,
  input: unknown,
  result: ToolResultBlock,
  resolvePath: (filePath: string) => string = (filePath) => filePath
): ApplyPatchFileOutcome[] {
  if (!isFileEditToolName(toolName) || !isSuccessfulToolResult(result)) {
    return [];
  }
  if (toolName !== 'ApplyPatch') {
    const filePath = getStringProperty(input, 'file_path')?.trim();
    if (!filePath) return [];
    return [
      {
        filePath: resolvePath(filePath),
        operation:
          toolName === 'Create' && !createReplacedFile(result)
            ? 'create'
            : 'update',
      },
    ];
  }
  const resolvedFiles = (
    getApplyPatchResultFiles(toolName, result) ?? getApplyPatchInputFiles(input)
  ).map((file) => ({
    ...file,
    file_path: resolvePath(file.file_path),
    ...(file.moved_to !== undefined && {
      moved_to: resolvePath(file.moved_to),
    }),
  }));
  // `getApplyPatchFileOutcomes` keeps a path where the patch first touched
  // it; callers read the order as recency, so sort by the last touch.
  const lastTouch = new Map<string, number>();
  for (const [index, file] of resolvedFiles.entries()) {
    if (file.error !== undefined) continue;
    lastTouch.set(getFilePathIdentity(file.file_path), index);
    if (file.moved_to !== undefined) {
      lastTouch.set(getFilePathIdentity(file.moved_to), index);
    }
  }
  const touchIndex = ({ filePath }: ApplyPatchFileOutcome) =>
    lastTouch.get(getFilePathIdentity(filePath)) ?? -1;
  return getApplyPatchFileOutcomes(resolvedFiles).sort(
    (a, b) => touchIndex(a) - touchIndex(b)
  );
}
