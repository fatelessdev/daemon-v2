import { getAgentProcessHost } from '@/runtime/agent/AgentRuntimeScope';
import type { AgentProcessHost } from '@/runtime/agent/types';
import { CHAT_PREFIX_SNAPSHOT_MAX_AGE_MS } from '@/services/local-signals/constants';
import type { ChatPrefixSnapshot } from '@/services/local-signals/types';

interface StoredChatPrefixSnapshot {
  snapshot: ChatPrefixSnapshot;
  /**
   * Host of the agent that captured the snapshot. Weak so a host that never
   * clears its entry does not pin its whole runtime scope until the TTL sweep.
   */
  capturedBy: WeakRef<AgentProcessHost>;
}

/**
 * One snapshot per session, overwritten every turn. Holds references to the
 * turn's prepared messages/tools; bounded by keeping a single entry per session,
 * evicting entries past the TTL on every capture, and clearing on session end.
 */
const snapshots = new Map<string, StoredChatPrefixSnapshot>();

/**
 * Drop entries already older than the reuse TTL. They can never drive a reuse
 * again (they are dead to {@link getFreshChatPrefixSnapshot}), so sweeping them
 * on each capture caps the store at the sessions active within one TTL window
 * and prevents unbounded growth in the long-lived daemon.
 */
function evictStaleSnapshots(now: number): void {
  for (const [sessionId, { snapshot }] of snapshots) {
    if (now - snapshot.capturedAt > CHAT_PREFIX_SNAPSHOT_MAX_AGE_MS) {
      snapshots.delete(sessionId);
    }
  }
}

/**
 * Capture the prefix a chat turn is about to send so the compaction-trigger
 * classifier can reuse it. Overwrites the session's prior snapshot and evicts
 * any snapshots already past the TTL.
 */
export function setChatPrefixSnapshot(snapshot: ChatPrefixSnapshot): void {
  evictStaleSnapshots(snapshot.capturedAt);
  snapshots.set(snapshot.sessionId, {
    snapshot,
    capturedBy: new WeakRef(getAgentProcessHost()),
  });
}

/**
 * The session's snapshot, or `undefined` when absent or older than `maxAgeMs`.
 * A stale snapshot is left in place (not deleted): the next chat turn overwrites
 * it, and deleting here would race a capture that is refreshing it.
 */
export function getFreshChatPrefixSnapshot(
  sessionId: string,
  maxAgeMs: number = CHAT_PREFIX_SNAPSHOT_MAX_AGE_MS
): ChatPrefixSnapshot | undefined {
  const snapshot = snapshots.get(sessionId)?.snapshot;
  if (!snapshot) return undefined;
  if (Date.now() - snapshot.capturedAt > maxAgeMs) return undefined;
  return snapshot;
}

/** Drop a session's snapshot. Call on session end to release its prefix. */
export function clearChatPrefixSnapshot(sessionId: string): void {
  snapshots.delete(sessionId);
}

/**
 * Drop a session's snapshot only when `host` captured it. A closing host
 * releases its prefix without discarding one that a host reopened on the same
 * session id in this process has already captured.
 */
export function clearChatPrefixSnapshotCapturedBy(
  sessionId: string,
  host: AgentProcessHost
): void {
  if (snapshots.get(sessionId)?.capturedBy.deref() === host) {
    snapshots.delete(sessionId);
  }
}
