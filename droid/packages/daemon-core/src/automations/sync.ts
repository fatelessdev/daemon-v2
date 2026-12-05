/**
 * Automation sync service.
 *
 * Handles syncing local automations to the backend API and uploading
 * visual content through the backend (which has S3 access).
 */

import { z } from 'zod';

import {
  AutomationSyncResponseSchema,
  AutomationSyncOrganizationPauseEpochsSchema,
} from '@factory/common/api/backend';
import {
  logException,
  logInfo,
  logWarn,
  logWarnOnce,
  MetaError,
} from '@factory/logging';
import {
  getCustomerPremOrigin,
  getRegion,
  resolveCliApiBaseUrl,
} from '@factory/runtime/auth';
import {
  AirgapBlockedError,
  CUSTOMER_DEPLOYMENT_REQUEST_POLICY,
  redactedZodIssues,
} from '@factory/utils/api';
import { retry } from '@factory/utils/function';

import { resolveRequestAuth } from '../services/ApiClient';
import { MAX_SYNC_REQUEST_BYTES } from './constants';
import { RunReportDelivery } from './enums';
import { RawAutomationSyncResponseSchema } from './schemas';

import type { SyncResult } from './types';
import type {
  AutomationSyncEntry,
  AutomationSyncRequest,
} from '@factory/common/api/backend';
import type {
  RecordRunDeliveryRequest,
  RecordRunFailureRequest,
  RecordRunVerdictRequest,
} from '@factory/common/api/v0/automations';
import type { AutomationChainSource } from '@factory/common/automations';
import type { RuntimeAuthConfig } from '@factory/runtime/auth';

// =============================================================================
// Sync Functions
// =============================================================================

const RUN_FAILURE_REPORT_MAX_ATTEMPTS = 3;
const RUN_FAILURE_REPORT_RETRY_BASE_MS = 250;
/**
 * A 503 is the backend refusing a run report's write for now (an
 * organization's automation records moving between stores, or a rollout
 * switch it cannot read), which outlasts a network blip. Such a report is
 * retried for one and a half to three minutes, longer than the backend's
 * 30-second routing hold and the outbox drain that follows it.
 */
const RUN_REPORT_REFUSAL_MAX_ATTEMPTS = 10;
const RUN_REPORT_REFUSAL_RETRY_BASE_MS = 2_000;
const RUN_REPORT_REFUSAL_RETRY_MAX_MS = 30_000;

export function getResponseStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  let statusCode: unknown;
  if ('statusCode' in error) {
    statusCode = error.statusCode;
  } else if (
    'metadata' in error &&
    typeof error.metadata === 'object' &&
    error.metadata !== null &&
    'statusCode' in error.metadata
  ) {
    statusCode = error.metadata.statusCode;
  }
  if (typeof statusCode === 'number') {
    return statusCode;
  }
  if (typeof statusCode === 'string' && /^\d+$/.test(statusCode)) {
    return Number(statusCode);
  }
  return undefined;
}

function shouldRetryRunFailureReport(error: unknown): boolean {
  const statusCode = getResponseStatus(error);
  return (
    statusCode === undefined ||
    statusCode === 408 ||
    statusCode === 429 ||
    statusCode >= 500
  );
}

function isRefusedRunReport(error: unknown): boolean {
  return getResponseStatus(error) === 503;
}

/**
 * Refusals that sending the report again cannot change: the backend judged
 * the report itself. Anything else, including a 401 that the next sign-in
 * fixes, is worth another attempt.
 */
const TERMINAL_RUN_REPORT_STATUSES: ReadonlySet<number> = new Set([
  400, 403, 404, 409, 422,
]);

export function isTerminalRunReportStatus(
  statusCode: number | undefined
): boolean {
  return (
    statusCode !== undefined && TERMINAL_RUN_REPORT_STATUSES.has(statusCode)
  );
}

/**
 * Whether a failed run report is one the backend would refuse again
 * (`isTerminalRunReportStatus`), as opposed to a dropped connection, a
 * throttle, a 5xx, or a 401 that a later attempt may get through.
 */
export function isFinalRunReportRefusal(error: unknown): boolean {
  return isTerminalRunReportStatus(getResponseStatus(error));
}

