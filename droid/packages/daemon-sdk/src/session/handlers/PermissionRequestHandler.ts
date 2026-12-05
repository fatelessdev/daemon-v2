import { EventEmitter } from 'eventemitter3';

import { ToolConfirmationOutcome } from '@factory/droid-sdk-core/protocol/droid';

import { logInfo, getPermissionToolInputForDisplay } from '../../deps';
import { MetaError } from '../../errors';

import type {
  PendingPermission,
  PermissionRequestHandlerEvents as PermissionRequestEvents,
  PromptIntakeContext,
  PromptResolutionContext,
} from './types';
import type { DaemonRequestPermission } from '@factory/droid-sdk-core/protocol/daemon';
import type { MessageAuthor } from '@factory/droid-sdk-core/protocol/sessionV2';

// PendingPermission is exported from ./types, consumers should import from there

function normalizeAssociatedSessionIds(
  sessionId: string,
  associatedSessionIds: readonly string[] | undefined
): string[] {
  return Array.from(new Set([sessionId, ...(associatedSessionIds ?? [])]));
}

/**
 * The session whose agent asked, for a request that arrived under
 * `sessionId`. A request that names no other session is that session's own.
 * A parent's relay names its worker in `workerSessionId`; one that passed a
 * runner or daemon older than that field carries none, and its worker is
 * unknown.
 */
export function requestWorkerSessionId(
  sessionId: string,
  params: Pick<
    DaemonRequestPermission['params'],
    'associatedSessionIds' | 'workerSessionId'
  >
): string | undefined {
  return (
    params.workerSessionId ??
    (params.associatedSessionIds?.some((id) => id !== sessionId)
      ? undefined
      : sessionId)
  );
}

/**
 * Whether two askers about one tool use are one worker. The tool-use id does
 * not say, because a fork copies its source's ids: both workers can ask about
 * the same one. A session id names a worker wherever two are compared. When
 * either is unknown the tool-use id is all there is to go by, for a pending
 * request and for a buffered answer alike.
 */
export function isSameWorker(
  a: string | undefined,
  b: string | undefined
): boolean {
  return !a || !b || a === b;
}

/**
 * PermissionRequestHandler manages incoming permission requests from the server
 * and tracks pending permissions awaiting user response
 */
export class PermissionRequestHandler extends EventEmitter<PermissionRequestEvents> {
  private pendingPermissions = new Map<string, PendingPermission>();

  // How many of this client's sends of an answer are in flight or reached
  // the daemon, by permission id. A record replay replaces the pending
  // object and a session load can drop it, so the count lives beside both.
  private permissionAnswerHolds = new Map<string, number>();

  // Permissions this client answered that a session load dropped before
  // their worker reported the answer. That report no longer finds them
  // pending, and is still a person's decision.
  private droppedAnsweredPermissions = new Map<string, PendingPermission>();

  private storeChangeBatches = new Map<
    string,
    { depth: number; dirty: boolean }
  >();

  private statistics = {
    total: 0,
    approved: 0,
    denied: 0,
    timedOut: 0,
  };

  /**
   * Handle an incoming permission request
   */
  private static buildResolutionContext(
    pending: PendingPermission,
    isDecision: boolean,
    decidedAtMs?: number
  ): PromptResolutionContext {
    return {
      sessionId: pending.sessionId,
      associatedSessionIds: pending.associatedSessionIds,
      ...(pending.machineId ? { machineId: pending.machineId } : {}),
      ...(isDecision && {
        decidedToolUseIds: pending.toolUses.map(({ toolUse }) => toolUse.id),
        ...(decidedAtMs !== undefined && { decidedAtMs }),
      }),
    };
  }

