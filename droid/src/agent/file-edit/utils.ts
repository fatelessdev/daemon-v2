import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';

import { ToolExecutionErrorType } from '@factory/common/session';
import { applyPatchCliTool } from '@factory/droid-core/tools/definitions/cli';
import {
  FileEncoding,
  FileOperation,
  LineEnding,
  UnencodableContentError,
  decodeBufferWithMetadata,
  encodeContentWithMetadata,
} from '@factory/droid-core/tools/utils';
import { splitPatchHunks } from '@factory/droid-core/tools/utils/apply-patch';
import { FileEditResult } from '@factory/droid-core/tools/utils/types';
import {
  SandboxOperationType,
  ToolConfirmationType,
} from '@factory/droid-sdk-core/protocol/droid';
import { logWarn, MetaError } from '@factory/logging';
import { Metrics } from '@factory/logging/metrics';
import { Metric } from '@factory/logging/metrics/enums';
import { retryTransientRename } from '@factory/runtime/json-store';
import {
  getErrorCode,
  isUnsupportedDirectoryFsyncErrno,
} from '@factory/utils/errors/errorCode';
import {
  countUnifiedDiffLines,
  getDiff,
  getDiffLineStats,
} from '@factory/utils/text';

import {
  AtomicWriteRefusal,
  FileDiffFormat,
  FileEditFailureKind,
} from '@/agent/file-edit/enums';
import type {
  ApprovedWrite,
  DecidedFile,
  Destination,
  FileReadWithMetadata,
  FileWriteDiff,
  FileWriteResult,
  WriteFileContentParams,
} from '@/agent/file-edit/types';
import {
  getAgentScopedService,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { getFileTimestampTracker } from '@/services/FileTimestampTracker';
import { getSandboxService } from '@/services/SandboxService';
import type { FileObservation } from '@/services/types';
import { CustomerMetrics } from '@/telemetry/customer/CustomerMetrics';
import { getCustomerTelemetrySessionId } from '@/telemetry/customer/CustomerTelemetryContext';
import { AttributeName, MetricName } from '@/telemetry/customer/enums';
import { recordSessionGitBranch } from '@/tools/executors/client/trackGitOperations';
import type { ShownToolConfirmation } from '@/tools/types';
import { generateUnifiedDiff } from '@/utils/diff-utils';

import type { FileReadMetadata } from '@factory/droid-core/tools/utils/types';
import type { ApplyPatchFileConfirmation } from '@factory/droid-sdk-core/protocol/droid';
import type { DiffLineStats } from '@factory/utils/text';
import type { Stats } from 'fs';

// macOS screenshots: replace space before AM/PM with non-breaking space
export function normalizeMacScreenshotPath(filePath: string): string {
  return filePath.replace(' PM', '\u202FPM').replace(' AM', '\u202FAM');
}

/**
 * Maps a file-edit `failureKind` to the tool-execution error type so the Edit,
 * Create, and ApplyPatch client executors share one mapping that cannot drift.
 */
export function failureKindToErrorType(
  failureKind: FileEditFailureKind | undefined
): ToolExecutionErrorType {
  return failureKind === FileEditFailureKind.Validation ||
    failureKind === FileEditFailureKind.Encoding ||
    failureKind === FileEditFailureKind.Approval
    ? ToolExecutionErrorType.InvalidParameterLLMError
    : ToolExecutionErrorType.ToolInternalError;
}

const fileEditStateDescriptor = createAgentServiceDescriptor({
  name: 'FileEditState',
  lifecycle: 'agent',
  create: () => ({
    readFiles: new Set<string>(),
    createdFiles: new Set<string>(),
  }),
});
const processFileEditState = fileEditStateDescriptor.create();

function getFileEditState() {
  return getAgentScopedService(fileEditStateDescriptor) ?? processFileEditState;
}

type FileGroundTruthKind = 'missing' | 'file' | 'directory';

type FileGroundTruth = {
  absolutePath: string;
  kind: FileGroundTruthKind;
  wasRead: boolean;
  wasCreated: boolean;
  observed?: FileObservation;
};

/**
 * The one way a tool path names a file: a confirmation previews, and an
 * executor writes, `resolveAgentPath(input)`, so the two agree on which
 * file an approval is for.
 */
export function resolveAgentPath(filePath: string): string {
  return path.resolve(getAgentWorkingDirectory(), filePath);
}

/**
 * Drops read/created tracking and the baseline for a file removed from disk,
 * so stale state can't vouch for a later file at the same path. A no-op when
 * the tracker knows of a later look.
 */
export function untrackFile(filePath: string, observedAt: number): void {
  const absolutePath = path.resolve(getAgentWorkingDirectory(), filePath);
  if (!getFileTimestampTracker().untrackFile(absolutePath, observedAt)) return;
  const { readFiles, createdFiles } = getFileEditState();
  readFiles.delete(absolutePath);
  createdFiles.delete(absolutePath);
}

/**
 * Runs `look`, one filesystem call on `filePath`, untracking the file against
 * the mark taken before the call if it finds the file missing; rethrows.
 */
export async function observeFile<T>(
  filePath: string,
  look: (target: string) => Promise<T>,
  observedAt = getFileTimestampTracker().mark()
): Promise<T> {
  try {
    return await look(filePath);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      untrackFile(filePath, observedAt);
    }
    throw error;
  }
}

/** Stats `filePath` as one look, paired with the mark taken before it. */
export async function observeStat(
  filePath: string
): Promise<Stats & FileObservation> {
  const at = getFileTimestampTracker().mark();
  const stats = await observeFile<Stats>(filePath, fs.stat, at);
  return Object.assign(stats, { observedAt: at });
}

