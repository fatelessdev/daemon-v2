import { Box } from 'ink';
import { useContext } from 'react';

import { PickerPanesContext } from '@/components/panes/PickerPanesContext';
import { RewindMenu } from '@/components/RewindMenu';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The `/rewind-conversation` menu as a bottom pane (architecture §4 Picker
 * variant, idle). Selecting a rewind point starts the rewind flow and closes;
 * Esc cancels with no change.
 */
export function RewindPane({
  payload,
  height,
  onClose,
}: PaneComponentProps<PaneKind.Rewind>): ReactElement {
  const wiring = useContext(PickerPanesContext);
  const { options } = payload ?? { options: [] };
  if (!wiring) {
    return <Box />;
  }
  return (
    <RewindMenu
      options={options ?? []}
      paneHeight={height}
      onSelect={(option) => {
        wiring.onRewindSelect(option);
        onClose();
      }}
      onCancel={onClose}
    />
  );
}
