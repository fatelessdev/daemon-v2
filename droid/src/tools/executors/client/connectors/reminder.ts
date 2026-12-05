import { logInfo } from '@factory/logging';
import { getAuthedUser } from '@factory/runtime/auth';

import { getRuntimeAuthConfig } from '@/environment';
import { resolveConnectorSessionId } from '@/tools/executors/client/connectors/connector-session';
import {
  closeConnectorToolsSelection,
  fenceConnectorCatalogResolution,
} from '@/tools/executors/client/connectors/connector-tools-selection';
import { CONNECTOR_CATALOG_PREWARM_SETTLED_MESSAGE } from '@/tools/executors/client/connectors/constants';
import {
  ConnectorCatalogCacheStatus,
  HostedConnectorCatalogSkipReason,
} from '@/tools/executors/client/connectors/enums';
import type { HostedConnectorCatalogPreparation } from '@/tools/executors/client/connectors/types';

import type { ListConnectorToolsResponse } from '@factory/common/api/connectors';
import type { InitialLoad } from '@factory/utils/api';

/**
 * Session creation and load: start the session's catalog resolution, or join
 * the one in flight, so the first turn finds it in memory. Returns as soon
 * as the answer publishes (the eager turn context waits on it), and records
 * the settlement once the live catalog has landed, failure included: for a
 * disk-ahead answer that is the resolution it ran ahead of, not the
 * snapshot, so the record is the session-side counterpart of the daemon
 * preparation's outcome line.
 */
export async function prewarmConnectorToolsCache(): Promise<void> {
  if (getRuntimeAuthConfig().airgapEnabled) {
    return;
  }
  const sessionId = resolveConnectorSessionId();
  const recordSettled = (
    outcome: ConnectorCatalogCacheStatus | 'failed'
  ): void => {
    logInfo(CONNECTOR_CATALOG_PREWARM_SETTLED_MESSAGE, { sessionId, outcome });
  };
  const resolve = fenceConnectorCatalogResolution();
  let answer: Awaited<ReturnType<typeof resolve>>;
  try {
    answer = await resolve();
  } catch (error) {
    recordSettled('failed');
    throw error;
  }
  if (answer.settles === undefined) {
    recordSettled(answer.cacheStatus);
    return;
  }
  void answer.settles.then(
    (live) => recordSettled(live.cacheStatus),
    () => recordSettled('failed')
  );
}

/**
 * Daemon startup: resolve the caller-identity catalog once so the first
 * hosted turn finds it in memory. Runs unattributed, so it keys exactly as
 * ordinary hosted sessions do. Aborting `signal` (daemon shutdown) retires every
 * owner for good: no catalog request starts or publishes afterwards, whether
 * from this caller or from a hosted session still draining. `initial` is the
 * catalog answer the startup bootstrap already requested for this identity
 * from the configured backend; it is claimed only by an owner keyed to the
 * principal it was answered for, and never by one the connector dev override
 * keys. The identity read here is the one the catalog is keyed on: for an API
 * key, the user this epoch's live /whoami confirmed, never a persisted seed, so
 * the preparation waits for that answer and is skipped as unauthenticated when
 * the backend did not give one. A ConnectApp seed or invalidation that lands
 * while the identity is read supersedes this preparation: it then publishes
 * nothing and claims no offer.
 */
export async function prepareHostedConnectorToolsCache({
  signal,
  initial,
}: {
  signal: AbortSignal;
  initial?: InitialLoad<ListConnectorToolsResponse>;
}): Promise<HostedConnectorCatalogPreparation> {
  const runtimeAuthConfig = getRuntimeAuthConfig();
  if (runtimeAuthConfig.airgapEnabled) {
    return { skipped: HostedConnectorCatalogSkipReason.Airgap };
  }
  if (signal.aborted) {
    closeConnectorToolsSelection();
    return { skipped: HostedConnectorCatalogSkipReason.Cancelled };
  }
  signal.addEventListener('abort', () => closeConnectorToolsSelection(), {
    once: true,
  });
  const resolve = fenceConnectorCatalogResolution();
  const user = await getAuthedUser(runtimeAuthConfig);
  if (!user) {
    return { skipped: HostedConnectorCatalogSkipReason.Unauthenticated };
  }
  if (signal.aborted) {
    return { skipped: HostedConnectorCatalogSkipReason.Cancelled };
  }
  const { cacheStatus } = await resolve(initial);
  return signal.aborted
    ? { skipped: HostedConnectorCatalogSkipReason.Cancelled }
    : { cacheStatus };
}
