import { getComputerSpanIdentity } from './computer-connect-sli';
import {
  type DaemonClient,
  onDaemonClientConnectionChange,
} from './DaemonClient';
import { OtelTracing, retry } from './deps';
import { DaemonClientErrorCode, SpanAttribute, SpanName } from './enums';
import { DaemonClientError, RelayConnectionError } from './errors';
import {
  failureReasonFromCloseCode,
  isRetryableConnectionError,
} from './session/connection-failure';
import { waitForPeerClose } from './utils';

import type { Attributes, ComputerConnectAttemptContext } from './types';
import type { DaemonAuthenticateRequestParams } from '@factory/droid-sdk-core/protocol/daemon';

const DEFAULT_MAX_RETRIES = 10;
const RETRY_POLL_INTERVAL_MS = 2_000;
/**
 * Additive-only jitter bound on the fixed poll interval. Callers that wake
 * in the same schedule slot (e.g. automations sharing a cron minute) poll
 * the relay in lockstep and give up within milliseconds of one another;
 * a random 0..500ms stagger desynchronizes them. Additive so every
 * interval stays >= RETRY_POLL_INTERVAL_MS and no caller's wall-clock
 * budget shrinks.
 */
const RETRY_POLL_JITTER_MS = 500;

interface ConnectWithRetryParams {
  client: DaemonClient;
  url: string;
  authParams: DaemonAuthenticateRequestParams;
  /** Called once before the first connection attempt to wake the machine. */
  ensureRunning?: () => Promise<void>;
  /**
   * Compute provider of the target machine; stamped on the ensure-running
   * span so provider-segmented reliability dashboards can attribute it.
   */
  providerType?: string;
  /**
   * Computer identity known before the wake (computer, org, deployment), so
   * an ensure-running span that fails early still carries it.
   */
  ensureRunningAttributes?: Attributes;
  maxRetries?: number;
  connectAttemptContext?: ComputerConnectAttemptContext;
  /** Reports attempts when at least one connect attempt ran. */
  onAttempts?: (attempts: number) => void;
}

function isTransportNotConnected(error: unknown): boolean {
  return (
    error instanceof DaemonClientError &&
    error.code === DaemonClientErrorCode.TransportNotConnected
  );
}

/**
 * Connects and authenticates once, disconnecting on failure.
 *
 * A relay that refuses the route (ComputerOffline, for one) acks relay auth
 * and then closes. The close frame takes the socket out of OPEN before the
 * close event carrying the code is dispatched, so daemon.authenticate can
 * fail as not connected first. Disconnecting then would swallow that event
 * (an intentional close emits none), so the peer's close gets a bounded wait
 * to classify the failure. Only a close code with a classified reason
 * replaces the error; anything else keeps the original failure.
 *
 * Close capture, the peer-close wait, and cleanup disconnect are fenced to
 * this attempt's connection ID so a caller that disconnects or replaces the
 * client mid-wait neither loses its replacement nor lends its close code to
 * the superseded attempt.
 */
async function connectThenAuthenticate(
  client: DaemonClient,
  url: string,
  authenticate: () => Promise<unknown>
): Promise<void> {
  let connectionId: string | null = null;
  let connected = false;
  let superseded = false;
  let peerCloseCode: number | undefined;
  let settleWait: (() => void) | undefined;

  const stopObservingClose = client.onConnectionClose((code) => {
    const currentId = client.getConnectionId();
    if (!superseded && (currentId === null || currentId === connectionId)) {
      peerCloseCode ??= code;
      settleWait?.();
    }
  });
  let stopObservingChange: (() => void) | undefined;

  try {
    await client.connect(url);
    connectionId = client.getConnectionId();
    connected = true;
    if (connectionId === null) {
      superseded = true;
    } else {
      stopObservingChange = onDaemonClientConnectionChange(client, (nextId) => {
        if (nextId !== connectionId) {
          superseded = true;
          settleWait?.();
        }
      });
    }
    await authenticate();
  } catch (error) {
    const ownsConnection = () =>
      connected &&
      !superseded &&
      connectionId !== null &&
      client.getConnectionId() === connectionId;
    if (
      peerCloseCode === undefined &&
      isTransportNotConnected(error) &&
      !client.isConnected() &&
      ownsConnection()
    ) {
      await waitForPeerClose((settle) => {
        settleWait = settle;
        return () => {
          if (settleWait === settle) settleWait = undefined;
        };
      });
    }
    if (ownsConnection()) {
      client.disconnect();
    }
    const reason = isTransportNotConnected(error)
      ? failureReasonFromCloseCode(peerCloseCode)
      : undefined;
    if (reason !== undefined) {
      throw new RelayConnectionError(
        reason,
        error instanceof Error ? error : undefined
      );
    }
    throw error;
  } finally {
    stopObservingChange?.();
    stopObservingClose();
  }
}
export async function connectAndAuthenticate({
  client,
  url,
  authParams,
}: Omit<
  ConnectWithRetryParams,
  'ensureRunning' | 'maxRetries' | 'onAttempts'
>): Promise<void> {
  await connectThenAuthenticate(client, url, () =>
    client.authenticate(authParams)
  );
}

