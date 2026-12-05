import { useMemo, useSyncExternalStore } from 'react';

import {
  getSettingsService,
  subscribeToEffectiveSettings,
} from '@/services/SettingsService';

import type { MissionModelSettings } from '@factory/common/settings';

interface MissionDefaultSettings extends Required<MissionModelSettings> {
  orchestrator: string;
}

export function useMissionDefaultModelSettings(): MissionDefaultSettings {
  const orchestrator = useSyncExternalStore(subscribeToEffectiveSettings, () =>
    getSettingsService().getMissionOrchestratorModel()
  );
  const workerModel = useSyncExternalStore(subscribeToEffectiveSettings, () =>
    getSettingsService().getMissionWorkerModel()
  );
  const workerReasoningEffort = useSyncExternalStore(
    subscribeToEffectiveSettings,
    () => getSettingsService().getMissionWorkerReasoningEffort()
  );
  const validationWorkerModel = useSyncExternalStore(
    subscribeToEffectiveSettings,
    () => getSettingsService().getMissionValidationWorkerModel()
  );
  const validationWorkerReasoningEffort = useSyncExternalStore(
    subscribeToEffectiveSettings,
    () => getSettingsService().getMissionValidationWorkerReasoningEffort()
  );
  const skipScrutiny = useSyncExternalStore(subscribeToEffectiveSettings, () =>
    getSettingsService().getMissionSkipScrutiny()
  );
  const skipUserTesting = useSyncExternalStore(
    subscribeToEffectiveSettings,
    () => getSettingsService().getMissionSkipUserTesting()
  );

  return useMemo(
    () => ({
      orchestrator,
      workerModel,
      workerReasoningEffort,
      validationWorkerModel,
      validationWorkerReasoningEffort,
      skipScrutiny,
      skipUserTesting,
    }),
    [
      orchestrator,
      workerModel,
      workerReasoningEffort,
      validationWorkerModel,
      validationWorkerReasoningEffort,
      skipScrutiny,
      skipUserTesting,
    ]
  );
}
