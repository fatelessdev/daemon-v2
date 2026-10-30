import path from 'path';

import { getFactoryDirName } from '@factory/utils/environment';

import { HostIdentityService } from './HostIdentityService';
import { getFactoryHome } from '../../cli/src';

import type { HostIdentityAuthContext } from './types';
import type { ResolvedHostIdentity } from '@factory/droid-sdk-core/protocol/host';

type AuthedUserForHostIdentity = {
  userId: string;
  orgId?: string;
};

type GetAuthedUserForHostIdentity =
  () => Promise<AuthedUserForHostIdentity | null>;

type HostIdentityForFactoryDirParams = {
  factoryHome: string;
  factoryDirName: string;
  createService?: (factoryDir: string) => {
    getHostIdentity(
      authContext?: HostIdentityAuthContext
    ): Promise<ResolvedHostIdentity>;
  };
};

type ResolveHostIdentityRegistrationParams = HostIdentityForFactoryDirParams & {
  getAuthedUser: GetAuthedUserForHostIdentity;
};

let hostIdentityService: HostIdentityService | null = null;

function resolveFactoryConfigDir(
  factoryHome: string,
  factoryDirName: string,
  joinPath: (...paths: string[]) => string = path.join
): string {
  return joinPath(factoryHome, factoryDirName);
}

/** Resolves the default Factory config directory for this process. */
export function resolveDefaultFactoryConfigDir(): string {
  return resolveFactoryConfigDir(getFactoryHome(), getFactoryDirName());
}

/**
 * Returns the process-wide host identity service for the current Factory config
 * directory. The service owns all local host identity persistence details,
 * including `host.json`, legacy `computer.json` compatibility, auth-scoped
 * registration validation, and host config locking.
 */
export function getHostIdentityService(): HostIdentityService {
  hostIdentityService ??= new HostIdentityService({
    factoryDir: resolveDefaultFactoryConfigDir(),
  });
  return hostIdentityService;
}

/**
 * Builds the auth context registration is validated against, or undefined
 * when no authenticated principal with an org is available.
 */
export async function getHostIdentityAuthContext(
  getAuthedUser: GetAuthedUserForHostIdentity
): Promise<HostIdentityAuthContext | undefined> {
  const user = await getAuthedUser();
  if (!user?.orgId) return undefined;
  return { userId: user.userId, firestoreOrgId: user.orgId };
}

/**
 * Resolves the stable local host identity (hostId) with no auth context.
 * Pick this for local-only startup paths that never have an authenticated
 * principal; use `resolveHostIdentityRegistrationForFactoryDir` when the
 * caller needs the auth-scoped computerRegistration.
 */
export async function initializeLocalHostIdentityForFactoryDir({
  factoryHome,
  factoryDirName,
  createService = (factoryDir) => new HostIdentityService({ factoryDir }),
}: HostIdentityForFactoryDirParams): Promise<ResolvedHostIdentity> {
  const factoryDir = resolveFactoryConfigDir(factoryHome, factoryDirName);
  return await createService(factoryDir).getHostIdentity();
}

/**
 * Resolves the host identity against the current principal's auth context,
 * surfacing the auth-scoped computerRegistration (computerId) when the
 * principal is registered. When no principal with an org is available, the
 * identity comes back without registration fields — same shape as the local
 * initializer. Pick this over `initializeLocalHostIdentityForFactoryDir`
 * when telemetry or relay setup needs the computerId.
 */
export async function resolveHostIdentityRegistrationForFactoryDir({
  factoryHome,
  factoryDirName,
  getAuthedUser,
  createService = (factoryDir) => new HostIdentityService({ factoryDir }),
}: ResolveHostIdentityRegistrationParams): Promise<ResolvedHostIdentity> {
  const factoryDir = resolveFactoryConfigDir(factoryHome, factoryDirName);
  const authContext = await getHostIdentityAuthContext(getAuthedUser);

  return await createService(factoryDir).getHostIdentity(authContext);
}
