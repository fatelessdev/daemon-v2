import {
  ModelTransitionDetail,
  ModelTransitionSlot,
  ModelTransitionSource,
} from '@factory/droid-core/llms/client/enums';
import { logModelTransition } from '@factory/droid-core/llms/client/factory-router-routing';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo, logWarn } from '@factory/logging';

import { getI18n } from '@/i18n';
import { isModelAllowed } from '@/models/availability';
import { getModelDisplayName } from '@/models/config';
import { getMissionFileService } from '@/services/mission/MissionFileService';
import { isMissionOrchestratorSession } from '@/services/mission/sessionTags';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import type { DroidCoreOverageSnapshot } from '@/utils/types';

/** Whether a restore target can still be used: available here and allowed by org policy. */
function isRestorableModel(modelId: string | undefined): modelId is string {
  return modelId !== undefined && isModelAllowed(modelId);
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
  persistSystem: (text: string, visibility?: MessageVisibility) => void;
}): Promise<void> {
  const { sessionId, sessionService, snapshot, persistSystem } = args;
  if (snapshot?.standardUsage !== 'available') return;

  let restoredSessionModel: string | undefined;
  const record = sessionService.getStandardModelsToRestore();
  if (record) {
    // Each slot leaves the record only once its setter succeeds, so a slot
    // that fails to restore is retried on the next turn.
    const { model, reasoningEffort, specModeModel, specModeReasoningEffort } =
      record.restore;
    if (model !== undefined) {
      const previousModelId = sessionService.getModel();
      const target = isRestorableModel(model)
        ? model
        : getSettingsService().getModel();
      try {
        sessionService.setModel(
          target,
          target === model ? reasoningEffort : undefined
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
            specModeReasoningEffort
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
  }

  const didRestoreMission = isMissionOrchestratorSession(
    sessionService.getCurrentSessionTags?.()
  )
    ? await restoreMissionStandardModels(
        sessionService.getDecompMissionId() ?? sessionId,
        sessionService
      )
    : false;

  if (restoredSessionModel === undefined && !didRestoreMission) return;

  persistSystem(
    restoredSessionModel !== undefined
      ? getI18n().t('errors:agent.droidCoreStandardRestored', {
          model: getModelDisplayName(restoredSessionModel),
        })
      : getI18n().t('errors:agent.droidCoreStandardRestoredMission'),
    MessageVisibility.UserOnly
  );
}
