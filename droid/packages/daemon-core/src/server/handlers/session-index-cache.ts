import * as fs from 'fs';
import * as path from 'path';

import { z } from 'zod';

import { SessionWorktreeMetadataSchema } from '@factory/common/session/settings';
import {
  SessionSummaryEventSchema,
  type SessionSummaryEvent,
} from '@factory/common/session/summary';
import {
  SessionArtifactsSchema,
  TokenUsageSchema,
} from '@factory/droid-sdk-core/protocol/session';
import { logInfo, logWarn, logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli';
import {
  BTW_SESSION_PROJECT_KEY,
  listSessionEntriesFromIndex,
  loggableSessionId,
  noteSessionFilesChanged,
  type IndexedSessionEntry,
} from '@factory/runtime/session-index';
import { readFirstJsonlLine } from '@factory/runtime/session-paths';
import { getFactoryDirName } from '@factory/utils/environment';
import { getErrorKind, isErrnoException } from '@factory/utils/errors';

import type { SessionIndexEntry } from './types';
import type { SessionSettings } from '@factory/common/session/settings';

const FIRST_LINE_READ_BYTES = 4096;
const LINE_COUNT_CHUNK_SIZE = 64 * 1024;
const FILE_READ_CONCURRENCY = 50;
const FS_RETRY_ATTEMPTS = 3;
const FS_RETRY_BASE_DELAY_MS = 10;
/**
 * Max bytes of a single transcript line buffered for sideband
 * classification. Hook receipts are small; anything larger is treated as
 * real content without being parsed.
 */
const SIDEBAND_LINE_MAX_BYTES = 512 * 1024;
const TRANSIENT_FS_ERROR_CODES = new Set([
  'EAGAIN',
  'EBUSY',
  'EINTR',
  'EMFILE',
  'ENFILE',
]);

type SessionSettingsMetadata = Pick<
  SessionSettings,
  'archivedAt' | 'tags' | 'worktree' | 'tokenUsage' | 'artifacts'
>;

/**
 * Permissive schema that extracts only the metadata fields needed for indexing.
 * Uses .catch(undefined) so invalid fields degrade gracefully instead of
 * failing the entire parse.
 */
const PermissiveTagSchema = z.object({
  name: z.string().min(1),
  metadata: z.record(z.string()).optional().catch(undefined),
});

const SettingsMetadataSchema = z.object({
  archivedAt: z.string().optional().catch(undefined),
  worktree: SessionWorktreeMetadataSchema.optional().catch(undefined),
  tokenUsage: TokenUsageSchema.optional().catch(undefined),
  tags: z
    .array(z.unknown())
    .optional()
    .catch(undefined)
    .transform((items) =>
      items
        ?.map((item) => PermissiveTagSchema.safeParse(item))
        .filter((r) => r.success)
        .map((r) => r.data)
    ),
  // Unreadable entries are dropped one at a time; a list with nothing
  // readable is indexed as no artifacts.
  artifacts: SessionArtifactsSchema.optional()
    .catch(undefined)
    .transform((artifacts) => (artifacts?.length ? artifacts : undefined)),
});

// Destructive reconciliation must not mistake malformed metadata for absence.
const StrictInventorySettingsSchema = SettingsMetadataSchema.extend({
  worktree: SessionWorktreeMetadataSchema.optional(),
});

// Compile-time check: ensure schema output stays compatible with SessionSettings.
// If the inferred type drifts, this line will produce a type error.
function _assertSchemaCompat(
  _: z.infer<typeof SettingsMetadataSchema>
): SessionSettingsMetadata {
  return _;
}

function getSessionSettingsPath(filePath: string): string {
  return filePath.replace('.jsonl', '.settings.json');
}

function getSessionsDir(): string {
  return path.join(getFactoryHome(), getFactoryDirName(), 'sessions');
}

function isMissingFileError(error: unknown): boolean {
  return isErrnoException(error) && error.code === 'ENOENT';
}

function isTransientFsError(error: unknown): boolean {
  return (
    isErrnoException(error) &&
    typeof error.code === 'string' &&
    TRANSIENT_FS_ERROR_CODES.has(error.code)
  );
}

async function retryOnTransientFsError<T>(
  operation: () => Promise<T>
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < FS_RETRY_ATTEMPTS; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!isTransientFsError(error) || attempt === FS_RETRY_ATTEMPTS - 1) {
        throw error;
      }
      logWarn('[Daemon] Session index cache transient fs error, retrying', {
        cause: error,
      });
      // Back off briefly to allow in-flight fs operations and fd closes to complete.
      const delayMs = FS_RETRY_BASE_DELAY_MS * (attempt + 1);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delayMs);
      });
    }
  }
  throw lastError ?? new Error('Unexpected fs retry failure');
}

