import {
  AutonomyLevel,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';

import { hasDecoupledInteractionSettings } from '../../deps';

type InteractionSettings = {
  interactionMode: DroidInteractionMode;
  autonomyLevel: AutonomyLevel;
};

type ResolveInteractionSettingsParams = {
  interactionMode?: DroidInteractionMode;
  autonomyLevel?: AutonomyLevel;
  fallback: InteractionSettings;
};

const DEFAULT_INTERACTION_SETTINGS: InteractionSettings = {
  interactionMode: DroidInteractionMode.Auto,
  autonomyLevel: AutonomyLevel.Off,
};

export function getDefaultInteractionSettings(): InteractionSettings {
  return {
    interactionMode: DEFAULT_INTERACTION_SETTINGS.interactionMode,
    autonomyLevel: DEFAULT_INTERACTION_SETTINGS.autonomyLevel,
  };
}

export function resolveInteractionSettings({
  interactionMode,
  autonomyLevel,
  fallback,
}: ResolveInteractionSettingsParams): InteractionSettings {
  if (hasDecoupledInteractionSettings({ interactionMode, autonomyLevel })) {
    return {
      interactionMode: interactionMode ?? fallback.interactionMode,
      autonomyLevel: autonomyLevel ?? fallback.autonomyLevel,
    };
  }

  return fallback;
}
