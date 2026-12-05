import { STANDARD_MENU_VISIBLE_ROW_COUNT } from '@/components/common/constants';
import {
  MISSION_ROSTER_CHROME_ROWS,
  MISSION_ROSTER_PANE_BORDER_ROWS,
} from '@/components/mission-roster/constants';
import {
  COPY_MENU_CHROME_ROWS,
  COPY_QUICK_ROW_COUNT,
  COPY_RANGE_HEADER_ROWS,
  COPY_RANGE_PAGINATION_ROWS,
  COPY_TURN_ROW_HEIGHT,
  COPY_VISIBLE_TURN_ROWS,
  DROID_DETAIL_CHROME_ROWS,
  DROIDS_LIST_CHROME_ROWS,
  INFO_PANE_CHROME_ROWS,
  LANGUAGE_CHROME_ROWS,
  MANAGER_PANE_MAX_ROWS,
  MISSIONS_LIST_CHROME_ROWS,
  MISSIONS_LIST_DEFAULTS_ROWS,
  MISSIONS_LIST_RENAME_ROWS,
  MODEL_SELECTOR_CHROME_ROWS,
  REWIND_CHROME_ROWS,
  REWIND_VISIBLE_ROWS,
  SESSIONS_LIST_CHROME_ROWS,
  SESSIONS_LIST_NOTICE_ROWS,
  SESSIONS_LIST_SUBVIEW_ROWS,
  SETTINGS_LIST_CHROME_ROWS,
  SETTINGS_MENU_EDITOR_STATUS_ROWS,
  SKILLS_EFFECTIVE_DESCRIPTION_ROWS,
  SKILLS_LIST_CHROME_ROWS,
} from '@/panes/constants';
import { PaneKind } from '@/panes/enums';
import type { ResolvePaneContentRowsArgs } from '@/panes/types';

/**
 * Map an active pane's live content to its natural height (rows), including the
 * pane's own frame chrome, or `undefined` when this pane's content is not wired
 * up yet (the caller then falls back to the pane's declared `preference`).
 *
 * Pure and side-effect free so it is exhaustively unit-testable; the
 * `usePaneContentRows` hook feeds it live inputs read from payload/context.
 * Every kind not handled here returns `undefined`, preserving today's
 * preference-based sizing.
 */
