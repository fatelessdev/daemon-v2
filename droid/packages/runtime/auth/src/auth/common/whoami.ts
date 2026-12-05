/**
 * Shared `GET /api/cli/whoami` request used by every credential-verification
 * path (API key, WorkOS region hydration, daemon client authorization).
 */

import { WhoamiResponseSchema } from '@factory/common/api/cli';
import {
  ACTIVE_ORGANIZATION_HEADER,
  SESSION_ATTRIBUTION_HEADER,
  WHOAMI_EXTENDED_RESPONSE_HEADER,
} from '@factory/droid-sdk-core/protocol/droid';

import { WHOAMI_TIMEOUT_MS } from './constants';
import { WhoamiBodyError } from './errors';
import { parseJsonResponse } from './parse-response';

import type { IdentityRequestParams, WhoamiResult } from './types';

/** The headers that present a credential in its requested organization. */
export function credentialHeaders({
  credential,
  activeOrganizationId,
}: Pick<IdentityRequestParams, 'credential' | 'activeOrganizationId'>): Record<
  string,
  string
> {
  return {
    Authorization: `Bearer ${credential}`,
    ...(activeOrganizationId && {
      [ACTIVE_ORGANIZATION_HEADER]: activeOrganizationId,
    }),
  };
}

/**
 * Resolve the identity behind a bearer credential.
 *
 * Transport failures and malformed successful responses throw; non-2xx
 * statuses are returned for the caller to interpret.
 */
export async function fetchWhoami({
  baseUrl,
  credential,
  activeOrganizationId,
  attribution,
  signal,
}: IdentityRequestParams): Promise<WhoamiResult> {
  const deadline = AbortSignal.timeout(WHOAMI_TIMEOUT_MS);
  const response = await fetch(`${baseUrl}/api/cli/whoami`, {
    method: 'GET',
    headers: {
      ...credentialHeaders({ credential, activeOrganizationId }),
      [WHOAMI_EXTENDED_RESPONSE_HEADER]: 'true',
      ...(attribution && { [SESSION_ATTRIBUTION_HEADER]: attribution }),
    },
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });

  if (!response.ok) {
    // The status is the answer; an unread body that cannot be discarded
    // must not replace it.
    void response.body?.cancel().catch(() => undefined);
    return { ok: false, status: response.status };
  }

  try {
    const text = await response.text();
    return {
      ok: true,
      data: parseJsonResponse(text, WhoamiResponseSchema, 'whoami response'),
    };
  } catch (cause) {
    const message =
      cause instanceof Error ? cause.message : 'Invalid whoami response';
    throw new WhoamiBodyError(message, { cause });
  }
}
