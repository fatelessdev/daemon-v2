import { Box } from 'ink';
import { useContext } from 'react';

import { LoginList } from '@/components/LoginList';
import { PickerPanesContext } from '@/components/panes/PickerPanesContext';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The `/login` account picker as a bottom pane (architecture §4 Picker variant).
 * Selecting an account switches it and closes; Esc cancels with no change.
 */
export function LoginPane({
  onClose,
}: PaneComponentProps<PaneKind.Login>): ReactElement {
  const wiring = useContext(PickerPanesContext);
  if (!wiring) {
    return <Box />;
  }
  return (
    <LoginList
      onClose={onClose}
      onSuccess={async () => {
        await wiring.onLoginSuccess();
        onClose();
      }}
      isAgentRunning={wiring.isAgentRunning}
      onInterruptRun={wiring.onInterruptRun}
    />
  );
}
