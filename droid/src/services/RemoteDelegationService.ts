import path from 'node:path';

import { z } from 'zod';

import { BackendRoute } from '@factory/common/api/backend';
import {
  RemoteDelegationAttachmentType,
  RemoteDelegationEventKind,
  REMOTE_DELEGATION_EVENT_MAX_BYTES,
  REMOTE_DELEGATION_USER_MESSAGE_MAX_ATTACHMENTS,
  REMOTE_DELEGATION_USER_MESSAGE_MAX_CHARS,
  RemoteDelegationDiffDeliverySchema,
  type RemoteDelegationUserMessageEvent,
  type CodeChannelDiffConfig,
  RemoteDelegationLifecycleTagMetadata,
  RemoteDelegationEvent,
  RemoteDelegationEventRequest,
  RemoteDelegationDiffEvent,
  RemoteDelegationEventResponse,
} from '@factory/common/api/remote-delegations';
import { DelegationSurface } from '@factory/common/integrations-delegations';
import {
  DroidExecutionStatus,
  SESSION_TAG_REMOTE_DELEGATION_LIFECYCLE,
} from '@factory/common/session';
import {
  AgentTurnCompletionReason,
  DroidWorkingState,
} from '@factory/droid-sdk-core/protocol/droid';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import {
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logWarn } from '@factory/logging';
import { FetchError, HttpStatusCode } from '@factory/logging/errors';
import { isSessionCloudSyncExcluded } from '@factory/utils/session';

import { BackendClient } from '@/api/BackendClient';
import { getRuntimeAuthConfig } from '@/environment';
import {
  AgentEvent,
  subscribeToMultipleAgentEvents,
} from '@/events/AgentEventBus';
import { CodeChannelDiffRefresh } from '@/services/CodeChannelDiffRefresh';
import { stripPdfDataFromMessage } from '@/services/message-converters';
import { SurfaceSyncAckSchema } from '@/services/schemas';
import { isFailedTurnCompletionReason } from '@/utils/agentTurnCompletion';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';

import type { SessionSettings } from '@factory/common/session/settings';
import type { AddUserMessageParams } from '@factory/droid-sdk-core/protocol/droid';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

const REMOTE_DELEGATION_FLUSH_TIMEOUT_MS = 5000;
const REMOTE_DELEGATION_SHUTDOWN_HOOK_NAME = 'remote-delegation-flush';

/**
 * Statuses that permanently end a delegation's event stream: the backend
 * has no record for the envelope (404), the daemon key does not own it
 * (403), or a newer delegation superseded this session on the thread (409).
 * Retrying or posting later events can never succeed, so the session goes
 * quiet instead of spamming the endpoint.
 */
const TERMINAL_EVENT_STATUS_CODES = new Set<number>([
  HttpStatusCode.NotFound,
  HttpStatusCode.Forbidden,
  HttpStatusCode.Conflict,
]);

/**
 * Surfaces where idle settles the delegation for good: Jira finishes the task
 * on idle and its agent panel (Rovo) stops listening. Their idle is held until
 * the turn's outcome is resolved, and a failed turn's idle is dropped: its
 * failure already hands the task to the user, and an idle landing after the
 * user's retry would finish the retry's task.
 */
const IDLE_SETTLES_SURFACES = new Set<DelegationSurface>([
  DelegationSurface.Jira,
]);

/**
 * Reads the backend-minted `remoteDelegationLifecycle` enrollment off a session's
 * tags. `null` (missing or malformed metadata) means the session is not
 * lifecycle-enrolled and the daemon posts no events for it.
 */
export function getRemoteDelegationLifecycleTag(
  tags: SessionTag[] | undefined
): RemoteDelegationLifecycleTagMetadata | null {
  const metadata = tags?.find(
    (tag) => tag.name === SESSION_TAG_REMOTE_DELEGATION_LIFECYCLE
  )?.metadata;
  if (!metadata) {
    return null;
  }
  const { surface, delegationId } = metadata;
  if (
    typeof surface !== 'string' ||
    typeof delegationId !== 'string' ||
    !Object.values(DelegationSurface).some((value) => value === surface)
  ) {
    return null;
  }
  return { surface: surface as DelegationSurface, delegationId };
}