/**
 * Send a run report the backend applies idempotently, so resending it is
 * safe: a transient failure (no response, 408, 429, a 5xx) is retried
 * briefly, a 503 refusal for longer (`RUN_REPORT_REFUSAL_MAX_ATTEMPTS`).
 */
async function sendRunReportWithRetry(
  send: () => Promise<void>
): Promise<void> {
  await retry(send, {
    retries: (error) =>
      isRefusedRunReport(error)
        ? RUN_REPORT_REFUSAL_MAX_ATTEMPTS
        : RUN_FAILURE_REPORT_MAX_ATTEMPTS,
    delay: RUN_FAILURE_REPORT_RETRY_BASE_MS,
    exponentialBackoff: true,
    getDelay: (error, attempt, baseDelay) => {
      const delay = isRefusedRunReport(error)
        ? Math.min(
            RUN_REPORT_REFUSAL_RETRY_BASE_MS * 2 ** (attempt - 1),
            RUN_REPORT_REFUSAL_RETRY_MAX_MS
          )
        : baseDelay;
      return delay * (0.5 + Math.random() * 0.5);
    },
    isRetryableError: shouldRetryRunFailureReport,
  })();
}

/**
 * Resolve the API base URL for a write-back. Airgap vetoes every write-back,
 * as `prepareApiRequest` does for the CLI. A customer deployment serves the
 * automation sync and run reports itself, so its daemon writes back to the
 * deployment and never to a hosted host. Otherwise the threaded
 * `backendUrl` is the static global host, but the backend refuses writes for
 * region-pinned orgs before any automation logic runs
 * (`assertOrgRegionMatchesEnv` -> 451), so every call must route to the org's
 * own region the way `FactoryApiClient.request` does. Falls back to the
 * passed URL when region resolution fails, so an auth/whoami outage degrades
 * to today's behavior instead of dropping the write (AUT-1987).
 */
async function resolveWriteBackBaseUrl(
  backendUrl: string,
  runtimeAuthConfig: RuntimeAuthConfig
): Promise<string> {
  const customerOrigin = getCustomerPremOrigin(runtimeAuthConfig);
  if (runtimeAuthConfig.airgapEnabled) {
    throw new AirgapBlockedError(customerOrigin ?? backendUrl);
  }
  if (customerOrigin) return customerOrigin;
  try {
    const region = await getRegion(runtimeAuthConfig);
    return resolveCliApiBaseUrl(runtimeAuthConfig, region) || backendUrl;
  } catch (error) {
    logWarn(
      '[Automation] Automation write-back region resolution failed; using default',
      {
        cause: error,
      }
    );
    return backendUrl;
  }
}

/** The fetch policy of a write-back: the customer deployment's, on one. */
function writeBackRequestPolicy(
  runtimeAuthConfig: RuntimeAuthConfig | undefined
): Pick<RequestInit, 'redirect' | 'credentials'> {
  return runtimeAuthConfig && getCustomerPremOrigin(runtimeAuthConfig)
    ? CUSTOMER_DEPLOYMENT_REQUEST_POLICY
    : {};
}

/**
 * The body of a failed write-back, for its error. A customer deployment's
 * body may carry its secrets or user content, so on one only the status is
 * kept, as `customFetch` reports a customer request, and the unread body is
 * cancelled to free the connection.
 */
async function readWriteBackFailureBody(
  response: Response,
  runtimeAuthConfig: RuntimeAuthConfig | undefined
): Promise<string | undefined> {
  if (runtimeAuthConfig && getCustomerPremOrigin(runtimeAuthConfig)) {
    await response.body?.cancel();
    return undefined;
  }
  return await response.text();
}

/**
 * Upload a visual HTML snapshot to the backend for S3 storage. The upload * rewrites the same key and run-record pointer, so it is resent like a
 * session-backed failure report (`sendRunReportWithRetry`).
 *
 * Resolves the auth token internally; callers must thread the backend URL
 * (this package has no direct env access — see PR #12549).
 */
