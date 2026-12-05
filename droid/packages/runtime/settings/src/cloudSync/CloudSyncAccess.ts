import * as fs from 'node:fs';

import { FACTORY_API_KEY_PREFIX } from '@factory/common/factoryApiKeys';
import { ACTIVE_ORGANIZATION_HEADER } from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors';

import {
  getActiveOrganizationId,
  getAuthedUser,
  verifyToken,
} from '../../../auth/src';

import type { RuntimeAuthConfig } from '../../../auth/src';
import type { SettingsManager } from '../SettingsManager';
import type {
  CloudPrincipal,
  CloudTransport,
  CloudTransportOptions,
  LocalConsentInputs,
  SettingsInputRules,
} from './types';
import type { FactoryApiConfig } from '@factory/utils/api';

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

/**
 * Pins the local settings inputs a cloud feature's consent resolves from:
 * every general-settings file `localSettingsInputPaths` names, the device
 * file and missing overrides included, and tracks their changes while consent
 * is collected; it does not reload org policy. Watchers can lag those files,
 * so a consent read is checked against their file identity instead. Without
 * `rules`, inputs are only change-tracked, as the resolver tolerates them:
 * one that cannot be inspected is logged and contributes its error code to
 * the fingerprint instead of failing.
 */
export function pinLocalConsentInputs(
  manager: SettingsManager,
  rules?: SettingsInputRules
): LocalConsentInputs {
  let files: string[] | undefined;
  const inspect = (file: string, followed: boolean): fs.Stats | string => {
    try {
      return followed ? fs.statSync(file) : fs.lstatSync(file);
    } catch (error) {
      const code = getErrorCode(error);
      if (code === 'ENOENT') return 'missing';
      if (rules) throw rules.unavailable();
      logWarn('Failed to inspect a settings input', { path: file, error });
      return code ?? 'unreadable';
    }
  };
  const stamp = (stats: fs.Stats) => [
    stats.dev,
    stats.ino,
    stats.size,
    stats.mtimeMs,
    stats.ctimeMs,
  ];
  const identity = (file: string) => {
    const entry = inspect(file, false);
    if (typeof entry === 'string') return entry;
    rules?.admit(file, entry, false);
    if (!entry.isSymbolicLink()) return stamp(entry);
    const target = inspect(file, true);
    if (typeof target === 'string') return target;
    rules?.admit(file, target, true);
    return [stamp(entry), stamp(target)];
  };
  const fingerprint = () => {
    files ??= [...new Set(manager.localSettingsInputPaths())].sort();
    return JSON.stringify(files.map((file) => [file, identity(file)]));
  };
  return {
    fingerprint,
    observe: async (signal, admitted) => {
      const inputs = fingerprint();
      const raw = await waitForCloudOperation(
        manager.readUserSettingsJsonRaw(),
        signal
      );
      if (inputs !== admitted) manager.invalidateResolvedCache();
      const resolved = await waitForCloudOperation(
        manager.getResolvedSettings(),
        signal
      );
      return { inputs, raw, resolved };
    },
  };
}

/** Share credential binding, not consent or publication policy, across cloud features. */
export function bindCloudTransport(
  options: CloudTransportOptions
): CloudTransport {
  const {
    apiConfig,
    authority,
    principal,
    runtimeAuthConfig,
    signal,
    operationIdentity,
  } = options;
  let requestHeaders: Headers | undefined;
  let verification: { headers: Headers; pending: Promise<void> } | undefined;
  const sameCredential = (left: Headers, right: Headers) =>
    ['Authorization', ACTIVE_ORGANIZATION_HEADER].every(
      (name) => left.get(name) === right.get(name)
    );
  const assertCanCommit = () => {
    if (signal.aborted) throw new MetaError('Cloud operation deadline expired');
    options.assertCanCommit();
  };
  const scopeChanged = (message: string): never => {
    operationIdentity?.invalidate();
    throw new MetaError(message);
  };
  const readHeaders = async () => {
    assertCanCommit();
    const headers = new Headers(
      await waitForCloudOperation(apiConfig.getHeaders?.(), signal)
    );
    assertCanCommit();
    const previous = verification?.headers ?? requestHeaders;
    if (previous && !sameCredential(previous, headers)) {
      const before = previous.get('Authorization');
      const after = headers.get('Authorization');
      if (
        !operationIdentity ||
        previous.get(ACTIVE_ORGANIZATION_HEADER) !==
          headers.get(ACTIVE_ORGANIZATION_HEADER) ||
        !before?.startsWith('Bearer ') ||
        !after?.startsWith('Bearer ') ||
        before.slice(7).startsWith(FACTORY_API_KEY_PREFIX) ||
        after.slice(7).startsWith(FACTORY_API_KEY_PREFIX)
      )
        scopeChanged('Cloud request credential changed');
    }
    return headers;
  };
  const verifyHeaders = async (headers: Headers): Promise<void> => {
    const authorization = headers.get('Authorization');
    if (!authorization?.startsWith('Bearer '))
      return scopeChanged('Cloud request credential changed');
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
      scopeChanged('Cloud request credential changed');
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
      scopeChanged('Cloud operation scope changed');
    await waitForCloudOperation(options.assertAllowed(), signal);
    if (requestHeaders) await readHeaders();
    assertCanCommit();
  };
  const requestConfig = (
    getHeaders: () => Promise<Record<string, string>>
  ): FactoryApiConfig => ({
    ...apiConfig,
    baseUrl: authority,
    getBaseUrl: async () => authority,
    getPremBaseUrl: async () => {
      await assertScope();
      return authority;
    },
    getHeaders,
  });
  const getCurrentHeaders = async (): Promise<Record<string, string>> => {
    for (;;) {
      const headers = await readHeaders();
      let admittedHeaders = headers;
      let selected = verification;
      if (operationIdentity) {
        if (!verification || !sameCredential(verification.headers, headers)) {
          verification = {
            headers,
            pending: (async () => {
              try {
                await verifyHeaders(headers);
              } catch (error) {
                operationIdentity.invalidate(error);
                throw error;
              }
              await assertScope();
              // Policy uses the verified headers directly, not this admission
              // path. Rotation during its response is detected before returning.
              await waitForCloudOperation(
                operationIdentity.admit(
                  requestConfig(async () => {
                    await assertScope();
                    return Object.fromEntries(headers.entries());
                  })
                ),
                signal
              );
            })(),
          };
        }
        selected = verification;
        await selected.pending;
        if (selected !== verification) continue;
        requestHeaders = selected.headers;
        admittedHeaders = selected.headers;
      } else {
        await verifyHeaders(headers);
        requestHeaders ??= headers;
      }
      await assertScope();
      if (
        sameCredential(headers, await readHeaders()) &&
        (!operationIdentity || selected === verification)
      ) {
        assertCanCommit();
        return Object.fromEntries(admittedHeaders.entries());
      }
    }
  };
  return {
    requestConfig: requestConfig(getCurrentHeaders),
    assertCurrent: async () => {
      if (requestHeaders || operationIdentity) await getCurrentHeaders();
      else await assertScope();
    },
  };
}
