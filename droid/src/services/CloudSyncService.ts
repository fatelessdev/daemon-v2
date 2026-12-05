import {
  CLOUD_SYNC_MESSAGE_REACTIONS_MAX,
  CLOUD_SYNC_SESSION_METADATA_MAX_TAGS,
  CLOUD_SYNC_SESSION_METADATA_MAX_TAGS_BYTES,
  CloudSyncBatchOperationType,
  CloudSyncSessionMetadataSourceSchema,
  CloudSyncSessionMetadataTagSchema,
} from '@factory/common/api/prem';
import { UpdateSessionMissionSyncMode } from '@factory/common/backend';
import {
  SessionCreatedLocation,
  SessionPrivacyLevel,
} from '@factory/common/session';
import { SessionSettings } from '@factory/common/session/settings';
import {
  MISSION_V2_SESSION_TAG,
  MissionV2SessionTagPointerSchema,
  isMissionPointerConsistentWithSession,
} from '@factory/droid-sdk-core/protocol/session';
import { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException, logInfo, logWarn } from '@factory/logging';
import { FetchError } from '@factory/logging/errors';
import { OtelTracing, SpanAttribute } from '@factory/logging/tracing';
import { getIdentityAnswer } from '@factory/runtime/auth';
import { sanitizeSessionTitle } from '@factory/utils/session';
import { toPullRequestLinkArtifacts } from '@factory/utils/sessionArtifacts';
import { getCloudSessionSettings } from '@factory/utils/settings';

import { BackendClient } from '@/api/BackendClient';
import {
  findPrAutofixBranchPullRequests,
  isPrAutofixAvailable,
  subscribePrAutofixForWrite,
  upsertPrAutofixSubscription,
} from '@/api/prAutofix';
import { isAirgapEnabled } from '@/environment';
import { CloudSyncCoordinator } from '@/services/cloud-sync/CloudSyncCoordinator';
import {
  CLOUD_SYNC_FLUSH_TIMEOUT_MS,
  CLOUD_SYNC_SHUTDOWN_HOOK_NAME,
} from '@/services/cloud-sync/constants';
import type {
  CloudSyncConsent,
  CloudSyncCreateOperation,
  SessionMetadataRegistrationParams,
  SyncSessionCreateParams,
} from '@/services/cloud-sync/types';
import { CloudSyncOperation } from '@/services/enums';
import { ExitEnvelopeKind } from '@/services/exitCourier/enums';
import {
  ExitSpool,
  dispatchExitEnvelopes,
  getExitSpool,
} from '@/services/exitCourier/ExitSpool';
import type {
  CloudSyncRequest,
  ExitEnvelopeInput,
} from '@/services/exitCourier/types';
import { stripPdfDataFromMessage } from '@/services/message-converters';
import { getSettingsService } from '@/services/SettingsService';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';

import type { PrAutofixBranchPullRequestsRequest } from '@factory/common/api/pr-autofix';
import type {
  DroidExecutionStatus,
  FactoryMissionArtifactMetadata,
  MissionAgentAttention,
} from '@factory/common/session';
import type {
  SessionArtifact,
  SessionTag,
} from '@factory/droid-sdk-core/protocol/session';
import type { MessageReaction } from '@factory/droid-sdk-core/protocol/sessionV2';

/**
 * The same message-sync rule gates the cloud search side. Mission sessions
 * follow it too, on Prem as well: Cloud Sync off keeps their contents local,
 * and a Missions 2.0 agent's is off while its orchestrator's is.
 */
export function isCloudSessionSyncEnabled(): boolean {
  const settings = getSettingsService();
  return (
    (settings.getSettings().general?.cloudSessionSync ?? true) &&
    settings.isMissionCloudSyncAllowed()
  );
}

interface CloudSyncConsentOptions {
  /** Live consent, checked again when the queued write is sent. */
  consent: CloudSyncConsent;
}

interface SyncMissionMetadataOptions extends CloudSyncConsentOptions {
  syncMode?: UpdateSessionMissionSyncMode;
}

