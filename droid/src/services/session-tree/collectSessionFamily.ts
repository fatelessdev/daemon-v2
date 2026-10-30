import fs from 'fs';
import path from 'path';

import { SessionSummaryEventSchema } from '@factory/common/session/summary';
import { logWarn } from '@factory/logging';

import type {
  CollectSessionFamilyParams,
  SessionFamilyMember,
  SessionTreeEvent,
} from '@/services/session-tree/types';
import { readLfDelimitedLines } from '@/services/sessionJsonl';
import type { DroidSessionEvent } from '@/services/types';

import type { SessionSummaryEvent } from '@factory/common/session/summary';

const BTW_DIRECTORY_NAME = 'btw';

/**
 * Bounded fan-out for file reads: an unbounded Promise.all over every session
 * file exhausts fd limits on large session dirs (macOS soft limit is 256) and
 * dropped reads silently shrink the tree.
 */
const SESSION_READ_CONCURRENCY = 8;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = nextIndex++;
      if (index >= items.length) {
        return;
      }
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker)
  );
  return results;
}

interface SessionCandidate {
  sessionId: string;
  sessionPath: string;
  summary: SessionSummaryEvent;
  isHidden: boolean;
}

function listSessionFiles(
  sessionsDir: string
): Array<{ filePath: string; isHidden: boolean }> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch (error) {
    logWarn('[SessionTree] Failed to read sessions directory', {
      cause: error,
    });
    return [];
  }

  const files: Array<{ filePath: string; isHidden: boolean }> = [];
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      files.push({
        filePath: path.join(sessionsDir, entry.name),
        isHidden: false,
      });
      continue;
    }
    if (!entry.isDirectory()) {
      continue;
    }
    // btw/ is always scanned so the current session is found even when it is
    // a hidden fork; hidden-ness is enforced in the membership filter below.
    const isBtw = entry.name === BTW_DIRECTORY_NAME;
    const isProjectDir = entry.name.startsWith('-');
    if (!isProjectDir && !isBtw) {
      continue;
    }
    const dirPath = path.join(sessionsDir, entry.name);
    let dirEntries: fs.Dirent[];
    try {
      dirEntries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirEntry of dirEntries) {
      if (dirEntry.isFile() && dirEntry.name.endsWith('.jsonl')) {
        files.push({
          filePath: path.join(dirPath, dirEntry.name),
          isHidden: isBtw,
        });
      }
    }
  }
  // Deterministic order so duplicate session ids resolve by authority, not by
  // I/O completion: non-btw copies first, the btw copy overwrites (it is the
  // authoritative one — see SessionService.getSessionFilePath).
  files.sort(
    (a, b) =>
      Number(a.isHidden) - Number(b.isHidden) ||
      a.filePath.localeCompare(b.filePath)
  );
  return files;
}

async function readFirstLine(filePath: string): Promise<string | null> {
  const fileStream = fs.createReadStream(filePath);
  try {
    for await (const line of readLfDelimitedLines(fileStream)) {
      if (line.trim()) {
        return line;
      }
    }
    return null;
  } catch (error) {
    logWarn('[SessionTree] Failed to read session file first line', {
      cause: error,
    });
    return null;
  } finally {
    fileStream.destroy();
  }
}

async function readSessionSummary(
  filePath: string
): Promise<SessionSummaryEvent | null> {
  const line = await readFirstLine(filePath);
  if (!line) {
    return null;
  }
  try {
    const parsed = SessionSummaryEventSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : null;
  } catch (error) {
    logWarn('[SessionTree] Failed to parse session summary line', {
      cause: error,
    });
    return null;
  }
}

async function readNodeEvents(filePath: string): Promise<SessionTreeEvent[]> {
  const events: SessionTreeEvent[] = [];
  const fileStream = fs.createReadStream(filePath);
  try {
    for await (const line of readLfDelimitedLines(fileStream)) {
      if (!line.trim()) continue;
      try {
        const event: DroidSessionEvent = JSON.parse(line);
        if (event.type === 'message' || event.type === 'compaction_state') {
          events.push(event);
        }
      } catch {
        continue;
      }
    }
  } finally {
    fileStream.destroy();
  }
  return events;
}