async function statSessionFile(filePath: string): Promise<fs.Stats | null> {
  try {
    return await retryOnTransientFsError(() => fs.promises.stat(filePath));
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }
    throw error;
  }
}

interface TranscriptScan {
  lineCount: number;
  /**
   * Whether any line after the session_start summary is real conversation
   * content rather than a sideband hook receipt. Hook receipts are hidden
   * `user_only` records that lifecycle hooks (e.g. SessionStart) append even
   * to sessions that never received a user message, so their presence alone
   * must not make a session listable.
   */
  hasRealContent: boolean;
}

const SidebandMessageEventSchema = z.object({
  type: z.literal('message'),
  message: z.object({ hookEventName: z.string() }),
});

function isSidebandTranscriptLine(line: string): boolean {
  try {
    return SidebandMessageEventSchema.safeParse(JSON.parse(line)).success;
  } catch (error) {
    // An unparseable line is not provably sideband; treat it as real content.
    logWarn('[Daemon] Session index cache failed to parse transcript line', {
      cause: error,
    });
    return false;
  }
}

async function scanTranscript(filePath: string): Promise<TranscriptScan> {
  let fd: fs.promises.FileHandle | null = null;
  try {
    fd = await fs.promises.open(filePath, 'r');
    let lineCount = 0;
    let lastByteWasContent = false;
    let hasRealContent = false;
    // Bytes of the in-progress line, buffered only until the first
    // real-content line is found (afterwards lines only need counting).
    let pendingLine: Buffer[] = [];
    let pendingLineBytes = 0;
    let pendingLineOverflow = false;
    const buf = Buffer.alloc(LINE_COUNT_CHUNK_SIZE);
    let position = 0;

    const resetPendingLine = () => {
      pendingLine = [];
      pendingLineBytes = 0;
      pendingLineOverflow = false;
    };

    const appendPendingLine = (chunk: Buffer) => {
      if (hasRealContent || pendingLineOverflow || chunk.length === 0) return;
      pendingLineBytes += chunk.length;
      if (pendingLineBytes > SIDEBAND_LINE_MAX_BYTES) {
        pendingLineOverflow = true;
        pendingLine = [];
        return;
      }
      // Copy: `buf` is reused by the next read.
      pendingLine.push(Buffer.from(chunk));
    };

    const finishLine = () => {
      const hadContent = lastByteWasContent;
      lastByteWasContent = false;
      if (!hadContent) {
        resetPendingLine();
        return;
      }
      lineCount++;
      // The first line is the session_start summary; every later line is
      // real content unless it parses as a sideband hook receipt.
      if (!hasRealContent && lineCount > 1) {
        hasRealContent =
          pendingLineOverflow ||
          !isSidebandTranscriptLine(Buffer.concat(pendingLine).toString());
      }
      resetPendingLine();
    };

    while (true) {
      const { bytesRead } = await fd.read(buf, 0, buf.length, position);
      if (bytesRead === 0) break;

      let segmentStart = 0;
      for (let i = 0; i < bytesRead; i++) {
        if (buf[i] === 0x0a) {
          appendPendingLine(buf.subarray(segmentStart, i));
          finishLine();
          segmentStart = i + 1;
        } else if (buf[i] !== 0x0d && buf[i] !== 0x20 && buf[i] !== 0x09) {
          lastByteWasContent = true;
        }
      }
      appendPendingLine(buf.subarray(segmentStart, bytesRead));

      position += bytesRead;
      if (bytesRead < buf.length) break;
    }

    // Count last line if file doesn't end with newline
    if (lastByteWasContent) finishLine();

    return { lineCount, hasRealContent };
  } finally {
    await fd?.close();
  }
}

/**
 * Reads the first line of a file and scans the remaining lines efficiently.
 * Avoids reading the entire file into memory as a string.
 */
