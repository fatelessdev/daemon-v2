import { logInfo } from '../../deps';
import { isSameWorker } from './PermissionRequestHandler';

import type { StoredAskUserAction, StoredPermissionAction } from './types';

/**
 * A buffered permission response and the requests it was given or replayed
 * under: the daemon confirms it by resolving one of them.
 */
interface BufferedPermission {
  action: StoredPermissionAction;
  requestIds: Set<string>;
}

/** Whether a response and `workerSessionId`'s tool use can be one prompt. */
function isSamePrompt(
  { action }: BufferedPermission,
  toolUseId: string,
  workerSessionId: string | undefined
): boolean {
  return (
    action.toolUseId === toolUseId &&
    isSameWorker(action.workerSessionId, workerSessionId)
  );
}

/**
 * In-memory buffer for prompt responses made while a session is inactive.
 *
 * Permission responses are keyed by tool use and worker, not by the session
 * that answered. A relayed subagent permission is answered from the parent
 * surface but must be replayed/suppressed when the worker session reloads, and
 * the same answer may need to be re-applied across several reloads (self-resume
 * plus a manual open) before the daemon confirms resolution. A per-session key
 * stranded the answer on one surface and a single consume let the prompt
 * re-surface on a later reload. The tool-use id alone is the key only while a
 * worker is unknown: a fork copies its source's ids, so two workers can ask
 * about one. Ask-user answers remain session-scoped (no relay/fan-out path).
 */
export class PendingUserActionStore {
  // Newest first. One per tool use and worker; an answer whose worker is
  // unknown is the only one for its tool use.
  private permissions: BufferedPermission[] = [];

  private askUsersBySession = new Map<
    string,
    Map<string, StoredAskUserAction>
  >();

  savePermission(action: StoredPermissionAction): void {
    const isReplaced = (stored: BufferedPermission) =>
      isSamePrompt(stored, action.toolUseId, action.workerSessionId);
    this.permissions = [
      {
        action,
        // A second answer to one prompt is confirmed by the first one's
        // requests too.
        requestIds: new Set([
          action.requestId,
          ...this.permissions
            .filter(isReplaced)
            .flatMap((replaced) => [...replaced.requestIds]),
        ]),
      },
      ...this.permissions.filter((stored) => !isReplaced(stored)),
    ];

    logInfo('[Daemon] Stored permission for later replay', {
      sessionId: action.sessionId,
      requestId: action.requestId,
      toolUseId: action.toolUseId,
      selectedOptionLabel: action.selectedOption,
    });
  }

  saveAskUser(action: StoredAskUserAction): void {
    let map = this.askUsersBySession.get(action.sessionId);
    if (!map) {
      map = new Map();
      this.askUsersBySession.set(action.sessionId, map);
    }
    map.set(action.toolCallId, action);

    logInfo('[Daemon] Stored ask-user for later replay', {
      sessionId: action.sessionId,
      requestId: action.requestId,
      toolCallId: action.toolCallId,
    });
  }

  /**
   * Peek the buffered permission response that answers a worker's tool use:
   * the one given to that worker, or the one whose worker is unknown. A
   * request whose worker is unknown is not answered with a known worker's
   * response, which may be its source's or its fork's, so it asks.
   */
  getForToolUse(
    toolUseId: string,
    workerSessionId: string | undefined
  ): StoredPermissionAction | undefined {
    return this.permissions.find(
      ({ action }) =>
        action.toolUseId === toolUseId &&
        (!action.workerSessionId || action.workerSessionId === workerSessionId)
    )?.action;
  }

  getForToolCall(
    sessionId: string,
    toolCallId: string
  ): StoredAskUserAction | undefined {
    return this.askUsersBySession.get(sessionId)?.get(toolCallId);
  }

  /**
   * Remove the buffered permission responses to a worker's tool use and
   * return the newest.
   */
  takeForToolUse(
    toolUseId: string,
    workerSessionId: string | undefined
  ): StoredPermissionAction | undefined {
    const taken = this.permissions.find((stored) =>
      isSamePrompt(stored, toolUseId, workerSessionId)
    );
    this.permissions = this.permissions.filter(
      (stored) => !isSamePrompt(stored, toolUseId, workerSessionId)
    );
    return taken?.action;
  }

  /**
   * Record that `action`, a buffered permission response as `getForToolUse`
   * returned it, goes out under `requestId`.
   */
  notePermissionSentUnder(
    action: StoredPermissionAction,
    requestId: string
  ): void {
    this.permissions
      .find((stored) => stored.action === action)
      ?.requestIds.add(requestId);
  }

  /** Remove the buffered permission response `requestId` confirms. */
  takePermissionSentUnder(requestId: string): void {
    this.permissions = this.permissions.filter(
      ({ requestIds }) => !requestIds.has(requestId)
    );
  }

  takeForToolCall(
    sessionId: string,
    toolCallId: string
  ): StoredAskUserAction | undefined {
    const map = this.askUsersBySession.get(sessionId);
    if (!map) return undefined;
    const action = map.get(toolCallId);
    if (!action) return undefined;
    map.delete(toolCallId);
    if (map.size === 0) this.askUsersBySession.delete(sessionId);
    return action;
  }

  getPermissionsForSession(sessionId: string): StoredPermissionAction[] {
    return this.permissions
      .map(({ action }) => action)
      .filter((action) => action.sessionId === sessionId);
  }

  getAskUsersForSession(sessionId: string): StoredAskUserAction[] {
    const map = this.askUsersBySession.get(sessionId);
    return map ? Array.from(map.values()) : [];
  }

  clearSession(sessionId: string): number {
    const permissions = this.getPermissionsForSession(sessionId);
    this.permissions = this.permissions.filter(
      ({ action }) => action.sessionId !== sessionId
    );
    const askCount = this.askUsersBySession.get(sessionId)?.size ?? 0;
    this.askUsersBySession.delete(sessionId);
    const total = permissions.length + askCount;
    if (total > 0) {
      logInfo('[Daemon] Cleared pending user actions for session', {
        sessionId,
        pendingCount: permissions.length,
        totalQuestions: askCount,
      });
    }
    return total;
  }

  clearAll(): void {
    this.permissions = [];
    this.askUsersBySession.clear();
  }

  destroy(): void {
    this.clearAll();
  }
}
