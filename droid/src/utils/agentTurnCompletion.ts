import {
  ChatFailureReason,
  NetworkFailureCause,
} from '@factory/droid-core/core/enums';
import { StructuredOutputError } from '@factory/droid-core/llms/client/structured-output/errors';
import {
  classifyLlmFailureReason,
  classifyNetworkFailureCause,
  extractHttpStatus,
  getFactoryDisplayable402Body,
  hasTransientConnectionCode,
  isNoActiveSubscription402Body,
  isTimeoutError,
  isTransientLlmFailureReason,
  isUpstreamAuthCredentialFailure,
  isWorkstreamBudgetReached402Body,
  LLMError,
  LLMHostDurationLimitError,
} from '@factory/droid-core/llms/errors';
import {
  AgentTurnCompletedNotificationSchema,
  AgentTurnCompletionReason,
  AgentTurnStopReason,
  AgentTurnUsageLimit,
  StructuredOutputErrorCode,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  JsonRpcInternalErrorReason,
  type InternalErrorData,
} from '@factory/droid-sdk-core/protocol/shared';
import { findErrorCause, isHostResourceErrno } from '@factory/utils/errors';

import {
  DiskAdmissionRefusedError,
  OrgPolicyUnconfirmedError,
} from '@/runtime/agent/errors';

const AGENT_TURN_COMPLETION_REASONS = new Set<string>(
  Object.values(AgentTurnCompletionReason)
);

const AGENT_TURN_STOP_REASONS = Object.values(AgentTurnStopReason);

/**
 * Whether `error` or a cause of it is a local resource failure: a refusal of
 * new work on a full disk, or a system error like `ENOSPC` or `EDQUOT`.
 */
export function isHostResourceFailure(error: unknown): boolean {
  return (
    findErrorCause(
      error,
      (candidate) =>
        candidate instanceof DiskAdmissionRefusedError ||
        isHostResourceErrno(candidate)
    ) !== undefined
  );
}

/**
 * Classifies the failures a caller handles differently from a defect, for
 * the worker's structured RPC error.
 */
export function getInternalErrorData(
  error: unknown
): InternalErrorData | undefined {
  if (error instanceof OrgPolicyUnconfirmedError) {
    return { reason: JsonRpcInternalErrorReason.OrgPolicyUnconfirmed };
  }
  return isHostResourceFailure(error)
    ? { reason: JsonRpcInternalErrorReason.HostResourcesExhausted }
    : undefined;
}

/**
 * Whether a terminal reason represents the agent finishing its work rather
 * than the turn being cut short. `SpecHandoff` counts: the turn handed off to
 * a follow-up session on purpose. Callers that map a run onto a process exit
 * code use this so every non-success reason surfaces as a failure.
 */
export function isSuccessfulTurnCompletionReason(
  reason: AgentTurnCompletionReason | undefined
): boolean {
  return (
    reason === AgentTurnCompletionReason.Completed ||
    reason === AgentTurnCompletionReason.SpecHandoff
  );
}

/**
 * Whether a turn ended because a tool call was denied or nobody could approve
 * it. Hosts map insufficient permission onto `PermissionRejected`.
 */
export function isPermissionDenialTurnReason(
  reason: AgentTurnCompletionReason | undefined
): boolean {
  return (
    reason === AgentTurnCompletionReason.PermissionRejected ||
    reason === AgentTurnCompletionReason.NoApproverAvailable
  );
}

/**
 * Whether a turn ended without doing its work, so whoever started it has to be
 * told. A stop, a denied permission and a handoff were deliberate. A failed
 * completion write comes after the turn already ran and may have answered, so
 * reporting it would invite a rerun. A turn nobody could approve, or whose
 * prompt was refused, stopped without anyone seeing why, so it counts.
 */
export function isFailedTurnCompletionReason(
  reason: AgentTurnCompletionReason
): boolean {
  return !(
    isSuccessfulTurnCompletionReason(reason) ||
    reason === AgentTurnCompletionReason.Cancelled ||
    reason === AgentTurnCompletionReason.PermissionRejected ||
    reason === AgentTurnCompletionReason.CompletionPersistenceFailed
  );
}

