import { Box } from 'ink';

import type { MouseTargetPress } from '@/components/common/types';
import { useMouseTarget } from '@/components/common/useMouseTarget';

import type { ReactNode } from 'react';

/**
 * A clickable column box a press acts on through `onPress`, and a hovering
 * pointer moving onto it through `onHover`. Without `onPress` it is no
 * target at all, so `onHover` alone never runs.
 */
export function MouseTargetBox({
  onPress,
  onHover,
  children,
}: {
  onPress: MouseTargetPress | undefined;
  onHover?: () => void;
  children: ReactNode;
}) {
  return (
    <Box
      flexDirection="column"
      ref={useMouseTarget(onPress, { clickable: true, onHover })}
    >
      {children}
    </Box>
  );
}
