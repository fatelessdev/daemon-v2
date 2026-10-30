import { Box } from 'ink';
import { useContext } from 'react';

import { IdeExtensionConfirmation } from '@/components/IdeExtensionConfirmation';
import { IdeInstanceSelector } from '@/components/IdeInstanceSelector';
import { PickerPanesContext } from '@/components/panes/PickerPanesContext';
import type { IdePanePayload } from '@/components/panes/types';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

// Preserves the prior undefined-payload behavior: with no payload the mode is
// not 'extension', so the instance selector renders with no connected instance.
const EMPTY_IDE_PAYLOAD: IdePanePayload = { mode: 'instance' };

/**
 * The `/ide` prompt/selector as a bottom pane (architecture §4). Renders either
 * the extension install/update confirmation or the instance selector depending
 * on the payload mode; Esc cancels each via the component's own handler.
 */
export function IdePane({
  payload,
}: PaneComponentProps<PaneKind.Ide | PaneKind.IdePrompt>): ReactElement {
  const wiring = useContext(PickerPanesContext);
  const { mode, isUpdate, initialConnectedInstance } =
    payload ?? EMPTY_IDE_PAYLOAD;
  if (!wiring) {
    return <Box />;
  }
  if (mode === 'extension') {
    return (
      <IdeExtensionConfirmation
        isUpdate={isUpdate}
        onComplete={wiring.onIdeExtensionComplete}
        onConnected={wiring.onIdeExtensionConnected}
      />
    );
  }
  return (
    <IdeInstanceSelector
      onConnecting={wiring.onIdeInstanceConnecting}
      onComplete={wiring.onIdeInstanceComplete}
      onDisconnect={
        initialConnectedInstance ? wiring.onIdeInstanceDisconnect : undefined
      }
      initialConnectedInstance={initialConnectedInstance}
    />
  );
}