export async function uploadVisualToBackend(
  automationUuid: string,
  sessionId: string,
  visualContent: string,
  backendUrl: string,
  runtimeAuthConfig: RuntimeAuthConfig
): Promise<boolean> {
  // A customer deployment has no visual store; the snapshot stays on disk.
  // The publisher checks the deployment before calling, so reaching this
  // guard is a caller that did not; once per process is enough to say so.
  if (getCustomerPremOrigin(runtimeAuthConfig)) {
    logWarnOnce(
      'visual-upload-customer-deployment',
      '[Automation] Visual upload skipped: customer deployments keep visuals local'
    );
    return false;
  }
  const authHeaders = await resolveRequestAuth(runtimeAuthConfig);
  if (!authHeaders.Authorization) {
    logWarn('[Automation] Visual upload skipped: no auth token');
    return false;
  }

  const baseUrl = await resolveWriteBackBaseUrl(backendUrl, runtimeAuthConfig);
  await sendRunReportWithRetry(async () => {
    const response = await fetch(
      `${baseUrl}/api/automations/${automationUuid}/visual`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders,
        },
        body: JSON.stringify({ sessionId, visualContent }),
      }
    );

    if (!response.ok) {
      const errorText = await readWriteBackFailureBody(
        response,
        runtimeAuthConfig
      );
      logWarn('[Automation] Visual upload failed', {
        statusCode: response.status,
        errorMessage: errorText,
      });
      throw new MetaError('Visual upload failed', {
        statusCode: response.status,
        errorMessage: errorText,
      });
    }
  });

  logInfo('[Automation] Visual uploaded to backend', {
    automationId: automationUuid,
    sessionId,
  });
  return true;
}

/**
 * Persist a local run failure as an automation run record.
 *
 * Two callers: pre-session dispatch failures (`dispatch_skipped`,
 * `dispatch_failed`, `dispatch_exception`; no sessionId, the backend creates
 * a standalone record) and in-session failures observed by the run-outcome
 * tracker (`agent_error`, `closed_before_completion`; sessionId keys the
 * failure onto the session's existing run record). Without this these
 * failures would emit metrics only and never reach Firestore/BigQuery — and
 * the session-backed ones would keep rendering as settled successes in run
 * history. Session-backed reports are resent with the same payload
 * (`sendRunReportWithRetry`: briefly after a transient failure, for minutes
 * after a 503 refusal); pre-session reports stay single-attempt because
 * `recordPreSessionFailure` mints a fresh record per call, so a retry would
 * duplicate the run. Best-effort: resolves auth internally and returns
 * quietly when unauthenticated, saying so (`RunReportDelivery`) for the
 * caller that keeps a marker to retry from.
 */
