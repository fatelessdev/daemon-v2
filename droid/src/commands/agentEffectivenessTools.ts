import { AGENT_EFFECTIVENESS_TOOLS } from '@/commands/constants';
import { getSessionService } from '@/services/SessionService';

export function loadAgentEffectivenessToolsForCurrentSession(): void {
  const sessionId = getSessionService().getCurrentSessionId();
  if (!sessionId) {
    return;
  }
  getSessionService().preloadDeferredTools(
    sessionId,
    AGENT_EFFECTIVENESS_TOOLS
  );
}
