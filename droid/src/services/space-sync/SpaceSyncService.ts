import * as fs from 'fs';
import * as path from 'path';

import {
  SHARED_FOLDERS_COMPLIANCE_DISABLED_CODE,
  SHARED_FOLDERS_DISABLED_CODE,
} from '@factory/common/organization';
import { MissionV2SessionKind } from '@factory/common/session';
import { CONTEXT_NAME_MAX_LENGTH } from '@factory/droid-sdk-core/protocol/context';
import { logWarn } from '@factory/logging';
import { resolveWriteTarget } from '@factory/runtime/shell';
import { getErrorCode } from '@factory/utils/errors/errorCode';
import { withTimeout } from '@factory/utils/function/timeout';
import { isSharedFolderAllowed } from '@factory/utils/organization/compliance/utils';
import {
  getMissionV2SessionTagMetadata,
  getMissionV2SpaceId,
  isSessionPlaceholderTitle,
} from '@factory/utils/session';

import { readBackendSession } from '@/api/sessions';
import {
  type AgentRuntimeScope,
  getAgentRuntimeScope,
  runInAgentRuntimeScope,
} from '@/runtime/agent/AgentRuntimeScope';
import { isMissionsV2SharedContextEnabled } from '@/services/mission/missionV2Access';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import {
  checkContextAccess,
  createMembersSpace,
  createSpaceSyncApi,
  isDefiniteRejection,
  resolveContextApiOptions,
} from '@/services/space-sync/api';
import {
  listAttachments,
  readAttachment,
  writeAttachment,
} from '@/services/space-sync/attachments';
import {
  FOLDER_POLICY_NOTICE_HOLD_MS,
  IDLE_EXPIRY_MS,
  POLL_INTERVAL_MS,
  TRANSCRIPT_FLUSH_TIMEOUT_MS,
} from '@/services/space-sync/constants';
import {
  FolderTranscript,
  SharedFolderOffReason,
  SharedFolderStateKind,
  SpaceArea,
  SpacesPathKind,
  TranscriptPublishResult,
} from '@/services/space-sync/enums';
import { readJsonFile, writeJsonFile } from '@/services/space-sync/files';
import { planSharedFolderNotice } from '@/services/space-sync/guidance';
import {
  getSpaceLayout,
  getSpacesRoot,
  isContextId,
  locateSpacesPath,
} from '@/services/space-sync/layout';
import { RevokedSpaceSchema } from '@/services/space-sync/schema';
import type { SpaceAttachment } from '@/services/space-sync/schema';
import { SpaceDocCopy } from '@/services/space-sync/SpaceDocCopy';
import { SpaceMirror } from '@/services/space-sync/SpaceMirror';
import { TranscriptPublisher } from '@/services/space-sync/transcripts';
import type {
  DocCopySyncResult,
  MirrorSyncResult,
  SharedFolderNotice,
  SharedFolderState,
  SpaceSyncApi,
  SpaceSyncResult,
  SpaceSyncServiceOptions,
} from '@/services/space-sync/types';
import { getTaskInvocationByChildSessionId } from '@/services/task-invocations/taskInvocationStore';

import type { ContextSpace } from '@factory/droid-sdk-core/protocol/context';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';
import type { ContextApiOptions } from '@factory/droid-sdk-ext/node';

const API_OPTIONS_TTL_MS = 5 * 60_000;
const MAX_SESSION_ANCESTRY = 8;
const MISSION_RETRY_MS = 60_000;
/**
 * How often an agent without a space reads its orchestrator's session record
 * for one, so a space created on another machine reaches it within a request
 * or two.
 */
const MISSION_LOOKUP_MS = 5_000;
/** How often an orchestrator refused a space asks whether shared folders are allowed again. */
const REFUSED_MISSION_PROBE_MS = 30_000;
const SYNC_LOCK_WAIT_MS = 5_000;
/** A read skips the refresh when one that started this recently finished. */
const READ_FRESH_MS = 2_000;
/** After this long a read goes ahead on the copy as it is. */
const READ_WAIT_MS = 3_000;
const UUID_IN_TEXT =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

const SPACE_AREAS: readonly SpaceArea[] = [SpaceArea.Docs, SpaceArea.Sessions];

/** Truncates by UTF-16 code units, the unit the context API's limit counts, without splitting a surrogate pair. */
function missionSpaceName(title: string | null): string {
  const trimmed = title?.trim();
  const name =
    trimmed && !isSessionPlaceholderTitle(trimmed)
      ? `Workstream: ${trimmed}`
      : 'Workstream';
  let truncated = '';
  for (const char of name) {
    if (truncated.length + char.length > CONTEXT_NAME_MAX_LENGTH) break;
    truncated += char;
  }
  return truncated;
}

/**
 * The session title, or null where the organization keeps titles off the
 * server: contents sync is off and titles are not opted into sync-off
 * metadata. Every member sees a space's name, and the server cannot tell a
 * title from any other name.
 */
function storableSessionTitle(sessionId: string): string | null {
  const settings = getSettingsService();
  const titleStorable =
    settings.getSettings().general?.cloudSessionSync !== false ||
    settings.isSessionTitleInMetadataAllowed();
  return titleStorable ? getSessionService().getSessionTitle(sessionId) : null;
}

/**
 * Whether the current session's own transcript goes to its shared folder,
 * read in that session's runtime scope: its live consent says whether, and
 * the organization's settings, then its orchestrator's, say why not. The
 * reason reads the org snapshot the consent was resolved from, without
 * `isOrgPolicyAuthoritative()`: that turns false whenever the settings
 * manager re-commits an unchanged snapshot, until this service resolves it
 * again, which made the reason flap within a turn.
 */
function ownTranscriptState(): FolderTranscript {
  const settings = getSettingsService();
  if (settings.getCloudSessionSyncConsent().enabled) {
    return FolderTranscript.Published;
  }
  if (settings.getOrgSettings().general?.cloudSessionSync === false) {
    return FolderTranscript.OrgOff;
  }
  return settings.isMissionCloudSyncAllowed()
    ? FolderTranscript.UserOff
    : FolderTranscript.OrchestratorOff;
}

/**
 * Why the server turned shared folders off, from its refusal's code: the
 * organization's own setting or Factory's storage policy. Either one revokes
 * a space and is lifted the same way; only what the model is told differs.
 */
function folderOffReason(
  code: string | undefined
): SharedFolderOffReason | undefined {
  switch (code) {
    case SHARED_FOLDERS_DISABLED_CODE:
      return SharedFolderOffReason.OrgSetting;
    case SHARED_FOLDERS_COMPLIANCE_DISABLED_CODE:
      return SharedFolderOffReason.Compliance;
    default:
      return undefined;
  }
}

function sharedFoldersOffBy(error: unknown): SharedFolderOffReason | undefined {
  return isDefiniteRejection(error) ? folderOffReason(error.code) : undefined;
}

/**
 * The organization settings the server checks before it serves a shared
 * folder. The server alone decides; a change only makes it worth asking
 * again at once.
 */
function sharedFolderPolicy(): string {
  const general = getSettingsService().getOrgSettings().general;
  return JSON.stringify([
    general?.cloudSessionSync,
    general?.allowSharedFoldersWhenSyncOff,
  ]);
}

