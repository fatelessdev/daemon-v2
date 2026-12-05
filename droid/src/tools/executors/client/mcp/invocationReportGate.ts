import { createHash } from 'node:crypto';

import {
  McpInvocationReportDropReason,
  Metric,
  Metrics,
} from '@factory/logging';
import { isFetchError } from '@factory/logging/errors';
import {
  CONNECTOR_RATE_LIMIT_DEFAULT_SECONDS,
  connectorRateLimitWaitSeconds,
} from '@factory/utils/connectors';

const UNAUTHORIZED_HOLD_MS = 10 * 60_000;

function countDropped(skipReason: McpInvocationReportDropReason): void {
  Metrics.addToCounter(Metric.MCP_TOOL_INVOCATION_REPORT_DROPPED_COUNT, 1, {
    skipReason,
  });
}

/**
 * Whether this process sends an MCP tool invocation report. Reports are one
 * per MCP call and best-effort, so a refusal is never retried: a 429 drops
 * every report for its Retry-After, held no shorter than the shared connector
 * default and no longer than its cap, and a 401 drops reports signed with
 * that credential for UNAUTHORIZED_HOLD_MS. A 401 is not always final (a deactivated org is
 * refused the same way and reactivation keeps the key), so the credential is
 * tried again after the hold. A 403 is not a credential verdict (an IP
 * allowlist refuses a valid key while the user is off VPN), so it holds
 * nothing. A report with no credential at all (signed out, or a BYOK exec
 * with no Factory login) is never sent, since it can only be refused. Each
 * dropped report is counted, never logged.
 */
class McpInvocationReportGate {
  private heldUntil = 0;

  private readonly refusedUntil = new Map<string, number>();

  admits(credential: string | undefined): boolean {
    if (credential === undefined) {
      countDropped(McpInvocationReportDropReason.NoCredential);
      return false;
    }
    const refusedUntil = this.refusedUntil.get(credential);
    if (refusedUntil !== undefined) {
      if (Date.now() < refusedUntil) {
        countDropped(McpInvocationReportDropReason.Unauthorized);
        return false;
      }
      this.refusedUntil.delete(credential);
    }
    if (Date.now() < this.heldUntil) {
      countDropped(McpInvocationReportDropReason.RateLimited);
      return false;
    }
    return true;
  }

  recordFailure(credential: string, error: unknown): void {
    if (!isFetchError(error)) return;
    const { status, headers } = error.response;
    if (status === 401) {
      this.refusedUntil.set(
        credential,
        Math.max(
          this.refusedUntil.get(credential) ?? 0,
          Date.now() + UNAUTHORIZED_HOLD_MS
        )
      );
      return;
    }
    if (status !== 429) return;
    const holdSeconds = Math.max(
      CONNECTOR_RATE_LIMIT_DEFAULT_SECONDS,
      connectorRateLimitWaitSeconds(headers.get('retry-after'))
    );
    this.heldUntil = Math.max(this.heldUntil, Date.now() + holdSeconds * 1000);
  }
}

/**
 * Keys a report's credential by a digest of the Authorization it bears, or
 * nothing when it bears none: every signed-in path sets Authorization.
 */
export function mcpInvocationReportCredential(
  headers: Record<string, string>
): string | undefined {
  const authorization = headers.Authorization ?? headers.authorization;
  if (!authorization) return undefined;
  return createHash('sha256').update(authorization).digest('hex');
}

const gate = new McpInvocationReportGate();

export function getMcpInvocationReportGate(): McpInvocationReportGate {
  return gate;
}
