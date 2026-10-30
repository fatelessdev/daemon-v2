import { EventEmitter } from 'eventemitter3';

import { logInfo, logWarn, MetaError } from '../../deps';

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
    pending: PendingAskUserRequest
  ): PromptResolutionContext {
    return {
      sessionId: pending.sessionId,
      associatedSessionIds: [pending.sessionId],
      ...(pending.machineId ? { machineId: pending.machineId } : {}),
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

    const machineId =
      context?.machineId ?? this.pendingRequests.get(id)?.machineId;
    const pending: PendingAskUserRequest = {
      requestId: id,
      sessionId,
      toolCallId: request.params.toolCallId,
      questions: request.params.questions,
      timestamp: Date.now(),
      ...(context?.isRestored ? { isRestored: true } : {}),
      ...(machineId ? { machineId } : {}),
    };

    const existingRequest = this.pendingRequests.get(id);
    if (existingRequest) {
      this.pendingRequests.set(id, pending);
      this.emitStoreChanged([existingRequest.sessionId, pending.sessionId]);

      logInfo('[Daemon] Duplicate ask-user request replay', {
        requestId: id,
        sessionId,
      });

      return;
    }

    for (const [pendingId, existing] of this.pendingRequests) {
      if (
        existing.sessionId === sessionId &&
        existing.toolCallId === pending.toolCallId
      ) {
        this.clearAskUser(pendingId);
      }
    }

    this.pendingRequests.set(id, pending);
    this.emitStoreChanged([pending.sessionId]);
    this.emit('askUserRequested', pending);
  }

  resolveAskUser(id: string, result: AskUserResult): void {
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
      AskUserRequestHandler.buildResolutionContext(pending)
    );
  }

  clearAskUser(id: string, options?: { emitResolved?: boolean }): void {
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
        AskUserRequestHandler.buildResolutionContext(pending)
      );
    }
  }

  clearSessionAskUserRequests(sessionId: string): void {
    this.clearSessionRequests(sessionId, true);
  }

  async reconcileSessionAskUserRequests(
    sessionId: string,
    restore: () => Promise<void>
  ): Promise<void> {
    await this.batchStoreChanges(sessionId, async () => {
      this.clearSessionRequests(sessionId, false);
      await restore();
    });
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

  private clearSessionRequests(sessionId: string, emitResolved: boolean): void {
    const requestsToRemove =
      this.getPendingAskUserRequestsForSession(sessionId);

    for (const request of requestsToRemove) {
      this.clearAskUser(request.requestId, { emitResolved });
    }
  }

  private async batchStoreChanges(
    sessionId: string,
    update: () => Promise<void>
  ): Promise<void> {
    const batch = this.storeChangeBatches.get(sessionId) ?? {
      depth: 0,
      dirty: false,
    };
    batch.depth++;
    this.storeChangeBatches.set(sessionId, batch);
    try {
      await update();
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
