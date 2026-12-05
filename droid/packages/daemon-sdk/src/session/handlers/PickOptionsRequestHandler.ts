import { EventEmitter } from 'eventemitter3';

import { logInfo, logWarn } from '../../deps';
import { MetaError } from '../../errors';

import type {
  PendingPickOptionsRequest,
  PickOptionsRequestHandlerEvents,
  PromptIntakeContext,
  PromptResolutionContext,
} from './types';
import type { DaemonPickOptions } from '@factory/droid-sdk-core/protocol/daemon';
import type { PickOptionsResult } from '@factory/droid-sdk-core/protocol/droid';

/**
 * Tracks picker requests (a user selection from a server-supplied list)
 * awaiting a response, the way AskUserRequestHandler tracks questionnaires.
 */
export class PickOptionsRequestHandler extends EventEmitter<PickOptionsRequestHandlerEvents> {
  private pendingRequests = new Map<string, PendingPickOptionsRequest>();

  private storeChangeBatches = new Map<
    string,
    { depth: number; dirty: boolean }
  >();

  private static buildResolutionContext(
    pending: PendingPickOptionsRequest,
    isDecision: boolean
  ): PromptResolutionContext {
    return {
      sessionId: pending.sessionId,
      associatedSessionIds: [pending.sessionId],
      ...(pending.machineId ? { machineId: pending.machineId } : {}),
      ...(isDecision && { decidedToolUseIds: [pending.toolCallId] }),
    };
  }

  handlePickOptionsRequest(
    request: DaemonPickOptions,
    id: string,
    sessionId: string,
    context?: PromptIntakeContext
  ): void {
    logInfo('[Daemon] Handling pick-options request', {
      requestId: id,
      sessionId,
      toolCallId: request.params.toolCallId,
      count: request.params.rows.length,
    });

    const machineId =
      context?.machineId ?? this.pendingRequests.get(id)?.machineId;
    const { sessionId: _ignored, ...params } = request.params;
    const pending: PendingPickOptionsRequest = {
      requestId: id,
      sessionId,
      ...params,
      timestamp: Date.now(),
      ...(context?.isRestored ? { isRestored: true } : {}),
      ...(machineId ? { machineId } : {}),
    };

    const existingRequest = this.pendingRequests.get(id);
    if (existingRequest) {
      this.pendingRequests.set(id, pending);
      this.emitStoreChanged([existingRequest.sessionId, pending.sessionId]);
      return;
    }

    // A refresh re-issues the picker for the same tool call under a new
    // request id; the superseded entry must not linger as a second prompt.
    for (const [pendingId, existing] of this.pendingRequests) {
      if (
        existing.sessionId === sessionId &&
        existing.toolCallId === pending.toolCallId
      ) {
        this.clearPickOptions(pendingId);
      }
    }

    this.pendingRequests.set(id, pending);
    this.emitStoreChanged([pending.sessionId]);
    this.emit('pickOptionsRequested', pending);
  }

  resolvePickOptions(id: string, result: PickOptionsResult): void {
    const pending = this.pendingRequests.get(id);
    if (!pending) {
      logWarn('[Daemon] No pending pick-options request', {
        requestId: id,
      });
      return;
    }

    PickOptionsRequestHandler.assertValidResult(pending, result);

    this.pendingRequests.delete(id);
    this.emitStoreChanged([pending.sessionId]);
    this.emit(
      'pickOptionsResolved',
      id,
      result,
      PickOptionsRequestHandler.buildResolutionContext(pending, true)
    );
  }

  clearPickOptions(id: string, options?: { emitResolved?: boolean }): void {
    const pending = this.pendingRequests.get(id);
    if (!pending) {
      logWarn('[Daemon] No pending pick-options request to clear', {
        requestId: id,
      });
      return;
    }

    this.pendingRequests.delete(id);
    this.emitStoreChanged([pending.sessionId]);
    if (options?.emitResolved !== false) {
      this.emit(
        'pickOptionsResolved',
        id,
        undefined,
        PickOptionsRequestHandler.buildResolutionContext(pending, false)
      );
    }
  }

  clearSessionPickOptionsRequests(sessionId: string): void {
    this.clearSessionRequests(sessionId, true);
  }

  /**
   * Replaces a session's local pickers with the snapshot `restore` rebuilds,
   * publishing a single store change so a still-pending picker never
   * disappears and reappears between the clear and the restore.
   * `keepRequestIds` names pickers the worker issued live after the snapshot
   * was captured; they are pending whatever that snapshot says.
   */
  async reconcileSessionPickOptionsRequests(
    sessionId: string,
    restore: () => Promise<void>,
    keepRequestIds: ReadonlySet<string>
  ): Promise<void> {
    await this.batchStoreChanges(sessionId, async () => {
      this.clearSessionRequests(sessionId, false, keepRequestIds);
      await restore();
    });
  }

  /**
   * Throws when `result` does not fit the pending request (unknown rows, or
   * several rows for a single-select picker). Callers that forward the result
   * elsewhere should check before sending so a bad selection never leaves
   * the client. Returns the request it was checked against.
   */
  assertValidPickOptionsResult(
    id: string,
    result: PickOptionsResult
  ): PendingPickOptionsRequest {
    const pending = this.pendingRequests.get(id);
    if (!pending) {
      throw new MetaError('No pending pick-options request found with ID', {
        requestId: id,
      });
    }
    PickOptionsRequestHandler.assertValidResult(pending, result);
    return pending;
  }

  cancelPickOptions(id: string): void {
    this.resolvePickOptions(id, { cancelled: true, selectedIds: [] });
  }

  getPendingPickOptionsRequests(): PendingPickOptionsRequest[] {
    return Array.from(this.pendingRequests.values());
  }

  getPendingPickOptionsRequestsForSession(
    sessionId: string
  ): PendingPickOptionsRequest[] {
    return this.getPendingPickOptionsRequests().filter(
      (request) => request.sessionId === sessionId
    );
  }

  getPendingPickOptionsRequest(
    id: string
  ): PendingPickOptionsRequest | undefined {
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
    for (const request of this.getPendingPickOptionsRequestsForSession(
      sessionId
    )) {
      if (!keepRequestIds?.has(request.requestId)) {
        this.clearPickOptions(request.requestId, { emitResolved });
      }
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
          this.emit('pickOptionsStoreChanged', sessionId);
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
        this.emit('pickOptionsStoreChanged', sessionId);
      }
    }
  }

  private static assertValidResult(
    pending: PendingPickOptionsRequest,
    result: PickOptionsResult
  ): void {
    // A refresh carries the selection so far, which the tool feeds back as the
    // next request's preselection, so it is validated like a confirmation.
    // Only a cancel has nothing to check.
    if (result.cancelled === true) {
      return;
    }
    const known = new Set(pending.rows.map((row) => row.id));
    const unknown = result.selectedIds.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new MetaError('Selection references unknown picker rows', {
        requestId: pending.requestId,
        unknown,
      });
    }
    if (!pending.multi && result.selectedIds.length > 1) {
      throw new MetaError('Single-select picker returned several rows', {
        requestId: pending.requestId,
        count: result.selectedIds.length,
      });
    }
  }
}
