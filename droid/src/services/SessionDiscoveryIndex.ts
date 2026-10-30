import fs from 'fs';
import path from 'path';

import { z } from 'zod';

import {
  SessionSummaryEventSchema,
  type SessionSummaryEvent,
} from '@factory/common/session/summary';
import { type DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import {
  SessionArtifactsSchema,
  SessionTagSchema,
  SessionWorktreeMetadataSchema,
  type SessionArtifact,
  type SessionTag,
  type SessionWorktreeMetadata,
} from '@factory/droid-sdk-core/protocol/session';
import { logWarnOnce } from '@factory/logging';
import {
  noteSessionFilesChanged,
  noteSessionIndexAppend,
  noteSessionIndexMutation,
} from '@factory/runtime/session-index';
import { sessionProjectKey } from '@factory/runtime/session-paths';
import { getErrorKind } from '@factory/utils/errors';
import { projectSessionListingMessage } from '@factory/utils/messages';

import {
  getDecompSessionTypeFromTags,
  getMissionSessionTagMetadata,
} from '@/services/mission/sessionTags';

/**
 * What this process last reported for a session it created or retitled: the
 * facts a later settings change has to report again, since that change reads
 * only the settings file. Held in memory for the life of the process.
 */
interface NotedSession {
  id: string;
  sessionPath: string;
  title: string;
  owner: string;
  messageCount: number;
  /**
   * Whether the session contains at least one message the user would see in
   * the transcript (visibility !== LLMOnly and not hidden from user views).
   * Sessions that only hold LLM-only/system notices (e.g. an MCP auth prompt
   * persisted to an otherwise-untouched session) are `false`, which keeps them
   * out of the non-empty session history and the picker.
   */
  hasUserVisibleMessages: boolean;
  modifiedTimeMs: number;
  createdTimeMs: number;
  cwd?: string;
  decompSessionType?: DecompSessionType;
  decompMissionId?: string;
  archivedAt?: string;
  organizationId?: string;
}

interface SessionSettingsMetadata {
  archivedAt?: string;
  decompSessionType?: DecompSessionType;
  decompMissionId?: string;
  /** Every tag on the settings file; the index stores the whole set. */
  tags?: readonly SessionTag[];
  worktree?: SessionWorktreeMetadata;
  artifacts?: readonly SessionArtifact[];
}

interface NormalizedStat {
  birthtime: Date;
  ctime: Date;
  mtime: Date;
  size: number;
}

const SessionSettingsMetadataSchema = z.object({
  archivedAt: z.string().optional().catch(undefined),
  tags: z
    .array(z.unknown())
    .optional()
    .catch(undefined)
    .transform((items) =>
      items?.flatMap((item) => {
        const parsed = SessionTagSchema.safeParse(item);
        return parsed.success ? [parsed.data] : [];
      })
    ),
  worktree: SessionWorktreeMetadataSchema.optional().catch(undefined),
  artifacts: SessionArtifactsSchema.optional().catch(undefined),
});

/**
 * A session has user-visible content unless every one of its message lines is
 * provably hidden (LLM-only/system) or a sideband hook receipt. Unparseable or
 * non-message lines are treated as content so we only ever hide sessions we
 * can prove hold nothing but LLM-only/system notices and hook receipts.
 */
function scanHasUserVisibleMessages(
  lines: string[],
  startIndex: number
): boolean {
  for (let index = startIndex + 1; index < lines.length; index++) {
    const line = lines[index];
    if (!line?.trim()) {
      continue;
    }

    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return true;
    }

    const message = projectSessionListingMessage(event);
    if (message === null || message.isUserVisible) {
      return true;
    }
  }

  return false;
}

function readHasUserVisibleMessages(sessionPath: string): boolean {
  try {
    const content = fs.readFileSync(sessionPath, 'utf-8');
    const lines = content.split('\n');
    const firstLineIndex = lines.findIndex((line) => line.trim().length > 0);
    if (firstLineIndex === -1) {
      return false;
    }
    return scanHasUserVisibleMessages(lines, firstLineIndex);
  } catch {
    return true;
  }
}

/** The transcript's summary line, or undefined when it cannot be read. */
function readSessionSummary(
  sessionPath: string
): SessionSummaryEvent | undefined {
  try {
    const content = fs.readFileSync(sessionPath, 'utf-8');
    const firstLine = content.split('\n').find((line) => line.trim());
    return firstLine === undefined
      ? undefined
      : SessionSummaryEventSchema.parse(JSON.parse(firstLine));
  } catch (error) {
    // The kind only: a parse error's message quotes the transcript.
    logWarnOnce(
      'session-discovery-summary-unreadable',
      'Could not read a session summary for its index row',
      { source: 'session-index', reason: getErrorKind(error) }
    );
    return undefined;
  }
}

function getSettingsPath(sessionPath: string, sessionId: string): string {
  return path.join(path.dirname(sessionPath), `${sessionId}.settings.json`);
}

