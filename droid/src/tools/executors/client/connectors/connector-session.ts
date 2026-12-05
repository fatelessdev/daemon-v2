import { getAgentRuntimeScope } from '@/runtime/agent/AgentRuntimeScope';

/**
 * Ambient session id used for connector lookups and calls by unscoped agents
 * (TUI, direct exec). Mirrored here by {@link SessionService} when the current
 * session changes so the connectors tree can read it without importing the
 * service (which itself imports the connector reminder, so a direct import
 * would form a cycle).
 */
let currentSessionId: string | null = null;

/**
 * A hosted session's identity already lives on its agent runtime scope, so a
 * scoped writer is ignored: letting it through would leak one hosted session's
 * id to every unscoped caller in the shared daemon process.
 */
export function setConnectorAmbientSessionId(sessionId: string | null): void {
  if (getAgentRuntimeScope()) {
    return;
  }
  currentSessionId = sessionId;
}

/**
 * Resolve the session id used for connector-related lookups. An explicit
 * request id wins. Inside an agent runtime scope the scope's own session is
 * authoritative: hosted agents share one process, so the ambient id may belong
 * to another session, and a scope that has no session yet stays unattributed
 * rather than borrowing one. Unscoped callers fall back to the ambient
 * session, whose `null` (no current session) is normalized to `undefined`.
 */
export function resolveConnectorSessionId(
  sessionId?: string | null
): string | undefined {
  if (sessionId != null) {
    return sessionId;
  }
  const scope = getAgentRuntimeScope();
  return scope ? scope.sessionId : (currentSessionId ?? undefined);
}
