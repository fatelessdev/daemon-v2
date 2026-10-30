import { Box } from 'ink';
import { useContext } from 'react';

import { logException } from '@factory/logging';

import { ConfirmInterruptView } from '@/components/ConfirmInterruptView';
import { ConfirmInterruptContext } from '@/components/panes/ConfirmInterruptContext';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { NamedKey } from '@/keyboard/enums';
import { isKey } from '@/keyboard/keyEventMatcher';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The confirm-interrupt dialog as a command-priority pane (architecture §4.1,
 * §4.2). Enter accepts (stop the run + perform the abandoning action); Esc
 * dismisses ONLY. It owns input at the Overlay layer so its Esc consumes the
 * keystroke and never falls through to the AgentControl interrupt handler — a
 * second Esc, with the dialog closed, is what interrupts the run
 * (VAL-POLICY-049). The optional per-command prompt copy arrives via the pane
 * payload set at `openPane` time; absent, the view renders the generic prompt.
 */
export function ConfirmInterruptPane({
  payload,
}: PaneComponentProps<PaneKind.ConfirmInterrupt>): ReactElement {
  const wiring = useContext(ConfirmInterruptContext);
  const prompt = payload ?? {};

  useKeypressHandler(
    (event) => {
      if (!wiring) {
        return false;
      }
      if (isKey(event, NamedKey.Escape)) {
        wiring.onCancel();
        return true;
      }
      if (isKey(event, NamedKey.Return)) {
        void Promise.resolve(wiring.onAccept()).catch((error) => {
          logException(error, 'Failed to accept confirm-interrupt');
        });
        return true;
      }
      return false;
    },
    { isActive: Boolean(wiring), layer: KeypressLayer.Overlay }
  );

  if (!wiring) {
    return <Box />;
  }
  return (
    <ConfirmInterruptView message={prompt.message} warning={prompt.warning} />
  );
}
