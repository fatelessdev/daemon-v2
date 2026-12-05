import { BackendRoute } from '@factory/common/api/backend';
import {
  MCP_OAUTH_VAULT_REFRESH_WINDOW_MS,
  McpOAuthVaultConnectionStatus,
  McpOAuthVaultTokenResponseSchema,
} from '@factory/common/api/mcp-oauth-vault';
import { logInfo } from '@factory/logging';
import { isPremOutageHttpStatus } from '@factory/utils/api';
import { assertNever } from '@factory/utils/errors';

import { BackendClient, readRequestIdentity } from '@/api/BackendClient';
import { getRuntimeAuthConfig } from '@/environment';
import {
  MCP_VAULT_ANSWER_TTL_MS,
  MCP_VAULT_CONNECT_IN_ACCOUNT_MESSAGE,
  MCP_VAULT_CONNECT_IN_ACCOUNT_REASON,
  MCP_VAULT_GUIDANCE_MESSAGES,
  MCP_VAULT_GUIDANCE_REASONS,
  MCP_VAULT_NOT_SERVED_MESSAGE,
  MCP_VAULT_NOT_SERVED_REASON,
  MCP_VAULT_OUTAGE_BACKOFF_BASE_MS,
  MCP_VAULT_OUTAGE_BACKOFF_MAX_MS,
  MCP_VAULT_TOKEN_FETCH_TIMEOUT_MS,
  MCP_VAULT_UNKNOWN_EXPIRY_MS,
} from '@/services/mcp/credentials/constants';
import { McpVaultCacheState } from '@/services/mcp/credentials/enums';
import type {
  McpVaultGuidanceState,
  McpVaultLease,
  McpVaultPrincipal,
  McpVaultServer,
  McpVaultSource,
  McpVaultTokenTransport,
} from '@/services/mcp/credentials/types';
import { McpOAuthGuidanceError } from '@/services/mcp/oauth/core/errors';

import type { McpOAuthVaultTokenRequest } from '@factory/common/api/mcp-oauth-vault';

interface RefusedGrant {
  grantId: string;
  grantVersion: number;
}

function refusedGrantOf(lease: McpVaultLease): RefusedGrant | undefined {
  return typeof lease.grantId === 'string' &&
    typeof lease.grantVersion === 'number'
    ? { grantId: lease.grantId, grantVersion: lease.grantVersion }
    : undefined;
}

/** Every answer stands until `askAgainAt`, in Unix milliseconds. */
type CacheEntry =
  | {
      state: McpVaultCacheState.Holding;
      token: Omit<McpVaultLease, 'afterRefusal'> & { accessToken: string };
      /** The token is never used at or after this time. */
      expiresAt: number;
      askAgainAt: number;
      /** Prem failures in a row since this token came. */
      outages: number;
    }
  | {
      state: McpVaultCacheState.Local;
      askAgainAt: number;
      /** Prem failures in a row; absent when Prem answered. */
      outages?: number;
      /** Prem refused the vault itself to the member, not just a grant. */
      refusedVault?: true;
    }
  | {
      state: McpVaultCacheState.Reconnect;
      askAgainAt: number;
      /**
       * The grant version the server refused right after a re-fetch. Prem
       * giving it back again means no reconnect yet, so it is not sent.
       */
      refusedGrant?: RefusedGrant;
    }
  | {
      state: McpVaultCacheState.Unavailable;
      askAgainAt: number;
      outages: number;
      /** Carried from the Reconnect entry that this outage replaced. */
      refusedGrant?: RefusedGrant;
      /**
       * The grant version the server refused before a re-fetch that failed.
       * Each request reports it to Prem again, and none sends it.
       */
      staleGrant?: RefusedGrant;
    };

/** Per server name, then per exact server URL. */
type ServerMap<T> = Map<string, Map<string, T>>;

function readFrom<T>(
  map: ServerMap<T>,
  { serverName, serverUrl }: McpVaultServer
): T | undefined {
  return map.get(serverName)?.get(serverUrl);
}