async function readSessionFileFast(
  filePath: string
): Promise<({ firstLine: string } & TranscriptScan) | null> {
  const read = async (): Promise<
    ({ firstLine: string } & TranscriptScan) | null
  > => {
    const firstLine = await readFirstJsonlLine(filePath, {
      chunkSize: FIRST_LINE_READ_BYTES,
    });
    if (firstLine === null) return null;

    return { firstLine, ...(await scanTranscript(filePath)) };
  };

  try {
    return await retryOnTransientFsError(read);
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }
    throw error;
  }
}

type DraftSettingsCheck =
  | { state: 'absent' }
  | { state: 'unreadable' }
  | { state: 'present'; raw: unknown };

/**
 * Settings read for the deletion predicate. Only a confirmed-missing file
 * counts as "no settings" here; any other read failure or unparseable JSON
 * reports `unreadable` so the caller refuses to delete.
 *
 * The draft check's warnings fire once per process: every listing and draft
 * check meets the same malformed file again, so a warning per call repeats
 * for as long as the file stays broken. The session named is the first one
 * met, and the error is reduced to its kind, because a parse error's message
 * can quote the file and a read error's names its path.
 */
async function readSettingsForDraftCheck(
  sessionId: string,
  settingsPath: string
): Promise<DraftSettingsCheck> {
  let content: string;
  try {
    content = await retryOnTransientFsError(() =>
      fs.promises.readFile(settingsPath, 'utf-8')
    );
  } catch (error) {
    if (isMissingFileError(error)) {
      return { state: 'absent' };
    }
    logWarnOnce(
      'session-index-cache-draft-settings-unreadable',
      '[Daemon] Session index cache draft check could not read settings',
      { sessionId: loggableSessionId(sessionId), reason: getErrorKind(error) }
    );
    return { state: 'unreadable' };
  }
  try {
    return { state: 'present', raw: JSON.parse(content) };
  } catch (error) {
    logWarnOnce(
      'session-index-cache-draft-settings-invalid',
      '[Daemon] Session index cache draft check could not parse settings',
      { sessionId: loggableSessionId(sessionId), reason: getErrorKind(error) }
    );
    return { state: 'unreadable' };
  }
}

const RawDraftSettingsSchema = z.object({
  tags: z.array(z.unknown()).optional(),
  tokenUsage: z.record(z.unknown()).optional(),
});

/**
 * True only when the raw settings object provably carries no tags and no
 * recorded token usage. Deliberately checks the raw JSON instead of
 * SettingsMetadataSchema: that schema's .catch(undefined) would silently drop
 * a corrupted tags/tokenUsage field and let deletion proceed.
 */
function draftSettingsProveEmpty(raw: unknown): boolean {
  const parsed = RawDraftSettingsSchema.safeParse(raw);
  if (!parsed.success) {
    return false;
  }
  if (parsed.data.tags?.length) {
    return false;
  }
  const tokenUsage = parsed.data.tokenUsage;
  if (tokenUsage) {
    for (const value of Object.values(tokenUsage)) {
      if (typeof value !== 'number' || value > 0) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Scans the sessions directory for all .jsonl files.
 * Returns file paths and session IDs without reading content.
 */
function scanSessionFiles({
  throwOnError = false,
}: { throwOnError?: boolean } = {}): Array<{
  sessionId: string;
  filePath: string;
}> {
  const sessionsDir = getSessionsDir();
  const result: Array<{ sessionId: string; filePath: string }> = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch (error) {
    if (isMissingFileError(error)) {
      return [];
    }
    if (throwOnError) {
      throw error;
    }
    logWarn('[Daemon] Session index cache failed to scan sessions directory', {
      cause: error,
    });
    return [];
  }

  // Global session files
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      result.push({
        sessionId: entry.name.replace('.jsonl', ''),
        filePath: path.join(sessionsDir, entry.name),
      });
    }
  }

  // Project-specific directories (start with '-')
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.startsWith('-')) {
      try {
        const projectFiles = fs.readdirSync(
          path.join(sessionsDir, entry.name),
          {
            withFileTypes: true,
          }
        );
        for (const pf of projectFiles) {
          if (pf.isFile() && pf.name.endsWith('.jsonl')) {
            result.push({
              sessionId: pf.name.replace('.jsonl', ''),
              filePath: path.join(sessionsDir, entry.name, pf.name),
            });
          }
        }
      } catch (error) {
        if (throwOnError) {
          throw error;
        }
        // Routine index refreshes skip unreadable directories.
        logWarn(
          '[Daemon] Session index cache failed to read session directory',
          {
            cause: error,
          }
        );
      }
    }
  }

  return result;
}