export async function recordRunFailureToBackend(
  automationUuid: string,
  params: {
    failureReason: string;
    triggerSource?: string;
    /**
     * Present for in-session failures (agent_error, closed_before_completion):
     * keys the backend run record to the session so the failure lands on the
     * same row the droid-status webhooks created, instead of a new record.
     */
    sessionId?: string;
    errorMessage?: string;
    /**
     * Where the failed run executed. Omitted only by callers that predate
     * the field; the backend defaults those to 'local'.
     */
    executionLocation?: 'local' | 'remote';
    /**
     * The daemon's live verdict: whether the session produced at least one
     * assistant message. Only meaningful with `sessionId`.
     */
    hadAssistantResponse?: boolean;
    /**
     * The report comes from the restart sweep: the run was found ended, not
     * watched ending. Only meaningful with `sessionId`.
     */
    recovered?: boolean;
    /**
     * The source run that started this one, for a chain-started run. Only
     * meaningful with `sessionId`: for a routed org this report is what
     * creates the hosted run record, and nothing else can attribute it.
     */
    chainSource?: AutomationChainSource;
    /** The dispatcher's reservation receipt a chain-started run carries. Only meaningful with `sessionId`. */
    reservationId?: string;
    /**
     * The run's final assistant message, for the runs chained after this
     * one; only meaningful with `sessionId`, and sent only for automations
     * the backend named as chain sources (see `SyncResult.chainSources`).
     */
    finalOutput?: string;
    /** The output stays on this machine; sent in place of `finalOutput`. */
    finalOutputWithheld?: boolean;
  },
  backendUrl: string,
  runtimeAuthConfig: RuntimeAuthConfig
): Promise<RunReportDelivery> {
  // `failureReason`/`triggerSource` are typed as plain strings on this side
  // because the daemon reports classes the shared enum may not list yet; the
  // route validates them. Everything else is checked against the shared
  // contract so a field rename on either side fails to compile.
  const body: Omit<RecordRunFailureRequest, 'failureReason' | 'triggerSource'> &
    Record<'failureReason' | 'triggerSource', string | undefined> = {
    failureReason: params.failureReason,
    triggerSource: params.triggerSource,
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    ...(params.errorMessage ? { errorMessage: params.errorMessage } : {}),
    ...(params.executionLocation
      ? { executionLocation: params.executionLocation }
      : {}),
    ...(params.hadAssistantResponse !== undefined
      ? { hadAssistantResponse: params.hadAssistantResponse }
      : {}),
    ...(params.sessionId && params.recovered ? { recovered: true } : {}),
    ...(params.sessionId && params.chainSource ? params.chainSource : {}),
    ...(params.sessionId && params.reservationId !== undefined
      ? { reservationId: params.reservationId }
      : {}),
    ...(params.sessionId && params.finalOutput !== undefined
      ? { finalOutput: params.finalOutput }
      : {}),
    ...(params.sessionId && params.finalOutputWithheld
      ? { finalOutputWithheld: true }
      : {}),
  };
  const authHeaders = await resolveRequestAuth(runtimeAuthConfig);
  if (!authHeaders.Authorization) {
    // Quiet no-op, matching the sibling write-backs above. An unauthenticated
    // daemon is a distinct condition from a delivery the backend dropped, and
    // it has distinct remediation (sign in). Throwing here would make both
    // callers count it as AUTOMATION_RUN_FAILURE_REPORT_REJECTED — a counter
    // documented as expected-zero and alertable — which production hits ~30
    // times per 14 days across 13 hosts, permanently reddening that alert.
    logWarn('[Automation] Run-failure record skipped: no auth token');
    return RunReportDelivery.Unauthenticated;
  }
  // Skipped quietly for the same reason: airgap is configuration, not a
  // report the deployment dropped. Other write-backs throw the airgap veto.
  if (
    runtimeAuthConfig.airgapEnabled &&
    getCustomerPremOrigin(runtimeAuthConfig)
  ) {
    logWarn('[Automation] Run-failure record skipped: airgap mode');
    return RunReportDelivery.Airgapped;
  }
  const baseUrl = await resolveWriteBackBaseUrl(backendUrl, runtimeAuthConfig);

  const send = async (): Promise<void> => {
    const response = await fetch(
      `${baseUrl}/api/automations/${automationUuid}/runs/failure`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders,
        },
        body: JSON.stringify(body),
        ...writeBackRequestPolicy(runtimeAuthConfig),
      }
    );

    if (!response.ok) {
      const errorText = await readWriteBackFailureBody(
        response,
        runtimeAuthConfig
      );
      throw new MetaError('Run-failure record failed', {
        statusCode: response.status,
        errorMessage: errorText,
        failureReason: params.failureReason,
      });
    }

    logInfo('[Automation] Run-failure record persisted', {
      automationId: automationUuid,
      failureReason: params.failureReason,
      sessionId: params.sessionId,
    });
  };

  if (!params.sessionId) {
    await send();
    return RunReportDelivery.Delivered;
  }

  await sendRunReportWithRetry(send);
  return RunReportDelivery.Delivered;
}

/**
 * Report one shared-session run (an automation with `targetSessionId`) as
 * delivered into, or refused by, its target session. The route is keyed by
 * `runId`, so retrying a transient failure with the same body settles the
 * same record. Best-effort: resolves auth internally and returns quietly
 * when unauthenticated.
 */
