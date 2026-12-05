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
import { getFactoryHome } from '@factory/runtime/cli';
import { withFileLockSyncSection } from '@factory/runtime/file-lock';
import {
  BTW_SESSION_PROJECT_KEY,
  listSessionEntriesFromIndex,
  loggableSessionId,
  noteSessionFilesChanged,
  type IndexedSessionEntry,
} from '@factory/runtime/session-index';
import {
  readFirstJsonlLine,
  sessionFilePathsForProjectKey,
} from '@factory/runtime/session-paths';
import { readSessionStartRecord } from '@factory/runtime/session-paths/summary';
import { getFactoryDirName } from '@factory/utils/environment';
import { getErrorKind, isErrnoException } from '@factory/utils/errors';
import { mapConcurrently } from '@factory/utils/promise';
import { hasBtwForkSessionTag } from '@factory/utils/session';

import { SessionInventoryFailure, SessionInventoryFinding } from './enums';
import { SessionInventoryError } from './errors';
import { InventorySummarySchema, SalvagedWorktreePathSchema } from './schemas';

import type {
  InventoriedSession,
  SessionIndexEntry,
  SessionInventory,
} from './types';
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

/**
 * How recently changed a transcript with no `session_start` may still be one
 * mid-write: a write in place empties the file before refilling it.
 */
const TRANSCRIPT_SETTLE_MS = 10_000;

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
 * What kind of damage unparseable settings show, which tells a write that
 * never landed (empty, or the zero fill a crash leaves behind a rename) from
 * one cut short and from a file written wrong.
 */
function unparseableSettingsShape(
  content: string
): 'empty' | 'nul_bytes' | 'truncated' | 'malformed' {
  if (content.trim() === '') return 'empty';
  const text = content.replaceAll('\0', '').trim();
  if (text === '') return 'nul_bytes';
  return text.startsWith('{') && !text.endsWith('}')
    ? 'truncated'
    : 'malformed';
}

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
      {
        sessionId: loggableSessionId(sessionId),
        reason: getErrorKind(error),
        subtype: unparseableSettingsShape(content),
      }
    );
    return { state: 'unreadable' };
  }
}

type InventorySettings =
  | { state: 'absent' }
  | { state: 'usable'; settings: z.infer<typeof StrictInventorySettingsSchema> }
  | { state: 'unusable'; worktreePath: string | undefined };

/**
 * Settings as the deletion inventory uses them. A file that cannot be read,
 * parsed, or validated is `unusable` rather than absent: what it recorded is
 * unknown, apart from a worktree path when one can still be picked out.
 */
