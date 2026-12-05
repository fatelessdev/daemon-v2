import { basename, dirname, join } from 'node:path';

import {
  ExternalImportLossCode,
  ExternalImportReasonCode,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';
import { isRecord, tryParseJson } from '@factory/utils/json';

import { SourceReadRefusal } from '../../errors';
import { addLoss } from '../../normalize/normalize';
import { parseTimeMs } from '../fields';
import { throwIfCancelled } from '../read-fs';
import {
  CODEX_MIGRATION_FOLDER,
  CODEX_MIGRATION_JOURNAL_SUFFIX,
  CODEX_SESSION_INDEX_FILE,
  CODEX_SIDE_FILE_MAX_BYTES,
} from './constants';
import { CodexFirstLineKind, CodexSessionFolder } from './enums';
import { CodexReadFailure } from './errors';
import { parseSessionMeta } from './records';
import { RolloutLineSchema, SessionIndexLineSchema } from './schemas';
import { decodeZstdStream } from './zstd';

import type {
  ImporterHost,
  ListContext,
  LossCounts,
  SourceRoot,
} from '../../types';
import type {
  CodexFileRead,
  CodexLine,
  CodexListedFile,
  CodexRecord,
  CodexRootListing,
} from './types';

const UUID =
  '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const ROLLOUT_NAME = /^rollout-.+\.jsonl(\.zst)?$/;
const THREAD_IN_NAME = new RegExp(
  `-(${UUID})(?:_([0-9A-Za-z-]+))?\\.jsonl(?:\\.zst)?$`
);
const ZST_SUFFIX = '.zst';
const YEAR = /^\d{4}$/;
const MONTH_OR_DAY = /^\d{2}$/;
const SIDE_FILE_MAX_LINE_BYTES = 1024 * 1024;

/** A refusal other than cancellation means "nothing here" to a listing. */
async function namesIn(
  host: ImporterHost,
  root: SourceRoot,
  path: string
): Promise<string[]> {
  try {
    return await host.readSource.readDir(root, path);
  } catch (error) {
    if (
      !(error instanceof SourceReadRefusal) ||
      error.reason === ExternalImportReasonCode.Cancelled
    ) {
      throw error;
    }
    if (error.reason !== ExternalImportReasonCode.NotFound) {
      logWarn('[ExternalImport] Codex folder not listed', {
        reason: error.reason,
      });
    }
    return [];
  }
}

/** Temporary files of Codex's compression and migration are never sessions. */
function isRolloutName(name: string): boolean {
  return (
    ROLLOUT_NAME.test(name) &&
    !name.startsWith('.') &&
    !name.startsWith('rollout-compress-')
  );
}

/** The thread id and the rollout id a file name carries. */
export function idsFromName(name: string): {
  threadId?: string;
  rolloutId?: string;
} {
  const match = THREAD_IN_NAME.exec(name);
  if (!match) return {};
  const [, threadId, suffix] = match;
  return { threadId, rolloutId: suffix ?? threadId };
}

/** The other form of a rollout path: with `.zst` added or removed. */
function siblingPathOf(path: string): string {
  return path.endsWith(ZST_SUFFIX)
    ? path.slice(0, -ZST_SUFFIX.length)
    : `${path}${ZST_SUFFIX}`;
}

async function listFolder(
  host: ImporterHost,
  root: SourceRoot,
  folderPath: string,
  folderNames: readonly string[],
  folder: CodexSessionFolder,
  ctx: Pick<ListContext, 'signal' | 'deadline'>
): Promise<CodexListedFile[]> {
  const logical = new Map<string, string[]>();
  for (const name of folderNames.filter(isRolloutName)) {
    const key = name.endsWith(ZST_SUFFIX)
      ? name.slice(0, -ZST_SUFFIX.length)
      : name;
    const forms = logical.get(key);
    if (forms) forms.push(name);
    else logical.set(key, [name]);
  }
  const files: CodexListedFile[] = [];
  for (const [logicalName, forms] of logical) {
    throwIfCancelled(ctx.signal);
    ctx.deadline.touch();
    // The plain form wins; the compressed form is read only when it is alone.
    const ordered = forms.includes(logicalName)
      ? [logicalName, ...forms.filter((name) => name !== logicalName)]
      : forms;
    for (const name of ordered) {
      const path = join(folderPath, name);
      try {
        const entry = await host.readSource.stat(root, path);
        if (!entry.isFile) continue;
        files.push({
          root,
          path,
          siblingPath: siblingPathOf(path),
          logicalName,
          folder,
          ...idsFromName(name),
          sizeBytes: entry.sizeBytes,
          mtimeMs: entry.mtimeMs,
        });
        break;
      } catch (error) {
        if (
          error instanceof SourceReadRefusal &&
          error.reason !== ExternalImportReasonCode.Cancelled
        ) {
          continue;
        }
        throw error;
      }
    }
  }
  return files;
}

/**
 * The rollouts below one Codex home, found by name in the two session
 * folders and measured without being opened.
 */
export async function listCodexRoot(
  host: ImporterHost,
  root: SourceRoot,
  ctx: Pick<ListContext, 'signal' | 'deadline'>
): Promise<CodexRootListing> {
  const files: CodexListedFile[] = [];
  const sessions = join(root.path, CodexSessionFolder.Sessions);
  const archived = join(root.path, CodexSessionFolder.Archived);
  // A session folder that exists but cannot be listed refuses the root
  // unless the other one could be listed, so an unreadable store is not
  // reported as an empty one.
  let refusal: SourceReadRefusal | undefined;
  let listedStores = 0;
  const storeNames = async (path: string): Promise<string[]> => {
    try {
      const names = await host.readSource.readDir(root, path);
      listedStores++;
      return names;
    } catch (error) {
      if (
        !(error instanceof SourceReadRefusal) ||
        error.reason === ExternalImportReasonCode.Cancelled
      ) {
        throw error;
      }
      if (error.reason !== ExternalImportReasonCode.NotFound) {
        refusal ??= error;
        logWarn('[ExternalImport] Codex session store not listed', {
          reason: error.reason,
        });
      }
      return [];
    }
  };
  const years = await storeNames(sessions);
  const archivedNames = await storeNames(archived);
  if (refusal && listedStores === 0) throw refusal;
  for (const year of years) {
    if (!YEAR.test(year)) continue;
    for (const month of await namesIn(host, root, join(sessions, year))) {
      if (!MONTH_OR_DAY.test(month)) continue;
      const monthPath = join(sessions, year, month);
      for (const day of await namesIn(host, root, monthPath)) {
        if (!MONTH_OR_DAY.test(day)) continue;
        throwIfCancelled(ctx.signal);
        const dayPath = join(monthPath, day);
        files.push(
          ...(await listFolder(
            host,
            root,
            dayPath,
            await namesIn(host, root, dayPath),
            CodexSessionFolder.Sessions,
            ctx
          ))
        );
      }
    }
  }
  files.push(
    ...(await listFolder(
      host,
      root,
      archived,
      archivedNames,
      CodexSessionFolder.Archived,
      ctx
    ))
  );
  const byThread = new Map<string, CodexListedFile[]>();
  const byRolloutId = new Map<string, CodexListedFile[]>();
  const byPath = new Map<string, CodexListedFile>();
  for (const file of files) {
    byPath.set(file.path, file);
    const threadKey = file.threadId ?? file.path;
    const sameThread = byThread.get(threadKey);
    if (sameThread) sameThread.push(file);
    else byThread.set(threadKey, [file]);
    if (file.rolloutId !== undefined) {
      const sameRollout = byRolloutId.get(file.rolloutId);
      if (sameRollout) sameRollout.push(file);
      else byRolloutId.set(file.rolloutId, [file]);
    }
  }
  return { root, files, byThread, byRolloutId, byPath };
}

/** The listed entry for a path, or one built from the path alone. */
export function listedFileFor(
  listing: CodexRootListing | undefined,
  root: SourceRoot,
  path: string,
  measured: { sizeBytes: number; mtimeMs: number }
): CodexListedFile {
  const listed = listing?.byPath.get(path);
  if (listed) return listed;
  const name = basename(path);
  return {
    root,
    path,
    siblingPath: siblingPathOf(path),
    logicalName: name.endsWith(ZST_SUFFIX)
      ? name.slice(0, -ZST_SUFFIX.length)
      : name,
    folder:
      basename(dirname(path)) === CodexSessionFolder.Archived
        ? CodexSessionFolder.Archived
        : CodexSessionFolder.Sessions,
    ...idsFromName(name),
    ...measured,
  };
}

/**
 * Complete lines of a byte stream, with the decoded offset after each. The
 * unterminated rest at the end is left out: a plain file being written ends
 * that way, and the next run reads it.
 */
async function* splitCompleteLines(
  chunks: AsyncIterable<Buffer>,
  limits: { maxLineBytes: number; maxTotalBytes: number }
): AsyncGenerator<CodexLine> {
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let overLong = false;
  let chunkStart = 0;
  for await (const chunk of chunks) {
    if (chunkStart + chunk.length > limits.maxTotalBytes) {
      throw new CodexReadFailure(ExternalImportReasonCode.TooLarge);
    }
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline < 0 ? chunk.length : newline;
      if (!overLong) {
        const piece = chunk.subarray(start, end);
        if (pendingBytes + piece.length > limits.maxLineBytes) {
          overLong = true;
          pending = [];
          pendingBytes = 0;
        } else if (piece.length > 0) {
          pending.push(Buffer.from(piece));
          pendingBytes += piece.length;
        }
      }
      if (newline < 0) break;
      let text: string | undefined;
      if (!overLong) {
        let line = Buffer.concat(pending, pendingBytes);
        if (line.length > 0 && line[line.length - 1] === 0x0d) {
          line = line.subarray(0, line.length - 1);
        }
        text = line.toString('utf8');
      }
      yield { text, endOffset: chunkStart + newline + 1 };
      pending = [];
      pendingBytes = 0;
      overLong = false;
      start = newline + 1;
    }
    chunkStart += chunk.length;
  }
}