/**
 * Marks a file as read and, given a tool call, records its observation as the
 * tracker baseline; a path a later look left untracked is not marked read.
 */
export async function trackReadFile(
  filePath: string,
  toolCallId?: string,
  observed?: FileObservation
): Promise<boolean> {
  const absolutePath = path.resolve(getAgentWorkingDirectory(), filePath);
  const tracker = getFileTimestampTracker();
  if (toolCallId) {
    await tracker.trackFileRead(absolutePath, toolCallId, observed);
    if (!tracker.getTrackedTimestamp(absolutePath)) return false;
  }
  const { readFiles } = getFileEditState();
  readFiles.add(absolutePath);

  // Customer telemetry: Track file read
  const fileExtension = path.extname(absolutePath);
  CustomerMetrics.addToCounter(MetricName.CODE_FILES_READ, 1, {
    [AttributeName.FILE_EXTENSION]: fileExtension,
  });
  return true;
}

/**
 * Moves read/created tracking from a renamed file's old path to its
 * new one, so a moved file stays editable in the same session without an
 * intervening Read, unless a look at the old path came after `observedAt`.
 */
export function transferTrackedFileState(
  fromPath: string,
  toPath: string,
  observedAt: number
): void {
  const absoluteFrom = path.resolve(getAgentWorkingDirectory(), fromPath);
  const absoluteTo = path.resolve(getAgentWorkingDirectory(), toPath);
  if (!getFileTimestampTracker().untrackFile(absoluteFrom, observedAt)) return;
  const { readFiles, createdFiles } = getFileEditState();
  if (readFiles.delete(absoluteFrom)) {
    readFiles.add(absoluteTo);
  }
  if (createdFiles.delete(absoluteFrom)) {
    createdFiles.add(absoluteTo);
  }
}

function trackCreatedFile(filePath: string, toolCallId?: string): void {
  const absolutePath = path.resolve(getAgentWorkingDirectory(), filePath);
  // Given a tool call, the write was just tracked; a path left untracked was
  // found gone by a later look, so the file there now is not this creation.
  const tracker = getFileTimestampTracker();
  if (toolCallId && !tracker.getTrackedTimestamp(absolutePath)) return;
  const { createdFiles } = getFileEditState();
  createdFiles.add(absolutePath);
}

function hasFileBeenRead(filePath: string): boolean {
  const absolutePath = path.resolve(getAgentWorkingDirectory(), filePath);
  const { readFiles } = getFileEditState();
  return readFiles.has(absolutePath);
}

function hasFileBeenCreated(filePath: string): boolean {
  const absolutePath = path.resolve(getAgentWorkingDirectory(), filePath);
  const { createdFiles } = getFileEditState();
  return createdFiles.has(absolutePath);
}

/**
 * What is at a path and what the session recorded about it. `stat` is the
 * one look taken: `observeStat` pairs it with a tracker mark and untracks a
 * file it finds gone; plain `fs.stat` records nothing.
 */
async function observeFileGroundTruth(
  filePath: string,
  stat: (target: string) => Promise<Stats | (Stats & FileObservation)>
): Promise<FileGroundTruth> {
  const absolutePath = path.resolve(getAgentWorkingDirectory(), filePath);
  const wasRead = hasFileBeenRead(absolutePath);
  const wasCreated = hasFileBeenCreated(absolutePath);

  try {
    const stats = await stat(absolutePath);
    return {
      absolutePath,
      kind: stats.isDirectory() ? 'directory' : 'file',
      wasRead,
      wasCreated,
      ...('observedAt' in stats ? { observed: stats } : {}),
    };
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return {
        absolutePath,
        kind: 'missing',
        wasRead,
        wasCreated,
      };
    }

    throw error;
  }
}

/**
 * `observeFileGroundTruth` for a caller about to act on the file: its look
 * untracks a tracked file that is gone from disk, so stale session state
 * can't vouch for a later file recreated at the same path. A caller that
 * only shows the file (a confirmation the user may decline) peeks instead,
 * so that whatever it finds is still tracked for the action it previews.
 */
export function resolveFileGroundTruth(
  filePath: string
): Promise<FileGroundTruth> {
  return observeFileGroundTruth(filePath, observeStat);
}

export async function validateFileForCreate(
  filePath: string
): Promise<FileEditResult> {
  if (!filePath || typeof filePath !== 'string') {
    return {
      success: false,
      message: `Error creating file: Invalid file path provided (received: ${typeof filePath})`,
    };
  }

  const fileGroundTruth = await resolveFileGroundTruth(filePath);

  if (fileGroundTruth.kind === 'directory') {
    return {
      success: false,
      message: `Error: Cannot create file at "${filePath}" because a directory already exists there.`,
    };
  }

  // Both 'missing' and 'file' are acceptable: Create overwrites existing files.
  return { success: true, message: fileGroundTruth.absolutePath };
}

/** The refusal for an edit to a file that changed since it was last read. */
export function modifiedSinceReadError(filePath: string): string {
  return `Error: File "${filePath}" has been modified externally since it was last read. Please use the Read tool to get the latest version before editing.`;
}

/**
 * Checks that `filePath` is a file the session may edit. A regular file
 * changed on disk since it was last read is refused with `changedSinceRead`,
 * for a caller that can decide from its current content whether the edit
 * still applies; a caller that ignores the tag refuses.
 */