export async function recordRunDeliveryToBackend(
  automationUuid: string,
  body: RecordRunDeliveryRequest,
  backendUrl: string,
  runtimeAuthConfig: RuntimeAuthConfig
): Promise<void> {
  const authHeaders = await resolveRequestAuth(runtimeAuthConfig);
  if (!authHeaders.Authorization) {
    // Thrown, not skipped: the caller keeps the report queued until a token
    // is available.
    throw new MetaError('Run-delivery record needs an auth token', {
      runId: body.runId,
    });
  }
  const baseUrl = await resolveWriteBackBaseUrl(backendUrl, runtimeAuthConfig);

  const send = async (): Promise<void> => {
    const response = await fetch(
      `${baseUrl}/api/automations/${automationUuid}/runs/delivery`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders,
        },
        body: JSON.stringify(body),
        ...writeBackRequestPolicy(runtimeAuthConfig),
      }
    );

    if (!response.ok) {
      const errorText = await readWriteBackFailureBody(
        response,
        runtimeAuthConfig
      );
      throw new MetaError('Run-delivery record failed', {
        statusCode: response.status,
        errorMessage: errorText,
        state: body.status,
      });
    }

    logInfo('[Automation] Run-delivery record persisted', {
      automationId: automationUuid,
      runId: body.runId,
      state: body.status,
    });
  };

  await retry(send, {
    retries: RUN_FAILURE_REPORT_MAX_ATTEMPTS,
    delay: RUN_FAILURE_REPORT_RETRY_BASE_MS,
    exponentialBackoff: true,
    jitter: true,
    isRetryableError: shouldRetryRunFailureReport,
  })();
}

/**
 * Persist a non-run automation lifecycle event (AUT-1537) via the backend
 * (the daemon has no direct Firestore access). Used for events the daemon
 * observes at its own choke points: a due dispatch skipped for lack of a
 * connection (`skipped`), and a retry-failure degradation (`degraded`). The
 * backend writes these to the org's `automationEvents` collection, exporting
 * to BigQuery alongside `automationRuns`. Best-effort: resolves auth
 * internally and returns quietly when unauthenticated.
 */
export async function recordAutomationEventToBackend(
  automationUuid: string,
  params: {
    eventType: string;
    reason?: string;
    executionLocation?: 'local' | 'remote';
    triggerSource?: string;
    consecutiveFailureCount?: number;
    occurredAt?: number;
    eventId?: string;
  },
  backendUrl: string,
  runtimeAuthConfig: RuntimeAuthConfig
): Promise<void> {
  const authHeaders = await resolveRequestAuth(runtimeAuthConfig);
  if (!authHeaders.Authorization) {
    logWarn('[Automation] Automation-event record skipped: no auth token');
    return;
  }

  const baseUrl = await resolveWriteBackBaseUrl(backendUrl, runtimeAuthConfig);
  const response = await fetch(
    `${baseUrl}/api/automations/${automationUuid}/events`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
      },
      body: JSON.stringify({
        eventType: params.eventType,
        ...(params.reason ? { reason: params.reason } : {}),
        ...(params.executionLocation
          ? { executionLocation: params.executionLocation }
          : {}),
        ...(params.triggerSource
          ? { triggerSource: params.triggerSource }
          : {}),
        ...(params.consecutiveFailureCount !== undefined
          ? { consecutiveFailureCount: params.consecutiveFailureCount }
          : {}),
        ...(params.occurredAt !== undefined
          ? { occurredAt: params.occurredAt }
          : {}),
        ...(params.eventId ? { eventId: params.eventId } : {}),
      }),
      ...writeBackRequestPolicy(runtimeAuthConfig),
    }
  );

  if (!response.ok) {
    const errorText = await readWriteBackFailureBody(
      response,
      runtimeAuthConfig
    );
    throw new MetaError('Automation-event record failed', {
      statusCode: response.status,
      errorMessage: errorText,
    });
  }

  logInfo('[Automation] Automation-event record persisted', {
    automationId: automationUuid,
    type: params.eventType,
  });
}

/**
 * Persist catch-up dispatch timing (AUT-1537) for a scheduled run via the
 * backend, keyed by `sessionId`. The poller knows the schedule and
 * `lastRunAt`, so it computes the timing and posts here; the backend merges it
 * onto the run's `automationRuns` doc where it rides the existing export to
 * BigQuery. The merge is idempotent, so it is resent like a session-backed
 * failure report (`sendRunReportWithRetry`). Best-effort: resolves auth
 * internally, returns quietly when unauthenticated.
 */
