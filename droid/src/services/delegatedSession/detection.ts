import { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import {
  hasAutomationSessionTag,
  hasRemoteDelegationsSessionTag,
  hasSoftwareFactoryWorkerSessionTag,
} from '@factory/utils/session';

import { READ_ONLY_SESSION_TAG } from '@/services/delegatedSession/constants';
import { getSessionService } from '@/services/SessionService';

import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

export function hasReadOnlySessionTag(
  tags: readonly SessionTag[] | undefined
): boolean {
  return tags?.some((tag) => tag.name === READ_ONLY_SESSION_TAG) ?? false;
}

export function isReadOnlySession(): boolean {
  return hasReadOnlySessionTag(
    getSessionService().getCurrentSessionTags() ?? []
  );
}

/**
 * The single predicate for "this permission prompt must be cancelled instead
 * of forwarded." Read-only sessions always cancel prompts so parent approval
 * cannot bypass their policy. Other sessions cancel when they have no reachable
 * approver: they are flagged to auto-reject (`autoRejectPermissionRequests()`:
 * previews, `droid exec` subagents, automations, etc.), are a mission worker,
 * a remote delegation, an automation session, or a headless Software Factory
 * worker.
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
  if (sessionService.autoRejectPermissionRequests()) {
    return true;
  }
  if (sessionService.getDecompSessionType() === DecompSessionType.Worker) {
    return true;
  }
  const tags = sessionService.getCurrentSessionTags() ?? [];
  return (
    hasReadOnlySessionTag(tags) ||
    hasAutomationSessionTag(tags) ||
    hasRemoteDelegationsSessionTag(tags) ||
    hasSoftwareFactoryWorkerSessionTag(tags)
  );
}
