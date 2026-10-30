import { OtelTracing, SpanAttribute, SpanName } from './deps';
import { retry } from './deps';
import { isRetryableConnectionError } from './session/connection-failure';

import type { DaemonClient } from './DaemonClient';
import type { ComputerConnectAttemptContext } from './types';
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
  maxRetries?: number;
  connectAttemptContext?: ComputerConnectAttemptContext;
  /** Reports attempts when at least one connect attempt ran. */
  onAttempts?: (attempts: number) => void;
}

export async function connectAndAuthenticate({
  client,
  url,
  authParams,
}: Omit<
  ConnectWithRetryParams,
  'ensureRunning' | 'maxRetries' | 'onAttempts'
>): Promise<void> {
  try {
    await client.connect(url);
    await client.authenticate(authParams);
  } catch (error) {
    client.disconnect();
    throw error;
  }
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
  maxRetries = DEFAULT_MAX_RETRIES,
  connectAttemptContext,
  onAttempts,
}: ConnectWithRetryParams): Promise<void> {
  if (ensureRunning) {
    await OtelTracing.trace(SpanName.COMPUTER_ENSURE_RUNNING, ensureRunning, {
      attributes: {
        ...(providerType && {
          [SpanAttribute.FACTORY_MACHINE_PROVIDER]: providerType,
        }),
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
          try {
            await client.connect(url);
            await client.authenticate({
              ...authParams,
              metadata: {
                tracing: tracingMetadata,
              },
            });
          } catch (error) {
            client.disconnect();
            throw error;
          }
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
    if (attempts > 0) {
      try {
        onAttempts?.(attempts);
      } catch {
        // Observability must never change connection behavior.
      }
    }
  }
}
