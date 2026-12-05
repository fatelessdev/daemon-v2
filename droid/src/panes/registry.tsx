import { Box } from 'ink';

import { CONTEXT_MAP_PANE_MAX_ROWS } from '@/components/context-map/constants';
import { CustomModelsPane } from '@/components/custom-models/CustomModelsPane';
import { getHelpPopupWidth } from '@/components/HelpPopup';
import { MISSION_ROSTER_PANE_MAX_SHARE } from '@/components/mission-roster/constants';
import { ArchiveConfirmPane } from '@/components/panes/ArchiveConfirmPane';
import { AutomationsPane } from '@/components/panes/AutomationsPane';
import { BtwPane } from '@/components/panes/BtwPane';
import { CommandsPane } from '@/components/panes/CommandsPane';
import { CompressPane } from '@/components/panes/CompressPane';
import { ConfirmInterruptPane } from '@/components/panes/ConfirmInterruptPane';
import { ContextPane } from '@/components/panes/ContextPane';
import { CopySelectorPane } from '@/components/panes/CopySelectorPane';
import { CreateSkillPane } from '@/components/panes/CreateSkillPane';
import { DiagnosticsPane } from '@/components/panes/DiagnosticsPane';
import { DroidsPane } from '@/components/panes/DroidsPane';
import { ExitConfirmPane } from '@/components/panes/ExitConfirmPane';
import { FolderTrustPane } from '@/components/panes/FolderTrustPane';
import { HooksPane } from '@/components/panes/HooksPane';
import { IdePane } from '@/components/panes/IdePane';
import { INFO_PANES } from '@/components/panes/infoPanes';
import { LanguageSelectorPane } from '@/components/panes/LanguageSelectorPane';
import { LimitsPane } from '@/components/panes/LimitsPane';
import { LoginPane } from '@/components/panes/LoginPane';
import { LoopPane } from '@/components/panes/LoopPane';
import { McpPane } from '@/components/panes/McpPane';
import { MissionRosterPane } from '@/components/panes/MissionRosterPane';
import { MissionsPane } from '@/components/panes/MissionsPane';
import { ModelSelectorPane } from '@/components/panes/ModelSelectorPane';
import { PluginsPane } from '@/components/panes/PluginsPane';
import { ReviewPane } from '@/components/panes/ReviewPane';
import { RewindPane } from '@/components/panes/RewindPane';
import { SessionsPane } from '@/components/panes/SessionsPane';
import { SessionTreePane } from '@/components/panes/SessionTreePane';
import { SettingsPane } from '@/components/panes/SettingsPane';
import { ShortcutsPane } from '@/components/panes/ShortcutsPane';
import { SkillsPane } from '@/components/panes/SkillsPane';
import { StatsPane } from '@/components/panes/StatsPane';
import { ThemeSelectorPane } from '@/components/panes/ThemeSelectorPane';
import { TuiDisplayPane } from '@/components/panes/TuiDisplayPane';
import { getI18n } from '@/i18n';
import type { KeyboardMatchableChordId } from '@/keyboard/types';
import {
  MANAGER_PANE_MAX_ROWS,
  SHORTCUTS_MODAL_MAX_WIDTH,
} from '@/panes/constants';
import { PaneKind, PanePriority } from '@/panes/enums';
import type { PaneRegistryEntry } from '@/panes/types';

import type { ReactElement } from 'react';

// Rows `UsageLimitsPanel` renders at 120 columns: the info box (its description
// wraps to three lines), three usage bars, and two "When limit is reached"
// options. A fixed pane squeezes its content instead of growing, so a short
// count merges the last rows into the borders.
const LIMITS_PANE_ROWS = 35;

/**
 * Placeholder for reserved surfaces that have a slot reserved in the registry
 * but are still rendered by the legacy `app.tsx` ternary in this milestone.
 * Each is replaced by its real component as the surface is migrated onto the
 * pane system. It renders an empty box so it shows nothing while dormant.
 */
function SkeletonPane(): ReactElement {
  return <Box />;
}

/**
 * The pane registry: one entry per `PaneKind`. The per-kind mapped-type
 * annotation makes a missing kind a compile error (registry.test.tsx is the
 * runtime backstop) and types each slot's `Component`/`loader` to that kind's
 * payload; `Object.freeze` keeps the table immutable at runtime.
 */
