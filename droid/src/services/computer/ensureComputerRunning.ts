import { z } from 'zod';

import { BackendRoute } from '@factory/common/api/backend';
import { ComputerRestartMode } from '@factory/common/api/v0/computers';
import { COMPUTER_POLICY_DISABLED_ERROR_TYPE } from '@factory/common/organization-computers';
import {
  ConnectionFailureError,
  ConnectionFailureReason,
} from '@factory/daemon-sdk/session';
import { HttpStatusCode, isFetchError } from '@factory/logging/errors';

import { BackendClient } from '@/api/BackendClient';
import type { ComputerRebootResult } from '@/services/machines/types';

const WAKE_DEDUPE_WINDOW_MS = 60_000;

const SANDBOX_RATE_LIMIT_ERROR_TYPE = 'SANDBOX_RATE_LIMIT';

const DEFAULT_SANDBOX_SESSION_LIMIT = 20;

const WakeErrorBodySchema = z.object({
  detail: z.string().trim().min(1).optional().catch(undefined),
  metadata: z
    .object({
      errorType: z.string().optional().catch(undefined),
      limit: z.number().int().positive().optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
});

const inFlightWakes = new Map<
  string,
  { id: symbol; promise: Promise<{ wasRestarted: boolean }> }
>();

const recentWakes = new Map<string, ReturnType<typeof setTimeout>>();

/** A new disconnected recovery episode cannot reuse a completed wake. */
export function forgetCompletedComputerWake(computerId: string): void {
  clearTimeout(recentWakes.get(computerId));
  recentWakes.delete(computerId);
}

/**
 * POST to the restart endpoint for a managed computer to wake it from hibernation.
 * This must be called before attempting a WebSocket connection to managed computers.
 * Reports whether the sandbox was actually cold-started so callers can
 * distinguish warm reconnects from restarts (e.g. connect SLI start type).
 */
export async function ensureComputerRunning(
  computerId: string
): Promise<{ wasRestarted: boolean }> {
  const response = await new BackendClient().request({
    route: BackendRoute.RestartComputer,
    params: { computerId },
  });
  const data = (await response.json()) as { wasRestarted?: boolean };
  return { wasRestarted: data.wasRestarted === true };
}

function parseWakeErrorBody(
  text: unknown
): z.infer<typeof WakeErrorBodySchema> | null {
  if (typeof text !== 'string') return null;
  try {
    const result = WakeErrorBodySchema.safeParse(JSON.parse(text));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

const WAKE_FAILURE_MESSAGES = {
  [ConnectionFailureReason.ComputeLimitExceeded]:
    'Your organization has hit its compute limit.',
  [ConnectionFailureReason.ComputerSessionLimitExceeded]:
    'Your organization has reached its active Cloud session limit.',
  [ConnectionFailureReason.ComputerPolicyDisabled]:
    'Your organization does not allow this computer to run.',
} as const;

function failure(
  reason: keyof typeof WAKE_FAILURE_MESSAGES,
  cause: Error,
  { message }: { message: string | undefined }
): ConnectionFailureError {
  return new ConnectionFailureError(reason, {
    retryable: false,
    cause,
    message: message ?? WAKE_FAILURE_MESSAGES[reason],
  });
}

function toWakeFailure(error: unknown): ConnectionFailureError | null {
  if (!isFetchError(error)) return null;
  const body = parseWakeErrorBody(error.metadata?.errorMessage);
  const status = error.response.status;
  if (status === HttpStatusCode.PaymentRequired) {
    return failure(ConnectionFailureReason.ComputeLimitExceeded, error, {
      message: body?.detail,
    });
  }
  if (
    status === HttpStatusCode.RateLimitExceeded &&
    body?.metadata?.errorType === SANDBOX_RATE_LIMIT_ERROR_TYPE
  ) {
    const limit = body.metadata.limit ?? DEFAULT_SANDBOX_SESSION_LIMIT;
    return failure(
      ConnectionFailureReason.ComputerSessionLimitExceeded,
      error,
      {
        message: `You have reached the maximum of ${limit} active Cloud sessions. Close unused Cloud sessions and try again in a few minutes.`,
      }
    );
  }
  if (
    status === HttpStatusCode.Forbidden &&
    body?.metadata?.errorType === COMPUTER_POLICY_DISABLED_ERROR_TYPE
  ) {
    return failure(ConnectionFailureReason.ComputerPolicyDisabled, error, {
      message: body.detail,
    });
  }
  return null;
}

/**
 * {@link ensureComputerRunning} for a user action in the Droids view. Callers
 * share one in-flight request per computer, and a success suppresses further
 * wakes for a minute, so several quick starts send one restart. Failures are
 * not remembered. Plan, session-limit and policy refusals become
 * non-retryable connection failures that carry a readable message.
 */
export async function wakeComputer(
  computerId: string
): Promise<{ wasRestarted: boolean }> {
  if (recentWakes.has(computerId)) return { wasRestarted: false };
  const inFlight = inFlightWakes.get(computerId);
  if (inFlight) return inFlight.promise;

  const id = Symbol(computerId);
  const promise = (async () => {
    try {
      const result = await ensureComputerRunning(computerId);
      if (inFlightWakes.get(computerId)?.id === id) {
        const timer = setTimeout(
          () => recentWakes.delete(computerId),
          WAKE_DEDUPE_WINDOW_MS
        );
        timer.unref();
        recentWakes.set(computerId, timer);
      }
      return result;
    } catch (error) {
      throw toWakeFailure(error) ?? error;
    } finally {
      if (inFlightWakes.get(computerId)?.id === id) {
        inFlightWakes.delete(computerId);
      }
    }
  })();
  inFlightWakes.set(computerId, { id, promise });
  return promise;
}

/**
 * Force reboots an E2B computer: every process on it stops. The backend
 * answers once the computer is back or its recovery deadline passed (503).
 * A reboot ends the computer's current run, so the wake dedupe is cleared
 * for the next connect to send its own wake.
 */
export async function rebootComputer(
  computerId: string
): Promise<ComputerRebootResult> {
  try {
    await new BackendClient().request({
      route: BackendRoute.RestartComputer,
      params: { computerId },
      init: {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: ComputerRestartMode.Reboot }),
      },
    });
    return { ok: true };
  } catch (error) {
    if (!isFetchError(error)) {
      return {
        ok: false,
        status: undefined,
        message: error instanceof Error ? error.message : String(error),
      };
    }
    return {
      ok: false,
      status: error.response.status,
      message:
        parseWakeErrorBody(error.metadata?.errorMessage)?.detail ??
        error.message,
    };
  } finally {
    forgetCompletedComputerWake(computerId);
  }
}

/** Reset wake dedupe state. Only intended for tests. */
export function _resetComputerWakesForTesting(): void {
  for (const timer of recentWakes.values()) clearTimeout(timer);
  recentWakes.clear();
  inFlightWakes.clear();
}
