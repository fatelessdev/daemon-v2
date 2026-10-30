import { FACTORY_API_KEY_PREFIX } from '@factory/common/factoryApiKeys';
import { ACTIVE_ORGANIZATION_HEADER } from '@factory/droid-sdk-core/protocol/droid';
import { MetaError } from '@factory/logging/errors';

import {
  getActiveOrganizationId,
  getAuthedUser,
  verifyToken,
} from '../../../auth/src';

import type {
  CloudPrincipal,
  CloudTransport,
  CloudTransportOptions,
} from './types';
import type { RuntimeAuthConfig } from '../../../auth/src';

/** API keys are org-bound; JWT sessions use the selected organization. */
export async function getCloudPrincipal(
  runtimeAuthConfig: RuntimeAuthConfig
): Promise<CloudPrincipal | undefined> {
  if (runtimeAuthConfig.airgapEnabled) return undefined;
  const user = await getAuthedUser(runtimeAuthConfig);
  if (!user?.orgId) return undefined;
  const orgId = runtimeAuthConfig.apiKey
    ?.trim()
    .startsWith(FACTORY_API_KEY_PREFIX)
    ? user.orgId
    : ((await getActiveOrganizationId(runtimeAuthConfig)) ?? user.orgId);
  return {
    userId: user.userId,
    orgId,
    actorKind: user.principalKind ?? 'human',
    ...('apiKeyIssuer' in user && user.apiKeyIssuer
      ? { issuer: user.apiKeyIssuer }
      : {}),
  };
}

/** Bound non-abortable reads; callers must separately guard every eventual commit. */
export async function waitForCloudOperation<T>(
  operation: T | Promise<T>,
  signal: AbortSignal
): Promise<T> {
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new MetaError('Cloud operation deadline expired'));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** Share credential binding, not consent or publication policy, across cloud features. */
export function bindCloudTransport(
  options: CloudTransportOptions
): CloudTransport {
  const { apiConfig, authority, principal, runtimeAuthConfig, signal } =
    options;
  let requestHeaders: Headers | undefined;
  const assertCanCommit = () => {
    if (signal.aborted) throw new MetaError('Cloud operation deadline expired');
    options.assertCanCommit();
  };
  const readHeaders = async () => {
    assertCanCommit();
    const headers = new Headers(
      await waitForCloudOperation(apiConfig.getHeaders?.(), signal)
    );
    assertCanCommit();
    if (
      requestHeaders &&
      ['Authorization', ACTIVE_ORGANIZATION_HEADER].some(
        (name) => headers.get(name) !== requestHeaders?.get(name)
      )
    )
      throw new MetaError('Cloud request credential changed');
    return headers;
  };
  const getVerifiedHeaders = async () => {
    const headers = await readHeaders();
    const authorization = headers.get('Authorization');
    if (!authorization?.startsWith('Bearer '))
      throw new MetaError('Cloud request credential changed');
    const token = authorization.slice('Bearer '.length);
    const headerOrg = headers.get(ACTIVE_ORGANIZATION_HEADER);
    const user = await waitForCloudOperation(
      verifyToken(token, runtimeAuthConfig, headerOrg ?? undefined),
      signal
    );
    assertCanCommit();
    const isApiKey = token.startsWith(FACTORY_API_KEY_PREFIX);
    const issuer = 'apiKeyIssuer' in user ? user.apiKeyIssuer : undefined;
    const keyAuthority =
      user.authority === 'customer-prem' ? user.origin : user.premBaseHostV2;
    const orgId = isApiKey ? user.orgId : (headerOrg ?? user.orgId);
    if (
      user.userId !== principal.userId ||
      (principal.issuer !== undefined && issuer !== principal.issuer) ||
      orgId !== principal.orgId ||
      (principal.actorKind !== undefined &&
        (user.principalKind ?? 'human') !== principal.actorKind) ||
      (isApiKey &&
        ((headerOrg !== null && headerOrg !== user.orgId) ||
          keyAuthority !== authority))
    )
      throw new MetaError('Cloud request credential changed');
    requestHeaders ??= headers;
    return headers;
  };
  const assertScope = async () => {
    assertCanCommit();
    const host = await waitForCloudOperation(
      apiConfig.getPremBaseUrl?.(),
      signal
    );
    const current = await waitForCloudOperation(
      getCloudPrincipal(runtimeAuthConfig),
      signal
    );
    assertCanCommit();
    if (
      host !== authority ||
      current?.userId !== principal.userId ||
      current.orgId !== principal.orgId ||
      (principal.issuer !== undefined && current.issuer !== principal.issuer) ||
      (principal.actorKind !== undefined &&
        current.actorKind !== principal.actorKind)
    )
      throw new MetaError('Cloud operation scope changed');
    await waitForCloudOperation(options.assertAllowed(), signal);
    if (requestHeaders) await readHeaders();
    assertCanCommit();
  };
  return {
    requestConfig: {
      ...apiConfig,
      baseUrl: authority,
      getBaseUrl: async () => authority,
      getPremBaseUrl: async () => {
        await assertScope();
        return authority;
      },
      getHeaders: async () => {
        const headers = await getVerifiedHeaders();
        await assertScope();
        return Object.fromEntries(headers.entries());
      },
    },
    assertCurrent: async () => {
      if (requestHeaders) await getVerifiedHeaders();
      await assertScope();
    },
  };
}