async function readInventorySettings(
  sessionId: string,
  settingsPath: string
): Promise<InventorySettings> {
  const check = await readSettingsForDraftCheck(sessionId, settingsPath);
  if (check.state === 'absent') {
    return check;
  }
  if (check.state === 'unreadable') {
    return { state: 'unusable', worktreePath: undefined };
  }
  const settings = StrictInventorySettingsSchema.safeParse(check.raw);
  if (settings.success) {
    return { state: 'usable', settings: settings.data };
  }
  const salvaged = SalvagedWorktreePathSchema.safeParse(check.raw);
  return {
    state: 'unusable',
    worktreePath: salvaged.success ? salvaged.data.worktree.path : undefined,
  };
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

/** Every session file an inventory accounts for, or a rejection. */
function scanInventoryFiles(): ReturnType<typeof scanSessionFiles> {
  try {
    return scanSessionFiles({ throwOnError: true });
  } catch (error) {
    throw new SessionInventoryError(
      SessionInventoryFailure.DirectoryUnreadable,
      { cause: error }
    );
  }
}

/**
 * Read what one session file says about the worktrees it runs in, and name
 * each state that keeps the read from being a plain one. The file decides for
 * itself only: uncertainty about it never becomes absence, and never spreads
 * to the sessions around it either.
 *
 * - No `session_start` record anywhere: no client can load the file, so it is
 *   not a session, unless it changed moments ago and may be mid-write, which
 *   fails the inventory. Its settings still count for the worktree they name:
 *   a process that loaded the session before the record was lost may be
 *   running there yet.
 * - A `session_start` the summary schema rejects: still a session, placed by
 *   the directories it names.
 * - Settings that cannot be used: an unarchived session wherever its summary
 *   places it, and at any worktree path the settings still show.
 */
async function readInventoriedSession(
  sessionId: string,
  filePath: string
): Promise<{
  session: InventoriedSession | undefined;
  findings: SessionInventoryFinding[];
}> {
  let found: { record: unknown } | undefined;
  let settings: InventorySettings;
  let stats: fs.Stats;
  try {
    [found, settings] = await Promise.all([
      retryOnTransientFsError(() => readSessionStartRecord(filePath)),
      readInventorySettings(sessionId, getSessionSettingsPath(filePath)),
    ]);
    // Taken after the read, so a truncation the read saw shows in the times.
    stats = await retryOnTransientFsError(() => fs.promises.stat(filePath));
  } catch (error) {
    if (isMissingFileError(error)) {
      return {
        session: undefined,
        findings: [SessionInventoryFinding.Vanished],
      };
    }
    throw new SessionInventoryError(
      SessionInventoryFailure.TranscriptUnreadable,
      { cause: error }
    );
  }
  if (!found) {
    // The change time counts as well: a rewrite that puts the old mtime back
    // once the file is refilled cannot do the same to it.
    const now = Date.now();
    if (
      [stats.mtimeMs, stats.ctimeMs].some(
        (changedAt) => Math.abs(now - changedAt) < TRANSCRIPT_SETTLE_MS
      )
    ) {
      throw new SessionInventoryError(
        SessionInventoryFailure.TranscriptChanging
      );
    }
  }

  const findings: SessionInventoryFinding[] = [];
  let summary: Partial<SessionSummaryEvent> = {};
  if (found) {
    const validSummary = SessionSummaryEventSchema.safeParse(found.record);
    if (!validSummary.success) {
      findings.push(SessionInventoryFinding.SummaryInvalid);
    }
    summary = validSummary.success
      ? validSummary.data
      : InventorySummarySchema.parse(found.record);
  } else {
    findings.push(SessionInventoryFinding.NoSessionStart);
  }
  if (settings.state === 'unusable') {
    findings.push(SessionInventoryFinding.SettingsUnusable);
  }
  const recorded = settings.state === 'usable' ? settings.settings : undefined;
  const otherDirectories = [
    summary.lastCwd,
    settings.state === 'unusable' ? settings.worktreePath : undefined,
  ].filter(
    (directory): directory is string =>
      directory !== undefined && directory !== summary.cwd
  );
  if (!found && !recorded?.worktree?.path && otherDirectories.length === 0) {
    return { session: undefined, findings };
  }
  return {
    session: {
      sessionId,
      hostId: summary.hostId,
      mtime: stats.mtimeMs,
      title: summary.title,
      cwd: summary.cwd,
      messagesCount: 0,
      archivedAt: recorded?.archivedAt,
      callingSessionId: summary.callingSessionId,
      callingToolUseId: summary.callingToolUseId,
      organizationId: summary.organizationId,
      tags: recorded?.tags,
      worktree: recorded?.worktree,
      artifacts: recorded?.artifacts,
      ...(otherDirectories.length > 0 && { otherDirectories }),
      ...(settings.state === 'unusable' && { settingsUnusable: true }),
    },
    findings,
  };
}

/**
 * Whether the daemon leaves a session out of its list for being empty. The
 * rule is the CLI picker's, so both list the same sessions.
 */
function isEmpty(indexed: IndexedSessionEntry): boolean {
  return (
    indexed.messagesCount === 0 || indexed.hasUserVisibleMessages === false
  );
}

/** A session index row as the daemon lists it. */
function toSessionIndexEntry(indexed: IndexedSessionEntry): SessionIndexEntry {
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
 * the session into the index. `readInventory` and `readSession` read session
 * files directly, for deciding whether a worktree may be deleted.
 */
class SessionIndexCache {
  /** Each session's transcript path, as of the last listing. */
  private filePathBySessionId = new Map<string, string>();

  private indexedRead:
    | {
        readonly rows: readonly IndexedSessionEntry[];
        readonly entries: readonly SessionIndexEntry[];
        readonly emptyEntries: readonly SessionIndexEntry[];
      }
    | undefined;

  private async read(): Promise<NonNullable<SessionIndexCache['indexedRead']>> {
    const indexed = await listSessionEntriesFromIndex();
    // The store hands back the same rows until one changes; see
    // `listSessionEntries`.
    if (this.indexedRead?.rows !== indexed) {
      this.filePathBySessionId = new Map(
        indexed.map((entry) => [entry.sessionId, entry.transcriptPath])
      );
      // /btw forks under `sessions/btw/` are never listed.
      const listable = indexed.filter(
        (row) => row.projectKey !== BTW_SESSION_PROJECT_KEY
      );
      this.indexedRead = {
        rows: indexed,
        // Newest first, the order the session list sorts into. A client syncs
        // page by page and each page sorts every entry, so sorting once here
        // turns that per-page sort into a single pass over sorted entries.
        entries: listable
          .filter((row) => !isEmpty(row))
          .map(toSessionIndexEntry)
          .sort((a, b) => b.mtime - a.mtime),
        emptyEntries: listable.filter(isEmpty).map(toSessionIndexEntry),
      };
    }
    return this.indexedRead;
  }

  /** Rejects when the index cannot be read: there is no scan to fall back to. */
  async getAll(): Promise<SessionIndexEntry[]> {
    return [...(await this.read()).entries];
  }

  /**
   * The empty sessions `getAll` leaves out. A session can own files before
   * its first message, such as a mission folder, and whoever lists those
   * needs the session's archive state and organization.
   */
  async getEmpty(): Promise<SessionIndexEntry[]> {
    return [...(await this.read()).emptyEntries];
  }

  /**
   * Read a complete, uncached inventory for deciding whether a worktree may
   * be deleted. Every session file is accounted for: counted as a session,
   * or left out for a reason `findings` counts; see `readInventoriedSession`.
   * Rejects with a `SessionInventoryError` when a directory or transcript
   * cannot be read or is still being written, so a file the scan could not
   * see into never reads as a session that is not there.
   */
  async readInventory(): Promise<SessionInventory> {
    const files = scanInventoryFiles();
    const reads = await mapConcurrently(
      files,
      FILE_READ_CONCURRENCY,
      ({ sessionId, filePath }) => readInventoriedSession(sessionId, filePath)
    );
    const sessions: InventoriedSession[] = [];
    const findings = new Map<SessionInventoryFinding, number>();
    for (const read of reads) {
      if (read.session) {
        sessions.push(read.session);
      }
      for (const finding of read.findings) {
        findings.set(finding, (findings.get(finding) ?? 0) + 1);
      }
    }
    return { sessions, findings, fileCount: files.length };
  }

  /**
   * Read one session as `readInventory` lists it: the first file of that id
   * that reads as a session, read the same way, with no file of another id
   * opened. Undefined when the inventory would not list it; rejects as
   * `readInventory` does when a directory or a transcript of that id cannot
   * be read, or one is still being written.
   */
  async readSession(
    sessionId: string
  ): Promise<InventoriedSession | undefined> {
    const reads = await mapConcurrently(
      scanInventoryFiles().filter((file) => file.sessionId === sessionId),
      FILE_READ_CONCURRENCY,
      ({ filePath }) => readInventoriedSession(sessionId, filePath)
    );
    return reads.find((read) => read.session)?.session;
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

function isSameFile(
  proven: fs.Stats | null,
  current: fs.Stats | undefined
): boolean {
  if (proven === null || current === undefined) {
    return proven === null && current === undefined;
  }
  return (
    proven.ino === current.ino &&
    proven.size === current.size &&
    proven.mtimeMs === current.mtimeMs
  );
}

/**
 * Removes a session's transcript and sidecars inside the lock a creator of
 * the ID holds while it writes them, and only while the transcript is the
 * one `proven` was taken from before it was proved deletable (`null`:
 * there was none). A creator that wrote meanwhile keeps its files.
 * `onTranscriptRemoved` runs in the step that removed a transcript, so no
 * start opens the session between the removal and what the caller ends.
 */
async function removeSessionFiles({
  transcriptPath,
  proven,
  sidecarPaths,
  isSessionInUse,
  onTranscriptRemoved,
}: {
  transcriptPath: string;
  proven: fs.Stats | null;
  sidecarPaths: readonly string[];
  isSessionInUse?: () => boolean;
  onTranscriptRemoved: () => void;
}): Promise<boolean> {
  return withFileLockSyncSection(`${transcriptPath}.lock`, () => {
    const current = fs.statSync(transcriptPath, { throwIfNoEntry: false });
    if (isSessionInUse?.() || !isSameFile(proven, current)) return false;
    if (current) {
      fs.unlinkSync(transcriptPath);
      onTranscriptRemoved();
    }
    for (const sidecarPath of sidecarPaths) {
      fs.rmSync(sidecarPath, { force: true });
    }
    return true;
  });
}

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
  sessionId: string,
  onTranscriptRemoved: () => void
): Promise<boolean> {
  try {
    const filePath = scanSessionFiles().find(
      (file) => file.sessionId === sessionId
    )?.filePath;
    if (!filePath) return false;
    const proven = await statSessionFile(filePath);
    if (!proven) return false;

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

    const removed = await removeSessionFiles({
      transcriptPath: filePath,
      proven,
      sidecarPaths: [settingsPath],
      onTranscriptRemoved,
    });
    if (!removed) return false;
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

/** Side-chat fork files untouched for this long are swept at daemon start. */
const ORPHANED_BTW_FORK_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const SETTINGS_SUFFIX = '.settings.json';
const SETTINGS_BACKUP_SUFFIX = `${SETTINGS_SUFFIX}.bak`;

function getBtwSessionsDir(): string {
  return path.join(getSessionsDir(), BTW_SESSION_PROJECT_KEY);
}

/**
 * Whether a settings file (or its backup) is readable and its own tags
 * include btw-fork. Anything else, including a missing file, is not proof.
 */
async function settingsFileCarriesBtwForkTag(
  sessionId: string,
  settingsPath: string
): Promise<boolean> {
  const settingsCheck = await readSettingsForDraftCheck(
    sessionId,
    settingsPath
  );
  if (settingsCheck.state !== 'present') return false;
  const parsed = SettingsMetadataSchema.safeParse(settingsCheck.raw);
  return parsed.success && hasBtwForkSessionTag(parsed.data.tags);
}

async function removeFiles(filePaths: readonly string[]): Promise<void> {
  for (const filePath of filePaths) {
    await fs.promises.rm(filePath, { force: true });
  }
}

/**
 * Deletes a side-chat fork's transcript, settings and settings backup from
 * `sessions/btw/`, only when its settings file carries the btw-fork tag.
 * A promoted fork has neither: promotion clears the tag and moves its files
 * out of `sessions/btw/`. Callers invoke this after the session's worker
 * process has been closed so the worker cannot write to the files afterwards.
 *
 * Returns true when the files were deleted.
 */
export async function deleteBtwForkSessionFiles(
  sessionId: string,
  isSessionInUse: (id: string) => boolean,
  onTranscriptRemoved: () => void
): Promise<boolean> {
  try {
    // The id comes from a client. The resolver rejects any id with a
    // separator, so an alias such as `./victim` cannot reach a fork whose
    // access checks and registry entries are keyed by its canonical id.
    const paths = sessionFilePathsForProjectKey({
      sessionsDir: getSessionsDir(),
      projectKey: BTW_SESSION_PROJECT_KEY,
      sessionId,
    });
    if (!paths) return false;
    const { transcriptPath: filePath, settingsPath } = paths;
    const proven = await statSessionFile(filePath);
    if (!(await settingsFileCarriesBtwForkTag(sessionId, settingsPath))) {
      return false;
    }
    const removed = await removeSessionFiles({
      transcriptPath: filePath,
      proven,
      sidecarPaths: [settingsPath, `${settingsPath}.bak`],
      isSessionInUse: () => isSessionInUse(sessionId),
      onTranscriptRemoved,
    });
    if (!removed) return false;
    logInfo('[Daemon] Session index cache deleted btw fork session files', {
      sessionId,
    });
    return true;
  } catch (error) {
    logWarn(
      '[Daemon] Session index cache failed to delete btw fork session files',
      {
        sessionId,
        cause: error,
      }
    );
    return false;
  }
}

function btwForkFileSessionId(fileName: string): string | null {
  for (const suffix of ['.jsonl', SETTINGS_BACKUP_SUFFIX, SETTINGS_SUFFIX]) {
    if (fileName.endsWith(suffix) && fileName.length > suffix.length) {
      return fileName.slice(0, -suffix.length);
    }
  }
  return null;
}

/**
 * Deletes side-chat fork files a client never closed with
 * `deleteBtwForkFiles` (a crash, an older client, a dropped connection).
 * A fork is swept only when it is not loaded or loading in this daemon
 * (checked again right before its files are removed), its settings carry the
 * btw-fork tag, and its transcript has not changed for
 * {@link ORPHANED_BTW_FORK_MAX_AGE_MS}; the age also protects a fork another
 * daemon process still has open. Settings or backups left in `sessions/btw/`
 * without a transcript (promotion on older daemons left the settings backup
 * behind) are swept by the same age and tag rules, each file on its own tags.
 *
 * Never rejects.
 */
export async function sweepOrphanedBtwForkSessions({
  isSessionLoaded,
  onTranscriptRemoved,
  now = Date.now(),
}: {
  isSessionLoaded: (sessionId: string) => boolean;
  onTranscriptRemoved: (sessionId: string) => void;
  now?: number;
}): Promise<void> {
  const btwDir = getBtwSessionsDir();
  let fileNames: string[];
  try {
    fileNames = (await fs.promises.readdir(btwDir, { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
  } catch (error) {
    if (!isMissingFileError(error)) {
      logWarn('[Daemon] Session index cache failed to list btw fork sessions', {
        cause: error,
      });
    }
    return;
  }

  const fileNamesBySessionId = new Map<string, string[]>();
  for (const fileName of fileNames) {
    const sessionId = btwForkFileSessionId(fileName);
    if (sessionId === null) continue;
    const names = fileNamesBySessionId.get(sessionId) ?? [];
    names.push(fileName);
    fileNamesBySessionId.set(sessionId, names);
  }

  const isStale = async (filePath: string): Promise<boolean> => {
    const stats = await statSessionFile(filePath);
    return stats !== null && now - stats.mtimeMs > ORPHANED_BTW_FORK_MAX_AGE_MS;
  };

  let swept = 0;
  for (const [sessionId, names] of fileNamesBySessionId) {
    if (isSessionLoaded(sessionId)) continue;
    try {
      const transcriptPath = path.join(btwDir, `${sessionId}.jsonl`);
      if (names.includes(`${sessionId}.jsonl`)) {
        if (!(await isStale(transcriptPath))) continue;
        if (
          await deleteBtwForkSessionFiles(sessionId, isSessionLoaded, () =>
            onTranscriptRemoved(sessionId)
          )
        ) {
          swept++;
        }
        continue;
      }
      const leftovers: string[] = [];
      for (const name of names) {
        const filePath = path.join(btwDir, name);
        if (
          (await isStale(filePath)) &&
          (await settingsFileCarriesBtwForkTag(sessionId, filePath))
        ) {
          leftovers.push(filePath);
        }
      }
      if (leftovers.length === 0 || isSessionLoaded(sessionId)) continue;
      await removeFiles(leftovers);
      swept++;
    } catch (error) {
      logWarn('[Daemon] Session index cache failed to sweep btw fork session', {
        sessionId,
        cause: error,
      });
    }
  }
  if (swept > 0) {
    logInfo('[Daemon] Session index cache swept orphaned btw fork sessions', {
      count: swept,
    });
  }
}