export const PANE_REGISTRY: { readonly [K in PaneKind]: PaneRegistryEntry<K> } =
  Object.freeze({
    [PaneKind.CustomModels]: {
      Component: CustomModelsPane,
      sizing: { kind: 'flex', maxRows: MANAGER_PANE_MAX_ROWS },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.ToolApproval]: {
      Component: SkeletonPane,
      sizing: { kind: 'flex' },
      priority: PanePriority.Reserved,
    },
    [PaneKind.AskUser]: {
      Component: SkeletonPane,
      sizing: { kind: 'flex' },
      priority: PanePriority.Reserved,
    },
    [PaneKind.TokenLimit]: {
      Component: LimitsPane,
      sizing: { kind: 'fixed', rows: LIMITS_PANE_ROWS },
      priority: PanePriority.Reserved,
      ownsInput: true,
    },
    [PaneKind.FolderTrust]: {
      Component: FolderTrustPane,
      sizing: { kind: 'content', maxRows: MANAGER_PANE_MAX_ROWS },
      priority: PanePriority.Reserved,
      ownsInput: true,
      stateOutlivesPane: true,
    },
    [PaneKind.IdePrompt]: {
      Component: IdePane,
      sizing: { kind: 'fixed', rows: 14 },
      priority: PanePriority.Reserved,
      ownsInput: true,
    },
    [PaneKind.FileRestore]: {
      Component: SkeletonPane,
      sizing: { kind: 'flex' },
      priority: PanePriority.Reserved,
    },
    [PaneKind.MissionOnboarding]: {
      Component: SkeletonPane,
      sizing: { kind: 'flex' },
      priority: PanePriority.Reserved,
    },
    [PaneKind.Account]: {
      Component: INFO_PANES[PaneKind.Account],
      sizing: { kind: 'flex' },
      priority: PanePriority.Command,
    },
    [PaneKind.Status]: {
      Component: INFO_PANES[PaneKind.Status],
      sizing: { kind: 'fixed', rows: 18 },
      priority: PanePriority.Command,
    },
    [PaneKind.Bug]: {
      Component: INFO_PANES[PaneKind.Bug],
      // Content path governs (payload.lines is always present); this preference
      // is only the outside-a-pane fallback.
      sizing: { kind: 'flex' },
      priority: PanePriority.Command,
    },
    [PaneKind.Cost]: {
      Component: INFO_PANES[PaneKind.Cost],
      // Content path governs (payload.lines is always present); this preference
      // is only the outside-a-pane fallback.
      sizing: { kind: 'flex' },
      priority: PanePriority.Command,
    },
    [PaneKind.Context]: {
      Component: ContextPane,
      // The map lays itself out in whatever height it gets and refreshes live,
      // so it takes the budget up to a cap rather than sizing to content.
      sizing: { kind: 'flex', maxRows: CONTEXT_MAP_PANE_MAX_ROWS },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.Stats]: {
      Component: StatsPane,
      // /stats content-sizes immediately in its `--help` variant (which carries
      // `lines`); the live-stats variant loads async (payload carries a
      // dateRange, no `lines`), so this fixed height is only the loading/fallback
      // height. Once useAsyncPaneLines reports its settled line count via
      // PaneContentReportContext, the pane content-sizes (grows to fit its body
      // up to the centralized ceiling) — a one-time expand when the body lands.
      sizing: { kind: 'fixed', rows: 22 },
      priority: PanePriority.Command,
    },
    [PaneKind.SettingsDebug]: {
      Component: INFO_PANES[PaneKind.SettingsDebug],
      // Content path governs (payload.lines is always present); fallback only.
      sizing: { kind: 'flex' },
      priority: PanePriority.Command,
    },
    [PaneKind.Diagnostics]: {
      Component: DiagnosticsPane,
      // Content path governs (sized from payload.results); fallback only.
      sizing: { kind: 'flex' },
      priority: PanePriority.Command,
    },
    [PaneKind.Help]: {
      Component: INFO_PANES[PaneKind.Help],
      // Content path governs (payload.lines is always present); fallback only.
      sizing: { kind: 'flex' },
      priority: PanePriority.Command,
    },
    [PaneKind.Shortcuts]: {
      Component: ShortcutsPane,
      // The restored rich cheatsheet is far taller than any terminal, so the
      // pane is a bounded flex window (capped like the manager panes) and its
      // ScrollableViewport makes the overflow reachable, rather than a short
      // fixed box that would clip most of the content.
      sizing: { kind: 'flex', maxRows: MANAGER_PANE_MAX_ROWS },
      priority: PanePriority.Command,
      modal: {
        maxWidth: SHORTCUTS_MODAL_MAX_WIDTH,
        title: () => getI18n().t('common:helpPopup.title'),
        fitWidth: getHelpPopupWidth,
      },
    },
    [PaneKind.Model]: {
      Component: ModelSelectorPane,
      // Sized by the content path (resolvePaneContentRows → the picker's
      // self-window + chrome), so this preference is only the outside-a-pane
      // fallback.
      sizing: { kind: 'flex' },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.Themes]: {
      Component: ThemeSelectorPane,
      // Kept fixed: the theme list lives in the ThemeEngine singleton (not
      // host-visible on the payload/context), and ThemeSelector renders its full
      // list with no internal window and ignores `height`, so it cannot shrink
      // to a content-sized budget. Flex/content-sizing would add coupling with
      // no short-terminal benefit; the tuned fixed height already fits the list.
      sizing: { kind: 'fixed', rows: 16 },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.Copy]: {
      Component: CopySelectorPane,
      // Content path governs (sized from payload.turns to the taller range
      // view); CopySelector derives its turn window from the pane height.
      sizing: { kind: 'flex' },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.Language]: {
      Component: LanguageSelectorPane,
      // Content path governs (sized from the static SUPPORTED_LOCALES count);
      // fallback only.
      sizing: { kind: 'flex' },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.TuiDisplay]: {
      Component: TuiDisplayPane,
      // The menu frame (6 rows) around two options of a label and a
      // one-line description each.
      sizing: { kind: 'fixed', rows: 10 },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.Login]: {
      Component: LoginPane,
      // Kept fixed: the login flow's height is not host-visible (its multi-state
      // body loads async and LoginList ignores `height`, so it cannot shrink to
      // a budget). Its OAuth "waiting for browser" state wraps width-dependently,
      // so the tuned fixed height is the safe fallback.
      sizing: { kind: 'fixed', rows: 14 },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.Rewind]: {
      Component: RewindPane,
      // Content path governs (sized from payload.options + the self-window);
      // RewindMenu derives its visible-row count from the pane height.
      sizing: { kind: 'flex' },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.Tree]: {
      Component: SessionTreePane,
      sizing: { kind: 'fixed', rows: 20 },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    // Dual-use: the user-opened `/limits` and `/ide` panes render the same
    // components as the reserved TokenLimit / IdePrompt kinds but at command
    // priority, so surface chords (Ctrl+O/Ctrl+T) close/replace them like any
    // command pane. Sizing mirrors the reserved counterparts.
    [PaneKind.Limits]: {
      Component: LimitsPane,
      sizing: { kind: 'fixed', rows: LIMITS_PANE_ROWS },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.Ide]: {
      Component: IdePane,
      sizing: { kind: 'fixed', rows: 14 },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.Btw]: {
      Component: BtwPane,
      sizing: {
        kind: 'content',
        maxRows: MANAGER_PANE_MAX_ROWS,
        maxShare: { idle: 0.5, running: 0.5, minRows: 5 },
      },
      priority: PanePriority.Command,
      ownsInput: true,
      takesWheel: true,
      stateOutlivesPane: true,
    },
    [PaneKind.Compress]: {
      Component: CompressPane,
      sizing: { kind: 'fixed', rows: 12 },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.ArchiveConfirm]: {
      Component: ArchiveConfirmPane,
      // border(2) + prompt(1) + consequence(1) + hint margin(1) + hint(1).
      sizing: { kind: 'fixed', rows: 6 },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.ExitConfirm]: {
      Component: ExitConfirmPane,
      // border(2) + title(1) + stopping(1) + starting(1) + remote(1) +
      // options margin(1) + options(2) + footer margin(1) + footer(1) + hint(1).
      sizing: { kind: 'fixed', rows: 12 },
      // Reserved so a droid's pending approval or question, which would
      // preempt a command pane, never closes it: the user can exit without
      // answering, or cancel and answer.
      priority: PanePriority.Reserved,
      ownsInput: true,
    },
    [PaneKind.ConfirmInterrupt]: {
      Component: ConfirmInterruptPane,
      sizing: { kind: 'fixed', rows: 8 },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.Sessions]: {
      Component: SessionsPane,
      // Sized by the content path (resolvePaneContentRows → the CURRENT-TAB
      // row count + SESSIONS_LIST_CHROME_ROWS) once the
      // pane reports it. SessionList opens on "Current Folder", which filters the
      // raw sessions array; content-sizing to the raw count ballooned the pane
      // with blank filler on tall terminals, so SessionList lifts the tab-
      // filtered count (via onSessionRowCountChange) instead. maxRows bounds the
      // transient fallback before that report lands, and caps a huge list so the
      // transcript band survives.
      sizing: { kind: 'flex', maxRows: MANAGER_PANE_MAX_ROWS },
      priority: PanePriority.Command,
      ownsInput: true,
      // The /sessions manager owns Ctrl+R (rename) so the focused pane keeps
      // that chord instead of being closed by the surface-opening-chord policy
      // (Ctrl+O/T/B still close it for their reserved surfaces). VAL-POLICY-031.
      ownedChords: new Set<KeyboardMatchableChordId>(['ctrl-r']),
    },
    [PaneKind.Missions]: {
      Component: MissionsPane,
      // Sized by the content path (resolvePaneContentRows → the raw mission
      // count + MISSIONS_LIST_CHROME_ROWS) once the count is available; maxRows
      // only bounds the transient fallback (async-loading / missing manager
      // context) so the pane never opens at full-budget height before
      // content-sizing takes over.
      sizing: { kind: 'flex', maxRows: MANAGER_PANE_MAX_ROWS },
      priority: PanePriority.Command,
      ownsInput: true,
      // The /missions manager owns Ctrl+R (rename) too: MissionsList binds
      // `ctrl-r` to enter rename mode, so the focused pane must keep that chord
      // instead of being closed by the surface-opening-chord policy (Ctrl+O/T/B
      // still close it for their reserved surfaces). VAL-POLICY-031.
      ownedChords: new Set<KeyboardMatchableChordId>(['ctrl-r']),
    },
    [PaneKind.MissionRoster]: {
      Component: MissionRosterPane,
      // Sized by the content path to the participants plus the roster's
      // chrome, capped at a share of the screen; the list scrolls past that.
      sizing: { kind: 'flex', maxShare: MISSION_ROSTER_PANE_MAX_SHARE },
      priority: PanePriority.Command,
      // The filter takes typed text, and Alt+S moves to the full screen.
      ownsInput: true,
      // The roster swallows Ctrl+R, so it neither closes the pane nor cancels
      // an open still connecting.
      ownedChords: new Set<KeyboardMatchableChordId>(['ctrl-r']),
    },
    [PaneKind.Mcp]: {
      Component: McpPane,
      sizing: { kind: 'flex', maxRows: MANAGER_PANE_MAX_ROWS },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.Hooks]: {
      Component: HooksPane,
      sizing: { kind: 'flex', maxRows: MANAGER_PANE_MAX_ROWS },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.Skills]: {
      Component: SkillsPane,
      // Sized by the content path (resolvePaneContentRows → the current tab's
      // search-independent rendered-row count + SKILLS_LIST_CHROME_ROWS, plus a
      // description row on the effective tab) once SkillsMenu reports it via the
      // useSkillsMenu controller. maxRows bounds the transient fallback while the
      // scope's async load is pending and caps a huge list.
      sizing: { kind: 'flex', maxRows: MANAGER_PANE_MAX_ROWS },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.Droids]: {
      Component: DroidsPane,
      // Sized by the content path (resolvePaneContentRows → the raw droid count
      // + DROIDS_LIST_CHROME_ROWS) once the count is available. `droids` is null
      // until its async load resolves, so maxRows bounds that transient fallback
      // (and the missing-manager-context case) — the pane never opens at
      // full-budget height before content-sizing takes over.
      sizing: { kind: 'flex', maxRows: MANAGER_PANE_MAX_ROWS },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.Plugins]: {
      Component: PluginsPane,
      sizing: { kind: 'flex', maxRows: MANAGER_PANE_MAX_ROWS },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.Commands]: {
      Component: CommandsPane,
      sizing: { kind: 'flex', maxRows: MANAGER_PANE_MAX_ROWS },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.Settings]: {
      Component: SettingsPane,
      // Sized by the content path (resolvePaneContentRows → the current tab's
      // search-independent selectable-item count + SETTINGS_LIST_CHROME_ROWS,
      // plus the editor-status block when showing) once SettingsList reports it
      // via onSettingsRowCountChange. maxRows bounds the transient fallback
      // before that report lands and caps a huge tab.
      sizing: { kind: 'flex', maxRows: MANAGER_PANE_MAX_ROWS },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.Review]: {
      Component: ReviewPane,
      sizing: { kind: 'flex', maxRows: MANAGER_PANE_MAX_ROWS },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.CreateSkill]: {
      Component: CreateSkillPane,
      sizing: { kind: 'flex', maxRows: MANAGER_PANE_MAX_ROWS },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.Loop]: {
      Component: LoopPane,
      sizing: { kind: 'flex', maxRows: MANAGER_PANE_MAX_ROWS },
      priority: PanePriority.Command,
      ownsInput: true,
    },
    [PaneKind.Automations]: {
      Component: AutomationsPane,
      sizing: { kind: 'flex', maxRows: MANAGER_PANE_MAX_ROWS },
      priority: PanePriority.Command,
      ownsInput: true,
    },
  });
