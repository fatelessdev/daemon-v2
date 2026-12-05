import { DecisionModelId } from '@factory/common/api/decision-models';
import { EXECUTE_RISK_CLASSIFIER_SHADOW } from '@factory/common/feature-flags';
import { RiskLevel } from '@factory/droid-sdk-core/protocol/tools';
import { logInfo, logWarn, Metric, Metrics } from '@factory/logging';
import { readDynamicConfig } from '@factory/runtime/feature-flags';
import { isByokOnlyPolicy } from '@factory/utils/models/policy';

import { getUsageTurnAttributionHeaders } from '@/agent/turnContext';
import { RISK_CLASSIFICATION_METRIC_OPTIONS } from '@/services/constants';
import { RiskClassificationFailureStage } from '@/services/enums';
import {
  classifyWithDecisionModel,
  isDecisionRiskClassifierAvailable,
} from '@/services/riskClassifiers/decisionRiskClassifier';
import { readModelContextWindow } from '@/services/sessionJsonl';
import { getSettingsService } from '@/services/SettingsService';
import type {
  ModelContextWindow,
  RiskClassifierResult,
} from '@/services/types';

import type { DynamicConfigTypes } from '@factory/common/feature-flags';
import type { CommandRiskClassifierRiskLevel } from '@factory/common/policy';
import type { FactoryTool, RiskSubject } from '@factory/droid-core/tools/types';
import type { AutonomyLevel } from '@factory/droid-sdk-core/protocol/shared';

type RiskClassificationObservation = {
  existingRiskLevel: RiskLevel;
  independentRiskLevel?: CommandRiskClassifierRiskLevel;
  failureStage?: RiskClassificationFailureStage;
};

type ShadowClassifierName = Exclude<
  DynamicConfigTypes[typeof EXECUTE_RISK_CLASSIFIER_SHADOW]['classifier'],
  'off'
>;

const RISK_CLASSIFIER_MODELS: Record<ShadowClassifierName, DecisionModelId> = {
  openai_decisions: DecisionModelId.Gpt6Luna,
};

function getEnabledRiskClassifier():
  | { model: DecisionModelId; sampleRate: number }
  | undefined {
  const config = readDynamicConfig(EXECUTE_RISK_CLASSIFIER_SHADOW);
  if (
    !config ||
    config.classifier === 'off' ||
    !isDecisionRiskClassifierAvailable() ||
    // Every classifier is Factory-managed inference, which the decision route
    // does not refuse for BYOK-only orgs.
    isByokOnlyPolicy(getSettingsService().getModelPolicy())
  ) {
    return undefined;
  }
  return {
    model: RISK_CLASSIFIER_MODELS[config.classifier],
    sampleRate: config.sampleRate,
  };
}

/** Whether `observeIndependentRiskClassification` would run a classifier. */
export function isRiskClassificationShadowEnabled(): boolean {
  return getEnabledRiskClassifier() !== undefined;
}

function parseExistingRiskLevel(value: unknown): RiskLevel | undefined {
  if (
    value === RiskLevel.LOW ||
    value === RiskLevel.MEDIUM ||
    value === RiskLevel.HIGH
  ) {
    return value;
  }
  return undefined;
}

async function readWindow(
  transcriptPath: string | undefined
): Promise<ModelContextWindow | undefined> {
  if (!transcriptPath) return undefined;
  try {
    return await readModelContextWindow(transcriptPath);
  } catch {
    logWarn(
      '[RiskClassification] Transcript window unavailable; classifying subject only'
    );
    return undefined;
  }
}

function recordRiskClassificationObservation(
  observation: RiskClassificationObservation,
  {
    autonomyLevel,
    model,
    cancelled,
    durationMs,
  }: {
    autonomyLevel: AutonomyLevel | undefined;
    model: DecisionModelId;
    cancelled: boolean;
    durationMs: number | undefined;
  }
): void {
  const failureStage = observation.failureStage ?? 'none';
  Metrics.addToCounter(
    Metric.COMMAND_RISK_CLASSIFICATION_OBSERVATION_COUNT,
    1,
    {
      existingRiskLevel: observation.existingRiskLevel,
      independentRiskLevel: observation.independentRiskLevel ?? 'unavailable',
      failureStage,
      autonomyLevel: autonomyLevel ?? 'unknown',
      // Reuses the allowlisted generic `model` label for the shadow-classifier
      // model (AC-1081); `model` is distinct from the auto-attached session
      // `tags.modelId`, so the shadow classifier's model stays separable from
      // the session's model.
      model,
      cancelled,
    },
    RISK_CLASSIFICATION_METRIC_OPTIONS
  );
  if (durationMs !== undefined) {
    Metrics.recordHistogram(
      Metric.COMMAND_RISK_CLASSIFICATION_DURATION_MS,
      durationMs,
      { failureStage, model, cancelled },
      RISK_CLASSIFICATION_METRIC_OPTIONS
    );
  }
}

