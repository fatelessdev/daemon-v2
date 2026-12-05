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
import { isModelAllowed } from '@/models/availability';
import { getModelDisplayName } from '@/models/config';
import { isSideChatSession } from '@/services/delegatedSession/detection';
import { getMissionFileService } from '@/services/mission/MissionFileService';
import { isMissionOrchestratorSession } from '@/services/mission/sessionTags';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import type {
  DroidCoreOverageSnapshot,
  SystemNoticeVisibility,
} from '@/utils/types';

import type { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

/** Whether a restore target can still be used: available here and allowed by org policy. */
function isRestorableModel(
  modelId: string | null | undefined
): modelId is string {
  return typeof modelId === 'string' && isModelAllowed(modelId);
}

async function restoreMissionStandardModels(
  missionId: string,
  sessionService: ReturnType<typeof getSessionService>
): Promise<boolean> {
  try {
    const missionFileService = getMissionFileService(missionId);
    const record = await missionFileService.readStandardModelsToRestore();
    if (!record) return false;
    const {
      workerModel,
      workerReasoningEffort,
      validationWorkerModel,
      validationWorkerReasoningEffort,
    } = record.restore;
    // A slot recorded as null (it inherited the mission default) or holding
    // a model that is no longer usable is removed from the mission file, so
    // it follows the user's mission defaults.
    await missionFileService.writeModelSettings({
      ...(workerModel !== undefined &&
        (workerModel !== null && isRestorableModel(workerModel)
          ? { workerModel, workerReasoningEffort }
          : { workerModel: undefined, workerReasoningEffort: undefined })),
      ...(validationWorkerModel !== undefined &&
        (validationWorkerModel !== null &&
        isRestorableModel(validationWorkerModel)
          ? { validationWorkerModel, validationWorkerReasoningEffort }
          : {
              validationWorkerModel: undefined,
              validationWorkerReasoningEffort: undefined,
            })),
    });
    await missionFileService.clearStandardModelsToRestore();
    sessionService.setMissionStandardRestorePending(false);
    logInfo('[Agent] Restored mission Standard models', {
      reason: ModelTransitionDetail.StandardUsageRestored,
    });
    return workerModel !== undefined || validationWorkerModel !== undefined;
  } catch (error) {
    logWarn('[Agent] Failed to restore mission Standard models', {
      cause: error,
    });
    return false;
  }
}

/**
 * Returns a Workstreams orchestrator's agents to the agent settings the Droid
 * Core swap replaced. A model recorded as null (agents inherited the
 * orchestrator's model) is cleared with its effort kept; one no longer usable
 * is cleared with its effort. Either way new agents follow the orchestrator's
 * model again. A non-Core agent model picked since the swap already released
 * the slot. Returns whether the agent model changed.
 */
function restoreMissionV2AgentModel(
  sessionService: ReturnType<typeof getSessionService>,
  restore: {
    agentModel: string | null;
    agentReasoningEffort?: ReasoningEffort;
  }
): boolean {
  const tags = sessionService.getCurrentSessionTags?.();
  const identity = getMissionV2SessionTagMetadata(tags);
  if (
    identity?.kind !== MissionV2SessionKind.Orchestrator ||
    identity.agentModel === undefined
  ) {
    sessionService.releaseStandardModelToRestore('agent');
    return false;
  }
  try {
    const { agentModel, agentReasoningEffort } = restore;
    const patch = missionV2AgentModelSettingsPatch(
      tags,
      agentModel === null
        ? { agentReasoningEffort }
        : isRestorableModel(agentModel)
          ? { agentModel, agentReasoningEffort }
          : undefined
    );
    if (patch) sessionService.patchTags(patch);
    sessionService.releaseStandardModelToRestore('agent');
    logInfo('[Agent] Restored Workstreams agent Standard model', {
      reason: ModelTransitionDetail.StandardUsageRestored,
    });
    return true;
  } catch (error) {
    logWarn('[Agent] Failed to restore Workstreams agent Standard model', {
      cause: error,
    });
    return false;
  }
}

/**
 * Returns the session slots (and, for a mission orchestrator, the mission
 * worker and validator slots) that the Droid Core swap moved, once a
 * finished billing check reports Standard usage available. A recorded model
 * that is no longer available or allowed falls back to the default for its
 * slot. Callers pass a billing check fetched at the start of the turn.
 */
export async function restoreStandardModels(args: {
  sessionId: string;
  sessionService: ReturnType<typeof getSessionService>;
  snapshot: DroidCoreOverageSnapshot | undefined;
  persistSystem: (text: string, visibility?: SystemNoticeVisibility) => void;
}): Promise<void> {
  const { sessionId, sessionService, snapshot, persistSystem } = args;
  if (snapshot?.standardUsage !== 'available') return;

  let restoredSessionModel: string | undefined;
  let didRestoreAgents = false;
  const record = sessionService.getStandardModelsToRestore();
  if (record) {
    // Each slot leaves the record only once its setter succeeds, so a slot
    // that fails to restore is retried on the next turn.
    const { model, reasoningEffort, specModeModel, specModeReasoningEffort } =
      record.restore;
    // A Workstreams agent keeps a Droid Core agent model its workstream still
    // names; it returns to its Standard model once the workstream lifts it.
    const identity = getMissionV2SessionTagMetadata(
      sessionService.getCurrentSessionTags?.()
    );
    const isHeldByAgentModel =
      identity?.kind === MissionV2SessionKind.Agent &&
      identity.agentModel !== undefined &&
      isDroidCoreModel(identity.agentModel);
    if (model !== undefined && !isHeldByAgentModel) {
      const previousModelId = sessionService.getModel();
      const target = isRestorableModel(model)
        ? model
        : getSettingsService().getModel();
      try {
        // A record with no level means the slot had none saved; a level set
        // during the swap does not outlast it.
        sessionService.setModel(
          target,
          target === model ? (reasoningEffort ?? null) : undefined
        );
        sessionService.releaseStandardModelToRestore('main');
        restoredSessionModel = target;
        logModelTransition({
          sessionId,
          source: ModelTransitionSource.DetectorRecovery,
          detail: ModelTransitionDetail.StandardUsageRestored,
          previousModelId,
          targetModelId: target,
          slot: ModelTransitionSlot.Main,
        });
      } catch (error) {
        logWarn('[Agent] Failed to restore Standard main model', {
          cause: error,
        });
      }
    }
    if (specModeModel !== undefined) {
      const previousModelId = sessionService.getSpecModeModel();
      try {
        if (isRestorableModel(specModeModel)) {
          sessionService.setSpecModeModel(
            specModeModel,
            specModeReasoningEffort ?? null
          );
        } else {
          sessionService.clearSpecModeModel();
        }
        sessionService.releaseStandardModelToRestore('spec');
        const targetModelId = sessionService.getSpecModeModel();
        restoredSessionModel ??= targetModelId;
        logModelTransition({
          sessionId,
          source: ModelTransitionSource.DetectorRecovery,
          detail: ModelTransitionDetail.StandardUsageRestored,
          previousModelId,
          targetModelId,
          slot: ModelTransitionSlot.Spec,
        });
      } catch (error) {
        logWarn('[Agent] Failed to restore Standard spec mode model', {
          cause: error,
        });
      }
    }
    const { agentModel, agentReasoningEffort } = record.restore;
    if (agentModel !== undefined) {
      // A side chat inherits main's tags and record; main owns the agent
      // settings, so the side chat only drops its copy of the slot.
      if (isSideChatSession()) {
        sessionService.releaseStandardModelToRestore('agent');
      } else {
        didRestoreAgents = restoreMissionV2AgentModel(sessionService, {
          agentModel,
          agentReasoningEffort,
        });
      }
    }
  }

  // A side chat inherits main's mission tags; main owns the mission settings.
  const didRestoreMission =
    isMissionOrchestratorSession(sessionService.getCurrentSessionTags?.()) &&
    !isSideChatSession()
      ? await restoreMissionStandardModels(
          sessionService.getDecompMissionId() ?? sessionId,
          sessionService
        )
      : false;

  if (
    restoredSessionModel === undefined &&
    !didRestoreMission &&
    !didRestoreAgents
  ) {
    return;
  }

  persistSystem(
    restoredSessionModel !== undefined
      ? getI18n().t('errors:agent.droidCoreStandardRestored', {
          model: getModelDisplayName(restoredSessionModel),
        })
      : didRestoreMission
        ? getI18n().t('errors:agent.droidCoreStandardRestoredMission')
        : getI18n().t('errors:agent.droidCoreStandardRestoredAgents'),
    MessageVisibility.UserOnly
  );
}