export async function validateFileForEdit(
  filePath: string,
  toolCallId?: string
): Promise<FileEditResult & { changedSinceRead?: true }> {
  if (!filePath || typeof filePath !== 'string') {
    return {
      success: false,
      message: `Error editing file: Invalid file path provided (received: ${typeof filePath})`,
    };
  }

  const fileGroundTruth = await resolveFileGroundTruth(filePath);

  if (fileGroundTruth.kind === 'directory') {
    return {
      success: false,
      message: `Error: Path "${filePath}" is a directory and cannot be edited.`,
    };
  }

  if (fileGroundTruth.kind === 'missing') {
    if (fileGroundTruth.wasRead || fileGroundTruth.wasCreated) {
      return {
        success: false,
        message: `Error: File "${filePath}" does not exist.`,
      };
    }

    return {
      success: false,
      message: `Error: Cannot edit file that has not been read first. Please use the Read tool on "${filePath}" before attempting to edit it.`,
    };
  }

  // No baseline this session: taken as read now. A tracked file is held to
  // its baseline even without read/created bookkeeping (dropped mid-move).
  const tracker = getFileTimestampTracker();
  if (
    !fileGroundTruth.wasRead &&
    !fileGroundTruth.wasCreated &&
    !tracker.getTrackedTimestamp(fileGroundTruth.absolutePath)
  ) {
    await trackReadFile(
      fileGroundTruth.absolutePath,
      toolCallId,
      fileGroundTruth.observed
    );
    return { success: true, message: fileGroundTruth.absolutePath };
  }

  // Check if the file has been modified externally since last access
  const hasChanged = await tracker.hasFileChangedExternally(
    fileGroundTruth.absolutePath
  );
  if (hasChanged) {
    // Recovering means reading the file: a path replaced by a FIFO or a
    // device could block that read, so only a regular file is tagged.
    const isRegularFile = await fs.stat(fileGroundTruth.absolutePath).then(
      (stats) => stats.isFile(),
      () => false
    );
    return {
      success: false,
      message: modifiedSinceReadError(filePath),
      ...(isRegularFile && { changedSinceRead: true }),
    };
  }

  return { success: true, message: fileGroundTruth.absolutePath };
}

/**
 * Where `filePath` leads now (see {@link Destination}). Only ENOENT means no
 * file is there; any other failure leaves the destination unknown and is
 * thrown. A caller about to act records the look, untracking a file it
 * finds gone; a preview's look records nothing.
 */
async function destinationAt(
  filePath: string,
  record: boolean
): Promise<Destination> {
  const parent = path.dirname(filePath);
  let target: string;
  try {
    target = await (record
      ? observeFile<string>(filePath, fs.realpath)
      : fs.realpath(filePath));
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT' || parent === filePath) throw error;
    const above = await destinationAt(parent, false);
    const entry = path.join(above.target, path.basename(filePath));
    return {
      entry,
      target: entry,
      exists: false,
      ancestor: above.exists ? above.target : above.ancestor,
    };
  }
  const entry =
    parent === filePath
      ? target
      : path.join(await fs.realpath(parent), path.basename(filePath));
  return { entry, target, exists: true };
}

/** `destinationAt` for a confirmation preview, whose look records nothing. */
export function peekDestination(filePath: string): Promise<Destination> {
  return destinationAt(filePath, false);
}
/**
 * The paths a file-mutation call writes: an ApplyPatch's sources and move
 * destinations, otherwise its `file_path`. None for an input this cannot
 * parse, which the ApplyPatch executor parses as strictly and refuses.
 */
export function fileWriteTargets(
  toolId: string,
  input: Record<string, unknown>
): string[] {
  if (toolId !== applyPatchCliTool.id) {
    return typeof input.file_path === 'string' && input.file_path
      ? [input.file_path]
      : [];
  }
  if (typeof input.input !== 'string') return [];
  try {
    return splitPatchHunks(input.input, { strict: true }).flatMap(
      ({ filePath, moveTo }) => (moveTo ? [filePath, moveTo] : [filePath])
    );
  } catch {
    return [];
  }
}

/**
 * The entry a write to `filePath` creates, for a preview that found no file
 * there to read. Undefined when something is there after all, a directory or
 * a file it could not read: a preview decides no file there, so it
 * authorizes no write.
 */
export async function peekMissingFile(
  filePath: string
): Promise<(DecidedFile & { exists: false }) | undefined> {
  const destination = await peekDestination(filePath);
  return destination.exists ? undefined : destination;
}

/**
 * The file `source` is once renamed into `destination`: the entry it was
 * renamed into, leading to that entry itself or, for a moved symlink, still
 * to the file it named, with the same bytes.
 */
export function renamedInto(
  source: DecidedFile & { exists: true },
  destination: Destination
): DecidedFile & { exists: true } {
  return {
    entry: destination.entry,
    target: source.target === source.entry ? destination.entry : source.target,
    exists: true,
    bytes: source.bytes,
  };
}

async function readFileWithMetadataAt(
  filePath: string,
  record: boolean
): Promise<FileReadWithMetadata> {
  const fileGroundTruth = await (record
    ? resolveFileGroundTruth(filePath)
    : observeFileGroundTruth(filePath, fs.stat));

  if (fileGroundTruth.kind === 'missing') {
    return {
      error: `Error: File "${filePath}" does not exist.`,
      exists: false,
    };
  }

  if (fileGroundTruth.kind === 'directory') {
    return {
      error: `Error: Path "${filePath}" is a directory.`,
      exists: true,
    };
  }

  const { absolutePath } = fileGroundTruth;
  const missing = {
    error: `Error: File "${filePath}" does not exist.`,
    exists: false,
  };
  let buf: Buffer | undefined;
  try {
    const destination = await destinationAt(absolutePath, record);
    if (!destination.exists) return missing;
    buf = record
      ? await observeFile(absolutePath, () => fs.readFile(destination.target))
      : await fs.readFile(destination.target);
    const meta = await decodeBufferWithMetadata(buf);

    return {
      content: meta.content,
      decided: { ...destination, bytes: buf },
      exists: true,
      encoding: meta.encoding,
      legacyEncoding: meta.legacyEncoding,
      lineEndings: meta.lineEndings,
      hadBOM: meta.hadBOM,
    };
  } catch (error) {
    // Only the realpath or the read can prove absence; an ENOENT from the
    // decoder is ordinary.
    if (buf === undefined && getErrorCode(error) === 'ENOENT') return missing;
    logWarn('[Tool] Failed to read file', { cause: error });
    return {
      error: `Error reading file: ${error instanceof Error ? error.message : 'Unknown error'}`,
    };
  }
}

