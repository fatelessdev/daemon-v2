import { AutonomyMode } from '@factory/droid-sdk-core/protocol/shared';

export const CONFIG_OPTION_REASONING_EFFORT = 'reasoning_effort';
export const CONFIG_OPTION_AUTONOMY_LEVEL = 'autonomy_level';
export const CONFIG_OPTION_MODEL = 'model';

export const AUTONOMY_LEVEL_LABELS: Record<AutonomyMode, string> = {
  [AutonomyMode.Normal]: 'Auto (Off)',
  [AutonomyMode.Spec]: 'Spec',
  [AutonomyMode.AutoLow]: 'Auto (Low)',
  [AutonomyMode.AutoMedium]: 'Auto (Medium)',
  [AutonomyMode.AutoHigh]: 'Auto (High)',
};

export const AUTONOMY_MODE_ORDER: AutonomyMode[] = [
  AutonomyMode.Normal,
  AutonomyMode.Spec,
  AutonomyMode.AutoLow,
  AutonomyMode.AutoMedium,
  AutonomyMode.AutoHigh,
];
