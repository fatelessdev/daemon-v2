import {
  ModelTransitionSlot,
  ModelTransitionSource,
} from '@factory/droid-core/llms/client/enums';
import { logModelTransition } from '@factory/droid-core/llms/client/factory-router-routing';
import { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import { DroidInteractionMode } from '@factory/droid-sdk-core/protocol/shared';
import { Metric, Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getAuthedUser } from '@factory/runtime/auth';
import {
  loggableModelRef,
  MISSION_ORCHESTRATOR_MIN_REASONING_EFFORTS,
} from '@factory/utils/llm';
import {
  evaluateMissionAccess,
  ORG_ACCESS_SETTINGS_UNVERIFIED_MESSAGE,
} from '@factory/utils/mission';
import { isMissionOrchestratorRecommendedModel } from '@factory/utils/models';

import { getRuntimeAuthConfig } from '@/environment';
import { areMissionsHidden } from '@/feature-flags/service';
import { getActiveMigrationRecord } from '@/services/migration/store';
import {
  MIGRATE_ACTIVE_MISSION_ENTRY_ERROR,
  MISSIONS_HIDDEN_ENTRY_ERROR,
} from '@/services/mission/constants';
import { EnterMissionResult } from '@/services/mission/types';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { fetchOveragePreferenceStatus } from '@/services/TokenLimitService';

/**
 * Enter Mission mode for the current session.
 * Upgrades the session to orchestrator type, sets the interaction mode to Mission,
 * and configures the model/effort for mission orchestration.
 *
 * Policy is checked here for fast UX feedback when creating a new mission.
 * AgentLoop.runAgentInternal() is the universal backstop that also covers
 * resumed sessions and exec paths.
 *
 * Returns the resolved settings so callers can propagate them to the daemon
 * explicitly rather than reading back from SessionService.
 */
/**
 * Throws when the current user/org is not allowed to start a mission, either
 * because mission access is restricted by the org admin or an overage
 * preference blocks new missions. Callers run this before any user-facing
 * mission entry UI (e.g. the readiness gate) so a restricted user sees the
 * restriction error rather than the gate.
 */
export async function assertMissionEntryAllowed(): Promise<void> {
  if (areMissionsHidden()) {
    throw new MetaError(MISSIONS_HIDDEN_ENTRY_ERROR);
  }
  const sessionId = getSessionService().getCurrentSessionId();
  if (sessionId && getActiveMigrationRecord(sessionId)) {
    throw new MetaError(MIGRATE_ACTIVE_MISSION_ENTRY_ERROR);
  }
  const orgAccess = await getSettingsService().getOrgAccessSettings();
  if (!orgAccess.verified) {
    throw new MetaError(ORG_ACCESS_SETTINGS_UNVERIFIED_MESSAGE);
  }
  const { missionPolicy } = orgAccess;
  const user = missionPolicy?.restrictedAccess
    ? await getAuthedUser(getRuntimeAuthConfig())
    : undefined;
  const overageStatus = await fetchOveragePreferenceStatus();

  const access = evaluateMissionAccess({
    missionPolicy,
    userId: user?.userId,
    overageStatus,
  });
  if (!access.allowed) {
    throw new MetaError(access.reason);
  }
}

export async function enterMissionMode(): Promise<EnterMissionResult> {
  const sessionService = getSessionService();
  const currentSessionType = sessionService.getDecompSessionType();

  if (currentSessionType === DecompSessionType.Orchestrator) {
    if (sessionService.getInteractionMode() !== DroidInteractionMode.Mission) {
      sessionService.setInteractionMode(DroidInteractionMode.Mission);
    }
    return {
      wasNew: false,
      modelId: sessionService.getModel(),
      reasoningEffort: sessionService.getRequestedReasoningEffort(),
      tags: sessionService.getCurrentSessionTags(),
    };
  }

  await sessionService.upgradeToOrchestratorSession();
  sessionService.setInteractionMode(DroidInteractionMode.Mission);

  const currentModel = sessionService.getModel();
  const currentEffort = sessionService.getRequestedReasoningEffort();
  const defaultOrchestratorModel =
    getSettingsService().getMissionOrchestratorModel();
  const defaultOrchestratorEffort =
    getSettingsService().getMissionOrchestratorReasoningEffort();

  if (
    isMissionOrchestratorRecommendedModel(
      currentModel,
      getSettingsService().getCustomModels()
    )
  ) {
    if (!MISSION_ORCHESTRATOR_MIN_REASONING_EFFORTS.includes(currentEffort)) {
      sessionService.setReasoningEffort(defaultOrchestratorEffort);
    }
  } else {
    sessionService.setModel(
      defaultOrchestratorModel,
      defaultOrchestratorEffort
    );
    sessionService.setReasoningEffort(defaultOrchestratorEffort);
    logModelTransition({
      sessionId: sessionService.getCurrentSessionId() ?? undefined,
      source: ModelTransitionSource.Mission,
      previousModelId: currentModel,
      targetModelId: defaultOrchestratorModel,
      slot: ModelTransitionSlot.Main,
    });
  }

  const resolvedModel = sessionService.getModel();
  const resolvedEffort = sessionService.getRequestedReasoningEffort();
  const resolvedTags = sessionService.getCurrentSessionTags();

  Metrics.addToCounter(Metric.MISSION_ENTERED_COUNT, 1, {
    modelId: loggableModelRef(resolvedModel),
    reasoningEffort: resolvedEffort,
  });

  return {
    wasNew: true,
    modelId: resolvedModel,
    reasoningEffort: resolvedEffort,
    tags: resolvedTags,
  };
}
