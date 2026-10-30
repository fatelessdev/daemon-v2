import { Box } from 'ink';
import { createContext, useContext, useRef, useState } from 'react';

import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { DroidInteractionMode } from '@factory/droid-sdk-core/protocol/shared';

import { CustomModelsContext } from '@/components/custom-models/CustomModelsContext';
import { ModelSelector } from '@/components/ModelSelector';
import type { ModelSelectorPaneWiring } from '@/components/panes/types';
import { ReasoningEffortSelector } from '@/components/ReasoningEffortSelector';
import { useStandardModelAvailability } from '@/hooks/useStandardModelAvailability';
import { getI18n } from '@/i18n';
import {
  getReasoningEffortDisplayName,
  getTuiModelConfig,
} from '@/models/config';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { UserModelSelection } from '@factory/common/llm';
import type { ReactElement } from 'react';

/**
 * Wiring for {@link ModelSelectorPane}. Provided by `app.tsx` (which owns the
 * session/model state and switch functions) and consumed by the pane. Null when
 * no provider is mounted, in which case the pane renders nothing.
 */
export const ModelSelectorPaneContext =
  createContext<ModelSelectorPaneWiring | null>(null);

/** The reasoning-effort sub-view target, or null while on the model list. */
type PendingEffort =
  | { kind: 'main'; model: string }
  | { kind: 'spec'; model: string }
  | {
      kind: 'mission';
      target: 'orchestrator' | 'worker' | 'validator';
      model: string;
    };

function getSupportedEfforts(
  model: string,
  wiring: ModelSelectorPaneWiring
): ReasoningEffort[] {
  return (
    wiring.sessionModels?.find((sessionModel) => sessionModel.id === model)
      ?.supportedReasoningEfforts ??
    getTuiModelConfig(model).supportedReasoningEfforts
  );
}

function resolvePendingCurrentEffort(
  pending: PendingEffort,
  wiring: ModelSelectorPaneWiring
): ReasoningEffort {
  if (pending.kind === 'spec') {
    return wiring.specReasoningEffort ?? ReasoningEffort.None;
  }
  if (pending.kind === 'mission') {
    if (pending.target === 'worker') {
      return wiring.missionWorkerReasoningEffort ?? ReasoningEffort.None;
    }
    if (pending.target === 'validator') {
      return wiring.missionValidatorReasoningEffort ?? ReasoningEffort.None;
    }
  }
  return wiring.mainReasoningEffort ?? ReasoningEffort.None;
}

function computeDefaultDescription(
  wiring: ModelSelectorPaneWiring
): string | undefined {
  const model = wiring.mainModel;
  const effort = wiring.mainReasoningEffort;
  if (!model || !effort) {
    return undefined;
  }
  const modelName = getTuiModelConfig(model).shortDisplayName;
  const effortName = getReasoningEffortDisplayName(effort);
  return `${modelName} (${effortName})`;
}

/**
 * The `/model` picker as a bottom pane (architecture §4 Picker variant).
 *
 * Navigation is non-destructive until Enter: selecting a model applies it and
 * closes; selecting a multi-effort model opens the ReasoningEffortSelector as a
 * sub-view (Esc returns here, not to the input). Esc on the model list cancels
 * with no state change and — because the selectors consume Esc on the
 * Navigation layer while `PaneHost` declines to route it (ownsInput) — leaves
 * no "Request cancelled by user" line.
 */
