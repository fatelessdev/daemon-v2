import { Box } from 'ink';
import { useContext } from 'react';

import { FolderTrustPrompt } from '@/components/FolderTrustPrompt';
import { PickerPanesContext } from '@/components/panes/PickerPanesContext';
import type { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';
import { getFolderTrustService } from '@/services/FolderTrustService';

import type { ReactElement } from 'react';

/**
 * The mid-session folder trust prompt as a reserved pane: asked before this
 * TUI or a droid moves into a folder whose project hooks, MCP servers, and
 * plugins would load there. Declining cancels the move. The folder is the
 * oldest one awaiting an answer, read from {@link PickerPanesContext} with
 * where its prompt stands, so a prompt that lost the slot to another pane
 * comes back as it was left. An answer closes the pane, and it opens again
 * for the next queued folder.
 */
export function FolderTrustPane({
  width,
  height,
}: PaneComponentProps<PaneKind.FolderTrust>): ReactElement {
  const wiring = useContext(PickerPanesContext);
  const path = wiring?.folderTrustPath ?? null;
  if (!wiring || path === null) {
    return <Box />;
  }
  return (
    <FolderTrustPrompt
      width={width}
      folderPath={getFolderTrustService().getTrustRootForPath(path)}
      trustTargetPath={path}
      declineBehavior="cancel"
      onTrust={() => wiring.onFolderTrustSettle(path, true)}
      onCancel={() => wiring.onFolderTrustSettle(path, false)}
      maxRows={height}
      state={wiring.folderTrustState}
      onStateChange={wiring.onFolderTrustStateChange}
    />
  );
}