function parseSessionSettingsMetadata(
  content: string
): SessionSettingsMetadata {
  const parsed = SessionSettingsMetadataSchema.parse(JSON.parse(content));
  const tags = parsed.tags ?? [];
  return {
    archivedAt: parsed.archivedAt,
    decompSessionType: getDecompSessionTypeFromTags(tags),
    decompMissionId: getMissionSessionTagMetadata(tags)?.missionId,
    tags,
    worktree: parsed.worktree,
    artifacts: parsed.artifacts,
  };
}

function readSessionSettingsMetadata(
  settingsPath: string
): SessionSettingsMetadata {
  try {
    return parseSessionSettingsMetadata(fs.readFileSync(settingsPath, 'utf-8'));
  } catch {
    return {};
  }
}

/**
 * Copy what a read of the settings file says onto the session. Without a
 * settings file the mission fields come from `missionFallback`, the transcript
 * summary, when the caller read one, and are otherwise left as they were.
 */
function applySettingsMetadata(
  session: NotedSession,
  settingsMetadata: SessionSettingsMetadata,
  settingsStats: NormalizedStat | null,
  missionFallback?: Pick<
    SessionSettingsMetadata,
    'decompSessionType' | 'decompMissionId'
  >
): void {
  session.archivedAt = settingsMetadata.archivedAt;
  const mission = settingsStats ? settingsMetadata : missionFallback;
  if (mission) {
    session.decompSessionType = mission.decompSessionType;
    session.decompMissionId = mission.decompMissionId;
  }
}

function toDate(value: unknown): Date {
  if (value instanceof Date) {
    return value;
  }
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return new Date(0);
}

function normalizeStat(value: unknown): NormalizedStat {
  const stats = (value ?? {}) as Partial<fs.Stats>;
  return {
    birthtime: toDate(stats.birthtime ?? stats.ctime),
    ctime: toDate(stats.ctime),
    mtime: toDate(stats.mtime),
    size: typeof stats.size === 'number' ? stats.size : 0,
  };
}

function safeStatSync(filePath: string): NormalizedStat | null {
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    return normalizeStat(fs.statSync(filePath));
  } catch {
    return null;
  }
}

function getEffectiveSessionCwd(summary: {
  cwd?: string;
  lastCwd?: string;
}): string | undefined {
  return summary.lastCwd ?? summary.cwd;
}

/**
 * The CLI's producer for the SQLite session index: the one place that notices
 * a session changed and tells the index, from the process that changed it.
 * Listings read the index (`listSessionsFromIndex`); nothing here lists.
 */
export class SessionDiscoveryIndex {
  private readonly sessionsDir: string;

  private readonly noted = new Map<string, NotedSession>();

  constructor(sessionsDir: string) {
    this.sessionsDir = sessionsDir;
  }

  public noteSessionMutation(params: {
    sessionId: string;
    sessionPath: string;
    sessionSummary: SessionSummaryEvent;
    messageCount: number;
    sessionStats?: fs.Stats;
  }): void {
    const sessionStats = params.sessionStats
      ? normalizeStat(params.sessionStats)
      : safeStatSync(params.sessionPath);
    if (!sessionStats) {
      return;
    }

    const settingsPath = getSettingsPath(params.sessionPath, params.sessionId);
    const settingsStats = safeStatSync(settingsPath);
    const settingsMetadata = settingsStats
      ? readSessionSettingsMetadata(settingsPath)
      : {};

    const session: NotedSession = {
      id: params.sessionId,
      sessionPath: params.sessionPath,
      title: params.sessionSummary.title,
      owner: params.sessionSummary.owner,
      organizationId: params.sessionSummary.organizationId,
      messageCount: params.messageCount,
      hasUserVisibleMessages: readHasUserVisibleMessages(params.sessionPath),
      modifiedTimeMs: sessionStats.mtime.getTime(),
      createdTimeMs: (
        sessionStats.birthtime ||
        sessionStats.ctime ||
        sessionStats.mtime
      ).getTime(),
      cwd: getEffectiveSessionCwd(params.sessionSummary),
      decompSessionType: settingsStats
        ? settingsMetadata.decompSessionType
        : params.sessionSummary.decompSessionType,
      decompMissionId: settingsStats
        ? settingsMetadata.decompMissionId
        : params.sessionSummary.decompMissionId,
      archivedAt: settingsMetadata.archivedAt,
    };
    this.noted.set(params.sessionId, session);

    this.recordSessionIndexRow(session, settingsMetadata, settingsStats, {
      summaryRead: true,
      summary: params.sessionSummary,
    });
  }

