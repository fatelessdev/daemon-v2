/**
 * Reading and answering the daemon's permission and AskUser prompts. Every
 * TUI surface that answers one goes through these, so each sends the same
 * response the main chat does; pickers answer through the adapter's
 * `respondToPickOptions` directly.
 */
import { type ToolConfirmationInfo } from '@factory/droid-sdk-core/protocol/droid';
import {
  buildSubagentSessionTitle,
  getPermissionToolInputForDisplay,
  resolveSubagentSessionTitle as resolveSubagentSessionTitleShared,
} from '@factory/utils/session';

import type { AskUserCollectedAnswer } from '@/services/askUser/types';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import {
  getTaskInvocationByChildSessionId,
  getUnfinishedTaskInvocationsForParent,
} from '@/services/task-invocations/taskInvocationStore';
import type { BatchToolConfirmationDetails } from '@/types/types';

import type { PendingPermission } from '@factory/daemon-sdk';

type PromptRef = { requestId: string; sessionId: string };

/** The permission's tool uses as the confirmation UI renders them. */
function toToolConfirmationInfos(
  permission: PendingPermission
): ToolConfirmationInfo[] {
  return permission.toolUses.map((tu) => {
    const toolInfo: ToolConfirmationInfo = {
      toolUseId: tu.toolUse.id,
      toolName: tu.toolUse.name,
      toolInput: tu.toolUse.input,
      confirmationType: tu.confirmationType,
      details: tu.details,
    };

    return {
      ...toolInfo,
      toolInput: getPermissionToolInputForDisplay(toolInfo),
    };
  });
}

/**
 * Resolves the relayed subagent permission title from live session state,
 * falling back to durable Task invocation metadata.
 */
function resolveSubagentSessionTitle(
  permission: PendingPermission,
  mainSessionId: string | null
): string | undefined {
  const titleForSession = (sessionId: string): string | undefined => {
    const liveTitle = getTuiDaemonAdapter()
      .getSessionStateManager()
      .getSessionManager(sessionId)
      ?.getStore()
      .getTitle();
    if (liveTitle) return liveTitle;

    const invocation = getTaskInvocationByChildSessionId(sessionId);
    if (!invocation?.subagentType) return undefined;
    return buildSubagentSessionTitle({
      subagentType: invocation.subagentType,
      taskTitle: invocation.description,
    });
  };

  return resolveSubagentSessionTitleShared({
    permissionSessionId: permission.sessionId,
    associatedSessionIds: permission.associatedSessionIds,
    mainSessionId,
    getTitleForSession: titleForSession,
    getActiveForegroundChildSessionId: (parentSessionId) => {
      const activeForeground = getUnfinishedTaskInvocationsForParent(
        parentSessionId
      )
        .filter((invocation) => !invocation.runInBackground)
        .sort((a, b) => a.updatedAt - b.updatedAt);
      return activeForeground[activeForeground.length - 1]?.childSessionId;
    },
  });
}

/**
 * The permission as the confirmation UI takes it: the daemon's tool uses and
 * the options it emitted, which it already filtered by org policy and checks
 * the response against. `send` gets each answer as the response to send,
 * which rejects when it cannot be sent.
 */
export function toDaemonPermissionConfirmation(
  permission: PendingPermission,
  mainSessionId: string | null,
  send: (respond: () => Promise<void>) => void | Promise<void>
): BatchToolConfirmationDetails {
  const subagentSessionTitle = resolveSubagentSessionTitle(
    permission,
    mainSessionId
  );
  return {
    tools: toToolConfirmationInfos(permission),
    options: permission.options,
    ...(subagentSessionTitle !== undefined && { subagentSessionTitle }),
    onConfirm: (outcome, _approvedToolIds, comment, editedSpecContent) =>
      send(() =>
        getTuiDaemonAdapter().respondToPermission({
          permissionId: permission.requestId,
          selectedOption: outcome,
          sessionId: permission.sessionId,
          ...(comment !== undefined && { comment }),
          ...(editedSpecContent !== undefined && { editedSpecContent }),
        })
      ),
  };
}

/**
 * Answers an AskUser request, blocking or a queued set; rejects when the
 * answer cannot be sent.
 */
export function answerDaemonAskUser(
  { requestId, sessionId }: PromptRef,
  answers: AskUserCollectedAnswer[]
): Promise<void> {
  return getTuiDaemonAdapter().respondToAskUser({
    requestId,
    sessionId,
    result: { answers },
  });
}

/**
 * Cancels a blocking AskUser request, as Esc on it does, which stops the
 * agent's turn, or skips a queued set, as Ctrl+X on it does; rejects when
 * the cancel cannot be sent.
 */
export function cancelDaemonAskUser({
  requestId,
  sessionId,
}: PromptRef): Promise<void> {
  return getTuiDaemonAdapter().respondToAskUser({
    requestId,
    sessionId,
    result: { cancelled: true, answers: [] },
  });
}
