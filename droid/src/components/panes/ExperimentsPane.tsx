import { loadExperimentsLines } from '@/commands/experiments';
import { InfoPane } from '@/components/panes/InfoPane';
import { useAsyncPaneLines } from '@/components/panes/useAsyncPaneLines';
import { getI18n } from '@/i18n';
import type { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/** Pane for `/experiments`: opens on a loading row, then swaps in the list. */
export function ExperimentsPane({
  width,
  height,
  footerVisible,
}: PaneComponentProps<PaneKind.Experiments>): ReactElement {
  const t = getI18n().t;
  const lines = useAsyncPaneLines({
    initialLines: [t('common:infoPane.loading')],
    enabled: true,
    loadLines: loadExperimentsLines,
    errorLines: [t('common:infoPane.loadError')],
    errorLogMessage: 'Error loading experiments',
    deps: [t],
  });

  return (
    <InfoPane
      title={t('common:experiments.title')}
      lines={lines}
      width={width}
      height={height}
      footerVisible={footerVisible}
    />
  );
}
