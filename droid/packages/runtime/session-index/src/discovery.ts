import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

import { SessionSettingsSchema } from '@factory/common/session/settings';
import { SessionSummaryEventSchema } from '@factory/common/session/summary';
import { logInfo, logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors';
import { promisePool } from '@factory/utils/promise';
import {
  SESSION_SEARCH_TREE_MAX_DEPTH,
  SESSION_SEARCH_TREE_MAX_SESSIONS,
} from '@factory/utils/session-search';

import {
  readFirstJsonlLine,
  SessionPathReadError,
  sessionProjectKey,
} from '../../session-paths/src';
import {
  BTW_SESSION_PROJECT_KEY,
  DISCOVERY_CONCURRENCY,
  SESSION_TRANSCRIPT_MAX_LINE_BYTES,
} from './constants';
import { databaseFailureMetadata, loggableSessionId } from './driver';

import type {
  DiscoveredSessionFile,
  IndexedTranscriptState,
  SessionFileDiscovery,
  SessionSearchTreeNode,
} from './types';
import type { SessionSummaryEvent } from '@factory/common/session/summary';

const JSONL_SUFFIX = '.jsonl';
/**
 * First lines kept for the refresh to parse. A pass holds every file it
 * discovered, so a line past this is read again rather than held.
 */
const KEPT_SUMMARY_LINE_MAX_LENGTH = 64 * 1024;

export function sessionSummaryFingerprint(summaryLine: string): string {
  return createHash('sha256')
    .update(summaryLine.trim())
    .digest('hex')
    .slice(0, 16);
}

/**
 * A session's scope as its files say it now, for a search that cannot take
 * the index's word for it: the summary line as read (undefined for an empty
 * transcript), its parse, and, when `readSettings`, whether the settings
 * archive the session. Settings that cannot be parsed count as archived,
 * since they pass no filter; a missing file archives nothing.
 */
export async function readSessionScope(
  paths: { readonly transcriptPath: string; readonly settingsPath: string },
  readSettings: boolean
): Promise<{
  readonly line: string | undefined;
  readonly summary: SessionSummaryEvent | undefined;
  readonly archived: boolean;
  readonly tags: readonly { readonly name: string }[] | undefined;
}> {
  const line =
    (await readFirstJsonlLine(paths.transcriptPath, {
      chunkSize: 4096,
      maxBytes: SESSION_TRANSCRIPT_MAX_LINE_BYTES,
    })) ?? undefined;
  const summary =
    line === undefined
      ? undefined
      : SessionSummaryEventSchema.safeParse(JSON.parse(line));
  let archived = false;
  let tags: readonly { readonly name: string }[] | undefined = [];
  if (readSettings) {
    const raw = await fs.promises
      .readFile(paths.settingsPath, 'utf8')
      .catch((error: unknown) => {
        if (getErrorCode(error) === 'ENOENT') return undefined;
        throw error;
      });
    if (raw !== undefined) {
      const settings = SessionSettingsSchema.safeParse(JSON.parse(raw));
      archived = !settings.success || settings.data.archivedAt !== undefined;
      tags = settings.success ? (settings.data.tags ?? []) : undefined;
    }
  }
  return {
    line,
    summary: summary?.success ? summary.data : undefined,
    archived,
    tags,
  };
}

interface DirectoryRead {
  entries: fs.Dirent[];
  complete: boolean;
  errorCount: number;
}

async function readDirectory(directory: string): Promise<DirectoryRead> {
  try {
    return {
      entries: await fs.promises.readdir(directory, { withFileTypes: true }),
      complete: true,
      errorCount: 0,
    };
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      logInfo('[SessionIndex] session directory is missing', {
        source: 'session-index',
        state: 'missing-directory',
      });
      return { entries: [], complete: true, errorCount: 0 };
    }
    logWarnOnce(
      'session-index-discovery-directory-failed',
      '[SessionIndex] could not read a session directory',
      databaseFailureMetadata(error)
    );
    return { entries: [], complete: false, errorCount: 1 };
  }
}

/**
 * What a first line says the file is, judged by the rules the refresh parses
 * a summary with.
 *
 * `not-a-transcript` is some other record than a summary. The known shape is a
 * file that starts with a `session_end`, left in the per-project directory by
 * a build that resolved the end-of-session write to the new layout while the
 * transcript lived under the old one (March–April 2026). Nothing can index
 * such a file, so inspecting it, weighing it against its real twin and failing
 * it at refresh are all wasted; skipped here instead.
 *
 * `invalid-summary` is a summary the refresh would reject: a line that does
 * not parse, or one that fails the schema. That is a loss on a real
 * transcript, so the file is still handed to the refresh to report, but as
 * unusable, so that it cannot be chosen over a valid copy of the session.
 */
