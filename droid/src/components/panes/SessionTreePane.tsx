import { Box } from 'ink';
import { useContext } from 'react';

import { PickerPanesContext } from '@/components/panes/PickerPanesContext';
import { SessionTreeView } from '@/components/SessionTreeView';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The `/tree` fork-family navigator as a bottom pane. The pane owns navigation
 * and filtering; app wiring owns branch switching and fork execution.
 */
export function SessionTreePane({
  payload,
  width,
  height,
  onClose,
}: PaneComponentProps<PaneKind.Tree>): ReactElement {
  const wiring = useContext(PickerPanesContext);
  if (!wiring || !payload) {
    return <Box />;
  }

  return (
    <SessionTreeView
      tree={payload.tree}
      currentSessionId={payload.currentSessionId}
      paneWidth={width}
      paneHeight={height}
      defaultLabels={wiring.getSessionTreeLabels()}
      onLabelsChange={wiring.onSessionTreeLabelsChange}
      onSelect={(selection) => {
        wiring.onSessionTreeSelect(selection);
        onClose();
      }}
      onCancel={onClose}
    />
  );
}