/**
 * Clients a person types into. Prompts from these are what surface sync
 * mirrors to a delegation's conversation; relayed surface messages (Slack,
 * Linear, ...), automations, and API or SDK prompts are not.
 */
const APP_USER_MESSAGE_SOURCES = new Set<SessionOrigin>([
  SessionOrigin.Web,
  SessionOrigin.Desktop,
  SessionOrigin.CliTui,
]);

type TypedUserMessageParams = Pick<
  AddUserMessageParams,
  | 'text'
  | 'content'
  | 'images'
  | 'imagePaths'
  | 'files'
  | 'skipAgentLoop'
  | 'role'
  | 'visibility'
  | 'userMessageSource'
  | 'sender'
  | 'author'
  | 'mentions'
> & { messageId: string };

/**
 * The surface sync event for a prompt as a person typed it, or `null` when
 * the prompt is not one surface sync mirrors: anything but a visible user
 * prompt typed in a Factory client by a person (not a peer session or a
 * relayed surface author). Attachments keep only their type and name.
 */
export function toRemoteDelegationUserMessageEvent(
  params: TypedUserMessageParams
): RemoteDelegationUserMessageEvent | null {
  if (
    params.skipAgentLoop ||
    (params.role ?? MessageRole.User) !== MessageRole.User ||
    (params.visibility ?? MessageVisibility.Both) !== MessageVisibility.Both ||
    params.sender !== undefined ||
    params.author?.source !== undefined ||
    params.userMessageSource === undefined ||
    !APP_USER_MESSAGE_SOURCES.has(params.userMessageSource)
  ) {
    return null;
  }
  const attachments: NonNullable<
    RemoteDelegationUserMessageEvent['attachments']
  > = [
    ...(params.content ?? []).flatMap((block) =>
      block.type === MessageContentBlockType.Image
        ? [
            {
              type: RemoteDelegationAttachmentType.Image,
              mediaType: block.source.mediaType,
            },
          ]
        : []
    ),
    ...(params.images ?? []).map((image) => ({
      type: RemoteDelegationAttachmentType.Image,
      mediaType: image.mediaType,
    })),
    ...(params.imagePaths ?? []).map((imagePath) => ({
      type: RemoteDelegationAttachmentType.Image,
      name: path.basename(imagePath),
    })),
    ...(params.files ?? []).map((file) => ({
      type: RemoteDelegationAttachmentType.File,
      mediaType: file.mediaType,
      ...(file.name ? { name: file.name } : {}),
    })),
  ].slice(0, REMOTE_DELEGATION_USER_MESSAGE_MAX_ATTACHMENTS);
  const text = params.text
    .trim()
    .slice(0, REMOTE_DELEGATION_USER_MESSAGE_MAX_CHARS);
  if (!text && attachments.length === 0) {
    return null;
  }
  return {
    kind: RemoteDelegationEventKind.UserMessage,
    messageId: params.messageId,
    text,
    ...(params.author
      ? {
          author: {
            userId: params.author.userId,
            ...(params.author.name ? { name: params.author.name } : {}),
          },
        }
      : {}),
    ...(params.mentions?.length
      ? {
          mentions: params.mentions.map(({ userId, name }) => ({
            userId,
            name,
          })),
        }
      : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

async function readSurfaceSyncOn(response: Response): Promise<boolean> {
  try {
    const parsed = SurfaceSyncAckSchema.safeParse(await response.json());
    return parsed.success && parsed.data.surfaceSyncOn === true;
  } catch (error) {
    logWarn('Failed to decode remote delegation surface sync acknowledgement', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    return false;
  }
}

/** Surfaces that mirror prompts typed in the app, when surface sync is on. */
const SURFACE_SYNC_SURFACES = new Set<DelegationSurface>([
  DelegationSurface.Slack,
]);

function isSurfaceSyncProbe(
  tag: RemoteDelegationLifecycleTagMetadata,
  event: RemoteDelegationEvent
): boolean {
  return (
    SURFACE_SYNC_SURFACES.has(tag.surface) &&
    event.kind === RemoteDelegationEventKind.DroidStatus &&
    event.status === DroidExecutionStatus.Running
  );
}

function isAirgapEnabled(): boolean {
  try {
    return getRuntimeAuthConfig().airgapEnabled === true;
  } catch {
    return false;
  }
}

interface PostRemoteDelegationEventParams {
  sessionId: string;
  tag: RemoteDelegationLifecycleTagMetadata;
}

interface EnqueueEventOptions {
  /** A diff delivery, acknowledged with the backend's verdict. */
  delivery?: {
    signal: AbortSignal;
    acknowledge: (
      result: RemoteDelegationEventResponse['diffDelivery']
    ) => void;
  };
  /** Read when the event's turn in the queue comes; `false` drops it unsent. */
  sendsWhen?: () => boolean;
}

interface ObservedDelegationSession extends PostRemoteDelegationEventParams {
  config?: CodeChannelDiffConfig;
  refresh?: CodeChannelDiffRefresh;
  finalization?: Promise<void>;
  /** Resolves with the turn's outcome, or `undefined` when the session is cleared first. */
  turnCompletion?: PromiseWithResolvers<AgentTurnCompletionReason | undefined>;
  cancelled: boolean;
  /** Set when the turn completes; cleared when the next one starts. */
  turnOutcome?: AgentTurnCompletionReason;
  unsubscribe: () => void;
}

/**
 * Posts a lifecycle-enrolled delegation's events to
 * `POST /api/remote-delegations/events`, independently of the org's
 * cloud-session-sync setting — for sync-off orgs this stream is the only
 * thing the backend ever learns about the session.
 *
 * All posts are fire-and-forget with error logging, and per-session posts
 * are chained so events arrive in commit order (the Slack notifier's
 * preamble/working/final machine depends on it).
 */
export class RemoteDelegationService {
  private readonly client = new BackendClient();

  private pendingPosts = new Set<Promise<unknown>>();

  /** Per-session chains preserving event order. */
  private sessionQueues = new Map<string, Promise<void>>();

  /** Sessions whose stream ended with a terminal status (403/404/409). */
  private stoppedSessions = new Set<string>();

  /**
   * Sessions whose latest `Running` acknowledgement reported surface sync
   * on. Every turn starts with `Running`, and per-session posts run in
   * order, so a prompt's event reads the answer for its own turn.
   */
  private surfaceSyncOnSessions = new Set<string>();

  private readonly observedSessions = new Map<
    string,
    ObservedDelegationSession
  >();

  /**
   * Observes the agent turns of delegations that publish a final diff (Slack
   * with a code channel) or settle on idle (Jira), so their idle can wait for
   * the turn's outcome.
   */
  configureSession(
    sessionId: string,
    settings: Pick<SessionSettings, 'tags' | 'codeChannelDiff'>
  ): void {
    const tag = getRemoteDelegationLifecycleTag(settings.tags);
    const config =
      tag?.surface === DelegationSurface.Slack && !isAirgapEnabled()
        ? settings.codeChannelDiff
        : undefined;
    const excluded = isSessionCloudSyncExcluded(settings.tags);
    const previous = this.observedSessions.get(sessionId);
    if (
      !excluded &&
      previous?.tag.surface === tag?.surface &&
      previous?.tag.delegationId === tag?.delegationId &&
      previous?.config?.configurationId === config?.configurationId
    )
      return;
    if (previous) this.clearSession(previous.sessionId);
    if (
      excluded ||
      !tag ||
      (!config && !IDLE_SETTLES_SURFACES.has(tag.surface)) ||
      this.stoppedSessions.has(sessionId)
    )
      return;

    const session: ObservedDelegationSession = {
      sessionId,
      tag,
      config,
      cancelled: false,
      unsubscribe: subscribeToMultipleAgentEvents({
        [AgentEvent.ToolCallComplete]: (event) => {
          if (event.sessionId === sessionId) session.refresh?.request();
        },
        [AgentEvent.CancellationRequested]: (event) => {
          this.cancelSessionEffects(event.sessionId);
        },
        [AgentEvent.WorkingStateChanged]: (event) => {
          if (event.sessionId !== sessionId) return;
          if (event.state === DroidWorkingState.Idle) {
            session.cancelled = false;
          } else {
            session.turnOutcome = undefined;
            this.startDiffRefresh(session);
          }
        },
        [AgentEvent.AgentTurnCompleted]: (event) => {
          if (event.sessionId !== sessionId) return;
          session.turnOutcome = event.reason;
          if (event.reason !== AgentTurnCompletionReason.Completed) {
            this.cancelSessionEffects(sessionId);
          } else if (session.refresh) {
            const refresh = session.refresh;
            session.finalization = this.track(
              (session.finalization ?? Promise.resolve()).then(() =>
                refresh.finish()
              )
            );
          }
          session.turnCompletion?.resolve(event.reason);
          session.turnCompletion = undefined;
        },
      }),
    };
    this.observedSessions.set(sessionId, session);
    this.startDiffRefresh(session);
  }

  private startDiffRefresh(session: ObservedDelegationSession): void {
    const { config } = session;
    if (
      !config ||
      this.observedSessions.get(session.sessionId) !== session ||
      session.cancelled ||
      session.refresh ||
      this.stoppedSessions.has(session.sessionId)
    )
      return;
    session.refresh = new CodeChannelDiffRefresh({
      sessionId: session.sessionId,
      tag: session.tag,
      config,
      deliver: (event, signal) =>
        this.postCodeChannelDiff(session, event, signal),
    });
  }

  cancelSessionEffects(sessionId: string): void {
    const session = this.observedSessions.get(sessionId);
    if (session?.sessionId !== sessionId) return;
    session.cancelled = true;
    session.refresh?.dispose();
    session.refresh = undefined;
  }

  clearSession(sessionId: string): void {
    const session = this.observedSessions.get(sessionId);
    if (!session) return;
    this.cancelSessionEffects(sessionId);
    session.turnCompletion?.resolve(undefined);
    session.unsubscribe();
    this.observedSessions.delete(sessionId);
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    const trackedPromise = promise.finally(() => {
      this.pendingPosts.delete(trackedPromise);
    });
    this.pendingPosts.add(trackedPromise);
    return trackedPromise;
  }

  private postEvent(
    params: PostRemoteDelegationEventParams,
    event: RemoteDelegationEvent,
    options?: EnqueueEventOptions
  ): Promise<void> {
    const finalization = this.observedSessions.get(
      params.sessionId
    )?.finalization;
    // Hold lifecycle events behind the final snapshot, but not its own delivery.
    // The bus does not await observers; this barrier preserves ordering at the sink.
    return finalization
      ? this.track(
          finalization.then(() => this.enqueueEvent(params, event, options))
        )
      : this.enqueueEvent(params, event, options);
  }

  private enqueueEvent(
    { sessionId, tag }: PostRemoteDelegationEventParams,
    event: RemoteDelegationEvent,
    { delivery, sendsWhen }: EnqueueEventOptions = {}
  ): Promise<void> {
    if (isAirgapEnabled() || this.stoppedSessions.has(sessionId)) {
      return Promise.resolve();
    }

    const body: RemoteDelegationEventRequest = {
      surface: tag.surface,
      delegationId: tag.delegationId,
      sessionId,
      event,
    };

    const previous = this.sessionQueues.get(sessionId) ?? Promise.resolve();
    const queued = previous.then(async () => {
      if (
        this.stoppedSessions.has(sessionId) ||
        delivery?.signal.aborted ||
        (sendsWhen && !sendsWhen())
      ) {
        return;
      }
      const probesSurfaceSync = isSurfaceSyncProbe(tag, event);
      try {
        const serialized = JSON.stringify(body);
        if (
          delivery &&
          Buffer.byteLength(serialized) > REMOTE_DELEGATION_EVENT_MAX_BYTES
        )
          return;
        const response = await this.client.request({
          route: BackendRoute.RemoteDelegationEvent,
          init: {
            headers: { 'Content-Type': 'application/json' },
            body: serialized,
            ...(delivery
              ? {
                  signal: AbortSignal.any([
                    delivery.signal,
                    AbortSignal.timeout(15_000),
                  ]),
                }
              : {}),
          },
        });
        if (delivery) {
          const result = z
            .object({
              diffDelivery: RemoteDelegationDiffDeliverySchema.optional(),
            })
            .safeParse(await response.json());
          delivery.acknowledge(
            result.success ? result.data.diffDelivery : undefined
          );
        }
        if (probesSurfaceSync) {
          if (await readSurfaceSyncOn(response)) {
            this.surfaceSyncOnSessions.add(sessionId);
          } else {
            this.surfaceSyncOnSessions.delete(sessionId);
          }
        }
      } catch (error) {
        if (probesSurfaceSync) this.surfaceSyncOnSessions.delete(sessionId);
        const statusCode =
          error instanceof FetchError ? error.response.status : undefined;
        if (statusCode !== undefined) {
          if (TERMINAL_EVENT_STATUS_CODES.has(statusCode)) {
            this.stoppedSessions.add(sessionId);
            this.clearSession(sessionId);
          }
        }
        logWarn('Failed to post remote delegation lifecycle event', {
          ...(delivery
            ? { errorName: error instanceof Error ? error.name : 'unknown' }
            : { cause: error }),
          sessionId,
          surface: tag.surface,
          type: event.kind,
          statusCode,
        });
      }
    });
    this.sessionQueues.set(sessionId, queued);
    void queued.finally(() => {
      if (this.sessionQueues.get(sessionId) === queued) {
        this.sessionQueues.delete(sessionId);
      }
    });
    return this.track(queued);
  }

  postSessionStarted(params: PostRemoteDelegationEventParams): Promise<void> {
    return this.postEvent(params, {
      kind: RemoteDelegationEventKind.SessionStarted,
    });
  }

  /** Shares lifecycle ordering, but acknowledges successful publication before dedupe. */
  private async postCodeChannelDiff(
    params: PostRemoteDelegationEventParams,
    event: RemoteDelegationDiffEvent,
    signal: AbortSignal
  ): Promise<RemoteDelegationEventResponse['diffDelivery']> {
    let result: RemoteDelegationEventResponse['diffDelivery'];
    await this.enqueueEvent(params, event, {
      delivery: {
        signal,
        acknowledge: (value) => {
          result = value;
        },
      },
    });
    return result;
  }

  postDroidStatus(
    params: PostRemoteDelegationEventParams,
    status: DroidExecutionStatus
  ): Promise<void> {
    const session = this.observedSessions.get(params.sessionId);
    if (status !== DroidExecutionStatus.Idle || !session) {
      return this.postEvent(params, {
        kind: RemoteDelegationEventKind.DroidStatus,
        status,
      });
    }
    // AgentLoop reports Idle before the runner resolves the durable turn
    // outcome. Hold it for the outcome, which also installs the final-diff
    // barrier. The hold is keyed to this session, so it still releases after
    // a spec handoff makes another session current.
    if (session.turnOutcome === undefined && !session.cancelled) {
      session.turnCompletion ??= Promise.withResolvers();
      return this.track(
        session.turnCompletion.promise.then((outcome) =>
          this.postIdle(params, outcome)
        )
      );
    }
    return this.postIdle(params, session.turnOutcome);
  }

  private postIdle(
    params: PostRemoteDelegationEventParams,
    outcome: AgentTurnCompletionReason | undefined
  ): Promise<void> {
    if (
      outcome !== undefined &&
      isFailedTurnCompletionReason(outcome) &&
      IDLE_SETTLES_SURFACES.has(params.tag.surface)
    ) {
      return Promise.resolve();
    }
    return this.postEvent(params, {
      kind: RemoteDelegationEventKind.DroidStatus,
      status: DroidExecutionStatus.Idle,
    });
  }

  /** Posts only a failed turn, which the surface would otherwise never learn. */
  postTurnOutcome(
    params: PostRemoteDelegationEventParams,
    reason: AgentTurnCompletionReason,
    userMessageSource?: SessionOrigin
  ): Promise<void> {
    if (!isFailedTurnCompletionReason(reason)) {
      return Promise.resolve();
    }
    return this.postEvent(params, {
      kind: RemoteDelegationEventKind.TurnFailed,
      reason,
      ...(userMessageSource ? { userMessageSource } : {}),
    });
  }

  postPullRequestCreated(
    params: PostRemoteDelegationEventParams,
    url: string
  ): Promise<void> {
    return this.postEvent(params, {
      kind: RemoteDelegationEventKind.PullRequestCreated,
      url,
    });
  }

  /**
   * Mirrors a prompt typed in the app to the delegation's conversation. It
   * is sent only when the backend acknowledged this turn's `Running` with
   * surface sync on; otherwise the prompt never leaves the machine.
   */
  postUserMessage(
    params: PostRemoteDelegationEventParams,
    event: RemoteDelegationUserMessageEvent
  ): Promise<void> {
    if (!SURFACE_SYNC_SURFACES.has(params.tag.surface)) {
      return Promise.resolve();
    }
    return this.postEvent(params, event, {
      sendsWhen: () => this.surfaceSyncOnSessions.has(params.sessionId),
    });
  }

  postDroidMessage(
    params: PostRemoteDelegationEventParams,
    message: FactoryDroidMessage
  ): Promise<void> {
    return this.postEvent(params, {
      kind: RemoteDelegationEventKind.DroidMessage,
      message: stripPdfDataFromMessage(message),
    });
  }

  async flush(
    timeoutMs: number = REMOTE_DELEGATION_FLUSH_TIMEOUT_MS
  ): Promise<void> {
    const pendingPosts = Array.from(this.pendingPosts);
    if (pendingPosts.length === 0) {
      return;
    }

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timeoutId = setTimeout(() => resolve('timeout'), timeoutMs);
      timeoutId.unref?.();
    });

    const result = await Promise.race([
      Promise.allSettled(pendingPosts).then(() => 'completed' as const),
      timeoutPromise,
    ]);
    clearTimeout(timeoutId);

    if (result === 'timeout') {
      logWarn('Timed out waiting for remote delegation flush', {
        count: pendingPosts.length,
        timeout: timeoutMs,
      });
    }
  }

  async shutdown(): Promise<void> {
    const sessions = [...this.observedSessions.values()];
    // A completed turn already registered its finalization with track().
    // Otherwise shutdown cancels work rather than manufacturing a successful turn.
    for (const session of sessions) {
      session.unsubscribe();
      if (session.turnOutcome === undefined) {
        this.clearSession(session.sessionId);
      }
    }
    try {
      await this.flush();
    } finally {
      for (const session of sessions) this.clearSession(session.sessionId);
    }
  }
}

let remoteDelegationServiceInstance: RemoteDelegationService | undefined;
let shutdownHookRegistered = false;

function registerRemoteDelegationShutdownHook(): void {
  if (shutdownHookRegistered) {
    return;
  }
  shutdownHookRegistered = true;

  getShutdownCoordinator().registerHook(
    REMOTE_DELEGATION_SHUTDOWN_HOOK_NAME,
    async () => {
      await remoteDelegationServiceInstance?.shutdown();
    },
    {
      priority: SHUTDOWN_HOOK_PRIORITY.Default,
      timeoutMs: REMOTE_DELEGATION_FLUSH_TIMEOUT_MS,
    }
  );
}

export function getRemoteDelegationService(): RemoteDelegationService {
  if (!remoteDelegationServiceInstance) {
    remoteDelegationServiceInstance = new RemoteDelegationService();
  }
  registerRemoteDelegationShutdownHook();
  return remoteDelegationServiceInstance;
}
