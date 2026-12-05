/**
 * Mission Control worker/validator model selector wrapper.
 */

import { Box, Text } from 'ink';
import { useCallback, useState } from 'react';

import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

import { MC_COLORS } from '@/components/mission-control/constants';
import { MissionModelTarget } from '@/components/mission-control/enums';
import type { MissionModelSelectorViewProps } from '@/components/mission-control/types';
import { ModelSelector } from '@/components/ModelSelector';
import { ReasoningEffortSelector } from '@/components/ReasoningEffortSelector';
import { useMissionDefaultModelSettings } from '@/hooks/useMissionDefaultModelSettings';
import { useSessionSettings } from '@/hooks/useSessionSettings';
import { getTuiModelConfig } from '@/models/config';
import { resolveIfFactoryRouterOrFallback } from '@/models/factoryRouterAvailability';
import { getSettingsUpdateErrorMessage } from '@/services/daemon/daemonErrorMessages';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { resolveMissionSettingsSnapshot } from '@/services/mission/missionSettingsSnapshot';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';

type SelectorStep = 'model' | 'reasoning';

export function MissionModelSelectorView({
  target,
  sessionId,
  onDone,
  onCancel,
}: MissionModelSelectorViewProps) {
  const { missionSettings } = useSessionSettings(sessionId);

  const [step, setStep] = useState<SelectorStep>('model');
  const [pendingModel, setPendingModel] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string>();
  const missionDefaults = useMissionDefaultModelSettings();

  const effectiveMissionSettings = resolveMissionSettingsSnapshot(
    missionDefaults,
    missionSettings
  );

  const currentModel =
    target === MissionModelTarget.Validation
      ? effectiveMissionSettings.validationWorkerModel
      : effectiveMissionSettings.workerModel;

  const currentReasoningEffort =
    target === MissionModelTarget.Validation
      ? effectiveMissionSettings.validationWorkerReasoningEffort
      : effectiveMissionSettings.workerReasoningEffort;

  const defaultModelId =
    target === MissionModelTarget.Validation
      ? missionDefaults.validationWorkerModel
      : missionDefaults.workerModel;

  const handleSetMissionDefault = useCallback(
    (modelId: string) => {
      const settingsService = getSettingsService();
      const slotLabel =
        target === MissionModelTarget.Validation
          ? 'missionValidationWorkerModel'
          : 'missionWorkerModel';
      const effectiveModelId = resolveIfFactoryRouterOrFallback(modelId, {
        slotLabel,
        sessionId: sessionId ?? undefined,
      });
      const effort = getTuiModelConfig(effectiveModelId).defaultReasoningEffort;
      if (target === MissionModelTarget.Validation) {
        settingsService.setMissionValidationWorkerModel(effectiveModelId);
        settingsService.setMissionValidationWorkerReasoningEffort(effort);
      } else {
        settingsService.setMissionWorkerModel(effectiveModelId);
        settingsService.setMissionWorkerReasoningEffort(effort);
      }
    },
    [sessionId, target]
  );

  const applySettings = useCallback(
    async (model: string, effort: ReasoningEffort) => {
      const activeSessionId = getSessionService().getCurrentSessionId();
      if (!activeSessionId) {
        onDone();
        return;
      }

      setSaveError(undefined);
      try {
        await getTuiDaemonAdapter().updateSessionSettings({
          sessionId: activeSessionId,
          missionSettings:
            target === MissionModelTarget.Validation
              ? {
                  validationWorkerModel: model,
                  validationWorkerReasoningEffort: effort,
                }
              : {
                  workerModel: model,
                  workerReasoningEffort: effort,
                },
        });
      } catch (error) {
        // The picker stays open so the user can read why and choose again.
        setSaveError(getSettingsUpdateErrorMessage(error));
        return;
      }
      onDone();
    },
    [onDone, target]
  );

  const handleModelSelect = useCallback(
    (model: string) => {
      const modelConfig = getTuiModelConfig(model);
      const supportedEfforts = modelConfig.supportedReasoningEfforts;

      // If model only supports one reasoning effort, apply it directly
      if (supportedEfforts.length <= 1) {
        const effort = supportedEfforts[0] ?? ReasoningEffort.None;
        void applySettings(model, effort);
        return;
      }

      // Multiple reasoning efforts supported - show selector
      setPendingModel(model);
      setStep('reasoning');
    },
    [applySettings]
  );

  const handleReasoningSelect = useCallback(
    (effort: ReasoningEffort) => {
      if (pendingModel) {
        void applySettings(pendingModel, effort);
      } else {
        // Fallback - should not happen
        onDone();
      }
    },
    [applySettings, onDone, pendingModel]
  );

  const handleReasoningCancel = useCallback(() => {
    // Go back to model selection
    setPendingModel(null);
    setStep('model');
  }, []);

  if (step === 'reasoning' && pendingModel) {
    const modelConfig = getTuiModelConfig(pendingModel);
    return (
      <Box flexDirection="column">
        <ReasoningEffortSelector
          currentEffort={currentReasoningEffort}
          supportedEfforts={modelConfig.supportedReasoningEfforts}
          disabledEfforts={modelConfig.disabledReasoningEfforts}
          onSelect={handleReasoningSelect}
          onCancel={handleReasoningCancel}
        />
        {saveError && <Text color={MC_COLORS.fail}>{saveError}</Text>}
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <ModelSelector
        currentModel={currentModel}
        currentReasoningEffort={currentReasoningEffort}
        defaultModelId={defaultModelId}
        onSetAsDefault={handleSetMissionDefault}
        onSelect={handleModelSelect}
        onCancel={onCancel ?? (() => {})}
        hideTabs
      />
      {saveError && <Text color={MC_COLORS.fail}>{saveError}</Text>}
    </Box>
  );
}
