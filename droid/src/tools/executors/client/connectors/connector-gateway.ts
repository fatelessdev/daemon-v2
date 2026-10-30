import { getRuntimeAuthConfig } from '@/environment';
import { resolveConnectorSessionId } from '@/tools/executors/client/connectors/connector-session';

/**
 * The unified tool gateway is active everywhere except airgap mode, where
 * cloud connectors are unavailable. Every gateway behavior (registering
 * connector tools into the TUI registry, ConnectApp registration, and the
 * unified catalog reminder) shares this single predicate so availability
 * cannot drift between call sites.
 */
export function isUnifiedToolGatewayActive(): boolean {
  return !getRuntimeAuthConfig().airgapEnabled;
}

// Sessions whose last connector sync could not see the connector catalog at
// all (refetch failed with nothing registered to fall back on): connector
// tools may exist but are invisible for the turn, so the unified catalog
// planner must not read their absence as a removal. Keyed by resolved
// connector session id (undefined when no current session exists).
const unknownConnectivitySessions = new Set<string | undefined>();

/**
 * Upper bound on tracked sessions: a session that ran blind once and is never
 * synced again would otherwise pin its entry forever in a long-lived daemon.
 * Oldest entry evicted first.
 */
const MAX_UNKNOWN_CONNECTIVITY_SESSIONS = 256;

/**
 * Record whether the session's connector portion of the tool catalog is
 * "unknown" (the fetch ran blind) rather than "known empty". Called by the
 * per-turn connector sync in {@link generateToolsFromRegistry}.
 */
export function setConnectorConnectivityUnknown(
  sessionId: string | null | undefined,
  unknown: boolean
): void {
  const connectorSessionId = resolveConnectorSessionId(sessionId);
  if (!unknown) {
    unknownConnectivitySessions.delete(connectorSessionId);
    return;
  }
  if (
    !unknownConnectivitySessions.has(connectorSessionId) &&
    unknownConnectivitySessions.size >= MAX_UNKNOWN_CONNECTIVITY_SESSIONS
  ) {
    const oldest = unknownConnectivitySessions.values().next().value;
    unknownConnectivitySessions.delete(oldest);
  }
  unknownConnectivitySessions.add(connectorSessionId);
}

/**
 * Whether the last connector sync for this session ran blind, i.e. the
 * catalog's connector portion is "unknown", not "known empty".
 */
export function isConnectorConnectivityUnknown(
  sessionId?: string | null
): boolean {
  return unknownConnectivitySessions.has(resolveConnectorSessionId(sessionId));
}
