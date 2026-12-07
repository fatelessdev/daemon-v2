import path from 'path';

import {
  UnencodableContentError,
  decodeBufferWithMetadata,
} from '@factory/droid-core/tools/utils';
import { processApplyPatch } from '@factory/droid-core/tools/utils/apply-patch';
import { FileOperation } from '@factory/droid-core/tools/utils/enums';
import { logInfo } from '@factory/logging';
import { scrubToolOutputForSession } from '@/sandbox/hackbotAirgap';

import type { DecidedFile, Destination } from '@/agent/file-edit/types';
import {
  decodeReplaced,
  peekDestination,
  peekFileWithMetadata,
  peekMissingFile,
  plannedWrite,
  previewDecidedFiles,
  renamedInto,
  resolveAgentPath,
  withTrailingNewline,
} from '@/agent/file-edit/utils';

import type {
  ApplyPatchResult,
  PatchHunk,
} from '@factory/droid-core/tools/utils/types';
import type { ApplyPatchFileConfirmation } from '@factory/droid-sdk-core/protocol/droid';

/**
 * Computes one hunk's file result in memory. `originalContent` is required
 * for updates and deletes; creates compute from the hunk text alone. Context
 * matching runs against the same secret-scrubbed view the model saw on
 * Read/Grep/shell output, while the splice lands in the original bytes.
 */
export function computeHunk(
  hunk: PatchHunk,
  originalContent?: string
): ApplyPatchResult {
  const hasOriginal = originalContent !== undefined;
  return processApplyPatch({
    patchText: hunk.hunkText,
    fileContentRecord: hasOriginal ? { [hunk.filePath]: originalContent } : {},
    matchingContentRecord: hasOriginal
      ? { [hunk.filePath]: scrubToolOutputForSession(originalContent) }
      : undefined,
    includeDiff: false,
  });
}

/**
 * What a hunk previews against at its path: the file there, decided with its
 * bytes, and its content; or, where no file is there to read, the entry a
 * write there creates, when one is decided.
 */
type Preimage =
  | { decided: DecidedFile & { exists: true }; content: string }
  | { decided?: DecidedFile & { exists: false }; content?: undefined };

/** What a preview finds at `filePath` on disk. */
async function peekPreimage(filePath: string): Promise<Preimage> {
  const read = await peekFileWithMetadata(filePath);
  return read.decided
    ? { decided: read.decided, content: read.content! }
    : { decided: await peekMissingFile(filePath) };
}

/** A path once a hunk removes the file there, by deleting or moving it. */
function removed(decided: DecidedFile | undefined): Preimage {
  return decided
    ? {
        decided: {
          entry: decided.entry,
          target: decided.entry,
          exists: false,
          ancestor: path.dirname(decided.entry),
        },
      }
    : {};
}

/**
 * A path once a hunk's write of `content` lands in `file`: the bytes
 * ApplyPatch's `writeFileContent` plans for it (see `plannedWrite`), with
 * no options of its own. Nothing is known when the encoding kept there
 * cannot hold the content, as the write then lands nothing.
 */
async function landed(file: DecidedFile, content: string): Promise<Preimage> {
  const { bytes } = await plannedWrite(
    content,
    await decodeReplaced(file),
    !file.exists,
    {}
  );
  if (bytes instanceof UnencodableContentError) return {};
  return {
    decided: { entry: file.entry, target: file.target, exists: true, bytes },
    content: (await decodeBufferWithMetadata(bytes)).content,
  };
}

/**
 * What a hunk previewed against `before` leaves where it writes: the file it
 * read or creates, or, for a move, that file renamed into `moveTo`, written
 * only when its content changes.
 */
async function written(
  before: Preimage,
  newContent: string,
  moveTo: Destination | undefined
): Promise<Preimage> {
  if (before.content === undefined) {
    return before.decided ? landed(before.decided, newContent) : {};
  }
  if (moveTo === undefined) return landed(before.decided, newContent);
  const moved = renamedInto(before.decided, moveTo);
  return newContent === before.content
    ? { decided: moved, content: before.content }
    : landed(moved, newContent);
}

/**
 * What a confirmation shows for each hunk of a patch: the file as the
 * executor resolves it (a move-to-self is an in-place update) and, where it
 * can be computed, the content before and after. Hunks preview through an
 * in-memory view chained in patch order, as the executor applies them, so
 * each one previews against what its predecessors produced, and its
 * approval is bound to the bytes their previews write: a predecessor that
 * does not write exactly those leaves it refused. A hunk whose preview
 * cannot be computed, or whose file cannot be decided, renders with nothing
 * the executor runs, and the executor then refuses it rather than write
 * what the user never saw. Nothing here is recorded in the session:
 * the user may still decline.
 */
export async function previewPatchHunks(
  hunks: PatchHunk[]
): Promise<ApplyPatchFileConfirmation[]> {
  const files: ApplyPatchFileConfirmation[] = hunks.map((hunk) => {
    const filePath = resolveAgentPath(hunk.filePath);
    const moveTo = hunk.moveTo ? resolveAgentPath(hunk.moveTo) : undefined;
    return {
      filePath,
      fileName: path.basename(hunk.filePath),
      operation: hunk.operation,
      ...(moveTo && moveTo !== filePath ? { moveTo } : {}),
    };
  });

  const simulated = new Map<string, Preimage>();
  for (const [index, hunk] of hunks.entries()) {
    try {
      const file = files[index]!;
      const sourceKey = file.filePath;
      const isCreate = hunk.operation === FileOperation.Create;

      const before =
        simulated.get(sourceKey) ?? (await peekPreimage(sourceKey));
      if (before.decided) {
        previewDecidedFiles.set(file, { decided: before.decided });
      }
      const originalContent = before.content;
      if (originalContent === undefined && !isCreate) {
        continue;
      }

      const patchResult = computeHunk(
        hunk,
        isCreate ? undefined : originalContent
      );
      if (!patchResult.success) {
        continue;
      }
      const fileResult = patchResult.files[0]!;

      file.oldContent = originalContent ?? '';
      if (fileResult.operation === FileOperation.Delete) {
        file.newContent = '';
        simulated.set(sourceKey, removed(before.decided));
        continue;
      }
      // The writer adds the trailing newline only to a file it creates.
      const newContent =
        originalContent === undefined
          ? withTrailingNewline(fileResult.content!)
          : fileResult.content!;
      file.newContent = newContent;
      // Where a move lands is decided with it: what an earlier hunk left at
      // its destination, else what is there now.
      const moveTo = file.moveTo
        ? (simulated.get(file.moveTo)?.decided ??
          (await peekDestination(file.moveTo)))
        : undefined;
      if (moveTo) {
        previewDecidedFiles.set(file, { decided: before.decided!, moveTo });
      }
      const after = await written(before, newContent, moveTo);
      if (file.moveTo) simulated.set(sourceKey, removed(before.decided));
      simulated.set(file.moveTo ?? sourceKey, after);
    } catch (error) {
      logInfo('[Tool] Error computing the ApplyPatch confirmation preview', {
        error,
      });
    }
  }
  return files;
}