/**
 * Reads a file and returns LF-normalized, BOM-stripped content along with
 * encoding metadata (encoding, line endings, BOM presence).
 */
export function readFileWithMetadata(
  filePath: string
): Promise<FileReadWithMetadata> {
  return readFileWithMetadataAt(filePath, true);
}

/**
 * `readFileWithMetadata` for a caller that shows a file without acting on
 * it: its looks record no observation and untrack nothing, so the session
 * state a later write resolves against is exactly as if this read had not
 * happened.
 */
export function peekFileWithMetadata(
  filePath: string
): Promise<FileReadWithMetadata> {
  return readFileWithMetadataAt(filePath, false);
}

/**
 * New files should have trailing newline by convention.
 * CreateCliExecutor can also opt into this for overwrite flows.
 * Append in the content's own line-ending style so an as-is/auto CRLF
 * write does not introduce a stray LF (mixed endings).
 */
export function withTrailingNewline(content: string): string {
  if (content.endsWith('\n')) {
    return content;
  }
  const trailingNewline = content.includes('\r\n') ? '\r\n' : '\n';
  return `${content}${trailingNewline}`;
}

// A later Read refreshes only the read tracker, never the approval, so
// recovery is a new call the user approves again.
const APPROVED_FILE_CHANGED =
  'Error: Nothing was written. The file no longer yields the content the user approved: it changed since the user approved its preview, or an earlier hunk this one builds on was not applied, so that approval no longer applies. Inspect the current file, then retry in a new call so the user can approve a fresh preview.';

/**
 * Why a write must not happen under the confirmation the user approved:
 * nothing it can execute under was previewed for it (`null`), or `actual`
 * (the file the caller decided the write replaces and the content it would
 * land) is not what the preview showed, because the file holds other bytes
 * than the preview read (even bytes that decode to the same text), its path
 * now leads elsewhere, to a file where there was none or to none where there
 * was one, or an earlier hunk this one was previewed through did not leave
 * the bytes its own preview writes, or a move's destination now leads
 * elsewhere than the preview resolved. Undefined when the write matches, or
 * when no confirmation was shown.
 */
export function approvedWriteError(
  approved: ApprovedWrite | null | undefined,
  actual: ApprovedWrite
): string | undefined {
  if (approved === undefined) {
    return undefined;
  }
  if (approved === null) {
    return 'Error: This change was not previewed when the user approved the call, so it was not applied. Retry it in its own call so the user can see it.';
  }
  const { decided, moveTo } = approved;
  const sameDestination = (a?: Destination, b?: Destination) =>
    a?.entry === b?.entry && a?.target === b?.target && a?.exists === b?.exists;
  const matches =
    actual.newContent === approved.newContent &&
    sameDestination(actual.decided, decided) &&
    sameDestination(actual.moveTo, moveTo) &&
    (!actual.decided.exists ||
      !decided.exists ||
      actual.decided.bytes.equals(decided.bytes));
  return matches ? undefined : APPROVED_FILE_CHANGED;
}

// Creation mode for brand-new files. The kernel applies the process umask, so
// the result is usually 0644, like shell redirection and Codex's apply_patch.
// Existing files instead start from their original mode, so the temp file is
// never more readable than the file it replaces.
const NEW_FILE_MODE = 0o666;

/**
 * Best-effort fsync of a directory so a rename into it is durable across a
 * crash. Directory open or fsync failures with EINVAL, EPERM, or EISDIR are
 * expected no-ops, the same policy the transcript writer applies; any other
 * error is reported.
 */
