import {
  AUTOMATION_DELIVERY_REASONS,
  AUTOMATION_RUN_FAILURE_REASONS,
  AUTOMATION_RUN_TRIGGER_SOURCES,
  MAX_AUTOMATION_FAILURE_DETAIL_LENGTH,
  RunReportAuthority,
} from '@factory/common/automations';
import { FACTORY_INTERNAL_ORG_IDS } from '@factory/common/organization';
import { DroidExecutionStatus } from '@factory/common/session';

import { AutomationResumeIdleBucket } from './enums';

import type { BuildAutomationRunLabelsInput } from './types';
import type { AutomationRunRecordStatus } from '@factory/common/api/v0/automations';
import type {
  AutomationDeliveryReason,
  AutomationRunFailureReason,
  AutomationRunTriggerSource,
} from '@factory/common/automations';

const AUTOMATION_RUN_TRIGGER_SOURCE_VALUES: ReadonlySet<string> = new Set(
  AUTOMATION_RUN_TRIGGER_SOURCES
);
const AUTOMATION_RUN_FAILURE_REASON_VALUES: ReadonlySet<string> = new Set(
  AUTOMATION_RUN_FAILURE_REASONS
);
const AUTOMATION_DELIVERY_REASON_VALUES: ReadonlySet<string> = new Set(
  AUTOMATION_DELIVERY_REASONS
);
const MS_PER_HOUR = 60 * 60_000;

export function isAutomationRunTriggerSource(
  value: string
): value is AutomationRunTriggerSource {
  return AUTOMATION_RUN_TRIGGER_SOURCE_VALUES.has(value);
}

export function isAutomationRunFailureReason(
  value: string
): value is AutomationRunFailureReason {
  return AUTOMATION_RUN_FAILURE_REASON_VALUES.has(value);
}

/**
 * Whether a reporter with this authority is the daemon that ran the run. A
 * run-backed session proves a run exists, not that the caller observed it:
 * enough to record the reported outcome, never to act on the owner's behalf
 * (start the chain, stamp lineage, count the auto-pause streak).
 */
export function reporterRanTheRun(authority: RunReportAuthority): boolean {
  return authority !== RunReportAuthority.RunBackedSession;
}

export function isAutomationDeliveryReason(
  value: string
): value is AutomationDeliveryReason {
  return AUTOMATION_DELIVERY_REASON_VALUES.has(value);
}

/**
 * The status a run-history row shows from its run record's lifecycle when
 * its session carries no `droidStatus` of its own. A record with no
 * lifecycle (none at all, or one holding only metadata merged before any
 * lifecycle report) proves nothing observed the run, so it is `pending`,
 * never a settled row, which callers read as a success when it carries no
 * failure outcome. Undefined for a lifecycle this build does not know, which
 * a newer writer can store first.
 */
export function getRunLifecycleExecutionStatus(
  lifecycle: AutomationRunRecordStatus | undefined
): DroidExecutionStatus | undefined {
  switch (lifecycle) {
    case undefined:
    case 'pending':
      return DroidExecutionStatus.Pending;
    case 'running':
      return DroidExecutionStatus.Running;
    case 'completed':
    case 'delivered':
    case 'failed':
      return DroidExecutionStatus.Idle;
    default:
      // A new lifecycle status fails the build here, so it cannot silently
      // inherit a rendering.
      lifecycle satisfies never;
      return undefined;
  }
}

/**
 * Classify an org as Factory-internal or external customer traffic, from
 * the canonical id list in `@factory/common/organization`.
 *
 * Telemetry audience classifier only — feeds low-cardinality metric labels
 * and KPI audience splits. Never an authorization or entitlement check.
 * Unknown or empty org ids deliberately classify as `external` so internal
 * traffic cannot hide behind a missing id.
 */
export function getFactoryOrgAudience(orgId: string): 'internal' | 'external' {
  return FACTORY_INTERNAL_ORG_IDS.has(orgId) ? 'internal' : 'external';
}