/** Failed turns a retry repeats until something outside the turn changes. */
const UNRETRYABLE_TURN_FAILURES = new Set<AgentTurnCompletionReason>([
  AgentTurnCompletionReason.ModelAuthenticationFailed,
  AgentTurnCompletionReason.ModelUsageExhausted,
  AgentTurnCompletionReason.ModelRequestRejected,
  AgentTurnCompletionReason.NoApproverAvailable,
  AgentTurnCompletionReason.HostResourcesExhausted,
]);

/**
 * Whether whoever started a turn that failed for `reason` can help by
 * sending it again: yes for an outage, a rate limit or an unclassified
 * error; no for a failure that repeats until something outside the turn
 * changes; undefined for a refused prompt, which depends on what refused it.
 */
export function isRetryableTurnFailure(
  reason: AgentTurnCompletionReason
): boolean | undefined {
  if (reason === AgentTurnCompletionReason.PromptRejected) return undefined;
  return !UNRETRYABLE_TURN_FAILURES.has(reason);
}

/** Classify what ended an agent turn without deciding caller retry policy. */
export function classifyAgentTurnCompletionReason(
  rawError: unknown
): AgentTurnCompletionReason {
  // AgentLoop persists only the terminal error's message string
  // (`AgentState.error`), which is what the shared runner passes here at the
  // idle boundary. The droid-core helpers below all no-op on bare strings
  // (extractErrorMessage has no string branch), so without this
  // normalization every daemon-hosted automation run collapses into the
  // generic `Error` reason and the per-class run-failure reasons never fire.
  // Wrapping restores the message-based parsing (leading "<status> " prefix,
  // timeout/DNS/firewall message patterns).
  const error = typeof rawError === 'string' ? new Error(rawError) : rawError;
  if (isHostResourceFailure(error)) {
    return AgentTurnCompletionReason.HostResourcesExhausted;
  }
  if (error instanceof StructuredOutputError) {
    switch (error.code) {
      case StructuredOutputErrorCode.MissingStructuredOutput:
        return AgentTurnCompletionReason.StructuredOutputMissing;
      case StructuredOutputErrorCode.InvalidSchema:
        return AgentTurnCompletionReason.StructuredOutputSchemaInvalid;
      case StructuredOutputErrorCode.InvalidStructuredOutput:
      case StructuredOutputErrorCode.SchemaValidationFailed:
        return AgentTurnCompletionReason.StructuredOutputInvalid;
      default:
        return AgentTurnCompletionReason.Error;
    }
  }

  const reason = classifyLlmFailureReason(error);
  if (reason === ChatFailureReason.PaymentRequired) {
    return AgentTurnCompletionReason.ModelUsageExhausted;
  }
  // Carries NetworkError for retry handling, but the provider was reachable:
  // the response outran the proxy's stream deadline, which a retry or another
  // provider repeats.
  if (error instanceof LLMHostDurationLimitError) {
    return AgentTurnCompletionReason.Error;
  }

  const status = extractHttpStatus(error);
  const networkCause = classifyNetworkFailureCause(error);
  const isTypedFailure = error instanceof LLMError;
  // Corporate-firewall 403 block pages are network-path failures, not
  // credential problems: classify them before the auth branch so they do not
  // land in `provider_auth_failed` and email the owner about credentials
  // they cannot fix. Gated on the status because the block-page message
  // patterns alone also match provider auth bodies (Azure OpenAI's dead-key
  // response is a 401 "Access denied due to invalid subscription key…"),
  // which must reach the auth branch below.
  if (
    networkCause === NetworkFailureCause.Firewall &&
    (status === 403 || status === undefined)
  ) {
    return AgentTurnCompletionReason.ModelProviderUnreachable;
  }
  // Completion reporting groups credential failures and forbidden model
  // access. User-facing copy must still distinguish them: a managed 403 can
  // be an organization policy denial with perfectly valid credentials. A
  // gateway's `503 auth_unavailable` lands here only when it has no upstream
  // credential or its last upstream error was an auth failure; one caused by
  // a transient upstream failure stays in the 5xx outage class below. A 401
  // or 403 status stays here even when its body also reads as moderation,
  // quota, or context text.
  if (
    status === 401 ||
    status === 403 ||
    reason === ChatFailureReason.AuthError ||
    reason === ChatFailureReason.MissingCredentials ||
    reason === ChatFailureReason.Forbidden ||
    isUpstreamAuthCredentialFailure(error)
  ) {
    return AgentTurnCompletionReason.ModelAuthenticationFailed;
  }
  // A raw response is rejected or rate limited only on its HTTP status;
  // typed provider failures also carry it in their reason.
  if (
    status === 400 ||
    (isTypedFailure &&
      [
        ChatFailureReason.InvalidRequest,
        ChatFailureReason.ContentModerationError,
        ChatFailureReason.LLMContextExceeded,
        ChatFailureReason.TextFieldsTooLarge,
        ChatFailureReason.RequestTooLarge,
      ].includes(reason))
  ) {
    return AgentTurnCompletionReason.ModelRequestRejected;
  }
  if (
    status === 429 ||
    (isTypedFailure &&
      (reason === ChatFailureReason.Throttling ||
        reason === ChatFailureReason.QuotaExhausted))
  ) {
    return AgentTurnCompletionReason.ModelRateLimited;
  }
  if (
    networkCause === NetworkFailureCause.Dns ||
    networkCause === NetworkFailureCause.Connect
  ) {
    return AgentTurnCompletionReason.ModelProviderUnreachable;
  }
  // A typed failure is a provider outage when its reason is worth retrying; a
  // raw error only with a server status or a transport signal.
  if (
    (isTypedFailure &&
      (isTransientLlmFailureReason(reason) ||
        reason === ChatFailureReason.EmptyResponse)) ||
    (status !== undefined && status >= 500) ||
    isTimeoutError(error) ||
    hasTransientConnectionCode(error)
  ) {
    return AgentTurnCompletionReason.ModelProviderUnavailable;
  }
  return AgentTurnCompletionReason.Error;
}

