import { DaemonDroidEvent } from '@factory/droid-sdk-core/protocol/daemon';
import { ToolConfirmationType } from '@factory/droid-sdk-core/protocol/droid';
import { JsonRpcErrorCode } from '@factory/droid-sdk-core/protocol/shared';
import { RESUMABLE_TOOL_LLM_IDS } from '@factory/droid-sdk-core/protocol/tools';
import { logInfo, logWarn } from '@factory/logging';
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
  PendingDaemonRequestTransitionListener,
  PendingToolRequestSummary,
} from './types';
import type { ToolConfirmationInfoData } from '@factory/droid-sdk-core/protocol/droid';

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
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  restoredElicitation?: boolean;
  bufferedAnswer?: unknown;
};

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
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  ttlMs?: number;
  maxResendAttempts?: number;
  createdAt?: number;
};

export class PendingDaemonRequestStore {
  private readonly byRequestId = new Map<string, PendingDaemonRequestRecord>();

  /** Worker request IDs replaced by the original client-facing permission ID. */
  private readonly reboundPermissionIds = new Map<
    string,
    { sessionId: string; requestId: string }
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

  getSessionIdsWithPendingRequests(): string[] {
    return [...this.bySessionId.keys()];
  }

  getPendingMethod(requestId: string): DaemonDroidEvent | undefined {
    const pending = this.byRequestId.get(requestId);
    if (!pending) {
      return undefined;
    }

    return pending.method;
  }

  getRequestIdsForSession(sessionId: string): string[] {
    return [...(this.bySessionId.get(sessionId) ?? [])];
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

  resolveRequest<TResponse>(
    requestId: string,
    expectedMethod: PendingDaemonRequestMethod,
    result: TResponse
  ): boolean {
    const pending = this.byRequestId.get(requestId);
    if (!pending) {
      return false;
    }

    if (pending.method !== expectedMethod) {
      logWarn('[Daemon] Pending daemon request method mismatch on resolve', {
        requestId,
        method: expectedMethod,
        result: pending.method,
      });
      return false;
    }

    if (pending.restoredElicitation) {
      // The worker's original promise died with the daemon. Hold the answer
      // until load_session reruns this tool and supplies a live callback.
      // The user has answered, so listeners see it resolved now rather than
      // when the worker eventually collects the answer.
      pending.bufferedAnswer = result;
      this.notifyTransition(
        pending,
        PendingDaemonRequestTransitionKind.Resolved
      );
      return true;
    }
    this.removeRequest(pending);
    this.notifyTransition(pending, PendingDaemonRequestTransitionKind.Resolved);
    pending.resolve(result);
    return true;
  }

  rejectRequest(
    requestId: string,
    error: Error,
    reason: PendingDaemonRequestRejectReason = PendingDaemonRequestRejectReason.Unknown
  ): boolean {
    const pending = this.byRequestId.get(requestId);
    if (!pending) {
      return false;
    }

    this.removeRequest(pending);
    this.notifyTransition(
      pending,
      PendingDaemonRequestTransitionKind.Rejected,
      reason
    );
    pending.reject(error);
    return true;
  }

  rejectRequestsForSession(
    sessionId: string,
    error: Error,
    reason: PendingDaemonRequestRejectReason = PendingDaemonRequestRejectReason.Unknown
  ): number {
    this.clearReboundPermissionIdsForSession(sessionId);
    const requestIds = this.getRequestIdsForSession(sessionId);
    let rejectedCount = 0;

    for (const requestId of requestIds) {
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
   * Drop every pending request of a session whose worker is going away for
   * good, without rejecting the promises: the interrupt that follows cancels
   * the tool calls behind them, so nobody is left to deliver an answer to.
   */
  dropRequestsForSession(sessionId: string): number {
    this.clearReboundPermissionIdsForSession(sessionId);
    const requestIds = [...(this.bySessionId.get(sessionId) ?? [])];
    let droppedCount = 0;

    for (const requestId of requestIds) {
      const pending = this.byRequestId.get(requestId);
      if (pending) {
        this.removeRequest(pending);
        this.notifyTransition(
          pending,
          PendingDaemonRequestTransitionKind.Dropped
        );
        droppedCount += 1;
      }
    }

    if (droppedCount > 0) {
      logInfo('[Daemon] Dropped pending daemon requests (no reject)', {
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
   * Everything else is dropped as before. Returns the count parked.
   */
  parkRequestsForSession(sessionId: string): number {
    this.clearReboundPermissionIdsForSession(sessionId);
    let parkedCount = 0;
    for (const requestId of [...(this.bySessionId.get(sessionId) ?? [])]) {
      const pending = this.byRequestId.get(requestId);
      if (!pending) {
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
      parkedCount += 1;
    }
    if (parkedCount > 0) {
      logInfo('[Daemon] Parked pending daemon requests for unloaded session', {
        sessionId,
        count: parkedCount,
      });
    }
    return parkedCount;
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

  private clearReboundPermissionIdsForSession(sessionId: string): void {
    for (const [workerRequestId, rebound] of this.reboundPermissionIds) {
      if (rebound.sessionId === sessionId) {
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
      this.notifyTransition(
        pending,
        PendingDaemonRequestTransitionKind.Resolved
      );
    }
  }

  /**
   * Link the old client-facing request to the worker's newly rerun tool call.
   * An answer received before the worker starts is delivered here instead.
   * Returns the restored request id, or null when nothing was restored for
   * this tool call.
   */
  rebindRestoredElicitationRequest(
    sessionId: string,
    payload: PendingDaemonRequestMessage,
    resolve: (value: unknown) => void,
    reject: (error: Error) => void
  ): string | null {
    const pending = [...this.byRequestId.values()].find(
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
    if (!pending) {
      return null;
    }
    if (
      payload.method === DaemonDroidEvent.REQUEST_PERMISSION &&
      payload.id !== pending.requestId
    ) {
      this.reboundPermissionIds.set(payload.id, {
        sessionId,
        requestId: pending.requestId,
      });
    }
    if (pending.bufferedAnswer !== undefined) {
      // Already reported resolved when the answer was buffered.
      this.removeRequest(pending);
      resolve(pending.bufferedAnswer);
    } else {
      pending.restoredElicitation = false;
      pending.resolve = resolve;
      pending.reject = reject;
    }
    return pending.requestId;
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

  private notifyTransition(
    record: PendingDaemonRequestRecord,
    kind: PendingDaemonRequestTransitionKind,
    rejectReason?: PendingDaemonRequestRejectReason
  ): void {
    if (this.transitionListeners.size === 0) {
      return;
    }
    const transition = {
      ...summarizeRecord(record),
      kind,
      ...(rejectReason === undefined ? {} : { rejectReason }),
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
