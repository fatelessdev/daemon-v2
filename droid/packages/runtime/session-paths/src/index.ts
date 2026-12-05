import fs from 'fs';
import os from 'os';
import path from 'path';

import { SessionSummaryEventSchema } from '@factory/common/session/summary';

import { SessionPathReadError } from './errors.ts';
import {
  openTranscriptForReadSync,
  parseTranscriptRecord,
} from './transcript.ts';

import type { SessionSummaryEvent } from '@factory/common/session/summary';

export {
  AgentTurnOutcomeDisputedError,
  SessionPathReadError,
  SessionTranscriptDeadlineError,
} from './errors.ts';
export {
  mayContainJsonString,
  mergeAgentTurnOutcomeRecord,
  openTranscriptForRead,
  openTranscriptForReadSync,
  parseAgentTurnOutcomeRecord,
  parseTranscriptMessageRecord,
  parseTranscriptMessageRecordBuffer,
  parseTranscriptRecord,
  readTurnMessageRecordsFromTail,
  visitTranscriptRecordBuffers,
  visitTranscriptRecordBuffersFromHandle,
  visitTranscriptRecordBuffersReverse,
  visitTranscriptRecordBuffersReverseFromHandle,
} from './transcript.ts';
export type {
  AgentTurnOutcomeRecord,
  TranscriptMessageRecord,
  TranscriptRecordLocation,
  TranscriptRecordScanOptions,
  TranscriptScanOptions,
} from './types.ts';

const SESSION_SUMMARY_READ_CHUNK_SIZE = 4096;

/**
 * Whether a session id can name a file or directory of its own without
 * leaving its parent: `.` names the parent itself.
 */
export function validateSessionId(sessionId: string): boolean {
  if (
    sessionId === '.' ||
    sessionId.includes('/') ||
    sessionId.includes('\\') ||
    sessionId.includes('..') ||
    sessionId.includes('\0') ||
    sessionId.length === 0
  ) {
    return false;
  }
  return true;
}

function validateSessionPath(
  resolvedPath: string,
  resolvedSessionsDir: string
): boolean {
  if (!resolvedPath.startsWith(resolvedSessionsDir + path.sep)) {
    return false;
  }
  return true;
}

/**
 * Converts a working directory path to the stable directory key used for
 * locally persisted session-scoped state.
 */
export function sanitizePathToDirectoryName(cwd: string): string {
  let expandedPath = cwd;
  if (cwd.startsWith('~/') || cwd === '~') {
    expandedPath = path.join(os.homedir(), cwd.slice(1));
  }

  const absolutePath = path.resolve(expandedPath);
  const canonicalPath = fs.existsSync(absolutePath)
    ? fs.realpathSync(absolutePath)
    : absolutePath;
  const normalized = canonicalPath.replace(/[\\/]+$/, '');

  if (process.platform === 'win32') {
    return `-${normalized.replace(/^([A-Z]):/i, '$1').replace(/[\\/]+/g, '-')}`;
  }
  return `-${normalized.replace(/^\/+/, '').replace(/\/+/g, '-')}`;
}

/**
 * The stored form of a session transcript's location: the directory it sits in,
 * relative to the sessions directory.
 *
 * One string covers all three layouts {@link findSessionFilePath} knows about,
 * because that is exactly what `path.relative` produces:
 *
 * | Layout | Transcript | Key |
 * | --- | --- | --- |
 * | global root | `sessions/<id>.jsonl` | `''` |
 * | btw fork | `sessions/btw/<id>.jsonl` | `'btw'` |
 * | project | `sessions/-Users-me-repo/<id>.jsonl` | `'-Users-me-repo'` |
 *
 * The three cannot collide: a project directory is always the output of
 * {@link sanitizePathToDirectoryName} and therefore always begins with `-`, so it
 * is neither empty nor `btw`.
 *
 * This is stored rather than recomputed from a session's `cwd` because
 * {@link sanitizePathToDirectoryName} calls `realpathSync`, so it is not a pure
 * function of its argument: a symlinked or since-moved working directory
 * sanitizes differently later than it did when the session was written. The key
 * records where the file actually is.
 */
export function sessionProjectKey(
  sessionsDir: string,
  transcriptPath: string
): string {
  return path.relative(sessionsDir, path.dirname(transcriptPath));
}

/**
 * Where a session's two files are, from the key {@link sessionProjectKey}
 * produced. The inverse of that function, and the reason neither path is stored.
 *
 * A derived path is *more* correct than a stored one, not merely cheaper: an
 * absolute path recorded at write time goes stale when a project directory is
 * renamed or a Factory home moves, where a derivation cannot. It also keeps the
 * user's directory names out of a second place.
 *
 * `settingsPath` is where the settings file *would* be, not proof that there is
 * one; the session index answers existence with `session_ingest.settings_mtime_ms`
 * instead.
 *
 * Null when the id or the key would escape the sessions directory, checked the
 * same way {@link findSessionFilePath} checks it rather than by a second set of
 * rules.
 */
