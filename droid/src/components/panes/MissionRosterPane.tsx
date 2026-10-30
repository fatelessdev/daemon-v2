import { Box } from 'ink';
import { useContext } from 'react';

import { MissionRoster } from '@/components/mission-roster/MissionRoster';
import { ManagerPanesContext } from '@/components/panes/ManagerPanesContext';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The mission roster under the composer. Esc closes it and hands input back
 * to the composer; Alt+S opens the Droids view in its place, and ↓ past
 * its last row moves on to the background tasks.
 */
export function MissionRosterPane({
  width,
  height,
  onClose,
}: PaneComponentProps<PaneKind.MissionRoster>): ReactElement {
  const panes = useContext(ManagerPanesContext);
  const wiring = panes?.missionRoster;
  const model = wiring?.controller.model;
  if (!panes || !wiring || !model) {
    return <Box />;
  }
  return (
    <MissionRoster
      // Its holds are of the mission it mounted with.
      key={model.identity?.missionId ?? null}
      roster={{ ...wiring.controller, model }}
      width={width}
      height={height}
      missionDefaults={panes.missionDefaults}
      onBack={() => onClose()}
      onOpenDroidsView={wiring.onOpenDroidsView}
      onPastEnd={wiring.onPastEnd}
    />
  );
}
