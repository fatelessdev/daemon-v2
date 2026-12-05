import { getComputerSpanIdentity } from './computer-connect-sli';
import {
  type DaemonClient,
  onDaemonClientConnectionChange,
} from './DaemonClient';
import { logWarn, OtelTracing, retry } from './deps';
import { DaemonClientErrorCode, SpanAttribute, SpanName } from './enums';
import { DaemonClientError, RelayConnectionError } from './errors';
import {
  failureReasonFromCloseCode,
  isComputerOfflineError,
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

/** Progress of the one wake after an attempt finds the machine gone. */
enum SecondWake {
  Unused = 'unused',
  Due = 'due',
  Spent = 'spent',
}

interface ConnectWithRetryParams {
  client: DaemonClient;
  url: string;
  authParams: DaemonAuthenticateRequestParams;
  /**
   * Wakes the machine: called before the first connection attempt and, with
   * `wakeAgainWhenGone`, once more before the attempt after the first one
   * that finds the machine gone, with the time that attempt failed. Nothing
   * the machine sent before then shows it is up.
   */
  ensureRunning?: (goneAt?: number) => Promise<void>;
  /**
   * Whether an attempt that finds the machine gone leads to the second
   * `ensureRunning` call. Off by default. The relay also loses machines that
   * are still running, so a caller turns it on only when that call resumes a
   * paused machine without waiting for its daemon or restarting it: the
   * attempts after the call do the waiting.
   */
  wakeAgainWhenGone?: boolean;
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
  'ensureRunning' | 'wakeAgainWhenGone' | 'maxRetries' | 'onAttempts'
>): Promise<void> {
  await connectThenAuthenticate(client, url, () =>
    client.authenticate(authParams)
  );
}

/**
 * Ensure a machine is running, then connect and authenticate a DaemonClient,
 * retrying the connect+authenticate cycle on failure.
 *
 * `ensureRunning` is called before the retry loop, and retries poll at a
 * fixed interval while the machine finishes booting. With
 * `wakeAgainWhenGone`, when an attempt finds the machine gone (relay offline
 * or disconnected, or the socket closed before authenticating), the next
 * attempt calls `ensureRunning` again first, with the time of that failure:
 * a machine paused just before the first call never comes back by polling.
 * Only once, because a wake can take minutes. A failing first call fails
 * the connect. A failing second call is logged and the attempts go on: the
 * relay may have lost the machine only for a moment, and the failure that
 * led to the wake still decides how the connect ends.
 *
 * Designed for headless callers (backend delegation, CLI) that don't have
 * a higher-level reconnection layer like DaemonSessionController.
 */
export async function connectWithRetry({
  client,
  url,
  authParams,
  ensureRunning,
  wakeAgainWhenGone = false,
  providerType,
  ensureRunningAttributes,
  maxRetries = DEFAULT_MAX_RETRIES,
  connectAttemptContext,
  onAttempts,
}: ConnectWithRetryParams): Promise<void> {
  let attempts = 0;
  const wake = ensureRunning
    ? (goneAt?: number) =>
        OtelTracing.trace(
          SpanName.COMPUTER_ENSURE_RUNNING,
          () => ensureRunning(goneAt),
          {
            attributes: {
              ...getComputerSpanIdentity({ provider: providerType }),
              ...ensureRunningAttributes,
              // Tells the second wake's span apart from the first.
              ...(goneAt !== undefined && {
                [SpanAttribute.FACTORY_DAEMON_CONNECT_ATTEMPT_INDEX]:
                  attempts + 1,
              }),
            },
          }
        )
    : undefined;
  await wake?.();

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

  let secondWake = wakeAgainWhenGone ? SecondWake.Unused : SecondWake.Spent;
  let foundGoneAt: number | undefined;
  const attempt = retry(
    async () => {
      if (secondWake === SecondWake.Due) {
        secondWake = SecondWake.Spent;
        try {
          await wake?.(foundGoneAt);
        } catch (error) {
          logWarn('[Daemon] Wake after the computer went away failed', {
            cause: error,
          });
        }
      }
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
      onBeforeRetry: (error) => {
        if (
          secondWake === SecondWake.Unused &&
          (isComputerOfflineError(error) || isTransportNotConnected(error))
        ) {
          secondWake = SecondWake.Due;
          foundGoneAt = Date.now();
        }
      },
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
