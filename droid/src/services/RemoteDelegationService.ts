import { z } from 'zod';

import { BackendRoute } from '@factory/common/api/backend';
import {
  RemoteDelegationEventKind,
  REMOTE_DELEGATION_EVENT_MAX_BYTES,
  RemoteDelegationDiffDeliverySchema,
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
import { isFailedTurnCompletionReason } from '@/utils/agentTurnCompletion';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';

import type { SessionSettings } from '@factory/common/session/settings';
import type {
  SessionOrigin,
  SessionTag,
} from '@factory/droid-sdk-core/protocol/session';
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
    event: RemoteDelegationEvent
  ): Promise<void> {
    const finalization = this.observedSessions.get(
      params.sessionId
    )?.finalization;
    // Hold lifecycle events behind the final snapshot, but not its own delivery.
    // The bus does not await observers; this barrier preserves ordering at the sink.
    return finalization
      ? this.track(finalization.then(() => this.enqueueEvent(params, event)))
      : this.enqueueEvent(params, event);
  }

  private enqueueEvent(
    { sessionId, tag }: PostRemoteDelegationEventParams,
    event: RemoteDelegationEvent,
    delivery?: {
      signal: AbortSignal;
      acknowledge: (
        result: RemoteDelegationEventResponse['diffDelivery']
      ) => void;
    }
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
      if (this.stoppedSessions.has(sessionId) || delivery?.signal.aborted) {
        return;
      }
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
      } catch (error) {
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
      signal,
      acknowledge: (value) => {
        result = value;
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
