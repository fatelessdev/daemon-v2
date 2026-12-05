import { useContext } from 'react';

import { BtwSideChat } from '@/components/btw/BtwSideChat';
import { BtwPaneContext } from '@/components/panes/PickerPanesContext';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The side chat as a bottom pane. Its state lives on the session's
 * BtwManager, so closing the pane (Esc and Ctrl+Y are the app's) keeps the
 * thread, the draft and the scroll position. Without a session there is
 * nothing to show.
 */
export function BtwPane({
  width,
  height,
}: PaneComponentProps<PaneKind.Btw>): ReactElement | null {
  const wiring = useContext(BtwPaneContext);
  if (!wiring?.manager) {
    return null;
  }
  return (
    <BtwSideChat
      manager={wiring.manager}
      width={width}
      height={height}
      onClear={wiring.onClear}
    />
  );
}