export async function recordRunCatchUpToBackend(
  automationUuid: string,
  params: {
    sessionId: string;
    scheduledFor: number;
    dispatchLagMs: number;
    catchUp: boolean;
    missedSlots?: number;
  },
  backendUrl: string,
  runtimeAuthConfig: RuntimeAuthConfig
): Promise<void> {
  const authHeaders = await resolveRequestAuth(runtimeAuthConfig);
  if (!authHeaders.Authorization) {
    logWarn('[Automation] Run catch-up record skipped: no auth token');
    return;
  }

  const baseUrl = await resolveWriteBackBaseUrl(backendUrl, runtimeAuthConfig);
  await sendRunReportWithRetry(async () => {
    const response = await fetch(
      `${baseUrl}/api/automations/${automationUuid}/runs/catchup`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders,
        },
        body: JSON.stringify({
          sessionId: params.sessionId,
          scheduledFor: params.scheduledFor,
          dispatchLagMs: params.dispatchLagMs,
          catchUp: params.catchUp,
          ...(params.missedSlots !== undefined
            ? { missedSlots: params.missedSlots }
            : {}),
        }),
        ...writeBackRequestPolicy(runtimeAuthConfig),
      }
    );

    if (!response.ok) {
      const errorText = await readWriteBackFailureBody(
        response,
        runtimeAuthConfig
      );
      throw new MetaError('Run catch-up record failed', {
        statusCode: response.status,
        errorMessage: errorText,
      });
    }
  });

  logInfo('[Automation] Run catch-up record persisted', {
    automationId: automationUuid,
    sessionId: params.sessionId,
  });
}

/**
 * Persist the daemon's assistant-response verdict onto a successful run's
 * backend record (AUT-2072), keyed by `sessionId`. Failed runs carry the
 * verdict on the runs/failure POST; successes have no outcome POST of their
 * own, so this merge-only write is what lets the warehouse trust
 * `hadAssistantResponse` on completed records instead of re-deriving it from
 * persisted chat messages (which never land for some real, working runs).
 * The merge is idempotent, so it is resent like a session-backed failure
 * report (`sendRunReportWithRetry`). Best-effort: resolves auth internally,
 * returns quietly when unauthenticated.
 */
export async function recordRunVerdictToBackend(
  automationUuid: string,
  params: {
    sessionId: string;
    hadAssistantResponse: boolean;
    /** The source run that started this one, for a chain-started run. */
    chainSource?: AutomationChainSource;
    /** The dispatcher's reservation receipt a chain-started run carries. */
    reservationId?: string;
    /**
     * The run's final assistant message, for the runs chained after this
     * one; sent only for automations the backend named as chain sources
     * (see `SyncResult.chainSources`).
     */
    finalOutput?: string;
    /** The output stays on this machine; sent in place of `finalOutput`. */
    finalOutputWithheld?: boolean;
  },
  backendUrl: string,
  runtimeAuthConfig: RuntimeAuthConfig
): Promise<void> {
  const authHeaders = await resolveRequestAuth(runtimeAuthConfig);
  if (!authHeaders.Authorization) {
    logWarn('[Automation] Run-verdict record skipped: no auth token');
    return;
  }

  const baseUrl = await resolveWriteBackBaseUrl(backendUrl, runtimeAuthConfig);
  await sendRunReportWithRetry(async () => {
    const response = await fetch(
      `${baseUrl}/api/automations/${automationUuid}/runs/verdict`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders,
        },
        body: JSON.stringify({
          sessionId: params.sessionId,
          hadAssistantResponse: params.hadAssistantResponse,
          ...(params.chainSource ?? {}),
          ...(params.reservationId !== undefined
            ? { reservationId: params.reservationId }
            : {}),
          ...(params.finalOutput !== undefined
            ? { finalOutput: params.finalOutput }
            : {}),
          ...(params.finalOutputWithheld ? { finalOutputWithheld: true } : {}),
        } satisfies RecordRunVerdictRequest),
        ...writeBackRequestPolicy(runtimeAuthConfig),
      }
    );

    if (!response.ok) {
      const errorText = await readWriteBackFailureBody(
        response,
        runtimeAuthConfig
      );
      throw new MetaError('Run-verdict record failed', {
        statusCode: response.status,
        errorMessage: errorText,
      });
    }
  });

  logInfo('[Automation] Run-verdict record persisted', {
    automationId: automationUuid,
    sessionId: params.sessionId,
  });
}