async function readRecordedMissionSpaceId(
  orchestratorSessionId: string
): Promise<string | undefined> {
  const record = await readBackendSession(orchestratorSessionId);
  return getMissionV2SpaceId(record?.tags ?? undefined);
}

/**
 * Keeps the shared-context spaces attached to agent sessions mirrored under
 * ~/.factory/spaces. One instance per process: the daemon hosts every
 * session's agent loop in-process, so it serves all of them, and per-space
 * file locks keep other CLI processes from syncing the same copy at once.
 *
 * Each space has one read-only copy per machine. Sessions attach to a space
 * to learn where the copy is and to keep it fresh while they are active;
 * they change documents only through `droid space doc edit` / `doc write`.
 */
export class SpaceSyncService {
  private readonly spaces = new Map<
    string,
    {
      baseUrl: string | undefined;
      api: SpaceSyncApi;
      copy: SpaceDocCopy;
      mirror: SpaceMirror;
      publisher: TranscriptPublisher;
    }
  >();

  private readonly activeSessions = new Map<string, number>();

  private apiOptions:
    | { value: Promise<ContextApiOptions>; baseUrl?: string; expiresAt: number }
    | undefined;

  private timer: NodeJS.Timeout | undefined;

  private polling = false;

  /** In-flight refreshes of each space's documents. */
  private readonly docRefreshes = new Map<string, Promise<DocCopySyncResult>>();

  /** In-flight refreshes of each space's transcripts. */
  private readonly transcriptRefreshes = new Map<
    string,
    Promise<MirrorSyncResult>
  >();

  /** When the last completed refresh of each `<spaceId>/<area>` started. */
  private readonly refreshedAt = new Map<string, number>();

  /**
   * Each session's attachments as of its last refresh, with whether the
   * session's own Mission attachment had been written, or its preparation
   * had ended without one, when that read started.
   */
  private readonly attachedBySession = new Map<
    string,
    { attached: SpaceAttachment[]; missionAttachedAtRead: boolean }
  >();

  private readonly missionPrepared = new Set<string>();

  /**
   * Sessions whose Mission space the organization refused, with the
   * refusal's code and message. Only callers that ignore the retry delay try
   * again, since a manager can lift the refusal while the process runs.
   */
  private readonly missionRefused = new Map<
    string,
    { code: string | undefined; detail: string; policy: string | undefined }
  >();

  /**
   * Orchestrators whose space the organization refused because it turned
   * shared folders off, with the runtime scope they run in (held weakly, to
   * tell when the session is unloaded) and when the background poll next
   * asks whether folders are allowed again.
   */
  private readonly refusedOrchestrators = new Map<
    string,
    { scope: WeakRef<AgentRuntimeScope> | undefined; probeAt: number }
  >();

  /** `sharedFolderPolicy()` as of the last request boundary. */
  private folderPolicy: string | undefined;

  /** When this process first saw `folderPolicy`. */
  private folderPolicySince = 0;

  /** When each session's notice first waited for the server about its folder. */
  private readonly noticeHoldStarts = new Map<
    string,
    { spaceId: string; at: number }
  >();

  /**
   * Spaces the server refused because shared folders are turned off, with
   * why and whether their local copy is deleted yet. The background poll
   * only asks whether they are back, and finishes a deletion another process
   * kept locked, until a full sync succeeds again.
   */
  private readonly revokedSpaces = new Map<
    string,
    { copyDeleted: boolean; reason: SharedFolderOffReason }
  >();

  /** Spaces whose recorded refusal this process has read. */
  private readonly revocationsRead = new Set<string>();

  /** When each agent without a space may next look its orchestrator's up. */
  private readonly missionLookupAt = new Map<string, number>();

  /**
   * Sessions whose own Mission attachment this process has written. Set
   * before preparation ends, so a space detached during the first sync is
   * not mistaken for one whose attachment is still on its way.
   */
  private readonly missionAttached = new Set<string>();

  private readonly missionPreparing = new Map<string, Promise<void>>();

  private readonly missionRetryAt = new Map<string, number>();

  /**
   * Each session's live Cloud Sync consent, taken in its own runtime scope:
   * project settings can answer differently for sessions on one machine, and
   * the background poll runs in whichever scope started it. The scope is
   * held weakly, only to tell when the session has ended or left the folder
   * whose settings answered.
   */
  private readonly transcriptConsent = new Map<
    string,
    {
      consent: Readonly<{ enabled: boolean }>;
      scope?: { ref: WeakRef<AgentRuntimeScope>; cwd: string };
    }
  >();

  private readonly root: string;

  private readonly createApi?: SpaceSyncServiceOptions['createApi'];

  private readonly createSpace?: SpaceSyncServiceOptions['createSpace'];

  private readonly readMissionSpaceId: NonNullable<
    SpaceSyncServiceOptions['readMissionSpaceId']
  >;

  private readonly checkContextAccess: NonNullable<
    SpaceSyncServiceOptions['checkContextAccess']
  >;

  private readonly transcriptFlushTimeoutMs: number;

  constructor(options: SpaceSyncServiceOptions = {}) {
    this.root = options.root ?? getSpacesRoot();
    this.createApi = options.createApi;
    this.createSpace = options.createSpace;
    this.readMissionSpaceId =
      options.readMissionSpaceId ?? readRecordedMissionSpaceId;
    this.checkContextAccess =
      options.checkContextAccess ??
      (async () => await checkContextAccess(() => this.resolveApiOptions()));
    this.transcriptFlushTimeoutMs =
      options.transcriptFlushTimeoutMs ?? TRANSCRIPT_FLUSH_TIMEOUT_MS;
  }

  /**
   * Shared spaces ship behind the Missions 2.0 flag. With it off, nothing
   * creates, attaches, polls, or refreshes a space, so turning it off stops
   * sync for sessions that attached earlier too.
   */
  private enabled(): boolean {
    return isMissionsV2SharedContextEnabled();
  }

  private apiFor(spaceId: string, baseUrl: string | undefined): SpaceSyncApi {
    return (
      this.createApi?.(spaceId, baseUrl) ??
      createSpaceSyncApi(spaceId, () => this.resolveApiOptions(baseUrl))
    );
  }