/**
 * Read only the metadata needed to prove whether a session references a
 * worktree. Any unreadable or malformed metadata rejects the whole inventory;
 * unlike the sidebar index, this must never turn uncertainty into absence.
 */
async function buildStrictInventoryEntry(
  sessionId: string,
  filePath: string
): Promise<SessionIndexEntry> {
  const settingsPath = getSessionSettingsPath(filePath);
  const [stats, firstLine, settingsCheck] = await Promise.all([
    statSessionFile(filePath),
    retryOnTransientFsError(() =>
      readFirstJsonlLine(filePath, { chunkSize: FIRST_LINE_READ_BYTES })
    ),
    readSettingsForDraftCheck(sessionId, settingsPath),
  ]);
  if (settingsCheck.state === 'unreadable') {
    throw new MetaError('Failed to read session settings');
  }
  if (!stats || !firstLine) {
    throw new MetaError('Session changed during strict inventory');
  }
  const summary = SessionSummaryEventSchema.parse(JSON.parse(firstLine));
  const settings =
    settingsCheck.state === 'present'
      ? StrictInventorySettingsSchema.parse(settingsCheck.raw)
      : undefined;
  return {
    sessionId,
    hostId: summary.hostId,
    mtime: stats.mtimeMs,
    title: summary.title,
    cwd: summary.cwd,
    messagesCount: 0,
    archivedAt: settings?.archivedAt,
    callingSessionId: summary.callingSessionId,
    callingToolUseId: summary.callingToolUseId,
    organizationId: summary.organizationId,
    tags: settings?.tags,
    worktree: settings?.worktree,
    artifacts: settings?.artifacts,
  };
}

/**
 * Simple bounded concurrency runner.
 */
async function runPool(
  tasks: Array<() => Promise<void>>,
  concurrency: number
): Promise<void> {
  let i = 0;
  const run = async () => {
    while (i < tasks.length) {
      const task = tasks[i++]!;
      await task();
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, tasks.length) }, () => run())
  );
}

/**
 * A session index row as the daemon lists it, or undefined for a session it
 * leaves out: one under `sessions/btw/`, or an empty one. The empty-session
 * rule is the CLI picker's, so both list the same sessions.
 */
function toSessionIndexEntry(
  indexed: IndexedSessionEntry
): SessionIndexEntry | undefined {
  if (
    indexed.projectKey === BTW_SESSION_PROJECT_KEY ||
    indexed.messagesCount === 0 ||
    indexed.hasUserVisibleMessages === false
  ) {
    return undefined;
  }
  return {
    sessionId: indexed.sessionId,
    hostId: indexed.hostId,
    createdAt: indexed.firstEventAtMs,
    mtime: indexed.modifiedTimeMs ?? indexed.firstEventAtMs ?? 0,
    settingsMtime: indexed.settingsMtimeMs,
    title: indexed.title,
    cwd: indexed.cwd,
    messagesCount: indexed.messagesCount,
    archivedAt: indexed.archivedAt,
    callingSessionId: indexed.callingSessionId,
    callingToolUseId: indexed.callingToolUseId,
    organizationId: indexed.orgId,
    tags: indexed.sessionTags.map((tag) => ({ ...tag })),
    worktree: indexed.worktree,
    artifacts: indexed.artifacts ? [...indexed.artifacts] : undefined,
  };
}

/**
 * The daemon's session list, read from the session index, which every writer
 * keeps current, so nothing here scans or persists. Daemon edits to a session's
 * files go through none of the CLI's mutation hooks, so `invalidate` re-reads
 * the session into the index. `getAllStrict` is the one direct scan, kept for
 * destructive reconciliation.
 */
class SessionIndexCache {
  /** Each session's transcript path, as of the last listing. */
  private filePathBySessionId = new Map<string, string>();

  private indexedRead:
    | {
        readonly rows: readonly IndexedSessionEntry[];
        readonly entries: readonly SessionIndexEntry[];
      }
    | undefined;

