import { logException, logInfo } from '@factory/logging';
import { getDiff } from '@factory/utils/text';

import { convertTextToPatch, applyPatchToFiles } from './apply-patch-core';
import {
  ADD_FILE_MARKER,
  DELETE_FILE_MARKER,
  END_OF_FILE_MARKER,
  MOVE_TO_MARKER,
  PATCH_END_MARKER,
  PATCH_START_MARKER,
  UPDATE_FILE_MARKER,
} from './constants';
import { FileOperation } from './enums';
import { PatchApplicationError, PatchDecompositionError } from './errors';
import { normalizeToLF } from './file-encoding';
import {
  ApplyPatchFileResult,
  ApplyPatchResult,
  PatchFileEntry,
  PatchHunk,
} from './types';

/**
 * Model-facing error returned when a patch contains no recognizable file
 * operation headers, teaching the retry the expected header shape.
 */
export const PATCH_FILE_ENTRIES_PARSE_FAILURE_MESSAGE = `
Failed to extract any file entries from patch.
Each file operation must start with '*** [ACTION] File: [path/to/file]' -> ACTION must be Add, Update, or Delete.
`.trim();

interface PatchDecompositionOptions {
  /**
   * Reject malformed structural-looking lines instead of tolerating partial
   * streamed input. Execution-adjacent callers must enable this; display
   * callers intentionally keep the lenient default.
   */
  strict?: boolean;
}

/**
 * Matches a structural patch marker at column zero only. A line with any
 * leading whitespace is hunk content (one leading space is the prefix of an
 * unchanged context line), never a header — this must agree with
 * `PatchTextParser.readLineWithPrefix`, which anchors markers the same way.
 */
function matchMarkerPath(line: string, marker: string): string | undefined {
  if (!line.startsWith(marker)) {
    return undefined;
  }
  const path = line.slice(marker.length).trim();
  return path.length > 0 ? path : undefined;
}

const FILE_OP_HEADER_MARKERS: ReadonlyArray<[string, FileOperation]> = [
  [UPDATE_FILE_MARKER, FileOperation.Update],
  [ADD_FILE_MARKER, FileOperation.Create],
  [DELETE_FILE_MARKER, FileOperation.Delete],
];

function matchFileOpHeader(
  line: string
): { filePath: string; operation: FileOperation } | undefined {
  for (const [marker, operation] of FILE_OP_HEADER_MARKERS) {
    const filePath = matchMarkerPath(line, marker);
    if (filePath) {
      return { filePath, operation };
    }
  }
  return undefined;
}

function isValidStructuralLine(line: string): boolean {
  return (
    line === PATCH_START_MARKER.trim() ||
    line === PATCH_END_MARKER.trim() ||
    line === END_OF_FILE_MARKER ||
    matchFileOpHeader(line) !== undefined ||
    matchMarkerPath(line, MOVE_TO_MARKER) !== undefined
  );
}

/**
 * Splits a (possibly multi-file) V4A patch into standalone single-file
 * patches, in patch order. This is the canonical decomposition of a patch:
 * execution, confirmation, TUI rendering, and sandbox pre-checks all consume
 * it so no surface can disagree about which files a patch touches. Line
 * endings are normalized here, so a CRLF patch decomposes like its LF form
 * on every surface.
 */
export function splitPatchHunks(
  patchText: string,
  options: PatchDecompositionOptions = {}
): PatchHunk[] {
  const hunks: PatchHunk[] = [];
  let current: (Omit<PatchHunk, 'hunkText'> & { lines: string[] }) | undefined;

  const finalize = (): void => {
    if (!current) {
      return;
    }
    const { lines, ...rest } = current;
    // Trailing blank lines come from the optional LF after "*** End Patch"
    // or from blank separators before the next header, never from hunk
    // content (context lines carry a ' ' prefix, added lines a '+'). Keeping
    // them would inject an empty line into the standalone re-wrap below and
    // fail Add File parsing.
    while (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }
    hunks.push({
      ...rest,
      hunkText: [
        PATCH_START_MARKER.trim(),
        ...lines,
        PATCH_END_MARKER.trim(),
      ].join('\n'),
    });
    current = undefined;
  };

  for (const line of normalizeToLF(patchText).split('\n')) {
    if (
      options.strict &&
      line.startsWith('*** ') &&
      !isValidStructuralLine(line)
    ) {
      throw new PatchDecompositionError(line);
    }

    if (
      line.startsWith(PATCH_START_MARKER.trim()) ||
      line.startsWith(PATCH_END_MARKER.trim())
    ) {
      continue;
    }

    const header = matchFileOpHeader(line);
    if (header) {
      finalize();
      current = { ...header, lines: [line] };
      continue;
    }

    if (!current) {
      continue;
    }

    // The grammar only honors a move destination directly after its update
    // header; anywhere else `*** Move to:` is hunk content.
    if (
      current.operation === FileOperation.Update &&
      current.lines.length === 1
    ) {
      const movePath = matchMarkerPath(line, MOVE_TO_MARKER);
      if (movePath) {
        current.moveTo = movePath;
      }
    }
    current.lines.push(line);
  }
  finalize();

  return hunks;
}

