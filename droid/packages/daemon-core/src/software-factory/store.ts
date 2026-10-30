/**
 * Daemon-side transport for the Software Factory workstream store: signs
 * requests with the daemon's runtime auth (Bearer token + active org header)
 * and points them at the configured Factory backend.
 */

import { ACTIVE_ORGANIZATION_HEADER } from '@factory/droid-sdk-core/protocol/droid';
import {
  getActiveOrganizationId,
  getAuthToken,
  getCustomerPremOrigin,
} from '@factory/runtime/auth';
import {
  SoftwareFactoryStoreError,
  SoftwareFactoryStoreErrorCode,
  createStoreHandle,
  retryOnceOnClosedSocket,
} from '@factory/software-factory-db';

import type { DaemonSfStoreOptions } from './types';
import type {
  SfStoreFetch,
  SoftwareFactoryStoreHandle,
} from '@factory/software-factory-db';

/**
 * Runtime-auth-signed fetch against the Factory backend. Backs the store
 * handle and the remote-automation cleanup performed on workstream deletion.
 */
export function createDaemonSfStoreFetch(
  options: DaemonSfStoreOptions
): SfStoreFetch {
  return async (endpoint, init) => {
    if (getCustomerPremOrigin(options.runtimeAuthConfig)) {
      throw new SoftwareFactoryStoreError(
        SoftwareFactoryStoreErrorCode.RequestFailed,
        'Hosted Software Factory is unavailable on customer deployments'
      );
    }
    const token = await getAuthToken(options.runtimeAuthConfig);
    if (!token) {
      throw new SoftwareFactoryStoreError(
        SoftwareFactoryStoreErrorCode.NotAuthenticated,
        'Not authenticated with the Factory backend'
      );
    }
    const activeOrganizationId = await getActiveOrganizationId(
      options.runtimeAuthConfig
    );
    return fetch(`${options.apiBaseUrl}${endpoint}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(activeOrganizationId && {
          [ACTIVE_ORGANIZATION_HEADER]: activeOrganizationId,
        }),
        ...init.headers,
      },
    });
  };
}

export function createDaemonSfStoreHandle(
  options: DaemonSfStoreOptions
): SoftwareFactoryStoreHandle {
  return createStoreHandle(createDaemonSfStoreFetch(options));
}

export async function kickTemplateWorkstreamCoordinator(
  options: DaemonSfStoreOptions,
  workstreamId: string
): Promise<void> {
  const fetchFn = createDaemonSfStoreFetch(options);
  // The backend holds one coordinator lease per workstream, so a repeated kick
  // cannot start a second coordinator.
  const response = await retryOnceOnClosedSocket((connection) =>
    fetchFn(
      `/api/v1/software-factory/workstreams/${encodeURIComponent(workstreamId)}/activities/kick`,
      { method: 'POST', ...connection }
    )
  );
  if (!response.ok) {
    throw new SoftwareFactoryStoreError(
      SoftwareFactoryStoreErrorCode.RequestFailed,
      `Failed to start environment workstream coordinator (${response.status})`
    );
  }
}
