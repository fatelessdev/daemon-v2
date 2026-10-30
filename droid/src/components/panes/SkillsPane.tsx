import { Box } from 'ink';
import { useContext } from 'react';

import { ManagerPanesContext } from '@/components/panes/ManagerPanesContext';
import { SkillsOverlay } from '@/components/skills/SkillsOverlay';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The `/skills` manager as a tall manager bottom pane (architecture §4 Manager
 * variant). Driven by the `useSkillsMenu` hook controller (owns flow/sub-view +
 * Esc) from {@link ManagerPanesContext}; the host mirrors `show` onto pane
 * open/close via effect-sync.
 */
export function SkillsPane({
  width,
  height,
}: PaneComponentProps<PaneKind.Skills>): ReactElement {
  const wiring = useContext(ManagerPanesContext);
  if (!wiring) {
    return <Box />;
  }
  return (
    <SkillsOverlay
      width={width}
      paneHeight={height}
      controller={wiring.skillsMenu}
      addEphemeralSystemMessage={wiring.addEphemeralSystemMessage}
      remoteSessionId={wiring.remoteSessionId}
      onRemoteSkillsChanged={wiring.onRemoteSkillsChanged}
    />
  );
}
