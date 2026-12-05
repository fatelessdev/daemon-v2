import { MissionV2SessionKind } from '@factory/common/session';
import {
  ModelTransitionDetail,
  ModelTransitionSlot,
  ModelTransitionSource,
} from '@factory/droid-core/llms/client/enums';
import { logModelTransition } from '@factory/droid-core/llms/client/factory-router-routing';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo, logWarn } from '@factory/logging';
import { isDroidCoreModel } from '@factory/utils/llm';
import {
  getMissionV2SessionTagMetadata,
  missionV2AgentModelSettingsPatch,
} from '@factory/utils/session';

import { getI18n } from '@/i18n';
import {
  getModelDefaultReasoningEffort,
  getModelDisplayName,
} from '@/models/config';
import { isSideChatSession } from '@/services/delegatedSession/detection';
import { getMissionFileService } from '@/services/mission/MissionFileService';
import {
  isMissionOrchestratorSession,
  isMissionWorkerSession,
} from '@/services/mission/sessionTags';
import type { MissionStandardModelsToRestore } from '@/services/mission/types';
import { getSessionService } from '@/services/SessionService';
import {
  areStandardLimitsExhausted,
  type BillingLimitsFetchResult,
  deriveTokenLimitChoice,
  fetchTokenLimits,
} from '@/services/TokenLimitService';
import { UNKNOWN_DROID_CORE_OVERAGE_SNAPSHOT } from '@/utils/constants';
import { restoreStandardModels } from '@/utils/restoreStandardModels';
import type {
  DroidCoreOverageSnapshot,
  OveragePreference,
  SystemNoticeVisibility,
} from '@/utils/types';

import type { StandardModelsToRestore } from '@factory/common/session/settings';

interface DroidCoreSwapArgs {
  sessionId: string;
  sessionService: ReturnType<typeof getSessionService>;
  overagePreference: OveragePreference;
  recommendedCoreModel: string | null;
  hasAttemptedSwap: boolean;
  persistSystem: (text: string, visibility?: SystemNoticeVisibility) => void;
}

/**
 * Snapshot the billing state used by proactive and reactive Core routing.
 */
export async function resolveDroidCoreOverageSnapshot(
  billingLimitsRaw?: BillingLimitsFetchResult
): Promise<DroidCoreOverageSnapshot> {
  try {
    const result = billingLimitsRaw
      ? await deriveTokenLimitChoice(billingLimitsRaw)
      : await fetchTokenLimits();
    if (result.type === 'choice') {
      return {
        overagePreference: result.choice.overagePreference ?? null,
        recommendedCoreModel: result.choice.recommendedCoreModel ?? null,
        standardUsage: areStandardLimitsExhausted(
          result.choice.userActionRequired
        )
          ? 'exhausted'
          : 'available',
      };
    }
  } catch (error) {
    logWarn('[Agent] Failed to snapshot overage preference', {
      cause: error,
    });
  }

  return UNKNOWN_DROID_CORE_OVERAGE_SNAPSHOT;
}

/** Whether a model draws on Standard usage, so the Droid Core swap moves it. */
export function isStandardPoolModel(modelId: string | undefined): boolean {
  if (!modelId || modelId.startsWith('custom:')) return false;
  // Unknown built-ins name no pool, so they count as not Core and swap.
  return !isDroidCoreModel(modelId);
}

/**
 * Adds slots to the session's Droid Core restore record. A slot an earlier
 * swap already recorded is kept, so the session returns to the Standard model
 * it held before Core.
 */
export function recordStandardModelsToRestore(
  sessionService: Pick<
    ReturnType<typeof getSessionService>,
    'getStandardModelsToRestore' | 'setStandardModelsToRestore'
  >,
  restore: StandardModelsToRestore['restore']
): void {
  const existing = sessionService.getStandardModelsToRestore();
  sessionService.setStandardModelsToRestore({
    restore: { ...restore, ...existing?.restore },
  });
}

/**
 * Swap eligible main, spec, and mission model slots to Droid Core.
 *
 * Use proactively for exhausted turns or reactively after a recoverable 402.
 * Enterprise per-user caps must be filtered by the caller because Core cannot
 * bypass them. Each swapped slot's previous model is recorded so
 * {@link restoreStandardModels} can return it once Standard usage is back.
 * The swap leaves every level where it is and records it beside the model,
 * so a record without a level means its slot has none saved: the restore
 * removes a level the slot gained since.
 */
