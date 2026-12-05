import { BackendRoute } from '@factory/common/api/backend';
import {
  SandboxEnvironmentSchema,
  ListSandboxEnvironmentsResponseSchema,
} from '@factory/common/api/v0/environments';
import { isFetchError, MetaError } from '@factory/logging/errors';

import { parseFailureMetadata } from '@/api/automation';
import { BackendClient } from '@/api/BackendClient';

import type { SandboxEnvironment } from '@factory/common/api/v0/environments';

interface SandboxEnvironmentCatalogOptions {
  /**
   * List the Environments a service account can launch instead of the caller's
   * own. The backend admits this only for a human who may use the
   * account, through resolveEffectiveOwner; other callers receive 403, never caller fallback.
   */
  serviceAccountId?: string;
  /** Fail unsent when signed out instead of sending without a credential. */
  requireCredentials?: boolean;
  /** Cancels the request before its deadline, e.g. when the tool call stops. */
  signal?: AbortSignal;
}

// The backend resolves repository access, builds, and source availability per
// Environment before answering, so a healthy list routinely takes 4-9 s.
const REQUEST_TIMEOUT_MS = 30_000;

function requestSignal(signal: AbortSignal | undefined): AbortSignal {
  const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

/** List the Factory Environments the caller can launch Computers from. */
export async function listSandboxEnvironments(
  options: SandboxEnvironmentCatalogOptions = {}
): Promise<SandboxEnvironment[]> {
  const response = await new BackendClient().request({
    route: BackendRoute.ListSandboxEnvironments,
    query:
      options.serviceAccountId === undefined
        ? undefined
        : new URLSearchParams({ serviceAccountId: options.serviceAccountId }),
    init: { signal: requestSignal(options.signal) },
    requireCredentials: options.requireCredentials,
  });
  const result = ListSandboxEnvironmentsResponseSchema.safeParse(
    await response.json()
  );
  if (!result.success) {
    throw new MetaError('Invalid Factory Environment list response', {
      ...parseFailureMetadata(result.error),
      reason: 'invalid_response',
    });
  }
  return result.data.environments;
}

/** Reads one Factory Environment; null when it no longer exists. */
export async function getSandboxEnvironment(
  sandboxEnvironmentId: string
): Promise<SandboxEnvironment | null> {
  try {
    const response = await new BackendClient().request({
      route: BackendRoute.GetSandboxEnvironment,
      params: { sandboxEnvironmentId },
      init: { signal: requestSignal(undefined) },
    });
    const data = await response.json();
    const result = SandboxEnvironmentSchema.safeParse(data);
    if (!result.success) {
      throw new MetaError(
        'Invalid Factory Environment response',
        parseFailureMetadata(result.error)
      );
    }
    return result.data;
  } catch (error) {
    if (isFetchError(error) && error.response.status === 404) return null;
    throw error;
  }
}