export function resolvePaneContentRows({
  kind,
  infoLineCount,
  missionCount,
  missionsRenaming,
  missionsDefaultsRow,
  droidsRecordCount,
  droidsDetailRowCount,
  languageOptionCount,
  rewindOptionCount,
  copyTurnCount,
  sessionCount,
  sessionsHasSubview,
  sessionsHasNotice,
  settingCount,
  settingsHasEditorStatus,
  skillCount,
  skillsShowDescription,
  missionRosterRowCount,
  missionSettingsPaneRows,
  measuredContentRows,
}: ResolvePaneContentRowsArgs): number | undefined {
  switch (kind) {
    // Info family (exemplar: /status). Sizing to line count makes InfoPane's
    // viewport exactly the body so it renders every line with no scroll.
    // `/status`, `/cost`, `/settings-debug`, and `/help` always pre-render their
    // rows; `/diagnostics` derives its count from `payload.results`; `/stats`
    // (live-stats variant) loads its body async and reports the settled count
    // up via PaneContentReportContext, which arrives here as `infoLineCount`,
    // so it content-sizes once loaded (the fixed loading height governs until
    // then, when `infoLineCount` is still `undefined`).
    case PaneKind.Account:
    case PaneKind.Status:
    case PaneKind.Bug:
    case PaneKind.Cost:
    case PaneKind.Stats:
    case PaneKind.SettingsDebug:
    case PaneKind.Diagnostics:
    case PaneKind.Help:
      return infoLineCount === undefined
        ? undefined
        : infoLineCount + INFO_PANE_CHROME_ROWS;

    // List manager (exemplar: /missions). Sizing to the live item count makes
    // the list's windowed slice cover every item, so its pad count is zero and
    // no blank filler rows are drawn.
    case PaneKind.Missions:
      return missionCount === undefined
        ? undefined
        : missionCount +
            MISSIONS_LIST_CHROME_ROWS +
            (missionsDefaultsRow ? MISSIONS_LIST_DEFAULTS_ROWS : 0) +
            (missionsRenaming ? MISSIONS_LIST_RENAME_ROWS : 0);

    // Overlay-backed list manager (/droids). Sized to the raw droid count
    // (lifted into the useDroidsMenu controller)
    // plus the manager's frame + woven action/header chrome. Undefined while the
    // controller's async load is pending, so the pane keeps preference sizing
    // until records land, then content-sizes. While the detail sub-view is open,
    // the pane is instead sized to that detail's line count (+ the detail frame
    // chrome) so the whole detail is visible — sizing to the (possibly tiny)
    // list count left a 1-droid detail clipped below the viewport. The
    // create/edit/delete/import flows measure their own frame and report it,
    // which wins over both: their steps are unrelated to the list's height.
    case PaneKind.Droids:
      if (measuredContentRows !== undefined) {
        return measuredContentRows;
      }
      if (droidsDetailRowCount !== undefined) {
        return droidsDetailRowCount + DROID_DETAIL_CHROME_ROWS;
      }
      return droidsRecordCount === undefined
        ? undefined
        : droidsRecordCount + DROIDS_LIST_CHROME_ROWS;

    // Tabbed list manager (/sessions). Sized to the CURRENT-TAB row count
    // (reported up from SessionList: unsearched rows with the user's unfolds,
    // grown while a search unfolds callers to more), capped at
    // MANAGER_PANE_MAX_ROWS so a huge list preserves the transcript band on tall
    // terminals and the height stays reflow-stable once there are >= cap items.
    // Undefined until the pane reports its count (async open) → preference
    // sizing until then. The tab-filtered count (not the raw array) avoids the
    // blank filler that raw-count sizing produced when "Current Folder" shows
    // far fewer than the whole list. The sub-view rows (rename / archive-
    // confirm panel) are added AFTER the cap so the panel never compresses
    // into itself on a full list; SessionList adds the same rows to its
    // windowing chrome, keeping the two sides of the budget in agreement.
    case PaneKind.Sessions:
      return sessionCount === undefined
        ? undefined
        : Math.min(sessionCount, MANAGER_PANE_MAX_ROWS) +
            SESSIONS_LIST_CHROME_ROWS +
            (sessionsHasSubview ? SESSIONS_LIST_SUBVIEW_ROWS : 0) +
            // A sub-view panel takes the notice's place, as in SessionList.
            (sessionsHasNotice && !sessionsHasSubview
              ? SESSIONS_LIST_NOTICE_ROWS
              : 0);

    // Tabbed list manager (/settings). Sized to the current tab's search-
    // independent selectable-item count (reported up from SettingsList), capped
    // at MANAGER_PANE_MAX_ROWS. The editor-status block, when showing, adds its
    // reserved rows so the pane matches the chrome the menu subtracts.
    case PaneKind.Settings:
      return settingCount === undefined
        ? undefined
        : Math.min(settingCount, MANAGER_PANE_MAX_ROWS) +
            SETTINGS_LIST_CHROME_ROWS +
            (settingsHasEditorStatus ? SETTINGS_MENU_EDITOR_STATUS_ROWS : 0);

    // Tabbed list manager (/skills). Sized to the current tab's search-
    // independent rendered-row count (records + effective-tab section headers,
    // reported up from SkillsMenu), capped at MANAGER_PANE_MAX_ROWS. The
    // effective tab adds its description row so the pane matches the menu chrome.
    case PaneKind.Skills:
      return skillCount === undefined
        ? undefined
        : Math.min(skillCount, MANAGER_PANE_MAX_ROWS) +
            SKILLS_LIST_CHROME_ROWS +
            (skillsShowDescription ? SKILLS_EFFECTIVE_DESCRIPTION_ROWS : 0);

    // The mission roster windows its own agent list; its registry `maxShare`
    // stops a large one short of the transcript band.
    case PaneKind.MissionRoster:
      if (missionSettingsPaneRows !== undefined) return missionSettingsPaneRows;
      return missionRosterRowCount === undefined
        ? undefined
        : missionRosterRowCount +
            MISSION_ROSTER_CHROME_ROWS +
            MISSION_ROSTER_PANE_BORDER_ROWS;

    // Self-windower (exemplar: /model). The picker caps its own list at
    // STANDARD_MENU_VISIBLE_ROW_COUNT and windows it internally, so its natural
    // height is a constant: that window plus the picker's chrome. No host-visible
    // count is threaded in (the picker owns its own windowing).
    case PaneKind.Model:
      return STANDARD_MENU_VISIBLE_ROW_COUNT + MODEL_SELECTOR_CHROME_ROWS;

    // Static picker (/language). Renders the full locale list with no internal
    // window, so its natural height is the whole list plus the picker chrome.
    case PaneKind.Language:
      return languageOptionCount === undefined
        ? undefined
        : languageOptionCount + LANGUAGE_CHROME_ROWS;

    // Self-windower (/rewind-conversation). Caps its own list at
    // REWIND_VISIBLE_ROWS; RewindMenu narrows that window to fit shorter budgets
    // from the threaded pane height, so this natural height is the ceiling.
    case PaneKind.Rewind:
      return rewindOptionCount === undefined
        ? undefined
        : Math.min(rewindOptionCount, REWIND_VISIBLE_ROWS) + REWIND_CHROME_ROWS;

    // Range picker (/copy). Sized to the taller of its two views: the compact
    // quick-copy main view, or the range view (a self-windowed list of 3-row
    // turns plus a reserved anchor-header and pagination line). CopySelector
    // narrows its turn window to fit shorter budgets from the threaded pane
    // height, so this natural height is the ceiling. `payload.turns` is
    // host-visible, so the count is always known.
    case PaneKind.Copy: {
      if (copyTurnCount === undefined) {
        return undefined;
      }
      const mainRows =
        COPY_QUICK_ROW_COUNT +
        (copyTurnCount > 0 ? 1 : 0) +
        COPY_MENU_CHROME_ROWS;
      const rangeRows =
        copyTurnCount > 0
          ? Math.min(copyTurnCount, COPY_VISIBLE_TURN_ROWS) *
              COPY_TURN_ROW_HEIGHT +
            COPY_RANGE_HEADER_ROWS +
            COPY_RANGE_PAGINATION_ROWS +
            COPY_MENU_CHROME_ROWS
          : 0;
      return Math.max(mainRows, rangeRows);
    }

    // Forms whose layout ignores the pane budget measure their own frame, so
    // a growing multi-line field grows the pane instead of being squeezed.
    case PaneKind.CreateSkill:
    case PaneKind.Automations:
      return measuredContentRows;

    default:
      return undefined;
  }
}
