import { BackendTargetType } from '@factory/common/api/backend';
import {
  getActiveOrganizationId,
  getAuthedUser,
  getPremBaseHost,
} from '@factory/runtime/auth';

import type { RuntimeAuthConfig } from '@factory/runtime/auth';

const MAX_CAUSE_DEPTH = 4;

/**
 * The organization the daemon's credentials act for: the one selected in the
 * app, else the one the identity itself names; `undefined` without either.
 */
export async function resolveActiveOrganizationId(
  runtimeAuthConfig: RuntimeAuthConfig
): Promise<string | undefined> {
  return (
    (await getActiveOrganizationId(runtimeAuthConfig)) ??
    (await getAuthedUser(runtimeAuthConfig))?.orgId
  );
}

/**
 * Picks the backend that owns the recipient's inbox. Direct Prem routing is
 * selected only from the advertised `premBaseHostV2` hint, never from the
 * legacy `isOnPrem` flag (which CLI discovery no longer sends); without the
 * hint the regional backend owns the route, as with every other CLI request.
 */
export async function resolveAttentionBackendTarget(
  runtimeAuthConfig: RuntimeAuthConfig
): Promise<BackendTargetType> {
  const premBaseHost = await getPremBaseHost(runtimeAuthConfig);
  return premBaseHost ? BackendTargetType.Prem : BackendTargetType.Global;
}

/**
 * Finds the HTTP status behind an api-client failure. `FactoryApiClient`
 * wraps every failure in `MetaError('Network error', { cause })`, so the
 * `ApiError.statusCode` sits one or more `cause` hops down.
 */
export function getHttpStatus(error: unknown): number | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) {
      return undefined;
    }
    if ('statusCode' in current && typeof current.statusCode === 'number') {
      return current.statusCode;
    }
    if (
      'metadata' in current &&
      typeof current.metadata === 'object' &&
      current.metadata !== null &&
      'statusCode' in current.metadata &&
      typeof current.metadata.statusCode === 'number'
    ) {
      return current.metadata.statusCode;
    }
    current = 'cause' in current ? current.cause : undefined;
  }
  return undefined;
}

/** Network failures and 408/429/5xx are worth another attempt; other 4xx are permanent. */
export function isRetryableStatus(status: number | undefined): boolean {
  return (
    status === undefined || status === 408 || status === 429 || status >= 500
  );
}

/**
 * Longest prefix of `items` whose JSON array form fits in `budgetBytes`, so a
 * count-capped batch or snapshot never trips the ingest routes' body cap and
 * gets dropped whole. Never empty: the first item always goes, so a single
 * oversized entry fails alone instead of blocking everything queued behind it.
 */
export function takeWithinByteBudget<T>(
  items: readonly T[],
  budgetBytes: number
): T[] {
  const taken: T[] = [];
  let usedBytes = '[]'.length;
  for (const item of items) {
    const separatorBytes = taken.length === 0 ? 0 : ','.length;
    const itemBytes =
      Buffer.byteLength(JSON.stringify(item), 'utf8') + separatorBytes;
    if (taken.length > 0 && usedBytes + itemBytes > budgetBytes) {
      break;
    }
    usedBytes += itemBytes;
    taken.push(item);
  }
  return taken;
}