/**
 * The decoded bytes of a rollout. A file can change form between listing
 * and opening, so a path that is gone is retried in its other form.
 */
async function* rolloutBytes(
  host: ImporterHost,
  file: CodexListedFile,
  signal: AbortSignal,
  maxBytes: number
): AsyncGenerator<Buffer> {
  const open = (path: string): AsyncIterable<Buffer> => {
    const raw = host.readSource.readStream(file.root, path, { signal });
    return path.endsWith(ZST_SUFFIX)
      ? decodeZstdStream(raw, { maxBytes })
      : raw;
  };
  let started = false;
  try {
    for await (const chunk of open(file.path)) {
      started = true;
      yield chunk;
    }
  } catch (error) {
    if (
      !started &&
      error instanceof SourceReadRefusal &&
      error.reason === ExternalImportReasonCode.NotFound
    ) {
      yield* open(file.siblingPath);
      return;
    }
    throw error;
  }
}

function toRecord(
  value: unknown,
  line: CodexLine,
  index: number,
  previousAtMs: number
): CodexRecord | undefined {
  const parsed = RolloutLineSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const { type, payload, timestamp, ordinal } = parsed.data;
  return {
    line: index,
    atMs: parseTimeMs(timestamp) ?? previousAtMs,
    type,
    payload,
    ...(ordinal === undefined ? {} : { ordinal }),
    endOffset: line.endOffset,
  };
}