  /** Rejects when the index cannot be read: there is no scan to fall back to. */
  async getAll(): Promise<SessionIndexEntry[]> {
    const indexed = await listSessionEntriesFromIndex();
    // The store hands back the same rows until one changes; see
    // `listSessionEntries`.
    if (this.indexedRead?.rows !== indexed) {
      this.filePathBySessionId = new Map(
        indexed.map((entry) => [entry.sessionId, entry.transcriptPath])
      );
      this.indexedRead = {
        rows: indexed,
        // Newest first, the order the session list sorts into. A client syncs
        // page by page and each page sorts every entry, so sorting once here
        // turns that per-page sort into a single pass over sorted entries.
        entries: indexed
          .flatMap((row) => {
            const entry = toSessionIndexEntry(row);
            return entry ? [entry] : [];
          })
          .sort((a, b) => b.mtime - a.mtime),
      };
    }
    return [...this.indexedRead.entries];
  }

  /**
   * Read a complete, uncached inventory for destructive reconciliation.
   * Unlike the sidebar listing, any unreadable directory, transcript, or session
   * summary rejects the scan so absence can never become deletion authority.
   */
  async getAllStrict(): Promise<SessionIndexEntry[]> {
    const files = scanSessionFiles({ throwOnError: true });
    const entries: SessionIndexEntry[] = [];
    const tasks = files.map(({ sessionId, filePath }) => async () => {
      const entry = await buildStrictInventoryEntry(sessionId, filePath);
      entries.push(entry);
    });
    await runPool(tasks, FILE_READ_CONCURRENCY);
    return entries;
  }

  /**
   * Re-read one session into the index after the daemon changed its files.
   * Never rejects: callers fire and forget it, and the next refresh repairs a
   * re-read that failed.
   */
  async invalidate(sessionId: string): Promise<void> {
    try {
      // The last listing's path can be stale: promoting a /btw fork moves its
      // files out of `sessions/btw/` before invalidating.
      const known = this.filePathBySessionId.get(sessionId);
      const filePath =
        known !== undefined && fs.existsSync(known)
          ? known
          : scanSessionFiles().find((f) => f.sessionId === sessionId)?.filePath;
      if (filePath) await noteSessionFilesChanged(filePath);
    } catch (error) {
      logWarn('[Daemon] Session index cache failed to reindex session', {
        sessionId,
        cause: error,
      });
    }
  }
}

/** Singleton instance */
export const sessionIndexCache = new SessionIndexCache();

/**
 * Deletes a session's transcript and settings files if the session is an
 * empty draft: no real conversation content (only the session_start summary
 * and sideband hook receipts), no parent/delegation links, no manually set
 * title, no tags, and zero recorded token usage.
 *
 * Desktop pre-initializes a draft session before the first prompt; a draft
 * abandoned before receiving a real user message would otherwise persist on
 * disk forever. Callers invoke this after the session's worker process has
 * been closed so the worker cannot write to the files afterwards.
 *
 * Returns true when the session files were deleted.
 */
export async function deleteSessionIfEmptyDraft(
  sessionId: string
): Promise<boolean> {
  try {
    const filePath = scanSessionFiles().find(
      (file) => file.sessionId === sessionId
    )?.filePath;
    if (!filePath) return false;

    const fileData = await readSessionFileFast(filePath);
    if (!fileData || fileData.hasRealContent) return false;

    let summary: SessionSummaryEvent;
    try {
      summary = SessionSummaryEventSchema.parse(JSON.parse(fileData.firstLine));
    } catch (error) {
      // Not provably an empty draft without a readable summary; keep it.
      logWarnOnce(
        'session-index-cache-draft-summary-invalid',
        '[Daemon] Session index cache draft check could not parse summary',
        { sessionId: loggableSessionId(sessionId), reason: getErrorKind(error) }
      );
      return false;
    }
    if (
      summary.parent ||
      summary.callingSessionId ||
      summary.isSessionTitleManuallySet
    ) {
      return false;
    }

    const settingsPath = getSessionSettingsPath(filePath);
    const settingsCheck = await readSettingsForDraftCheck(
      sessionId,
      settingsPath
    );
    if (settingsCheck.state === 'unreadable') return false;
    if (
      settingsCheck.state === 'present' &&
      !draftSettingsProveEmpty(settingsCheck.raw)
    ) {
      return false;
    }

    await fs.promises.rm(filePath, { force: true });
    await fs.promises.rm(settingsPath, { force: true });
    await sessionIndexCache.invalidate(sessionId);
    logInfo('[Daemon] Session index cache deleted empty draft session', {
      sessionId,
    });
    return true;
  } catch (error) {
    logWarn(
      '[Daemon] Session index cache failed to delete empty draft session',
      {
        sessionId,
        cause: error,
      }
    );
    return false;
  }
}