/**
 * Ensure a machine is running, then connect and authenticate a DaemonClient,
 * retrying the connect+authenticate cycle on failure.
 *
 * `ensureRunning` is called exactly once before the retry loop — subsequent
 * retries poll at a fixed interval while the machine finishes booting.
 *
 * Designed for headless callers (backend delegation, CLI) that don't have
 * a higher-level reconnection layer like DaemonSessionController.
 */
export async function connectWithRetry({
  client,
  url,
  authParams,
  ensureRunning,
  providerType,
  ensureRunningAttributes,
  maxRetries = DEFAULT_MAX_RETRIES,
  connectAttemptContext,
  onAttempts,
}: ConnectWithRetryParams): Promise<void> {
  if (ensureRunning) {
    await OtelTracing.trace(SpanName.COMPUTER_ENSURE_RUNNING, ensureRunning, {
      attributes: {
        ...getComputerSpanIdentity({ provider: providerType }),
        ...ensureRunningAttributes,
      },
    });
  }

  // Include client app + machine context in the authenticate handshake
  // so daemon spans carry it even when the caller's OTLP export is
  // blocked (e.g. ad blockers on web clients).
  const tracingMetadata = {
    ...client.getTracingMetadata(),
    ...(client.getClientSurface() ? { app: client.getClientSurface() } : {}),
    ...(connectAttemptContext && {
      connectAttemptId: connectAttemptContext.connectAttemptId,
      connectAttemptTrigger: connectAttemptContext.connectAttemptTrigger,
    }),
  };

  let attempts = 0;
  const attempt = retry(
    async () => {
      attempts += 1;
      const attemptIndex = attempts;
      await OtelTracing.trace(
        SpanName.WEB_DAEMON_CONNECT_ATTEMPT,
        async () => {
          await connectThenAuthenticate(client, url, () =>
            client.authenticate({
              ...authParams,
              metadata: {
                tracing: tracingMetadata,
              },
            })
          );
        },
        {
          attributes: {
            [SpanAttribute.FACTORY_DAEMON_CONNECT_ATTEMPT_INDEX]: attemptIndex,
          },
        }
      );
    },
    {
      retries: maxRetries + 1,
      delay: RETRY_POLL_INTERVAL_MS,
      getDelay: () =>
        RETRY_POLL_INTERVAL_MS + Math.random() * RETRY_POLL_JITTER_MS,
      // The budget exists for a machine that is still booting. A rejection
      // the relay has classified as permanent (bad credential, wrong region)
      // will not change by polling, so it fails on the first attempt instead
      // of burning the caller's whole `maxRetries` budget.
      isRetryableError: isRetryableConnectionError,
    }
  );

  try {
    await attempt();
  } finally {
    OtelTracing.setActiveSpanAttributes({
      [SpanAttribute.FACTORY_DAEMON_CONNECT_ATTEMPTS]: attempts,
    });
    if (attempts > 0 && onAttempts) {
      // Observability must never change connection behavior: the observer runs
      // detached, so nothing it throws can replace the connection's outcome.
      void Promise.resolve(attempts)
        .then(onAttempts)
        .catch(() => {});
    }
  }
}