async function fsyncDirectoryBestEffort(dir: string): Promise<void> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(dir, 'r');
    await handle.sync();
  } catch (error) {
    if (!isUnsupportedDirectoryFsyncErrno(error)) {
      logWarn('[Tool] Atomic write directory fsync failed or unsupported', {
        cause: error,
      });
    }
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * A preview a user approves for one write: an Edit or Create confirmation
 * (a Create that replaces a file is previewed as an Edit), or one file of an
 * ApplyPatch confirmation.
 */
type WritePreview =
  | ShownToolConfirmation<
      ToolConfirmationType.Edit | ToolConfirmationType.Create
    >
  | ApplyPatchFileConfirmation;

/**
 * What each write preview decided its write replaces: the file it read, the
 * entry where it found none (see `peekMissingFile`), or, for a patch hunk
 * previewed through an earlier hunk's result, the file that hunk's write
 * leaves; and, for a move, the destination it lands in. Kept off the wire,
 * as no client uses it. A preview without one authorizes no write.
 */
export const previewDecidedFiles = new WeakMap<
  WritePreview,
  Omit<ApprovedWrite, 'newContent'>
>();

/**
 * What a preview the user approved authorizes its write to do: replace the
 * file it decided with the content it showed landing there. `null` when it
 * decided no file or computed no content.
 */
export function approvedWriteOf(preview: WritePreview): ApprovedWrite | null {
  const decision = previewDecidedFiles.get(preview);
  const newContent =
    'type' in preview && preview.type === ToolConfirmationType.Create
      ? preview.content
      : preview.newContent;
  return decision && newContent !== undefined
    ? { ...decision, newContent }
    : null;
}

/**
 * What the confirmation the user decided on showed for an Edit or Create of
 * `filePath`. A preview of another file showed nothing for it (the call was
 * redirected between prompt and execution); without a file preview nothing
 * was shown.
 */
export function approvedWriteFor(
  confirmation: ShownToolConfirmation | undefined,
  filePath: string
): ApprovedWrite | null | undefined {
  if (
    confirmation?.type !== ToolConfirmationType.Edit &&
    confirmation?.type !== ToolConfirmationType.Create
  ) {
    return undefined;
  }
  return confirmation.filePath === filePath
    ? approvedWriteOf(confirmation)
    : null;
}

/**
 * Why `filePath` no longer leads to the destination a bound write or move
 * was decided against: no file is there where one was (`Missing`), or the
 * path leads elsewhere, to other bytes, or to anything at all where no file
 * was (`Changed`).
 */
export async function decidedFileMismatch(
  filePath: string,
  decided: DecidedFile
): Promise<AtomicWriteRefusal | undefined> {
  const { entry, target, exists } = await destinationAt(filePath, true);
  if (!decided.exists) {
    if (target !== decided.target) return AtomicWriteRefusal.Changed;
    // A dangling symlink leads to no file, yet a write there replaces it.
    try {
      await fs.lstat(target);
      return AtomicWriteRefusal.Changed;
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') return undefined;
      throw error;
    }
  }
  if (!exists) return AtomicWriteRefusal.Missing;
  if (entry !== decided.entry || target !== decided.target) {
    return AtomicWriteRefusal.Changed;
  }
  let current: Buffer;
  try {
    current = await fs.readFile(target);
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') throw error;
    // Gone since it was resolved; whether the path still leads to a file
    // says which.
    return (await destinationAt(filePath, true)).exists
      ? AtomicWriteRefusal.Changed
      : AtomicWriteRefusal.Missing;
  }
  return current.equals(decided.bytes) ? undefined : AtomicWriteRefusal.Changed;
}

/**
 * Removes a prepared temporary file the write will not rename into place. A
 * file already gone needs nothing; any other failure leaves the proposed
 * bytes beside the target, so it is reported while the write's own outcome
 * stands.
 */
async function removeTempFile(tempPath: string): Promise<void> {
  try {
    await fs.unlink(tempPath);
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') {
      logWarn('[Tool] Atomic write failed to remove its temporary file', {
        cause: error,
      });
    }
  }
}

/**
 * Creates the directories a new file's destination lacks, one at a time
 * below the ancestor it was resolved under, never through the path: each
 * must be a directory of its own before the next is made in it, so a
 * component that has become anything else since, a link to a directory
 * included, refuses the write (`Changed`) with nothing created through it.
 */
export async function createMissingDirectories({
  target,
  ancestor,
}: Extract<Destination, { exists: false }>): Promise<
  AtomicWriteRefusal | undefined
> {
  let directory = ancestor;
  for (const name of path
    .relative(ancestor, path.dirname(target))
    .split(path.sep)) {
    if (!name) continue;
    directory = path.join(directory, name);
    try {
      await fs.mkdir(directory);
    } catch (error) {
      if (getErrorCode(error) !== 'EEXIST') throw error;
    }
    if (!(await fs.lstat(directory)).isDirectory()) {
      return AtomicWriteRefusal.Changed;
    }
  }
  return undefined;
}

/**
 * Replaces the entry `destination` with a file of `bytes` by renaming a
 * temporary file over it, so a symlink there is replaced, never written
 * through. The temporary file is created beside it (a rename never crosses
 * filesystems), exclusively (nothing planted there is written through),
 * under a short name independent of the destination's, so it fits wherever
 * the destination's does, and with `mode` before any byte lands in it, so
 * the bytes are never more readable than the file; `mode` is then set
 * exactly, best-effort, or, when not given, is 0666 minus the umask. Its
 * bytes are flushed before the rename and the rename into the directory
 * after it, best-effort. The rename is retried on transient Windows lock
 * errors, with `beforeRename` checked before every attempt: a refusal it
 * returns replaces nothing.
 *
 * @returns the replacement's observation, or the refusal `beforeRename`
 *   returned
 */
