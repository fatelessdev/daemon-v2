import { Box } from 'ink';
import { useContext, useState } from 'react';

import { getMissionDefaultsAccess } from '@/api/missionDefaults';
import {
  MissionsListStartRow,
  MissionsListTab,
  MissionsPaneView,
} from '@/components/enums';
import { MissionDefaultsEditor } from '@/components/mission-defaults/MissionDefaultsEditor';
import { getMissionDefaultsSummary } from '@/components/mission-defaults/utils';
import { NewMissionV2Form } from '@/components/mission-roster/NewMissionV2Form';
import { MissionsList } from '@/components/MissionsList';
import { ManagerPanesContext } from '@/components/panes/ManagerPanesContext';
import { useMissionDefaults } from '@/hooks/useMissionDefaults';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The `/missions` list as a tall manager bottom pane (architecture §4 Manager
 * variant). Live missions data + apply callbacks come from
 * {@link ManagerPanesContext} (a rename reloads the list while open); the host
 * mirrors open/close via effect-sync. Esc closes/restores input. The
 * PaneHost-computed `height` sizes the internal list so it honors the budget.
 * New Mission in the Missions 2.0 tab replaces the list until it is cancelled;
 * it opens straight away when it comes back from a declined start. Leaving
 * New Mission returns to the list as it was, with its search text and the
 * New Mission row selected. Mission Defaults replace the list the same way.
 */
export function MissionsPane({
  height,
}: PaneComponentProps<PaneKind.Missions>): ReactElement {
  const wiring = useContext(ManagerPanesContext);
  const [view, setView] = useState(() =>
    wiring?.missionV2Draft !== undefined
      ? MissionsPaneView.NewMission
      : MissionsPaneView.List
  );
  // Set once a view returns to the list; a draft is shown only before then.
  const [returnRow, setReturnRow] = useState<MissionsListStartRow>();
  const access = getMissionDefaultsAccess();
  const missionDefaults = useMissionDefaults();
  // The list unmounts while New Mission shows, so its search text lives here.
  const [searchQuery, setSearchQuery] = useState('');
  // A start that fails at once can clear and restore the menu in one render,
  // so the pane stays mounted; each restored draft remounts the form, which
  // reads its draft only on mount.
  const draft = wiring?.missionV2Draft;
  const [shownDraft, setShownDraft] = useState(draft);
  const [draftCount, setDraftCount] = useState(0);
  if (draft !== shownDraft) {
    setShownDraft(draft);
    if (draft) {
      setDraftCount((count) => count + 1);
      setView(MissionsPaneView.NewMission);
      setReturnRow(undefined);
    }
  }
  if (!wiring) {
    return <Box />;
  }
  const returnToList = (row: MissionsListStartRow) => {
    setView(MissionsPaneView.List);
    setReturnRow(row);
  };
  switch (view) {
    case MissionsPaneView.NewMission:
      return (
        <NewMissionV2Form
          key={draftCount}
          templateCatalog={wiring.missionDefaults.templateCatalog}
          templatesEnabled={wiring.missionDefaults.templatesEnabled}
          draft={returnRow === undefined ? wiring.missionV2Draft : undefined}
          onStart={wiring.onStartMissionV2}
          connectMachine={wiring.missionConnectMachine}
          onCancel={() => {
            returnToList(MissionsListStartRow.NewMission);
            missionDefaults.reread();
          }}
          onOpenDefaults={wiring.missionDefaults.onOpen}
          height={height}
        />
      );
    case MissionsPaneView.MissionDefaults:
      return (
        <MissionDefaultsEditor
          access={access}
          templateCatalog={wiring.missionDefaults.templateCatalog}
          templatesEnabled={wiring.missionDefaults.templatesEnabled}
          onClose={() => {
            returnToList(MissionsListStartRow.MissionDefaults);
            missionDefaults.reread();
          }}
          height={height}
        />
      );
    case MissionsPaneView.List:
      return (
        <MissionsList
          missions={wiring.missions}
          missionsV2={wiring.missionsV2}
          missionsV2Availability={wiring.missionsV2Availability}
          searchingElsewhere={wiring.missionsSearchingElsewhere}
          currentMissionId={wiring.currentMissionId}
          currentMissionV2Id={wiring.currentMissionV2Id}
          remoteMachine={wiring.missionsRemoteMachine}
          onSelect={wiring.onMissionSelect}
          onSelectV2={wiring.onMissionV2Select}
          openingV2={wiring.missionV2Opening}
          onCancelOpenV2={wiring.onMissionV2OpenCancel}
          onNewMission={wiring.onNewMission}
          onNewMissionV2={() => setView(MissionsPaneView.NewMission)}
          onExitMission={wiring.onExitMission}
          missionDefaultsSummary={getMissionDefaultsSummary(
            access,
            missionDefaults.settings
          )}
          onOpenMissionDefaults={() => {
            wiring.missionDefaults.onOpen();
            setView(MissionsPaneView.MissionDefaults);
          }}
          onRename={wiring.onMissionRename}
          onRenameV2={wiring.onMissionV2Rename}
          onRenamingChange={wiring.onMissionRenamingChange}
          onArchiveV2={wiring.onMissionV2Archive}
          onRestoreV2={wiring.onMissionV2Restore}
          onCancel={wiring.onMissionCancel}
          paneHeight={height}
          initialTab={returnRow ? MissionsListTab.Active : undefined}
          initialSearchQuery={searchQuery}
          onSearchQueryChange={setSearchQuery}
          startOn={returnRow}
          pickedTab={wiring.missionsPickedTab}
          onTabPicked={wiring.onMissionsTabPicked}
        />
      );
    default: {
      const unreachable: never = view;
      return unreachable;
    }
  }
}
