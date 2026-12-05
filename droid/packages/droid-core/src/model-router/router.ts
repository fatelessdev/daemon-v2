import { logException } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { ClassifierSource } from './constants';
import { buildFallbackDecision } from './selector';

import type {
  CandidateModel,
  ClassifierSignals,
  ModelRouter,
  ModelSelector,
  RouterDeps,
  RoutingDecision,
  TurnClassifier,
} from './types';

/**
 * On any classifier/selector failure, emits a fallback decision
 * pointed at the first caller-supplied candidate, with the rest as ordered
 * fallbacks. Callers must pre-filter candidates by org policy so the
 * fallback never lands on an out-of-policy model.
 */
export class Router implements ModelRouter {
  private readonly classifier: TurnClassifier;

  private readonly selector: ModelSelector;

  private readonly candidates: readonly [CandidateModel, ...CandidateModel[]];

  constructor(deps: RouterDeps) {
    if (deps.candidates.length === 0) {
      throw new MetaError('Router requires at least one candidate model');
    }
    this.classifier = deps.classifier;
    this.selector = deps.selector;
    this.candidates = deps.candidates as readonly [
      CandidateModel,
      ...CandidateModel[],
    ];
  }

  async route(signals: ClassifierSignals): Promise<RoutingDecision> {
    try {
      const classifierResult = await this.classifier.classify(
        signals,
        this.candidates
      );
      const { options, reason } = this.selector.select(
        classifierResult,
        signals,
        this.candidates
      );
      return {
        options,
        eligibleCandidateIds: this.candidates.map(
          (candidate) => candidate.modelId
        ),
        classifierResult,
        sessionId: signals.sessionId,
        reason,
      };
    } catch (error) {
      logException(
        error,
        '[Model-Router] Classifier/selector failed; using deterministic fallback',
        { sessionId: signals.sessionId }
      );
      return {
        ...buildFallbackDecision({
          rationale:
            'Classifier unavailable; falling back to the first candidate that can take this turn',
          candidates: this.candidates,
          requiresVision: signals.hasImages,
        }),
        eligibleCandidateIds: this.candidates.map(
          (candidate) => candidate.modelId
        ),
        classifierResult: {
          scores: [],
          latencyMs: 0,
          source: ClassifierSource.Fallback,
        },
        sessionId: signals.sessionId,
      };
    }
  }
}