export function buildAutomationRunLabels(input: BuildAutomationRunLabelsInput) {
  const machineConnectionType =
    input.executionLocation === 'remote' ? 'computer' : 'tui';
  return {
    executionLocation: input.executionLocation,
    machineConnectionType,
    ...(input.triggerSource ? { triggerSource: input.triggerSource } : {}),
    // orgId is per-event-only in the telemetry pipeline: it rides Axiom logs
    // and the per-event OTLP export for join-free org attribution, while
    // ProductOtelClient strips it from aggregated series by design
    // (PRODUCT_METRIC_PER_EVENT_ONLY_ATTRIBUTES). The two-valued audience
    // label is the aggregated-series dimension.
    ...(input.orgId
      ? { orgId: input.orgId, audience: getFactoryOrgAudience(input.orgId) }
      : {}),
    ...(input.resumeIdleBucket
      ? { resumeIdleBucket: input.resumeIdleBucket }
      : {}),
    ...(input.snapshotKind ? { snapshotKind: input.snapshotKind } : {}),
  };
}

export function getAutomationResumeIdleBucket(
  pausedDurationMs: number | undefined
): AutomationResumeIdleBucket | undefined {
  if (pausedDurationMs === undefined) return undefined;
  if (pausedDurationMs < MS_PER_HOUR) {
    return AutomationResumeIdleBucket.Lt1h;
  }
  if (pausedDurationMs < 12 * MS_PER_HOUR) {
    return AutomationResumeIdleBucket.OneTo12h;
  }
  if (pausedDurationMs < 24 * MS_PER_HOUR) {
    return AutomationResumeIdleBucket.TwelveTo24h;
  }
  return AutomationResumeIdleBucket.Gt24h;
}

// Structural shape covering both MetaError (carries `metadata.failureReason` /
// `metadata.statusCode`) and ResponseError (carries `statusCode` directly).
// Typed structurally so this util does not depend on @factory/logging.
interface AutomationFailureLike {
  readonly statusCode?: number | string;
  readonly metadata?: {
    readonly failureReason?: string;
    readonly statusCode?: number | string;
  };
}

/**
 * Resolve the run failure reason from a caught error's `MetaError` metadata
 * (`metadata.failureReason`), falling back to the caller's catch-all bucket
 * when the error carries no recognized reason. The fallback defaults to
 * `workflow_failed`; pre-workflow catches pass `workflow_start_failed` so
 * tagged throw sites (`computer_target_missing`,
 * `template_provision_failed`, …) split out of that bucket (AUT-2061).
 */
export function getAutomationRunFailureReason(
  error: unknown,
  fallback: AutomationRunFailureReason = 'workflow_failed'
): AutomationRunFailureReason {
  const candidate = (error as AutomationFailureLike | undefined)?.metadata
    ?.failureReason;
  if (
    typeof candidate === 'string' &&
    isAutomationRunFailureReason(candidate)
  ) {
    return candidate;
  }
  return fallback;
}

/**
 * Guards the recursive walk in {@link isDiskFullError} against error cycles.
 */
const MAX_DISK_FULL_ERROR_CHAIN_DEPTH = 8;

/** `ENOSPC: no space left on device` — the OS write-out-of-space error. */
const DISK_FULL_MESSAGE_PATTERN = /ENOSPC|no space left on device/i;

/**
 * Whether a caught error says the machine ran out of disk space. Detection is
 * deliberately narrow: only `ENOSPC` (the errno name, or that token in a
 * message) means "disk full". The daemon's broader `host_resources` bucket
 * also covers a read-only filesystem (`EROFS`), out of memory (`ENOMEM`), and
 * spawn exhaustion (`EAGAIN`), none of which a pause for a full disk
 * describes.
 *
 * Walks the error chain — `cause`, and `MetaError`/`DroidClientError`'s
 * `metadata.error` / `metadata.cause` — because a daemon's `ENOSPC` arrives
 * wrapped several layers deep by the time a caller catches it. Bounded in
 * depth and cycle-safe: this runs on already-failing paths and must never
 * throw or spin. `ENOSPC` is the OS's own signal for "write ran out of space"
 * (data blocks or inodes), so it is a reliable disk-full discriminator.
 */
