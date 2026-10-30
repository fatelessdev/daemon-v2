import { LLMMessageCallType } from '@factory/common/llm';
import { sendCompletion } from '@factory/droid-core/llms/client/sendMessage';
import {
  FactoryRouterUnavailableError,
  ClassifierSource,
  Router,
  TaskClassifier,
  buildFallbackOptions,
  defaultModelSelector,
  resolveFallbackRoutingReason,
} from '@factory/droid-core/model-router';
import { logInfo } from '@factory/logging';
import { loggableModelRef } from '@factory/utils/llm';

import { getAllowedFactoryRouterCandidates } from '@/models/factoryRouterAvailability';
import { getFactoryRouterServing } from '@/models/factoryRouterByok';
import { createOneShotSendMessageClient } from '@/services/oneShotSendMessageClient';
import { getSettingsService } from '@/services/SettingsService';

import type {
  ClassifierSignals,
  ModelRouter,
  RoutingDecision,
} from '@factory/droid-core/model-router';

async function routeFactoryRouterTurn(
  signals: ClassifierSignals
): Promise<RoutingDecision> {
  // The configured router id in the signals selects the candidate set
  // (`auto-fast` routes among fast variants); absent, base candidates.
  const allowedCandidates = getAllowedFactoryRouterCandidates(
    signals.routerModelId
  );
  const [first] = allowedCandidates;
  if (!first) {
    throw new FactoryRouterUnavailableError(
      'No Auto Model candidate models are allowed for this user',
      { sessionId: signals.sessionId }
    );
  }

  // A pool of one has a forced outcome; checked before classifier
  // availability so it reports as single-candidate, not as a fallback.
  if (allowedCandidates.length === 1) {
    logInfo(
      '[Model-Router] Single eligible candidate; skipping classification',
      {
        sessionId: signals.sessionId,
        modelId: loggableModelRef(first.modelId),
      }
    );
    return {
      options: buildFallbackOptions(
        'Single eligible candidate; classification skipped',
        first
      ),
      eligibleCandidateIds: allowedCandidates.map(
        (candidate) => candidate.modelId
      ),
      classifierResult: {
        scores: [],
        latencyMs: 0,
        source: ClassifierSource.SingleCandidate,
      },
      sessionId: signals.sessionId,
      reason: resolveFallbackRoutingReason(allowedCandidates),
    };
  }

  const classifierModel = getFactoryRouterServing().resolveClassifierModel();
  if (classifierModel === undefined) {
    logInfo(
      '[Model-Router] No classifier model allowed; using deterministic fallback',
      {
        sessionId: signals.sessionId,
        modelId: loggableModelRef(first.modelId),
      }
    );
    return {
      options: buildFallbackOptions(
        'No classifier model allowed by policy; using first allowed candidate',
        first
      ),
      eligibleCandidateIds: allowedCandidates.map(
        (candidate) => candidate.modelId
      ),
      classifierResult: {
        scores: [],
        latencyMs: 0,
        source: ClassifierSource.Fallback,
      },
      sessionId: signals.sessionId,
      reason: resolveFallbackRoutingReason(allowedCandidates),
    };
  }

  const router = new Router({
    classifier: new TaskClassifier({
      sendMessageClient: createOneShotSendMessageClient({
        messageCallType: LLMMessageCallType.ModelRouting,
      }),
      sendCompletion,
      modelId: classifierModel.modelId,
      telemetrySource: classifierModel.telemetrySource,
      customGuidance: getSettingsService().getFactoryRouterGuidance(),
      customRules: getSettingsService().getFactoryRouterRules(),
    }),
    selector: defaultModelSelector,
    candidates: allowedCandidates,
  });
  return await router.route(signals);
}

export const cliFactoryRouter: ModelRouter = Object.freeze({
  route: routeFactoryRouterTurn,
});
