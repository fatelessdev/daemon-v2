import { getAgentRuntimeScope } from '@/runtime/agent/AgentRuntimeScope';

let currentSessionId: string | null = null;

export function getCustomerTelemetrySessionId(): string | null {
  const scope = getAgentRuntimeScope();
  return scope ? (scope.sessionId ?? null) : currentSessionId;
}

export function setCustomerTelemetrySessionId(sessionId: string | null): void {
  const scope = getAgentRuntimeScope();
  if (scope) {
    scope.setSessionId(sessionId);
    return;
  }
  currentSessionId = sessionId;
}
