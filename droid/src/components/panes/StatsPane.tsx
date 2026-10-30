import { loadStatsLines } from '@/commands/stats';
import { InfoPane } from '@/components/panes/InfoPane';
import { useAsyncPaneLines } from '@/components/panes/useAsyncPaneLines';
import { getI18n } from '@/i18n';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * Pane for `/stats`. A `help` payload renders immediately; a `stats` payload
 * opens on a fixed-size loading row, runs the filesystem scan, then swaps in the
 * usage statistics. `useAsyncPaneLines` reports the settled line count
 * up via `PaneContentReportContext`, so the `stats` variant content-sizes (grows
 * to fit its body up to the centralized ceiling) once the scan lands — a
 * one-time expand on load.
 */
export function StatsPane({
  payload,
  width,
  height,
  footerVisible,
}: PaneComponentProps<PaneKind.Stats>): ReactElement {
  const data = payload;
  const t = getI18n().t;
  const dateRange = data?.kind === 'stats' ? data.dateRange : null;
  const isStats = data?.kind === 'stats';
  const lines = useAsyncPaneLines({
    initialLines:
      data?.kind === 'help' ? data.lines : [t('common:infoPane.loading')],
    enabled: isStats,
    loadLines: () => loadStatsLines(dateRange),
    errorLines: [t('common:stats.error')],
    errorLogMessage: 'Error calculating stats',
    deps: [isStats, dateRange, t],
  });

  return (
    <InfoPane
      title={t('common:stats.title')}
      lines={lines}
      width={width}
      height={height}
      footerVisible={footerVisible}
    />
  );
}
