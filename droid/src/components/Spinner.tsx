import { Text } from 'ink';
import { createContext, useContext, useMemo } from 'react';

import type { SpinnerProps } from '@/components/types';
import { useAnimationTick } from '@/utils/animationClock';
import { useIsFastMode } from '@/utils/isFastMode';
import { createTuiSpinner } from '@/utils/tuiSpinner';
import { TuiSpinnerPresetName } from '@/utils/tuiSpinner/enums';

/** Holds every spinner below it still on its first frame, as for stale rows. */
export const SpinnerPausedContext = createContext(false);

export function Spinner({
  preset = TuiSpinnerPresetName.Dots,
  intervalMs,
  offset = 0,
}: SpinnerProps) {
  const fast = useIsFastMode();
  const spinner = useMemo(() => {
    let configuredSpinner = createTuiSpinner(preset).withOffset(offset);

    if (intervalMs !== undefined) {
      configuredSpinner = configuredSpinner.withInterval(intervalMs);
    } else if (fast) {
      configuredSpinner = configuredSpinner.withInterval(
        Math.max(1, Math.floor(configuredSpinner.intervalMs / 2))
      );
    }

    return configuredSpinner;
  }, [fast, intervalMs, offset, preset]);

  const paused = useContext(SpinnerPausedContext);
  const tick = useAnimationTick(spinner.intervalMs, !paused);
  const frame = Math.floor(tick / spinner.intervalMs);

  return <Text>{spinner.frame(frame)}</Text>;
}
