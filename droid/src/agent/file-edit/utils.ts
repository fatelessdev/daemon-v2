import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';

import { ToolExecutionErrorType } from '@factory/common/session';
import {
  FileEncoding,
  FileOperation,
  LineEnding,
  UnencodableContentError,
  decodeBufferWithMetadata,
  encodeContentWithMetadata,
} from '@factory/droid-core/tools/utils';
import { FileEditResult } from '@factory/droid-core/tools/utils/types';
import { SandboxOperationType } from '@factory/droid-sdk-core/protocol/droid';
import { logWarn, MetaError } from '@factory/logging';
import { Metrics } from '@factory/logging/metrics';
import { Metric } from '@factory/logging/metrics/enums';
import {
  getErrorCode,
  isUnsupportedDirectoryFsyncErrno,
} from '@factory/utils/errors/errorCode';
import {
  countUnifiedDiffLines,
  getDiff,
  getDiffLineStats,
} from '@factory/utils/text';

import { FileDiffFormat, FileEditFailureKind } from '@/agent/file-edit/enums';
import type {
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
import { AttributeName, MetricName } from '@/telemetry/customer/enums';
import { generateUnifiedDiff } from '@/utils/diff-utils';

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
    failureKind === FileEditFailureKind.Encoding
    ? ToolExecutionErrorType.InvalidParameterLLMError
    : ToolExecutionErrorType.ToolInternalError;
}

// Encoding metadata decoded from the file on disk before it is written back.
interface FileMetadataEntry {
  encoding: FileEncoding;
  /** Canonical charset name when encoding is FileEncoding.Legacy */
  legacyEncoding?: string;
  lineEndings: LineEnding;
  hadBOM: boolean;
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

export async function resolveFileGroundTruth(
  filePath: string
): Promise<FileGroundTruth> {
  const absolutePath = path.resolve(getAgentWorkingDirectory(), filePath);
  const wasRead = hasFileBeenRead(absolutePath);
  const wasCreated = hasFileBeenCreated(absolutePath);

  try {
    const stats = await observeStat(absolutePath);
    return {
      absolutePath,
      kind: stats.isDirectory() ? 'directory' : 'file',
      wasRead,
      wasCreated,
      observed: stats,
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

export async function validateFileForEdit(
  filePath: string,
  toolCallId?: string
): Promise<FileEditResult> {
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
    return {
      success: false,
      message: `Error: File "${filePath}" has been modified externally since it was last read. Please use the Read tool to get the latest version before editing.`,
    };
  }

  return { success: true, message: fileGroundTruth.absolutePath };
}

/**
 * Reads a file and returns LF-normalized, BOM-stripped content along with
 * encoding metadata (encoding, line endings, BOM presence).
 */
export async function readFileWithMetadata(filePath: string): Promise<{
  content?: string;
  rawBuffer?: Buffer;
  error?: string;
  exists?: boolean;
  encoding?: FileEncoding;
  legacyEncoding?: string;
  lineEndings?: LineEnding;
  hadBOM?: boolean;
}> {
  const fileGroundTruth = await resolveFileGroundTruth(filePath);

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

  let buf: Buffer | undefined;
  try {
    buf = await observeFile<Buffer>(fileGroundTruth.absolutePath, fs.readFile);
    const meta = await decodeBufferWithMetadata(buf);

    return {
      content: meta.content,
      rawBuffer: buf,
      exists: true,
      encoding: meta.encoding,
      legacyEncoding: meta.legacyEncoding,
      lineEndings: meta.lineEndings,
      hadBOM: meta.hadBOM,
    };
  } catch (error) {
    // Only the read can prove absence; an ENOENT from the decoder is ordinary.
    if (buf === undefined && getErrorCode(error) === 'ENOENT') {
      return {
        error: `Error: File "${filePath}" does not exist.`,
        exists: false,
      };
    }
    logWarn('[Tool] Failed to read file', { cause: error });
    return {
      error: `Error reading file: ${error instanceof Error ? error.message : 'Unknown error'}`,
    };
  }
}

// Creation mode for brand-new files. The kernel applies the process umask, so
// the result is usually 0644, like shell redirection and Codex's apply_patch.
// Existing files instead start from their original mode, so the temp file is
// never more readable than the file it replaces.
const NEW_FILE_MODE = 0o666;
// Transient rename failures on Windows (antivirus / Search Indexer holding a
// handle on the destination) surface as these codes; retry briefly.
const RENAME_RETRY_CODES = new Set(['EACCES', 'EPERM', 'EBUSY']);
const RENAME_MAX_ATTEMPTS = 10;
const RENAME_RETRY_DELAY_MS = 100;

/**
 * Renames a file, retrying transient lock errors that occur on Windows when
 * antivirus or the Search Indexer briefly holds the destination open. On
 * POSIX, rename atomically replaces the destination and succeeds first try.
 */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      const code =
        error !== null && typeof error === 'object' && 'code' in error
          ? String((error as NodeJS.ErrnoException).code)
          : '';
      if (!RENAME_RETRY_CODES.has(code) || attempt >= RENAME_MAX_ATTEMPTS) {
        throw error;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, RENAME_RETRY_DELAY_MS);
      });
    }
  }
}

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
 * Writes a buffer to a file atomically using a temp file + rename pattern.
 *
 * Cross-platform guarantees (macOS / Linux / Windows / Windows+WSL):
 * - The temp file is created in the SAME directory as the target so the
 *   rename never crosses filesystems (avoids EXDEV; matters for WSL writing
 *   to /mnt/c and for targets on a different mount than os.tmpdir()).
 * - The temp file is created with an unguessable name via exclusive open
 *   ('wx'), so a pre-planted symlink can't redirect the write. Its creation
 *   mode is the original file's mode, or 0666 minus the umask for new files,
 *   so the bytes are never more readable than the final file.
 * - rename is retried on transient Windows lock errors; on POSIX it is atomic.
 * - Symlinks are resolved so we write the target, preserving the link.
 * - Original file permissions are restored best-effort (no-op where the
 *   platform/filesystem ignores chmod, e.g. Windows or /mnt/c on WSL).
 *
 * @param targetPath - The final file path
 * @param buf - The buffer to write
 * @param target - 'new': not expected on disk; 'existing': copy its mode;
 *   'pinned': caller holds its bytes; a pinned target found gone is not
 *   recreated and yields 'missing' instead of the written file's observation.
 */