// The CLI's location and privacy types mirror the wire enums by value; these
// translate them, dropping a value the wire schema would reject.
const SESSION_CREATED_LOCATIONS = new Map<string, SessionCreatedLocation>(
  Object.values(SessionCreatedLocation).map((location) => [location, location])
);
const SESSION_PRIVACY_LEVELS = new Map<string, SessionPrivacyLevel>(
  Object.values(SessionPrivacyLevel).map((level) => [level, level])
);

/**
 * The tag without the workstream setup older clients kept on a mission tag:
 * it holds the user's goal, and tags leave the CLI as session metadata.
 */
function withoutWorkstreamSetup(tag: SessionTag): SessionTag {
  if (
    tag.name !== MISSION_V2_SESSION_TAG ||
    tag.metadata?.setup === undefined
  ) {
    return tag;
  }
  const { setup: _setup, ...metadata } = tag.metadata;
  return { ...tag, metadata };
}

/**
 * The tag as a registration accepts it. A metadata entry past its bounds, such
 * as a mission's oversized machine list, is dropped rather than the whole tag,
 * so the rest of it (including a mission pointer) still lands.
 */
function boundedRegistrationTag(tag: SessionTag): SessionTag | undefined {
  if (CloudSyncSessionMetadataTagSchema.safeParse(tag).success) return tag;
  if (!tag.metadata) return undefined;
  const metadataSchema = CloudSyncSessionMetadataTagSchema.shape.metadata;
  const trimmed: SessionTag = {
    ...tag,
    metadata: Object.fromEntries(
      Object.entries(tag.metadata).filter(
        ([key, value]) => metadataSchema.safeParse({ [key]: value }).success
      )
    ),
  };
  return CloudSyncSessionMetadataTagSchema.safeParse(trimmed).success
    ? trimmed
    : undefined;
}

/**
 * Whether the record can carry the session's mission tags: the registration
 * is refused whole unless they hold a pointer and every pointer describes
 * this session. A fork of an orchestrator, for one, inherits a pointer that
 * names its source.
 */
function hasRegistrableMissionIdentity(
  tags: readonly (SessionTag | undefined)[],
  session: { sessionId: string; callingSessionId: string | undefined }
): boolean {
  const pointers = tags.flatMap((tag) => {
    if (tag?.name !== MISSION_V2_SESSION_TAG) return [];
    const pointer = MissionV2SessionTagPointerSchema.safeParse(tag.metadata);
    return pointer.success ? [pointer.data] : [];
  });
  return (
    pointers.length > 0 &&
    pointers.every((pointer) =>
      isMissionPointerConsistentWithSession({
        id: session.sessionId,
        callingSessionId: session.callingSessionId,
        pointer,
      })
    )
  );
}

/**
 * The tags a registration accepts, in their original order. A tag past its
 * bounds, or past the count or serialized-size cap, would fail the whole
 * record, so those are left out, as are mission tags whose identity is not
 * this session's. Mission tags take the budget first, since mission readers
 * recognize the session by them; the rest are leading tags.
 */
function registrationTags(
  tags: SessionTag[],
  session: { sessionId: string; callingSessionId: string | undefined }
): SessionTag[] {
  const bounded = tags.map(withoutWorkstreamSetup).map(boundedRegistrationTag);
  const keepsMission = hasRegistrableMissionIdentity(bounded, session);
  const indexes = tags.map((_tag, index) => index);
  const isMission = (index: number) =>
    tags[index]?.name === MISSION_V2_SESSION_TAG;
  if (!keepsMission) {
    indexes.filter(isMission).forEach((index) => {
      bounded[index] = undefined;
    });
  }
  const missionFirst = [
    ...indexes.filter(isMission),
    ...indexes.filter((index) => !isMission(index)),
  ];
  const accepted = new Set<number>();
  // Serialized as a JSON array: brackets, then a comma between tags.
  let bytes = 2;
  for (const index of missionFirst) {
    if (accepted.size === CLOUD_SYNC_SESSION_METADATA_MAX_TAGS) break;
    const tag = bounded[index];
    if (!tag) continue;
    const tagBytes =
      Buffer.byteLength(JSON.stringify(tag), 'utf8') +
      (accepted.size > 0 ? 1 : 0);
    if (bytes + tagBytes > CLOUD_SYNC_SESSION_METADATA_MAX_TAGS_BYTES) break;
    bytes += tagBytes;
    accepted.add(index);
  }
  return bounded.filter(
    (tag, index): tag is SessionTag => tag !== undefined && accepted.has(index)
  );
}

