import { z } from 'zod';

import {
  DaemonDroidEvent,
  type DaemonLoadSessionResult,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  SessionNotificationType,
  ToolConfirmationType,
} from '@factory/droid-sdk-core/protocol/droid';
import { MessageAuthorSchema } from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  JsonRpcErrorCode,
  minimumProtocolVersionOf,
  type ClientRequestAttribution,
  type TraceContextMeta,
} from '@factory/droid-sdk-core/protocol/shared';
import { RESUMABLE_TOOL_LLM_IDS } from '@factory/droid-sdk-core/protocol/tools';
import { logException, logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import {
  PendingDaemonRequestDispatchResult,
  PendingDaemonRequestRejectReason,
  PendingDaemonRequestTransitionKind,
} from './enums';

import type { IAuthedDaemonConnection } from '../types';
import type {
  PendingDaemonRequestMessage,
  PendingDaemonRequestMethod,
  PendingDaemonRequestSummary,
  PendingDaemonRequestResolver,
  PendingDaemonRequestTransition,
  PendingDaemonRequestTransitionListener,
  PendingToolRequestSummary,
} from './types';
import type {
  SessionNotification,
  ToolConfirmationInfoData,
} from '@factory/droid-sdk-core/protocol/droid';
import type { MessageAuthor } from '@factory/droid-sdk-core/protocol/sessionV2';

/** A worker, as far as the store looks into one: whether it is known to serve an answerer, throwing if known to be too old. */
type PendingDaemonRequestOwner = {
  assertServesIfKnown?: (caller?: ClientRequestAttribution) => boolean;
};

type PendingDaemonRequestRecord = {
  requestId: string;
  sessionId: string;
  listenerSessionId: string;
  method: PendingDaemonRequestMethod;
  payload: PendingDaemonRequestMessage;
  createdAt: number;
  expiresAt: number | undefined;
  attempts: number;
  maxAttempts: number;
  resolve: (value: unknown, meta?: TraceContextMeta) => void;
  reject: (error: Error, meta?: TraceContextMeta) => void;
  timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  restoredElicitation?: boolean;
  bufferedAnswer?: unknown;
  /** In-memory answering provenance only; never added to persisted receipts. */
  bufferedAnswerMeta?: TraceContextMeta;
  /**
   * The id the resumed worker re-asked a restored AskUser request under.
   * Clients keep answering the original id; the worker's notifications
   * name this one.
   */
  workerRequestId?: string;
  /**
   * The worker whose callbacks the record holds. A parked or restored record
   * holds none and belongs to whichever worker reruns its tool call.
   */
  owner?: PendingDaemonRequestOwner;
};

/**
 * Which records a teardown of `owner` may touch: its own plus unowned parked
 * or restored records.
 */
function isOwnedBy(entry: { owner?: object }, owner: object): boolean {
  return entry.owner === undefined || entry.owner === owner;
}

type PendingDaemonRequestStoreOptions = {
  defaultTtlMs: number;
  defaultMaxResendAttempts: number;
  noTimeoutMethods?: readonly PendingDaemonRequestMethod[];
  /** Observes every lifecycle step; see {@link PendingDaemonRequestStore.subscribeToTransitions}. */
  onTransition?: PendingDaemonRequestTransitionListener;
};

/**
 * The display-safe slice of one tool confirmation. Confirmation kinds that
 * carry only sensitive fields (commands, plans, patch contents, violation
 * targets) contribute nothing beyond the tool name and kind.
 */
function summarizeToolRequest({
  toolUse,
  confirmationType,
  details,
}: ToolConfirmationInfoData): PendingToolRequestSummary {
  const summary: PendingToolRequestSummary = {
    toolName: toolUse.name,
    confirmationType,
  };
  switch (details.type) {
    case ToolConfirmationType.Execute:
      if (details.impactLevel !== undefined) {
        summary.impactLevel = details.impactLevel;
      }
      if (details.riskLevelReason !== undefined) {
        summary.riskLevelReason = details.riskLevelReason;
      }
      break;
    case ToolConfirmationType.Edit:
    case ToolConfirmationType.Create:
      summary.fileName = details.fileName;
      break;
    case ToolConfirmationType.ApplyPatch:
      summary.fileName = details.fileName;
      if (details.files !== undefined && details.files.length > 1) {
        summary.fileCount = details.files.length;
      }
      break;
    case ToolConfirmationType.Script:
      summary.impactLevel = details.impactLevel;
      break;
    case ToolConfirmationType.McpTool:
      summary.toolName = details.actualToolName ?? details.toolName;
      summary.impactLevel = details.impactLevel;
      if (details.serverName !== undefined) {
        summary.serverName = details.serverName;
      }
      break;
    case ToolConfirmationType.AskUser:
    case ToolConfirmationType.ExitSpecMode:
    case ToolConfirmationType.ProposeMission:
    case ToolConfirmationType.StartMissionRun:
    case ToolConfirmationType.RecommendMission:
    case ToolConfirmationType.SandboxViolation:
    case ToolConfirmationType.DroidShieldViolation:
      break;
    default:
      return details satisfies never;
  }
  return summary;
}

const BufferedAnswerResponderSchema = z.object({
  respondedBy: MessageAuthorSchema,
});

/** Who gave a buffered answer, as the handler stamped it; nobody when unattributed. */
function bufferedAnswerResponder(answer: unknown): MessageAuthor | undefined {
  const parsed = BufferedAnswerResponderSchema.safeParse(answer);
  return parsed.success ? parsed.data.respondedBy : undefined;
}

/**
 * Whether a prompt can outlive its worker and be rebound to the rerun tool
 * call. A permission for a non-resumable tool (e.g. Execute) must not: the
 * rerun could repeat an external effect if an answer were delivered to it.
 */
function isResumableElicitation(record: PendingDaemonRequestRecord): boolean {
  return (
    record.method === DaemonDroidEvent.ASK_USER ||
    (record.payload.method === DaemonDroidEvent.REQUEST_PERMISSION &&
      record.payload.params.toolUses.length > 0 &&
      record.payload.params.toolUses.every((toolUse) =>
        RESUMABLE_TOOL_LLM_IDS.includes(toolUse.toolUse.name)
      ))
  );
}

/** The latest-created record; on a tie, the later-added one. */
function newestRecord(
  records: readonly PendingDaemonRequestRecord[]
): PendingDaemonRequestRecord | undefined {
  let newest: PendingDaemonRequestRecord | undefined;
  for (const record of records) {
    if (!newest || record.createdAt >= newest.createdAt) {
      newest = record;
    }
  }
  return newest;
}

function summarizeRecord(
  record: PendingDaemonRequestRecord
): PendingDaemonRequestSummary {
  const summary: PendingDaemonRequestSummary = {
    requestId: record.requestId,
    sessionId: record.sessionId,
    listenerSessionId: record.listenerSessionId,
    method: record.method,
    createdAt: record.createdAt,
  };
  if (record.payload.method === DaemonDroidEvent.ASK_USER) {
    summary.toolCallId = record.payload.params.toolCallId;
    summary.questions = record.payload.params.questions.map(
      ({ topic, question }) => ({ topic, question })
    );
    if (record.payload.params.blocking === false) {
      summary.queued = true;
    }
  } else if (record.payload.method === DaemonDroidEvent.PICK_OPTIONS) {
    // A picker is a question whose answer choices (the rows) stay in the
    // session, exactly like an AskUser questionnaire's options.
    summary.toolCallId = record.payload.params.toolCallId;
    summary.questions = [{ topic: '', question: record.payload.params.title }];
  } else {
    summary.toolUseIds = record.payload.params.toolUses.map(
      (toolUse) => toolUse.toolUse.id
    );
    summary.toolRequests =
      record.payload.params.toolUses.map(summarizeToolRequest);
  }
  return summary;
}

type AddPendingRequestParams = {
  sessionId: string;
  listenerSessionId?: string;
  payload: PendingDaemonRequestMessage;
  resolve: (value: unknown, meta?: TraceContextMeta) => void;
  reject: (error: Error, meta?: TraceContextMeta) => void;
  ttlMs?: number;
  maxResendAttempts?: number;
  createdAt?: number;
  owner?: PendingDaemonRequestOwner;
};

export class PendingDaemonRequestStore {
  private readonly byRequestId = new Map<string, PendingDaemonRequestRecord>();

  /** Worker request IDs replaced by the original client-facing permission ID. */
  private readonly reboundPermissionIds = new Map<
    string,
    { sessionId: string; requestId: string; owner?: object }
  >();

  /**
   * Worker ids of settled queued AskUser requests a resumed worker re-asked,
   * by worker id. A response settles the request here before the worker
   * records it and reports ASK_USER_RESOLVED under its own id, which clients
   * never saw; the mapping lasts until that notification is translated.
   */
  private readonly settledReboundAskUserIds = new Map<
    string,
    { sessionId: string; requestId: string; owner?: object }
  >();

  private readonly bySessionId = new Map<string, string[]>();

  private readonly byListenerSessionId = new Map<string, string[]>();

  private readonly defaultTtlMs: number;

  private readonly defaultMaxResendAttempts: number;

  private readonly noTimeoutMethods: ReadonlySet<PendingDaemonRequestMethod>;

  private readonly transitionListeners =
    new Set<PendingDaemonRequestTransitionListener>();

  constructor(options: PendingDaemonRequestStoreOptions) {
    this.defaultTtlMs = options.defaultTtlMs;
    this.defaultMaxResendAttempts = options.defaultMaxResendAttempts;
    this.noTimeoutMethods = new Set(options.noTimeoutMethods ?? []);
    if (options.onTransition) {
      this.transitionListeners.add(options.onTransition);
    }
  }

  /**
   * Observe created/resolved/rejected/dropped transitions. Listeners receive
   * identifiers only (never prompt content), and a throwing listener is logged
   * and otherwise ignored so it can never affect request handling.
   */
  subscribeToTransitions(
    listener: PendingDaemonRequestTransitionListener
  ): () => void {
    this.transitionListeners.add(listener);
    return () => {
      this.transitionListeners.delete(listener);
    };
  }

  addRequest({
    sessionId,
    listenerSessionId = sessionId,
    payload,
    resolve,
    reject,
    ttlMs,
    maxResendAttempts,
    createdAt = Date.now(),
    owner,
  }: AddPendingRequestParams): string {
    const requestId = String(payload.id);
    if (this.byRequestId.has(requestId)) {
      throw new MetaError('Duplicate pending daemon request ID', {
        requestId,
        sessionId,
        method: payload.method,
        code: JsonRpcErrorCode.CONFLICT,
      });
    }

    const effectiveTtlMs = this.noTimeoutMethods.has(payload.method)
      ? undefined
      : (ttlMs ?? this.defaultTtlMs);
    const effectiveMaxAttempts =
      maxResendAttempts ?? this.defaultMaxResendAttempts;
    const expiresAt =
      effectiveTtlMs === undefined ? undefined : createdAt + effectiveTtlMs;

    const timeoutHandle =
      effectiveTtlMs === undefined
        ? undefined
        : setTimeout(() => {
            this.rejectRequest(
              requestId,
              new MetaError('Pending daemon request timed out', {
                requestId,
                sessionId,
                method: payload.method,
                durationMs: effectiveTtlMs,
              }),
              PendingDaemonRequestRejectReason.TimedOut
            );
          }, effectiveTtlMs);

    timeoutHandle?.unref?.();

    const record: PendingDaemonRequestRecord = {
      requestId,
      sessionId,
      listenerSessionId,
      method: payload.method,
      payload,
      createdAt,
      expiresAt,
      attempts: 0,
      maxAttempts: effectiveMaxAttempts,
      resolve,
      reject,
      timeoutHandle,
      owner,
    };
    this.byRequestId.set(requestId, record);

    const requestQueue = this.bySessionId.get(sessionId) ?? [];
    requestQueue.push(requestId);
    this.bySessionId.set(sessionId, requestQueue);

    const listenerRequestQueue =
      this.byListenerSessionId.get(listenerSessionId) ?? [];
    listenerRequestQueue.push(requestId);
    this.byListenerSessionId.set(listenerSessionId, listenerRequestQueue);

    this.notifyTransition(record, PendingDaemonRequestTransitionKind.Created);

    return requestId;
  }

  /**
   * Content-free summaries of every request still awaiting the user for a
   * session, oldest first. A restored request whose answer is buffered for
   * the worker was already reported resolved, so it is not listed.
   */
  getPendingRequestSummariesForSession(
    sessionId: string
  ): PendingDaemonRequestSummary[] {
    const summaries: PendingDaemonRequestSummary[] = [];
    for (const requestId of this.bySessionId.get(sessionId) ?? []) {
      const record = this.byRequestId.get(requestId);
      if (record && record.bufferedAnswer === undefined) {
        summaries.push(summarizeRecord(record));
      }
    }
    return summaries;
  }

  /**
   * Whether a prompt still awaits the user in the session's thread: one it
   * raised, or one a child it called raised that is routed to it. A restored
   * request whose answer is buffered for the worker is answered.
   */
  hasUnansweredRequestInThread(sessionId: string): boolean {
    return [
      ...(this.bySessionId.get(sessionId) ?? []),
      ...(this.byListenerSessionId.get(sessionId) ?? []),
    ].some((requestId) => {
      const record = this.byRequestId.get(requestId);
      return record !== undefined && record.bufferedAnswer === undefined;
    });
  }

  /**
   * Whether a worker of the session is blocked on the user's answer: a prompt
   * raised at or after `raisedSince` that holds a worker's callback and is not
   * a queued question. A parked or restored prompt holds no worker until the
   * rerun tool call rebinds it, so nothing waits on it.
   */
  hasPromptBlockingWorker(sessionId: string, raisedSince: number): boolean {
    return (this.bySessionId.get(sessionId) ?? []).some((requestId) => {
      const record = this.byRequestId.get(requestId);
      return (
        record !== undefined &&
        !record.restoredElicitation &&
        !this.isQueuedAskUserPayload(record.payload) &&
        record.createdAt >= raisedSince
      );
    });
  }

  getSessionIdsWithPendingRequests(): string[] {
    return [...this.bySessionId.keys()];
  }

  getPendingMethod(requestId: string): DaemonDroidEvent | undefined {
    const pending = this.byRequestId.get(requestId);
    if (!pending || pending.bufferedAnswer !== undefined) {
      return undefined;
    }

    return pending.method;
  }

  getRequestIdsForSession(sessionId: string): string[] {
    return [...(this.bySessionId.get(sessionId) ?? [])];
  }

  private isQueuedAskUserRequest(requestId: string): boolean {
    const payload = this.byRequestId.get(requestId)?.payload;
    return payload !== undefined && this.isQueuedAskUserPayload(payload);
  }

  private isQueuedAskUserPayload(
    payload: PendingDaemonRequestMessage
  ): boolean {
    return (
      payload.method === DaemonDroidEvent.ASK_USER &&
      payload.params.blocking === false
    );
  }

  getRequestIdsForListenerSession(listenerSessionId: string): string[] {
    return [...(this.byListenerSessionId.get(listenerSessionId) ?? [])];
  }

  getSessionIdForRequest(requestId: string): string | undefined {
    return this.byRequestId.get(requestId)?.sessionId;
  }

  /**
   * Whether this pending request belongs to `sessionId`: raised by it, or
   * routed to its listeners on behalf of a child session it called.
   */
  isRequestRoutedToSession(requestId: string, sessionId: string): boolean {
    const pending = this.byRequestId.get(requestId);
    return (
      pending !== undefined &&
      (pending.sessionId === sessionId ||
        pending.listenerSessionId === sessionId)
    );
  }

  dispatchRequest(params: {
    requestId: string;
    listener: IAuthedDaemonConnection;
    send: (
      listener: IAuthedDaemonConnection,
      message: PendingDaemonRequestMessage
    ) => void;
  }): PendingDaemonRequestDispatchResult {
    const pending = this.byRequestId.get(params.requestId);
    if (!pending) {
      return PendingDaemonRequestDispatchResult.Missing;
    }

    if (pending.restoredElicitation && pending.bufferedAnswer !== undefined) {
      // The client already answered while the worker was still loading.
      return PendingDaemonRequestDispatchResult.Sent;
    }

    if (pending.attempts >= pending.maxAttempts) {
      this.rejectRequest(
        pending.requestId,
        new MetaError('Pending daemon request exceeded retry attempts', {
          requestId: pending.requestId,
          sessionId: pending.sessionId,
          method: pending.method,
          attempt: pending.attempts,
          limit: pending.maxAttempts,
        }),
        PendingDaemonRequestRejectReason.RetryExhausted
      );
      return PendingDaemonRequestDispatchResult.Failed;
    }

    try {
      params.send(params.listener, pending.payload);
      return PendingDaemonRequestDispatchResult.Sent;
    } catch (error) {
      pending.attempts += 1;

      if (pending.attempts >= pending.maxAttempts) {
        logException(
          error,
          '[Daemon] Pending daemon request delivery failed after retries',
          {
            requestId: pending.requestId,
            sessionId: pending.sessionId,
            method: pending.method,
            attempt: pending.attempts,
            limit: pending.maxAttempts,
          }
        );
        this.rejectRequest(
          pending.requestId,
          new MetaError('Pending daemon request exceeded retry attempts', {
            requestId: pending.requestId,
            sessionId: pending.sessionId,
            method: pending.method,
            attempt: pending.attempts,
            limit: pending.maxAttempts,
            cause: error,
          }),
          PendingDaemonRequestRejectReason.RetryExhausted
        );
        return PendingDaemonRequestDispatchResult.Failed;
      }

      logWarn('[Daemon] Pending daemon request dispatch failed', {
        requestId: pending.requestId,
        sessionId: pending.sessionId,
        method: pending.method,
        attempt: pending.attempts,
        limit: pending.maxAttempts,
        cause: error,
      });

      return PendingDaemonRequestDispatchResult.Failed;
    }
  }

  /**
   * Whether `answerer` may answer the request, asked before a caller's
   * response of any kind touches it: nobody may answer one the store does
   * not hold. A caller that names a minimum protocol version answers only a
   * request whose worker is known to serve it, and this throws for one that
   * worker cannot serve. A parked request has no worker, and one that has
   * reported nothing cannot say, so that caller is declined and the request
   * stays pending. Every other caller, and the daemon's own answers, which
   * name nobody, are served by any worker.
   */
  admitsAnswerer(
    requestId: string,
    answerer: ClientRequestAttribution | undefined
  ): boolean {
    const pending = this.byRequestId.get(requestId);
    return (
      pending !== undefined &&
      (minimumProtocolVersionOf(answerer) === undefined ||
        pending.owner?.assertServesIfKnown?.(answerer) === true)
    );
  }

  resolveRequest<TResponse>(
    requestId: string,
    expectedMethod: PendingDaemonRequestMethod,
    result: TResponse,
    resolver?: PendingDaemonRequestResolver,
    meta?: TraceContextMeta
  ): boolean {
    const pending = this.byRequestId.get(requestId);
    if (!pending || pending.bufferedAnswer !== undefined) {
      return false;
    }

    if (pending.method !== expectedMethod) {
      logException(
        new MetaError('Pending daemon request method mismatch on resolve', {
          requestId,
          method: expectedMethod,
          result: pending.method,
        }),
        '[Daemon] Pending daemon request method mismatch on resolve'
      );
      return false;
    }

    if (pending.restoredElicitation) {
      // The worker's original promise died with the daemon. Hold the answer
      // until load_session reruns this tool and supplies a live callback.
      // The user has answered, so listeners see it resolved now rather than
      // when the worker eventually collects the answer.
      pending.bufferedAnswer = result;
      pending.bufferedAnswerMeta = meta;
      // The answer has won, even while the worker is still loading.
      if (pending.timeoutHandle) {
        clearTimeout(pending.timeoutHandle);
        pending.timeoutHandle = undefined;
      }
      this.notifyTransition(
        pending,
        PendingDaemonRequestTransitionKind.Resolved,
        resolver
      );
      return true;
    }
    this.removeRequest(pending);
    this.notifyTransition(
      pending,
      PendingDaemonRequestTransitionKind.Resolved,
      resolver
    );
    pending.resolve(result, meta);
    return true;
  }

  /**
   * Retire a prompt the worker ended without a client answer: a parent exec
   * withdraws its relay once the subagent's own request resolves; a picker
   * the worker stops waiting on, and a queued AskUser set a newer call
   * superseded, are named by ASK_USER_RESOLVED; a blocking
   * questionnaire the CLI aborts alongside a cancelled sibling has no signal
   * but its tool call's result, and neither has a picker from an older
   * worker, which never names pickers in ASK_USER_RESOLVED. Left pending,
   * the prompt would be re-sent to the next listener and re-listed by the
   * next load. A worker retires only its own session's prompts.
   */
  retireEndedByWorker(
    sessionId: string,
    notification: SessionNotification,
    reboundPermissionId: string | undefined
  ): void {
    if (notification.type === SessionNotificationType.PERMISSION_RESOLVED) {
      // An answered prompt has already left the store.
      this.withdrawPermissionRequest(
        sessionId,
        reboundPermissionId ?? notification.requestId
      );
    } else if (
      notification.type === SessionNotificationType.ASK_USER_RESOLVED
    ) {
      for (const requestId of notification.requestIds) {
        const pending =
          this.byRequestId.get(requestId) ??
          this.findByWorkerRequestId(sessionId, requestId);
        if (pending?.sessionId !== sessionId) continue;
        if (pending.method === DaemonDroidEvent.PICK_OPTIONS) {
          // Settled, not withdrawn: the daemon-side client has no withdraw for
          // a picker, so its handler would wait forever.
          this.resolveRequest(
            pending.requestId,
            DaemonDroidEvent.PICK_OPTIONS,
            {
              cancelled: true,
              selectedIds: [],
            }
          );
        } else if (this.isQueuedAskUserPayload(pending.payload)) {
          // The worker closed the set with its request still live, as when a
          // newer call supersedes it: nobody answered it, and the worker takes
          // no answer to it. Its handler still waits, so it settles with a
          // cancel the worker ignores.
          this.removeRequest(pending);
          this.notifyTransition(
            pending,
            PendingDaemonRequestTransitionKind.Withdrawn
          );
          pending.resolve({ cancelled: true, answers: [] });
        }
      }
    } else if (notification.type === SessionNotificationType.TOOL_RESULT) {
      for (const pending of this.getPendingRequestSummariesForSession(
        sessionId
      )) {
        // Only ask-user and pick-options summaries carry a tool call id. A
        // queued set's tool call returns as soon as it is queued; the set
        // still waits for the user.
        if (pending.toolCallId === notification.toolUseId && !pending.queued) {
          this.resolveRequest(
            pending.requestId,
            pending.method,
            pending.method === DaemonDroidEvent.ASK_USER
              ? { cancelled: true, answers: [] }
              : { cancelled: true, selectedIds: [] }
          );
        }
      }
    }
  }

  rejectRequest(
    requestId: string,
    error: Error,
    reason?: PendingDaemonRequestRejectReason,
    meta?: TraceContextMeta
  ): boolean {
    const pending = this.byRequestId.get(requestId);
    if (!pending) {
      return false;
    }

    this.removeRequest(pending);
    this.notifyTransition(
      pending,
      PendingDaemonRequestTransitionKind.Rejected,
      {
        rejectReason: reason ?? PendingDaemonRequestRejectReason.Unknown,
      }
    );
    pending.reject(error, meta);
    return true;
  }

  rejectRequestsForSession(
    sessionId: string,
    error: Error,
    reason: PendingDaemonRequestRejectReason = PendingDaemonRequestRejectReason.Unknown,
    options: { preserveQueuedAskUser?: boolean } = {}
  ): number {
    this.clearReboundPermissionIdsForSession(sessionId);
    const requestIds = this.getRequestIdsForSession(sessionId);
    let rejectedCount = 0;

    for (const requestId of requestIds) {
      if (
        options.preserveQueuedAskUser &&
        this.isQueuedAskUserRequest(requestId)
      ) {
        continue;
      }
      if (this.rejectRequest(requestId, error, reason)) {
        rejectedCount += 1;
      }
    }

    if (rejectedCount > 0) {
      logInfo('[Daemon] Rejected pending daemon requests', {
        sessionId,
        count: rejectedCount,
      });
    }

    return rejectedCount;
  }

  /**
   * Drop the pending requests of a session whose worker is going away for
   * good. Only `owner`'s records and unowned parked records are dropped: a
   * replacement worker can raise or rebind prompts for the same session before
   * its predecessor is torn down. Each dropped callback is rejected with
   * `error`, after the record has left the store, so a worker still waiting on
   * its answer is released instead of waiting forever. The transition stays
   * Dropped: the prompt was not answered or cancelled by anyone, its worker
   * went away.
   */
  dropRequestsForSession(
    sessionId: string,
    { owner, error }: { owner: object; error: Error }
  ): number {
    this.clearReboundPermissionIdsForSession(sessionId, owner);
    const requestIds = [...(this.bySessionId.get(sessionId) ?? [])];
    let droppedCount = 0;

    for (const requestId of requestIds) {
      const pending = this.byRequestId.get(requestId);
      if (pending && isOwnedBy(pending, owner)) {
        this.removeRequest(pending);
        this.notifyTransition(
          pending,
          PendingDaemonRequestTransitionKind.Dropped
        );
        pending.reject(error);
        droppedCount += 1;
      }
    }
    this.forgetSettledReboundAskUserIds(sessionId, owner);

    if (droppedCount > 0) {
      logInfo('[Daemon] Dropped and rejected pending daemon requests', {
        sessionId,
        count: droppedCount,
      });
    }

    return droppedCount;
  }

  /**
   * Unload an inactive session's prompts without losing the ones the user
   * still owes an answer to. A resumable prompt stays in the store exactly as
   * a prompt restored after a daemon restart does: it keeps its request id,
   * so the inbox item filed for it stays open under that id, and
   * `rebindRestoredElicitationRequest` hands it to the tool call the worker
   * reruns when the session is loaded again. Dropping it instead would
   * terminate that item and have the rerun file a second one under a new id.
   * Everything else is dropped as before. Returns the count parked. Records
   * held by another worker are left alone, as in {@link dropRequestsForSession}.
   */
  parkRequestsForSession(
    sessionId: string,
    { owner }: { owner: object }
  ): number {
    this.clearReboundPermissionIdsForSession(sessionId, owner);
    let parkedCount = 0;
    for (const requestId of [...(this.bySessionId.get(sessionId) ?? [])]) {
      const pending = this.byRequestId.get(requestId);
      if (!pending || !isOwnedBy(pending, owner)) {
        continue;
      }
      if (!isResumableElicitation(pending)) {
        this.removeRequest(pending);
        this.notifyTransition(
          pending,
          PendingDaemonRequestTransitionKind.Dropped
        );
        continue;
      }
      if (pending.restoredElicitation) {
        // Still waiting for its worker from an earlier unload or restart.
        continue;
      }
      pending.restoredElicitation = true;
      pending.resolve = () => {
        throw new MetaError('Parked elicitation has no worker callback');
      };
      pending.reject = () => {};
      pending.owner = undefined;
      parkedCount += 1;
    }
    this.forgetSettledReboundAskUserIds(sessionId, owner);
    if (parkedCount > 0) {
      logInfo('[Daemon] Parked pending daemon requests for unloaded session', {
        sessionId,
        count: parkedCount,
      });
    }
    return parkedCount;
  }

  /**
   * The session's worker is gone, so no ASK_USER_RESOLVED will name a settled
   * queued request's worker id; a parked request's rerun gets a new one.
   */
  private forgetSettledReboundAskUserIds(
    sessionId: string,
    owner: object
  ): void {
    for (const [workerRequestId, settled] of this.settledReboundAskUserIds) {
      if (settled.sessionId === sessionId && isOwnedBy(settled, owner)) {
        this.settledReboundAskUserIds.delete(workerRequestId);
      }
    }
  }

  /**
   * Remove a permission prompt its worker stopped waiting on, such as an
   * aborted tool call's. It is not settled: the worker would discard the
   * answer, and the DroidClient that forwarded it stops waiting on the same
   * PERMISSION_RESOLVED.
   */
  withdrawPermissionRequest(sessionId: string, requestId: string): void {
    const pending = this.byRequestId.get(requestId);
    if (
      pending?.sessionId !== sessionId ||
      pending.method !== DaemonDroidEvent.REQUEST_PERMISSION
    ) {
      return;
    }

    this.removeRequest(pending);
    this.notifyTransition(
      pending,
      PendingDaemonRequestTransitionKind.Withdrawn
    );
  }

  clear(): void {
    const requestIds = [...this.byRequestId.keys()];
    for (const requestId of requestIds) {
      this.rejectRequest(
        requestId,
        new MetaError('Pending daemon request store cleared', { requestId }),
        PendingDaemonRequestRejectReason.StoreCleared
      );
    }
    this.reboundPermissionIds.clear();
    this.settledReboundAskUserIds.clear();
  }

  consumeReboundPermissionId(
    sessionId: string,
    workerRequestId: string
  ): string | undefined {
    const rebound = this.reboundPermissionIds.get(workerRequestId);
    if (rebound?.sessionId !== sessionId) return undefined;
    this.reboundPermissionIds.delete(workerRequestId);
    return rebound.requestId;
  }

  private clearReboundPermissionIdsForSession(
    sessionId: string,
    owner?: object
  ): void {
    for (const [workerRequestId, rebound] of this.reboundPermissionIds) {
      if (
        rebound.sessionId === sessionId &&
        (owner === undefined || isOwnedBy(rebound, owner))
      ) {
        this.reboundPermissionIds.delete(workerRequestId);
      }
    }
  }

  getPendingCount(): number {
    return this.byRequestId.size;
  }

  restoreElicitationRequest(
    request: ReturnType<
      PendingDaemonRequestStore['getPendingElicitationRequests']
    >[number]
  ): void {
    this.addRequest({
      sessionId: request.sessionId,
      listenerSessionId: request.listenerSessionId,
      payload: request.payload,
      createdAt: request.createdAt,
      resolve: () => {
        throw new MetaError('Restored elicitation has no worker callback');
      },
      reject: () => {},
    });
    const pending = this.byRequestId.get(request.requestId)!;
    pending.restoredElicitation = true;
    pending.bufferedAnswer = request.bufferedAnswer;
    if (pending.bufferedAnswer !== undefined) {
      // Answered before the previous daemon exited; it only awaits the worker.
      // The answer carries who gave it, as the handler stamped it, so the
      // replayed resolution names the same person.
      this.notifyTransition(
        pending,
        PendingDaemonRequestTransitionKind.Resolved,
        { resolvedBy: bufferedAnswerResponder(pending.bufferedAnswer) }
      );
    }
  }

  /**
   * Link the old client-facing request to the worker's newly rerun tool call.
   * An answer received before the worker starts is delivered here instead.
   * Returns the restored request id, or null when nothing was restored for
   * this tool call.
   *
   * When several copies of the tool call's prompt were kept, the rerun takes
   * the newest answered copy, else the newest copy: the inbox item follows
   * the newest copy, and an answer to any copy settles it. The other copies
   * are dropped, since no worker is left to receive an answer to them.
   */
  rebindRestoredElicitationRequest(
    sessionId: string,
    payload: PendingDaemonRequestMessage,
    resolve: (value: unknown, meta?: TraceContextMeta) => void,
    reject: (error: Error, meta?: TraceContextMeta) => void,
    owner: object
  ): string | null {
    const restoredCopies = [...this.byRequestId.values()].filter(
      (record) =>
        record.restoredElicitation &&
        record.sessionId === sessionId &&
        (record.payload.method === DaemonDroidEvent.ASK_USER &&
        payload.method === DaemonDroidEvent.ASK_USER
          ? record.payload.params.toolCallId === payload.params.toolCallId
          : record.payload.method === DaemonDroidEvent.REQUEST_PERMISSION &&
            payload.method === DaemonDroidEvent.REQUEST_PERMISSION &&
            record.payload.params.toolUses.length ===
              payload.params.toolUses.length &&
            record.payload.params.toolUses.every(
              (toolUse, index) =>
                toolUse.toolUse.id ===
                payload.params.toolUses[index]?.toolUse.id
            ))
    );
    const pending =
      newestRecord(
        restoredCopies.filter((record) => record.bufferedAnswer !== undefined)
      ) ?? newestRecord(restoredCopies);
    if (!pending) {
      return null;
    }
    for (const copy of restoredCopies) {
      if (copy !== pending) {
        this.removeRequest(copy);
        this.notifyTransition(copy, PendingDaemonRequestTransitionKind.Dropped);
      }
    }
    if (restoredCopies.length > 1) {
      logInfo('[Daemon] Dropped other parked copies of a rebound prompt', {
        sessionId,
        requestId: pending.requestId,
        count: restoredCopies.length - 1,
      });
    }
    if (
      payload.method === DaemonDroidEvent.REQUEST_PERMISSION &&
      payload.id !== pending.requestId
    ) {
      this.reboundPermissionIds.set(payload.id, {
        sessionId,
        requestId: pending.requestId,
        owner,
      });
    }
    // The record now stands for the request the worker waits on, whose mode
    // can differ from the kept one's: a waiting question can be queued when
    // it is asked again, and a queued one can wait. Clients keep the old id.
    pending.payload = { ...payload, id: pending.requestId };
    pending.owner = owner;
    if (
      payload.method === DaemonDroidEvent.ASK_USER &&
      payload.id !== pending.requestId
    ) {
      pending.workerRequestId = payload.id;
    }
    if (pending.bufferedAnswer !== undefined) {
      // Already reported resolved when the answer was buffered.
      this.removeRequest(pending);
      resolve(pending.bufferedAnswer, pending.bufferedAnswerMeta);
    } else {
      pending.restoredElicitation = false;
      pending.resolve = resolve;
      pending.reject = reject;
    }
    return pending.requestId;
  }

  /** The live request a resumed worker re-asked under `workerRequestId`. */
  private findByWorkerRequestId(
    sessionId: string,
    workerRequestId: string
  ): PendingDaemonRequestRecord | undefined {
    for (const pending of this.byRequestId.values()) {
      if (
        pending.sessionId === sessionId &&
        pending.workerRequestId === workerRequestId
      ) {
        return pending;
      }
    }
    return undefined;
  }

  /**
   * The client-facing id of an AskUser request the worker re-asked. A settled
   * queued request's mapping is used up by this lookup: the worker reports
   * each resolution once.
   */
  toClientAskUserRequestId(sessionId: string, workerRequestId: string): string {
    const pending = this.findByWorkerRequestId(sessionId, workerRequestId);
    if (pending) return pending.requestId;
    const settled = this.settledReboundAskUserIds.get(workerRequestId);
    if (settled?.sessionId === sessionId) {
      this.settledReboundAskUserIds.delete(workerRequestId);
      return settled.requestId;
    }
    return workerRequestId;
  }

  /**
   * Snapshot pending prompts that can resume safely after a restart. A
   * permission for a non-resumable tool (e.g. Execute) must not be restored
   * without its worker: replaying the tool could repeat an external effect.
   * Excludes the resolve/reject callbacks, which
   * cannot survive a process restart; a restored request is resolved
   * through the normal dispatch flow once the client responds.
   */
  getPendingElicitationRequests(): Array<{
    requestId: string;
    sessionId: string;
    listenerSessionId: string;
    payload: PendingDaemonRequestMessage;
    createdAt: number;
    bufferedAnswer?: unknown;
  }> {
    return [...this.byRequestId.values()]
      .filter(isResumableElicitation)
      .map((record) => ({
        requestId: record.requestId,
        sessionId: record.sessionId,
        listenerSessionId: record.listenerSessionId,
        payload: record.payload,
        createdAt: record.createdAt,
        ...(record.bufferedAnswer !== undefined && {
          bufferedAnswer: record.bufferedAnswer,
        }),
      }));
  }

  /**
   * The prompts `sessionId` waits on, as a page lists them: every one held
   * unanswered, of each kind. A kind with none is listed as undefined, so it
   * clears the list of it the agent made at its cut.
   */
  getUnansweredPrompts(sessionId: string) {
    const prompts: Pick<
      DaemonLoadSessionResult,
      | 'pendingAskUserRequests'
      | 'pendingPermissions'
      | 'pendingPickOptionsRequests'
    > = {
      pendingAskUserRequests: undefined,
      pendingPermissions: undefined,
      pendingPickOptionsRequests: undefined,
    };
    for (const requestId of this.bySessionId.get(sessionId) ?? []) {
      const record = this.byRequestId.get(requestId);
      if (!record || record.bufferedAnswer !== undefined) continue;
      const { payload } = record;
      switch (payload.method) {
        case DaemonDroidEvent.ASK_USER:
          (prompts.pendingAskUserRequests ??= []).push({
            requestId,
            ...payload.params,
          });
          break;
        case DaemonDroidEvent.REQUEST_PERMISSION:
          (prompts.pendingPermissions ??= []).push({
            requestId,
            ...payload.params,
          });
          break;
        case DaemonDroidEvent.PICK_OPTIONS:
          (prompts.pendingPickOptionsRequests ??= []).push({
            requestId,
            ...payload.params,
          });
          break;
        default:
          payload satisfies never;
      }
    }
    return prompts;
  }

  private notifyTransition(
    record: PendingDaemonRequestRecord,
    kind: PendingDaemonRequestTransitionKind,
    {
      rejectReason,
      resolvedBy,
      deliveredByAgent,
    }: PendingDaemonRequestResolver & {
      rejectReason?: PendingDaemonRequestRejectReason;
    } = {}
  ): void {
    if (this.transitionListeners.size === 0) {
      return;
    }
    const transition: PendingDaemonRequestTransition = {
      ...summarizeRecord(record),
      kind,
      ...(rejectReason === undefined ? {} : { rejectReason }),
      ...(resolvedBy === undefined ? {} : { resolvedBy }),
      ...(deliveredByAgent === undefined ? {} : { deliveredByAgent }),
    };
    for (const listener of this.transitionListeners) {
      try {
        listener(transition);
      } catch (error) {
        logWarn('[Daemon] Pending daemon request transition listener threw', {
          requestId: record.requestId,
          sessionId: record.sessionId,
          state: kind,
          cause: error,
        });
      }
    }
  }

  private removeRequest(pending: PendingDaemonRequestRecord): void {
    if (pending.timeoutHandle) {
      clearTimeout(pending.timeoutHandle);
    }
    this.byRequestId.delete(pending.requestId);
    if (
      pending.workerRequestId &&
      this.isQueuedAskUserPayload(pending.payload)
    ) {
      this.settledReboundAskUserIds.set(pending.workerRequestId, {
        sessionId: pending.sessionId,
        requestId: pending.requestId,
        owner: pending.owner,
      });
    }

    this.removeFromIndex({
      index: this.bySessionId,
      sessionId: pending.sessionId,
      requestId: pending.requestId,
    });
    this.removeFromIndex({
      index: this.byListenerSessionId,
      sessionId: pending.listenerSessionId,
      requestId: pending.requestId,
    });
  }

  private removeFromIndex({
    index,
    sessionId,
    requestId,
  }: {
    index: Map<string, string[]>;
    sessionId: string;
    requestId: string;
  }): void {
    const requestIds = index.get(sessionId);
    if (!requestIds) {
      return;
    }

    const filtered = requestIds.filter((id) => id !== requestId);
    if (filtered.length === 0) {
      index.delete(sessionId);
      return;
    }

    index.set(sessionId, filtered);
  }
}
