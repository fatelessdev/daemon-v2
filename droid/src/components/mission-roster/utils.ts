import {
  MissionV2SessionKind,
  type MissionMachine,
  type MissionV2AgentModelSettings,
} from '@factory/common/session';
import { SessionLoadState } from '@factory/droid-sdk-core/protocol/daemon';
import { assertNever } from '@factory/utils/errors';
import { formatList } from '@factory/utils/format';
import {
  describeMissionMachines as describeMachines,
  MissionAgentMachinesKind,
  summarizeMissionAgentMachines,
  type MissionMachineSnapshot,
  type MissionMachinesDescription,
} from '@factory/utils/mission';

import type { MissionDefaultsAccess } from '@/api/enums';
import { isMissionDefaultsSupported } from '@/api/missionDefaults';
import {
  DroidsListGrouping,
  DroidsListItemKind,
} from '@/components/droids-view/enums';
import type {
  DroidsListItem,
  DroidsListState,
} from '@/components/droids-view/types';
import {
  buildDroidsListItems,
  buildDroidsListItemsByMachine,
  buildDroidsListLines,
  getDroidsGroupLabel,
  getDroidTitle,
  getListedDroids,
  insertDroidsHints,
  safeDroidText,
} from '@/components/droids-view/utils';
import {
  MISSION_ROSTER_DIALOG_CHROME_COLUMNS,
  MISSION_ROSTER_DIALOG_CHROME_ROWS,
  MISSION_ROSTER_HEADER_ROWS,
  MISSION_ROSTER_PANE_BORDER_ROWS,
  MISSION_ROSTER_RENAME_ROWS,
  MISSION_SETTINGS_CHROME_ROWS,
  MISSION_SETTINGS_INHERITED_ROWS,
  MISSION_SETTINGS_PICKER_ROWS,
} from '@/components/mission-roster/constants';
import {
  ComposerNavigationAction,
  MissionRosterDialogKind,
  MissionSettingsRow,
} from '@/components/mission-roster/enums';
import type {
  ComposerNavigation,
  ComposerNavigationParams,
  MissionRosterDialog,
} from '@/components/mission-roster/types';
import { MessageRole } from '@/hooks/enums';
import type {
  HistoryMessage,
  MissionRosterController,
  MissionRosterModel,
} from '@/hooks/types';
import { getI18n } from '@/i18n';
import { getTuiModelConfig, getTuiModelDisplayInfo } from '@/models/config';
import { clampReasoningEffortForConfig } from '@/models/tuiModelConfig';
import { DroidGroup } from '@/services/droids-view/enums';
import type {
  DroidComparator,
  DroidGroupSection,
} from '@/services/droids-view/types';
import { displayWidth, getWrappedRowCount } from '@/utils/displayWidth';