  handlePermissionRequest(
    request: DaemonRequestPermission,
    id: string,
    sessionId: string,
    context?: PromptIntakeContext
  ): void {
    logInfo('[Daemon] Handling permission request', {
      requestId: id,
      sessionId,
      count: request.params.toolUses.length,
      options: request.params.options,
    });

    const { options } = request.params;
    const toolUses = request.params.toolUses.map((tool) => ({
      ...tool,
      toolUse: {
        ...tool.toolUse,
        input: getPermissionToolInputForDisplay({
          confirmationType: tool.confirmationType,
          details: tool.details,
          toolInput: tool.toolUse.input,
        }),
      },
    }));
    const requestAssociatedSessionIds = normalizeAssociatedSessionIds(
      sessionId,
      [
        ...(request.params.associatedSessionIds ?? []),
        ...(context?.associatedSessionIds ?? []),
      ]
    );
    const existingPermission = this.pendingPermissions.get(id);
    const machineId = context?.machineId ?? existingPermission?.machineId;
    const workerSessionId = requestWorkerSessionId(sessionId, request.params);
    const inheritedSessionIds: string[] = [];
    if (!existingPermission) {
      // One tool use can reach this store under two request ids: the worker's
      // own and a parent exec's relay of it (the only request whose own
      // associatedSessionIds name another session). The worker's is canonical
      // whichever arrives first: a relay only widens its surfaces, and a worker
      // request replacing its relay inherits them. Any other reissue replaces
      // the stale prompt. Another worker's request is another prompt and is
      // left alone. Scoped to the owning machine, since the shared store
      // could otherwise emit-resolve an unrelated machine's prompt.
      const incomingToolUseIds = new Set(
        toolUses.map((toolUse) => toolUse.toolUse.id)
      );
      const samePrompt = [...this.pendingPermissions.entries()].filter(
        ([, pending]) =>
          !(
            pending.machineId &&
            machineId &&
            pending.machineId !== machineId
          ) &&
          pending.toolUses.some((toolUse) =>
            incomingToolUseIds.has(toolUse.toolUse.id)
          ) &&
          isSameWorker(pending.workerSessionId, workerSessionId)
      );
      // A relay whose worker is unknown can name two workers' requests. The
      // one added last is the one that stood alone before workers were told
      // apart.
      const relayed = samePrompt
        .filter(
          ([, pending]) =>
            pending.sessionId !== sessionId &&
            request.params.associatedSessionIds?.includes(pending.sessionId)
        )
        .at(-1);
      if (relayed) {
        this.associateSessions(relayed[0], requestAssociatedSessionIds);
        return;
      }
      for (const [pendingId, pending] of samePrompt) {
        inheritedSessionIds.push(...pending.associatedSessionIds);
        this.clearPermission(pendingId, { emitResolved: true });
      }
    }

    const pendingPermission: PendingPermission = {
      requestId: id,
      sessionId,
      ...(workerSessionId ? { workerSessionId } : {}),
      associatedSessionIds:
        existingPermission?.associatedSessionIds ??
        normalizeAssociatedSessionIds(sessionId, [
          ...requestAssociatedSessionIds,
          ...inheritedSessionIds,
        ]),
      toolUses,
      options,
      timestamp: Date.now(),
      ...(context?.isRestored ? { isRestored: true } : {}),
      ...(machineId ? { machineId } : {}),
    };

    if (existingPermission) {
      this.pendingPermissions.set(id, pendingPermission);
      logInfo('[Daemon] Duplicate permission request replay', {
        requestId: id,
        sessionId,
      });
      if (!this.associateSessions(id, requestAssociatedSessionIds)) {
        this.emitStoreChanged(pendingPermission.associatedSessionIds);
      }
      return;
    }

    // Store the pending permission
    this.pendingPermissions.set(id, pendingPermission);
    // A load that restores a prompt this client answered keeps it answered:
    // its holds stay.
    this.droppedAnsweredPermissions.delete(id);
    this.emitStoreChanged(pendingPermission.associatedSessionIds);
    this.statistics.total++;

    logInfo('[Daemon] Stored pending permission', {
      requestId: id,
      count: this.pendingPermissions.size,
    });

    // Emit event for UI handling (timeout is handled by daemon)
    logInfo('[Daemon] Emitting permissionRequested event', {
      requestId: id,
    });
    this.emit('permissionRequested', pendingPermission);
  }

  /**
   * Widen a pending permission's surfaces and re-announce it when one is new.
   * Surfaces only grow: every caller derives a subset of the sessions that
   * may answer the prompt, so a later, better-informed derivation can only
   * add to an earlier one. Returns whether anything was added. An answered
   * prompt is no new prompt for any surface, so it is left as it is.
   */
  associateSessions(id: string, sessionIds: readonly string[]): boolean {
    const pending = this.pendingPermissions.get(id);
    if (!pending || this.permissionAnswerHolds.has(id)) {
      return false;
    }
    const associatedSessionIds = normalizeAssociatedSessionIds(
      pending.sessionId,
      [...pending.associatedSessionIds, ...sessionIds]
    );
    if (associatedSessionIds.length === pending.associatedSessionIds.length) {
      return false;
    }
    const widened: PendingPermission = { ...pending, associatedSessionIds };
    this.pendingPermissions.set(id, widened);
    this.emitStoreChanged(associatedSessionIds);
    this.emit('permissionRequested', widened);
    return true;
  }