function classifySummaryLine(
  firstLine: string
): 'summary' | 'not-a-transcript' | 'invalid-summary' {
  let record: unknown;
  try {
    record = JSON.parse(firstLine);
  } catch (error) {
    if (error instanceof SyntaxError) return 'invalid-summary';
    throw error;
  }
  if (
    typeof record === 'object' &&
    record !== null &&
    'type' in record &&
    record.type !== 'session_start'
  ) {
    return 'not-a-transcript';
  }
  return SessionSummaryEventSchema.safeParse(record).success
    ? 'summary'
    : 'invalid-summary';
}

/**
 * The transcript's first line, or why it cannot be a summary. A fault in the
 * content does not change on retry, so it is reported for the refresh to skip;
 * a read that fails throws, and stays a failure the next pass retries.
 * `readFirstJsonlLine` raises `SessionPathReadError` only for a first line
 * over the limit, and the runtime's own errors for everything else.
 */
async function readSummaryLine(
  transcriptPath: string
): Promise<
  | { readonly line: string }
  | { readonly unusable: 'missing-summary' | 'oversized-summary' }
> {
  try {
    const line = await readFirstJsonlLine(transcriptPath, {
      chunkSize: 4096,
      maxBytes: SESSION_TRANSCRIPT_MAX_LINE_BYTES,
    });
    return line ? { line } : { unusable: 'missing-summary' };
  } catch (error) {
    if (error instanceof SessionPathReadError) {
      return { unusable: 'oversized-summary' };
    }
    throw error;
  }
}

/**
 * The fingerprint the index holds for this transcript when the file is the
 * one it was taken from. Only a refresh writes a row's size, mtime and
 * fingerprint, together and from one read.
 *
 * Size and mtime alone do not show the file is unchanged: renaming a session
 * rewrites its first line and puts the old mtime back, often at the same size.
 * Nothing can put a ctime back, and a write sets mtime and ctime to the same
 * instant, so while the two are equal nothing has touched the file since the
 * write the stored mtime records. A file whose mtime was put back, or that
 * changed in any other way since its last write, is read. As with the size
 * and mtime the refresh compares for the rest of the transcript, a write in
 * the same clock tick as the read that took the fingerprint goes unseen.
 */
function unchangedFingerprint(
  indexed: IndexedTranscriptState | undefined,
  projectKey: string,
  transcript: fs.Stats
): string | undefined {
  if (
    !indexed?.transcriptSummaryFingerprint ||
    indexed.projectKey !== projectKey ||
    transcript.mtimeMs !== transcript.ctimeMs ||
    indexed.transcriptMtimeMs !== transcript.mtimeMs ||
    indexed.transcriptSize !== transcript.size
  ) {
    return undefined;
  }
  return indexed.transcriptSummaryFingerprint;
}

async function inspectCandidate(
  sessionsDir: string,
  transcriptPath: string,
  indexed: ReadonlyMap<string, IndexedTranscriptState> | undefined
): Promise<{
  file?: DiscoveredSessionFile;
  complete: boolean;
  /** Read and deliberately left out, as opposed to failed. */
  skipped?: boolean;
  /** Whether the first line was read. */
  firstLineRead?: boolean;
}> {
  const directory = path.dirname(transcriptPath);
  const sessionId = path.basename(transcriptPath, JSONL_SUFFIX);
  // Kept outside the try, so an inspection that fails after reading the
  // first line still reports the read.
  let firstLineRead = false;
  try {
    const transcript = await fs.promises.stat(transcriptPath);
    const projectKey = sessionProjectKey(sessionsDir, transcriptPath);
    const reused = unchangedFingerprint(
      indexed?.get(sessionId),
      projectKey,
      transcript
    );
    const summary =
      reused === undefined ? await readSummaryLine(transcriptPath) : undefined;
    firstLineRead = summary !== undefined;
    const kind =
      summary !== undefined && 'line' in summary
        ? classifySummaryLine(summary.line)
        : undefined;
    if (kind === 'not-a-transcript') {
      return { complete: true, skipped: true, firstLineRead: true };
    }
    const unusableSummary =
      summary !== undefined && 'unusable' in summary
        ? summary.unusable
        : kind === 'invalid-summary'
          ? kind
          : undefined;
    const line =
      summary !== undefined && 'line' in summary ? summary.line : undefined;
    const settingsCandidate = path.join(
      directory,
      `${sessionId}.settings.json`
    );
    const settings = await fs.promises
      .stat(settingsCandidate)
      .catch((error: unknown) => {
        if (getErrorCode(error) === 'ENOENT') return undefined;
        throw error;
      });
    return {
      complete: true,
      firstLineRead,
      file: {
        sessionId,
        transcriptPath,
        ...(settings ? { settingsPath: settingsCandidate } : {}),
        projectKey,
        transcriptBirthtimeMs: transcript.birthtimeMs,
        transcriptMtimeMs: transcript.mtimeMs,
        transcriptSize: transcript.size,
        transcriptSummaryFingerprint:
          reused ?? (line === undefined ? '' : sessionSummaryFingerprint(line)),
        settingsMtimeMs: settings?.mtimeMs ?? 0,
        ...(unusableSummary === undefined ? {} : { unusableSummary }),
        ...(line !== undefined && line.length <= KEPT_SUMMARY_LINE_MAX_LENGTH
          ? { summaryLine: line }
          : {}),
      } satisfies DiscoveredSessionFile,
    };
  } catch (error) {
    // Deleted since the directory was listed: as absent as a file never
    // listed, so the pass may still cover and its cleanup drops the row.
    if (getErrorCode(error) === 'ENOENT') return { complete: true };
    // The id is the one thing that lets a report be traced to a transcript
    // without carrying its path: a session id is already a first-class
    // telemetry tag everywhere else, and this daemon-side warning otherwise has
    // no session context at all.
    logWarnOnce(
      'session-index-discovery-file-failed',
      '[SessionIndex] could not inspect a session file',
      {
        ...databaseFailureMetadata(error),
        sessionId: loggableSessionId(sessionId),
      }
    );
    return { complete: false, firstLineRead };
  }
}