export async function swapEligibleModelsToDroidCore(
  args: DroidCoreSwapArgs & {
    trigger?: 'proactive' | 'reactive-402';
  }
): Promise<{ didSwap: boolean }> {
  const {
    sessionId,
    sessionService,
    overagePreference,
    recommendedCoreModel,
    hasAttemptedSwap,
    persistSystem,
    trigger = 'reactive-402',
  } = args;

  if (
    hasAttemptedSwap ||
    overagePreference !== 'droidCore' ||
    !recommendedCoreModel
  ) {
    return { didSwap: false };
  }

  const coreModelId = recommendedCoreModel;
  const coreEffort = getModelDefaultReasoningEffort(coreModelId);

  // A slot is swap-eligible when its model is non-custom, non-Core,
  // and different from the recommended core model.
  const isEligibleSlotModel = (modelId: string | undefined): boolean =>
    modelId !== coreModelId && isStandardPoolModel(modelId);

  let didSwap = false;
  const sessionRestore: StandardModelsToRestore['restore'] = {};

  // The detail carries whether the swap was proactive or a 402 reaction.
  const transitionDetail =
    trigger === 'proactive'
      ? ModelTransitionDetail.OverageProactive
      : ModelTransitionDetail.OverageReactive402;

  // ── Main model ──
  const previousMainModelId = sessionService.getModel();
  if (isEligibleSlotModel(previousMainModelId)) {
    // The configured choice, so an Auto Model slot routes again on return.
    sessionRestore.model = sessionService.getDisplayModel();
    sessionRestore.reasoningEffort = sessionService.getSavedReasoningEffort();
    sessionService.setModel(coreModelId);
    logModelTransition({
      sessionId,
      source: ModelTransitionSource.DetectorRecovery,
      detail: transitionDetail,
      previousModelId: previousMainModelId,
      targetModelId: coreModelId,
      slot: ModelTransitionSlot.Main,
    });
    didSwap = true;
  }

  // ── Spec-mode model ──
  if (sessionService.hasSpecModeModel()) {
    const previousSpecModelId = sessionService.getSpecModeModel();
    if (isEligibleSlotModel(previousSpecModelId)) {
      sessionRestore.specModeModel = sessionService.getDisplaySpecModeModel();
      sessionRestore.specModeReasoningEffort =
        sessionService.getSavedSpecModeReasoningEffort();
      sessionService.setSpecModeModel(coreModelId);
      logModelTransition({
        sessionId,
        source: ModelTransitionSource.DetectorRecovery,
        detail: transitionDetail,
        previousModelId: previousSpecModelId,
        targetModelId: coreModelId,
        slot: ModelTransitionSlot.Spec,
      });
      didSwap = true;
    }
  }

  // ── Workstreams agent model ──
  // Agents spawn on the orchestrator tag's agent model, or the orchestrator's
  // model when it is unset, and running agents adopt the tag's model at their
  // next turn, so pinning the tag to Core moves every agent. Agents left on
  // the default are recorded as null, as a mission's inherited worker slot
  // is: the restore clears the pin, and each agent returns to the Standard
  // model it remembered when it took the pin up.
  const tags = sessionService.getCurrentSessionTags?.();
  const missionV2Identity = getMissionV2SessionTagMetadata(tags);
  const shouldSwapAgents =
    missionV2Identity?.kind === MissionV2SessionKind.Orchestrator &&
    isEligibleSlotModel(missionV2Identity.agentModel ?? previousMainModelId) &&
    !isSideChatSession();
  if (shouldSwapAgents) {
    sessionRestore.agentModel = missionV2Identity.agentModel ?? null;
    sessionRestore.agentReasoningEffort =
      missionV2Identity.agentReasoningEffort;
  }

  // Saved before the agent tag write: that write persists at once, and a
  // failed save can still leave the Core agent model in memory.
  if (
    sessionRestore.model !== undefined ||
    sessionRestore.specModeModel !== undefined ||
    sessionRestore.agentModel !== undefined
  ) {
    recordStandardModelsToRestore(sessionService, sessionRestore);
  }

  if (shouldSwapAgents) {
    try {
      const patch = missionV2AgentModelSettingsPatch(tags, {
        agentModel: coreModelId,
        agentReasoningEffort: missionV2Identity.agentReasoningEffort,
      });
      if (patch) sessionService.patchTags(patch);
      logInfo('[Agent] Moved Workstreams agents to Droid Core', {
        reason: trigger,
        modelId: coreModelId,
      });
      didSwap = true;
    } catch (error) {
      logWarn('[Agent] Failed to move Workstreams agents to Droid Core', {
        cause: error,
        reason: trigger,
      });
    }
  }

  // ── Mission worker / validator models ──
  const isMissionOrchestrator = isMissionOrchestratorSession(tags);
  const isMissionWorker = isMissionWorkerSession(tags);
  // A side chat inherits main's mission tags; main owns the mission settings.
  if ((isMissionOrchestrator || isMissionWorker) && !isSideChatSession()) {
    const missionId = sessionService.getDecompMissionId() ?? sessionId;
    try {
      const missionFileService = getMissionFileService(missionId);
      const existing = await missionFileService.readEffectiveModelSettings();
      const isWorkerEligible = isEligibleSlotModel(existing.workerModel);
      const isValidatorEligible = isEligibleSlotModel(
        existing.validationWorkerModel
      );
      const desiredWorker = isWorkerEligible
        ? coreModelId
        : existing.workerModel;
      const desiredValidator = isValidatorEligible
        ? coreModelId
        : existing.validationWorkerModel;

      const workerNeedsWrite =
        existing.workerModel !== desiredWorker ||
        (desiredWorker === coreModelId &&
          existing.workerReasoningEffort !== coreEffort);
      const validatorNeedsWrite =
        existing.validationWorkerModel !== desiredValidator ||
        (desiredValidator === coreModelId &&
          existing.validationWorkerReasoningEffort !== coreEffort);

      if (workerNeedsWrite || validatorNeedsWrite) {
        if (isWorkerEligible || isValidatorEligible) {
          // Record the mission's own settings, not the effective ones: a slot
          // that inherited the global mission default is recorded as null so
          // the restore removes it and the mission keeps following the
          // default.
          const configured = await missionFileService.readModelSettings();
          const missionRestore: MissionStandardModelsToRestore['restore'] = {
            ...(isWorkerEligible && {
              workerModel: configured?.workerModel ?? null,
              workerReasoningEffort: configured?.workerReasoningEffort,
            }),
            ...(isValidatorEligible && {
              validationWorkerModel: configured?.validationWorkerModel ?? null,
              validationWorkerReasoningEffort:
                configured?.validationWorkerReasoningEffort,
            }),
          };
          const existingRecord =
            await missionFileService.readStandardModelsToRestore();
          await missionFileService.writeStandardModelsToRestore({
            restore: { ...missionRestore, ...existingRecord?.restore },
          });
          if (isMissionOrchestrator) {
            sessionService.setMissionStandardRestorePending(true);
          }
        }
        await missionFileService.writeModelSettings({
          ...(workerNeedsWrite && {
            workerModel: desiredWorker,
            workerReasoningEffort: coreEffort,
          }),
          ...(validatorNeedsWrite && {
            validationWorkerModel: desiredValidator,
            validationWorkerReasoningEffort: coreEffort,
          }),
        });
        didSwap = true;
        logInfo('[Agent] Persisted mission core models to disk', {
          reason: trigger,
          modelId: coreModelId,
        });
      }
    } catch (error) {
      logWarn('[Agent] Failed to persist mission core models', {
        cause: error,
        reason: trigger,
      });
    }
  }

  if (!didSwap) {
    return { didSwap: false };
  }

  persistSystem(
    getI18n().t('errors:agent.droidCoreSwitched', {
      model: getModelDisplayName(coreModelId),
    }),
    MessageVisibility.UserOnly
  );

  return { didSwap: true };
}

