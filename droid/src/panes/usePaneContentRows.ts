import { useContext, useMemo } from 'react';

import { SUPPORTED_LOCALES } from '@factory/i18n';

import {
  getMissionDefaultsAccess,
  isMissionDefaultsSupported,
} from '@/api/missionDefaults';
import { countDiagnosticsLines } from '@/commands/diagnostics';
import { buildDroidDetailLines } from '@/components/droids/droidDetailLines';
import { MISSION_ROSTER_PANE_CHROME_COLUMNS } from '@/components/mission-roster/constants';
import {
  countMissionRosterDialogRows,
  countMissionRosterListRows,
  countMissionSettingsPaneRows,
  getMissionSettingsRows,
  hasMissionRosterNotice,
} from '@/components/mission-roster/utils';
import { ManagerPanesContext } from '@/components/panes/ManagerPanesContext';
import { SkillTab } from '@/hooks/enums';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { getI18n } from '@/i18n/index';
import {
  DROID_DETAIL_WIDTH_PADDING,
  INFO_PANE_HORIZONTAL_CHROME_COLUMNS,
} from '@/panes/constants';
import { PaneKind } from '@/panes/enums';
import { resolvePaneContentRows } from '@/panes/paneContentRows';
import type { PaneRequest } from '@/panes/types';
import { MissionV2EntryAvailability } from '@/services/mission/enums';

function isDiagnosticsPane(
  pane: PaneRequest
): pane is PaneRequest<PaneKind.Diagnostics> {
  return pane.kind === PaneKind.Diagnostics;
}

/**
 * Reads the live content inputs the height budget needs to size the active pane
 * to its content, and resolves them to a natural row count (or `undefined` to
 * fall back to the pane's declared `preference`).
 *
 * All `useContext` calls are made unconditionally at the top and tolerate a
 * missing provider (returns `null`): `PaneHost` is rendered without the manager
 * providers in some tests, in which case the manager-backed kinds fall back to
 * `undefined` (preference sizing). The remaining kinds read their live counts
 * from the pane payload (or a static constant), so they work with no provider.
 *
 * `reportedContentRows` is the row count a pane reports up via
 * `PaneContentReportContext`: the settled body of a self-loading info pane
 * (`/stats`, `/experiments`), which is the info-family fallback when the pane
 * carries no `payload.lines`, or the measured frame of a self-measuring form.
 */
