import { EventEmitter } from 'eventemitter3';

import { ToolConfirmationOutcome } from '@factory/droid-sdk-core/protocol/droid';
import { logInfo } from '../../deps';
import { MetaError } from '../../deps';
import { getPermissionToolInputForDisplay } from '../../deps';

import type {
  PendingPermission,
  PermissionRequestHandlerEvents as PermissionRequestEvents,
  PromptIntakeContext,
  PromptResolutionContext,
} from './types';
import type { DaemonRequestPermission } from '@factory/droid-sdk-core/protocol/daemon';

// PendingPermission is exported from ./types, consumers should import from there

function normalizeAssociatedSessionIds(
  sessionId: string,
  associatedSessionIds: readonly string[] | undefined
): string[] {
  return Array.from(new Set([sessionId, ...(associatedSessionIds ?? [])]));
}

/**
 * PermissionRequestHandler manages incoming permission requests from the server
 * and tracks pending permissions awaiting user response
 */
export class PermissionRequestHandler extends EventEmitter<PermissionRequestEvents> {
  private pendingPermissions = new Map<string, PendingPermission>();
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
    pending: PendingPermission
  ): PromptResolutionContext {
    return {
      sessionId: pending.sessionId,
      associatedSessionIds: pending.associatedSessionIds,
      ...(pending.machineId ? { machineId: pending.machineId } : {}),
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
      request.params.associatedSessionIds
    );
    const existingPermission = this.pendingPermissions.get(id);
    const machineId = context?.machineId ?? existingPermission?.machineId;

    const pendingPermission: PendingPermission = {
      requestId: id,
      sessionId,
      associatedSessionIds:
        existingPermission?.associatedSessionIds ?? requestAssociatedSessionIds,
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

    // Supersede-sweep: a fresh request for a tool use replaces any stale
    // pending prompt for the same tool use (e.g. a subagent permission first
    // forwarded under the parent session, then reissued under the worker
    // session with a new requestId). Scoped to the owning machine — the store
    // is shared across machines, so an unscoped sweep could emit-resolve an
    // unrelated machine's prompt on a toolUseId collision.
    const incomingToolUseIds = new Set(
      toolUses.map((toolUse) => toolUse.toolUse.id)
    );
    for (const [pendingId, pending] of this.pendingPermissions.entries()) {
      if (pending.machineId && machineId && pending.machineId !== machineId) {
        continue;
      }
      if (
        pending.toolUses.some((toolUse) =>
          incomingToolUseIds.has(toolUse.toolUse.id)
        )
      ) {
        this.clearPermission(pendingId, { emitResolved: true });
      }
    }

    // Store the pending permission
    this.pendingPermissions.set(id, pendingPermission);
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
   * add to an earlier one. Returns whether anything was added.
   */
  associateSessions(id: string, sessionIds: readonly string[]): boolean {
    const pending = this.pendingPermissions.get(id);
    if (!pending) {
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
   * Resolve a permission request with user's choice
   */
  resolvePermission(id: string, option: ToolConfirmationOutcome): void {
    const pending = this.pendingPermissions.get(id);
    if (!pending) {
      throw new MetaError('No pending permission found', { requestId: id });
    }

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
      PermissionRequestHandler.buildResolutionContext(pending)
    );
  }

  /**
   * Clear a specific permission without an outcome.
   */
  clearPermission(id: string, options?: { emitResolved?: boolean }): void {
    const pending = this.pendingPermissions.get(id);
    if (!pending) {
      if (options?.emitResolved) {
        this.emit('permissionResolved', id, undefined, undefined);
      }
      return;
    }
    this.pendingPermissions.delete(id);
    this.emitStoreChanged(pending.associatedSessionIds);
    if (options?.emitResolved) {
      this.emit(
        'permissionResolved',
        id,
        undefined,
        PermissionRequestHandler.buildResolutionContext(pending)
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
   */
  clearSessionPermissions(
    sessionId: string,
    options?: {
      emitResolved?: boolean;
      preserveRelayed?: boolean;
    }
  ): void {
    const permissionsToRemove: string[] = [];

    // Find all permissions for this session
    for (const [id, permission] of this.pendingPermissions.entries()) {
      if (permission.sessionId !== sessionId) {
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
      });
    }

    logInfo('[Daemon] Cleared permissions for session', {
      sessionId,
      count: permissionsToRemove.length,
    });
  }

  async reconcileSessionPermissions(
    sessionId: string,
    restore: () => Promise<void>
  ): Promise<void> {
    await this.batchStoreChanges(sessionId, async () => {
      this.clearSessionPermissions(sessionId, { preserveRelayed: true });
      await restore();
    });
  }

  /**
   * Clear all pending permissions
   */
  clearAllPermissions(): void {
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
