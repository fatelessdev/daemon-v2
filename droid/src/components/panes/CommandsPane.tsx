import { CommandsManager } from '@/components/CommandsManager';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The `/commands` custom-command manager as a tall manager bottom pane
 * (architecture §4 Manager variant). It holds no host-owned lifecycle state, so
 * it opens/closes directly through the pane controller: `CommandsManager` owns
 * its own search/list keyboard handling and calls `onClose` on Esc.
 */
export function CommandsPane({
  height,
  onClose,
}: PaneComponentProps<PaneKind.Commands>): ReactElement {
  return <CommandsManager paneHeight={height} onClose={() => onClose()} />;
}
