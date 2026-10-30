import { Box } from 'ink';
import { useContext } from 'react';

import { CopySelector } from '@/components/CopySelector';
import { PickerPanesContext } from '@/components/panes/PickerPanesContext';
import type { CopyPanePayload } from '@/components/panes/types';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

const EMPTY_COPY_PAYLOAD: CopyPanePayload = {
  turns: [],
  hasLastAssistant: false,
  hasLastUser: false,
  hasSessionId: false,
};

/**
 * The `/copy` selector as a bottom pane (architecture §4 Picker variant).
 * Enter copies the chosen scope and closes; Esc cancels with nothing copied.
 */
export function CopySelectorPane({
  payload,
  height,
  onClose,
}: PaneComponentProps<PaneKind.Copy>): ReactElement {
  const wiring = useContext(PickerPanesContext);
  const { turns, hasLastAssistant, hasLastUser, hasSessionId } =
    payload ?? EMPTY_COPY_PAYLOAD;
  if (!wiring) {
    return <Box />;
  }
  return (
    <CopySelector
      turns={turns ?? []}
      hasLastAssistant={hasLastAssistant ?? false}
      hasLastUser={hasLastUser ?? false}
      hasSessionId={hasSessionId ?? false}
      paneHeight={height}
      onSelect={(selection) => {
        wiring.onCopySelect(selection);
        onClose();
      }}
      onCancel={onClose}
    />
  );
}
