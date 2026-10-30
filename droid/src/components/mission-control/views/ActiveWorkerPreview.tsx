import { Box, Text } from 'ink';
import { useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { MessageRole } from '@factory/droid-sdk-core/protocol/sessionV2';

import { MC_COLORS } from '@/components/mission-control/constants';
import { convertHistoryMessagesToUIItems } from '@/components/mission-control/utils/sessionStoreTranscript';
import {
  CompactMessageEntry,
  CompactToolEntry,
} from '@/components/mission-control/views/CompactTranscriptEntries';
import { MissionWorkerActivityStatus } from '@/components/mission-control/views/MissionWorkerActivityStatus';
import { useSessionMessages } from '@/hooks/useSessionMessages';
import { ensureSessionLoadedForPreview } from '@/services/daemon/ensureSessionLoadedForPreview';

const MAX_PREVIEW_ITEMS = 12;
const PREVIEW_LINES_PER_ENTRY = 2;

interface ActiveWorkerPreviewProps {
  sessionId: string;
  workingDirectory: string;
  maxWidth: number;
  maxItems?: number;
  linesPerEntry?: number;
  isLive?: boolean;
}

export function getActiveWorkerPreviewLayout(
  availableLines: number,
  isLive: boolean
): { linesPerEntry: number; maxItems: number } {
  const transcriptLines = Math.max(0, availableLines - Number(isLive));
  const linesPerEntry = Math.min(
    PREVIEW_LINES_PER_ENTRY,
    Math.max(1, transcriptLines)
  );

  return {
    linesPerEntry,
    maxItems: Math.floor(transcriptLines / linesPerEntry),
  };
}

export function ActiveWorkerPreview({
  sessionId,
  workingDirectory: _workingDirectory,
  maxWidth,
  maxItems,
  linesPerEntry = PREVIEW_LINES_PER_ENTRY,
  isLive = true,
}: ActiveWorkerPreviewProps) {
  const { t } = useTranslation('common');

  useEffect(() => {
    ensureSessionLoadedForPreview(sessionId, 'ActiveWorkerPreview');
  }, [sessionId]);

  const messages = useSessionMessages(sessionId);

  const contentWidth = Math.max(40, maxWidth - 3);
  const effectiveMaxItems = maxItems ?? MAX_PREVIEW_ITEMS;

  const allUiItems = useMemo(
    () => convertHistoryMessagesToUIItems(messages),
    [messages]
  );
  const uiItems = useMemo(
    () => (effectiveMaxItems > 0 ? allUiItems.slice(-effectiveMaxItems) : []),
    [allUiItems, effectiveMaxItems]
  );
  const lastItem = allUiItems.at(-1);
  const hasCurrentOutput =
    lastItem?.kind === 'message' &&
    lastItem.data.role === MessageRole.Assistant &&
    lastItem.data.content.trim().length > 0;

  return (
    <Box flexDirection="column">
      <Box paddingLeft={1}>
        <MissionWorkerActivityStatus
          hasCurrentOutput={hasCurrentOutput}
          isActive={isLive}
          sessionId={sessionId}
        />
      </Box>
      {uiItems.length === 0 && !isLive ? (
        <Text color={MC_COLORS.tertiary}>
          {t('common:missionControl.noWorkerActivity')}
        </Text>
      ) : uiItems.length > 0 ? (
        uiItems.map((item) =>
          item.kind === 'message' ? (
            <CompactMessageEntry
              key={item.data.id}
              message={item.data}
              contentWidth={contentWidth}
              linesPerEntry={linesPerEntry}
            />
          ) : (
            <CompactToolEntry
              key={item.data.id}
              tool={item.data}
              contentWidth={contentWidth}
              linesPerEntry={linesPerEntry}
            />
          )
        )
      ) : null}
    </Box>
  );
}