/** Route an exhausted turn to Core before its next model request. */
export async function routeExhaustedTurnToDroidCore(
  args: Omit<
    DroidCoreSwapArgs,
    'overagePreference' | 'recommendedCoreModel'
  > & {
    snapshot: DroidCoreOverageSnapshot;
  }
): Promise<{ didSwap: boolean }> {
  if (args.snapshot.standardUsage !== 'exhausted') {
    return { didSwap: false };
  }

  const { snapshot, ...swapArgs } = args;
  return await swapEligibleModelsToDroidCore({
    ...swapArgs,
    overagePreference: snapshot.overagePreference,
    recommendedCoreModel: snapshot.recommendedCoreModel,
    trigger: 'proactive',
  });
}

/**
 * Whether the Droid Core swap left anything to restore for this session: its
 * own model slots, or (for a mission orchestrator) the mission's worker and
 * validator slots.
 */
export async function hasPendingStandardRestore(args: {
  sessionId: string;
  sessionService: ReturnType<typeof getSessionService>;
}): Promise<boolean> {
  const { sessionId, sessionService } = args;
  if (sessionService.getStandardModelsToRestore() !== undefined) return true;
  // A side chat inherits main's mission tags; main owns the mission settings.
  if (
    !isMissionOrchestratorSession(sessionService.getCurrentSessionTags?.()) ||
    isSideChatSession()
  ) {
    return false;
  }
  try {
    const record = await getMissionFileService(
      sessionService.getDecompMissionId() ?? sessionId
    ).readStandardModelsToRestore();
    sessionService.setMissionStandardRestorePending(record !== undefined);
    return record !== undefined;
  } catch (error) {
    logWarn('[Agent] Failed to read mission Standard restore record', {
      cause: error,
    });
    return false;
  }
}

/**
 * Turn-start Droid Core routing: switch back to Standard first, then route an
 * exhausted turn to Droid Core, so the first request after a reset already
 * goes to Standard.
 */
export async function reconcileDroidCoreRouting(
  args: Omit<
    DroidCoreSwapArgs,
    'overagePreference' | 'recommendedCoreModel'
  > & {
    snapshot: DroidCoreOverageSnapshot;
    hasPendingStandardRestore: boolean;
  }
): Promise<{ didSwap: boolean }> {
  const { hasPendingStandardRestore: shouldRestore, ...routeArgs } = args;
  if (shouldRestore) {
    await restoreStandardModels({
      sessionId: routeArgs.sessionId,
      sessionService: routeArgs.sessionService,
      snapshot: routeArgs.snapshot,
      persistSystem: routeArgs.persistSystem,
    });
  }
  return await routeExhaustedTurnToDroidCore(routeArgs);
}