function writeTo<T>(
  map: ServerMap<T>,
  { serverName, serverUrl }: McpVaultServer,
  value: T
): void {
  const urls = map.get(serverName) ?? new Map<string, T>();
  urls.set(serverUrl, value);
  map.set(serverName, urls);
}

function deleteFrom<T>(
  map: ServerMap<T>,
  { serverName, serverUrl }: McpVaultServer
): void {
  map.get(serverName)?.delete(serverUrl);
}

/**
 * Ends a request to a server only the member's account can sign in to:
 * a sign-in on this device would not be the account's.
 */
export function connectInAccountGuidance(
  serverName: string
): McpOAuthGuidanceError {
  return new McpOAuthGuidanceError(MCP_VAULT_CONNECT_IN_ACCOUNT_MESSAGE, {
    name: serverName,
    reason: MCP_VAULT_CONNECT_IN_ACCOUNT_REASON,
    errorMessage: MCP_VAULT_CONNECT_IN_ACCOUNT_MESSAGE,
  });
}

function retryAfterMs(response: Response, now: number): number | undefined {
  const value = response.headers.get('retry-after')?.trim();
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/**
 * Gets MCP access tokens from the Prem vault and holds them in memory only,
 * for the signed-in principal, per catalog server name and exact server URL.
 * "No grant" falls through to local sign-in; a grant that needs a new
 * connection ends the request with guidance, and so does an outage for a
 * server whose grant Prem reported in this process. A vault-only server
 * never falls through: with "no grant" its request goes without a token,
 * a sign-in it would need asks for a connection in the Factory account
 * instead, and an outage gives the outage guidance.
 */
export class PremVaultSource implements McpVaultSource {
  private readonly entries: ServerMap<CacheEntry> = new Map();

  /**
   * Servers whose grant Prem reported for the current principal. Only these
   * get outage guidance; any other server keeps local sign-in through an
   * outage, as without a vault. Kept through `forget`: Prem still holds
   * the grant.
   */
  private readonly grantServers: ServerMap<true> = new Map();

  private readonly inflight: ServerMap<Promise<CacheEntry>> = new Map();

  private principalKey: string | undefined;

  private principalRead: Promise<McpVaultPrincipal | undefined> | undefined;

  private readonly transport: McpVaultTokenTransport;

  private readonly now: () => number;

  private readonly random: () => number;

  private readonly fetchTimeoutMs: number;

  constructor({
    transport,
    now = Date.now,
    random = Math.random,
    fetchTimeoutMs = MCP_VAULT_TOKEN_FETCH_TIMEOUT_MS,
  }: {
    transport: McpVaultTokenTransport;
    now?: () => number;
    random?: () => number;
    fetchTimeoutMs?: number;
  }) {
    this.transport = transport;
    this.now = now;
    this.random = random;
    this.fetchTimeoutMs = fetchTimeoutMs;
  }

  async answer(server: McpVaultServer): Promise<McpVaultLease | undefined> {
    const principal = await this.readPrincipal(server);
    if (!principal) return this.local(server, false, false);
    const pending = readFrom(this.inflight, server);
    if (pending) return this.toLease(server, await pending, false);

    // A held token's askAgainAt is never after its expiry, so an expired
    // token is asked for again here too.
    const entry = readFrom(this.entries, server);
    if (entry && this.now() < entry.askAgainAt) {
      return this.toLease(server, entry, false);
    }
    return this.toLease(server, await this.fetch(principal, server), false);
  }

  async refused(
    server: McpVaultServer,
    sent: McpVaultLease
  ): Promise<McpVaultLease | undefined> {
    const principal = await this.readPrincipal(server);
    if (!principal) return this.local(server, false, true);
    // Checked again after each wait, so no await separates the last check
    // from the decision below and two refusals cannot both re-fetch.
    let pending = readFrom(this.inflight, server);
    while (pending) {
      await pending;
      pending = readFrom(this.inflight, server);
    }
    // The account changed during the wait: the refused token was not its,
    // and the new account is not asked for one inside this request.
    if (this.principalKey !== principal.key) {
      throw this.guidance(server.serverName, McpVaultCacheState.Unavailable);
    }

    const entry = readFrom(this.entries, server);
    if (!entry) {
      // Forgotten since the request started: a first refusal asks Prem again.
      return sent.afterRefusal
        ? this.keepRefusal(server)
        : this.toLease(server, await this.fetch(principal, server, sent), true);
    }
    if (entry.state !== McpVaultCacheState.Holding) {
      return this.toLease(server, entry, true);
    }
    if (entry.token.accessToken !== sent.accessToken) {
      // Another request already replaced the refused token.
      return sent.afterRefusal
        ? this.keepRefusal(server)
        : this.toLease(server, entry, true);
    }
    if (!sent.afterRefusal) {
      return this.toLease(
        server,
        await this.fetch(principal, server, sent),
        true
      );
    }
    logInfo(
      '[McpVault] Token refused after a re-fetch; asking for a new connection',
      { grantId: sent.grantId }
    );
    const refusedGrant = refusedGrantOf(sent);
    const reconnect: CacheEntry = {
      state: McpVaultCacheState.Reconnect,
      askAgainAt: this.now() + MCP_VAULT_ANSWER_TTL_MS,
      ...(refusedGrant && { refusedGrant }),
    };
    writeTo(this.entries, server, reconnect);
    return this.toLease(server, reconnect, true);
  }

  checkLocalSignIn(server: McpVaultServer): void {
    if (server.vaultOnly) this.throwConnectInAccount(server.serverName);
  }

  forget(serverName: string): void {
    this.entries.delete(serverName);
    this.inflight.delete(serverName);
  }

  private toLease(
    server: McpVaultServer,
    entry: CacheEntry,
    afterRefusal: boolean
  ): McpVaultLease | undefined {
    switch (entry.state) {
      case McpVaultCacheState.Holding:
        return { ...entry.token, afterRefusal };
      case McpVaultCacheState.Local:
        // Outages are counted only on a Local entry that a failure wrote.
        return this.local(
          server,
          Boolean(entry.outages),
          afterRefusal,
          entry.refusedVault
        );
      case McpVaultCacheState.Reconnect:
      case McpVaultCacheState.Unavailable:
        throw this.guidance(server.serverName, entry.state);
      default:
        return assertNever(entry);
    }
  }

  /**
   * Local sign-in, or for a vault-only server what replaces it. Its request
   * goes without a token, since the server may need none; a sign-in it then
   * asks for ends at `checkLocalSignIn`. After the server refused a vault
   * token, no token replaces it, so the request ends with the guidance. When
   * Prem refused the vault itself, the account may no longer be allowed the
   * server, so it gets no request.
   */
  private local(
    server: McpVaultServer,
    outage: boolean,
    afterRefusal: boolean,
    refusedVault = false
  ): McpVaultLease | undefined {
    if (!server.vaultOnly) return undefined;
    if (refusedVault) {
      throw new McpOAuthGuidanceError(MCP_VAULT_NOT_SERVED_MESSAGE, {
        name: server.serverName,
        reason: MCP_VAULT_NOT_SERVED_REASON,
        errorMessage: MCP_VAULT_NOT_SERVED_MESSAGE,
      });
    }
    if (outage) {
      throw this.guidance(server.serverName, McpVaultCacheState.Unavailable);
    }
    if (afterRefusal) return this.throwConnectInAccount(server.serverName);
    return { afterRefusal: false };
  }

  /**
   * Keeps the server's 401, or for a vault-only server ends the request:
   * a kept 401 would start a sign-in on this device. The next request asks
   * the vault again.
   */
  private keepRefusal(server: McpVaultServer): undefined {
    if (!server.vaultOnly) return undefined;
    throw this.guidance(server.serverName, McpVaultCacheState.Unavailable);
  }

  private throwConnectInAccount(serverName: string): never {
    throw connectInAccountGuidance(serverName);
  }

  private guidance(
    serverName: string,
    state: McpVaultGuidanceState,
    cause?: unknown
  ): McpOAuthGuidanceError {
    const errorMessage = MCP_VAULT_GUIDANCE_MESSAGES[state];
    return new McpOAuthGuidanceError(errorMessage, {
      name: serverName,
      reason: MCP_VAULT_GUIDANCE_REASONS[state],
      errorMessage,
      ...(cause !== undefined && { cause }),
    });
  }

  /**
   * A change of principal drops every entry of the previous one, so the
   * maps only ever hold the current principal's answers. Concurrent
   * requests share one read. An account that cannot be read is not
   * "signed out", so nothing is dropped.
   */
  private async readPrincipal(
    server: McpVaultServer
  ): Promise<McpVaultPrincipal | undefined> {
    this.principalRead ??= this.transport.readPrincipal().finally(() => {
      this.principalRead = undefined;
    });
    let principal: McpVaultPrincipal | undefined;
    try {
      principal = await this.principalRead;
    } catch (error) {
      if (server.vaultOnly || readFrom(this.grantServers, server)) {
        throw this.guidance(
          server.serverName,
          McpVaultCacheState.Unavailable,
          error
        );
      }
      logInfo('[McpVault] The signed-in account could not be read', {
        errorName: error instanceof Error ? error.name : 'NonError',
      });
      return undefined;
    }
    if (principal?.key !== this.principalKey) {
      this.entries.clear();
      this.inflight.clear();
      this.grantServers.clear();
      this.principalKey = principal?.key;
    }
    return principal;
  }

  /** One request per server at a time; every caller for it awaits it. */
  private fetch(
    principal: McpVaultPrincipal,
    server: McpVaultServer,
    refused?: McpVaultLease
  ): Promise<CacheEntry> {
    const previous = readFrom(this.entries, server);
    const request: Promise<CacheEntry> = this.requestEntry(
      principal,
      server,
      refused,
      previous
    )
      .catch((error: unknown): CacheEntry => {
        logInfo('[McpVault] Token request ended with an unexpected error', {
          phase: refused === undefined ? 'fetch' : 'refetch',
          errorName: error instanceof Error ? error.name : 'NonError',
        });
        return this.unavailable(server, previous, refused);
      })
      .then((entry) => {
        if (
          this.principalKey === principal.key &&
          readFrom(this.inflight, server) === request
        ) {
          writeTo(this.entries, server, entry);
          deleteFrom(this.inflight, server);
          this.recordGrant(server, entry);
        }
        return entry;
      });
    writeTo(this.inflight, server, request);
    return request;
  }

  /** A fresh token or a Reconnect answer means Prem holds a grant. */
  private recordGrant(server: McpVaultServer, entry: CacheEntry): void {
    switch (entry.state) {
      case McpVaultCacheState.Holding:
        if (entry.outages === 0) writeTo(this.grantServers, server, true);
        return;
      case McpVaultCacheState.Reconnect:
        writeTo(this.grantServers, server, true);
        return;
      case McpVaultCacheState.Local:
        deleteFrom(this.grantServers, server);
        return;
      case McpVaultCacheState.Unavailable:
        return;
      default:
        assertNever(entry);
    }
  }

  private async requestEntry(
    principal: McpVaultPrincipal,
    server: McpVaultServer,
    refused: McpVaultLease | undefined,
    previous: CacheEntry | undefined
  ): Promise<CacheEntry> {
    const local: CacheEntry = {
      state: McpVaultCacheState.Local,
      askAgainAt: this.now() + MCP_VAULT_ANSWER_TTL_MS,
    };
    if (!(await this.transport.hasPrem())) return local;
    const stale = refused
      ? refusedGrantOf(refused)
      : previous?.state === McpVaultCacheState.Unavailable
        ? previous.staleGrant
        : undefined;
    const body: McpOAuthVaultTokenRequest = {
      serverName: server.serverName,
      serverUrl: server.serverUrl,
      ...(stale && {
        staleGrantId: stale.grantId,
        staleGrantVersion: stale.grantVersion,
      }),
    };
    const phase = refused === undefined ? 'fetch' : 'refetch';

    let response: Response;
    try {
      response = await this.transport.requestToken(
        principal,
        body,
        AbortSignal.timeout(this.fetchTimeoutMs)
      );
    } catch (error) {
      logInfo('[McpVault] Token request did not reach Prem', {
        phase,
        errorName: error instanceof Error ? error.name : 'NonError',
      });
      return this.unavailable(server, previous, refused);
    }

    if (!response.ok) {
      await response.body?.cancel();
      logInfo('[McpVault] Token request refused', {
        phase,
        statusCode: response.status,
      });
      return isPremOutageHttpStatus(response.status)
        ? this.unavailable(
            server,
            previous,
            refused,
            retryAfterMs(response, this.now())
          )
        : { ...local, refusedVault: true };
    }

    let parsed: ReturnType<typeof McpOAuthVaultTokenResponseSchema.safeParse>;
    try {
      parsed = McpOAuthVaultTokenResponseSchema.safeParse(
        await response.json()
      );
    } catch {
      return this.unavailable(server, previous, refused);
    }
    if (!parsed.success) return this.unavailable(server, previous, refused);
    const token = parsed.data;
    logInfo('[McpVault] Token request settled', {
      phase,
      state: token.status,
      grantId: token.grantId,
    });

    const now = this.now();
    switch (token.status) {
      case McpOAuthVaultConnectionStatus.Connected:
        break;
      case McpOAuthVaultConnectionStatus.NeedsReconnect:
      case McpOAuthVaultConnectionStatus.RefreshOutcomeUnknown:
        return {
          state: McpVaultCacheState.Reconnect,
          askAgainAt: now + MCP_VAULT_ANSWER_TTL_MS,
        };
      default:
        return local;
    }
    if (token.accessToken === undefined) return local;
    const refusedGrant =
      previous?.state === McpVaultCacheState.Reconnect ||
      previous?.state === McpVaultCacheState.Unavailable
        ? previous.refusedGrant
        : undefined;
    if (
      refusedGrant &&
      refusedGrant.grantId === token.grantId &&
      refusedGrant.grantVersion === token.grantVersion
    ) {
      logInfo('[McpVault] Prem gave back the refused grant version', {
        grantId: token.grantId,
      });
      return {
        state: McpVaultCacheState.Reconnect,
        askAgainAt: now + MCP_VAULT_ANSWER_TTL_MS,
        refusedGrant,
      };
    }
    if (
      !refused &&
      stale &&
      stale.grantId === token.grantId &&
      stale.grantVersion === token.grantVersion
    ) {
      // The reported version is still there: Prem has not refreshed it yet.
      logInfo('[McpVault] Prem gave back the reported stale grant version', {
        grantId: token.grantId,
      });
      return this.unavailable(server, previous, refused);
    }
    if (token.accessExpiresAt !== undefined && token.accessExpiresAt <= now) {
      return this.unavailable(server, previous, refused);
    }
    const expiresAt =
      token.accessExpiresAt ?? now + MCP_VAULT_UNKNOWN_EXPIRY_MS;
    const refetchAt = expiresAt - MCP_OAUTH_VAULT_REFRESH_WINDOW_MS;
    return {
      state: McpVaultCacheState.Holding,
      token: {
        accessToken: token.accessToken,
        grantId: token.grantId,
        grantVersion: token.grantVersion,
      },
      expiresAt,
      // A token that Prem gives inside the window is used until it expires.
      askAgainAt: now < refetchAt ? refetchAt : expiresAt,
      outages: 0,
    };
  }

  /**
   * Keeps a valid token that was not refused; else ends requests with
   * guidance and remembers a refused version, or keeps local sign-in for a
   * server whose grant Prem never reported. Either way Prem is asked again
   * after a backoff with jitter that grows with each failure in a row and
   * honors Retry-After.
   */
  private unavailable(
    server: McpVaultServer,
    previous: CacheEntry | undefined,
    refused: McpVaultLease | undefined,
    retryAfter?: number
  ): CacheEntry {
    const now = this.now();
    const outages =
      (previous?.state === McpVaultCacheState.Holding ||
      previous?.state === McpVaultCacheState.Unavailable ||
      previous?.state === McpVaultCacheState.Local
        ? (previous.outages ?? 0)
        : 0) + 1;
    const backoff = Math.min(
      MCP_VAULT_OUTAGE_BACKOFF_MAX_MS,
      MCP_VAULT_OUTAGE_BACKOFF_BASE_MS * 2 ** (outages - 1)
    );
    const wait = Math.min(
      MCP_VAULT_OUTAGE_BACKOFF_MAX_MS,
      Math.max(backoff / 2 + (this.random() * backoff) / 2, retryAfter ?? 0)
    );
    if (
      !refused &&
      previous?.state === McpVaultCacheState.Holding &&
      now < previous.expiresAt
    ) {
      return {
        ...previous,
        askAgainAt: Math.min(previous.expiresAt, now + wait),
        outages,
      };
    }
    if (!readFrom(this.grantServers, server)) {
      return {
        state: McpVaultCacheState.Local,
        askAgainAt: now + Math.max(MCP_VAULT_ANSWER_TTL_MS, wait),
        outages,
      };
    }
    const refusedGrant =
      previous?.state === McpVaultCacheState.Reconnect ||
      previous?.state === McpVaultCacheState.Unavailable
        ? previous.refusedGrant
        : undefined;
    const staleGrant =
      (refused && refusedGrantOf(refused)) ??
      (previous?.state === McpVaultCacheState.Unavailable
        ? previous.staleGrant
        : undefined);
    return {
      state: McpVaultCacheState.Unavailable,
      askAgainAt: now + wait,
      outages,
      ...(refusedGrant && { refusedGrant }),
      ...(staleGrant && { staleGrant }),
    };
  }
}

let backendClient: BackendClient | undefined;

/** One client for every MCP request to Prem: the vault and the user servers (cloud) list. */
export function getMcpBackendClient(): BackendClient {
  backendClient ??= new BackendClient();
  return backendClient;
}

/**
 * The signed-in member every MCP answer from Prem is keyed to, so the vault
 * and the user servers (cloud) list never serve one member's answer to
 * another. Undefined without an organization and user.
 */
export async function readMcpAccountPrincipal(): Promise<
  McpVaultPrincipal | undefined
> {
  const identity = await readRequestIdentity(getRuntimeAuthConfig());
  if (!identity.organizationId || !identity.userId) return undefined;
  return {
    key: `${identity.organizationId}\u0000${identity.userId}`,
    identity,
  };
}

const backendVaultTokenTransport: McpVaultTokenTransport = {
  readPrincipal: readMcpAccountPrincipal,
  async hasPrem() {
    const client = getMcpBackendClient();
    // Only Prem serves the vault; without a known Prem host the silent
    // answer is local sign-in instead of an error from the route.
    return (
      client.isRouteAvailable(BackendRoute.McpOAuthVaultToken) &&
      (await client.resolvePremBaseHost()) !== undefined
    );
  },
  requestToken(principal, body, signal) {
    return getMcpBackendClient().request({
      route: BackendRoute.McpOAuthVaultToken,
      identity: principal.identity,
      requireCredentials: true,
      init: {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
        throwOnHttpError: false,
      },
    });
  },
};

/** Process-wide, so every session of a daemon shares one token per server. */
export const premVaultSource = new PremVaultSource({
  transport: backendVaultTokenTransport,
});
