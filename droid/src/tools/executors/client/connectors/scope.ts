/**
 * The authenticated scope a connector catalog is keyed by, read from the
 * stored login, and the startup check that a scope's request hold is honored
 * before the bootstrap lists its catalog.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';

import { Metric, Metrics } from '@factory/logging';
import { getActiveOrganizationId } from '@factory/runtime/auth';
import { getFactoryHome } from '@factory/runtime/cli/home';
import { getFactoryDirName } from '@factory/utils/environment/factory-dir-name';

import {
  formAuthHeaders,
  getConnectorBackendScope,
  getConnectorCredential,
  getConnectorDevApiKey,
} from '@/api/config';
import { getRuntimeAuthConfig } from '@/environment';
import {
  hasRunningConnectorCatalogRequestHold,
  readConnectorCatalogRequestHold,
} from '@/tools/executors/client/connectors/connector-catalog-owner';
import { CONNECTOR_CATALOG_CACHE_DIRECTORY } from '@/tools/executors/client/connectors/constants';
import { ConnectorCatalogRequestHeldError } from '@/tools/executors/client/connectors/errors';
import type {
  ConnectorScopeInputs,
  ConnectorToolsScopeReading,
} from '@/tools/executors/client/connectors/types';

/** Where every scope's catalog snapshot and request hold are kept. */
export function connectorCatalogCacheDirectory(): string {
  return path.join(
    getFactoryHome(),
    getFactoryDirName(),
    CONNECTOR_CATALOG_CACHE_DIRECTORY
  );
}

function readOwnConnectorScopeInputs(): ConnectorScopeInputs {
  return {
    devApiKey: getConnectorDevApiKey(),
    backend: getConnectorBackendScope(),
  };
}

function sameConnectorScopeInputs(
  a: ConnectorScopeInputs,
  b: ConnectorScopeInputs
): boolean {
  return a.devApiKey === b.devApiKey && a.backend === b.backend;
}

/**
 * Identity the backend resolves a catalog request for, and the headers such a
 * request bears. The credential is read as one record, token and the user it
 * names, and the organization beside it, so the key, the bearer, and the
 * organization header never describe different principals. The connector
 * backend scope leads the key because each backend holds its own
 * connections. Every session shares the caller-identity catalog. A read that
 * observes no credential (no signed-in login
 * and no active connector dev key) yields null: no scope, so no catalog
 * request; so does a read that fails. A credential naming no user, a dev key
 * or an unidentified login, keys on a digest of its token in place of the
 * user id: the backend then answers for whichever credential it is given, so
 * two such credentials must not share one owner, snapshot, or reply fence.
 * `inputs` names what an owner's requests are formed from; without it, this
 * caller's own are read, under the gate as it stands once the credential is
 * read: a flags load landing at startup or a late SessionStart hook may move
 * the gate meanwhile, and the credential of the backend it stood on before
 * belongs to another scope than the one standing now.
 */
export async function readConnectorToolsScope(
  inputs?: ConnectorScopeInputs
): Promise<ConnectorToolsScopeReading | null> {
  try {
    const runtimeAuthConfig = getRuntimeAuthConfig();
    const read = inputs ?? readOwnConnectorScopeInputs();
    const [credential, activeOrganizationId] = await Promise.all([
      getConnectorCredential(read),
      getActiveOrganizationId(runtimeAuthConfig),
    ]);
    if (inputs === undefined) {
      const standing = readOwnConnectorScopeInputs();
      if (!sameConnectorScopeInputs(read, standing)) {
        return await readConnectorToolsScope(standing);
      }
    }
    if (credential === null) {
      return null;
    }
    const {
      token: { token: bearer },
      user,
    } = credential;
    const { devApiKey, backend } = read;
    const principal = {
      userId: user?.userId ?? '',
      orgId: activeOrganizationId ?? user?.orgId,
    };
    const key = [
      backend,
      user?.userId || createHash('sha256').update(bearer).digest('hex'),
      principal.orgId ?? '',
    ];
    return {
      identity: {
        key: key.join(':'),
        devApiKey,
        backend,
        principal,
      },
      // The dev key, not the signed-in user, owns the dev connections, so a
      // request to the dev backend names no organization.
      headers: formAuthHeaders({
        token: bearer,
        activeOrganizationId: devApiKey ? null : activeOrganizationId,
      }),
    };
  } catch {
    return null;
  }
}

/**
 * Rejects, without a request, while a 429 or 503 recorded for the stored
 * login's scope (by this or another process) still holds catalog requests,
 * so a startup root does not list the catalog its own owner is told to leave
 * alone.
 */
export async function refuseHeldConnectorCatalogRequest(): Promise<void> {
  const directory = connectorCatalogCacheDirectory();
  // The stored login's user is read through the identity the bootstrap is
  // verifying, so only a running hold, of any scope, waits for that answer.
  if (!(await hasRunningConnectorCatalogRequestHold(directory))) return;
  // The bootstrap lists with the stored login on the configured backend even
  // while the connector dev override routes owners elsewhere, so its hold is
  // that scope's.
  const scope = await readConnectorToolsScope({
    devApiKey: undefined,
    backend: getRuntimeAuthConfig().apiBaseUrl,
  });
  if (scope === null) return;
  const hold = await readConnectorCatalogRequestHold(
    directory,
    scope.identity.key
  );
  if (hold === null) return;
  Metrics.addToCounter(Metric.CONNECTOR_CATALOG_REQUEST_SKIPPED_COUNT, 1, {
    operation: 'list',
    reason: hold.reason,
  });
  throw new ConnectorCatalogRequestHeldError();
}