export function sessionFilePathsForProjectKey({
  sessionsDir,
  projectKey,
  sessionId,
}: {
  sessionsDir: string;
  projectKey: string;
  sessionId: string;
}): { transcriptPath: string; settingsPath: string } | null {
  if (!validateSessionId(sessionId)) {
    return null;
  }
  if (projectKey.includes('\0') || path.isAbsolute(projectKey)) {
    return null;
  }

  const directory = path.join(sessionsDir, projectKey);
  const transcriptPath = path.join(directory, `${sessionId}.jsonl`);
  if (
    !validateSessionPath(
      path.resolve(transcriptPath),
      path.resolve(sessionsDir)
    )
  ) {
    return null;
  }

  return {
    transcriptPath,
    settingsPath: path.join(directory, `${sessionId}.settings.json`),
  };
}

/**
 * The bounded first-line rule both readers follow. It yields each read it
 * needs and is sent back the bytes that read returned.
 */
function* firstJsonlLineReads({
  chunkSize,
  maxBytes,
}: {
  chunkSize: number;
  maxBytes?: number;
}): Generator<{ chunk: Buffer; position: number }, string | null, number> {
  const chunks: Buffer[] = [];
  let position = 0;
  let isEmptyFile = true;

  while (true) {
    const readSize =
      maxBytes === undefined
        ? chunkSize
        : Math.min(chunkSize, maxBytes - position + 1);
    const chunk = Buffer.alloc(readSize);
    const bytesRead = yield { chunk, position };
    if (bytesRead === 0) {
      break;
    }
    isEmptyFile = false;

    const content = chunk.subarray(0, bytesRead);
    const newlineIndex = content.indexOf(0x0a);
    const lineContent =
      newlineIndex === -1 ? content : content.subarray(0, newlineIndex);
    if (
      maxBytes !== undefined &&
      position + lineContent.byteLength > maxBytes
    ) {
      throw new SessionPathReadError('JSONL first line exceeds byte limit');
    }
    chunks.push(lineContent);
    if (newlineIndex !== -1 || bytesRead < chunk.length) {
      break;
    }
    position += bytesRead;
  }

  if (isEmptyFile) {
    return null;
  }
  return Buffer.concat(chunks).toString('utf-8').trim();
}

/**
 * {@link readFirstJsonlLine} over a file the caller already opened, so other
 * reads of the same file version can share the handle. The handle stays open.
 */
export async function readFirstJsonlLineFromHandle(
  fileHandle: fs.promises.FileHandle,
  {
    chunkSize,
    maxBytes,
    onRead,
  }: {
    chunkSize: number;
    maxBytes?: number;
    onRead?: (bytesRead: number) => void;
  }
): Promise<string | null> {
  const reads = firstJsonlLineReads({ chunkSize, maxBytes });
  let step = reads.next();
  while (!step.done) {
    const { chunk, position } = step.value;
    const { bytesRead } = await fileHandle.read(
      chunk,
      0,
      chunk.length,
      position
    );
    onRead?.(bytesRead);
    step = reads.next(bytesRead);
  }
  return step.value;
}

/**
 * Reads the first line of a JSONL file with chunked reads so large transcripts
 * are never loaded in full. When maxBytes is set, rejects a longer first line
 * before retaining more than that limit. Returns the trimmed first line, or
 * null for an empty file; fs errors propagate to the caller.
 */
export async function readFirstJsonlLine(
  filePath: string,
  options: {
    chunkSize: number;
    maxBytes?: number;
    onRead?: (bytesRead: number) => void;
  }
): Promise<string | null> {
  const fileHandle = await fs.promises.open(filePath, 'r');
  try {
    return await readFirstJsonlLineFromHandle(fileHandle, options);
  } finally {
    await fileHandle.close();
  }
}

/** How much of a transcript its summary line may take. */
const SESSION_SUMMARY_LINE_READ = {
  chunkSize: SESSION_SUMMARY_READ_CHUNK_SIZE,
  maxBytes: SESSION_SUMMARY_READ_CHUNK_SIZE,
};

function parseValidatedSessionSummary(
  firstLine: string | null
): SessionSummaryEvent {
  if (!firstLine) {
    throw new SessionPathReadError('Session transcript is missing a summary');
  }

  let value: unknown;
  try {
    value = JSON.parse(firstLine);
  } catch (error) {
    throw new SessionPathReadError(
      'Session transcript has an invalid summary',
      { cause: error }
    );
  }
  const summary = SessionSummaryEventSchema.safeParse(value);
  if (!summary.success) {
    throw new SessionPathReadError('Session transcript has an invalid summary');
  }
  return summary.data;
}

/** Reads validated session metadata without loading the transcript body. */
export async function readValidatedSessionSummary(
  sessionPath: string
): Promise<SessionSummaryEvent> {
  return parseValidatedSessionSummary(
    await readFirstJsonlLine(sessionPath, SESSION_SUMMARY_LINE_READ)
  );
}

/** Read organization ownership from a valid, bounded session summary. */
export async function readValidatedSessionOrganizationId(
  sessionPath: string
): Promise<string | undefined> {
  return (await readValidatedSessionSummary(sessionPath)).organizationId;
}

