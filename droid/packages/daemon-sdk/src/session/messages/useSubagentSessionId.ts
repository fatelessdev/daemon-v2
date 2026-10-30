import { useMemo, useRef, useSyncExternalStore } from 'react';

import type { SubagentInvocationSummary } from '@factory/droid-sdk-core/protocol/droid';

import { SessionStateEvent } from '../state/enums';

import type { MultiSessionStateManager } from '../state/MultiSessionStateManager';

interface UseSubagentSessionIdParams {
  ssm: MultiSessionStateManager | null;
  parentSessionId: string | null | undefined;
  toolUseId: string | null | undefined;
}

const EMPTY_MAPS: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map();

function areMapsEqual(
  first: ReadonlyMap<string, string>,
  second: ReadonlyMap<string, string>
): boolean {
  if (first === second) return true;
  if (first.size !== second.size) return false;
  for (const [key, value] of first) {
    if (second.get(key) !== value) return false;
  }
  return true;
}

function areNestedMapsEqual(
  first: ReadonlyMap<string, ReadonlyMap<string, string>>,
  second: ReadonlyMap<string, ReadonlyMap<string, string>>
): boolean {
  if (first === second) return true;
  if (first.size !== second.size) return false;
  for (const [key, value] of first) {
    const other = second.get(key);
    if (!other || !areMapsEqual(value, other)) return false;
  }
  return true;
}

function createSubscribe(ssm: MultiSessionStateManager | null) {
  return (onStoreChange: () => void): (() => void) => {
    if (!ssm) return () => {};
    // The `toolUseId -> childSessionId` mapping is derived from each child
    // session's calling metadata, which is established when the session is
    // registered (`SessionRegistered`) and when its calling ids are set
    // (`SessionMetadataUpdated`), neither of which implies a load-state
    // transition. Subscribe to those alongside `LoadStateChanged` so the
    // snapshot cannot get stuck with a missing or stale mapping.
    return ssm.subscribeToSessionEvents(
      [
        SessionStateEvent.SessionRegistered,
        SessionStateEvent.SessionMetadataUpdated,
        SessionStateEvent.LoadStateChanged,
      ],
      () => onStoreChange()
    );
  };
}

function createGetSnapshot(
  ssm: MultiSessionStateManager | null,
  parentSessionId: string | null | undefined,
  toolUseId: string | null | undefined
) {
  return (): string | undefined => {
    if (!ssm || !parentSessionId || !toolUseId) return undefined;
    return ssm.findSubagentSessionId({ parentSessionId, toolUseId });
  };
}

/**
 * Reactively resolve the child (subagent) session id spawned by a parent Task
 * tool call, using the calling metadata recorded on each registered child
 * session in the `MultiSessionStateManager`.
 *
 * This is the shared, SSM-backed primary resolver for both the CLI and the
 * web/desktop frontends. It only knows sessions registered in the manager, so
 * callers should fall back to platform-specific sources (the CLI invocation
 * store, or backend session listings) for sessions that have not been loaded.
 */
export function useSubagentSessionId({
  ssm,
  parentSessionId,
  toolUseId,
}: UseSubagentSessionIdParams): string | undefined {
  const subscribe = useMemo(() => createSubscribe(ssm), [ssm]);
  const getSnapshot = useMemo(
    () => createGetSnapshot(ssm, parentSessionId, toolUseId),
    [ssm, parentSessionId, toolUseId]
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Subscribe to the latest lifecycle summary for one registered subagent. */
export function useSubagentInvocationSummary({
  ssm,
  childSessionId,
}: {
  ssm: MultiSessionStateManager | null;
  childSessionId: string | null | undefined;
}): SubagentInvocationSummary | undefined {
  const subscribe = useMemo(
    () => (onStoreChange: () => void) => {
      if (!ssm || !childSessionId) return () => {};
      return ssm.subscribeToSessionEvent(
        SessionStateEvent.SubagentInvocationSummaryUpdated,
        ({ sessionId }) => {
          if (sessionId === childSessionId) onStoreChange();
        }
      );
    },
    [ssm, childSessionId]
  );
  const getSnapshot = useMemo(
    () => () =>
      ssm && childSessionId
        ? ssm.getSubagentInvocationSummary(childSessionId)
        : undefined,
    [ssm, childSessionId]
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Reactively resolve parent-scoped child-session maps for every registered
 * subagent session.
 */
export function useSubagentSessionIdMaps(
  ssm: MultiSessionStateManager | null
): ReadonlyMap<string, ReadonlyMap<string, string>> {
  const cacheRef =
    useRef<ReadonlyMap<string, ReadonlyMap<string, string>>>(EMPTY_MAPS);
  const subscribe = useMemo(() => createSubscribe(ssm), [ssm]);
  const getSnapshot = useMemo(
    () => () => {
      if (!ssm) return EMPTY_MAPS;
      const next = ssm.getSubagentSessionIdsByParent();
      if (areNestedMapsEqual(cacheRef.current, next)) {
        return cacheRef.current;
      }
      cacheRef.current = next;
      return next;
    },
    [ssm]
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