  /**
   * Hold a pending permission as answered by this client for one send of its
   * answer, and return whether it was pending to hold. The permission stays
   * answered until its worker resolves it, or until every send that held it
   * gave its hold back with `unmarkPermissionAnswered` because it never
   * reached the daemon.
   */
  markPermissionAnswered(id: string): boolean {
    if (!this.pendingPermissions.has(id)) return false;
    this.permissionAnswerHolds.set(
      id,
      (this.permissionAnswerHolds.get(id) ?? 0) + 1
    );
    return true;
  }

  /** Give back one send's hold; another send's hold keeps the answer. */
  unmarkPermissionAnswered(id: string): void {
    const holds = (this.permissionAnswerHolds.get(id) ?? 0) - 1;
    if (holds > 0) {
      this.permissionAnswerHolds.set(id, holds);
      return;
    }
    this.permissionAnswerHolds.delete(id);
    this.droppedAnsweredPermissions.delete(id);
  }

  /**
   * Drops the answers kept for permissions a session load dropped, for those
   * `isForgotten` picks: their workers will not report them.
   */
  forgetDroppedAnswers(
    isForgotten: (permission: PendingPermission) => boolean
  ): void {
    for (const [id, permission] of this.droppedAnsweredPermissions) {
      if (isForgotten(permission)) {
        this.droppedAnsweredPermissions.delete(id);
        this.permissionAnswerHolds.delete(id);
      }
    }
  }

  /**
   * Whether a worker's report about `id` has a permission to settle: one
   * still pending, or one this client answered before a session load dropped
   * it.
   */
  awaitsWorkerReport(id: string): boolean {
    return (
      this.pendingPermissions.has(id) || this.droppedAnsweredPermissions.has(id)
    );
  }

  /**
   * Resolve a permission request with the user's choice, or, with
   * `reportedByWorker`, with the outcome its worker reported. `respondedBy`
   * is the person the daemon names as having answered, when it names one.
   * `answeredAtMs` is when the person chose, for a choice made on an earlier
   * request for the same tool call and replayed on this one.
   */
  resolvePermission(
    id: string,
    option: ToolConfirmationOutcome,
    options?: {
      reportedByWorker?: boolean;
      respondedBy?: MessageAuthor;
      answeredAtMs?: number;
    }
  ): void {
    const dropped = options?.reportedByWorker
      ? this.droppedAnsweredPermissions.get(id)
      : undefined;
    const pending = this.pendingPermissions.get(id) ?? dropped;
    if (!pending) {
      throw new MetaError('No pending permission found', { requestId: id });
    }
    // A worker reports a prompt it withdrew as cancelled, exactly as it
    // reports a denial, so a reported cancel is a person's decision only
    // when this client sent it or the daemon names who did.
    const isDecision =
      options?.reportedByWorker !== true ||
      option !== ToolConfirmationOutcome.Cancel ||
      options.respondedBy !== undefined ||
      dropped !== undefined ||
      this.permissionAnswerHolds.has(id);

    // Validate that the option is one of the allowed options
    const isValidOption = pending.options.some((opt) => opt.value === option);
    if (!isValidOption) {
      const allowedOptions = pending.options.map((opt) => opt.value);
      throw new MetaError(
        `Invalid permission option: ${option}. Allowed: ${allowedOptions.join(', ')}`,
        {
          requestId: id,
        }
      );
    }

    // Clean up
    this.pendingPermissions.delete(id);
    this.permissionAnswerHolds.delete(id);
    this.droppedAnsweredPermissions.delete(id);
    this.emitStoreChanged(pending.associatedSessionIds);

    // Update statistics
    if (option !== ToolConfirmationOutcome.Cancel) {
      this.statistics.approved++;
    } else {
      this.statistics.denied++;
    }

    // Emit resolution event
    this.emit(
      'permissionResolved',
      id,
      option,
      PermissionRequestHandler.buildResolutionContext(
        pending,
        isDecision,
        options?.answeredAtMs
      )
    );
  }