export async function replaceEntry(
  destination: string,
  bytes: Buffer,
  mode: number | undefined,
  beforeRename?: () => Promise<AtomicWriteRefusal | undefined>
): Promise<FileObservation | AtomicWriteRefusal> {
  const tempPath = path.join(
    path.dirname(destination),
    `.${crypto.randomBytes(6).toString('hex')}.tmp`
  );

  let handle: fs.FileHandle | undefined;
  let mtime: Date;
  try {
    handle = await fs.open(tempPath, 'wx', mode ?? NEW_FILE_MODE);
    await handle.writeFile(bytes);
    // The umask may have stripped bits on create.
    if (mode !== undefined) {
      try {
        await handle.chmod(mode);
      } catch (error) {
        logWarn('[Tool] Atomic write failed to restore file permissions', {
          cause: error,
        });
      }
    }
    // Flush the temp file's data+metadata to disk before the rename so a crash
    // or power loss can't leave the renamed file pointing at unwritten bytes.
    try {
      await handle.sync();
    } catch (error) {
      logWarn('[Tool] Atomic write temp file fsync failed or unsupported', {
        cause: error,
      });
    }
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
        handle = undefined;
      } catch {
        // Ignore close errors
      }
    }
    await removeTempFile(tempPath);
    throw error;
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  let mismatch: AtomicWriteRefusal | undefined;
  try {
    // Closed (Windows finalizes mtime on close) but not yet replaceable.
    ({ mtime } = await fs.stat(tempPath));
    mismatch = await retryTransientRename(async () => {
      const found = await beforeRename?.();
      if (found) return found;
      await fs.rename(tempPath, destination);
      return undefined;
    });
  } catch (error) {
    await removeTempFile(tempPath);
    throw error;
  }
  if (mismatch) {
    await removeTempFile(tempPath);
    return mismatch;
  }
  // Taken after the rename, so a look that found the target gone is older.
  const observedAt = getFileTimestampTracker().mark();

  // Persist the rename in the parent directory so the new entry survives a
  // crash. Best-effort: directory fsync is unsupported on some platforms
  // (notably Windows) and filesystems, where it surfaces as EPERM/EINVAL/etc.
  await fsyncDirectoryBestEffort(path.dirname(destination));
  return { mtime, observedAt };
}

/**
 * Writes a buffer atomically (see replaceEntry) to the file `decided`
 * resolved its path to, so a symlink on the way is kept, not replaced.
 *
 * - A new file's missing directories are created below the ancestor its
 *   destination was resolved under (see createMissingDirectories).
 * - An existing file keeps its mode, best-effort (no-op where the
 *   platform/filesystem ignores chmod, e.g. Windows or /mnt/c on WSL).
 * - A bound write re-checks its path against the destination it was decided
 *   against after the temp file is prepared and before every rename attempt,
 *   so a write that landed meanwhile is kept, and a path repointed elsewhere
 *   leaves both destinations as they are. A write landing between that check
 *   and the rename syscall is still replaced: no portable compare-and-rename
 *   exists.
 *
 * @param filePath - The path the write was decided from: looks at it are
 *   recorded, and a bound write is refused unless it still leads to
 *   `decided` right before the rename
 * @param decided - The file the write replaces, or the entry it creates
 * @param buf - The buffer to write
 * @param bound - Whether the write is bound to `decided`; an unbound write
 *   lands there regardless
 * @returns the written file's observation and real path, or why a bound
 *   write was refused
 */
async function writeAtomic(
  filePath: string,
  decided: DecidedFile,
  buf: Buffer,
  bound: boolean
): Promise<(FileObservation & { target: string }) | AtomicWriteRefusal> {
  const destination = decided.target;

  // Capture original permissions before writing
  let originalMode: number | undefined;
  if (!decided.exists) {
    const refusal = await createMissingDirectories(decided);
    if (refusal) return refusal;
  } else {
    try {
      originalMode = (await observeFile(filePath, () => fs.stat(destination)))
        .mode;
    } catch (error) {
      if (getErrorCode(error) !== 'ENOENT') throw error;
      // Gone since it was resolved: a bound file is not recreated, and an
      // unbound one is written as a new file.
      if (bound) {
        const mismatch = await decidedFileMismatch(filePath, decided);
        if (mismatch) return mismatch;
        throw error;
      }
    }
  }

  const replaced = await replaceEntry(
    destination,
    buf,
    originalMode,
    bound ? () => decidedFileMismatch(filePath, decided) : undefined
  );
  return typeof replaced === 'object'
    ? { ...replaced, target: destination }
    : replaced;
}

// With uniform LF terminators, strict and whitespace-ignoring matching are
// equivalent only if trimming cannot make distinct lines compare equal.
function canReusePatchStats(before: string, after: string): boolean {
  const linesByKey = new Map<string, string>();
  for (const text of [before, after]) {
    if (text && !text.endsWith('\n')) return false;
    for (const line of text.split('\n')) {
      const key = line.trim();
      const previous = linesByKey.get(key);
      if (previous !== undefined && previous !== line) return false;
      linesByKey.set(key, line);
    }
  }
  return true;
}

/**
 * What a write replaces in `decided`, decoded: the file's content with the
 * encoding, line endings and BOM a write keeps unless its caller names
 * others, or, where no file is, empty content and the UTF-8, LF, BOM-less
 * encoding a created file gets.
 */
export function decodeReplaced(
  decided: DecidedFile
): Promise<FileReadMetadata> {
  return decided.exists
    ? decodeBufferWithMetadata(decided.bytes)
    : Promise.resolve({
        content: '',
        encoding: FileEncoding.Utf8,
        lineEndings: LineEnding.LF,
        hadBOM: false,
      });
}

/**
 * What a write of LF-normalized `content` over `replaced` (decoded, see
 * `decodeReplaced`) lands: the content after the newline rule, and its
 * bytes, with encoding, line endings and BOM taken from `options` over
 * `replaced`'s own, or the reason that encoding cannot hold the content.
 */
