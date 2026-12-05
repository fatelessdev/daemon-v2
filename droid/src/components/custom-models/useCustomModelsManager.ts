import { useMemo, useRef } from 'react';

import { logWarn } from '@factory/logging';
import { isAzureFoundryByokEnabled } from '@factory/runtime/settings';

import { CustomModelsManager } from '@/components/custom-models/CustomModelsManager';
import { areSettingsWritesProhibited } from '@/environment';
import { useMountEffect } from '@/hooks/useMountEffect';
import { getI18n } from '@/i18n';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { getEditorService } from '@/services/EditorService';
import { getSettingsService } from '@/services/SettingsService';

import type { DaemonSessionController } from '@factory/daemon-sdk';

function createCustomModelsManager(options: {
  getController: () => Promise<DaemonSessionController>;
  refresh: () => Promise<void>;
  areWritesProhibited: () => boolean;
}): CustomModelsManager {
  return new CustomModelsManager({
    list: async () => await (await options.getController()).listCustomModels(),
    upsert: async (params) =>
      await (await options.getController()).upsertCustomModel(params),
    delete: async (params) =>
      await (await options.getController()).deleteCustomModel(params),
    refresh: options.refresh,
    edit: async (content) =>
      await getEditorService().openTextAndWait({
        content,
        fileName: 'model.json',
        tempDirPrefix: 'factory-model-',
        sensitive: true,
      }),
    areWritesProhibited: options.areWritesProhibited,
    validationMessage: (code) =>
      getI18n().t(`common:customModels.validation.${code}`),
    message: (key) => getI18n().t(`common:customModels.${key}`),
    azureFoundry: isAzureFoundryByokEnabled,
  });
}

function disposeManager(manager: CustomModelsManager): void {
  void manager.dispose().catch(() => {
    logWarn('Could not remove a custom-model temporary draft');
  });
}

/** Call above PaneHost so reserved-pane preemption cannot discard a draft. */
export function useCustomModelsManager(): CustomModelsManager {
  const manager = useMemo(
    () =>
      createCustomModelsManager({
        getController: () =>
          getTuiDaemonAdapter().ensureConnectedAndGetController(),
        refresh: async () => {
          await getSettingsService().refreshFromSettingsManager();
        },
        areWritesProhibited: areSettingsWritesProhibited,
      }),
    []
  );
  useMountEffect(() => () => disposeManager(manager));
  return manager;
}

/**
 * One manager per machine a droid runs on, each writing that machine's
 * settings through its daemon, so a draft stays with the machine it is for.
 * This machine's settings are neither refreshed nor consulted: the
 * write-prohibition flag guards local settings files only.
 */
export function useRemoteCustomModelsManagers(): (
  machineId: string
) => CustomModelsManager {
  const managersRef = useRef(new Map<string, CustomModelsManager>());
  useMountEffect(() => () => {
    managersRef.current.forEach(disposeManager);
    managersRef.current.clear();
  });
  return useMemo(
    () => (machineId: string) => {
      const existing = managersRef.current.get(machineId);
      if (existing) return existing;
      const manager = createCustomModelsManager({
        getController: () =>
          getTuiDaemonAdapter().controllerForRemoteMachine(machineId),
        refresh: async () => {},
        areWritesProhibited: () => false,
      });
      managersRef.current.set(machineId, manager);
      return manager;
    },
    []
  );
}