/**
 * Serialize the request, dropping the content mirror when the body would
 * exceed the backend's limit. The config entries, pending setups, and
 * snapshot marker are the sync's load-bearing payload: they must keep
 * flowing even when the mirror cannot, and an absent `content` leaves the
 * backend's mirror untouched rather than converging it to nothing.
 *
 * The config-only body is measured too. It scales only with the automation
 * count (each prompt is already bounded by the backend's per-prompt cap), so
 * exceeding the limit without a mirror takes a host with well over a dozen
 * automations all at that cap. There is no safe further degradation here
 * without a wire-contract change, so it is sent as-is and the size is
 * reported, which is what makes that host findable.
 */
function serializeSyncRequestWithinLimit(body: AutomationSyncRequest): string {
  let serialized = JSON.stringify(body);
  let size = Buffer.byteLength(serialized);
  if (size <= MAX_SYNC_REQUEST_BYTES) {
    return serialized;
  }
  if (body.content !== undefined) {
    const { content, ...withoutContent } = body;
    serialized = JSON.stringify(withoutContent);
    size = Buffer.byteLength(serialized);
    logWarn(
      '[Automation] Automation sync request exceeds size limit; sending config only',
      {
        limit: MAX_SYNC_REQUEST_BYTES,
        size,
        count: Object.keys(content).length,
      }
    );
  }
  if (size > MAX_SYNC_REQUEST_BYTES) {
    logWarn(
      '[Automation] Automation sync request exceeds size limit without content',
      {
        limit: MAX_SYNC_REQUEST_BYTES,
        size,
        count: body.automations.length,
      }
    );
  }
  return serialized;
}

/**
 * Sync local automations to the backend API.
 *
 * @param automations - Array of automation data to sync
 * @param backendUrl - Backend API base URL
 * @param authHeaders - Authentication headers resolved together for this request
 * @param options - Optional per-automation skills/memory content (mirrored to
 *   Firestore sub-collections), the producing host id (the backend stamps it
 *   onto local-class docs so an orphaned doc's owning machine stays
 *   identifiable), and the full-discovery snapshot marker driving the
 *   backend's tombstone sweep
 * @param runtimeAuthConfig - When provided, the sync routes to the org's
 *   regional backend like the other write-backs; without it the passed
 *   `backendUrl` is used verbatim
 * @returns Sync result with counts of synced/collided/errored automations
 */
/** The failure-shaped result every error branch returns. */
function failedSyncResult(errors: string[]): SyncResult {
  return {
    synced: 0,
    collisions: [],
    errors,
    deleted: [],
    adopted: [],
    paused: [],
    ownedByAnotherHost: [],
    oversized: [],
    skipped: [],
    targetSessions: {},
    chainSources: [],
  };
}

/** How many entries a list or map holds; 0 for any other value. */
function countEntries(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  if (typeof value === 'object' && value !== null) {
    return Object.keys(value).length;
  }
  return 0;
}

