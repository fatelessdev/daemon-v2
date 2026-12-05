import {
  type AuthorizationResponseIssuerParameter,
  McpAuthOutcome,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  EnvironmentVariable,
  resolveEnvAsPositiveInt,
} from '@factory/environment';
import { logWarn } from '@factory/logging';
import { isAbortError, retry } from '@factory/utils/function';
import { normalizeServerName } from '@factory/utils/mcp';

import { MCP_OAUTH_AUTHORIZATION_TIMEOUT_MS } from '@/mcp/constants';
import type {
  RemoteMcpOAuthFlow,
  RemoteMcpOAuthRelayDeps,
} from '@/services/daemon/types';
import { SettledOAuthFlowReason } from '@/services/mcp/enums';
import { OAuthCallbackServer } from '@/services/mcp/oauth/CallbackServer';
import {
  McpOAuthCallbackError,
  McpOAuthFlowCancelledError,
} from '@/services/mcp/oauth/core/errors';

/** Attempts for a result whose submission throws, such as on a dropped link. */
const SUBMIT_ATTEMPTS = 3;
const SUBMIT_RETRY_DELAY_MS = 5_000;

/** What a redirect carried, with the iss this listener observed on it. */
type RelayedRedirect = {
  issuerParameter: AuthorizationResponseIssuerParameter | undefined;
} & ({ code: string } | { error: unknown });

function flowKey(sessionId: string, serverName: string): string {
  return `${sessionId}\0${normalizeServerName(serverName)}`;
}

function authorizationTimeoutMs(): number {
  return (
    resolveEnvAsPositiveInt({
      name: EnvironmentVariable.OVERRIDE_MCP_OAUTH_AUTHORIZATION_TIMEOUT_MS,
    }) ?? MCP_OAUTH_AUTHORIZATION_TIMEOUT_MS
  );
}

/**
 * Receives MCP OAuth redirects in this machine's browser for sessions whose
 * daemon runs on another machine, and hands each result to that session. The
 * other machine keeps the PKCE verifier and exchanges the code itself, so only
 * the one-time code passes through here, and only for a state that session
 * announced.
 *
 * The listener binds when the first session on another machine starts or
 * loads, because that session needs the redirect URI before any flow begins,
 * and stays bound until close(). It shares the CLI's loopback callback port
 * range, and this process's listener, with local flows.
 */
export class RemoteMcpOAuthRelay {
  private readonly callbackServer = new OAuthCallbackServer();

  /** Flows still waiting for their redirect, by state. */
  private readonly expiryTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();

  /** Each session and server's latest flow, until its session reports it done. */
  private readonly latestFlowStates = new Map<string, string>();

  /** Aborted by close() to cancel pending submission retries. */
  private lifetime = new AbortController();

  private readonly deps: RemoteMcpOAuthRelayDeps;

  constructor(deps: RemoteMcpOAuthRelayDeps) {
    this.deps = deps;
  }

  /**
   * The loopback redirect URI for a session on another machine, binding the
   * listener on first use. Undefined when no callback port binds, which
   * leaves that machine's own listener in charge as before.
   */
  async getCallbackUri(): Promise<string | undefined> {
    try {
      await this.callbackServer.start();
    } catch (error) {
      logWarn(
        '[Daemon] Failed to start the remote MCP OAuth callback listener',
        { cause: error }
      );
      return undefined;
    }
    return this.callbackServer.getRedirectUri();
  }

  /**
   * Waits for the redirect of a flow a session on another machine started,
   * when that flow redirects here. Returns whether this call started waiting,
   * so the caller opens each flow's authorization page once.
   */
  track(flow: RemoteMcpOAuthFlow, authUrl: string): boolean {
    // A flow redirecting elsewhere belongs to another client, or to a session
    // that loaded without this listener's URI. A replayed notification must
    // not restart a flow that is waiting or whose code is being exchanged.
    const key = flowKey(flow.sessionId, flow.serverName);
    const previousState = this.latestFlowStates.get(key);
    if (!this.redirectsHere(authUrl) || previousState === flow.state) {
      return false;
    }
    if (previousState) {
      this.callbackServer.cancelPendingCallbackForState(
        previousState,
        SettledOAuthFlowReason.Replaced
      );
    }
    this.latestFlowStates.set(key, flow.state);
    // The session that started the flow knows its issuer and applies its own
    // validation gate, so this listener records what the redirect carried and
    // never reads the gate: a value cached here could disagree with the
    // session's and drop the observation the session needs. It cannot hand
    // over two values, so it still rejects a repeated iss.
    let issuerParameter: AuthorizationResponseIssuerParameter | undefined;
    const observeIssuer = (
      observed: AuthorizationResponseIssuerParameter | undefined
    ) => {
      issuerParameter = observed;
      return undefined;
    };
    const pending = this.callbackServer
      .waitForCallbackWithState({
        state: flow.state,
        serverName: flow.serverName,
        validateIssuer: observeIssuer,
        forwardsResult: true,
      })
      .then(
        ({ code }): RelayedRedirect => ({ code, issuerParameter }),
        (error: unknown): RelayedRedirect => ({ error, issuerParameter })
      );
    const timer = setTimeout(() => {
      this.callbackServer.cancelPendingCallbackForState(
        flow.state,
        SettledOAuthFlowReason.Expired
      );
    }, authorizationTimeoutMs());
    timer.unref?.();
    this.expiryTimers.set(flow.state, timer);
    void this.relay(flow, pending);
    return true;
  }

