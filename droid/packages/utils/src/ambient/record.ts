import { AmbientMode, AmbientSurface } from '@factory/common/feature-flags';
import { logInfo, Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';

import { AmbientDecisionKind, AmbientFeedbackState } from './enums';

import type {
  AmbientDecision,
  AmbientFeedback,
  MultiplayerAmbientModeConfig,
} from './types';
import type { LogMetadata } from '@factory/logging';

/** Only the error's class name: messages can echo provider or caller text. */
function errorKind(error: unknown): string | undefined {
  if (error === undefined) return undefined;
  return error instanceof Error ? error.name : typeof error;
}

/**
 * The score compared to the threshold. A proactive decision has two, and the
 * lower one decides.
 */
function decidingConfidence(decision: AmbientDecision): number | undefined {
  const { confidence, answerConfidence } = decision;
  if (confidence === undefined || answerConfidence === undefined) {
    return confidence;
  }
  return Math.min(confidence, answerConfidence);
}

/**
 * Records one ambient decision as the `[Ambient] Decision` log line and its
 * count and latency metrics, the same on every surface. `metadata` adds the
 * caller's identifiers; nothing here may carry message text.
 */
export function recordAmbientDecision({
  surface,
  config,
  decision,
  durationMs,
  metadata,
}: {
  surface: AmbientSurface;
  config: MultiplayerAmbientModeConfig | undefined;
  decision: AmbientDecision;
  durationMs: number;
  metadata?: LogMetadata;
}): void {
  const kindConfig =
    decision.kind === AmbientDecisionKind.Proactive &&
    surface !== AmbientSurface.Workstream
      ? config?.surfaces[surface].proactive
      : config?.surfaces[surface];
  const mode = kindConfig?.mode ?? AmbientMode.Off;
  const errorName = errorKind(decision.error);
  logInfo('[Ambient] Decision', {
    ...metadata,
    surface,
    state: mode,
    outcome: decision.verdict,
    result: decision.modelVerdict,
    source: decision.source,
    reason: decision.reason,
    // For a proactive decision `value` is the lower of "is it a question"
    // and "can Droid answer it"; when it is under `threshold`, `reason`
    // names which of the two it was.
    value: decidingConfidence(decision),
    // How many tool and repo names the model was shown; the names are the
    // organization's own.
    count: decision.reachCount ?? metadata?.count,
    threshold: kindConfig?.threshold,
    // Both proactive scores, so each can be read against `threshold` on its
    // own.
    ...(decision.kind === AmbientDecisionKind.Proactive && {
      questionConfidence: decision.confidence,
      answerConfidence: decision.answerConfidence,
    }),
    durationMs,
    modelId: config?.model,
    version: decision.promptVersion,
    subtype: decision.kind,
    errorName,
  });
  const labels = {
    surface,
    kind: decision.kind,
    type: mode,
    source: decision.source,
    model: config?.model,
  };
  Metrics.addToCounter(Metric.AMBIENT_DECISION_COUNT, 1, {
    ...labels,
    outcome: decision.verdict,
    classification: decision.modelVerdict,
    reason: decision.reason,
    errorType: errorName,
  });
  Metrics.recordHistogram(
    Metric.AMBIENT_DECISION_LATENCY_MS,
    durationMs,
    labels
  );
}

/**
 * Records the votes on one answer Droid asked for feedback on as the
 * `[Ambient] Feedback` log line, the same on every surface. `metadata`
 * adds the caller's identifiers; nothing here may carry message text.
 */
export function recordAmbientFeedback({
  surface,
  kind,
  feedback,
  metadata,
}: {
  surface: AmbientSurface;
  kind: AmbientDecisionKind;
  feedback: AmbientFeedback;
  metadata?: LogMetadata;
}): void {
  logInfo('[Ambient] Feedback', {
    ...metadata,
    surface,
    subtype: kind,
    state: feedback.state,
    ...(feedback.state === AmbientFeedbackState.Read
      ? {
          // `count` is the thumbs up; `totalCount` adds the thumbs down.
          count: feedback.upVoters.length,
          totalCount: feedback.upVoters.length + feedback.downVoters.length,
        }
      : { reason: feedback.reason }),
  });
}