function preferred(
  left: DiscoveredSessionFile,
  right: DiscoveredSessionFile
): DiscoveredSessionFile {
  // Size alone would let a large corrupt copy beat a valid one, and the
  // refresh drops the row of a session whose chosen copy is unusable.
  const leftUsable = left.unusableSummary === undefined;
  const rightUsable = right.unusableSummary === undefined;
  if (leftUsable !== rightUsable) return leftUsable ? left : right;
  if (left.transcriptSize !== right.transcriptSize) {
    return left.transcriptSize > right.transcriptSize ? left : right;
  }
  if (left.transcriptMtimeMs !== right.transcriptMtimeMs) {
    return left.transcriptMtimeMs > right.transcriptMtimeMs ? left : right;
  }
  return left.transcriptPath < right.transcriptPath ? left : right;
}

/**
 * One session as a refresh would index it, for a caller that already knows
 * which session changed and where its copies can be. Copies of one session
 * are weighed as {@link discoverSessionFiles} weighs them. Undefined when
 * there is nothing to index: no copy, or none that is a transcript. A copy
 * that has gone is not reported, because a move leaves its old path behind
 * in the caller's hands. An unreadable copy throws rather than claiming it
 * is absent. `indexed` is what the index holds, by session id.
 */
export async function discoverSessionFile(
  sessionsDir: string,
  transcriptPaths: readonly string[],
  indexed?: ReadonlyMap<string, IndexedTranscriptState>
): Promise<DiscoveredSessionFile | undefined> {
  const candidates = [
    ...new Map(
      transcriptPaths
        .filter((candidate) => candidate.endsWith(JSONL_SUFFIX))
        .map((candidate) => [path.resolve(candidate), candidate])
    ).values(),
  ];
  const found = await Promise.all(
    candidates.map(async (candidate) => {
      const result = await inspectCandidate(sessionsDir, candidate, indexed);
      if (!result.complete) {
        throw new MetaError('Could not inspect a session file');
      }
      return result.file;
    })
  );
  let chosen: DiscoveredSessionFile | undefined;
  for (const file of found) {
    if (file !== undefined) {
      chosen = chosen === undefined ? file : preferred(chosen, file);
    }
  }
  return chosen;
}

/**
 * Every transcript path in the sessions directory and its project folders,
 * from one listing per directory: nothing is opened or stat'ed.
 */
export async function listTranscriptPaths(sessionsDir: string): Promise<{
  readonly paths: readonly string[];
  /** Directories listed: the sessions directory and its project folders. */
  readonly directories: number;
  /** Whether every directory could be listed. */
  readonly complete: boolean;
  readonly errorCount: number;
}> {
  const root = await readDirectory(sessionsDir);
  const directories = [
    { directory: sessionsDir, read: root },
    ...(
      await promisePool(
        root.entries
          .filter(
            (entry) =>
              entry.isDirectory() &&
              (entry.name === BTW_SESSION_PROJECT_KEY ||
                entry.name.startsWith('-'))
          )
          .map((entry) => async () => {
            const directory = path.join(sessionsDir, entry.name);
            return { directory, read: await readDirectory(directory) };
          }),
        DISCOVERY_CONCURRENCY
      )
    ).results.flatMap((result) => (result ? [result] : [])),
  ];
  return {
    directories: directories.length,
    paths: directories.flatMap(({ directory, read }) =>
      read.entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(JSONL_SUFFIX))
        .map((entry) => path.join(directory, entry.name))
    ),
    complete: directories.every(({ read }) => read.complete),
    errorCount: directories.reduce(
      (count, { read }) => count + read.errorCount,
      0
    ),
  };
}

