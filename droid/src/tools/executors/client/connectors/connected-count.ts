/**
 * Startup presence of connected connectors for the Header. The connector list
 * lives behind the network, but the Header must resolve synchronously on its
 * first paint, so the count shown at startup is the one persisted by the
 * previous launch's background refresh (stale-while-revalidate).
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

import { logWarn } from '@factory/logging';
import { nullOnTransientRefreshFailure } from '@factory/runtime/auth';
import { getFactoryHome } from '@factory/runtime/cli/home';
import { isMissingFileError } from '@factory/runtime/json-store';
import { getFactoryDirName } from '@factory/utils/environment/factory-dir-name';

import { getConnectorBackendScope, getConnectorCredential } from '@/api/config';
import { ConnectorToolsResponseError } from '@/tools/executors/client/connectors/errors';
import { readBoundedRegularFileSync } from '@/utils/boundedFileRead';

const CONNECTED_CONNECTORS_CACHE_VERSION = 2;
const CONNECTED_CONNECTORS_CACHE_FILE = 'cache/connected-connectors.json';
const CONNECTED_CONNECTORS_CACHE_MAX_BYTES = 4 * 1024;

const ConnectedConnectorsCacheSchema = z.object({
  version: z.literal(CONNECTED_CONNECTORS_CACHE_VERSION),
  connectorScope: z.string(),
  count: z.number().int().nonnegative(),
});

function getConnectedConnectorsCachePath(): string {
  return path.join(
    getFactoryHome(),
    getFactoryDirName(),
    CONNECTED_CONNECTORS_CACHE_FILE
  );
}

/**
 * Connected connector count persisted by the last refresh, or null when it is
 * unknown (cold cache, unreadable file, or a cache written for another
 * connector backend or dev key).
 */
export function getConnectedConnectorsCountSync(): number | null {
  const cachePath = getConnectedConnectorsCachePath();
  try {
    const { content } = readBoundedRegularFileSync(
      cachePath,
      CONNECTED_CONNECTORS_CACHE_MAX_BYTES
    );
    if (content === undefined) return null;
    const parsed = ConnectedConnectorsCacheSchema.safeParse(
      JSON.parse(content)
    );
    if (
      !parsed.success ||
      parsed.data.connectorScope !== getConnectorBackendScope()
    ) {
      return null;
    }
    return parsed.data.count;
  } catch (error) {
    if (!isMissingFileError(error, cachePath)) {
      logWarn('[Connectors] Failed to read connected connectors cache', {
        cause: error,
      });
    }
    return null;
  }
}

/**
 * Persists the connected connector count for the next launch's Header, under
 * the {@link getConnectorBackendScope} its list request was sent for.
 */
export function persistConnectedConnectorsCount(
  count: number,
  connectorScope: string
): void {
  const cachePath = getConnectedConnectorsCachePath();
  try {
    const { content } = readBoundedRegularFileSync(
      cachePath,
      CONNECTED_CONNECTORS_CACHE_MAX_BYTES
    );
    if (content !== undefined) {
      const parsed = ConnectedConnectorsCacheSchema.safeParse(
        JSON.parse(content)
      );
      if (
        parsed.success &&
        parsed.data.connectorScope === connectorScope &&
        parsed.data.count === count
      ) {
        return;
      }
    }
  } catch {
    // Missing or malformed: fall through and rewrite it.
  }

  const payload = JSON.stringify({
    version: CONNECTED_CONNECTORS_CACHE_VERSION,
    connectorScope,
    count,
  });
  // Unique per write: worker threads share the pid and can write in the
  // same millisecond.
  const tempPath = `${cachePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tempPath, payload, { mode: 0o600 });
    fs.renameSync(tempPath, cachePath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // The temp file was never created or is already gone.
    }
    logWarn('[Connectors] Failed to persist connected connectors cache', {
      cause: error,
    });
  }
}

/**
 * Refreshes the persisted count from the connector list. Sends no request
 * without a connector credential, or while the login cannot be read; a
 * refresh that fails keeps the saved count, and only a reply this client
 * could not read is logged.
 */
export async function refreshConnectedConnectorsCount(): Promise<void> {
  const credential = await getConnectorCredential().catch(
    nullOnTransientRefreshFailure
  );
  if (credential === null) return;
  // Loaded here, not statically: HeaderFrame imports this module in the
  // early-shell graph, and the connector client must not be pulled in before
  // the first paint.
  const { fetchConnectorList } =
    await import('@/tools/executors/client/connectors/client');
  const connectorScope = getConnectorBackendScope();
  try {
    const connectors = await fetchConnectorList();
    persistConnectedConnectorsCount(
      connectors.filter((connector) => connector.isConnected).length,
      connectorScope
    );
  } catch (error) {
    if (
      error instanceof ConnectorToolsResponseError ||
      error instanceof SyntaxError
    ) {
      logWarn('[Connectors] Failed to refresh connected connectors count', {
        errorMessage: error.message,
      });
    }
  }
}
