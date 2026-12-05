import http from 'http';
import { URL } from 'url';

import { logInfo, logWarn, Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import {
  MCP_OAUTH_REPEATED_ISS_ERROR,
  readAuthorizationResponseIssuer,
} from '@factory/utils/mcp';

import { SettledOAuthFlowReason } from '@/services/mcp/enums';
import {
  renderOAuthErrorPage,
  renderOAuthReceivedPage,
  renderOAuthSuccessPage,
  renderUnmatchedOAuthCallbackPage,
} from '@/services/mcp/oauth/callbackPages';
import {
  MCP_OAUTH_CALLBACK_MAX_PORT_ATTEMPTS,
  MCP_OAUTH_CALLBACK_START_PORT,
  MCP_OAUTH_SETTLED_FLOW_MAX_ENTRIES,
  MCP_OAUTH_SETTLED_FLOW_TTL_MS,
} from '@/services/mcp/oauth/constants';
import {
  McpOAuthCallbackError,
  McpOAuthFlowCancelledError,
} from '@/services/mcp/oauth/core/errors';
import type { AuthorizationResponseIssuerValidator } from '@/services/mcp/oauth/types';

import type {
  SubmitMcpAuthCodeRequest,
  SubmitMcpAuthErrorRequest,
} from '@factory/droid-sdk-core/protocol/droid';

interface OAuthCallbackServerOptions {
  startPort?: number;
  maxAttempts?: number;
}

interface OAuthCallbackHostOptions {
  /**
   * Announce `localhost` instead of `127.0.0.1` in the redirect URI, for
   * authorization servers (Salesforce External Client Apps) that reject IP
   * literal redirect URIs.
   */
  useLocalhost?: boolean;
}

interface OAuthCallbackResult {
  /** The authorization code returned by the OAuth provider */
  code: string;
  /** The state parameter used to prevent CSRF attacks and identify the OAuth flow */
  state: string;
}

interface WaitForCallbackWithStateParams {
  /** Unique state string to identify this OAuth flow */
  state: string;
  /** Server name for logging */
  serverName: string;
  /**
   * Called with the redirect's `iss` parameter, or with undefined for a
   * relayed code whose sender did not report it.
   */
  validateIssuer?: AuthorizationResponseIssuerValidator;
  /**
   * Set when another party, such as a session on another machine, validates
   * the redirect, so the page reports its receipt rather than an outcome.
   */
  forwardsResult?: boolean;
}

type CancelledOAuthFlowReason =
  | SettledOAuthFlowReason.Expired
  | SettledOAuthFlowReason.Replaced
  | SettledOAuthFlowReason.Cancelled;

type AuthorizationOutcome =
  | SettledOAuthFlowReason.Succeeded
  | SettledOAuthFlowReason.Failed;

interface PendingOAuthCallback {
  resolve: (value: OAuthCallbackResult) => void;
  reject: (reason?: Error) => void;
  serverName: string;
  validateIssuer?: AuthorizationResponseIssuerValidator;
  /**
   * Whether the flow waits for a relayed result rather than the loopback
   * redirect. A relayed code carries no proof of the redirect, so it must
   * not settle a flow the listener guards.
   */
  relayed: boolean;
  forwardsResult?: boolean;
}

function loopbackIssuerError(
  params: URL['searchParams'],
  validateIssuer: AuthorizationResponseIssuerValidator
): Error | undefined {
  const issuer = readAuthorizationResponseIssuer(params);
  if (issuer.repeated) {
    return new McpOAuthCallbackError(
      MCP_OAUTH_REPEATED_ISS_ERROR.error,
      MCP_OAUTH_REPEATED_ISS_ERROR.errorDescription
    );
  }
  return validateIssuer(issuer.issuerParameter);
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  if (typeof error === 'string') {
    return error;
  }

  if (typeof error === 'object' && error !== null && 'message' in error) {
    return String(error.message);
  }

  return String(error);
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(getErrorMessage(error));
}

function hasPortInUseMessage(error: unknown): boolean {
  return /address already in use|is port \d+ in use\?/i.test(
    getErrorMessage(error)
  );
}

function normalizeListenError(error: unknown): NodeJS.ErrnoException {
  const baseError = toError(error);
  const normalizedError = new Error(baseError.message) as NodeJS.ErrnoException;

  normalizedError.name = baseError.name;
  normalizedError.stack = baseError.stack;

  if (error instanceof Error) {
    Object.assign(normalizedError, error);
  } else if (typeof error === 'object' && error !== null) {
    Object.assign(normalizedError, error);
  }

  if (!normalizedError.code && hasPortInUseMessage(error)) {
    normalizedError.code = 'EADDRINUSE';
  }

  return normalizedError;
}

/**
 * What the process listener needs from each session's flow registry to route
 * a redirect: only the registry holding the state settles it, so one
 * session cancelling or closing never touches another's flows.
 */
interface PendingFlowRegistry {
  /** Removes and returns the flow registered under `state`, if this registry holds it. */
  takePendingFlow(state: string): PendingOAuthCallback | undefined;
  readonly pendingFlowCount: number;
  cancelAllPendingCallbacks(): void;
}

/** Registries with compatible port requirements share a loopback listener. */
interface SharedListener {
  server: http.Server;
  port: number;
  registries: Set<PendingFlowRegistry>;
  handler: http.RequestListener;
  /** Hold the listener open while a serialized join adds IPv6. */
  joining?: boolean;
  /**
   * Browsers may resolve `localhost` to `::1` first, so a `localhost`
   * redirect also needs an IPv6 loopback listener on the same port.
   */
  ipv6Server?: http.Server;
  ipv6Binding?: Promise<void>;
}

const sharedListeners = new Map<number, SharedListener>();

/** Serialize listener binds, IPv6 upgrades, and registry admission. */
let sharedListenerBinding: Promise<void> | null = null;

function closeSharedListener(listener: SharedListener): void {
  const { server } = listener;
  if (sharedListeners.get(listener.port) === listener) {
    sharedListeners.delete(listener.port);
  }
  for (const listenerServer of [server, listener.ipv6Server]) {
    if (!listenerServer) continue;
    try {
      listenerServer.close();
    } catch (error) {
      logWarn('Failed to close OAuth callback server', { cause: error });
    }
  }
  listener.ipv6Server = undefined;
}

function closeSharedListenerIfUnused(listener: SharedListener): void {
  if (!listener.joining && listener.registries.size === 0) {
    closeSharedListener(listener);
  }
}

function ensureIpv6LoopbackListener(listener: SharedListener): Promise<void> {
  // Cache both success and failure for this listener's lifetime.
  listener.ipv6Binding ??= new Promise((resolve, reject) => {
    const server = http.createServer(listener.handler);
    server.once('error', (error) => {
      const { code } = normalizeListenError(error);
      // Only hosts without IPv6 can safely fall back to the IPv4 listener.
      if (code !== 'EAFNOSUPPORT' && code !== 'EADDRNOTAVAIL') {
        reject(error);
        return;
      }
      logWarn('OAuth callback server could not listen on IPv6 loopback', {
        port: listener.port,
        cause: error,
      });
      resolve();
    });
    server.listen({ port: listener.port, host: '::1', ipv6Only: true }, () => {
      listener.ipv6Server = server;
      resolve();
    });
  });
  return listener.ipv6Binding;
}

/**
 * Recently settled states, so a redirect that arrives after its flow ended
 * (an expired or superseded tab, or a reload after sign-in) can say why
 * instead of failing generically. Holds only the random state ids and is
 * shared across registries, like the listener that serves them.
 */
const settledFlows = new Map<
  string,
  { reason: SettledOAuthFlowReason; settledAt: number }
>();

function rememberSettledFlow(
  state: string,
  reason: SettledOAuthFlowReason
): void {
  // Re-inserting moves the state to the newest position for eviction.
  settledFlows.delete(state);
  settledFlows.set(state, { reason, settledAt: Date.now() });
  for (const oldest of settledFlows.keys()) {
    if (settledFlows.size <= MCP_OAUTH_SETTLED_FLOW_MAX_ENTRIES) break;
    settledFlows.delete(oldest);
  }
}

function recallSettledFlow(state: string): SettledOAuthFlowReason | undefined {
  const settled = settledFlows.get(state);
  if (!settled) return undefined;
  if (Date.now() - settled.settledAt > MCP_OAUTH_SETTLED_FLOW_TTL_MS) {
    settledFlows.delete(state);
    return undefined;
  }
  return settled.reason;
}

function takePendingFlowFromAnyRegistry(
  port: number,
  state: string
): PendingOAuthCallback | undefined {
  for (const registry of sharedListeners.get(port)?.registries ?? []) {
    const pending = registry.takePendingFlow(state);
    if (pending) return pending;
  }
  return undefined;
}

function countPendingFlows(port: number): number {
  let count = 0;
  for (const registry of sharedListeners.get(port)?.registries ?? []) {
    count += registry.pendingFlowCount;
  }
  return count;
}

/**
 * Per-session registry of pending OAuth flows over shared loopback
 * listeners. A listener is bound on the first flow that needs a redirect
 * (never at session start) and closed when the last registry that used it
 * closes. Multiple concurrent flows are told apart by their state parameter.
 */
export class OAuthCallbackServer implements PendingFlowRegistry {
  private readonly startPort: number;

  private readonly maxAttempts: number;

  /** Map of state -> pending callback for concurrent OAuth flows */
  private pendingCallbacks: Map<string, PendingOAuthCallback> = new Map();

  private listener: SharedListener | undefined;

  private pendingStart?: { promise: Promise<void>; useLocalhost: boolean };

  /** Closing invalidates pending starts without preventing a later restart. */
  private startGeneration = 0;

  constructor(options: OAuthCallbackServerOptions = {}) {
    this.startPort = options.startPort ?? MCP_OAUTH_CALLBACK_START_PORT;
    this.maxAttempts =
      options.maxAttempts ?? MCP_OAUTH_CALLBACK_MAX_PORT_ATTEMPTS;
  }

  /**
   * Join a compatible listener, or bind a separate one for an exact port.
   * Existing flows keep their listener and redirect URI.
   */
  async start({
    useLocalhost = false,
  }: OAuthCallbackHostOptions = {}): Promise<void> {
    const generation = this.startGeneration;
    while (this.pendingStart) {
      const pending = this.pendingStart;
      if (pending.useLocalhost === useLocalhost) return pending.promise;
      await Promise.allSettled([pending.promise]);
      this.assertStartCurrent(generation);
    }
    if (this.isStarted && !useLocalhost) return;
    const pending = {
      promise: this.joinOrBindListener(generation, useLocalhost),
      useLocalhost,
    };
    this.pendingStart = pending;
    try {
      await pending.promise;
    } finally {
      if (this.pendingStart === pending) this.pendingStart = undefined;
    }
  }

  private assertStartCurrent(generation: number): void {
    if (generation === this.startGeneration) return;
    throw new MetaError('OAuth callback server closed during startup');
  }

  private async joinOrBindListener(
    generation: number,
    useLocalhost: boolean
  ): Promise<void> {
    // Re-evaluate the host requirements after another start settles. An
    // IPv4-only start cannot satisfy an overlapping localhost request.
    while (sharedListenerBinding) {
      // Another registry's failed bind does not fail this one's request.
      await Promise.allSettled([sharedListenerBinding]);
    }
    this.assertStartCurrent(generation);
    sharedListenerBinding = this.attachToListener(
      generation,
      useLocalhost
    ).finally(() => {
      sharedListenerBinding = null;
    });
    return sharedListenerBinding;
  }

  private async attachToListener(
    generation: number,
    useLocalhost: boolean
  ): Promise<void> {
    const existing =
      this.listener ??
      Array.from(sharedListeners.values()).find(
        ({ port }) =>
          port >= this.startPort && port < this.startPort + this.maxAttempts
      );
    if (existing) existing.joining = true;
    // Even a join that needs no bind must give close() a chance to cancel it.
    const listener = await (existing
      ? Promise.resolve(existing)
      : this.bindListener(useLocalhost));
    try {
      if (existing && useLocalhost) {
        try {
          await ensureIpv6LoopbackListener(listener);
        } catch (error) {
          if (normalizeListenError(error).code === 'EADDRINUSE') {
            throw new MetaError(
              'OAuth callback IPv6 loopback port is already in use',
              {
                port: listener.port,
                cause: error,
              }
            );
          }
          throw error;
        }
      }
      this.assertStartCurrent(generation);
      listener.registries.add(this);
      this.listener = listener;
    } finally {
      listener.joining = false;
      closeSharedListenerIfUnused(listener);
    }
  }

  /**
   * Bind the listener, trying sequential ports from startPort until one is
   * free. Compatible registries share it; the metric measures actual binds.
   */
  private async bindListener(useLocalhost: boolean): Promise<SharedListener> {
    const start = performance.now();
    let lastError: Error | null = null;
    let retryCount = 0;
    let outcome = 'error';

    try {
      for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
        const portToTry = this.startPort + attempt;

        try {
          const listener = await this.tryStartOnPort(portToTry);
          if (useLocalhost) {
            try {
              await ensureIpv6LoopbackListener(listener);
            } catch (error) {
              closeSharedListener(listener);
              throw error;
            }
          }
          logInfo('OAuth callback server started', { port: listener.port });
          outcome = 'success';
          sharedListeners.set(listener.port, listener);
          return listener;
        } catch (error) {
          const listenError = normalizeListenError(error);

          if (listenError.code === 'EADDRINUSE') {
            retryCount += 1;
            lastError = listenError;
            logWarn('OAuth callback port is in use, retrying on next port', {
              port: portToTry,
              attempt: attempt + 1,
              maxAttempts: this.maxAttempts,
              error: listenError.message,
            });
            continue; // Try next port
          }
          // Other errors (permissions, network, etc.) are fatal
          throw listenError;
        }
      }

      // All ports exhausted
      throw new MetaError('Failed to start OAuth callback server', {
        attempt: this.maxAttempts,
        cause: lastError,
      });
    } finally {
      Metrics.addToCounter(
        Metric.MCP_CALLBACK_SERVER_PORT_RETRY_COUNT,
        retryCount,
        { outcome }
      );
      Metrics.addToCounter(
        Metric.MCP_CALLBACK_SERVER_START_LATENCY_MS,
        performance.now() - start,
        { attempted: true, outcome }
      );
    }
  }

  /**
   * Try to start the server on a specific port.
   */
  private tryStartOnPort(port: number): Promise<SharedListener> {
    return new Promise((resolve, reject) => {
      let boundPort = port;
      const handler: http.RequestListener = (req, res) => {
        if (req.url === '/favicon.ico') {
          res.writeHead(404).end();
          return;
        }

        const url = new URL(req.url || '', `http://127.0.0.1:${boundPort}`);
        const code = url.searchParams.get('code');
        const error = url.searchParams.get('error');
        const errorDescription =
          url.searchParams.get('error_description') ?? undefined;
        const state = url.searchParams.get('state');

        // Taken (not peeked) so a settled flow can never be settled twice.
        const pending = state
          ? takePendingFlowFromAnyRegistry(boundPort, state)
          : undefined;
        // Error redirects are checked too (RFC 9207 §2.4), so a mixed-up
        // provider's error is never shown as this sign-in's result.
        const issuerError =
          pending?.validateIssuer &&
          loopbackIssuerError(url.searchParams, pending.validateIssuer);
        // Checked before the redirect's own parameters, so a reload of an
        // issuer-rejected error redirect keeps the outcome and still hides
        // the mixed-up provider's error.
        const settledReason =
          state && !pending ? recallSettledFlow(state) : undefined;
        const respondToUnmatchedCallback = (
          reason: SettledOAuthFlowReason | undefined
        ): void => {
          res.writeHead(
            reason === SettledOAuthFlowReason.Succeeded ||
              reason === SettledOAuthFlowReason.Exchanging
              ? 200
              : 400,
            {
              'Content-Type': 'text/html',
            }
          );
          res.end(renderUnmatchedOAuthCallbackPage(reason));
          logWarn('OAuth callback received without matching pending flow', {
            count: countPendingFlows(boundPort),
            reason: reason ?? 'unknown',
          });
        };

        if (state && pending && issuerError) {
          res.writeHead(400, { 'Content-Type': 'text/html' });
          res.end(renderOAuthErrorPage(issuerError.message));
          rememberSettledFlow(state, SettledOAuthFlowReason.Failed);
          pending.reject(issuerError);
        } else if (settledReason !== undefined) {
          respondToUnmatchedCallback(settledReason);
        } else if (error) {
          if (state && pending?.forwardsResult) {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(renderOAuthReceivedPage());
            // A reload then stays on the receipt page until the session's
            // outcome replaces it, instead of showing the unverified error.
            rememberSettledFlow(state, SettledOAuthFlowReason.Exchanging);
          } else {
            res.writeHead(400, { 'Content-Type': 'text/html' });
            res.end(renderOAuthErrorPage(`Error: ${error}`));
          }
          const errorObj = new McpOAuthCallbackError(error, errorDescription);
          if (pending) {
            pending.reject(errorObj);
          } else {
            logWarn('OAuth error callback received without matching state', {
              hasState: Boolean(state),
              error,
            });
          }
        } else if (!code) {
          res.writeHead(400).end();
          const errorObj = new MetaError('No authorization code provided');
          if (pending) {
            pending.reject(errorObj);
          } else {
            logWarn('OAuth callback received without authorization code');
          }
        } else if (!state) {
          res.writeHead(400).end();
          logWarn('OAuth callback received without state parameter');
        } else if (pending) {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end(
            pending.forwardsResult
              ? renderOAuthReceivedPage()
              : renderOAuthSuccessPage()
          );
          logInfo('OAuth callback received for server', {
            name: pending.serverName,
          });
          rememberSettledFlow(state, SettledOAuthFlowReason.Exchanging);
          pending.resolve({ code, state });
        } else {
          respondToUnmatchedCallback(undefined);
        }
      };
      const server = http.createServer(handler);

      // CRITICAL: Register error handler BEFORE calling listen() to avoid race condition
      // where error event fires before handler is attached, causing infinite hang
      server.on('error', reject);

      server.listen(port, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          server.close();
          reject(new MetaError('OAuth callback server has no TCP address'));
          return;
        }
        boundPort = address.port;
        resolve({
          server,
          port: boundPort,
          registries: new Set<PendingFlowRegistry>(),
          handler,
        });
      });
    });
  }

  /**
   * Wait for OAuth callback with state-based tracking.
   * Supports multiple concurrent OAuth flows by using the state parameter.
   */
  async waitForCallbackWithState(
    params: WaitForCallbackWithStateParams
  ): Promise<OAuthCallbackResult> {
    if (!this.isStarted) {
      throw new MetaError('Callback server not started. Call start() first.');
    }

    return this.waitForPendingCallbackWithState(params, { relayed: false });
  }

  /**
   * Wait for an OAuth code that will be relayed through submitCodeForState().
   * Remote/daemon sessions use this path because they do not bind a local
   * callback listener.
   */
  async waitForSubmittedCodeWithState(
    params: WaitForCallbackWithStateParams
  ): Promise<OAuthCallbackResult> {
    return this.waitForPendingCallbackWithState(params, { relayed: true });
  }

  private waitForPendingCallbackWithState(
    {
      state,
      serverName,
      validateIssuer,
      forwardsResult,
    }: WaitForCallbackWithStateParams,
    { relayed }: { relayed: boolean }
  ): Promise<OAuthCallbackResult> {
    // Cancel any existing callback for this state
    const existing = this.pendingCallbacks.get(state);
    if (existing) {
      logWarn('Replacing existing pending callback for state', {
        name: existing.serverName,
      });
      existing.reject(new MetaError('OAuth flow replaced'));
    }

    return new Promise((resolve, reject) => {
      this.pendingCallbacks.set(state, {
        resolve,
        reject,
        serverName,
        validateIssuer,
        relayed,
        forwardsResult,
      });
      logInfo('Registered OAuth callback', {
        name: serverName,
        count: this.pendingCallbacks.size,
      });
    });
  }

  /**
   * Cancel pending callback for a specific state.
   * @param state - The state to cancel
   * @param reason - What a late redirect for this state is told
   */
  cancelPendingCallbackForState(
    state: string,
    reason: CancelledOAuthFlowReason = SettledOAuthFlowReason.Cancelled
  ): void {
    const pending = this.pendingCallbacks.get(state);
    if (pending) {
      rememberSettledFlow(state, reason);
      logInfo('Cancelling OAuth callback for state', {
        name: pending.serverName,
      });
      pending.reject(
        new McpOAuthFlowCancelledError({ name: pending.serverName })
      );
      this.pendingCallbacks.delete(state);
    }
  }

  /**
   * Cancel all pending callbacks for a specific server.
   * @param serverName - The server name to cancel callbacks for
   * @param reason - What late redirects for these flows are told
   */
  cancelPendingCallbacksForServer(
    serverName: string,
    reason: CancelledOAuthFlowReason = SettledOAuthFlowReason.Cancelled
  ): number {
    let cancelledCount = 0;

    for (const [state, pending] of this.pendingCallbacks.entries()) {
      if (pending.serverName === serverName) {
        rememberSettledFlow(state, reason);
        logInfo('Cancelling OAuth callback for server', {
          name: serverName,
        });
        pending.reject(
          new McpOAuthFlowCancelledError({ name: pending.serverName })
        );
        this.pendingCallbacks.delete(state);
        cancelledCount += 1;
      }
    }

    return cancelledCount;
  }

  /**
   * Cancel all pending callbacks.
   * Used during config changes to ensure clean state.
   */
  cancelAllPendingCallbacks(): void {
    logInfo('Cancelling all pending OAuth callbacks', {
      count: this.pendingCallbacks.size,
    });
    for (const [state, pending] of this.pendingCallbacks.entries()) {
      rememberSettledFlow(state, SettledOAuthFlowReason.Cancelled);
      logInfo('Cancelling OAuth callback', {
        name: pending.serverName,
      });
      pending.reject(
        new McpOAuthFlowCancelledError({ name: pending.serverName })
      );
    }
    this.pendingCallbacks.clear();
  }

  /**
   * Submit an authorization code for a specific OAuth flow identified by state.
   * Used by remote/daemon sessions where the callback URL is not accessible locally.
   * The frontend relays the code through the daemon protocol. Only flows
   * registered by waitForSubmittedCodeWithState() accept a submitted code.
   * @returns true if a matching pending callback was found and settled
   */
  submitCodeForState(params: SubmitMcpAuthCodeRequest['params']): boolean {
    const pending = this.pendingCallbacks.get(params.state);
    if (
      !pending ||
      !pending.relayed ||
      pending.serverName !== params.serverName
    ) {
      logInfo('No pending callback for state', {
        count: this.pendingCallbacks.size,
      });
      return false;
    }

    this.pendingCallbacks.delete(params.state);
    const issuerError = pending.validateIssuer?.(params.issuerParameter);
    if (issuerError) {
      rememberSettledFlow(params.state, SettledOAuthFlowReason.Failed);
      pending.reject(issuerError);
      return true;
    }
    logInfo('Resolving pending callback with submitted code', {
      name: pending.serverName,
    });
    rememberSettledFlow(params.state, SettledOAuthFlowReason.Exchanging);
    pending.resolve({ code: params.code, state: params.state });
    return true;
  }

  /**
   * Records how a flow ended after its code was delivered: succeeded once the
   * credential is stored, failed if the exchange or write did not complete.
   * Only a flow still exchanging its code is updated, so a state that never
   * delivered a code, or was cancelled, keeps its reason.
   */
  recordAuthorizationOutcome(
    state: string,
    outcome: AuthorizationOutcome
  ): void {
    if (recallSettledFlow(state) !== SettledOAuthFlowReason.Exchanging) return;
    rememberSettledFlow(state, outcome);
  }

  submitErrorForState(params: SubmitMcpAuthErrorRequest['params']): boolean {
    const pending = this.pendingCallbacks.get(params.state);
    if (
      !pending ||
      !pending.relayed ||
      pending.serverName !== params.serverName
    ) {
      logInfo('No pending callback for OAuth error', {
        count: this.pendingCallbacks.size,
      });
      return false;
    }

    this.pendingCallbacks.delete(params.state);
    // As on the loopback listener, an error redirect from a mixed-up
    // provider fails issuer validation instead of reporting its error. Older
    // senders report no iss with errors, and a failure written before the
    // sender recorded an observation has none, so an error without one keeps
    // its own error even where relayed codes must carry one.
    const issuerError =
      params.issuerParameter &&
      pending.validateIssuer?.(params.issuerParameter);
    if (issuerError) {
      rememberSettledFlow(params.state, SettledOAuthFlowReason.Failed);
      pending.reject(issuerError);
      return true;
    }
    pending.reject(
      new McpOAuthCallbackError(params.error, params.errorDescription)
    );
    return true;
  }

  /**
   * Leave the process listener. Pending flows are left to their owner (a
   * session cancels its own before closing); the listener itself closes only
   * when no registry remains, so other sessions' flows keep their redirect.
   */
  close(): void {
    this.startGeneration++;
    this.pendingStart = undefined;
    const listener = this.listener;
    if (!listener) return;
    this.listener = undefined;
    listener.registries.delete(this);
    closeSharedListenerIfUnused(listener);
  }

  get isStarted(): boolean {
    return this.listener?.registries.has(this) ?? false;
  }

  /** The bound port once started; before that, the port a bind would try first. */
  getPort(): number {
    return this.listener?.port ?? this.startPort;
  }

  getRedirectUri({
    useLocalhost = false,
  }: OAuthCallbackHostOptions = {}): string {
    const host = useLocalhost ? 'localhost' : '127.0.0.1';
    return `http://${host}:${this.getPort()}/callback`;
  }

  takePendingFlow(state: string): PendingOAuthCallback | undefined {
    const pending = this.pendingCallbacks.get(state);
    if (pending) {
      this.pendingCallbacks.delete(state);
    }
    return pending;
  }

  get pendingFlowCount(): number {
    return this.pendingCallbacks.size;
  }
}
