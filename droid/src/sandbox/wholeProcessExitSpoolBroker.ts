import { logWarn } from '@factory/logging';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import type { ProcessEnv } from '@/sandbox/types';
import { getChildControlChannel } from '@/sandbox/wholeProcessControlChannel';

/**
 * Bounds how long a sealed child's exit waits on its supervisor, which only
 * writes a file or spawns the courier.
 */
const EXIT_SPOOL_REQUEST_TIMEOUT_MS = 5_000;

/**
 * Supervisor-side handler for a sealed child's exit spool requests. The
 * spool sits on the sandbox deny-write floor because the courier attaches
 * credentials and signals processes on its word, so the child cannot seal
 * its own; it asks the supervisor instead. The frame is validated with the
 * spool's own request schema, then submitted through the process-local spool
 * host, which in a sealed intermediate supervisor forwards it one more hop.
 */
export async function handleWholeProcessExitSpoolRequest(
  payload: unknown
): Promise<void> {
  const [{ ExitSpoolRequestSchema }, { submitExitSpoolRequest }] =
    await Promise.all([
      import('@/services/exitCourier/schemas'),
      import('@/services/exitCourier/ExitSpool'),
    ]);
  await submitExitSpoolRequest(ExitSpoolRequestSchema.parse(payload));
}

/** Routes the sealed child's exit spool requests to its supervisor. */
export async function installWholeProcessExitSpoolBroker(
  env: ProcessEnv
): Promise<void> {
  const channel = getChildControlChannel(env);
  if (!channel) {
    return;
  }
  const { setExitSpoolHost } = await import('@/services/exitCourier/ExitSpool');
  setExitSpoolHost(async (request) => {
    try {
      await channel.request(
        'exit_spool',
        request,
        EXIT_SPOOL_REQUEST_TIMEOUT_MS
      );
    } catch (error) {
      logWarn('[Sandbox] Whole-process exit spool request was not applied', {
        operation: request.operation,
        reason: getErrorKind(error),
      });
    }
  });
}
