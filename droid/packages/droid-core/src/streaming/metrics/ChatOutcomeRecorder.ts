import { UsageSource } from '@factory/common/api/analytics';
import { PremDeploymentMode } from '@factory/common/api/prem';
import { ModelID, ApiProvider } from '@factory/droid-sdk-core/protocol/llm';
import {
  Metrics,
  getSentryAdapter,
  isSentryEnabled,
  logInfo,
  logWarn,
} from '@factory/logging';
import { UpstreamTransportFailure } from '@factory/logging/enums';
import { MetaError, ResponseError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { scrubSecrets } from '@factory/utils/secretScrubber';

import { ChatFailureReason } from '../../core/enums';
import {
  classifyLlmFailureReason,
  classifyLlmRequestFailure,
  extractHttpStatus,
  isQuotaExhaustedError,
} from '../../llms/errors';
import {
  ChatOutcomeRecorderOptions,
  RecordOutcomeParams,
  RequestMetadata,
  type RequestDiagnostics,
} from './types';

import type { InferenceRegion } from '@factory/common/shared';
import type { MetricLabels } from '@factory/logging';

/**
 * Records the outcome (success/failure) of a chat or LLM proxy interaction.
 *
 * USAGE PATTERN:
 * 1. Create recorder at start of handler
 * 2. Only call recordSuccess() when operation succeeds
 * 3. Call finalize() in finally block - auto-records failure if no success
 *
 * This ensures all code paths record an outcome without boilerplate.
 */
export class ChatOutcomeRecorder {
  private recorded = false;

  private modelId: string | undefined;

  private apiProvider: string | undefined;

  private metadata: RequestMetadata = {};

  private additionalMetricLabels: MetricLabels = {};

  private deploymentMode: PremDeploymentMode | undefined;

  private inferenceRegion: InferenceRegion | undefined;

  private readonly usageSource: UsageSource | undefined;

  private successMetric: Metric;

  private failureMetric: Metric;

  private countMetric?: Metric;

  private sentryTagName: string;

  private lastError?: unknown;

  private lastReason?: string;

  private refusalCategory?: string;

  /** Set only for a custom (BYOK) model: `<configured provider>_byok`. */
  private byokApiProvider: string | undefined;

  private requestDiagnostics?: () => RequestDiagnostics;

  private readonly omitErrorDetailFromLogs: boolean;

  constructor(options?: ChatOutcomeRecorderOptions) {
    this.successMetric = options?.successMetric ?? Metric.CHAT_SUCCESS_COUNT;
    this.failureMetric = options?.failureMetric ?? Metric.CHAT_FAILURE_COUNT;
    this.countMetric = options?.countMetric;
    this.sentryTagName = options?.sentryTagName ?? 'chatSuccess';
    this.metadata = options?.metadata ?? {};
    this.deploymentMode = options?.deploymentMode;
    this.usageSource = options?.usageSource;
    this.omitErrorDetailFromLogs = options?.omitErrorDetailFromLogs ?? false;
  }

  public setModelId(model: ModelID | string) {
    this.modelId = model;
  }

  public setApiProvider(apiProvider: ApiProvider | string) {
    this.apiProvider = apiProvider;
  }

  public setRequestMetadata(metadata: RequestMetadata) {
    this.metadata = metadata;
  }

  /**
   * Marks a custom (BYOK) model by its configured provider, which a failure
   * before any attempt is attributed to. Cancellations record as success.
   */
  public setByok(configuredProvider: string | undefined) {
    this.byokApiProvider =
      configuredProvider === undefined
        ? undefined
        : `${configuredProvider}_byok`;
  }

  /** Inspect the final request only when recording a client byte-size failure. */
  public setRequestDiagnostics(getDiagnostics: () => RequestDiagnostics) {
    this.requestDiagnostics = getDiagnostics;
  }

  public setAdditionalMetricLabels(labels: MetricLabels) {
    this.additionalMetricLabels = { ...labels };
  }

  public setDeploymentMode(deploymentMode: PremDeploymentMode) {
    this.deploymentMode = deploymentMode;
  }

  /**
   * The inference region admission resolved for the turn. Outcomes recorded
   * before the region is resolved, or reported without one, stay unlabeled
   * rather than defaulting to Global.
   */
  public setInferenceRegion(inferenceRegion: InferenceRegion | undefined) {
    this.inferenceRegion = inferenceRegion;
  }

  /**
   * Attach the provider-generated request id from the upstream response.
   * Merges into existing metadata (unlike `setRequestMetadata`) because it
   * becomes available only after the upstream fetch, while the rest of the
   * request metadata is set during validation. The id is spread into every
   * failure log (`[LLM] Chat route failure`, interrupted-stream warnings) so any
   * error path can be correlated with the provider's own request logs, and
   * exposed via `getUpstreamIds()` so success paths can attach it to their
   * existing completion-time log instead of emitting a new one.
   */
  public setUpstreamRequestId(upstreamRequestId: string | undefined) {
    if (!upstreamRequestId) return;
    this.metadata = { ...this.metadata, upstreamRequestId };
  }

  /**
   * Attach a provider response object id as a fallback correlation surface
   * when the transport carries no HTTP request-id header (BYOK endpoints,
   * WebSocket frames, providers that do not send one).
   */
  public setUpstreamResponseId(upstreamResponseId: string | undefined) {
    if (!upstreamResponseId) return;
    this.metadata = { ...this.metadata, upstreamResponseId };
  }

  /**
   * Attach a bounded classification for a provider fetch that rejected before
   * returning a Response. Raw transport details remain on the error and are
   * intentionally excluded from metric labels.
   */
  public setUpstreamTransportFailure(
    upstreamTransportFailure: UpstreamTransportFailure
  ) {
    this.metadata = {
      ...this.metadata,
      upstreamTransportStage: 'before_response',
      upstreamTransportFailure,
    };
  }

  /**
   * Provider correlation ids captured so far. Keys are omitted (not set to
   * `undefined`) so the result can be spread into a log payload directly.
   */
  public getUpstreamIds(): {
    upstreamRequestId?: string;
    upstreamResponseId?: string;
  } {
    const { upstreamRequestId, upstreamResponseId } = this.metadata;
    return {
      ...(upstreamRequestId ? { upstreamRequestId } : {}),
      ...(upstreamResponseId ? { upstreamResponseId } : {}),
    };
  }

  /**
   * Attach the provider refusal category (e.g. Anthropic `stop_details.category`)
   * so the eventual failure metric and Sentry tag distinguish refusal classifiers.
   */
  public setRefusalCategory(category: string | undefined) {
    if (category) {
      this.refusalCategory = category;
    }
  }

  /**
   * Track an error without recording metrics yet.
   * The first tracked error will be used if finalize() records a failure.
   */
  public trackError(reason: string, error?: unknown) {
    if (!this.lastReason) {
      this.lastReason = reason;
      this.lastError = error;
    }
  }

  /**
   * Record a successful outcome. Can only be called once.
   */
  public recordSuccess() {
    this.recordOutcome({ success: true });
  }

  /**
   * Record an explicit failure. Can only be called once.
   * Automatically derives the failure reason from the error if not provided.
   *
   * @param error - The error object (optional)
   * @param reason - Override reason (optional, auto-derived if not provided)
   */
  public recordFailure(
    error?: unknown,
    reason?: ChatFailureReason,
    upstreamError?: unknown
  ) {
    const finalReason = reason ?? classifyLlmFailureReason(error);
    this.recordOutcome({
      success: false,
      reason: finalReason,
      error,
      upstreamError,
    });
  }

  /**
   * Record the outcome of a stream that ended without delivering a usage
   * payload AND without emitting a terminal marker.
   *
   * - If the client aborted the request, the stream is treated as a
   *   success: this is an intentional cancellation, not a proxy failure.
   *   A `logInfo` is emitted to note that no usage was tracked.
   * - Otherwise, the upstream terminated the stream mid-generation. This
   *   is recorded as a `StreamError` failure with a `logWarn` so we
   *   retain observability on mid-stream kills without conflating them
   *   with token-extraction bugs.
   *
   * Centralizing this branch on the recorder keeps the four LLM proxy
   * routes from re-implementing the same abort-vs-upstream-kill logic.
   */
  public recordInterruptedStream(
    signal: { aborted: boolean },
    logContext?: Record<string, unknown>
  ) {
    if (this.recorded) return;

    const baseContext = {
      modelId: this.modelId,
      apiProvider: this.apiProvider,
      ...this.metadata,
      ...this.additionalMetricLabels,
      ...logContext,
    };

    if (signal.aborted) {
      logInfo(
        '[LLM] Stream aborted by client; not tracking usage',
        baseContext
      );
      this.recordSuccess();
    } else {
      logWarn(
        '[LLM] Upstream terminated stream mid-generation without a terminal marker',
        baseContext
      );
      this.recordFailure(undefined, ChatFailureReason.StreamError);
    }
  }

  /**
   * Finalize the recording. If no outcome was recorded yet, records a failure
   * using the last tracked error or a default reason.
   *
   * Call this in a finally block to ensure outcomes are always recorded.
   */
  public finalize() {
    if (!this.recorded) {
      this.recordOutcome({
        success: false,
        reason: this.lastReason ?? 'unhandled_error',
        error: this.lastError,
      });
    }
  }

  public recordOutcome = ({
    success,
    reason,
    error,
    upstreamError,
  }: RecordOutcomeParams) => {
    if (this.recorded) return;

    // Auto-derive reason for failures if not provided
    const finalReason = success
      ? reason
      : (reason ?? classifyLlmFailureReason(error));

    const metric = success ? this.successMetric : this.failureMetric;
    const apiProvider =
      this.apiProvider ??
      (success ? undefined : this.byokApiProvider) ??
      'notYetSet';
    const clientFailureLabels =
      !success && metric === Metric.DROID_CHAT_CLIENT_FAILURE_COUNT
        ? this.getClientFailureLabels(error, finalReason)
        : {};
    const labels = {
      modelId: this.modelId ?? 'notYetSet',
      modelProvider: apiProvider,
      reason: finalReason,
      ...(!success
        ? {
            statusCode: extractHttpStatus(upstreamError ?? error),
            errorType:
              finalReason === ChatFailureReason.QuotaExhausted ||
              isQuotaExhaustedError(upstreamError ?? error)
                ? ChatFailureReason.QuotaExhausted
                : undefined,
          }
        : {}),
      orgId: this.metadata.orgId,
      sessionId: this.metadata.sessionId,
      baseUrl: this.metadata.baseUrl,
      assistantMessageId: this.metadata.assistantMessageId,
      retried: this.metadata.retried,
      providerRotated: this.metadata.providerRotated,
      ...(!success && this.metadata.upstreamTransportFailure
        ? {
            upstreamTransportStage: this.metadata.upstreamTransportStage,
            upstreamTransportFailure: this.metadata.upstreamTransportFailure,
          }
        : {}),
      ...this.additionalMetricLabels,
      ...(this.deploymentMode ? { deploymentMode: this.deploymentMode } : {}),
      ...(this.usageSource ? { usageSource: this.usageSource } : {}),
      ...(this.inferenceRegion
        ? { inferenceRegion: this.inferenceRegion }
        : {}),
      ...clientFailureLabels,
      ...(this.refusalCategory
        ? { refusalCategory: this.refusalCategory }
        : {}),
    };
    Metrics.addToCounter(metric, 1, labels);

    // Also record optional count metric with isError label
    if (this.countMetric) {
      // Metric labels skip the logger's scrubbing, and provider errors can
      // echo the credential they rejected.
      const errorMessage = this.omitErrorDetailFromLogs
        ? undefined
        : error instanceof Error
          ? scrubSecrets(error.message, { redactTelemetryContent: true })
          : error
            ? scrubSecrets(String(error), { redactTelemetryContent: true })
            : undefined;
      Metrics.addToCounter(this.countMetric, 1, {
        ...labels,
        isError: !success,
        ...(errorMessage ? { errorMessage } : {}),
      });
    }

    if (isSentryEnabled()) {
      const adapter = getSentryAdapter();
      adapter?.setTag(this.sentryTagName, success);
      if (this.refusalCategory) {
        adapter?.setTag('refusalCategory', this.refusalCategory);
      }
    }

    if (!success) {
      // Surface metadata attached to MetaError/ResponseError instances so
      // diagnostic context (e.g. truncated upstream body, statusCode) makes
      // it into the failure log. JSON serialization strips own properties
      // from Error objects -- without this hoist, fields set on
      // `error.metadata` would never reach Axiom. Mirrors the extraction
      // pattern used by `logException` in `@factory/logging`.
      const errorMetadata =
        !this.omitErrorDetailFromLogs &&
        (error instanceof MetaError || error instanceof ResponseError)
          ? error.metadata
          : undefined;
      logWarn('[LLM] Chat route failure', {
        ...errorMetadata,
        ...this.metadata,
        ...this.additionalMetricLabels,
        reason: finalReason,
        ...(this.omitErrorDetailFromLogs
          ? { errorName: error instanceof Error ? error.name : undefined }
          : { error }),
        modelId: this.modelId ?? 'notYetSet',
        apiProvider,
        ...clientFailureLabels,
        ...(metric === Metric.DROID_CHAT_CLIENT_FAILURE_COUNT &&
        finalReason === ChatFailureReason.RequestTooLarge
          ? this.requestDiagnostics?.()
          : {}),
        ...(this.refusalCategory
          ? { refusalCategory: this.refusalCategory }
          : {}),
      });
    }

    this.recorded = true;
  };

  // Client counter only: server counters feed adaptive routing.
  private getClientFailureLabels(error: unknown, reason: string | undefined) {
    const { status, networkCause, upstreamErrorHeader } =
      classifyLlmRequestFailure(error, {
        isCustomModel: this.byokApiProvider !== undefined,
      });
    const errorType =
      reason === ChatFailureReason.NetworkError ? networkCause : undefined;
    return {
      ...(status !== undefined && { statusCode: status }),
      ...(errorType && { errorType }),
      ...(upstreamErrorHeader !== undefined && { upstreamErrorHeader }),
    };
  }
}

/**
 * Creates a ChatOutcomeRecorder configured for LLM proxy routes.
 */
export function createOutcomeRecorderForProxy(
  usageSource: UsageSource = UsageSource.ManagedService
): ChatOutcomeRecorder {
  return new ChatOutcomeRecorder({
    successMetric: Metric.LLM_PROXY_SUCCESS_COUNT,
    failureMetric: Metric.LLM_PROXY_FAILURE_COUNT,
    countMetric: Metric.LLM_PROXY_COUNT,
    deploymentMode: PremDeploymentMode.FactoryHosted,
    usageSource,
  });
}
