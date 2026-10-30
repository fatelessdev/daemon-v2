import { Box } from 'ink';
import { useContext } from 'react';

import { BtwScrollView } from '@/components/btw/BtwScrollView';
import { BtwPaneContext } from '@/components/panes/PickerPanesContext';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The `/btw` side-question scroll view as a bottom pane (architecture §4, idle).
 * Its entries update live while open, so wiring comes from `BtwPaneContext`
 * rather than a payload snapshot. Esc is owned by the app-level /btw close
 * handler (BtwScrollView does not consume it), which closes this pane.
 */
export function BtwPane({
  width,
  height,
}: PaneComponentProps<PaneKind.Btw>): ReactElement {
  const wiring = useContext(BtwPaneContext);
  if (!wiring) {
    return <Box />;
  }
  return (
    <BtwScrollView
      entries={wiring.entries}
      width={width}
      height={height}
      onDismiss={wiring.onDismiss}
      onRemoveEntry={wiring.onRemoveEntry}
      onSubmitQuestion={wiring.onSubmitQuestion}
    />
  );
}