  /**
   * Records how a session's latest flow for a server ended once its code was
   * delivered, so a reload of the callback page shows the result. The report
   * names no state, so a flow still waiting for its redirect is left to its
   * expiry: the report may be a cancelled predecessor's.
   */
  complete(sessionId: string, serverName: string, outcome: McpAuthOutcome) {
    const key = flowKey(sessionId, serverName);
    const state = this.latestFlowStates.get(key);
    if (!state || this.expiryTimers.has(state)) return;
    this.latestFlowStates.delete(key);
    this.callbackServer.recordAuthorizationOutcome(
      state,
      outcome === McpAuthOutcome.Success
        ? SettledOAuthFlowReason.Succeeded
        : SettledOAuthFlowReason.Failed
    );
  }

  close(): void {
    for (const timer of this.expiryTimers.values()) {
      clearTimeout(timer);
    }
    this.expiryTimers.clear();
    this.latestFlowStates.clear();
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.callbackServer.cancelAllPendingCallbacks();
    this.callbackServer.close();
  }

  private redirectsHere(authUrl: string): boolean {
    if (!this.callbackServer.isStarted || !URL.canParse(authUrl)) return false;
    const url = new URL(authUrl);
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      url.searchParams.get('redirect_uri') ===
        this.callbackServer.getRedirectUri()
    );
  }

  private async relay(
    flow: RemoteMcpOAuthFlow,
    pending: Promise<RelayedRedirect>
  ): Promise<void> {
    const result = await pending;
    clearTimeout(this.expiryTimers.get(flow.state));
    this.expiryTimers.delete(flow.state);
    if ('code' in result) {
      const rejected = await this.forward(flow, () =>
        this.deps.submitCode({
          ...flow,
          code: result.code,
          issuerParameter: result.issuerParameter,
        })
      );
      if (rejected) {
        this.callbackServer.recordAuthorizationOutcome(
          flow.state,
          SettledOAuthFlowReason.Failed
        );
      }
      return;
    }
    // Expired, replaced, and closed flows have nothing to hand over. An
    // expired flow may be announced again.
    if (result.error instanceof McpOAuthFlowCancelledError) {
      const key = flowKey(flow.sessionId, flow.serverName);
      if (this.latestFlowStates.get(key) === flow.state) {
        this.latestFlowStates.delete(key);
      }
      return;
    }
    // Any other redirect failure, such as one without a code, ends the flow
    // now instead of leaving that session waiting for its own timeout.
    const rejected = await this.forward(flow, () =>
      this.deps.submitError({
        ...flow,
        issuerParameter: result.issuerParameter,
        ...(result.error instanceof McpOAuthCallbackError
          ? {
              error: result.error.oauthError,
              errorDescription: result.error.errorDescription,
            }
          : {
              error: 'invalid_request',
              errorDescription: 'The authorization redirect carried no code',
            }),
      })
    );
    if (rejected) {
      this.callbackServer.recordAuthorizationOutcome(
        flow.state,
        SettledOAuthFlowReason.Failed
      );
    }
  }

  /**
   * Submits a result, retrying a submission that throws: the callback has
   * consumed the state, so this is the code's only copy. Returns whether the
   * session surely rejected it. A submission that threw may still have
   * arrived, and a retry then finds its flow taken, so that session's own
   * report decides the outcome.
   */
  private async forward(
    flow: RemoteMcpOAuthFlow,
    submit: () => Promise<{ success: boolean }>
  ): Promise<boolean> {
    let anAttemptThrew = false;
    const attempt = async () => {
      try {
        return await submit();
      } catch (error) {
        anAttemptThrew = true;
        throw error;
      }
    };
    try {
      const { success } = await retry(attempt, {
        retries: SUBMIT_ATTEMPTS,
        delay: SUBMIT_RETRY_DELAY_MS,
        logRetryWarnings: false,
        signal: this.lifetime.signal,
      })();
      if (success) {
        return false;
      }
      logWarn(
        '[Daemon] The session on another machine had no matching MCP OAuth flow',
        { sessionId: flow.sessionId, machineId: flow.machineId }
      );
      return !anAttemptThrew;
    } catch (error) {
      if (!isAbortError(error)) {
        logWarn('[Daemon] Failed to forward the remote MCP OAuth result', {
          sessionId: flow.sessionId,
          machineId: flow.machineId,
          cause: error,
        });
      }
    }
    return false;
  }
}