export function isDiskFullError(error: unknown): boolean {
  const seen = new Set<unknown>();

  const inspect = (candidate: unknown, depth: number): boolean => {
    if (depth > MAX_DISK_FULL_ERROR_CHAIN_DEPTH) return false;
    if (typeof candidate === 'string') {
      return DISK_FULL_MESSAGE_PATTERN.test(candidate);
    }
    if (!(candidate instanceof Error)) return false;
    if (seen.has(candidate)) return false;
    seen.add(candidate);

    if ((candidate as { code?: unknown }).code === 'ENOSPC') return true;
    if (DISK_FULL_MESSAGE_PATTERN.test(candidate.message)) return true;

    if (inspect(candidate.cause, depth + 1)) return true;
    const metadata = (candidate as { metadata?: unknown }).metadata;
    if (metadata !== null && typeof metadata === 'object') {
      const { error: metadataError, cause: metadataCause } = metadata as {
        error?: unknown;
        cause?: unknown;
      };
      if (inspect(metadataError, depth + 1)) return true;
      if (inspect(metadataCause, depth + 1)) return true;
    }
    return false;
  };

  return inspect(error, 0);
}

function withWrappedPeerMessage(error: Error): string {
  const metadata = (error as { metadata?: unknown }).metadata;
  const peerMessage =
    metadata !== null && typeof metadata === 'object' && 'message' in metadata
      ? metadata.message
      : undefined;
  return typeof peerMessage === 'string' && peerMessage.trim() !== ''
    ? `${error.message}: ${peerMessage}`
    : error.message;
}

/**
 * Extract a human-readable, length-capped failure detail from a caught error
 * for the run record and the owner alert email. Returns `undefined` when the
 * error carries no usable message, letting the caller fall back to a generic
 * string rather than sending an empty value (which Loops rejects for a
 * required variable).
 *
 * A JSON-RPC failure rewrapped by the droid SDK client reads only "<method>
 * request failed" on its own; the peer's message rides in `metadata.message`
 * and is appended so the detail names the real cause.
 */
export function getAutomationRunFailureDetail(
  error: unknown
): string | undefined {
  const message =
    typeof error === 'string'
      ? error
      : error instanceof Error
        ? withWrappedPeerMessage(error)
        : undefined;
  const trimmed = message?.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.length > MAX_AUTOMATION_FAILURE_DETAIL_LENGTH
    ? trimmed.slice(0, MAX_AUTOMATION_FAILURE_DETAIL_LENGTH)
    : trimmed;
}

// statusCode is only ever extracted from `ResponseError` instances (the
// HTTP error hierarchy in @factory/logging/errors), so the value space is
// bounded to the ~10 HTTP status codes thrown by Sandbox.connect / daemon
// connect / session creation. Do NOT widen this to accept arbitrary
// platform-specific error codes (HRESULT, libc errno, sandbox provider
// internal codes, …) — that would explode the metric cardinality.
function getStatusCode(error: unknown): number | string | undefined {
  const e = error as AutomationFailureLike | undefined;
  return e?.statusCode ?? e?.metadata?.statusCode;
}

export function buildAutomationRunFailureLabels(
  input: BuildAutomationRunLabelsInput & { error?: unknown }
) {
  const { error, ...labelsInput } = input;
  const statusCode = getStatusCode(error);
  return {
    ...buildAutomationRunLabels(labelsInput),
    reason: getAutomationRunFailureReason(error),
    ...(statusCode !== undefined ? { statusCode: String(statusCode) } : {}),
  };
}
