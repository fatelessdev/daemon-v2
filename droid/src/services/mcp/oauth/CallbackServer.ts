import http from 'http';
import { URL } from 'url';

import { logInfo, logWarn, Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';

import { SettledOAuthFlowReason } from '@/services/mcp/enums';
import {
  renderOAuthErrorPage,
  renderOAuthSuccessPage,
  renderUnmatchedOAuthCallbackPage,
} from '@/services/mcp/oauth/callbackPages';
import {
  MCP_OAUTH_CALLBACK_MAX_PORT_ATTEMPTS,
  MCP_OAUTH_CALLBACK_START_PORT,
  MCP_OAUTH_SETTLED_FLOW_MAX_ENTRIES,
  MCP_OAUTH_SETTLED_FLOW_TTL_MS,
} from '@/services/mcp/oauth/constants';
import { McpOAuthFlowCancelledError } from '@/services/mcp/oauth/core/errors';

interface OAuthCallbackServerOptions {
  startPort?: number;
  maxAttempts?: number;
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
}

const sharedListeners = new Map<number, SharedListener>();

/** Single-flight bind, so concurrent first flows share one listener. */
let sharedListenerBinding: Promise<SharedListener> | null = null;

function closeSharedListener(listener: SharedListener): void {
  const { server } = listener;
  if (sharedListeners.get(listener.port) === listener) {
    sharedListeners.delete(listener.port);
  }
  try {
    server.close();
  } catch (error) {
    logWarn('Failed to close OAuth callback server', { cause: error });
  }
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
  async start(): Promise<void> {
    const generation = this.startGeneration;
    // Retry a listener that another registry closed while start awaited it.
    for (let attempt = 0; attempt < 3; attempt++) {
      this.assertStartCurrent(generation);
      if (this.isStarted) {
        return;
      }
      const listener = await this.joinOrBindListener(generation);
      this.assertStartCurrent(generation, listener);
      if (sharedListeners.get(listener.port) !== listener) {
        continue;
      }
      listener.registries.add(this);
      this.listener = listener;
      return;
    }
    throw new MetaError('Failed to start OAuth callback server', {
      port: this.startPort,
      reason: 'conflicting callback port requirements',
    });
  }

  private assertStartCurrent(
    generation: number,
    listener?: SharedListener
  ): void {
    if (generation === this.startGeneration) return;
    if (listener?.registries.size === 0) {
      closeSharedListener(listener);
    }
    throw new MetaError('OAuth callback server closed during startup');
  }

  private async joinOrBindListener(
    generation: number
  ): Promise<SharedListener> {
    // Serialize binds, including different port requirements, so an exact
    // registry can join a compatible bind rather than racing it for its port.
    while (sharedListenerBinding) {
      // Another registry's failed bind does not fail this one's request.
      await Promise.allSettled([sharedListenerBinding]);
    }
    this.assertStartCurrent(generation);
    for (const listener of sharedListeners.values()) {
      if (
        listener.port >= this.startPort &&
        listener.port < this.startPort + this.maxAttempts
      ) {
        return listener;
      }
    }
    sharedListenerBinding = this.bindListener().finally(() => {
      sharedListenerBinding = null;
    });
    return sharedListenerBinding;
  }

  /**
   * Bind the listener, trying sequential ports from startPort until one is
   * free. Compatible registries share it; the metric measures actual binds.
   */
  private async bindListener(): Promise<SharedListener> {
    const start = performance.now();
    let lastError: Error | null = null;
    let retryCount = 0;
    let outcome = 'error';

    try {
      for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
        const portToTry = this.startPort + attempt;

        try {
          const server = await this.tryStartOnPort(portToTry);
          logInfo('OAuth callback server started', { port: portToTry });
          outcome = 'success';
          const listener = {
            server,
            port: portToTry,
            registries: new Set<PendingFlowRegistry>(),
          };
          sharedListeners.set(portToTry, listener);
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
  private tryStartOnPort(port: number): Promise<http.Server> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        if (req.url === '/favicon.ico') {
          res.writeHead(404).end();
          return;
        }

        const url = new URL(req.url || '', `http://127.0.0.1:${port}`);
        const code = url.searchParams.get('code');
        const error = url.searchParams.get('error');
        const state = url.searchParams.get('state');

        // Taken (not peeked) so a settled flow can never be settled twice.
        const pending = state
          ? takePendingFlowFromAnyRegistry(port, state)
          : undefined;

        if (error) {
          res.writeHead(400, { 'Content-Type': 'text/html' });
          res.end(renderOAuthErrorPage(`Error: ${error}`));
          const errorObj = new MetaError('OAuth authorization failed', {
            errorMessage: error,
          });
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
          res.end(renderOAuthSuccessPage());
          logInfo('OAuth callback received for server', {
            name: pending.serverName,
          });
          rememberSettledFlow(state, SettledOAuthFlowReason.Exchanging);
          pending.resolve({ code, state });
        } else {
          const settledReason = recallSettledFlow(state);
          res.writeHead(
            settledReason === SettledOAuthFlowReason.Succeeded ||
              settledReason === SettledOAuthFlowReason.Exchanging
              ? 200
              : 400,
            {
              'Content-Type': 'text/html',
            }
          );
          res.end(renderUnmatchedOAuthCallbackPage(settledReason));
          logWarn('OAuth callback received without matching pending flow', {
            count: countPendingFlows(port),
            reason: settledReason ?? 'unknown',
          });
        }
      });

      // CRITICAL: Register error handler BEFORE calling listen() to avoid race condition
      // where error event fires before handler is attached, causing infinite hang
      server.on('error', reject);

      server.listen(port, '127.0.0.1', () => {
        resolve(server);
      });
    });
  }

  /**
   * Wait for OAuth callback with state-based tracking.
   * Supports multiple concurrent OAuth flows by using the state parameter.
   */
  async waitForCallbackWithState({
    state,
    serverName,
  }: WaitForCallbackWithStateParams): Promise<OAuthCallbackResult> {
    if (!this.isStarted) {
      throw new MetaError('Callback server not started. Call start() first.');
    }

    return this.waitForPendingCallbackWithState({ state, serverName });
  }

  /**
   * Wait for an OAuth code that will be relayed through submitCodeForState().
   * Remote/daemon sessions use this path because they do not bind a local
   * callback listener.
   */
  async waitForSubmittedCodeWithState({
    state,
    serverName,
  }: WaitForCallbackWithStateParams): Promise<OAuthCallbackResult> {
    return this.waitForPendingCallbackWithState({ state, serverName });
  }

  private waitForPendingCallbackWithState({
    state,
    serverName,
  }: WaitForCallbackWithStateParams): Promise<OAuthCallbackResult> {
    // Cancel any existing callback for this state
    const existing = this.pendingCallbacks.get(state);
    if (existing) {
      logWarn('Replacing existing pending callback for state', {
        name: existing.serverName,
      });
      existing.reject(new MetaError('OAuth flow replaced'));
    }

    return new Promise((resolve, reject) => {
      this.pendingCallbacks.set(state, { resolve, reject, serverName });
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
   * The frontend relays the code through the daemon protocol.
   * @returns true if a matching pending callback was found and resolved
   */
  submitCodeForState(params: {
    state: string;
    serverName: string;
    code: string;
  }): boolean {
    const pending = this.pendingCallbacks.get(params.state);
    if (!pending || pending.serverName !== params.serverName) {
      logInfo('No pending callback for state', {
        count: this.pendingCallbacks.size,
      });
      return false;
    }

    logInfo('Resolving pending callback with submitted code', {
      name: pending.serverName,
    });
    rememberSettledFlow(params.state, SettledOAuthFlowReason.Exchanging);
    pending.resolve({ code: params.code, state: params.state });
    this.pendingCallbacks.delete(params.state);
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

  submitErrorForState(params: {
    state: string;
    serverName: string;
    error: string;
    errorDescription?: string;
  }): boolean {
    const pending = this.pendingCallbacks.get(params.state);
    if (!pending || pending.serverName !== params.serverName) {
      logInfo('No pending callback for OAuth error', {
        count: this.pendingCallbacks.size,
      });
      return false;
    }

    pending.reject(
      new MetaError('OAuth authorization failed', {
        errorMessage: params.error,
        ...(params.errorDescription ? { reason: params.errorDescription } : {}),
      })
    );
    this.pendingCallbacks.delete(params.state);
    return true;
  }

  /**
   * Leave the process listener. Pending flows are left to their owner (a
   * session cancels its own before closing); the listener itself closes only
   * when no registry remains, so other sessions' flows keep their redirect.
   */
  close(): void {
    this.startGeneration++;
    const listener = this.listener;
    if (!listener) return;
    this.listener = undefined;
    listener.registries.delete(this);
    if (listener.registries.size === 0) {
      closeSharedListener(listener);
    }
  }

  get isStarted(): boolean {
    return this.listener?.registries.has(this) ?? false;
  }

  /** The bound port once started; before that, the port a bind would try first. */
  getPort(): number {
    return this.listener?.port ?? this.startPort;
  }

  getRedirectUri(): string {
    return `http://127.0.0.1:${this.getPort()}/callback`;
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