import type { AvailableModelConfig } from '@factory/droid-sdk-core/protocol/droid';
import type { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

/**
 * Follows "Missions 2.0" on the composer border: the mission, then the agent
 * when an agent is on screen.
 */
export function getMissionComposerTitle(
  model: Pick<MissionRosterModel, 'missionTitle' | 'roster'>,
  sessionId: string | null
): string {
  const agent = getListedDroids(model.roster.sections).find(
    (droid) => droid.sessionId === sessionId
  );
  return agent
    ? `${model.missionTitle} › ${getDroidTitle(agent)}`
    : model.missionTitle;
}

/**
 * The i18n group with the words that differ between a mission's roster and
 * a session's: what the lead is called, and what starts the agents.
 */
export function getRosterCopyGroup(
  model: Pick<MissionRosterModel, 'identity'>
): 'missionRoster' | 'sessionRoster' {
  return model.identity ? 'missionRoster' : 'sessionRoster';
}

/**
 * A status heading's name. A session's finished subagents are done, where a
 * mission's ready agents wait for their next message.
 */
export function getMissionRosterGroupLabel(
  model: Pick<MissionRosterModel, 'identity'>,
  group: DroidGroup
): string {
  return !model.identity && group === DroidGroup.Ready
    ? getI18n().t('common:sessionRoster.groupDone')
    : getDroidsGroupLabel(group);
}

/**
 * The lead as the row pinned above the filter. The header names the mission
 * or session, so the row names the lead's role. Its agents list below it, so
 * the row drops the mission tag that gives a Droids view lead its marker and
 * fold arrow; the copy only draws. A session's roster drops the
 * row while the session is on screen, where it only repeats the transcript;
 * from a subagent it is the way back.
 */
export function getMissionRosterLeadItem(
  model: Pick<MissionRosterModel, 'identity' | 'roster'>,
  currentSessionId: string | null
): DroidsListItem | null {
  const { lead } = model.roster;
  if (!model.identity && lead.droid.sessionId === currentSessionId) {
    return null;
  }
  return {
    kind: DroidsListItemKind.Droid,
    id: lead.droid.sessionId,
    node: {
      ...lead,
      droid: {
        ...lead.droid,
        title: getI18n().t(`common:${getRosterCopyGroup(model)}.lead`),
        mission: null,
      },
    },
    depth: 0,
    parent: null,
    kindWidth: 0,
    expanded: false,
  };
}

/**
 * Whether the line under the composer has anything to say, and so whether ↓
 * reaches the roster. A session's subagents show only while one is working
 * or needs the user; once all are done the line goes and ↓ moves on to the
 * background tasks, as in a session that never started one.
 */
export function showsMissionRosterLine({
  identity,
  loaded,
  counts,
}: Pick<MissionRosterModel, 'identity' | 'loaded' | 'counts'>): boolean {
  return identity !== null || !loaded || counts.working + counts.needsYou > 0;
}

/** The lead and the agents run on more than one machine. */
export function showsMissionRosterMachines(
  model: Pick<MissionRosterModel, 'roster'>
): boolean {
  return (
    new Set([
      model.roster.lead.droid.machineId,
      ...getListedDroids(model.roster.sections).map((droid) => droid.machineId),
    ]).size > 1
  );
}

/**
 * The agents' rows, grouped by machine when the list asks for it and the
 * roster spans machines, else by status. Machine headings keep their places
 * in `headingOrder`, and each machine's agents follow `compare`.
 * `filtered` lists a filter's matches: every one, folds ignored.
 */
export function buildMissionRosterAgentItems(
  model: Pick<MissionRosterModel, 'roster' | 'machines'>,
  sections: readonly DroidGroupSection[],
  list: DroidsListState,
  {
    headingOrder = [],
    compare,
    filtered = false,
  }: {
    headingOrder?: readonly string[];
    compare?: DroidComparator;
    filtered?: boolean;
  } = {}
): { items: DroidsListItem[]; headingOrder: readonly string[] } {
  const paging = { revealed: list.revealed, older: undefined, filtered };
  if (
    list.grouping !== DroidsListGrouping.Machine ||
    !showsMissionRosterMachines(model)
  ) {
    return {
      items: buildDroidsListItems(sections, list, paging),
      headingOrder,
    };
  }
  const agentMachineIds = new Set(
    getListedDroids(sections).map((droid) => droid.machineId)
  );
  return buildDroidsListItemsByMachine(
    sections,
    model.machines.filter((machine) => agentMachineIds.has(machine.id)),
    list.collapsedMachines,
    list.expandedDroids,
    { paging, headingOrder, compare }
  );
}

/**
 * Rows the lead and the unfiltered agents draw, in the list's grouping, so
 * the pane's height doesn't follow the filter.
 */
export function countMissionRosterListRows(
  model: Pick<MissionRosterModel, 'identity' | 'roster' | 'machines'>,
  list: DroidsListState,
  currentSessionId: string | null
): number {
  const leadItem = getMissionRosterLeadItem(model, currentSessionId);
  // The lead and the gap under it.
  const leadRows = leadItem ? buildDroidsListLines([leadItem]).length + 1 : 0;
  const agentRows = buildDroidsListLines(
    buildMissionRosterAgentItems(model, model.roster.sections, list).items
  );
  // The agents, or the one line saying there are none yet.
  return leadRows + Math.max(1, agentRows.length);
}

/**
 * A line under the agents names the last problem. The pane's height and the
 * roster's own window both count it.
 */
export function hasMissionRosterNotice(
  roster: Pick<MissionRosterController, 'feedback'> & {
    model: Pick<MissionRosterModel, 'error'>;
  }
): boolean {
  return roster.feedback !== undefined || roster.model.error !== null;
}

/**
 * Rows a dialog adds above the hints, in a roster `width` columns wide
 * inside the pane's border. The stop dialog's question wraps.
 */
export function countMissionRosterDialogRows(
  dialog: MissionRosterDialog | undefined,
  width: number
): number {
  if (!dialog) return 0;
  const bodyRows =
    dialog.kind === MissionRosterDialogKind.Stop
      ? getWrappedRowCount(
          dialog.message,
          Math.max(1, width - MISSION_ROSTER_DIALOG_CHROME_COLUMNS)
        )
      : MISSION_ROSTER_RENAME_ROWS;
  return MISSION_ROSTER_DIALOG_CHROME_ROWS + bodyRows;
}

/**
 * Adds the hints for a participant's actions before Esc, dropping them from
 * the last while the line is wider than `width`.
 */
export function insertMissionRosterActionHints(
  hints: string,
  actions: readonly string[],
  width: number
): string {
  for (let count = actions.length; count > 0; count--) {
    const line = insertDroidsHints(hints, actions.slice(0, count));
    if (displayWidth(line) <= width) return line;
  }
  return hints;
}

/**
 * What the composer's navigation keys do. ← on an empty prompt and Alt+S
 * open the Droids view at the droid on screen, with its agents or subagents
 * listed under it. With a roster, ↓ opens it.
 */
export function getComposerNavigation({
  canOpenRoster,
  droidsViewEnabled,
  canOpenDroidsView,
}: ComposerNavigationParams): ComposerNavigation {
  return {
    emptyLeft: droidsViewEnabled
      ? ComposerNavigationAction.OpenDroidsView
      : ComposerNavigationAction.None,
    droidsViewShortcut: canOpenDroidsView
      ? ComposerNavigationAction.OpenDroidsView
      : ComposerNavigationAction.None,
    downAtBottom: canOpenRoster
      ? ComposerNavigationAction.OpenMissionRosterPane
      : ComposerNavigationAction.FocusBackgroundTasks,
  };
}

/**
 * A new mission's lead explains itself until someone takes a turn. Before its
 * transcript loads, an empty message list does not mean no one has.
 */
export function shouldShowMissionIntro(
  kind: MissionV2SessionKind | undefined,
  loadState: SessionLoadState,
  messages: readonly Pick<HistoryMessage, 'role'>[]
): boolean {
  return (
    kind === MissionV2SessionKind.Orchestrator &&
    loadState === SessionLoadState.Loaded &&
    !messages.some(
      (message) =>
        message.role === MessageRole.User ||
        message.role === MessageRole.Assistant
    )
  );
}

/**
 * Where a mission's agents run, in the intro's words: the machine an agent
 * gets by default, and the others the lead may pick.
 */
export function describeMissionMachines(
  machines: readonly MissionMachine[],
  defaultMachineLabel: string | undefined
): MissionMachinesDescription {
  const i18n = getI18n();
  return describeMachines({
    machines,
    defaultMachineLabel,
    phrase: (key, options) => i18n.t(`common:missionRoster.${key}`, options),
    formatList: (items, options) => formatList(items, i18n.language, options),
  });
}

/**
 * A model's reasoning efforts. `sessionModels` are what the daemon of a
 * session on another machine reported, which alone knows its custom models.
 */
export function getMissionModelReasoning(
  modelId: string,
  sessionModels: readonly AvailableModelConfig[] | undefined
): Pick<
  AvailableModelConfig,
  'supportedReasoningEfforts' | 'defaultReasoningEffort'
> {
  return (
    sessionModels?.find((model) => model.id === modelId) ??
    getTuiModelConfig(modelId)
  );
}

/** A model's short name, as `getMissionModelReasoning` resolves it. */
export function getMissionModelName(
  modelId: string,
  sessionModels: readonly AvailableModelConfig[] | undefined
): string {
  return (
    sessionModels?.find((model) => model.id === modelId)?.shortDisplayName ??
    getTuiModelDisplayInfo(modelId).displayName
  );
}

/** An orchestrator's model switch carries its effort along, as the model allows. */
export function nextOrchestratorModelSettings({
  modelId,
  currentEffort,
  sessionModels,
}: {
  modelId: string;
  currentEffort: ReasoningEffort | undefined;
  sessionModels: readonly AvailableModelConfig[] | undefined;
}): { modelId: string; reasoningEffort: ReasoningEffort } {
  const reasoning = getMissionModelReasoning(modelId, sessionModels);
  return {
    modelId,
    reasoningEffort:
      currentEffort === undefined
        ? reasoning.defaultReasoningEffort
        : clampReasoningEffortForConfig(reasoning, currentEffort),
  };
}

/** The agents' settings after their model changes to `modelId`. */
export function nextAgentModelSettings({
  current,
  modelId,
  sessionModels,
}: {
  current: MissionV2AgentModelSettings;
  modelId: string;
  sessionModels: readonly AvailableModelConfig[] | undefined;
}): MissionV2AgentModelSettings {
  const { agentReasoningEffort } = current;
  return {
    agentModel: modelId,
    // A Default effort stays with whatever model the agent ends up on.
    agentReasoningEffort:
      agentReasoningEffort &&
      clampReasoningEffortForConfig(
        getMissionModelReasoning(modelId, sessionModels),
        agentReasoningEffort
      ),
  };
}

const MISSION_SETTINGS_ROWS = Object.values(MissionSettingsRow);

/** A mission's settings, without Mission Defaults where they can't open. */
export function getMissionSettingsRows(
  access: MissionDefaultsAccess
): MissionSettingsRow[] {
  return isMissionDefaultsSupported(access)
    ? MISSION_SETTINGS_ROWS
    : MISSION_SETTINGS_ROWS.filter(
        (row) => row !== MissionSettingsRow.MissionDefaults
      );
}

/**
 * Where a mission's agents can run besides its orchestrator's machine, as a
 * value beside its label.
 */
export function getMissionAgentMachinesValue(
  snapshot: MissionMachineSnapshot
): string {
  const t = getI18n().t;
  const summary = summarizeMissionAgentMachines(snapshot);
  switch (summary?.kind) {
    case MissionAgentMachinesKind.DefaultAndYours:
      return t('common:missionSettings.agentsDefaultAndYours', {
        count: summary.count,
        defaultMachine: safeDroidText(summary.defaultMachine),
      });
    case MissionAgentMachinesKind.DefaultOnly:
      return safeDroidText(summary.defaultMachine);
    case MissionAgentMachinesKind.YoursOnly:
      return t('common:missionSettings.agentsYoursOnly', {
        count: summary.count,
      });
    case undefined:
      return t('common:missionSettings.agentsLeadOnly');
    default:
      return assertNever(summary);
  }
}

/**
 * A mission setting's label, and what it changes, shown under the settings
 * for the selected one.
 */
export function getMissionSettingText(row: MissionSettingsRow): {
  label: string;
  description: string;
} {
  const t = getI18n().t;
  switch (row) {
    case MissionSettingsRow.OrchestratorModel:
      return {
        label: t('common:missionSettings.orchestratorModel'),
        description: t('common:missionSettings.orchestratorModelDescription'),
      };
    case MissionSettingsRow.OrchestratorReasoning:
      return {
        label: t('common:missionSettings.orchestratorReasoning'),
        description: t(
          'common:missionSettings.orchestratorReasoningDescription'
        ),
      };
    case MissionSettingsRow.AgentModel:
      return {
        label: t('common:missionSettings.agentModel'),
        description: t('common:missionSettings.agentModelDescription'),
      };
    case MissionSettingsRow.AgentReasoning:
      return {
        label: t('common:missionSettings.agentReasoning'),
        description: t('common:missionSettings.agentReasoningDescription'),
      };
    case MissionSettingsRow.MissionDefaults:
      return {
        label: t('common:missionSettings.editDefaults'),
        description: t('common:missionSettings.editDefaultsDescription'),
      };
    default: {
      const unreachable: never = row;
      return unreachable;
    }
  }
}

/** The longest description's rows, so the settings keep one height. */
function countMissionSettingsDescriptionRows(
  innerWidth: number,
  rows: readonly MissionSettingsRow[]
): number {
  return Math.max(
    ...rows.map((row) =>
      getWrappedRowCount(getMissionSettingText(row).description, innerWidth)
    )
  );
}

/**
 * The rows a settings pane of `height` rows gives what its header, `rows`
 * and hints leave over: the heading over what the mission inherits, the
 * description, the notice, then the gaps. A short terminal drops those
 * before it clips the hints; a notice that `hasNotice` says is showing
 * comes first, since it says why a change did nothing.
 */
export function getMissionSettingsRowBudget(
  height: number,
  innerWidth: number,
  rows: readonly MissionSettingsRow[],
  hasNotice: boolean
): {
  inheritedHeading: number;
  description: number;
  descriptionGap: number;
  inheritedGap: number;
  notice: number;
  hintGap: number;
} {
  // The roster's header and the hints row stay, with every setting and
  // what the mission takes from Mission Defaults, less its gap and heading.
  let spare = Math.max(
    0,
    height -
      MISSION_ROSTER_PANE_BORDER_ROWS -
      MISSION_ROSTER_HEADER_ROWS -
      rows.length -
      (MISSION_SETTINGS_INHERITED_ROWS - 2) -
      1
  );
  const take = (wanted: number): number => {
    const taken = Math.min(wanted, spare);
    spare -= taken;
    return taken;
  };
  const shownNotice = hasNotice ? take(1) : 0;
  const inheritedHeading = take(1);
  const description = take(
    countMissionSettingsDescriptionRows(innerWidth, rows)
  );
  const notice = hasNotice ? shownNotice : take(1);
  const inheritedGap = take(1);
  const descriptionGap = take(1);
  const hintGap = take(1);
  return {
    inheritedHeading,
    description,
    descriptionGap,
    inheritedGap,
    notice,
    hintGap,
  };
}

/**
 * A mission's settings pane rows, border included, or those of its open
 * picker or Mission Defaults.
 */
export function countMissionSettingsPaneRows(
  picker: MissionSettingsRow | undefined,
  innerWidth: number,
  rows: readonly MissionSettingsRow[]
): number {
  return picker === undefined
    ? MISSION_ROSTER_PANE_BORDER_ROWS +
        MISSION_SETTINGS_CHROME_ROWS +
        rows.length +
        MISSION_SETTINGS_INHERITED_ROWS +
        countMissionSettingsDescriptionRows(innerWidth, rows)
    : MISSION_SETTINGS_PICKER_ROWS;
}