/**
 * Extracts every file entry (path + operation + optional move destination)
 * from a V4A patch, in patch order. Projection of {@link splitPatchHunks}
 * for callers that do not need the per-file hunk text.
 */
export function extractPatchFileEntries(
  patchText: string,
  options: PatchDecompositionOptions = {}
): Array<PatchFileEntry> {
  return splitPatchHunks(patchText, options).map(
    ({ filePath, operation, moveTo }) => ({
      filePath,
      operation,
      ...(moveTo ? { moveTo } : {}),
    })
  );
}

/**
 * Adds missing start/end patch markers (including their newlines) so the
 * parser always sees a fully delimited patch.
 */
function normalizePatchMarkers(patchText: string): string {
  let normalized = patchText;

  if (!normalized.startsWith(PATCH_START_MARKER)) {
    normalized = normalized.startsWith(PATCH_START_MARKER.trim())
      ? PATCH_START_MARKER + normalized.slice(PATCH_START_MARKER.trim().length)
      : PATCH_START_MARKER + normalized;
  }

  // The grammar's `end_patch` rule allows a trailing LF after the end
  // marker. Fold trailing newlines before checking for it, otherwise a
  // "*** End Patch\n" tail gets a second end marker appended, which injects
  // an empty line into the final hunk and fails Add File parsing.
  normalized = normalized.replace(/\n+$/, '');

  if (!normalized.endsWith(PATCH_END_MARKER)) {
    normalized = normalized.endsWith(PATCH_END_MARKER.trim())
      ? normalized.slice(0, -PATCH_END_MARKER.trim().length) + PATCH_END_MARKER
      : normalized + PATCH_END_MARKER;
  }

  return normalized;
}

interface ProcessApplyPatchParams {
  patchText: string;
  /**
   * Original contents keyed by patch path for every file the patch updates
   * or deletes.
   */
  fileContentRecord: Record<string, string>;
  /**
   * Optional record used for parsing the patch's context lines. When the
   * caller's view of the file is filtered through a length-preserving
   * transform (e.g. a secret scrubber) but the splice must land in the
   * original bytes, pass the transformed view here. Defaults to
   * `fileContentRecord`.
   */
  matchingContentRecord?: Record<string, string>;
  /**
   * Whether update results should include a unified diff. Confirmation
   * previews only need old/new content and disable this work.
   */
  includeDiff?: boolean;
}

/**
 * Parses a V4A patch and computes the resulting change for every file hunk.
 * Purely in-memory: no result is written to disk. Any parse or context
 * failure rejects the entire patch, so callers never see partial results.
 */
export function processApplyPatch({
  patchText,
  fileContentRecord,
  matchingContentRecord,
  includeDiff = true,
}: ProcessApplyPatchParams): ApplyPatchResult {
  try {
    const [parsedPatch] = convertTextToPatch(
      normalizePatchMarkers(patchText),
      matchingContentRecord ?? fileContentRecord
    );

    const commit = applyPatchToFiles(parsedPatch, fileContentRecord);
    const files: Array<ApplyPatchFileResult> = [];

    for (const [filePath, action] of Object.entries(parsedPatch.actions)) {
      switch (action.type) {
        case FileOperation.Create: {
          // Defensive guard - executors should reject create-over-existing first
          if (fileContentRecord[filePath] !== undefined) {
            throw new PatchApplicationError(
              'Cannot create file: file already exists in the content record',
              { path: filePath }
            );
          }

          const firstChunk = action.chunks[0];
          if (!firstChunk?.linesToInsert) {
            throw new PatchApplicationError('No content found for new file', {
              path: filePath,
            });
          }

          files.push({
            filePath,
            operation: FileOperation.Create,
            content: firstChunk.linesToInsert.join('\n'),
          });
          break;
        }

        case FileOperation.Update: {
          const change = commit.changes[filePath];

          // typeof check (not truthiness) so an empty string — a patch that
          // deletes every line — is treated as a valid result.
          if (
            !change ||
            change.type !== FileOperation.Update ||
            typeof change.newContent !== 'string'
          ) {
            throw new PatchApplicationError(
              'No valid changes found in patch result',
              { path: filePath }
            );
          }

          files.push({
            filePath,
            operation: FileOperation.Update,
            ...(action.moveTo ? { moveTo: action.moveTo } : {}),
            content: change.newContent,
            ...(includeDiff
              ? {
                  diff: getDiff({
                    originalContent: fileContentRecord[filePath] || '',
                    editedContent: change.newContent,
                  }),
                }
              : {}),
          });
          break;
        }

        case FileOperation.Delete:
          files.push({ filePath, operation: FileOperation.Delete });
          break;

        default:
          throw new PatchApplicationError('Unsupported patch action type', {
            type: action.type,
          });
      }
    }

    if (files.length === 0) {
      throw new PatchApplicationError('Patch contains no file hunks');
    }

    logInfo('Patch processed successfully', { fileCount: files.length });

    return { success: true, files };
  } catch (error) {
    logException(error, 'Failed to apply patch');
    return { success: false, error };
  }
}
