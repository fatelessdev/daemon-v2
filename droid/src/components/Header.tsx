import { Box } from 'ink';
import { useTranslation } from 'react-i18next';

import { DEFAULTS } from '@/components/chat/constants';
import {
  markStartupHeaderHintAsShown,
  renderStartupHeaderLines,
} from '@/components/HeaderFrame';
import { StyledLines } from '@/components/StyledLines';
import { useMountEffect } from '@/hooks/useMountEffect';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';

export function Header({
  width = DEFAULTS.VIEWPORT_WIDTH,
}: {
  width?: number;
}) {
  const { t } = useTranslation('common');
  const { height } = useTerminalDimensions();
  // Header mounts inside Ink's `<Static>` which paints once and discards
  // subsequent updates, so the rows MUST resolve synchronously on first render.
  const { lines, snapshot } = renderStartupHeaderLines({ width, height, t });

  // Mark only the hint committed during first render so a skipped
  // (gate-rolled-out) hint stays eligible for a future launch.
  useMountEffect(() => {
    markStartupHeaderHintAsShown(snapshot);
  });

  return (
    <Box flexDirection="column" width={width}>
      <StyledLines lines={lines} />
    </Box>
  );
}