  private resolveApiOptions(baseUrl?: string): Promise<ContextApiOptions> {
    const cached = this.apiOptions;
    if (cached && cached.baseUrl === baseUrl && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    const value = resolveContextApiOptions(baseUrl);
    this.apiOptions = {
      value,
      baseUrl,
      expiresAt: Date.now() + API_OPTIONS_TTL_MS,
    };
    value.catch(() => {
      if (this.apiOptions?.value === value) this.apiOptions = undefined;
    });
    return value;
  }

  private getSpace(spaceId: string, baseUrl?: string) {
    let space = this.spaces.get(spaceId);
    if (!space || space.baseUrl !== baseUrl) {
      const api = this.apiFor(spaceId, baseUrl);
      space = {
        baseUrl,
        api,
        copy: new SpaceDocCopy(spaceId, api, this.root),
        mirror: new SpaceMirror(spaceId, api, this.root),
        publisher: new TranscriptPublisher(spaceId, api),
      };
      this.spaces.set(spaceId, space);
      for (const area of SPACE_AREAS) {
        this.refreshedAt.delete(`${spaceId}/${area}`);
      }
    }
    return space;
  }

  /**
   * The session and the chain of sessions that spawned it. A subagent uses
   * the attachment of its nearest attached ancestor unless it has its own. A
   * Missions 2.0 agent attaches for itself, so the chain stops at it.
   */
  private sessionLineage(sessionId: string): string[] {
    const sessionService = getSessionService();
    const lineage = [sessionId];
    let current = sessionId;
    for (let depth = 0; depth < MAX_SESSION_ANCESTRY; depth++) {
      if (
        current === sessionService.getCurrentSessionId() &&
        getMissionV2SessionTagMetadata(sessionService.getCurrentSessionTags())
          ?.kind === MissionV2SessionKind.Agent
      ) {
        break;
      }
      const parent =
        getTaskInvocationByChildSessionId(current)?.parentSessionId ??
        sessionService.getCallingSessionId(current);
      if (!parent || lineage.includes(parent)) break;
      lineage.push(parent);
      current = parent;
    }
    return lineage;
  }

  /**
   * Spaces attached to the session, or to its nearest ancestor attached to
   * the same space. `ownOnly` excludes attachments inherited from ancestors.
   */
  async findAttachments(
    sessionId: string,
    { ownOnly = false }: { ownOnly?: boolean } = {}
  ): Promise<SpaceAttachment[]> {
    let spaceIds: string[];
    try {
      spaceIds = (await fs.promises.readdir(this.root)).filter(isContextId);
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') return [];
      throw error;
    }
    const lineage = (
      ownOnly ? [sessionId] : this.sessionLineage(sessionId)
    ).filter(isContextId);
    const found: SpaceAttachment[] = [];
    for (const spaceId of spaceIds.sort()) {
      for (const ownerId of lineage) {
        const attachment = await readAttachment(spaceId, ownerId, this.root);
        if (!attachment) continue;
        found.push(attachment);
        break;
      }
    }
    return found;
  }

  /** Never throws: space sync must not fail the agent's request. */
  private async findAttachmentsSafely(
    sessionId: string
  ): Promise<SpaceAttachment[]> {
    try {
      return await this.findAttachments(sessionId);
    } catch (error) {
      logWarn('[SpaceSync] Failed to read space attachments', {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  /** Keeps the session's attached spaces polled in the background. */
  activate(sessionId: string): void {
    this.activeSessions.set(sessionId, Date.now());
    this.startPolling();
  }

  private startPolling(): void {
    if (!this.timer) {
      this.timer = setInterval(() => {
        this.poll().catch((error: unknown) => {
          logWarn('[SpaceSync] Background poll failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }, POLL_INTERVAL_MS);
      this.timer.unref();
    }
  }

  /**
   * Stops polling and forgets every session, then waits for the copy
   * refreshes in flight, which keep writing into the spaces root until they
   * finish.
   */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.activeSessions.clear();
    this.attachedBySession.clear();
    await Promise.allSettled([
      ...this.docRefreshes.values(),
      ...this.transcriptRefreshes.values(),
    ]);
  }

  /** Drops the session's attachments, which every refresh reads again. */
  private forgetSession(sessionId: string): void {
    this.activeSessions.delete(sessionId);
    this.attachedBySession.delete(sessionId);
    this.noticeHoldStarts.delete(sessionId);
  }

  /** One background pass over every space an active session uses. */
  async poll(): Promise<void> {
    if (this.polling) return;
    if (!this.enabled()) {
      await this.stop();
      return;
    }
    this.polling = true;
    try {
      const now = Date.now();
      for (const [sessionId, lastActive] of this.activeSessions) {
        if (now - lastActive > IDLE_EXPIRY_MS) this.forgetSession(sessionId);
      }
      await this.retryRefusedOrchestrators();
      if (this.activeSessions.size === 0) {
        if (this.refusedOrchestrators.size === 0) await this.stop();
        return;
      }
      const spaces = new Map<string, string | undefined>();
      for (const sessionId of this.activeSessions.keys()) {
        for (const attachment of await this.findAttachmentsSafely(sessionId)) {
          if (!spaces.has(attachment.spaceId)) {
            spaces.set(attachment.spaceId, attachment.baseUrl);
          }
        }
      }
      for (const [spaceId, baseUrl] of spaces) {
        await (this.revokedSpaces.has(spaceId)
          ? this.restoreIfAllowed(spaceId, baseUrl)
          : this.syncSpaceSafely(spaceId, baseUrl));
      }
    } finally {
      this.polling = false;
    }
  }

  /**
   * Creates the space of each orchestrator the organization refused one as
   * soon as the server allows shared folders again, without waiting for the
   * orchestrator's next request: its agents may be working while it is idle.
   * Each asks the server at most every REFUSED_MISSION_PROBE_MS, in its own
   * runtime scope, for as long as its session stays loaded in this process.
   */
  private async retryRefusedOrchestrators(): Promise<void> {
    for (const [sessionId, watch] of this.refusedOrchestrators) {
      const scope = watch.scope?.deref();
      if (watch.scope && !scope?.isActive) {
        this.refusedOrchestrators.delete(sessionId);
        continue;
      }
      if (watch.probeAt > Date.now()) continue;
      watch.probeAt = Date.now() + REFUSED_MISSION_PROBE_MS;
      const retry = async () => {
        if (getSessionService().getCurrentSessionId() !== sessionId) {
          this.refusedOrchestrators.delete(sessionId);
          return;
        }
        try {
          await this.checkContextAccess();
        } catch {
          return;
        }
        await this.prepareMissionSession(sessionId, { ignoreRetryDelay: true });
      };
      await (scope ? runInAgentRuntimeScope(scope, retry) : retry());
    }
  }

  /**
   * One full pass over a space, the same for the daemon's poll and
   * `droid space sync`: publishes the transcripts attached on this machine,
   * then refreshes the copy of the space's documents and transcripts. Throws
   * when the copy could not be refreshed, after deleting it when the
   * organization turned shared folders off.
   */
  async syncSpace(
    spaceId: string,
    baseUrl: string | undefined
  ): Promise<SpaceSyncResult> {
    const published = await this.publishTranscripts(spaceId, baseUrl);
    const resolveBaseUrl = async () => baseUrl;
    const [docs, transcripts] = await Promise.allSettled([
      this.refreshDocs(spaceId, resolveBaseUrl),
      this.refreshTranscripts(spaceId, resolveBaseUrl),
    ]);
    if (docs.status === 'rejected' || transcripts.status === 'rejected') {
      const errors = [docs, transcripts].flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : []
      );
      const offReason = errors.map(sharedFoldersOffBy).find(Boolean);
      if (offReason) await this.revokeSpace(spaceId, offReason);
      throw errors[0];
    }
    // A copy another process kept locked may not be downloaded yet.
    if (!docs.value.locked && !transcripts.value.locked) {
      this.revokedSpaces.delete(spaceId);
      await this.recordRevocation(spaceId, undefined);
    }
    return { published, docs: docs.value, transcripts: transcripts.value };
  }

  /**
   * Deletes this machine's copy of a space whose organization's shared
   * folders are turned off; the server keeps the documents. Attachments
   * stay, so the sessions keep polling, learn when the folder is back, and
   * download it again. So do edits the server never accepted, which exist only here.
   * The copy is shared by every session on the machine, and the setting
   * applies to the whole organization. Never throws.
   */
  private async revokeSpace(
    spaceId: string,
    reason: SharedFolderOffReason
  ): Promise<void> {
    if (!this.revokedSpaces.has(spaceId)) {
      logWarn(
        '[SpaceSync] Shared folders are turned off for the organization; deleting the local copy',
        { contextId: spaceId, reason }
      );
    }
    this.revokedSpaces.set(spaceId, { copyDeleted: false, reason });
    await this.recordRevocation(spaceId, reason);
    // A refresh still running would write into the deleted copy.
    await Promise.allSettled([
      this.docRefreshes.get(spaceId),
      this.transcriptRefreshes.get(spaceId),
    ]);
    const { copy, mirror } = this.getSpace(
      spaceId,
      this.spaces.get(spaceId)?.baseUrl
    );
    this.spaces.delete(spaceId);
    for (const area of SPACE_AREAS) {
      this.refreshedAt.delete(`${spaceId}/${area}`);
    }
    try {
      const cleared = await Promise.all([
        copy.clear(SYNC_LOCK_WAIT_MS),
        mirror.clear(SYNC_LOCK_WAIT_MS),
      ]);
      const revoked = this.revokedSpaces.get(spaceId);
      if (revoked) revoked.copyDeleted = cleared.every(Boolean);
    } catch (error) {
      logWarn('[SpaceSync] Failed to delete a revoked space copy', {
        contextId: spaceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Records the refusal beside the attachments, which outlive the deleted
   * copy, or clears it once the space is served again, so a process started
   * later knows it before its first request to the server. Never throws.
   */
  private async recordRevocation(
    spaceId: string,
    reason: SharedFolderOffReason | undefined
  ): Promise<void> {
    const { revokedPath } = getSpaceLayout(spaceId, this.root);
    try {
      await (reason
        ? writeJsonFile(revokedPath, { reason })
        : fs.promises.rm(revokedPath, { force: true }));
    } catch (error) {
      logWarn('[SpaceSync] Failed to record a shared folder refusal', {
        contextId: spaceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Takes up a refusal an earlier process recorded, once per space: a
   * session resuming after a restart must not be told about a folder the
   * server refused, before this process has asked the server itself. The
   * poll then asks whether the folder is back. Never throws.
   */
  private async readRecordedRevocation(spaceId: string): Promise<void> {
    if (this.revocationsRead.has(spaceId)) return;
    this.revocationsRead.add(spaceId);
    try {
      const recorded = await readJsonFile(
        getSpaceLayout(spaceId, this.root).revokedPath,
        RevokedSpaceSchema
      );
      if (recorded && !this.revokedSpaces.has(spaceId)) {
        this.revokedSpaces.set(spaceId, {
          copyDeleted: false,
          reason: recorded.reason,
        });
      }
    } catch (error) {
      logWarn('[SpaceSync] Failed to read a recorded shared folder refusal', {
        contextId: spaceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** One request to ask whether a revoked space is back, and a full sync once it is. */
  private async restoreIfAllowed(
    spaceId: string,
    baseUrl: string | undefined
  ): Promise<void> {
    try {
      await this.getSpace(spaceId, baseUrl).api.getSpace();
    } catch (error) {
      const offReason = sharedFoldersOffBy(error);
      if (offReason) {
        const revoked = this.revokedSpaces.get(spaceId);
        if (revoked?.copyDeleted === false) {
          await this.revokeSpace(spaceId, offReason);
        } else if (revoked) {
          revoked.reason = offReason;
        }
      } else {
        logWarn('[SpaceSync] Could not check whether a shared folder is back', {
          contextId: spaceId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }
    await this.syncSpaceSafely(spaceId, baseUrl);
  }

  private async syncSpaceSafely(
    spaceId: string,
    baseUrl: string | undefined
  ): Promise<void> {
    try {
      await this.syncSpace(spaceId, baseUrl);
    } catch (error) {
      logWarn('[SpaceSync] Background sync failed', {
        contextId: spaceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private refreshDocs(
    spaceId: string,
    resolveBaseUrl: () => Promise<string | undefined>
  ): Promise<DocCopySyncResult> {
    return this.shareRefresh(
      this.docRefreshes,
      spaceId,
      SpaceArea.Docs,
      async () =>
        this.getSpace(spaceId, await resolveBaseUrl()).copy.sync(
          SYNC_LOCK_WAIT_MS
        )
    );
  }

  private refreshTranscripts(
    spaceId: string,
    resolveBaseUrl: () => Promise<string | undefined>
  ): Promise<MirrorSyncResult> {
    return this.shareRefresh(
      this.transcriptRefreshes,
      spaceId,
      SpaceArea.Sessions,
      async () =>
        this.getSpace(spaceId, await resolveBaseUrl()).mirror.sync(
          SYNC_LOCK_WAIT_MS
        )
    );
  }

  /** Runs `sync` unless a run for the same space is in flight, which callers then share. */
  private shareRefresh<T extends { locked: boolean }>(
    runs: Map<string, Promise<T>>,
    spaceId: string,
    area: SpaceArea,
    sync: () => Promise<T>
  ): Promise<T> {
    const running = runs.get(spaceId);
    if (running) return running;
    const startedAt = Date.now();
    const run = sync()
      .then((result) => {
        // A copy another process kept locked may still be mid-update.
        if (!result.locked)
          this.refreshedAt.set(`${spaceId}/${area}`, startedAt);
        return result;
      })
      .finally(() => runs.delete(spaceId));
    runs.set(spaceId, run);
    return run;
  }

  /**
   * Brings one area of a space's copy up to date for a read. Concurrent
   * calls share one run, and it does nothing when a refresh that started
   * within READ_FRESH_MS has finished. Never throws.
   */
  private async refreshArea(
    spaceId: string,
    area: SpaceArea,
    resolveBaseUrl: () => Promise<string | undefined>
  ): Promise<void> {
    if (this.revokedSpaces.has(spaceId)) return;
    const last = this.refreshedAt.get(`${spaceId}/${area}`);
    const running =
      area === SpaceArea.Docs
        ? this.docRefreshes.has(spaceId)
        : this.transcriptRefreshes.has(spaceId);
    if (!running && last !== undefined && Date.now() - last < READ_FRESH_MS)
      return;
    try {
      await (area === SpaceArea.Docs
        ? this.refreshDocs(spaceId, resolveBaseUrl)
        : this.refreshTranscripts(spaceId, resolveBaseUrl));
    } catch (error) {
      logWarn('[SpaceSync] Space refresh failed', {
        contextId: spaceId,
        error: error instanceof Error ? error.message : String(error),
      });
      const offReason = sharedFoldersOffBy(error);
      if (offReason) await this.revokeSpace(spaceId, offReason);
    }
  }

  /** The context host a session on this machine attached the space with. */
  async attachedBaseUrl(spaceId: string): Promise<string | undefined> {
    const attachments = await listAttachments(spaceId, this.root);
    return attachments.find((attachment) => attachment.baseUrl)?.baseUrl;
  }

  /**
   * The context API and this machine's copy of a space, for code that reads
   * or publishes its documents itself (through `writeSharedDocument` and
   * `editSharedDocument`), using the host the space was attached with.
   */
  async openSpaceDocuments(
    spaceId: string
  ): Promise<{ api: SpaceSyncApi; copy: SpaceDocCopy }> {
    const { api, copy } = this.getSpace(
      spaceId,
      await this.attachedBaseUrl(spaceId)
    );
    return { api, copy };
  }

  /**
   * Waits for the given space areas to be refreshed, at most READ_WAIT_MS;
   * a slow server leaves the read on the copy as it is.
   */
  private async awaitRefreshes(
    targets: ReadonlyMap<string, ReadonlySet<SpaceArea>>
  ): Promise<void> {
    const runs: Promise<void>[] = [];
    for (const [spaceId, areas] of targets) {
      const resolveBaseUrl = () => this.attachedBaseUrl(spaceId);
      for (const area of areas) {
        runs.push(this.refreshArea(spaceId, area, resolveBaseUrl));
      }
    }
    if (runs.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(runs),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, READ_WAIT_MS);
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
  }

  /** The spaces root, and its real path when that differs. */
  private rootAliases(): string[] {
    try {
      const realRoot = fs.realpathSync(this.root);
      return realRoot === this.root ? [this.root] : [this.root, realRoot];
    } catch {
      return [this.root];
    }
  }

  private async spaceDirs(): Promise<string[]> {
    try {
      return (await fs.promises.readdir(this.root)).filter(isContextId);
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') return [];
      throw error;
    }
  }

  /**
   * Refreshes the copies a file tool is about to read: the space areas that
   * `paths` point into, or every space for the spaces root itself, so the
   * read sees what the server holds now. Never throws.
   */
  async refreshForRead(paths: readonly string[]): Promise<void> {
    if (!this.enabled()) return;
    const targets = new Map<string, Set<SpaceArea>>();
    try {
      const roots = this.rootAliases();
      for (const filePath of paths) {
        const absolutePath = path.resolve(filePath);
        const relative = roots
          .map((root) => path.relative(root, absolutePath))
          .find((rel) => !rel.startsWith('..') && !path.isAbsolute(rel));
        if (relative === undefined) continue;
        const [spaceId, area] = relative === '' ? [] : relative.split(path.sep);
        const areas: readonly SpaceArea[] =
          area === undefined
            ? SPACE_AREAS
            : SPACE_AREAS.filter((value) => value === area);
        for (const id of spaceId ? [spaceId] : await this.spaceDirs()) {
          if (!isContextId(id)) continue;
          const set = targets.get(id) ?? new Set<SpaceArea>();
          for (const value of areas) set.add(value);
          targets.set(id, set);
        }
      }
    } catch (error) {
      logWarn('[SpaceSync] Failed to resolve spaces for a read', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    await this.awaitRefreshes(targets);
  }

  /**
   * Refreshes every space on this machine whose ID appears in a shell
   * command, since the command may read its copy. Never throws.
   */
  async refreshForCommand(command: string): Promise<void> {
    if (!this.enabled()) return;
    const mentioned = new Set(
      (command.match(UUID_IN_TEXT) ?? []).map((id) => id.toLowerCase())
    );
    if (mentioned.size === 0) return;
    const targets = new Map<string, ReadonlySet<SpaceArea>>();
    try {
      for (const spaceId of await this.spaceDirs()) {
        if (mentioned.has(spaceId.toLowerCase())) {
          targets.set(spaceId, new Set(SPACE_AREAS));
        }
      }
    } catch (error) {
      logWarn('[SpaceSync] Failed to resolve spaces for a command', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    await this.awaitRefreshes(targets);
  }

  /**
   * Starts refreshing the session's attached spaces without waiting, so the
   * copies are current by the time the model's tool calls read them.
   */
  async refreshAttachedSpaces(sessionId: string): Promise<SpaceAttachment[]> {
    if (!this.enabled()) return [];
    this.followFolderPolicy();
    // Taken before the read: the attachment is written before either flag
    // flips, so a flag that flips during the read is only ever paired with a
    // read that already holds the attachment. The live flag with an older
    // read would drop the mission space for one request and announce a
    // detachment that never happened.
    const missionAttachedAtRead = this.missionSettled(sessionId);
    const attached = await this.findAttachmentsSafely(sessionId);
    this.attachedBySession.set(sessionId, { attached, missionAttachedAtRead });
    if (
      attached.some(
        (attachment) =>
          attachment.transcript && attachment.agentSessionId === sessionId
      )
    ) {
      this.rememberTranscriptConsent(sessionId);
    }
    if (attached.length > 0) this.activate(sessionId);
    for (const attachment of attached) {
      await this.readRecordedRevocation(attachment.spaceId);
      const resolveBaseUrl = async () => attachment.baseUrl;
      for (const area of SPACE_AREAS) {
        void this.refreshArea(attachment.spaceId, area, resolveBaseUrl);
      }
    }
    return attached;
  }

  /**
   * Publishes every locally attached transcript in the space, not only the
   * active sessions', so a worker's final records still go out after its
   * loop ends. Parents are registered before children by retrying the ones
   * still waiting.
   */
  private async publishTranscripts(
    spaceId: string,
    baseUrl?: string
  ): Promise<Record<string, TranscriptPublishResult>> {
    const published: Record<string, TranscriptPublishResult> = {};
    const publisher = this.getSpace(spaceId, baseUrl).publisher;
    let pending = (await listAttachments(spaceId, this.root)).filter(
      (attachment) => attachment.transcript
    );
    // The server neither registers nor stores a transcript while the
    // organization keeps session contents off, so none is sent, not even the
    // lines through a paused line; publishing catches up once they are on.
    if (
      getSettingsService().getOrgSettings().general?.cloudSessionSync === false
    ) {
      for (const attachment of pending) {
        published[attachment.agentSessionId] = TranscriptPublishResult.Paused;
      }
      return published;
    }
    for (
      let pass = 0;
      pass < MAX_SESSION_ANCESTRY && pending.length > 0;
      pass++
    ) {
      const waiting: SpaceAttachment[] = [];
      for (const attachment of pending) {
        if (!attachment.transcript) continue;
        try {
          // Transcripts are session contents: each leaves the machine only
          // while its own session syncs those, asked right before each
          // upload. Without that, only the lines through its last paused
          // line go out, which were written while sync was on; the session
          // is still registered by id and parent, so the sessions under it
          // can publish theirs. The attachment keeps its transcript entry, so
          // publishing resumes when sync is turned back on.
          const mayPublish = this.mayPublishTranscript(
            attachment.agentSessionId
          );
          const result = await publisher.publish(
            attachment.agentSessionId,
            attachment.transcript,
            mayPublish
              ? () => this.mayPublishTranscript(attachment.agentSessionId)
              : () => true,
            { throughLastPause: !mayPublish }
          );
          published[attachment.agentSessionId] = result;
          if (result === TranscriptPublishResult.WaitingForParent)
            waiting.push(attachment);
        } catch (error) {
          published[attachment.agentSessionId] = TranscriptPublishResult.Failed;
          logWarn('[SpaceSync] Transcript publish failed', {
            contextId: spaceId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (waiting.length === pending.length) break;
      pending = waiting;
    }
    return published;
  }

  /**
   * Why the server refused the Mission's space, or revoked `spaceId`,
   * when shared folders are turned off. Taken from the server's answer,
   * since only the server knows whether its deployment enforces the setting.
   */
  sharedFolderOffReason(
    missionId: string,
    spaceId?: string
  ): SharedFolderOffReason | undefined {
    return (
      folderOffReason(this.missionRefused.get(missionId)?.code) ??
      (spaceId === undefined
        ? undefined
        : this.revokedSpaces.get(spaceId)?.reason)
    );
  }

  /**
   * Attaches a Missions 2.0 session to the mission's space. Runs at each
   * request boundary and is a no-op once the session is prepared. The
   * orchestrator creates the space on its first request and records it in
   * its `mission-v2` tag; `spawn-agent` copies it to each agent's tag. An
   * agent attaches to that space wherever it runs and publishes its
   * transcript under the orchestrator's. Concurrent calls share one run, and
   * the promise settles when it ends; request assembly does not wait for it,
   * so the model hears of a new attachment from the next request.
   * Never throws.
   *
   * `ignoreRetryDelay` makes one attempt even within MISSION_RETRY_MS of a
   * failure, including after an in-flight attempt fails, for callers that
   * cannot wait for a later turn. A change to the organization's folder
   * settings does the same once for a refused session. An orchestrator
   * refused because shared folders are off is also retried from the
   * background poll, so its space appears while it is idle.
   */
  async prepareMissionSession(
    sessionId: string,
    { ignoreRetryDelay = false }: { ignoreRetryDelay?: boolean } = {}
  ): Promise<void> {
    if (!isContextId(sessionId) || !this.enabled()) return;
    this.followFolderPolicy();
    if (this.missionPrepared.has(sessionId)) return;
    const refusal = this.missionRefused.get(sessionId);
    const retryNow =
      ignoreRetryDelay ||
      (refusal !== undefined && refusal.policy !== this.folderPolicy);
    if (refusal && !retryNow) return;
    const inFlight = this.missionPreparing.get(sessionId);
    if (inFlight) {
      await inFlight;
      if (!retryNow || this.missionPrepared.has(sessionId)) return;
    } else if (
      !retryNow &&
      (this.missionRetryAt.get(sessionId) ?? 0) > Date.now()
    ) {
      return;
    }
    let pending = this.missionPreparing.get(sessionId);
    if (!pending) {
      const policy = this.folderPolicy;
      pending = this.prepareMission(sessionId)
        .then((done) => {
          if (!done) return;
          this.missionPrepared.add(sessionId);
          this.missionRefused.delete(sessionId);
          this.refusedOrchestrators.delete(sessionId);
          this.missionLookupAt.delete(sessionId);
        })
        .catch((error: unknown) => {
          // A 403 means the organization refused shared context, so only a
          // caller that ignores the retry delay asks again; other failures are
          // retried on a later turn.
          if (isDefiniteRejection(error) && error.status === 403) {
            this.missionRefused.set(sessionId, {
              code: error.code,
              detail: error.message,
              policy,
            });
            if (folderOffReason(error.code)) {
              this.watchRefusedOrchestrator(sessionId);
            }
          } else {
            this.missionRefused.delete(sessionId);
            this.missionRetryAt.set(sessionId, Date.now() + MISSION_RETRY_MS);
          }
          logWarn('[SpaceSync] Failed to attach the Mission space', {
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => this.missionPreparing.delete(sessionId));
      this.missionPreparing.set(sessionId, pending);
    }
    await pending;
  }

  /**
   * Has the background poll create the space once the organization allows
   * shared folders again, when `sessionId` is an orchestrator. A manager, or
   * Factory for its storage policy, can lift this refusal, unlike one neither
   * explains. Called in the session's own runtime scope.
   */
  private watchRefusedOrchestrator(sessionId: string): void {
    const sessionService = getSessionService();
    if (
      sessionService.getCurrentSessionId() !== sessionId ||
      getMissionV2SessionTagMetadata(sessionService.getCurrentSessionTags())
        ?.kind !== MissionV2SessionKind.Orchestrator ||
      this.refusedOrchestrators.has(sessionId)
    ) {
      return;
    }
    const scope = getAgentRuntimeScope();
    this.refusedOrchestrators.set(sessionId, {
      scope: scope ? new WeakRef(scope) : undefined,
      probeAt: Date.now() + REFUSED_MISSION_PROBE_MS,
    });
    this.startPolling();
  }

  /**
   * Notes the organization's folder settings at a request boundary. When
   * they changed, failed attempts and paused transcripts are tried again at
   * once instead of after their delay.
   */
  private followFolderPolicy(): void {
    const policy = sharedFolderPolicy();
    if (policy === this.folderPolicy) return;
    const changed = this.folderPolicy !== undefined;
    this.folderPolicy = policy;
    this.folderPolicySince = Date.now();
    // Copies refreshed under other settings are asked about again at once,
    // so a notice waiting for the server's answer is not held for long.
    this.refreshedAt.clear();
    if (!changed) return;
    this.missionRetryAt.clear();
    this.missionLookupAt.clear();
    for (const { publisher } of this.spaces.values()) publisher.resume();
  }

  /** Returns true when the session needs no further preparation. */
  private async prepareMission(sessionId: string): Promise<boolean> {
    const sessionService = getSessionService();
    if (sessionService.getCurrentSessionId() !== sessionId) return false;
    const tags = sessionService.getCurrentSessionTags();
    const identity = getMissionV2SessionTagMetadata(tags);
    if (!identity) return false;
    if (identity.kind === MissionV2SessionKind.Agent) {
      // Daemon (Hackbot ADR-0003): a detached agent never attaches, not even
      // through the orchestrator's attachment that prepareMissionAgent falls
      // back to when the tag names no space.
      if (identity.detachedSpace) return true;
      return await this.prepareMissionAgent(
        sessionId,
        identity.missionId,
        getMissionV2SpaceId(tags)
      );
    }
    if (identity.missionId !== sessionId) return false;
    const existing = await this.findMissionAttachment(sessionId, sessionId);
    let spaceId = getMissionV2SpaceId(tags) ?? existing?.spaceId;
    if (!spaceId) {
      const space = await this.createMissionSpace(
        missionSpaceName(storableSessionTitle(sessionId))
      );
      spaceId = space.id;
    }
    const baseUrl =
      existing?.spaceId === spaceId ? existing.baseUrl : undefined;
    await this.attachMissionSession({
      spaceId,
      sessionId,
      ownerSessionId: sessionId,
      baseUrl,
    });
    if (
      getMissionV2SpaceId(sessionService.getCurrentSessionTags()) !== spaceId
    ) {
      await sessionService.setMissionV2SpaceId(sessionId, spaceId);
    }
    await this.syncSpaceSafely(spaceId, baseUrl);
    return true;
  }

  /**
   * An agent attaches to the space recorded on its own tag, using the host
   * its orchestrator attached with when that orchestrator runs on this
   * machine. An agent spawned before the orchestrator had a space falls back
   * to the orchestrator's attachment on this machine, or else to the space
   * its orchestrator's session record names, and checks again on each
   * request until there is one.
   */
  private async prepareMissionAgent(
    sessionId: string,
    orchestratorSessionId: string,
    taggedSpaceId: string | undefined
  ): Promise<boolean> {
    if (!isContextId(orchestratorSessionId)) return false;
    const orchestrator = await this.findMissionAttachment(
      orchestratorSessionId,
      orchestratorSessionId
    );
    const spaceId =
      (taggedSpaceId && isContextId(taggedSpaceId)
        ? taggedSpaceId
        : orchestrator?.spaceId) ??
      (await this.lookUpMissionSpace(sessionId, orchestratorSessionId));
    if (!spaceId) return false;
    const baseUrl =
      orchestrator?.spaceId === spaceId ? orchestrator.baseUrl : undefined;
    await this.attachMissionSession({
      spaceId,
      sessionId,
      ownerSessionId: orchestratorSessionId,
      baseUrl,
      parentSessionId: orchestratorSessionId,
    });
    if (taggedSpaceId !== spaceId) {
      // The notices describe the space from the tag, so an agent spawned
      // before its orchestrator had one learns it here.
      try {
        await getSessionService().setMissionV2SpaceId(sessionId, spaceId);
      } catch (error) {
        logWarn('[SpaceSync] Failed to record the Mission space on the agent', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    await this.syncSpaceSafely(spaceId, baseUrl);
    return true;
  }

  /**
   * The space an orchestrator on another machine recorded on its session
   * record, read at most every MISSION_LOOKUP_MS. Without one, asks the server whether
   * the agent may use shared context at all, so a refusal (such as the
   * organization turning shared folders off) reaches the agent's notices.
   */
  private async lookUpMissionSpace(
    sessionId: string,
    orchestratorSessionId: string
  ): Promise<string | undefined> {
    if ((this.missionLookupAt.get(sessionId) ?? 0) > Date.now()) return;
    this.missionLookupAt.set(sessionId, Date.now() + MISSION_LOOKUP_MS);
    const spaceId = await this.readMissionSpaceId(orchestratorSessionId);
    if (spaceId && isContextId(spaceId)) return spaceId;
    await this.checkContextAccess();
    return undefined;
  }

  private async attachMissionSession(params: {
    spaceId: string;
    sessionId: string;
    ownerSessionId: string;
    baseUrl: string | undefined;
    parentSessionId?: string;
  }): Promise<void> {
    const transcriptPath = getSessionService().getSessionTranscriptPath(
      params.sessionId
    );
    await writeAttachment(
      {
        spaceId: params.spaceId,
        agentSessionId: params.sessionId,
        baseUrl: params.baseUrl,
        transcript: transcriptPath
          ? {
              path: transcriptPath,
              ...(params.parentSessionId
                ? { parentSessionId: params.parentSessionId }
                : {}),
            }
          : undefined,
        mission: { ownerSessionId: params.ownerSessionId },
      },
      this.root
    );
    this.missionAttached.add(params.sessionId);
    this.rememberTranscriptConsent(params.sessionId);
    this.activate(params.sessionId);
  }

  /** Called in the session's own runtime scope. */
  private rememberTranscriptConsent(sessionId: string): void {
    const scope = getAgentRuntimeScope();
    this.transcriptConsent.set(sessionId, {
      consent: getSettingsService().getCloudSessionSyncConsent(),
      ...(scope ? { scope: { ref: new WeakRef(scope), cwd: scope.cwd } } : {}),
    });
    // Nothing is published for a session once its scope ends, so its last
    // records go out while it closes.
    scope?.processHost.registerShutdownHook(
      `space-sync-transcript:${sessionId}`,
      async () => await this.flushTranscript(sessionId)
    );
  }

  /**
   * Runs in the closing scope. Never throws, and stops uploading once the
   * flush timeout passes: a failed shutdown hook would fail the closing
   * session, and nothing may go out after it closes.
   */
  private async flushTranscript(sessionId: string): Promise<void> {
    if (!this.enabled()) return;
    let expired = false;
    let revoked = false;
    let stopWatching: (() => void) | undefined;
    try {
      const settingsService = getSettingsService();
      // A closing scope's settings service stops following changes as soon
      // as disposal begins, so consent is read from its settings manager,
      // which still resolves them: watched from here on, and read once more
      // before the first upload for a change made before the watch began.
      const manager = settingsService.getManager();
      const readConsent = async (): Promise<void> => {
        try {
          const resolved = await manager.getResolvedSettings();
          if (resolved.general?.cloudSessionSync === false) revoked = true;
        } catch (error) {
          revoked = true;
          logWarn(
            '[SpaceSync] Could not resolve transcript consent during shutdown',
            { errorName: error instanceof Error ? error.name : 'UnknownError' }
          );
        }
      };
      const onSettingsChanged = () => {
        void readConsent();
      };
      manager.on('settings-changed', onSettingsChanged);
      stopWatching = () => manager.off('settings-changed', onSettingsChanged);
      const attached = (
        await this.findAttachments(sessionId, { ownOnly: true })
      ).filter((attachment) => attachment.transcript);
      if (attached.length === 0) return;
      // Read now: a folder change may have replaced the settings that the
      // session's last request took its consent from.
      const consent = settingsService.getCloudSessionSyncConsent();
      if (!consent.enabled) return;
      await readConsent();
      if (revoked) return;
      await withTimeout(
        this.publishAttachedTranscripts(
          sessionId,
          attached,
          () => !expired && !revoked && consent.enabled
        ),
        this.transcriptFlushTimeoutMs
      );
    } catch (error) {
      logWarn('[SpaceSync] Final transcript flush failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      expired = true;
      stopWatching?.();
    }
  }

  /** Each space on its own, so one that fails or lags does not hold back the rest. */
  private async publishAttachedTranscripts(
    sessionId: string,
    attached: readonly SpaceAttachment[],
    mayContinue: () => boolean
  ): Promise<void> {
    await Promise.all(
      attached.map(async ({ spaceId, baseUrl, transcript }) => {
        if (!transcript || this.revokedSpaces.has(spaceId)) return;
        try {
          await this.getSpace(spaceId, baseUrl).publisher.publishLatest(
            sessionId,
            transcript,
            mayContinue
          );
        } catch (error) {
          logWarn('[SpaceSync] Final transcript publish failed', {
            contextId: spaceId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })
    );
  }

  /**
   * The session's own Cloud Sync consent when it ran in this process, and
   * the caller's for a transcript attached by another process. A session
   * whose scope has ended publishes nothing more; its last records went out
   * while it closed.
   */
  private mayPublishTranscript(sessionId: string): boolean {
    const entry = this.transcriptConsent.get(sessionId);
    if (!entry)
      return getSettingsService().getCloudSessionSyncConsent().enabled;
    if (entry.scope) {
      const scope = entry.scope.ref.deref();
      // A folder change replaces the session's settings, so the consent
      // taken before it no longer follows them; the next request takes the
      // new folder's.
      if (!scope?.isActive || scope.cwd !== entry.scope.cwd) return false;
    }
    return entry.consent.enabled;
  }

  /** The session's Mission attachment exists, or preparation ended without one. */
  private missionSettled(sessionId: string): boolean {
    return (
      this.missionAttached.has(sessionId) ||
      this.missionPrepared.has(sessionId) ||
      this.missionRefused.has(sessionId)
    );
  }

  /** The session's attachment made for the mission `ownerSessionId` owns. */
  private async findMissionAttachment(
    sessionId: string,
    ownerSessionId: string
  ): Promise<SpaceAttachment | undefined> {
    const attached = await this.findAttachments(sessionId, { ownOnly: true });
    return attached.find(
      (attachment) => attachment.mission?.ownerSessionId === ownerSessionId
    );
  }

  private async createMissionSpace(name: string): Promise<ContextSpace> {
    if (this.createSpace) return await this.createSpace(name);
    return await createMembersSpace(name, () => this.resolveApiOptions());
  }

  /**
   * Returns an error message when an agent file tool must not write
   * `filePath`. Everything under the spaces root is written only by sync and
   * `droid space`, so documents change through the context API and every
   * change is checked against the version it was based on.
   */
  checkToolWrite(filePath: string): string | undefined {
    const location = this.locate(filePath);
    if (location === undefined) {
      return 'The symlinks in this path could not be resolved, so it may point into a shared space copy and cannot be written.';
    }
    if (location.kind === SpacesPathKind.Outside) return undefined;
    if (location.kind === SpacesPathKind.Doc) {
      return `Shared space documents are a read-only copy. To change this document, run \`droid space doc edit ${location.spaceId} ${location.docPath} --old <text> --new <text>\`. For whole-body replacement, first read the document with \`droid space doc get ${location.spaceId} --path ${location.docPath}\`, prepare the replacement from that body, then run \`droid space doc write ${location.spaceId} ${location.docPath} --document-id <read-id> --expected-version <read-version> --file <file>\` with the id and version of that read. Without them, doc write only creates documents. The command updates this copy when the change is published.`;
    }
    if (location.kind === SpacesPathKind.SessionTranscript) {
      return 'Session transcripts in shared spaces are read-only. Read them, but do not modify them.';
    }
    return 'This path is managed by shared space sync and cannot be edited.';
  }

  /**
   * Where a write to `filePath` lands: the path itself, or what its symlinks
   * resolve to, so an alias outside the spaces root cannot reach a copy.
   * `undefined` when the symlinks cannot be resolved.
   */
  private locate(
    filePath: string
  ): ReturnType<typeof locateSpacesPath> | undefined {
    const lexical = path.resolve(filePath);
    const resolved = resolveWriteTarget(lexical);
    if (resolved === undefined) return undefined;
    for (const candidate of new Set([lexical, resolved])) {
      for (const root of this.rootAliases()) {
        const location = locateSpacesPath(candidate, root);
        if (location.kind !== SpacesPathKind.Outside) return location;
      }
    }
    return { kind: SpacesPathKind.Outside };
  }

  /**
   * The shared folder the session's notices describe: its Mission space as
   * of the session's last refresh, its own or inherited from the session that
   * spawned it, or the Mission space its tag names while that attachment is
   * still being written, so an agent hears of it from its first request; or
   * the refusal that keeps the Mission from having one. Once the session is
   * prepared, a Mission space without an attachment has been detached. A
   * space the user attached outside a Mission is not described. Read in the
   * session's own runtime scope, whose settings say whether its transcript is
   * published.
   */
  describeSharedFolder(
    sessionId: string,
    tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
  ): SharedFolderState | undefined {
    const lastRefresh = this.attachedBySession.get(sessionId);
    const attachment = lastRefresh?.attached.find(
      (candidate) => candidate.mission !== undefined
    );
    const revoked = attachment && this.revokedSpaces.get(attachment.spaceId);
    if (attachment && revoked) {
      return {
        kind: SharedFolderStateKind.Off,
        reason: revoked.reason,
        spaceId: attachment.spaceId,
      };
    }
    if (attachment) {
      return {
        kind: SharedFolderStateKind.Available,
        spaceId: attachment.spaceId,
        transcript:
          attachment.transcript && attachment.agentSessionId === sessionId
            ? ownTranscriptState()
            : FolderTranscript.None,
      };
    }
    const refusal = this.missionRefused.get(sessionId);
    if (refusal) {
      const reason = folderOffReason(refusal.code);
      return reason
        ? { kind: SharedFolderStateKind.Off, reason }
        : {
            kind: SharedFolderStateKind.Off,
            reason: SharedFolderOffReason.Refused,
            detail: refusal.detail,
          };
    }
    const taggedSpaceId = getMissionV2SpaceId(tags);
    if (
      taggedSpaceId &&
      isContextId(taggedSpaceId) &&
      isContextId(sessionId) &&
      !(lastRefresh?.missionAttachedAtRead ?? this.missionSettled(sessionId))
    ) {
      const taggedRevoked = this.revokedSpaces.get(taggedSpaceId);
      if (taggedRevoked) {
        return {
          kind: SharedFolderStateKind.Off,
          reason: taggedRevoked.reason,
          spaceId: taggedSpaceId,
        };
      }
      return {
        kind: SharedFolderStateKind.Available,
        spaceId: taggedSpaceId,
        // The same test `attachMissionSession` applies, so the handover from
        // this placeholder to the attachment keeps the state.
        transcript: getSessionService().getSessionTranscriptPath(sessionId)
          ? ownTranscriptState()
          : FolderTranscript.None,
      };
    }
    return undefined;
  }

  /**
   * Whether the server has yet to say if it refuses a folder the
   * organization's settings, which carry Factory's ban too, turned off, and
   * why: no refresh of it started since the settings changed has finished.
   * The session's notice waits for that answer, so it is not told first that
   * only its transcript stopped, but no longer than
   * FOLDER_POLICY_NOTICE_HOLD_MS from the change, or from the session's first
   * wait for a session that arrived later, such as a newly spawned agent,
   * for a context host that does not answer.
   */
  private awaitsFolderRefusal(sessionId: string, spaceId: string): boolean {
    if (
      isSharedFolderAllowed({
        managedSettings: getSettingsService().getOrgSettings().general,
      }) ||
      (this.refreshedAt.get(`${spaceId}/${SpaceArea.Docs}`) ?? -1) >=
        this.folderPolicySince
    ) {
      return false;
    }
    let start = this.noticeHoldStarts.get(sessionId);
    if (start?.spaceId !== spaceId) {
      start = { spaceId, at: Date.now() };
      this.noticeHoldStarts.set(sessionId, start);
    }
    return (
      Date.now() - Math.max(this.folderPolicySince, start.at) <
      FOLDER_POLICY_NOTICE_HOLD_MS
    );
  }

  /**
   * The notice the session's next request needs about its shared folder,
   * given the key of the last one its active transcript holds, or undefined
   * when that one still says it.
   */
  planSharedFolderNotice(
    sessionId: string,
    tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined,
    previousKey: string | undefined
  ): SharedFolderNotice | undefined {
    if (!this.enabled()) return undefined;
    const current = this.describeSharedFolder(sessionId, tags);
    if (
      current?.kind === SharedFolderStateKind.Available &&
      this.awaitsFolderRefusal(sessionId, current.spaceId)
    ) {
      return undefined;
    }
    if (!current && !getMissionV2SessionTagMetadata(tags)) {
      // Nothing to describe and no Mission that could attach later: keep no
      // record, so sessions that never attach do not pile up in a daemon.
      this.attachedBySession.delete(sessionId);
    }
    return planSharedFolderNotice({
      current,
      previousKey,
      root: this.root,
      // Every Missions 2.0 session's system prompt says what a shared folder
      // is; a Task subagent of one inherits the folder but not that prompt.
      promptDescribesFolders:
        getMissionV2SessionTagMetadata(tags) !== undefined,
    });
  }
}
let instance: SpaceSyncService | undefined;

export function getSpaceSyncService(): SpaceSyncService {
  instance ??= new SpaceSyncService();
  return instance;
}