  /**
   * Clear a specific permission without an outcome. With `keepAnswer`, an
   * answer this client sent for it still counts when its worker reports it.
   */
  clearPermission(
    id: string,
    options?: { emitResolved?: boolean; keepAnswer?: boolean }
  ): void {
    const pending = this.pendingPermissions.get(id);
    if (!pending) {
      if (options?.emitResolved) {
        this.emit('permissionResolved', id, undefined, undefined);
      }
      return;
    }
    this.pendingPermissions.delete(id);
    if (this.permissionAnswerHolds.has(id)) {
      if (options?.keepAnswer) {
        this.droppedAnsweredPermissions.set(id, pending);
      } else {
        this.permissionAnswerHolds.delete(id);
      }
    }
    this.emitStoreChanged(pending.associatedSessionIds);
    if (options?.emitResolved) {
      this.emit(
        'permissionResolved',
        id,
        undefined,
        PermissionRequestHandler.buildResolutionContext(pending, false)
      );
    }
  }

  /**
   * Clear all pending permissions for a specific session.
   *
   * With `preserveRelayed`, permissions surfaced on multiple sessions (a
   * relayed subagent permission whose `associatedSessionIds` extend beyond this
   * session) are kept. loadSession uses this so reloading the parent doesn't
   * wipe a child's still-pending prompt that the daemon's parent-session load
   * never returns.
   *
   * `keepRequestIds` names prompts the worker issued live after the caller's
   * snapshot was captured; they are pending whatever that snapshot says.
   *
   * `keepAnswers` is `clearPermission`'s `keepAnswer` for each permission
   * cleared. Without it, the session's answers kept by an earlier clear go
   * too.
   */
  clearSessionPermissions(
    sessionId: string,
    options?: {
      emitResolved?: boolean;
      preserveRelayed?: boolean;
      keepRequestIds?: ReadonlySet<string>;
      keepAnswers?: boolean;
    }
  ): void {
    if (!options?.keepAnswers) {
      this.forgetDroppedAnswers(
        (permission) => permission.sessionId === sessionId
      );
    }
    const permissionsToRemove: string[] = [];

    // Find all permissions for this session
    for (const [id, permission] of this.pendingPermissions.entries()) {
      if (
        permission.sessionId !== sessionId ||
        options?.keepRequestIds?.has(id)
      ) {
        continue;
      }
      if (
        options?.preserveRelayed &&
        permission.associatedSessionIds.some(
          (associatedId) => associatedId !== sessionId
        )
      ) {
        continue;
      }
      permissionsToRemove.push(id);
    }

    // Clear them
    for (const id of permissionsToRemove) {
      this.clearPermission(id, {
        emitResolved: options?.emitResolved,
        keepAnswer: options?.keepAnswers,
      });
    }

    logInfo('[Daemon] Cleared permissions for session', {
      sessionId,
      count: permissionsToRemove.length,
    });
  }

  async reconcileSessionPermissions(
    sessionId: string,
    restore: () => Promise<void>,
    keepRequestIds: ReadonlySet<string>
  ): Promise<void> {
    await this.batchStoreChanges(sessionId, async () => {
      this.clearSessionPermissions(sessionId, {
        preserveRelayed: true,
        keepRequestIds,
        keepAnswers: true,
      });
      await restore();
    });
  }

  /**
   * Clear all pending permissions
   */
  clearAllPermissions(): void {
    this.droppedAnsweredPermissions.clear();
    this.permissionAnswerHolds.clear();
    if (this.pendingPermissions.size === 0) {
      return;
    }
    const affectedSessionIds = Array.from(
      this.pendingPermissions.values(),
      (permission) => permission.associatedSessionIds
    ).flat();
    this.pendingPermissions.clear();
    this.emitStoreChanged(affectedSessionIds);
  }

  /**
   * Get all pending permissions
   */
  getPendingPermissions(): PendingPermission[] {
    return Array.from(this.pendingPermissions.values());
  }

  getPendingPermissionsForSession(sessionId: string): PendingPermission[] {
    return this.getPendingPermissions().filter((permission) =>
      permission.associatedSessionIds.includes(sessionId)
    );
  }

  /**
   * Get a specific pending permission
   */
  getPendingPermission(id: string): PendingPermission | undefined {
    return this.pendingPermissions.get(id);
  }

  /**
   * Check if there are any pending permissions
   */
  hasPendingPermissions(): boolean {
    return this.pendingPermissions.size > 0;
  }

  /**
   * Destroy and clean up
   */
  destroy(): void {
    this.clearAllPermissions();
    this.removeAllListeners();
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
          this.emit('permissionStoreChanged', sessionId);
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
        this.emit('permissionStoreChanged', sessionId);
      }
    }
  }
}