/**
 * Reads one rollout to its last newline: the first line decides what the
 * file is, every later line becomes a record or a counted loss.
 * `maxTotalBytes` (the session limit by default) caps the decoded bytes.
 */
export async function readRolloutFile(
  host: ImporterHost,
  file: CodexListedFile,
  ctx: Pick<ListContext, 'signal' | 'deadline' | 'limits'>,
  options: { maxRecords?: number; maxTotalBytes?: number } = {}
): Promise<CodexFileRead> {
  const loss: LossCounts = {};
  const records: CodexRecord[] = [];
  let firstLine: CodexFirstLineKind | undefined;
  let meta: CodexFileRead['meta'];
  let lastAtMs: number | undefined;
  let previousAtMs = file.mtimeMs;
  let index = 0;
  let endOffset = 0;
  let stoppedEarly = false;
  const maxTotalBytes = options.maxTotalBytes ?? ctx.limits.maxSessionBytes;
  const lines = splitCompleteLines(
    rolloutBytes(host, file, ctx.signal, maxTotalBytes),
    { maxLineBytes: ctx.limits.maxLineBytes, maxTotalBytes }
  );
  for await (const line of lines) {
    throwIfCancelled(ctx.signal);
    ctx.deadline.touch();
    endOffset = line.endOffset;
    const lineIndex = index++;
    if (line.text !== undefined && line.text.trim() === '') continue;
    if (firstLine === undefined) {
      firstLine = CodexFirstLineKind.NotASession;
      if (line.text === undefined) break;
      const parsed = tryParseJson(line.text);
      if (parsed === undefined) break;
      const record = toRecord(parsed, line, lineIndex, previousAtMs);
      if (!record) {
        if (isRecord(parsed)) firstLine = CodexFirstLineKind.Legacy;
        break;
      }
      if (record.type !== 'session_meta') break;
      firstLine = CodexFirstLineKind.SessionMeta;
      meta = parseSessionMeta(record.payload);
      previousAtMs = meta.timestampMs ?? record.atMs;
      lastAtMs = record.atMs;
      continue;
    }
    if (line.text === undefined) {
      addLoss(loss, ExternalImportLossCode.LineTooLarge);
      continue;
    }
    const parsed = tryParseJson(line.text);
    if (parsed === undefined) {
      addLoss(loss, ExternalImportLossCode.LineUnparseable);
      continue;
    }
    const record = toRecord(parsed, line, lineIndex, previousAtMs);
    if (!record) {
      addLoss(loss, ExternalImportLossCode.UnknownRowType);
      continue;
    }
    previousAtMs = record.atMs;
    lastAtMs = record.atMs;
    records.push(record);
    if (
      options.maxRecords !== undefined &&
      records.length >= options.maxRecords
    ) {
      stoppedEarly = true;
      break;
    }
  }
  return {
    file,
    firstLine: firstLine ?? CodexFirstLineKind.NotASession,
    ...(meta ? { meta } : {}),
    records,
    loss,
    ...(lastAtMs === undefined ? {} : { lastAtMs }),
    endOffset,
    stoppedEarly,
  };
}