async function writeAtomic(
  targetPath: string,
  buf: Buffer,
  target: 'new' | 'existing' | 'pinned'
): Promise<FileObservation | 'missing'> {
  let resolvedTarget = targetPath;
  const pinned = target === 'pinned';
  // Looks at the input are keyed on its path; gone is untracked in any mode.

  // Resolve symlink: write to the real target, not the symlink itself
  try {
    const lstat = await observeFile<Stats>(targetPath, fs.lstat);
    if (lstat.isSymbolicLink()) {
      resolvedTarget = await observeFile<string>(targetPath, fs.realpath);
    }
  } catch (error) {
    if (pinned && getErrorCode(error) === 'ENOENT') return 'missing';
    // File may not exist yet (new file), proceed with targetPath as-is
  }

  // Capture original permissions before writing
  let originalMode: number | undefined;
  if (target !== 'new') {
    try {
      const stats = await fs.stat(resolvedTarget);
      originalMode = stats.mode;
    } catch (error) {
      // The resolved path gone says nothing about an alias repointed since
      // it was resolved; one look at the input decides which one is missing.
      if (getErrorCode(error) === 'ENOENT') {
        const inputGone = await observeFile(targetPath, fs.stat).then(
          () => false,
          (cause: unknown) => getErrorCode(cause) === 'ENOENT'
        );
        if (pinned) {
          if (inputGone) return 'missing';
          throw error;
        }
      }
      // File doesn't exist or can't be stat'd, skip permission preservation
    }
  }

  const targetDir = path.dirname(resolvedTarget);
  const tempPath = path.join(
    targetDir,
    `.${path.basename(resolvedTarget)}.${crypto.randomBytes(6).toString('hex')}.tmp`
  );

  // Exclusive create ('wx'): fails if anything already exists at tempPath
  // (defeating symlink pre-creation).
  let handle: fs.FileHandle | undefined;
  let mtime: Date;
  try {
    handle = await fs.open(tempPath, 'wx', originalMode ?? NEW_FILE_MODE);
    await handle.writeFile(buf);
    // Restore the exact original mode (umask may have stripped bits on create).
    if (originalMode !== undefined) {
      try {
        await handle.chmod(originalMode);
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
    try {
      await fs.unlink(tempPath);
    } catch {
      // Ignore cleanup errors
    }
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

  try {
    // Closed (Windows finalizes mtime on close) but not yet replaceable.
    ({ mtime } = await fs.stat(tempPath));
    await renameWithRetry(tempPath, resolvedTarget);
  } catch (error) {
    try {
      await fs.unlink(tempPath);
    } catch {
      // Ignore cleanup errors
    }
    throw error;
  }
  // Taken after the rename, so a look that found the target gone is older.
  const observedAt = getFileTimestampTracker().mark();

  // Persist the rename in the parent directory so the new entry survives a
  // crash. Best-effort: directory fsync is unsupported on some platforms
  // (notably Windows) and filesystems, where it surfaces as EPERM/EINVAL/etc.
  await fsyncDirectoryBestEffort(path.dirname(resolvedTarget));
  return { mtime, observedAt };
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
 * @param params.expectedOldContentBuffer - Raw bytes the edit was computed
 *   against. When provided for an existing file, the write is aborted if the
 *   file's current bytes no longer match, guarding against a concurrent
 *   modification (TOCTOU) clobbering another process's change.
 */
export async function writeFileContent(
  params: WriteFileContentParams
): Promise<FileWriteResult> {
  const {
    filePath,
    content,
    toolCallId,
    ensureTrailingNewline = false,
    encoding,
    legacyEncoding,
    lineEndings,
    hadBOM,
    lineEndingMode = 'preserve',
    expectedOldContentBuffer,
    diffFormat = FileDiffFormat.Lines,
    toolName,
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
    // Pinned bytes are expected on disk; a file gone since is not recreated.
    const pinned = expectedOldContentBuffer !== undefined;
    const deletedSinceRead: FileWriteResult = {
      success: false,
      message: `Error: File "${filePath}" was deleted since it was read. Please read it again before editing.`,
    };
    if (isNewFile && pinned) {
      return deletedSinceRead;
    }
    let oldContent = '';
    let oldContentBuffer: Buffer | undefined;

    // For existing files, read old content with metadata to preserve encoding
    let existingMetadata: FileMetadataEntry | undefined;
    if (!isNewFile) {
      let buf: Buffer;
      try {
        buf = await observeFile<Buffer>(
          fileGroundTruth.absolutePath,
          fs.readFile
        );
      } catch (error) {
        if (!pinned || getErrorCode(error) !== 'ENOENT') throw error;
        return deletedSinceRead;
      }

      // Preimage guard: if the caller pinned the bytes the edit was computed
      // against, abort when the file changed underneath us so we don't clobber
      // a concurrent modification. Compared here, immediately before the write,
      // to keep the race window as small as Node's filesystem APIs allow.
      if (
        expectedOldContentBuffer !== undefined &&
        !buf.equals(expectedOldContentBuffer)
      ) {
        return {
          success: false,
          message: `Error: File "${filePath}" changed on disk since it was read. Please read it again before editing.`,
        };
      }

      oldContentBuffer = buf;
      const meta = await decodeBufferWithMetadata(buf);
      oldContent = meta.content;
      existingMetadata = {
        encoding: meta.encoding,
        legacyEncoding: meta.legacyEncoding,
        lineEndings: meta.lineEndings,
        hadBOM: meta.hadBOM,
      };
    } else {
      // If it's a new file, ensure parent directories exist
      const parentDir = path.dirname(fileGroundTruth.absolutePath);
      try {
        await fs.access(parentDir);
      } catch {
        // Parent directory doesn't exist, create it recursively
        await fs.mkdir(parentDir, { recursive: true });
      }
    }

    // Resolve encoding metadata: explicit params > on-disk metadata > defaults.
    // Encoding and legacy charset name must come from the same source so a
    // Legacy marker is never paired with another source's charset name.
    const encodingSource: Pick<
      FileMetadataEntry,
      'encoding' | 'legacyEncoding'
    > =
      encoding !== undefined
        ? { encoding, legacyEncoding }
        : (existingMetadata ?? { encoding: FileEncoding.Utf8 });
    const effectiveEncoding = encodingSource.encoding;
    const effectiveLegacyEncoding = encodingSource.legacyEncoding;
    const effectiveLineEndings =
      lineEndings ?? existingMetadata?.lineEndings ?? LineEnding.LF;
    const effectiveHadBOM = hadBOM ?? existingMetadata?.hadBOM ?? false;

    // New files should have trailing newline by convention.
    // CreateCliExecutor can also opt into this for overwrite flows.
    // Append in the content's own line-ending style so an as-is/auto CRLF
    // write does not introduce a stray LF (mixed endings).
    let contentToWrite = content;
    if ((isNewFile || ensureTrailingNewline) && !content.endsWith('\n')) {
      const trailingNewline = content.includes('\r\n') ? '\r\n' : '\n';
      contentToWrite = `${content}${trailingNewline}`;
    }

    // Encode content: restore BOM and encoding, and restore line endings
    // unless the policy says to leave the model's line endings untouched.
    // 'as-is', and 'auto' for new files or explicit-CRLF output, pass LF so
    // encodeContentWithMetadata leaves line endings as the model wrote them.
    const shouldWriteLineEndingsAsIs =
      lineEndingMode === 'as-is' ||
      (lineEndingMode === 'auto' &&
        (isNewFile || contentToWrite.includes('\r\n')));
    let encodedBuf: Buffer;
    try {
      encodedBuf = await encodeContentWithMetadata(contentToWrite, {
        encoding: effectiveEncoding,
        legacyEncoding: effectiveLegacyEncoding,
        lineEndings: shouldWriteLineEndingsAsIs
          ? LineEnding.LF
          : effectiveLineEndings,
        hadBOM: effectiveHadBOM,
      });
    } catch (error) {
      if (error instanceof UnencodableContentError) {
        // LLM-correctable: the model can rewrite new content with charset-
        // representable characters, so classify as an encoding failure
        // (distinct from mission-artifact 'validation').
        return {
          success: false,
          message: `Error: ${error.message}. Rewrite the new content using only characters representable in ${error.charsetName}, or convert the file to UTF-8 first.`,
          failureKind: FileEditFailureKind.Encoding,
        };
      }
      throw error;
    }

    // Write atomically: temp file + rename, with symlink and permission preservation
    const observed = await writeAtomic(
      fileGroundTruth.absolutePath,
      encodedBuf,
      isNewFile ? 'new' : pinned ? 'pinned' : 'existing'
    );
    if (observed === 'missing') return deletedSinceRead;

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
          diffLines: generateUnifiedDiff(oldContent, content, 3),
        };
        lineStats =
          before === oldContent.replace(/\r\n/g, '\n') &&
          after === content.replace(/\r\n/g, '\n')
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
      ...artifact,
      // Only expose prior content for overwrites so callers can snapshot it
      // for rewind. No content is retained for fresh creates.
      ...(isNewFile ? {} : { oldContent }),
      ...(oldContentBuffer ? { oldContentBuffer } : {}),
    };
  } catch (error) {
    return {
      success: false,
      message: `Error writing file: ${error instanceof Error ? error.message : 'Unknown error'}`,
    };
  }
}
