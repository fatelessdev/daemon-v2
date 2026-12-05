import { Box, Text } from 'ink';
import { Children, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { ASSISTANT_MESSAGE_MARKER } from '@/components/chat/constants';
import { MC_COLORS } from '@/components/mission-control/constants';
import { FrameContentRow } from '@/components/mission-control/FrameContentRow';
import { HLine } from '@/components/mission-control/HLine';

/**
 * Renders a framed error/loading state with the MC frame structure.
 * Used for loading, error, not-found, and invalid states.
 */
export function FramedState({
  frameWidth,
  frameHeight,
  title,
  children,
}: {
  frameWidth: number;
  frameHeight: number;
  title?: string;
  children: ReactNode;
}) {
  const { t } = useTranslation('common');
  const contentWidth = frameWidth - 2;
  const renderedChildCount = Children.toArray(children).filter(
    (child) =>
      child !== null && child !== undefined && typeof child !== 'boolean'
  ).length;
  const fillerRows = Math.max(0, frameHeight - (4 + renderedChildCount));

  return (
    <Box width={frameWidth} height={frameHeight} flexDirection="column">
      <HLine width={frameWidth} left="┌" right="┐" />
      <Box height={1}>
        <Text color={MC_COLORS.border}>│</Text>
        <Box width={contentWidth} height={1} overflow="hidden">
          <Text color={MC_COLORS.active}>
            {` ${ASSISTANT_MESSAGE_MARKER} ${title ?? t('common:missionControl.title')}`}
          </Text>
        </Box>
        <Text color={MC_COLORS.border}>│</Text>
      </Box>
      <HLine width={frameWidth} />
      {children}
      {Array.from({ length: fillerRows }, (_value, index) => (
        <FrameContentRow key={`frame-filler-${index}`} width={contentWidth} />
      ))}
      <HLine width={frameWidth} left="└" right="┘" />
    </Box>
  );
}