function createOperation(
  params: SyncSessionCreateParams
): CloudSyncCreateOperation {
  return {
    sessionId: params.sessionId,
    type: CloudSyncBatchOperationType.Create,
    session: {
      id: params.sessionId,
      title: sanitizeSessionTitle(params.title),
      isStarted: false,
      version: 2,
      machineConnectionType: params.machineConnectionType,
      parent: params.parentSessionId,
      callingSessionId: params.callingSessionId,
      callingToolUseId: params.callingToolUseId,
      hostId: params.hostId,
      computerId: params.computerId,
      location: params.sessionLocation
        ? SESSION_CREATED_LOCATIONS.get(params.sessionLocation)
        : undefined,
      sessionSource: params.sessionSource,
      tags: params.tags?.map(withoutWorkstreamSetup),
      privacyLevel: params.privacyLevel
        ? SESSION_PRIVACY_LEVELS.get(params.privacyLevel)
        : undefined,
      selectedWorkspaceId: params.selectedWorkspaceId,
      workspaceSandboxId: params.workspaceSandboxId,
      originalWorkingDirectory: params.cwd || undefined,
    },
  };
}

/**
 * Encapsulates all daemon-to-backend cloud sync operations.
 *
 * All methods are fire-and-forget with error logging — the daemon's local
 * state is the source of truth; cloud persistence is best-effort. Writes are
 * queued per session and sent in coalesced batches (see
 * {@link CloudSyncCoordinator}); each returned promise settles once its
 * write, or a newer one that replaced it, has been sent, or once a failed
 * request leaves it queued for retry.
 *
 * Calls use hosted internal `/api/sessions/...` routes by default, never the
 * v0 API because that would create a backend-to-daemon callback loop. An
 * explicit Prem destination uses `/api/apps/cloud-sync/...` instead.
 */
export class CloudSyncService {
  private readonly coordinator = new CloudSyncCoordinator();

  private readonly client = new BackendClient();

  /** Sessions already warned that their reactions exceed the sync limit. */
  private readonly overReactionCapSessionIds = new Set<string>();

  /** PR auto-fix subscriptions not yet answered, which a flush waits for. */
  private readonly pendingSubscriptions = new Set<Promise<void>>();

  /** Sends every queued write now and waits up to `timeoutMs` for them. */
  async flush(timeoutMs: number = CLOUD_SYNC_FLUSH_TIMEOUT_MS): Promise<void> {
    this.annotatePendingSyncs();
    await Promise.all([
      this.coordinator.flush(timeoutMs),
      this.waitForSubscriptions(timeoutMs),
    ]);
  }

