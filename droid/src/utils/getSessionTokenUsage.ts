import { logWarn } from '@factory/logging';
import { normalizeSessionTokenUsage as normalizeTokenUsage } from '@factory/utils/session';

import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { getSessionService } from '@/services/SessionService';

import type { TokenUsage } from '@factory/common/session/settings';

/**
 * A droid on another machine keeps its subagent rollup in that machine's
 * session files, and `SessionService` reads only the main chat's, so for any
 * other session only the usage its daemon reports to the store counts;
 * before it reports any, the usage is empty rather than this session's.
 */
function getStoredSessionTokenUsage(sessionId: string): TokenUsage {
  return normalizeTokenUsage(
    getTuiDaemonAdapter()
      .getSessionStateManager()
      .getSessionManager(sessionId)
      ?.getStore()
      .getInclusiveTokenUsage()
  );
}

/**
 * Read token usage from the SSM SessionStore for `targetSessionId`, or else
 * the current session.
 */
export function getSessionTokenUsage(targetSessionId?: string): TokenUsage {
  const sessionService = getSessionService();
  const currentSessionId = sessionService.getCurrentSessionId();
  if (targetSessionId !== undefined && targetSessionId !== currentSessionId) {
    return getStoredSessionTokenUsage(targetSessionId);
  }
  const sessionId = currentSessionId;
  if (sessionId && sessionService.isViewingRemoteSession()) {
    return getStoredSessionTokenUsage(sessionId);
  }
  sessionService.refreshChildInclusiveTokenUsageFromDisk();

  if (!sessionId) {
    return normalizeTokenUsage(sessionService.getInclusiveTokenUsage());
  }

  try {
    const adapter = getTuiDaemonAdapter();
    const ssm = adapter.getSessionStateManager();
    const mgr = ssm.getSessionManager(sessionId);
    if (mgr) {
      const tokenUsage = mgr.getStore().getTokenUsage();
      if (tokenUsage) {
        return normalizeTokenUsage(
          sessionService.getInclusiveTokenUsage(normalizeTokenUsage(tokenUsage))
        );
      }
    }
  } catch (error) {
    logWarn(
      '[getSessionTokenUsage] Failed to get token usage from session store:',
      { error }
    );
  }

  return normalizeTokenUsage(sessionService.getInclusiveTokenUsage());
}
