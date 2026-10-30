import { buildContextLines } from '@/commands/context';
import { InfoPane } from '@/components/panes/InfoPane';
import { useAsyncPaneLines } from '@/components/panes/useAsyncPaneLines';
import { getI18n } from '@/i18n';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';

import type { ReactElement } from 'react';

const CONTEXT_PANE_TITLE = 'Context Usage';

/**
 * Pane for `/context`. Opens immediately on a fixed-size loading row, then runs
 * the daemon breakdown RPC and swaps in the built rows. `useAsyncPaneLines`
 * reports the settled line count up via `PaneContentReportContext`, so the pane
 * content-sizes (grows to fit its body up to the centralized ceiling) once the
 * async body lands — a one-time expand on load, not a fixed reflow-free pane.
 */
export function ContextPane({
  payload,
  width,
  height,
  footerVisible,
}: PaneComponentProps<PaneKind.Context>): ReactElement {
  const { sessionId } = payload ?? {};
  const t = getI18n().t;
  const lines = useAsyncPaneLines({
    initialLines: [t('common:infoPane.loading')],
    enabled: Boolean(sessionId),
    loadLines: async () =>
      buildContextLines(
        await getTuiDaemonAdapter().getContextBreakdown(sessionId as string)
      ),
    errorLines: [t('common:infoPane.loadError')],
    errorLogMessage: 'Error loading context breakdown',
    deps: [sessionId, t],
  });

  return (
    <InfoPane
      title={CONTEXT_PANE_TITLE}
      lines={lines}
      width={width}
      height={height}
      footerVisible={footerVisible}
    />
  );
}