export function usePaneContentRows(
  activePane: PaneRequest | null,
  reportedContentRows?: number
): number | undefined {
  const managerWiring = useContext(ManagerPanesContext);
  const { width: terminalWidth } = useTerminalDimensions();

  // When the /droids detail sub-view is open, size the pane to that detail's
  // exact line count (reusing the same builder the view renders) instead of the
  // droid list count, so the whole detail stays visible. Undefined for the list
  // view, which keeps the list-count sizing below. Memoized so the builder runs
  // at most once per detail-droid / width change instead of on every render.
  const droidsMenu = managerWiring?.droidsMenu;
  const detailDroid =
    droidsMenu?.showDetail && droidsMenu.detailDroid
      ? droidsMenu.detailDroid
      : null;
  const droidsDetailRowCount = useMemo(
    () =>
      detailDroid
        ? buildDroidDetailLines(
            detailDroid,
            terminalWidth - DROID_DETAIL_WIDTH_PADDING,
            getI18n().t
          ).length
        : undefined,
    [detailDroid, terminalWidth]
  );

  const missionRosterController =
    activePane?.kind === PaneKind.MissionRoster
      ? managerWiring?.missionRoster?.controller
      : undefined;
  const missionRosterModel = missionRosterController?.model;
  const missionSettings = missionRosterController?.settings;
  // Builds the roster's list, so it runs only when the list changes, and not
  // on each key typed into a rename, nor while the settings take its place.
  const missionRosterListRows = useMemo(
    () =>
      missionRosterModel && missionRosterController && !missionSettings
        ? countMissionRosterListRows(
            missionRosterModel,
            missionRosterController.list,
            missionRosterController.currentSessionId,
            missionRosterController.templateNames
          )
        : undefined,
    [
      missionRosterModel,
      missionRosterController?.list,
      missionRosterController?.currentSessionId,
      missionRosterController?.templateNames,
      missionSettings,
    ]
  );
  const missionRosterRowCount =
    missionRosterListRows !== undefined &&
    missionRosterModel &&
    missionRosterController
      ? missionRosterListRows +
        (hasMissionRosterNotice({
          feedback: missionRosterController.feedback,
          model: missionRosterModel,
        })
          ? 1
          : 0) +
        countMissionRosterDialogRows(
          missionRosterController.dialog,
          terminalWidth - MISSION_ROSTER_PANE_CHROME_COLUMNS
        )
      : undefined;
  const missionSettingsPaneRows =
    missionRosterModel && missionSettings
      ? countMissionSettingsPaneRows(
          missionSettings.picker,
          terminalWidth - MISSION_ROSTER_PANE_CHROME_COLUMNS,
          getMissionSettingsRows(getMissionDefaultsAccess())
        )
      : undefined;

  if (!activePane) {
    return undefined;
  }

  const payload = (activePane.payload ?? {}) as {
    lines?: unknown;
    options?: unknown;
    turns?: unknown;
  };
  const diagnosticsResults = isDiagnosticsPane(activePane)
    ? activePane.payload?.results
    : undefined;

  const infoLineCount =
    activePane.kind === PaneKind.Diagnostics
      ? diagnosticsResults
        ? countDiagnosticsLines(
            diagnosticsResults,
            terminalWidth - INFO_PANE_HORIZONTAL_CHROME_COLUMNS
          )
        : undefined
      : Array.isArray(payload.lines)
        ? payload.lines.length
        : reportedContentRows;

  return resolvePaneContentRows({
    kind: activePane.kind,
    infoLineCount,
    missionCount: managerWiring
      ? Math.max(managerWiring.missions.length, managerWiring.missionsV2.length)
      : undefined,
    missionsRenaming: managerWiring?.missionsRenaming,
    missionsDefaultsRow:
      managerWiring !== null &&
      managerWiring.missionsV2Availability ===
        MissionV2EntryAvailability.Allowed &&
      isMissionDefaultsSupported(),
    // Raw droid count lifted onto the useDroidsMenu controller; undefined until
    // the controller's async load resolves (then the pane content-sizes).
    droidsRecordCount: managerWiring?.droidsMenu.droids?.length,
    droidsDetailRowCount,
    languageOptionCount: SUPPORTED_LOCALES.length,
    rewindOptionCount: Array.isArray(payload.options)
      ? payload.options.length
      : undefined,
    copyTurnCount: Array.isArray(payload.turns)
      ? payload.turns.length
      : undefined,
    // /model self-windows a fixed-size list; no host-visible count is needed.
    // Tabbed managers report their current-tab count up onto the wiring /
    // controller (undefined until the open pane reports it → the pane keeps
    // preference sizing until then). Settings and Skills counts ignore the
    // search; the sessions count grows while a search unfolds callers.
    sessionCount: managerWiring?.sessionRowCount,
    // The rename / archive-confirm panel lives below the list; while one is
    // open the pane budget must grow by its rows (SessionList subtracts the
    // same rows from its window, so the two sides stay in agreement).
    sessionsHasSubview: Boolean(
      managerWiring?.sessionListMode &&
      managerWiring.sessionListMode !== 'browse'
    ),
    sessionsHasNotice: managerWiring?.sessionNotice !== undefined,
    settingCount: managerWiring?.settingsRowCount,
    settingsHasEditorStatus: Boolean(managerWiring?.settingsEditorStatus),
    skillCount: managerWiring?.skillsMenu.contentRowCount,
    skillsShowDescription:
      managerWiring?.skillsMenu.activeTab === SkillTab.Effective,
    missionRosterRowCount,
    missionSettingsPaneRows,
    measuredContentRows: reportedContentRows,
  });
}