export async function plannedWrite(
  content: string,
  replaced: FileReadMetadata,
  isNewFile: boolean,
  options: Pick<
    WriteFileContentParams,
    | 'ensureTrailingNewline'
    | 'encoding'
    | 'legacyEncoding'
    | 'lineEndings'
    | 'hadBOM'
    | 'lineEndingMode'
  >
): Promise<{ content: string; bytes: Buffer | UnencodableContentError }> {
  const landed =
    isNewFile || options.ensureTrailingNewline
      ? withTrailingNewline(content)
      : content;
  // Encoding and legacy charset name must come from the same source so a
  // Legacy marker is never paired with another source's charset name.
  const { encoding, legacyEncoding } =
    options.encoding === undefined
      ? replaced
      : { encoding: options.encoding, legacyEncoding: options.legacyEncoding };
  // 'as-is', and 'auto' for new files or explicit-CRLF output, pass LF so
  // encodeContentWithMetadata leaves line endings as the model wrote them.
  const asIs =
    options.lineEndingMode === 'as-is' ||
    (options.lineEndingMode === 'auto' &&
      (isNewFile || landed.includes('\r\n')));
  try {
    return {
      content: landed,
      bytes: await encodeContentWithMetadata(landed, {
        encoding,
        legacyEncoding,
        lineEndings: asIs
          ? LineEnding.LF
          : (options.lineEndings ?? replaced.lineEndings),
        hadBOM: options.hadBOM ?? replaced.hadBOM,
      }),
    };
  } catch (error) {
    if (error instanceof UnencodableContentError) {
      return { content: landed, bytes: error };
    }
    throw error;
  }
}

/**
 * Writes content to a file atomically, preserving encoding, line endings,
 * and BOM when metadata is provided.
 *
 * @param params.filePath - Path to the file
 * @param params.content - LF-normalized content to write
 * @param params.toolCallId - Tool call ID for timestamp tracking
 * @param params.ensureTrailingNewline - Whether to ensure a trailing newline
 * @param params.encoding - Encoding to use (default: utf8)
 * @param params.lineEndings - Line ending style to restore (default: LF)
 * @param params.hadBOM - Whether to prepend a BOM (default: false)
 * @param params.lineEndingMode - How to handle line endings on write.
 *   'preserve' restores metadata line endings. 'as-is' writes content line
 *   endings unchanged. 'auto' writes new files as-is, preserves existing file
 *   line endings when model output is LF-only, and trusts explicit CRLF output.
 * @param params.decided - The file the caller read and computed the write
 *   against. The write replaces exactly that file: it is refused unless the
 *   path still leads to it, holding the same bytes, right before the rename
 *   that replaces it, and a file gone since is not recreated. A write
 *   landing between that last check and the rename can still be replaced,
 *   as no portable compare-and-rename exists. Without it, the write decides
 *   at its own look.
 */