/** Identify the managed usage limit from the live error, not its display text. */
export function classifyAgentTurnUsageLimit(
  error: unknown
): AgentTurnUsageLimit | undefined {
  const body = getFactoryDisplayable402Body(error);
  if (!body) return undefined;
  if (isWorkstreamBudgetReached402Body(body)) {
    return AgentTurnUsageLimit.WorkstreamBudget;
  }
  return isNoActiveSubscription402Body(body)
    ? undefined
    : AgentTurnUsageLimit.Account;
}

/** Project a forward-compatible persisted terminal reason into this protocol. */
export function toKnownAgentTurnCompletionReason(
  reason: string
): AgentTurnCompletionReason {
  return AGENT_TURN_COMPLETION_REASONS.has(reason)
    ? (reason as AgentTurnCompletionReason)
    : AgentTurnCompletionReason.Error;
}

/**
 * Project a persisted stop reason into this protocol. An unfamiliar one is
 * dropped: a stop reason only explains its reason, which stands on its own,
 * and a value a newer binary wrote is unreadable to this one without being
 * corrupt.
 */
export function projectAgentTurnStopReason(
  stopReason: unknown
): AgentTurnStopReason | undefined {
  return AGENT_TURN_STOP_REASONS.find((known) => known === stopReason);
}

/**
 * Project a persisted list of stopped Script calls into this protocol,
 * through the field a turn's completion carries it in: the entries that
 * field can read, or no call when there is none.
 */
export function projectStoppedScriptCalls(
  stoppedScriptCalls: unknown
): string[] | undefined {
  return AgentTurnCompletedNotificationSchema.shape.stoppedScriptCalls.parse(
    stoppedScriptCalls
  );
}

/** Whether two endings name the same stopped Script calls, or both none. */
export function isSameStoppedScriptCalls(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined
): boolean {
  return (
    a?.length === b?.length &&
    (a ?? []).every((toolUseId, index) => toolUseId === b?.[index])
  );
}
