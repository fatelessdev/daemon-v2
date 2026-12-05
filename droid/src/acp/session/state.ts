import { AutonomyMode } from '@factory/droid-sdk-core/protocol/shared';

import { buildConfigOptions } from '@/acp/session/configOptions';
import {
  getAllowedAcpAutonomyModes,
  resolveAllowedAcpAutonomyMode,
} from '@/acp/session/modes';
import type {
  AcpSessionModelState,
  ConfigOptionsModelEntry,
  ConfigOptionsState,
} from '@/acp/session/types';
import type { SessionSettings } from '@/controllers/SessionController';

import type {
  SessionMode,
  SessionModeState,
} from '@agentclientprotocol/sdk/unstable';

const MODE_DESCRIPTIONS: Record<AutonomyMode, Omit<SessionMode, 'id'>> = {
  [AutonomyMode.Normal]: {
    name: 'Auto (Off)',
    description: 'Auto-approves only read operations',
  },
  [AutonomyMode.Spec]: {
    name: 'Spec',
    description: 'Build feature specs (read-only)',
  },
  [AutonomyMode.AutoLow]: {
    name: 'Auto (Low)',
    description:
      'Auto-approves file edits and low-risk actions during the session',
  },
  [AutonomyMode.AutoMedium]: {
    name: 'Auto (Medium)',
    description: 'Auto-approves medium-risk actions during the session',
  },
  [AutonomyMode.AutoHigh]: {
    name: 'Auto (High)',
    description: 'Auto-approves all actions',
  },
};

function buildAcpSessionModeState(currentModeId: AutonomyMode) {
  const allowedModes = getAllowedAcpAutonomyModes();
  const resolvedCurrentModeId = resolveAllowedAcpAutonomyMode(currentModeId);
  const availableModes = allowedModes.map((id) => ({
    id,
    ...MODE_DESCRIPTIONS[id],
  }));

  if (!availableModes.some((mode) => mode.id === resolvedCurrentModeId)) {
    availableModes.push({
      id: resolvedCurrentModeId,
      ...MODE_DESCRIPTIONS[AutonomyMode.Normal],
    });
  }

  return {
    availableModes,
    currentModeId: resolvedCurrentModeId,
  } satisfies SessionModeState;
}

export function buildAcpSessionConfigState(params: {
  settings: Pick<
    SessionSettings,
    'autonomyMode' | 'modelId' | 'reasoningEffort'
  >;
  availableModels: ConfigOptionsModelEntry[];
}): {
  models: AcpSessionModelState;
  modes: SessionModeState;
  configOptions: ConfigOptionsState;
} {
  // The session's own model stays current when the list leaves it out, as an
  // organization rule can; the model option appends it.
  const models = {
    availableModels: params.availableModels,
    currentModelId: params.settings.modelId,
  };
  const modes = buildAcpSessionModeState(params.settings.autonomyMode);
  const configOptions = buildConfigOptions({
    modelId: models.currentModelId,
    reasoningEffort: params.settings.reasoningEffort,
    autonomyMode: modes.currentModeId,
    availableModels: models.availableModels,
    availableAutonomyModes: modes.availableModes.map((mode) => mode.id),
  });

  return { models, modes, configOptions };
}
