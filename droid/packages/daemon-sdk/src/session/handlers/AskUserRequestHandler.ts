import { EventEmitter } from 'eventemitter3';

import { logInfo, logWarn } from '../../deps';
import { AskUserNotFoundError, MetaError } from '../../errors';

import type {
  AskUserRequestHandlerEvents,
  PendingAskUserRequest,
  PromptIntakeContext,
  PromptResolutionContext,
} from './types';
import type { DaemonAskUser } from '@factory/droid-sdk-core/protocol/daemon';
import type { AskUserResult } from '@factory/droid-sdk-core/protocol/droid';
/**
 * AskUserRequestHandler manages incoming ask-user requests from the daemon
 * and tracks pending questionnaires awaiting user response.
 */
export class AskUserRequestHandler extends EventEmitter<AskUserRequestHandlerEvents> {
  private pendingRequests = new Map<string, PendingAskUserRequest>();

  private storeChangeBatches = new Map<
    string,
    { depth: number; dirty: boolean }
  >();

  private static buildResolutionContext(
    pending: PendingAskUserRequest,
    isDecision: boolean,
    decidedAtMs?: number
  ): PromptResolutionContext {
    return {
      sessionId: pending.sessionId,
      associatedSessionIds: [pending.sessionId],
      ...(pending.machineId ? { machineId: pending.machineId } : {}),
      ...(isDecision && {
        decidedToolUseIds: [pending.toolCallId],
        ...(decidedAtMs !== undefined && { decidedAtMs }),
      }),
    };
  }

  handleAskUserRequest(
    request: DaemonAskUser,
    id: string,
    sessionId: string,
    context?: PromptIntakeContext
  ) {
    logInfo('[Daemon] Handling ask-user request', {
      requestId: id,
      sessionId,
      toolCallId: request.params.toolCallId,
      count: request.params.questions.length,
    });

    const existingRequest = this.pendingRequests.get(id);
    const machineId = context?.machineId ?? existingRequest?.machineId;
    const pending: PendingAskUserRequest = {
      requestId: id,
      sessionId,
      toolCallId: request.params.toolCallId,
      questions: request.params.questions,
      timestamp: existingRequest?.timestamp ?? Date.now(),
      ...(request.params.blocking === false ? { blocking: false } : {}),
      ...(context?.isRestored ? { isRestored: true } : {}),
      ...(machineId ? { machineId } : {}),
    };

    // Store before dropping any replaced request so the tool call stays
    // pending at every store change.
    this.pendingRequests.set(id, pending);
    if (existingRequest) {
      this.emitStoreChanged([existingRequest.sessionId, pending.sessionId]);
      // Sent again in its own mode, the request is one every reader already
      // shows. Sent in the other mode, it changes what the person is offered
      // (Droid is stopped on it or keeps working), so readers that build their
      // prompt from announcements (the TUI) hear it again.
      if (existingRequest.blocking === pending.blocking) {
        logInfo('[Daemon] Duplicate ask-user request replay', {
          requestId: id,
          sessionId,
        });
        return;
      }
    } else {
      for (const [pendingId, existing] of this.pendingRequests) {
        if (
          pendingId !== id &&
          existing.sessionId === sessionId &&
          existing.toolCallId === pending.toolCallId
        ) {
          this.clearAskUser(pendingId);
        }
      }
      this.emitStoreChanged([pending.sessionId]);
    }
    this.emit('askUserRequested', pending);
  }

  /**
   * Resolve a request with the user's answers. `answeredAtMs` is when they
   * were given, for answers given on an earlier request for the same tool
   * call and replayed on this one.
   */
  resolveAskUser(
    id: string,
    result: AskUserResult,
    options?: { answeredAtMs?: number }
  ): void {
    const pending = this.pendingRequests.get(id);
    if (!pending) {
      // Don't throw on unknown/duplicate responses from daemon - just log and ignore
      // to avoid crashing the session event pipeline on out-of-order network events.
      logWarn('[Daemon] No pending ask-user request found', {
        requestId: id,
      });
      return;
    }

    AskUserRequestHandler.validateResult(pending, result);

    this.pendingRequests.delete(id);
    this.emitStoreChanged([pending.sessionId]);
    this.emit(
      'askUserResolved',
      id,
      result,
      AskUserRequestHandler.buildResolutionContext(
        pending,
        true,
        options?.answeredAtMs
      )
    );
  }

  /**
   * Drop a request without an answer from this client. `answeredElsewhere`
   * says a person answered it all the same, on another client.
   */
  clearAskUser(
    id: string,
    options?: { emitResolved?: boolean; answeredElsewhere?: boolean }
  ): void {
    const pending = this.pendingRequests.get(id);
    if (!pending) {
      logWarn('[Daemon] No pending ask-user request found to clear', {
        requestId: id,
      });
      return;
    }

    this.pendingRequests.delete(id);
    this.emitStoreChanged([pending.sessionId]);
    if (options?.emitResolved !== false) {
      this.emit(
        'askUserResolved',
        id,
        undefined,
        AskUserRequestHandler.buildResolutionContext(
          pending,
          options?.answeredElsewhere === true
        )
      );
    }
  }

