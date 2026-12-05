import { Static } from 'ink';
import React from 'react';

import { renderTranscriptUnit } from '@/utils/transcriptRenderPlan';
import type { TranscriptRenderUnit } from '@/utils/types';

interface StaticMessageListProps {
  units: TranscriptRenderUnit[];
  contentWidth: number;
  headerWidth?: number;
  staticKey: number | string;
  compact?: boolean;
  showThinking?: boolean;
  permissionToolIds?: ReadonlySet<string>;
  pendingPermissionToolIds?: ReadonlySet<string>;
}

export const StaticMessageList = React.memo(
  ({
    units,
    contentWidth,
    headerWidth,
    staticKey,
    compact,
    showThinking,
    permissionToolIds,
    pendingPermissionToolIds,
  }: StaticMessageListProps) => (
    <Static key={staticKey} items={units} style={{ maxWidth: headerWidth }}>
      {(unit) =>
        renderTranscriptUnit(unit, {
          contentWidth,
          headerWidth,
          showThinking,
          compact,
          permissionToolIds,
          pendingPermissionToolIds,
          renderRegion: 'static',
        })
      }
    </Static>
  )
);

StaticMessageList.displayName = 'StaticMessageList';