function walkToFamilyRoot(
  startId: string,
  candidatesById: ReadonlyMap<string, SessionCandidate>
): string {
  let rootId = startId;
  const visited = new Set<string>([startId]);
  for (;;) {
    const parentId = candidatesById.get(rootId)?.summary.parent;
    if (!parentId || visited.has(parentId) || !candidatesById.has(parentId)) {
      return rootId;
    }
    visited.add(parentId);
    rootId = parentId;
  }
}

/**
 * True when every link from `candidate` up to `rootId` is includable: the
 * exclusion rules (missions, hidden /btw forks) apply transitively, so a
 * fork of an excluded session is dropped rather than rendered as a floating,
 * unparented root.
 */
function reachesRootThroughIncludedLinks(
  candidate: SessionCandidate,
  rootId: string,
  candidatesById: ReadonlyMap<string, SessionCandidate>,
  isExcludedLink: (link: SessionCandidate) => boolean
): boolean {
  let cursor: SessionCandidate | undefined = candidate;
  const visited = new Set<string>();
  while (cursor) {
    if (isExcludedLink(cursor)) {
      return false;
    }
    if (cursor.sessionId === rootId) {
      return true;
    }
    if (visited.has(cursor.sessionId)) {
      return false;
    }
    visited.add(cursor.sessionId);
    cursor = cursor.summary.parent
      ? candidatesById.get(cursor.summary.parent)
      : undefined;
  }
  return false;
}

/**
 * Collects the fork family of `currentSessionId`: walks `parent` links up to
 * the root ancestor still present on disk, then gathers every session whose
 * parent chain reaches that root through includable links. Mission sessions
 * (orchestrators/workers) and /btw forks — and their descendants — are
 * excluded unless they are the current session or one of its ancestors;
 * `includeHidden` lifts the /btw exclusion.
 */
export async function collectSessionFamily(
  params: CollectSessionFamilyParams
): Promise<SessionFamilyMember[]> {
  const { sessionsDir, currentSessionId, includeHidden = false } = params;

  const files = listSessionFiles(sessionsDir);
  const summaries = await mapWithConcurrency(
    files,
    SESSION_READ_CONCURRENCY,
    async (file) => ({
      ...file,
      summary: await readSessionSummary(file.filePath),
    })
  );
  const candidatesById = new Map<string, SessionCandidate>();
  for (const { filePath, isHidden, summary } of summaries) {
    if (!summary) {
      continue;
    }
    const existing = candidatesById.get(summary.id);
    // listSessionFiles ordering makes the btw copy win over a stale
    // project-dir copy; within a class the first sorted path wins.
    if (existing && !(isHidden && !existing.isHidden)) {
      continue;
    }
    candidatesById.set(summary.id, {
      sessionId: summary.id,
      sessionPath: filePath,
      summary,
      isHidden,
    });
  }

  const current = candidatesById.get(currentSessionId);
  if (!current) {
    return [];
  }

  const rootId = walkToFamilyRoot(currentSessionId, candidatesById);

  const ancestorIds = new Set<string>();
  for (
    let cursor: SessionCandidate | undefined = current;
    cursor && !ancestorIds.has(cursor.sessionId);
    cursor = cursor.summary.parent
      ? candidatesById.get(cursor.summary.parent)
      : undefined
  ) {
    ancestorIds.add(cursor.sessionId);
  }

  // Mission sessions have their own lineage semantics, and /btw forks are
  // hidden side conversations; both stay out of the conversational tree
  // unless the user is inside one (or, for /btw, includeHidden is set).
  const isExcludedLink = (link: SessionCandidate): boolean => {
    if (ancestorIds.has(link.sessionId)) {
      return false;
    }
    if (link.summary.decompSessionType) {
      return true;
    }
    return link.isHidden && !includeHidden;
  };

  const familyCandidates = [...candidatesById.values()].filter((candidate) =>
    reachesRootThroughIncludedLinks(
      candidate,
      rootId,
      candidatesById,
      isExcludedLink
    )
  );

  return mapWithConcurrency(
    familyCandidates,
    SESSION_READ_CONCURRENCY,
    async (candidate): Promise<SessionFamilyMember> => ({
      sessionId: candidate.sessionId,
      sessionPath: candidate.sessionPath,
      summary: candidate.summary,
      events: await readNodeEvents(candidate.sessionPath),
      isHidden: candidate.isHidden,
    })
  );
}
