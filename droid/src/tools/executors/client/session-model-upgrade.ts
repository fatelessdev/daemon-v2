import { ToolExecutionErrorType } from '@factory/common/session';
import { ModelTransitionSource } from '@factory/droid-core/llms/client/enums';
import { logModelTransition } from '@factory/droid-core/llms/client/factory-router-routing';
import { RoutingReason } from '@factory/droid-core/model-router';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { logWarn } from '@factory/logging';
import { ToolAbortError } from '@factory/logging/errors';
import { isRouterModel } from '@factory/utils/llm';

import { getModelDefaultReasoningEffort } from '@/models/config';
import { UpgradeFailureReason } from '@/models/enums';
import { resolveUpgradeTarget } from '@/models/sessionModelUpgrade';
import { getSessionService } from '@/services/SessionService';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type { SessionModelUpgradeToolInput } from '@factory/droid-core/tools/definitions/cli';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

const UPGRADE_FAILED_USER_MESSAGE = 'Could not upgrade the session model';

/** `reason` extends UpgradeFailureReason with executor-only refusals. */
function failedUpgradeResult(
  llmError: string,
  context: { sessionId: string | undefined; reason: string }
): DraftToolFeedback<string> {
  logWarn('[Model-Router] Session model upgrade failed', {
    sessionId: context.sessionId,
    reason: context.reason,
  });
  return {
    type: DraftToolFeedbackType.Result,
    isError: true,
    errorType: ToolExecutionErrorType.EnvironmentStateError,
    llmError,
    userError: UPGRADE_FAILED_USER_MESSAGE,
  };
}

export class UpgradeSessionModelExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  SessionModelUpgradeToolInput
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    _parameters: SessionModelUpgradeToolInput
  ): AsyncGenerator<DraftToolFeedback<string>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    // Turn-level guard: the cached router pick outlives router turns (it
    // is retained while either slot is still Auto Model), so only the
    // active display model distinguishes a router-driven turn from one
    // whose model the user explicitly selected. Never override an
    // explicit choice. Tool availability applies the same gate; this
    // covers races where the active slot changed after the tool list
    // was built.
    const sessionModelId = getSessionService().getDisplayActiveModel();
    const failureContext = (reason: string) => ({
      sessionId: dependencies.sessionId,
      reason,
    });
    if (!isRouterModel(sessionModelId)) {
      yield failedUpgradeResult(
        'The model for this turn was explicitly selected by the user, so the session model was not changed. Continue with the current model.',
        failureContext('explicit_model_turn')
      );
      return;
    }

    const resolution = await resolveUpgradeTarget(
      sessionModelId,
      getSessionService().getEffectiveFactoryRouterModel()
    );

    if (resolution.reason === UpgradeFailureReason.NoEffectiveModel) {
      yield failedUpgradeResult(
        'Cannot upgrade an Auto Model session before the router has selected a concrete model.',
        failureContext(resolution.reason)
      );
      return;
    }

    if (resolution.reason === UpgradeFailureReason.UpgradeNotDefined) {
      yield failedUpgradeResult(
        'No upgrade path is defined for the routed session model.',
        failureContext(resolution.reason)
      );
      return;
    }

    if (resolution.reason === UpgradeFailureReason.TargetNotAvailable) {
      yield failedUpgradeResult(
        'The configured upgrade target model is not available for this session.',
        failureContext(resolution.reason)
      );
      return;
    }

    if (resolution.reason === UpgradeFailureReason.TargetNotAllowed) {
      yield failedUpgradeResult(
        'The configured upgrade target model is blocked by policy.',
        failureContext(resolution.reason)
      );
      return;
    }

    if (!resolution.targetModelId || !resolution.concreteModelId) {
      yield failedUpgradeResult(
        'No upgrade path is defined for the routed session model.',
        failureContext(UpgradeFailureReason.UpgradeNotDefined)
      );
      return;
    }

    if (resolution.targetModelId === resolution.concreteModelId) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value:
          'Routed session model is already at the maximum tier. No upgrade needed.',
      };
      return;
    }

    // Overwrite the cached pick and leave the session model as the
    // router so the user's preference is preserved. Sticky for the rest
    // of the session (the routing layer never re-classifies once
    // effectiveFactoryRouterModel is populated). Success/error strings
    // here intentionally avoid the concrete model names -- exposing the
    // routed pick to the LLM (and via it the user) defeats the point
    // of presenting Router as an abstracted router.
    const reasoningEffort = getModelDefaultReasoningEffort(
      resolution.targetModelId
    );
    const sessionService = getSessionService();
    const previous = sessionService.getEffectiveFactoryRouterModel();
    sessionService.setEffectiveFactoryRouterModel({
      modelId: resolution.targetModelId,
      reasoningEffort,
      reason: RoutingReason.AgentEscalated,
      fallbacks: previous?.fallbacks?.filter(
        (candidate) => candidate.modelId !== resolution.targetModelId
      ),
    });
    logModelTransition({
      sessionId: dependencies.sessionId,
      source: ModelTransitionSource.ModelSelfUpgrade,
      previousModelId: resolution.concreteModelId,
      targetModelId: resolution.targetModelId,
    });

    yield {
      type: DraftToolFeedbackType.Result,
      isError: false,
      value: 'Upgraded routed session model.',
    };
  }
}
