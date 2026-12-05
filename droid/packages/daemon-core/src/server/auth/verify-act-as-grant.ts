import {
  VerifyActAsGrantRequest,
  VerifyActAsGrantResponse,
} from '@factory/common/api/act-as-grants';
import { logWarn } from '@factory/logging';
import { retry } from '@factory/utils/function';

import {
  FactoryApiClient,
  isApiTransportFailure,
} from '../../services/ApiClient';

import type { RuntimeAuthConfig } from '@factory/runtime/auth';

/**
 * A host that resumes from hibernation still holds keep-alive sockets the
 * backend closed while it slept; the first fetch reuses one and fails before
 * any response arrives, and the runtime evicts it, so one retry gets a fresh
 * connection.
 */
const VERIFY_ATTEMPTS = 2;

/**
 * Verify an act-as grant against the backend, authenticated as the daemon's
 * own service account (via `runtimeAuthConfig`). Returns the operator + SA the
 * grant binds to.
 *
 * Kept in its own module so callers reach it across a module boundary, which
 * lets tests stub the backend round-trip via `vi.mock` instead of threading a
 * test-only dependency through production options.
 */
export async function verifyActAsGrantViaBackend({
  grant,
  runtimeAuthConfig,
  reverify = false,
  sharedSessionScope = false,
}: {
  grant: string;
  runtimeAuthConfig: RuntimeAuthConfig;
  /**
   * Declares that this daemon enforces the shared-session scope of a grant
   * presented as `sharedSessionGrant`, the member role in that scope
   * included. Sent only when true, so backends that predate the field never
   * see it.
   */
  sharedSessionScope?: boolean;
  /**
   * Set for the daemon's periodic re-verification of an already-connected
   * act-as session. Tells the backend to ignore the short connect TTL while
   * still enforcing revocation / SA-active / operator-role checks.
   */
  reverify?: boolean;
}): Promise<VerifyActAsGrantResponse> {
  const client = new FactoryApiClient(runtimeAuthConfig);
  // A verification POST reads state and mints nothing, so replaying it
  // after a transport failure is safe.
  const response = await retry(
    () =>
      client.request<VerifyActAsGrantResponse, VerifyActAsGrantRequest>(
        '/api/v0/act-as-grants/verify',
        {
          method: 'POST',
          body: {
            grant,
            reverify,
            ...(sharedSessionScope &&
              ({
                sharedSessionScope,
                enforcesMemberRoles: true,
              } satisfies Pick<
                VerifyActAsGrantRequest,
                'sharedSessionScope' | 'enforcesMemberRoles'
              >)),
          },
        }
      ),
    {
      retries: VERIFY_ATTEMPTS,
      isRetryableError: isApiTransportFailure,
      logRetryWarnings: false,
      onRetry: (error, attempt) => {
        // `onRetry` also fires for the final failure, which the caller reports.
        if (attempt >= VERIFY_ATTEMPTS) return;
        logWarn(
          '[Daemon] Retrying act-as grant verification after transport failure',
          {
            cause: error,
            attempt,
          }
        );
      },
    }
  )();
  return response.data;
}