/** Thread names from `session_index.jsonl`: the newest non-empty entry per id. */
export async function readSessionIndex(
  host: ImporterHost,
  root: SourceRoot,
  signal: AbortSignal
): Promise<Map<string, string>> {
  const newest = new Map<string, { name: string; atMs: number }>();
  const path = join(root.path, CODEX_SESSION_INDEX_FILE);
  try {
    const lines = splitCompleteLines(
      host.readSource.readStream(root, path, { signal }),
      {
        maxLineBytes: SIDE_FILE_MAX_LINE_BYTES,
        maxTotalBytes: CODEX_SIDE_FILE_MAX_BYTES,
      }
    );
    for await (const line of lines) {
      if (line.text === undefined) continue;
      const entry = SessionIndexLineSchema.safeParse(tryParseJson(line.text));
      if (!entry.success) continue;
      const { id, updated_at: updatedAt } = entry.data;
      const name = entry.data.thread_name.trim();
      if (!name) continue;
      const atMs =
        parseTimeMs(updatedAt) ??
        (typeof updatedAt === 'number' && Number.isFinite(updatedAt)
          ? updatedAt
          : Number.NEGATIVE_INFINITY);
      const known = newest.get(id);
      // Later lines win ties: Codex appends a rename.
      if (!known || atMs >= known.atMs) newest.set(id, { name, atMs });
    }
  } catch (error) {
    if (
      (error instanceof SourceReadRefusal &&
        error.reason !== ExternalImportReasonCode.Cancelled) ||
      error instanceof CodexReadFailure
    ) {
      return new Map();
    }
    throw error;
  }
  return new Map([...newest].map(([id, entry]) => [id, entry.name]));
}

/**
 * Whether Codex is rewriting the thread: its migration journal exists. Only
 * the presence of the file is tested; it is never opened.
 */
export async function migrationJournalExists(
  host: ImporterHost,
  root: SourceRoot,
  threadId: string
): Promise<boolean> {
  const path = join(
    root.path,
    CODEX_MIGRATION_FOLDER,
    `${threadId}${CODEX_MIGRATION_JOURNAL_SUFFIX}`
  );
  try {
    await host.readSource.stat(root, path);
    return true;
  } catch (error) {
    if (
      error instanceof SourceReadRefusal &&
      error.reason !== ExternalImportReasonCode.Cancelled
    ) {
      return false;
    }
    throw error;
  }
}