export async function syncAutomationsToBackend(
  automations: AutomationSyncEntry[],
  backendUrl: string,
  authHeaders: Record<string, string>,
  options?: Pick<
    AutomationSyncRequest,
    'content' | 'hostId' | 'daemonVersion' | 'pendingSetups' | 'snapshot'
  >,
  runtimeAuthConfig?: RuntimeAuthConfig
): Promise<SyncResult> {
  try {
    const baseUrl = runtimeAuthConfig
      ? await resolveWriteBackBaseUrl(backendUrl, runtimeAuthConfig)
      : backendUrl;
    const body: AutomationSyncRequest = {
      automations,
      // Set unconditionally: the entries above come from this daemon's
      // serializer, which omits `tags` when the frontmatter has no `tags` key
      // instead of substituting []. The route needs the marker to know an
      // explicit array is a real statement about the file rather than a
      // pre-fix daemon's placeholder (AUT-2041).
      reportsFieldPresence: true,
      // Set unconditionally: the sync service writes every `resumed` id back
      // into its HEARTBEAT.md, so the server may hold a platform resume
      // against this daemon's Paused report instead of reading it as the
      // owner's pause.
      appliesPlatformResumes: true,
      ...(options?.content &&
        Object.keys(options.content).length > 0 && {
          content: options.content,
        }),
      ...(options?.hostId && { hostId: options.hostId }),
      ...(options?.daemonVersion && {
        daemonVersion: options.daemonVersion,
      }),
      ...(options?.pendingSetups &&
        options.pendingSetups.length > 0 && {
          pendingSetups: options.pendingSetups,
        }),
      // An empty `automationIds` is meaningful (this machine has no
      // automations left), so the marker is spread on presence, never on
      // length.
      ...(options?.snapshot && { snapshot: options.snapshot }),
    };
    const response = await fetch(`${baseUrl}/api/automations/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
      },
      body: serializeSyncRequestWithinLimit(body),
      ...writeBackRequestPolicy(runtimeAuthConfig),
    });

    if (!response.ok) {
      const errorText = await readWriteBackFailureBody(
        response,
        runtimeAuthConfig
      );
      logWarn('[Automation] Automation sync failed', {
        statusCode: response.status,
        errorMessage: errorText,
      });
      return failedSyncResult([errorText ?? 'Customer request failed']);
    }

    let result: z.infer<typeof AutomationSyncResponseSchema> &
      Pick<SyncResult, 'organizationPauseEpochs'>;
    if (runtimeAuthConfig && getCustomerPremOrigin(runtimeAuthConfig)) {
      const responseText = await response.text();
      let json: unknown;
      try {
        json = JSON.parse(responseText);
      } catch (error) {
        // The parser's own message quotes the body it rejected, which a
        // customer deployment may fill with its secrets or user content;
        // only the failure kind is kept.
        throw new MetaError('Customer automation sync response was not JSON', {
          statusCode: response.status,
          errorName: error instanceof Error ? error.name : typeof error,
        });
      }
      const parsed = AutomationSyncResponseSchema.safeParse(json);
      if (!parsed.success) {
        logWarn(
          '[Automation] Customer automation sync response did not match the contract',
          {
            statusCode: response.status,
            // The schema skips unreadable list and map entries, so no issue
            // path reaches into an entry.
            errorMessage: redactedZodIssues(parsed.error).join(', '),
          }
        );
        return failedSyncResult([
          'Customer automation sync response did not match the contract',
        ]);
      }
      const sent = RawAutomationSyncResponseSchema.parse(json);
      const skippedCount = Object.entries(parsed.data).reduce(
        (count, [field, kept]) =>
          count + countEntries(sent[field]) - countEntries(kept),
        0
      );
      if (skippedCount > 0) {
        logWarn(
          '[Automation] Skipped unreadable entries in a customer automation sync response',
          { skippedCount }
        );
      }
      result = parsed.data;
    } else {
      result = await response.json();
    }
    logInfo('[Automation] Automation sync completed');
    return {
      synced: result.synced,
      collisions: result.collisions,
      errors: [],
      deleted: result.deleted ?? [],
      adopted: result.adopted ?? [],
      paused: result.paused ?? [],
      resumed: result.resumed ?? [],
      // Read like the customer answer even from a hosted one, so a value the
      // daemon cannot read names no automation instead of failing the sync.
      ownedByAnotherHost:
        AutomationSyncResponseSchema.shape.ownedByAnotherHost
          .catch(undefined)
          .parse(result.ownedByAnotherHost) ?? [],
      organizationPauseEpochs:
        AutomationSyncOrganizationPauseEpochsSchema.parse(
          result.organizationPauseEpochs
        ),
      oversized: result.oversized ?? [],
      skipped: result.skipped ?? [],
      targetSessions: result.targetSessions ?? {},
      chainSources: result.chainSources ?? [],
    };
  } catch (error) {
    logException(error, '[Automation] Failed to sync automations to backend');
    return failedSyncResult([String(error)]);
  }
}