  /**
   * Record that one event line was appended to a session's transcript.
   *
   * The cheap hook, and the one that runs most often: one `stat` of the
   * transcript and one SQLite update. The row's count decides whether the
   * picker lists the session and its recency orders it, and the indexed
   * listing does not re-read the directory to check either, so this is what
   * keeps them current.
   *
   * The row is told one more line and where it ends, added to its count
   * unless a refresh has already read it. The row's other columns are left
   * alone; settings changes reach it through their own hooks.
   *
   * The noted session counts the line too. A settings change reports the
   * noted count, and the index drops appends it holds for a session when a
   * later report replaces them, on the grounds that the later count includes
   * them; one that did not would leave the row short of every held append.
   */
  public noteSessionAppend(params: {
    sessionId: string;
    sessionPath: string;
    /** Whether the appended line is one the picker shows as a message. */
    userVisible: boolean;
  }): void {
    const sessionStats = safeStatSync(params.sessionPath);
    if (!sessionStats) return;
    noteSessionIndexAppend(
      {
        sessionId: params.sessionId,
        lineEnds: [sessionStats.size],
        modifiedTimeMs: sessionStats.mtime.getTime(),
        userVisible: params.userVisible,
      },
      params.sessionPath
    );
    const session = this.noted.get(params.sessionId);
    if (!session) return;
    session.messageCount += 1;
    session.modifiedTimeMs = sessionStats.mtime.getTime();
    if (params.userVisible) session.hasUserVisibleMessages = true;
  }

  /**
   * Mirrors one session into the SQLite session index.
   *
   * Called from every method that changes a session rather than from
   * `noteSessionMutation` alone, because the row carries settings-derived
   * columns — `archived_at`, `tags`, `mission` — and archiving a session only ever
   * reaches `noteSessionSettingsMutation`. A row fed from one of the two hooks
   * would go stale the moment a user archived something.
   *
   * The settings metadata is passed in rather than re-read: both callers have
   * already read the file.
   *
   * The callee is synchronous, cannot throw, and never opens the database
   * itself, so this is bookkeeping rather than a call that can affect the
   * session.
   *
   * `summaryRead` is true only where the caller holds the summary line it just
   * read or wrote. Elsewhere the title and tenancy are whatever this process
   * last saw, and in the TUI that is the placeholder its worker has since
   * replaced. Only then is `summary` passed, for the summary fields the noted
   * session does not keep.
   */
  private recordSessionIndexRow(
    session: NotedSession,
    settingsMetadata: SessionSettingsMetadata,
    settingsStats: NormalizedStat | null,
    {
      summaryRead,
      summary,
    }: { summaryRead: boolean; summary?: SessionSummaryEvent }
  ): void {
    noteSessionIndexMutation({
      sessionId: session.id,
      summaryRead,
      // The directory relative to the sessions root rather than either absolute
      // path: the index derives both files from this and the id, so a renamed
      // project directory cannot leave a stale path behind. Covers all three
      // layouts, including the global root, whose key is the empty string.
      projectKey: sessionProjectKey(this.sessionsDir, session.sessionPath),
      cwd: session.cwd,
      title: session.title,
      orgId: session.organizationId,
      // May be the empty string for a session written before the field
      // existed; passed through as undefined so the column stays NULL rather
      // than recording an empty tenant a reader could mistake for a real one.
      owner: session.owner === '' ? undefined : session.owner,
      mission: session.decompMissionId,
      // The role resolved from the settings' structured tag metadata, or the
      // transcript summary when there is no settings file. Encoded into the
      // tags' derived role key, not stored on its own.
      missionRole: session.decompSessionType,
      tags: settingsMetadata.tags,
      worktree: settingsMetadata.worktree,
      artifacts: settingsMetadata.artifacts,
      hostId: summary?.hostId,
      parent: summary?.parent ?? undefined,
      callingSessionId: summary?.callingSessionId,
      callingToolUseId: summary?.callingToolUseId,
      hasUserVisibleMessages: session.hasUserVisibleMessages,
      archivedAt: session.archivedAt,
      // A file system without creation times reports the epoch, which is no
      // answer at all.
      firstEventAtMs:
        session.createdTimeMs > 0 ? session.createdTimeMs : undefined,
      modifiedTimeMs: session.modifiedTimeMs,
      messagesCount: session.messageCount,
      // The mtime of the file `tags` came from, when there was one: what tells
      // the index the settings were read even when they carried nothing, and
      // tells the ingest pass it need not read that version again.
      ...(settingsStats
        ? { settingsMtimeMs: settingsStats.mtime.getTime() }
        : {}),
    });
  }

  public noteSessionSettingsMutation(params: {
    sessionId: string;
    sessionPath: string;
  }): void {
    const session = this.noted.get(params.sessionId);
    if (!session) {
      // This process reported nothing else about the session, so the row is
      // re-read from its files.
      void noteSessionFilesChanged(params.sessionPath);
      return;
    }

    const settingsPath = getSettingsPath(params.sessionPath, params.sessionId);
    const settingsStats = safeStatSync(settingsPath);
    const settingsMetadata = settingsStats
      ? readSessionSettingsMetadata(settingsPath)
      : {};
    // The transcript summary is only a mission fallback for when no settings
    // file exists. Reading the whole .jsonl for a settings-only mutation (e.g.
    // archiving a long session) would stall the caller, so keep the read
    // conditional on that case.
    const sessionSummary = settingsStats
      ? undefined
      : (readSessionSummary(params.sessionPath) ?? {});

    applySettingsMetadata(
      session,
      settingsMetadata,
      settingsStats,
      sessionSummary
    );

    this.recordSessionIndexRow(session, settingsMetadata, settingsStats, {
      summaryRead: false,
    });
  }
}