  private async waitForSubscriptions(timeoutMs: number): Promise<void> {
    if (this.pendingSubscriptions.size === 0) return;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...this.pendingSubscriptions]),
      new Promise<void>((resolve) => {
        timeoutId = setTimeout(resolve, timeoutMs);
        timeoutId.unref?.();
      }),
    ]);
    clearTimeout(timeoutId);
  }

  /**
   * Stamps the active span (the shutdown hook's) with what exit owes. A
   * tracing failure must not skip the wait or handoff that follows.
   */
  private annotatePendingSyncs(): void {
    try {
      const operations = this.coordinator.pendingOperations();
      for (const _subscription of this.pendingSubscriptions) {
        operations.push(CloudSyncOperation.PrAutofixSubscription);
      }
      OtelTracing.setActiveSpanAttributes({
        [SpanAttribute.FACTORY_CLI_CLOUD_SYNC_PENDING_COUNT]: operations.length,
        [SpanAttribute.FACTORY_CLI_CLOUD_SYNC_PENDING_OPERATIONS]: [
          ...new Set(operations),
        ].sort(),
      });
    } catch (error) {
      logException(error, 'Cloud sync flush trace annotation failed');
    }
  }

  /**
   * Every write the backend has not acknowledged, as data: queued and
   * in-flight writes, including those a failed-create window retains.
   */
  snapshot(): CloudSyncRequest[] {
    return this.coordinator.snapshot();
  }

  /** Spools what the backend has not acknowledged instead of waiting on it. */
  handOff(spool: ExitSpool): void {
    this.annotatePendingSyncs();
    for (const envelope of this.exitEnvelopes()) spool.append(envelope);
  }

  /**
   * Sends every queued write, waits as `flush` does, and on an exit no spool
   * collects, hands a courier whatever the backend has still not
   * acknowledged. A handoff that fails is logged, not thrown: it must not
   * turn an otherwise successful exit into a failed one.
   */
  async deliverOrHandOff(): Promise<void> {
    await this.flush();
    const envelopes = this.exitEnvelopes();
    if (envelopes.length === 0) return;
    try {
      await dispatchExitEnvelopes(envelopes);
    } catch (error) {
      logException(
        error,
        '[CloudSync] Could not hand off unacknowledged writes'
      );
    }
  }

  /** What the backend has not acknowledged, as a courier's envelopes. */
  private exitEnvelopes(): ExitEnvelopeInput[] {
    const whoami = getIdentityAnswer()?.whoami;
    const envelopes: ExitEnvelopeInput[] = [];
    for (const [
      organizationId,
      requests,
    ] of this.coordinator.snapshotByOrganization()) {
      envelopes.push({
        kind: ExitEnvelopeKind.CloudSync,
        requests,
        whoami,
        ...(organizationId !== undefined && { organizationId }),
      });
    }
    return envelopes;
  }

  /**
   * Sends writes another process handed off, batched like live writes.
   * Resolves once everything settles or `timeoutMs` passes, with what is
   * still unacknowledged and how many writes were dropped: once the backend
   * answers a write with a missing session, the rest of that session's
   * writes are dropped with it, since replay never re-creates a session the
   * user may have deleted.
   */
  replay(
    requests: readonly CloudSyncRequest[],
    timeoutMs: number
  ): Promise<{ remaining: CloudSyncRequest[]; dropped: number }> {
    if (isAirgapEnabled()) {
      return Promise.resolve({ remaining: [], dropped: requests.length });
    }
    return this.coordinator.replay(requests, timeoutMs);
  }

  /**
   * Subscribes a PR the session opened or wrote to so the backend forwards its
   * GitHub events back to the session, once the session's create has settled,
   * unless `consent` was revoked by then. A PR that already has a
   * subscription keeps it. The backend decides whether a PR the session
   * opened starts enabled, from the mission's and the owner's defaults; one
   * with `startsOff`, which the session only wrote to, starts off, through a
   * route an older backend does not serve, so it never starts one from the
   * defaults. Sends nothing where PR auto-fix is unavailable. Never rejects:
   * the backend declines (4xx) sessions or orgs that are not eligible, which
   * is an expected outcome.
   */
  subscribePrAutofix(
    sessionId: string,
    prUrl: string,
    {
      consent,
      startsOff = false,
    }: CloudSyncConsentOptions & { startsOff?: boolean }
  ): Promise<void> {
    if (!isPrAutofixAvailable(this.client)) return Promise.resolve();
    const subscription: Promise<void> = this.coordinator
      .whenCreateSettles(sessionId)
      .then(async () => {
        if (!consent.enabled) return;
        if (startsOff) {
          await subscribePrAutofixForWrite(this.client, { sessionId, prUrl });
        } else {
          await upsertPrAutofixSubscription(this.client, {
            sessionId,
            prUrl,
            // Older backends ignore `initial` and subscribe the PR as enabled.
            enabled: true,
            initial: true,
          });
        }
        logInfo('Subscribed pull request to PR auto-fix', { sessionId });
      })
      .catch((error: unknown) => {
        const statusCode =
          error instanceof FetchError ? error.response.status : undefined;
        if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
          logInfo('PR auto-fix subscription declined', {
            sessionId,
            statusCode,
          });
          return;
        }
        logWarn('Failed to subscribe pull request to PR auto-fix', {
          cause: error,
          sessionId,
          statusCode,
        });
      })
      .finally(() => {
        this.pendingSubscriptions.delete(subscription);
      });
    this.pendingSubscriptions.add(subscription);
    return subscription;
  }

  /**
   * The open PRs whose head is a branch the session pushed, once the
   * session's create has settled, unless `consent` was revoked by then.
   * Never rejects: a lookup the backend declines or cannot answer finds none.
   */
  findPrAutofixBranchPullRequests(
    request: PrAutofixBranchPullRequestsRequest,
    { consent }: CloudSyncConsentOptions
  ): Promise<string[]> {
    if (!isPrAutofixAvailable(this.client)) return Promise.resolve([]);
    const { sessionId } = request;
    return this.coordinator
      .whenCreateSettles(sessionId)
      .then(() =>
        consent.enabled
          ? findPrAutofixBranchPullRequests(this.client, request)
          : []
      )
      .catch((error: unknown) => {
        logWarn('Failed to find pull requests for a pushed branch', {
          cause: error,
          sessionId,
          statusCode:
            error instanceof FetchError ? error.response.status : undefined,
        });
        return [];
      });
  }

  syncSessionCreate(
    params: SyncSessionCreateParams,
    { consent }: CloudSyncConsentOptions
  ): Promise<void> {
    if (isAirgapEnabled() || !consent.enabled) return Promise.resolve();
    return this.coordinator
      .enqueueCreate(createOperation(params), { consent })
      .then(() => undefined);
  }

  /**
   * Lets a session this process did not create, such as a resumed one, be
   * recreated if the backend reports it missing. Its history from before is
   * not resent.
   */
  recreateIfMissing(
    sessionId: string,
    resolve: () => SyncSessionCreateParams,
    isHosted?: () => boolean
  ): void {
    if (isAirgapEnabled()) return;
    this.coordinator.recreateIfMissing(
      sessionId,
      () => createOperation(resolve()),
      isHosted
    );
  }

  /**
   * Records that a session exists, whether or not its content is synced:
   * an organization can refuse the full create while still recording the
   * session. Only placement, lineage, visibility, tags, activity times and,
   * when the org allows it, the title are sent: never messages, settings or
   * working directory.
   */
  registerSessionMetadata({
    sessionId,
    privacyLevel,
    tags,
    sessionSource,
    createOnSync,
    isCreateOnSyncHosted,
    expedite,
    title,
    titleManuallySet,
    titleUpdatedAt,
    ...metadata
  }: SessionMetadataRegistrationParams): Promise<boolean> {
    if (isAirgapEnabled()) return Promise.resolve(false);
    if (createOnSync) {
      this.coordinator.holdCreate(
        sessionId,
        () => createOperation(createOnSync()),
        isCreateOnSyncHosted
      );
    }
    // Parsing strips readable fields (issue URLs, keys) older sources still
    // carry, and drops a malformed source instead of the whole registration.
    const registrationSource =
      CloudSyncSessionMetadataSourceSchema.safeParse(sessionSource);
    const sentTitle = title && sanitizeSessionTitle(title);
    return this.coordinator.enqueueLane(
      {
        sessionId,
        type: CloudSyncBatchOperationType.RegisterMetadata,
        metadata: {
          ...metadata,
          ...(sentTitle && { title: sentTitle }),
          // The flag rides on every title, so the backend can tell this
          // client's automatic titles from an older client's renames.
          ...(sentTitle && {
            titleManuallySet: titleManuallySet === true,
            ...(titleManuallySet === true &&
              titleUpdatedAt !== undefined && { titleUpdatedAt }),
          }),
          ...(registrationSource.success && {
            sessionSource: registrationSource.data,
          }),
          ...(tags && {
            tags: registrationTags(tags, {
              sessionId,
              callingSessionId: metadata.callingSessionId,
            }),
          }),
          privacyLevel:
            privacyLevel && SESSION_PRIVACY_LEVELS.get(privacyLevel),
        },
      },
      { expedite }
    );
  }

  /** Whether the backend refused the session's content for its organization. */
  isContentSyncForbidden(sessionId: string): boolean {
    return this.coordinator.isContentSyncForbidden(sessionId);
  }

  /** Forgets the refusal once the organization allows session contents again. */
  allowContentSync(sessionId: string): void {
    this.coordinator.allowContentSync(sessionId);
  }

  /**
   * Resolves once the session's create lands or is dropped. Unlike the
   * create's own promise, it waits through retries after a failed request.
   */
  whenCreateConcludes(sessionId: string): Promise<void> {
    return this.coordinator.whenCreateSettles(sessionId);
  }

  /**
   * Resolves true once the server has accepted the status. `attention` is
   * what a mission agent waits on: omitted leaves it, null clears it.
   */
  syncDroidStatus({
    sessionId,
    status,
    processId,
    attention,
  }: {
    sessionId: string;
    status: DroidExecutionStatus;
    processId: number | null;
    attention?: MissionAgentAttention | null;
  }): Promise<boolean> {
    if (isAirgapEnabled()) return Promise.resolve(false);
    return this.coordinator.enqueueLane(
      {
        sessionId,
        type: CloudSyncBatchOperationType.UpdateDroidStatus,
        droidStatus: status,
        droidProcessId: processId,
        ...(attention !== undefined && { attention }),
      },
      { expedite: true }
    );
  }

  syncSessionTitle(
    sessionId: string,
    title: string,
    {
      consent,
      isManuallySet,
    }: CloudSyncConsentOptions & { isManuallySet?: boolean }
  ): Promise<void> {
    if (isAirgapEnabled() || !consent.enabled) return Promise.resolve();
    return this.coordinator
      .enqueueLane(
        {
          sessionId,
          type: CloudSyncBatchOperationType.UpdateTitle,
          title: sanitizeSessionTitle(title),
          ...(isManuallySet === true ? { isManuallySet: true } : {}),
        },
        { consent, expedite: isManuallySet }
      )
      .then(() => undefined);
  }

  syncSessionSettings(
    sessionId: string,
    settings: SessionSettings,
    { consent }: CloudSyncConsentOptions
  ): Promise<void> {
    if (isAirgapEnabled() || !consent.enabled) return Promise.resolve();
    return this.coordinator
      .enqueueLane(
        {
          sessionId,
          type: CloudSyncBatchOperationType.UpdateSettings,
          sessionSettings: getCloudSessionSettings({
            ...settings,
            tags: settings.tags?.map(withoutWorkstreamSetup),
          }),
        },
        { consent }
      )
      .then(() => undefined);
  }

  syncMissionMetadata(
    sessionId: string,
    mission: FactoryMissionArtifactMetadata,
    { consent, syncMode }: SyncMissionMetadataOptions
  ): Promise<boolean> {
    if (isAirgapEnabled() || !consent.enabled) return Promise.resolve(false);
    return this.coordinator.enqueueLane(
      {
        sessionId,
        type: CloudSyncBatchOperationType.UpdateMissionMetadata,
        mission,
        ...(syncMode === UpdateSessionMissionSyncMode.Backfill
          ? { syncMode: UpdateSessionMissionSyncMode.Backfill }
          : {}),
      },
      // Callers coalesce mission snapshots themselves and wait on the upload.
      { consent, expedite: true }
    );
  }

  /**
   * Records the pull request links among the session's artifacts on its
   * record while its contents aren't synced: links are session metadata, kept
   * to their provider, URL, repository and number, action and time. Like the
   * registration, they need no content consent, and they follow a queued
   * registration so a sync-off record exists first.
   */
  syncSessionPullRequestLinks(
    sessionId: string,
    artifacts: readonly SessionArtifact[]
  ): Promise<void> {
    if (isAirgapEnabled()) return Promise.resolve();
    const links = toPullRequestLinkArtifacts(artifacts);
    if (links.length === 0) return Promise.resolve();
    return this.coordinator
      .enqueueLane({
        sessionId,
        type: CloudSyncBatchOperationType.UpdatePullRequestLinks,
        artifacts: links,
      })
      .then(() => undefined);
  }

  /**
   * Sends the session's full artifacts list; the backend merges by id, so the
   * payload is a cumulative snapshot and replaying a stale one is harmless.
   */
  syncSessionArtifacts(
    sessionId: string,
    artifacts: readonly SessionArtifact[],
    { consent }: CloudSyncConsentOptions
  ): Promise<void> {
    if (isAirgapEnabled() || !consent.enabled) return Promise.resolve();
    if (artifacts.length === 0) return Promise.resolve();
    return this.coordinator
      .enqueueLane(
        {
          sessionId,
          type: CloudSyncBatchOperationType.UpdateArtifacts,
          artifacts: [...artifacts],
        },
        { consent }
      )
      .then(() => undefined);
  }

  /**
   * Replaces the session's cloud reactions with its full list, so an empty
   * list clears them. Queued writes coalesce to the newest list, and the
   * write is dropped when Cloud Sync is off by the time it is sent. A backend
   * without the batch operation drops it; there is no single-operation route.
   * A list longer than the backend accepts is not sent, so the cloud copy
   * keeps its last list until the session is back under the limit.
   */
  syncMessageReactions(
    sessionId: string,
    messageReactions: readonly MessageReaction[],
    { consent }: CloudSyncConsentOptions
  ): Promise<void> {
    if (isAirgapEnabled() || !consent.enabled) return Promise.resolve();
    if (messageReactions.length > CLOUD_SYNC_MESSAGE_REACTIONS_MAX) {
      if (!this.overReactionCapSessionIds.has(sessionId)) {
        this.overReactionCapSessionIds.add(sessionId);
        logWarn('Cloud sync skipped reactions over the session limit', {
          sessionId,
          count: messageReactions.length,
        });
      }
      return Promise.resolve();
    }
    return this.coordinator
      .enqueueLane(
        {
          sessionId,
          type: CloudSyncBatchOperationType.UpdateMessageReactions,
          messageReactions: [...messageReactions],
        },
        { consent }
      )
      .then(() => undefined);
  }

  syncMessage(
    sessionId: string,
    message: FactoryDroidMessage,
    { consent }: CloudSyncConsentOptions
  ): Promise<void> {
    if (isAirgapEnabled() || !consent.enabled) return Promise.resolve();
    return this.coordinator
      .enqueueMessage(sessionId, stripPdfDataFromMessage(message), { consent })
      .then(() => undefined);
  }

  /**
   * Replays a transcript, as a fork does with its source's messages. A
   * replay is never truncated by the queue bound that applies while the
   * backend is unreachable.
   */
  syncMessages(
    sessionId: string,
    messages: FactoryDroidMessage[],
    { consent }: CloudSyncConsentOptions
  ): Promise<void> {
    if (isAirgapEnabled() || !consent.enabled) return Promise.resolve();
    return Promise.all(
      messages.map((message) =>
        this.coordinator.enqueueMessage(
          sessionId,
          stripPdfDataFromMessage(message),
          { replay: true, consent }
        )
      )
    ).then(() => undefined);
  }
}

let cloudSyncServiceInstance: CloudSyncService | undefined;
let shutdownHookRegistered = false;

function registerCloudSyncShutdownHook(): void {
  if (shutdownHookRegistered) {
    return;
  }
  shutdownHookRegistered = true;

  getShutdownCoordinator().registerHook(
    CLOUD_SYNC_SHUTDOWN_HOOK_NAME,
    async () => {
      // A handed-off exit spools what is unacknowledged when it dispatches.
      if (!getExitSpool()) await cloudSyncServiceInstance?.deliverOrHandOff();
    },
    {
      priority: SHUTDOWN_HOOK_PRIORITY.Default,
      timeoutMs: CLOUD_SYNC_FLUSH_TIMEOUT_MS,
    }
  );
}

export function getCloudSyncService(): CloudSyncService {
  if (!cloudSyncServiceInstance) {
    const instance = new CloudSyncService();
    cloudSyncServiceInstance = instance;
    ExitSpool.addSource((spool) => instance.handOff(spool));
  }
  registerCloudSyncShutdownHook();
  return cloudSyncServiceInstance;
}
