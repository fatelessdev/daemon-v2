import { BackendTargetType } from '@factory/common/api/backend';
import { FactoryRegion } from '@factory/common/shared';
import { logInfo, logWarn } from '@factory/logging';
import {
  fetchWhoami,
  getCachedRegion,
  getCustomerPremOrigin,
  getFreshTokenWithSource,
  resolveCliApiBaseUrl,
} from '@factory/runtime/auth';

import {
  ATTENTION_PUBLISH_AUTH_PAUSE_MS,
  ATTENTION_ROUTE_TTL_MS,
} from './constants';
import {
  resolveActiveOrganizationId,
  resolveAttentionBackendTarget,
} from './utils';

import type { AttentionBackendRoute } from './types';
import type { RuntimeAuthConfig } from '@factory/runtime/auth';

interface RememberedRoute {
  route: AttentionBackendRoute | undefined;
  expiresAt: number;
}

interface AttentionRouteResolverDeps {
  runtimeAuthConfig: RuntimeAuthConfig;
  /** Test seams; production leaves these unset. */
  fetchIdentity?: typeof fetchWhoami;
  now?: () => number;
}

/**
 * Finds the host that serves one organization's inbox. The api client routes
 * every request from the active organization's identity (its region, its
 * Prem host), so an outbox for another organization needs its own answer:
 * the regional backend would refuse a request for an organization pinned
 * elsewhere (451), and a Prem organization is reached on its own host. That
 * answer comes from `whoami` asked in the organization's name, which every
 * regional host serves, and is kept for a while per organization.
 */
export class AttentionRouteResolver {
  private readonly runtimeAuthConfig: RuntimeAuthConfig;

  private readonly fetchIdentity: typeof fetchWhoami;

  private readonly now: () => number;

  private readonly routes = new Map<string, RememberedRoute>();

  private readonly inflight = new Map<
    string,
    Promise<AttentionBackendRoute | undefined>
  >();

  constructor(deps: AttentionRouteResolverDeps) {
    this.runtimeAuthConfig = deps.runtimeAuthConfig;
    this.fetchIdentity = deps.fetchIdentity ?? fetchWhoami;
    this.now = deps.now ?? (() => Date.now());
  }

  /**
   * The route for `organizationId`, or `undefined` while none can be had:
   * no credential to ask with, or the credential is not admitted to that
   * organization. A lookup that never reached the backend throws.
   */
  async resolve(
    organizationId: string
  ): Promise<AttentionBackendRoute | undefined> {
    const config = this.runtimeAuthConfig;
    // A customer deployment serves every organization it holds on its one
    // origin, and the active organization is what the client's own routing
    // already describes; neither needs asking after. Without an identity at
    // all, the client's routing is left to fail (or not) on its own terms.
    const activeOrganizationId = await resolveActiveOrganizationId(config);
    if (
      getCustomerPremOrigin(config) ||
      !activeOrganizationId ||
      activeOrganizationId === organizationId
    ) {
      return { target: await resolveAttentionBackendTarget(config) };
    }
    const remembered = this.routes.get(organizationId);
    if (remembered && remembered.expiresAt > this.now()) {
      return remembered.route;
    }
    let pending = this.inflight.get(organizationId);
    if (!pending) {
      pending = this.lookup(organizationId).finally(() => {
        this.inflight.delete(organizationId);
      });
      this.inflight.set(organizationId, pending);
    }
    return await pending;
  }

  /**
   * Drops what is remembered for an organization after a host refused it,
   * or for every organization when none is named (the credential changed,
   * so what it was and was not admitted to no longer holds).
   */
  forget(organizationId?: string): void {
    if (organizationId === undefined) {
      this.routes.clear();
      return;
    }
    this.routes.delete(organizationId);
  }

  private async lookup(
    organizationId: string
  ): Promise<AttentionBackendRoute | undefined> {
    const config = this.runtimeAuthConfig;
    const credential = await getFreshTokenWithSource(config);
    if (!credential) {
      // Not remembered: credentials may turn up before the next attempt.
      return undefined;
    }
    const result = await this.fetchIdentity({
      baseUrl: resolveCliApiBaseUrl(config, getCachedRegion()),
      credential: credential.token,
      activeOrganizationId: organizationId,
    });
    if (!result.ok) {
      logWarn('[Daemon] Attention route lookup refused for an organization', {
        orgId: organizationId,
        statusCode: result.status,
      });
      this.routes.set(organizationId, {
        route: undefined,
        expiresAt: this.now() + ATTENTION_PUBLISH_AUTH_PAUSE_MS,
      });
      return undefined;
    }
    const { premBaseHostV2, region } = result.data;
    const route: AttentionBackendRoute = premBaseHostV2
      ? { target: BackendTargetType.Prem, baseUrl: premBaseHostV2 }
      : {
          target: BackendTargetType.Global,
          baseUrl: resolveCliApiBaseUrl(config, region ?? FactoryRegion.Global),
        };
    this.routes.set(organizationId, {
      route,
      expiresAt: this.now() + ATTENTION_ROUTE_TTL_MS,
    });
    logInfo('[Daemon] Attention route resolved for an organization', {
      orgId: organizationId,
      host: route.target,
      region: region ?? FactoryRegion.Global,
    });
    return route;
  }
}