/**
 * The organization the transcript `handle` holds open is claimed for, read
 * from its first line under the bound {@link readValidatedSessionOrganizationId}
 * reads it with: a claim always writes its summary there. Undefined for an
 * empty file, a first line that is another record, as in a transcript that
 * lost its summary, or a summary that names none. A first line past the
 * bound, one that does not parse, or a summary that is not valid throws.
 * The throw for a line that does not parse carries no parser error, which
 * would quote the line, and the line is the session's content.
 */
export async function readSessionOrganizationIdFromHandle(
  handle: fs.promises.FileHandle
): Promise<string | undefined> {
  const firstLine = await readFirstJsonlLineFromHandle(
    handle,
    SESSION_SUMMARY_LINE_READ
  );
  if (!firstLine) return undefined;
  const value = parseTranscriptRecord(Buffer.from(firstLine));
  if (value === undefined) {
    throw new SessionPathReadError(
      'Session transcript has an invalid first record'
    );
  }
  const isSummary =
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    value.type === 'session_start';
  return isSummary
    ? parseValidatedSessionSummary(firstLine).organizationId
    : undefined;
}

/**
 * {@link readValidatedSessionOrganizationId} without yielding to the event
 * loop, so the read cannot queue behind other file work.
 */
export function readValidatedSessionOrganizationIdSync(
  sessionPath: string
): string | undefined {
  const fd = openTranscriptForReadSync(sessionPath);
  try {
    const reads = firstJsonlLineReads(SESSION_SUMMARY_LINE_READ);
    let step = reads.next();
    while (!step.done) {
      const { chunk, position } = step.value;
      step = reads.next(fs.readSync(fd, chunk, 0, chunk.length, position));
    }
    return parseValidatedSessionSummary(step.value).organizationId;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Project-directory transcripts {@link findSessionFilePath} has already found,
 * keyed by sessions directory and session id, oldest evicted first once the
 * limit is reached.
 */
const projectTranscriptPaths = new Map<string, string>();
const PROJECT_TRANSCRIPT_PATH_LIMIT = 4096;

function rememberProjectTranscriptPath(key: string, transcriptPath: string) {
  if (projectTranscriptPaths.size >= PROJECT_TRANSCRIPT_PATH_LIMIT) {
    const oldest = projectTranscriptPaths.keys().next().value;
    if (oldest !== undefined) {
      projectTranscriptPaths.delete(oldest);
    }
  }
  projectTranscriptPaths.set(key, transcriptPath);
}

/**
 * Locate a session's persisted JSONL file under the factory sessions
 * directory, checking the global, btw, and per-project layouts in that order.
 * Validates the session id against path traversal (separators, `..`, null
 * bytes) and confirms the resolved path stays inside the sessions directory;
 * returns null when the id is invalid or no session file exists.
 *
 * A project-directory hit is remembered for the life of the process: the
 * daemon looks the same session up several times per request, and finding it
 * otherwise lists the sessions directory and probes every project directory.
 * Later lookups check only the remembered path and scan again once that file
 * is gone. When one id exists in several project directories, the remembered
 * one wins until it disappears.
 */
export function findSessionFilePath({
  factoryHome,
  factoryDirName,
  sessionId,
}: {
  factoryHome: string;
  factoryDirName: string;
  sessionId: string;
}): string | null {
  if (!validateSessionId(sessionId)) {
    return null;
  }

  const sessionsDir = path.join(factoryHome, factoryDirName, 'sessions');
  const resolvedSessionsDir = path.resolve(sessionsDir);

  const globalPath = path.join(sessionsDir, `${sessionId}.jsonl`);
  if (fs.existsSync(globalPath)) {
    return validateSessionPath(path.resolve(globalPath), resolvedSessionsDir)
      ? globalPath
      : null;
  }

  const btwPath = path.join(sessionsDir, 'btw', `${sessionId}.jsonl`);
  if (fs.existsSync(btwPath)) {
    return validateSessionPath(path.resolve(btwPath), resolvedSessionsDir)
      ? btwPath
      : null;
  }

  const cacheKey = `${resolvedSessionsDir}\0${sessionId}`;
  const remembered = projectTranscriptPaths.get(cacheKey);
  if (remembered !== undefined) {
    if (fs.existsSync(remembered)) {
      return remembered;
    }
    projectTranscriptPaths.delete(cacheKey);
  }

  if (!fs.existsSync(sessionsDir)) {
    return null;
  }

  if (!fs.statSync(sessionsDir).isDirectory()) {
    return null;
  }

  const entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('-')) {
      continue;
    }

    const projectPath = path.join(
      sessionsDir,
      entry.name,
      `${sessionId}.jsonl`
    );
    if (!fs.existsSync(projectPath)) {
      continue;
    }

    if (!validateSessionPath(path.resolve(projectPath), resolvedSessionsDir)) {
      return null;
    }
    rememberProjectTranscriptPath(cacheKey, projectPath);
    return projectPath;
  }

  return null;
}
