import { SESSION_TAG_READ_ONLY } from '@factory/common/session';
import { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import {
  hasAutomationSessionTag,
  hasBtwForkSessionTag,
  hasRemoteDelegationsSessionTag,
} from '@factory/utils/session';

import { isSideChatTurn } from '@/agent/turnContext';
import { getSessionService } from '@/services/SessionService';

import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

export function hasReadOnlySessionTag(
  tags: readonly SessionTag[] | undefined
): boolean {
  return tags?.some((tag) => tag.name === SESSION_TAG_READ_ONLY) ?? false;
}

/**
 * Whether the session is a hidden /btw side-chat fork. Side chats share the
 * main session's request prefix byte for byte (same tools, same autonomy text)
 * for prompt-cache reuse, so their read-only boundary is enforced only at tool
 * execution time. Without `tags`, the open turn's captured flag or the
 * current session's tags count, so a tag dropped mid-turn cannot loosen the
 * boundary; callers that captured a session's tags at launch pass them
 * explicitly.
 */
export function isSideChatSession(tags?: readonly SessionTag[]): boolean {
  if (tags !== undefined) {
    return hasBtwForkSessionTag(tags);
  }
  return isSideChatTurn(getSessionService().getCurrentSessionTags());
}

export function isReadOnlySession(): boolean {
  return hasReadOnlySessionTag(
    getSessionService().getCurrentSessionTags() ?? []
  );
}

/**
 * {@link shouldAutoRejectPermissionRequest} for a session state captured
 * earlier, such as a durable Script's snapshot of the session that started it.
 */
export function shouldAutoRejectPermissionRequestFor(state: {
  autoRejectPermissionRequests: boolean;
  decompSessionType: DecompSessionType | undefined;
  tags: readonly SessionTag[];
}): boolean {
  if (state.autoRejectPermissionRequests) {
    return true;
  }
  if (state.decompSessionType === DecompSessionType.Worker) {
    return true;
  }
  const { tags } = state;
  return (
    isSideChatSession(tags) ||
    hasReadOnlySessionTag(tags) ||
    hasAutomationSessionTag(tags) ||
    hasRemoteDelegationsSessionTag(tags)
  );
}

/**
 * The single predicate for "this permission prompt must be cancelled instead
 * of forwarded." Read-only sessions always cancel prompts so parent approval
 * cannot bypass their policy. Other sessions cancel when they have no reachable
 * approver: they are flagged to auto-reject (`autoRejectPermissionRequests()`:
 * previews, `droid exec` subagents, automations, etc.), are a mission worker,
 * a remote delegation, or an automation session. A /btw side chat cancels too,
 * by its captured turn flag, so clearing its tags (read-only included) mid-turn
 * cannot let a prompt through.
 * Approver-backed sessions without the read-only tag return false and forward
 * their prompts to the connected parent/user.
 *
 * Autonomy-independent on purpose: the prompt is always cancelled here (never
 * left to hang against a missing approver). For ordinary delegated sessions,
 * `ToolExecutor` pairs the cancellation with a nudge at High so the session
 * keeps going, while below High the turn simply ends.
 *
 * Read-only cancellations are paired with a nudge at both Low and Off so the
 * session can recover while preserving its autonomy ceiling.
 *
 * Reads the session service on every call so the result reflects the session's
 * current flag/tags rather than a stale snapshot.
 */
export function shouldAutoRejectPermissionRequest(): boolean {
  const sessionService = getSessionService();
  return (
    isSideChatSession() ||
    shouldAutoRejectPermissionRequestFor({
      autoRejectPermissionRequests:
        sessionService.autoRejectPermissionRequests(),
      decompSessionType: sessionService.getDecompSessionType(),
      tags: sessionService.getCurrentSessionTags() ?? [],
    })
  );
}