/**
 * Run the classifier selected by `execute_risk_classifier_shadow` for a
 * sampled share of tool calls and emit its comparison with the model-authored
 * risk level. Call this from paths that must not use the independent result
 * for enforcement. Does nothing when the config selects no classifier, the
 * selected one is unavailable, the org is BYOK-only, or the call is not
 * sampled.
 * A call cancelled before its classification finished is still recorded,
 * marked `cancelled`. Never throws.
 */
export async function observeIndependentRiskClassification(params: {
  toolName: string;
  /** The registration dispatch resolved for `toolName`. */
  tool: FactoryTool;
  toolInput: Record<string, unknown>;
  cwd: string;
  sessionId?: string;
  transcriptPath?: string;
  toolCallId?: string;
  autonomyLevel?: AutonomyLevel;
  isCallCancelled?: () => boolean;
}): Promise<RiskClassificationObservation | undefined> {
  const enabled = getEnabledRiskClassifier();
  if (!enabled) {
    return undefined;
  }
  const { model, sampleRate } = enabled;
  const { tool } = params;
  if (!tool.riskSubject) {
    return undefined;
  }
  const existingRisk = parseExistingRiskLevel(params.toolInput.riskLevel);
  // The label is compared with the model's, so an unlabeled call has nothing
  // to compare against.
  if (existingRisk === undefined) {
    return undefined;
  }
  // Math.random() is below 1, so a rate of 1 samples every call.
  if (Math.random() >= sampleRate) {
    return undefined;
  }

  let subject: RiskSubject | undefined;
  try {
    subject = tool.riskSubject(params.toolInput);
  } catch {
    logWarn('[RiskClassification] Risk subject extraction unavailable');
  }

  // Read before the first wait: the call this observes does not wait for it,
  // so its turn can end, and the next one open, before the request is sent.
  const usageTurnAttributionHeaders = getUsageTurnAttributionHeaders();
  let result: RiskClassifierResult;
  if (!subject) {
    result = { failureStage: RiskClassificationFailureStage.SubjectExtraction };
  } else {
    try {
      result = await classifyWithDecisionModel(model, {
        subject,
        toolInput: params.toolInput,
        window: await readWindow(params.transcriptPath),
        cwd: params.cwd,
        sessionId: params.sessionId,
        toolCallId: params.toolCallId,
        usageTurnAttributionHeaders,
      });
    } catch (error) {
      logWarn('[RiskClassification] Independent classifier failed', {
        errorName: error instanceof Error ? error.name : 'unknown',
      });
      result = { failureStage: RiskClassificationFailureStage.Request };
    }
  }
  // The classification outlives the call it observes, so the call may have
  // been cancelled while it ran.
  const cancelled = params.isCallCancelled?.() === true;
  const observation: RiskClassificationObservation = {
    existingRiskLevel: existingRisk,
    ...(result.riskLevel !== undefined && {
      independentRiskLevel: result.riskLevel,
    }),
    ...(result.failureStage !== undefined && {
      failureStage: result.failureStage,
    }),
  };
  logInfo('[RiskClassification] Independent classifier observation', {
    ...result.details,
    state:
      observation.independentRiskLevel === undefined
        ? 'unavailable'
        : 'classified',
    previousState: observation.existingRiskLevel,
    ...(observation.independentRiskLevel !== undefined && {
      newState: observation.independentRiskLevel,
    }),
    ...(params.sessionId && { sessionId: params.sessionId }),
    ...(params.toolCallId && { toolCallId: params.toolCallId }),
    autonomyLevel: params.autonomyLevel ?? 'unknown',
    // Shadow-classifier model attribution so its observations stay separable
    // without a billing join (AC-1081). Reuses the generic
    // `modelId` log field; the session's main model still rides alongside as
    // `tags.modelId`, so the two never collide.
    modelId: result.modelId ?? model,
    cancelled,
    ...(observation.failureStage && { stage: observation.failureStage }),
  });
  // The metrics keep the backend's stable model id; the release that
  // answered is only logged, to keep metric labels low-cardinality.
  recordRiskClassificationObservation(observation, {
    autonomyLevel: params.autonomyLevel,
    model,
    cancelled,
    durationMs: result.details?.durationMs,
  });
  return observation;
}