export async function writeFileContent(
  params: WriteFileContentParams
): Promise<FileWriteResult> {
  const {
    filePath,
    content,
    toolCallId,
    diffFormat = FileDiffFormat.Lines,
    toolName,
    approved,
  } = params;

  try {
    const fileGroundTruth = await resolveFileGroundTruth(filePath);

    if (fileGroundTruth.kind === 'directory') {
      return {
        success: false,
        message: `Error writing file: Path "${filePath}" is a directory.`,
      };
    }

    const isNewFile = fileGroundTruth.kind === 'missing';
    const pinned = params.decided !== undefined;
    // A pinned or approved write is bound to the file it was decided against
    // (or to its absence), and refused if that no longer holds.
    const bound = pinned || approved !== undefined;
    const deletedSinceRead: FileWriteResult = {
      success: false,
      message: `Error: File "${filePath}" was deleted since it was read. Please read it again before editing.`,
    };
    const changedSinceRead: FileWriteResult = {
      success: false,
      message: `Error: File "${filePath}" changed on disk since it was read. Please read it again before editing.`,
    };
    // An approved write whose file is no longer what the preview showed; the
    // pinned refusals take precedence when both bindings hold.
    const approvedFileChanged: FileWriteResult = {
      success: false,
      message: APPROVED_FILE_CHANGED,
      failureKind: FileEditFailureKind.Approval,
    };
    // A pinned file gone since it was read is not recreated.
    if (isNewFile && pinned) {
      return deletedSinceRead;
    }
    let decided: DecidedFile;
    if (params.decided) {
      decided = params.decided;
    } else {
      // Decided at the writer's own look: a new file as the entry it creates
      // and the ancestor its missing directories are created under, an
      // existing one as the file there with its bytes.
      const destination = await destinationAt(
        fileGroundTruth.absolutePath,
        true
      );
      // A file that appeared or went away since the first look is not what
      // an approved preview showed.
      if (destination.exists === isNewFile) {
        if (approved !== undefined) return approvedFileChanged;
        throw new MetaError(
          destination.exists
            ? 'File appeared before it was created'
            : 'File disappeared before it was written',
          { path: filePath }
        );
      }
      if (destination.exists) {
        let bytes: Buffer;
        try {
          bytes = await observeFile(fileGroundTruth.absolutePath, () =>
            fs.readFile(destination.target)
          );
        } catch (error) {
          if (approved === undefined || getErrorCode(error) !== 'ENOENT') {
            throw error;
          }
          return approvedFileChanged;
        }
        decided = { ...destination, bytes };
      } else {
        decided = destination;
      }
    }

    // Decode the replaced file's content and metadata to preserve encoding.
    const replaced = await decodeReplaced(decided);
    const oldContent = replaced.content;
    const { content: contentToWrite, bytes } = await plannedWrite(
      content,
      replaced,
      isNewFile,
      params
    );

    // Checked once the newline rule has run, against the file this write is
    // decided against, which binds the rename below: the file replaced is
    // the one the user saw, byte for byte, and the content written is the
    // content the user approved.
    const refusal = approvedWriteError(approved, {
      newContent: contentToWrite,
      decided,
    });
    if (refusal) {
      return {
        success: false,
        message: refusal,
        failureKind: FileEditFailureKind.Approval,
      };
    }
    if (bytes instanceof UnencodableContentError) {
      // LLM-correctable: the model can rewrite new content with charset-
      // representable characters, so classify as an encoding failure
      // (distinct from mission-artifact 'validation').
      return {
        success: false,
        message: `Error: ${bytes.message}. Rewrite the new content using only characters representable in ${bytes.charsetName}, or convert the file to UTF-8 first.`,
        failureKind: FileEditFailureKind.Encoding,
      };
    }

    // Write atomically: temp file + rename, with symlink and permission
    // preservation.
    const observed = await writeAtomic(
      fileGroundTruth.absolutePath,
      decided,
      bytes,
      bound
    );
    if (observed === AtomicWriteRefusal.Missing) {
      return pinned ? deletedSinceRead : approvedFileChanged;
    }
    if (observed === AtomicWriteRefusal.Changed) {
      return approved && !pinned ? approvedFileChanged : changedSinceRead;
    }

    // Touch trigger file so embedded VS Code SCM view refreshes.
    // Written inside .git/ so it doesn't appear as an untracked file.
    // Best-effort and not user-requested, so honor the sandbox write policy
    // silently (no prompt): skip when a policy denies writes to .git/.
    const gitDir = path.join(getAgentWorkingDirectory(), '.git');
    const triggerPath = path.join(gitDir, '.factory-scm-trigger');
    const sandboxService = getSandboxService();
    const triggerDenied =
      sandboxService.isEnabled() &&
      sandboxService.checkFileAccess(
        triggerPath,
        SandboxOperationType.Write
      ) !== null;
    if (!triggerDenied) {
      fs.access(gitDir).then(
        () =>
          fs
            .writeFile(triggerPath, String(Date.now()), 'utf-8')
            .catch(() => {}),
        () => {}
      );
    }

    // Calculate actual line changes using proper diff algorithm.
    // Normalize both sides to LF for diffing only (the on-disk write may
    // intentionally keep CRLF), so CRLF payloads don't inflate the counts.
    const normalizeForDiff = (text: string): string =>
      text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const before = normalizeForDiff(oldContent);
    const after = normalizeForDiff(contentToWrite);
    const diffStart = performance.now();
    let artifact: FileWriteDiff;
    let lineStats: DiffLineStats;
    switch (diffFormat) {
      case FileDiffFormat.Patch:
        artifact = {
          diffFormat,
          diff: getDiff({
            originalContent: oldContent,
            editedContent: content,
          }),
        };
        // The legacy display patch ignores whitespace and uses the incoming
        // content; customer counts use strict normalized, committed content.
        lineStats =
          before === oldContent &&
          after === content &&
          canReusePatchStats(before, after) &&
          (before === after || artifact.diff.includes('\n@@ '))
            ? countUnifiedDiffLines(artifact.diff)
            : getDiffLineStats(generateUnifiedDiff(before, after, 0));
        break;
      case FileDiffFormat.Lines:
        artifact = {
          diffFormat,
          diffLines: generateUnifiedDiff(oldContent, contentToWrite, 3),
        };
        lineStats =
          before === oldContent.replace(/\r\n/g, '\n') &&
          after === contentToWrite.replace(/\r\n/g, '\n')
            ? getDiffLineStats(artifact.diffLines)
            : getDiffLineStats(generateUnifiedDiff(before, after, 0));
        break;
      default: {
        const unsupported: never = diffFormat;
        throw new MetaError('Unsupported file diff representation', {
          reason: unsupported,
        });
      }
    }
    Metrics.recordHistogram(
      Metric.FILE_DIFF_GENERATION_DURATION_MS,
      performance.now() - diffStart,
      { toolName }
    );
    const { additions: linesAdded, deletions: linesRemoved } = lineStats;

    // Track file write operation with timestamp
    if (toolCallId) {
      await getFileTimestampTracker().trackFileWrite(
        fileGroundTruth.absolutePath,
        toolCallId,
        isNewFile ? 'create' : 'edit',
        observed
      );
    }

    // Track newly created files
    if (isNewFile) {
      trackCreatedFile(fileGroundTruth.absolutePath, toolCallId);
    }

    // Customer telemetry: Track file modifications
    const fileExtension = path.extname(fileGroundTruth.absolutePath);
    const operation = isNewFile ? FileOperation.Create : FileOperation.Update;

    CustomerMetrics.addToCounter(MetricName.CODE_FILES_MODIFIED, 1, {
      [AttributeName.OPERATION]: operation,
      [AttributeName.FILE_EXTENSION]: fileExtension,
    });
    void recordSessionGitBranch(getCustomerTelemetrySessionId() ?? undefined);

    // Customer telemetry: Track lines modified
    if (linesAdded > 0) {
      CustomerMetrics.addToCounter(MetricName.CODE_LINES_MODIFIED, linesAdded, {
        [AttributeName.OPERATION]: 'added',
        [AttributeName.FILE_EXTENSION]: fileExtension,
      });
    }
    if (linesRemoved > 0) {
      CustomerMetrics.addToCounter(
        MetricName.CODE_LINES_MODIFIED,
        linesRemoved,
        {
          [AttributeName.OPERATION]: 'removed',
          [AttributeName.FILE_EXTENSION]: fileExtension,
        }
      );
    }

    return {
      success: true,
      message: `File ${isNewFile ? 'created' : 'edited'} successfully: ${fileGroundTruth.absolutePath}`,
      wasNewFile: isNewFile,
      target: observed.target,
      ...artifact,
      // Only expose prior content for overwrites so callers can snapshot it
      // for rewind. No content is retained for fresh creates.
      ...(decided.exists
        ? { oldContent, oldContentBuffer: decided.bytes }
        : {}),
    };
  } catch (error) {
    return {
      success: false,
      message: `Error writing file: ${error instanceof Error ? error.message : 'Unknown error'}`,
    };
  }
}
