import { LLMMessageCallType } from '@factory/common/llm';
import { ModelInit } from '@factory/droid-core/llms/client/llmClients';
import { sendCompletion } from '@factory/droid-core/llms/client/sendMessage';
import {
  FactoryRouterUnavailableError,
  ClassifierSource,
  Router,
  TaskClassifier,
  buildFallbackDecision,
  defaultModelSelector,
} from '@factory/droid-core/model-router';
import { logInfo, logWarnOnce } from '@factory/logging';
import { loggableModelRef } from '@factory/utils/llm';
import { findCustomModel } from '@factory/utils/models';

import { getAllowedFactoryRouterCandidates } from '@/models/factoryRouterAvailability';
import {
  getFactoryRouterServing,
  resolveFactoryRouterGenerationModel,
} from '@/models/factoryRouterByok';
import { createOneShotSendMessageClient } from '@/services/oneShotSendMessageClient';
import { getSettingsService } from '@/services/SettingsService';

import type {
  CandidateModel,
  ClassifierSignals,
  ModelRouter,
  RoutingDecision,
} from '@factory/droid-core/model-router';

/**
 * A candidate whose BYOK credential cannot initialize fails any turn routed to
 * it, so it is dropped while another candidate remains. When none remains,
 * the pool is kept so the turn reports the missing credential itself.
 */
function withoutUninitializableCandidates(
  candidates: CandidateModel[],
  sessionId: string
): CandidateModel[] {
  const customModels = getSettingsService().getCustomModels();
  const failures = candidates.map((candidate) => {
    const customModel = findCustomModel(
      resolveFactoryRouterGenerationModel(candidate.modelId),
      customModels
    );
    return customModel
      ? ModelInit.findCredentialFailureReason(customModel)
      : undefined;
  });
  const usable = candidates.filter((_candidate, index) => !failures[index]);
  if (usable.length === 0) return candidates;
  candidates.forEach((candidate, index) => {
    const reason = failures[index];
    if (!reason) return;
    // The skipped model stays configured, so the user and admin are told
    // once why it is never picked; the variable itself is never logged.
    logWarnOnce(
      `${reason}:${candidate.modelId}`,
      '[Model-Router] Candidate model credential cannot initialize; routing to the other candidates',
      { sessionId, modelId: loggableModelRef(candidate.modelId), reason },
      { scope: { key: 'model-router-candidate-credential', maxKeys: 100 } }
    );
  });
  return usable;
}
async function routeFactoryRouterTurn(
  signals: ClassifierSignals
): Promise<RoutingDecision> {
  // The configured router id in the signals selects the candidate set
  // (`auto-fast` routes among fast variants); absent, base candidates.
  const allowedCandidates = withoutUninitializableCandidates(
    getAllowedFactoryRouterCandidates(signals.routerModelId),
    signals.sessionId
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
      ...buildFallbackDecision({
        rationale: 'Single eligible candidate; classification skipped',
        candidates: allowedCandidates,
      }),
      eligibleCandidateIds: allowedCandidates.map(
        (candidate) => candidate.modelId
      ),
      classifierResult: {
        scores: [],
        latencyMs: 0,
        source: ClassifierSource.SingleCandidate,
      },
      sessionId: signals.sessionId,
    };
  }

  // Every deterministic fallback leads with the first allowed candidate that
  // can take this turn (see buildFallbackDecision).
  const deterministicFallback = (rationale: string): RoutingDecision => ({
    ...buildFallbackDecision({
      rationale,
      candidates: allowedCandidates,
      requiresVision: signals.hasImages,
    }),
    eligibleCandidateIds: allowedCandidates.map(
      (candidate) => candidate.modelId
    ),
    classifierResult: {
      scores: [],
      latencyMs: 0,
      source: ClassifierSource.Fallback,
    },
    sessionId: signals.sessionId,
  });

  const classifierModel = getFactoryRouterServing().resolveClassifierModel();
  if (classifierModel === undefined) {
    const decision = deterministicFallback(
      'No classifier model allowed by policy; using the first allowed candidate that can take this turn'
    );
    logInfo(
      '[Model-Router] No classifier model allowed; using deterministic fallback',
      {
        sessionId: signals.sessionId,
        modelId: loggableModelRef(decision.options[0]?.modelId),
      }
    );
    return decision;
  }
  const classifierCustomModel = findCustomModel(
    classifierModel.modelId,
    getSettingsService().getCustomModels()
  );
  // A BYOK classifier with an unresolved `${VAR}` fails initialization on
  // every turn, so it is treated as no classifier instead of being called.
  const credentialFailure =
    classifierCustomModel &&
    ModelInit.findCredentialFailureReason(classifierCustomModel);
  if (credentialFailure) {
    const decision = deterministicFallback(
      'Classifier model credential cannot initialize; using the first allowed candidate that can take this turn'
    );
    // Auto Model falls back on every turn until this is fixed, so the warning
    // is recorded once per reason.
    logWarnOnce(
      credentialFailure,
      '[Model-Router] Classifier model credential cannot initialize; using deterministic fallback',
      {
        sessionId: signals.sessionId,
        modelId: loggableModelRef(decision.options[0]?.modelId),
        reason: credentialFailure,
      },
      { scope: { key: 'model-router-classifier-credential', maxKeys: 100 } }
    );
    return decision;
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