/**
 * Every transcript under `sessionsDir`. `indexed` is what the index holds, by
 * session id; a transcript it still describes is not read. `beforeEach` is
 * awaited before each transcript is inspected; a refresh paces itself and
 * renews its lease there. When it resolves false the transcripts not yet
 * inspected are left alone and the result is incomplete, without counting
 * them as errors. `concurrency` is how many transcripts are inspected at once.
 */
export async function discoverSessionFiles(
  sessionsDir: string,
  indexed?: ReadonlyMap<string, IndexedTranscriptState>,
  beforeEach: () => Promise<boolean> = () => Promise.resolve(true),
  concurrency: number = DISCOVERY_CONCURRENCY
): Promise<SessionFileDiscovery> {
  const listing = await listTranscriptPaths(sessionsDir);
  const inspected = await promisePool(
    listing.paths.map((transcriptPath) => async () => {
      if (!(await beforeEach())) return undefined;
      return await inspectCandidate(sessionsDir, transcriptPath, indexed);
    }),
    concurrency
  );

  const found = inspected.results.flatMap((result) =>
    result?.file ? [result.file] : []
  );
  const skipped = inspected.results.filter(
    (result) => result?.skipped === true
  ).length;
  if (skipped > 0) {
    // Info, not a warning: these files are inert and expected on machines that
    // ran the affected builds. Counted so the telemetry still shows they exist.
    logInfo('[SessionIndex] skipped files that are not session transcripts', {
      source: 'session-index',
      state: 'not-a-transcript',
      count: skipped,
    });
  }
  let complete =
    listing.complete &&
    inspected.results.every(
      (result) => result !== undefined && result.complete
    );
  if (inspected.errors.length > 0) complete = false;
  const errorCount =
    listing.errorCount +
    inspected.errors.length +
    inspected.results.filter((result) => result?.complete === false).length;

  const filesById = new Map<string, DiscoveredSessionFile>();
  let duplicates = 0;
  for (const file of found) {
    const existing = filesById.get(file.sessionId);
    if (!existing) {
      filesById.set(file.sessionId, file);
      continue;
    }
    duplicates += 1;
    filesById.set(file.sessionId, preferred(existing, file));
  }

  if (duplicates > 0) {
    logWarnOnce(
      'session-index-duplicate-layouts',
      '[SessionIndex] session id found in more than one layout',
      {
        source: 'session-index',
        count: duplicates,
      }
    );
  }

  return {
    files: [...filesById.values()],
    complete,
    errorCount,
    firstLinesRead: inspected.results.filter(
      (result) => result?.firstLineRead === true
    ).length,
    firstLinesReused: inspected.results.filter(
      (result) => result?.file !== undefined && result.firstLineRead === false
    ).length,
  };
}

/** Root plus caller descendants, before any result facet or date/archive filter. */
export function sessionSearchTree(
  rootSessionId: string,
  nodes: Iterable<SessionSearchTreeNode>
): { readonly ids: ReadonlySet<string>; readonly complete: boolean } {
  const byId = new Map(
    [...nodes].map((node) => [node.sessionId.toLowerCase(), node])
  );
  const root = byId.get(rootSessionId.toLowerCase());
  if (!root) return { ids: new Set(), complete: true };
  const children = new Map<string, SessionSearchTreeNode[]>();
  for (const node of byId.values()) {
    if (!node.callingSessionId) continue;
    const parent = node.callingSessionId.toLowerCase();
    const siblings = children.get(parent) ?? [];
    siblings.push(node);
    children.set(parent, siblings);
  }
  const queued = [{ node: root, depth: 0 }];
  const seen = new Set<string>();
  let complete = true;
  for (const { node, depth } of queued) {
    const id = node.sessionId.toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const child of children.get(id) ?? []) {
      if (seen.has(child.sessionId.toLowerCase())) continue;
      if (depth === SESSION_SEARCH_TREE_MAX_DEPTH) {
        complete = false;
        continue;
      }
      queued.push({ node: child, depth: depth + 1 });
    }
  }
  const included = [...seen]
    .flatMap((id) => {
      const node = byId.get(id);
      return node ? [node] : [];
    })
    .sort(
      (a, b) =>
        (b.lastEventAtMs ?? -1) - (a.lastEventAtMs ?? -1) ||
        (a.sessionId < b.sessionId ? 1 : a.sessionId > b.sessionId ? -1 : 0)
    );
  return {
    ids: new Set(
      included
        .slice(0, SESSION_SEARCH_TREE_MAX_SESSIONS)
        .map((node) => node.sessionId)
    ),
    complete: complete && included.length <= SESSION_SEARCH_TREE_MAX_SESSIONS,
  };
}
