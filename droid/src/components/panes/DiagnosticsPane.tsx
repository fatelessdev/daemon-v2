import {
  buildDiagnosticsLines,
  buildDiagnosticsTitle,
} from '@/commands/diagnostics';
import { InfoPane } from '@/components/panes/InfoPane';
import { INFO_PANE_HORIZONTAL_CHROME_COLUMNS } from '@/panes/constants';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * Read-only pane for `/diagnostics`. Renders a static snapshot of the issues
 * captured at open time (no live subscription) so the content stays stable.
 */
export function DiagnosticsPane({
  payload,
  width,
  height,
  footerVisible,
}: PaneComponentProps<PaneKind.Diagnostics>): ReactElement {
  const { results = [] } = payload ?? {};
  return (
    <InfoPane
      title={buildDiagnosticsTitle(results.length)}
      lines={buildDiagnosticsLines(
        results,
        width - INFO_PANE_HORIZONTAL_CHROME_COLUMNS
      )}
      width={width}
      height={height}
      footerVisible={footerVisible}
    />
  );
}