  clearSessionAskUserRequests(sessionId: string): void {
    for (const request of this.getPendingAskUserRequestsForSession(sessionId)) {
      this.clearAskUser(request.requestId);
    }
  }

  /**
   * `keepRequestIds` names prompts the worker issued live after the caller's
   * snapshot was captured; they are pending whatever that snapshot says.
   */
  reconcileSessionAskUserRequests(
    sessionId: string,
    restore: () => void,
    keepRequestIds: ReadonlySet<string>
  ): void {
    this.batchStoreChanges(sessionId, () => {
      this.clearSessionRequests(sessionId, false, keepRequestIds);
      restore();
    });
  }

  /**
   * Throws when `result` does not fit the pending request (an unknown or
   * repeated question index, a missing answer). Callers that forward the
   * result elsewhere should check before sending so a bad answer never
   * leaves the client. Returns the request it was checked against.
   */
  assertValidAskUserResult(
    id: string,
    result: AskUserResult
  ): PendingAskUserRequest {
    const pending = this.pendingRequests.get(id);
    if (!pending) {
      throw new AskUserNotFoundError(id);
    }
    AskUserRequestHandler.validateResult(pending, result);
    return pending;
  }

  cancelAskUser(id: string): void {
    this.resolveAskUser(id, { cancelled: true, answers: [] });
  }

  getPendingAskUserRequests(): PendingAskUserRequest[] {
    return Array.from(this.pendingRequests.values());
  }

  getPendingAskUserRequestsForSession(
    sessionId: string
  ): PendingAskUserRequest[] {
    return this.getPendingAskUserRequests().filter(
      (request) => request.sessionId === sessionId
    );
  }

  /** The requests the agent is waiting on, without queued question sets. */
  getBlockingAskUserRequestsForSession(
    sessionId: string
  ): PendingAskUserRequest[] {
    return this.getPendingAskUserRequestsForSession(sessionId).filter(
      (request) => request.blocking !== false
    );
  }

  getPendingAskUserRequest(id: string): PendingAskUserRequest | undefined {
    return this.pendingRequests.get(id);
  }

  clearAll(): void {
    if (this.pendingRequests.size === 0) {
      return;
    }
    const affectedSessionIds = Array.from(
      this.pendingRequests.values(),
      (request) => request.sessionId
    );
    this.pendingRequests.clear();
    this.emitStoreChanged(affectedSessionIds);
  }

  destroy(): void {
    this.clearAll();
    this.removeAllListeners();
  }

  private clearSessionRequests(
    sessionId: string,
    emitResolved: boolean,
    keepRequestIds?: ReadonlySet<string>
  ): void {
    for (const request of this.getPendingAskUserRequestsForSession(sessionId)) {
      if (!keepRequestIds?.has(request.requestId)) {
        this.clearAskUser(request.requestId, { emitResolved });
      }
    }
  }

  private batchStoreChanges(sessionId: string, update: () => void): void {
    const batch = this.storeChangeBatches.get(sessionId) ?? {
      depth: 0,
      dirty: false,
    };
    batch.depth++;
    this.storeChangeBatches.set(sessionId, batch);
    try {
      update();
    } finally {
      batch.depth--;
      if (batch.depth === 0) {
        this.storeChangeBatches.delete(sessionId);
        if (batch.dirty) {
          this.emit('askUserStoreChanged', sessionId);
        }
      }
    }
  }

  private emitStoreChanged(sessionIds: Iterable<string>): void {
    for (const sessionId of new Set(sessionIds)) {
      const batch = this.storeChangeBatches.get(sessionId);
      if (batch) {
        batch.dirty = true;
      } else {
        this.emit('askUserStoreChanged', sessionId);
      }
    }
  }

  private static validateResult(
    pending: PendingAskUserRequest,
    result: AskUserResult
  ) {
    // If cancelled, allow empty answers (or partial answers).
    if (result.cancelled === true) {
      return;
    }

    const questionsByIndex = new Map(
      pending.questions.map((q) => [q.index, q] as const)
    );

    const answered = new Set<number>();
    for (const answer of result.answers) {
      const question = questionsByIndex.get(answer.index);
      if (!question) {
        throw new MetaError('Answer references unknown question index', {
          requestId: pending.requestId,
          index: answer.index,
        });
      }

      if (answered.has(answer.index)) {
        throw new MetaError('Duplicate answers for question index', {
          requestId: pending.requestId,
          index: answer.index,
        });
      }

      answered.add(answer.index);
    }

    // Require all questions to be answered when not cancelled.
    const missing = pending.questions
      .map((q) => q.index)
      .filter((idx) => !answered.has(idx));

    if (missing.length > 0) {
      throw new MetaError('Missing answers for some questions', {
        requestId: pending.requestId,
        missing: missing.map(String),
      });
    }
  }
}