export function ModelSelectorPane({
  payload,
  height,
  onClose,
}: PaneComponentProps<PaneKind.Model>): ReactElement {
  const wiring = useContext(ModelSelectorPaneContext);
  const customModels = useContext(CustomModelsContext);
  const { missionMode = false } = payload ?? {};
  const [pending, setPending] = useState<PendingEffort | null>(null);
  // In-flight guard: a model switch (and its possible cross-provider compaction)
  // is async while this pane stays interactive, so repeated Enter presses would
  // otherwise fire concurrent applyModel calls — duplicating compaction and
  // racing the settings write. Held in a ref so the guard survives re-renders
  // and every apply path shares one lock. Reset in a finally so a failed apply
  // re-arms the selector.
  const applyingRef = useRef(false);
  const standardModelAvailability = useStandardModelAvailability();

  if (!wiring) {
    return <Box />;
  }

  if (pending) {
    const handleEffortSelect = async (effort: ReasoningEffort) => {
      if (applyingRef.current) {
        return;
      }
      applyingRef.current = true;
      try {
        if (pending.kind === 'main') {
          await wiring.applyMainModel(pending.model, effort);
          onClose();
        } else if (pending.kind === 'spec') {
          await wiring.applySpecModel(pending.model, effort);
          onClose();
        } else {
          await wiring.applyMissionModel(pending.target, pending.model, effort);
          setPending(null);
        }
      } finally {
        applyingRef.current = false;
      }
    };

    return (
      <ReasoningEffortSelector
        currentEffort={resolvePendingCurrentEffort(pending, wiring)}
        supportedEfforts={getSupportedEfforts(pending.model, wiring)}
        onSelect={(effort) => {
          void handleEffortSelect(effort);
        }}
        onCancel={() => setPending(null)}
      />
    );
  }

  const currentModel = wiring.mainModel ?? '';
  const currentReasoningEffort =
    wiring.mainReasoningEffort ?? ReasoningEffort.None;
  // A remote droid's picker lists its own machine's models, while defaults and
  // the custom-model manager act on this machine: saving one of its custom
  // models would leave this machine defaulting to a model it has no
  // configuration for, and the manager would edit this machine's models.
  const isLocalCatalog = wiring.sessionModels === undefined;
  const localCustomModels = isLocalCatalog ? customModels : undefined;
  const additionalOptions = localCustomModels
    ? [
        {
          id: 'manage-custom-models',
          label: getI18n().t('common:customModels.manage'),
        },
      ]
    : [];
  const handleOptionSelect = (id: string) => {
    if (id === 'manage-custom-models') localCustomModels?.open();
  };

  const handleMissionSelect = async (
    target: 'orchestrator' | 'worker' | 'validator',
    model: string
  ) => {
    if (getSupportedEfforts(model, wiring).length > 1) {
      setPending({ kind: 'mission', target, model });
      return;
    }
    if (applyingRef.current) {
      return;
    }
    applyingRef.current = true;
    try {
      await wiring.applyMissionModel(target, model);
    } finally {
      applyingRef.current = false;
    }
  };

  if (missionMode) {
    return (
      <ModelSelector
        additionalOptions={additionalOptions}
        onOptionSelect={handleOptionSelect}
        currentModel={currentModel}
        currentReasoningEffort={currentReasoningEffort}
        paneHeight={height}
        sessionModels={wiring.sessionModels}
        standardModelAvailability={standardModelAvailability}
        missionMode
        initialTab={wiring.missionInitialTab}
        missionWorkerModel={wiring.missionWorkerModel}
        missionWorkerReasoningEffort={wiring.missionWorkerReasoningEffort}
        missionValidatorModel={wiring.missionValidatorModel}
        missionValidatorReasoningEffort={wiring.missionValidatorReasoningEffort}
        defaultMissionOrchestratorModelId={wiring.missionDefaults.orchestrator}
        defaultMissionWorkerModelId={wiring.missionDefaults.workerModel}
        defaultMissionValidatorModelId={
          wiring.missionDefaults.validationWorkerModel
        }
        onMissionSelect={(target, model) => {
          void handleMissionSelect(target, model);
        }}
        onSelect={(model) => {
          void handleMissionSelect('orchestrator', model);
        }}
        onSetMissionDefault={
          isLocalCatalog
            ? (target, modelId) => {
                void wiring.setMissionDefault(target, modelId);
              }
            : undefined
        }
        onCancel={onClose}
      />
    );
  }

  const makeSelectHandler =
    (
      openEffortSubView: (model: UserModelSelection) => void,
      applyModel: (
        model: string,
        effort?: ReasoningEffort
      ) => void | Promise<void>
    ) =>
    async (model: UserModelSelection): Promise<void> => {
      if (getSupportedEfforts(model, wiring).length > 1) {
        openEffortSubView(model);
        return;
      }
      if (applyingRef.current) {
        return;
      }
      applyingRef.current = true;
      try {
        await applyModel(model);
        onClose();
      } finally {
        applyingRef.current = false;
      }
    };

  const handleMainSelect = makeSelectHandler(
    (model) => setPending({ kind: 'main', model }),
    wiring.applyMainModel
  );
  const handleSpecSelect = makeSelectHandler(
    (model) => setPending({ kind: 'spec', model }),
    wiring.applySpecModel
  );

  return (
    <ModelSelector
      additionalOptions={additionalOptions}
      onOptionSelect={handleOptionSelect}
      currentModel={currentModel}
      currentReasoningEffort={currentReasoningEffort}
      paneHeight={height}
      sessionModels={wiring.sessionModels}
      standardModelAvailability={standardModelAvailability}
      mainReasoningEffort={wiring.mainReasoningEffort}
      specModeModel={wiring.specModeModel ?? null}
      specModeReasoningEffort={wiring.specReasoningEffort}
      isOrchestratorModelSelector={wiring.isMissionMode}
      initialTab={
        wiring.interactionMode === DroidInteractionMode.Spec ? 'spec' : 'main'
      }
      title={getI18n().t('common:appMessages.selectModelForSession')}
      onSetAsDefault={
        isLocalCatalog
          ? (modelId, effort) => {
              void wiring.setMainDefault(modelId, effort);
            }
          : undefined
      }
      onSetSpecAsDefault={
        isLocalCatalog
          ? (modelId, effort) => {
              void wiring.setSpecDefault(modelId, effort);
            }
          : undefined
      }
      defaultDescription={computeDefaultDescription(wiring)}
      defaultModelId={wiring.defaultModel}
      defaultSpecModeModelId={wiring.defaultSpecModeModel}
      hasSpecModel={wiring.specModeModel !== undefined}
      onSpecSelect={(model) => {
        void handleSpecSelect(model);
      }}
      onClearSpecModel={() => {
        wiring.clearSpecModel();
        onClose();
      }}
      onSpecModeConfig={() => wiring.openSpecModeConfig()}
      onSelect={(model) => {
        void handleMainSelect(model);
      }}
      onCancel={onClose}
    />
  );
}
