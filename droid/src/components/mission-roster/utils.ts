import { MissionV2SessionKind } from '@factory/common/session';
import { useSessionSharedFolderPath } from '@factory/daemon-sdk/messages';
import {
  LOCAL_MACHINE_ID,
  SessionLoadState,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  type MissionMachine,
  type MissionV2AgentModelSettings,
  type SessionTag,
} from '@factory/droid-sdk-core/protocol/session';
import { assertNever } from '@factory/utils/errors';
import { formatList } from '@factory/utils/format';
import {
  describeMissionMachines as describeMachines,
  EMPTY_MISSION_MACHINE_SNAPSHOT,
  MissionAgentMachinesKind,
  summarizeMissionAgentMachines,
  type MissionMachineSnapshot,
  type MissionMachinesDescription,
} from '@factory/utils/mission';
import { clampReasoningEffortForConfig } from '@factory/utils/models/policy';
import { getMissionV2SessionTagMetadata } from '@factory/utils/session';

import type { MissionDefaultsAccess } from '@/api/enums';
import { isMissionDefaultsSupported } from '@/api/missionDefaults';
import type { ChatInputNavigation } from '@/components/chat/types';
import { wrapTextToPhysicalRows } from '@/components/chat/wrapText';
import {
  ArchiveComputerEffect,
  DroidsListGrouping,
} from '@/components/droids-view/enums';
import type {
  DroidsListItem,
  DroidsListState,
} from '@/components/droids-view/types';
import {
  buildDroidsListItems,
  buildDroidsListItemsByMachine,
  buildDroidsListLines,
  filterDroidSections,
  getDroidsGroupLabel,
  getDroidTitle,
  getListedDroids,
  insertDroidsHints,
  pushDroidItems,
  safeDroidText,
  withArchiveComputerEffect,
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
  ComposerNavigationHandlers,
  ComposerNavigationParams,
  DroidsViewNavigationAction,
  MissionRosterArchiveDialog,
  MissionRosterDialog,
  MissionRosterListState,
  MissionRosterStopDialog,
} from '@/components/mission-roster/types';
import { MessageRole } from '@/hooks/enums';
import type {
  HistoryMessage,
  MissionRosterController,
  MissionRosterModel,
} from '@/hooks/types';
import { getI18n } from '@/i18n';
import { NamedKey } from '@/keyboard/enums';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import { isKey } from '@/keyboard/keyEventMatcher';
import type { KeyEvent } from '@/keyboard/types';
import {
  getTuiModelCapabilityConfig,
  getTuiModelDisplayInfo,
} from '@/models/config';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { isActiveDroidGroup } from '@/services/droids-view/droidState';
import { DroidGroup } from '@/services/droids-view/enums';
import type {
  Droid,
  DroidComparator,
  DroidGroupSection,
  DroidNode,
} from '@/services/droids-view/types';
import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import {
  displayWidth,
  getWrappedRowCount,
  truncateEndByDisplayWidth,
} from '@/utils/displayWidth';
import { getSessionModelReasoning } from '@/utils/modelUtils';
import type { SessionModelSource } from '@/utils/types';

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
 * `lead`'s rows: its own, pinned above the filter, then its Task
 * subagents' while it is expanded or the filter finds one of them. The
 * header names the mission or session, so the row names the lead's role.
 * Its agents list below it, so the row drops the mission tag that gives a
 * Droids view lead its marker and fold arrow; the copy only draws. A
 * session's roster drops the row while the session is on screen, where it
 * only repeats the transcript; from a subagent it is the way back.
 */
export function getMissionRosterLeadItems(
  model: Pick<MissionRosterModel, 'identity' | 'machinesById'>,
  lead: DroidNode,
  list: Pick<MissionRosterListState, 'expandedDroids' | 'query'>,
  currentSessionId: string | null,
  templateNames: ReadonlyMap<string, string>
): DroidsListItem[] {
  if (!model.identity && lead.droid.sessionId === currentSessionId) {
    return [];
  }
  const items: DroidsListItem[] = [];
  pushDroidItems(
    items,
    {
      ...lead,
      droid: {
        ...lead.droid,
        title: getI18n().t(`common:${getRosterCopyGroup(model)}.lead`),
        mission: null,
      },
    },
    0,
    null,
    0,
    new Set([
      ...list.expandedDroids,
      ...filterDroidSections(
        [{ group: lead.group, nodes: [lead] }],
        list.query,
        model.machinesById,
        templateNames
      ).expanded,
    ])
  );
  return items;
}

/**
 * Whether a roster's row is a root, the lead or an agent, rather than a
 * Task subagent nested under one. A mission's roots are its participants,
 * which the roster and Workstream Control stop, rename and archive; a Task
 * subagent nested under one is acted on from the Droids view.
 */
export function isRosterRoot({ droid }: DroidNode): boolean {
  return droid.parentSessionId === null;
}

/**
 * The roster's roots by group: the lead in a section of its own, then the
 * agents' sections.
 */
export function getMissionRosterSections({
  roster,
}: Pick<MissionRosterModel, 'roster'>): DroidGroupSection[] {
  return [
    { group: roster.lead.group, nodes: [roster.lead] },
    ...roster.sections,
  ];
}

/**
 * The roster's roots, the lead and the agents, without the Task subagents
 * nested under each.
 */
export function getMissionRosterRoots(
  model: Pick<MissionRosterModel, 'roster'>
): DroidNode[] {
  return getMissionRosterSections(model).flatMap(({ nodes }) => nodes);
}

/**
 * The Task subagents under the roster's rows that work or wait on the user:
 * the session on screen's, the only ones a mission's roster nests.
 */
export function countActiveRosterSubagents(
  model: Pick<MissionRosterModel, 'roster'>
): number {
  return getMissionRosterRoots(model)
    .flatMap(({ children }) => children)
    .filter(({ group }) => isActiveDroidGroup(group)).length;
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

/**
 * Every droid the roster lists: the lead and the agents, and the Task
 * subagents nested under each.
 */
export function getMissionRosterDroids(
  model: Pick<MissionRosterModel, 'roster'>
): Droid[] {
  return getListedDroids(getMissionRosterSections(model));
}

/** The roster's droids run on more than one machine. */
export function showsMissionRosterMachines(
  model: Pick<MissionRosterModel, 'roster'>
): boolean {
  return (
    new Set(getMissionRosterDroids(model).map((droid) => droid.machineId))
      .size > 1
  );
}

/**
 * The machine whose computer a mission keeps awake while one of its
 * sessions is the one open: its lead's. The user's top-level droid has a
 * roster of its own and leads no mission.
 */
export function getMissionMachineKeptAwake(
  model: Pick<MissionRosterModel, 'identity' | 'roster'> | null
): string | undefined {
  if (
    !model?.identity ||
    model.identity.kind === MissionV2SessionKind.TopLevel
  ) {
    return undefined;
  }
  return model.roster.lead.droid.machineId;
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
 * Rows the lead and the unfiltered agents draw, in the list's grouping. The
 * pane's height follows the filter only where it unfolds the lead: its Task
 * subagents list above the agents, in rows of their own.
 */
export function countMissionRosterListRows(
  model: Pick<
    MissionRosterModel,
    'identity' | 'roster' | 'machines' | 'machinesById'
  >,
  list: MissionRosterListState,
  currentSessionId: string | null,
  templateNames: ReadonlyMap<string, string>
): number {
  const leadItems = getMissionRosterLeadItems(
    model,
    model.roster.lead,
    list,
    currentSessionId,
    templateNames
  );
  // The lead and the gap under it.
  const leadRows =
    leadItems.length > 0 ? buildDroidsListLines(leadItems).length + 1 : 0;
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

/** All a stop or archive dialog asks, what an archive does to its computer included. */
export function getMissionRosterDialogMessage(
  dialog: MissionRosterStopDialog | MissionRosterArchiveDialog
): string {
  return dialog.kind === MissionRosterDialogKind.Archive
    ? withArchiveComputerEffect(dialog.question, dialog.title, dialog.computer)
    : dialog.message;
}

/**
 * Rows a dialog adds above the hints, in a roster `width` columns wide
 * inside the pane's border. A stop or archive question wraps.
 */
export function countMissionRosterDialogRows(
  dialog: MissionRosterDialog | undefined,
  width: number
): number {
  if (!dialog) return 0;
  switch (dialog.kind) {
    case MissionRosterDialogKind.Stop:
    case MissionRosterDialogKind.Archive:
      return (
        MISSION_ROSTER_DIALOG_CHROME_ROWS +
        getWrappedRowCount(
          getMissionRosterDialogMessage(dialog),
          Math.max(1, width - MISSION_ROSTER_DIALOG_CHROME_COLUMNS)
        )
      );
    case MissionRosterDialogKind.Rename:
      return MISSION_ROSTER_DIALOG_CHROME_ROWS + MISSION_ROSTER_RENAME_ROWS;
    default:
      return assertNever(dialog);
  }
}

/**
 * A stop or archive question as fitMissionRosterDialogMessage wraps it in a
 * dialog `width` columns wide, each row starting flush. The wrap keeps the
 * space it broke on, at either end of a row, as Ink's own wrap would.
 */
function wrapMissionRosterDialogText(text: string, width: number): string[] {
  return wrapTextToPhysicalRows(
    text.trim(),
    Math.max(1, width - MISSION_ROSTER_DIALOG_CHROME_COLUMNS)
  ).map((row) => row.trim());
}

/**
 * Rows a dialog adds above the hints, `width` columns wide, where
 * fitMissionRosterDialogMessage fits its question, which may wrap a row
 * apart from countMissionRosterDialogRows' count of Ink's wrap.
 */
export function countFittedMissionRosterDialogRows(
  dialog: MissionRosterDialog | undefined,
  width: number
): number {
  if (
    dialog?.kind === MissionRosterDialogKind.Stop ||
    dialog?.kind === MissionRosterDialogKind.Archive
  ) {
    return (
      MISSION_ROSTER_DIALOG_CHROME_ROWS +
      wrapMissionRosterDialogText(getMissionRosterDialogMessage(dialog), width)
        .length
    );
  }
  return countMissionRosterDialogRows(dialog, width);
}

/**
 * The warning that an archive deletes the computer `name` as wrapped rows,
 * the name cut short as little as fits it in `rows`, or undefined while not
 * even a letter of the name fits. Some languages say what the archive
 * deletes after the name, which a cut at the warning's end would lose.
 */
function fitArchiveWarning(
  name: string,
  rows: number,
  wrap: (text: string) => string[]
): string[] | undefined {
  const t = getI18n().t;
  for (let nameWidth = displayWidth(name); nameWidth > 1; nameWidth -= 1) {
    const shown = wrap(
      t('common:droidsView.archiveDeletesComputerWarning', {
        computer: truncateEndByDisplayWidth(name, nameWidth),
      })
    );
    if (shown.length <= rows) return shown;
  }
  return undefined;
}

/**
 * A stop or archive question as its dialog, `width` columns wide, shows it
 * in `rows` rows, each starting flush: whole while it fits, else cut short
 * with an ellipsis. An archive's warning that it deletes the agent's
 * computer stays on the rows after it, the question giving up the rows the
 * warning takes. A warning that alone outgrows the rows shortens the
 * computer's name, then drops it, before it is cut short too.
 */
export function fitMissionRosterDialogMessage(
  dialog: MissionRosterStopDialog | MissionRosterArchiveDialog,
  width: number,
  rows: number
): string {
  const message = getMissionRosterDialogMessage(dialog);
  const columns = Math.max(1, width - MISSION_ROSTER_DIALOG_CHROME_COLUMNS);
  const textRows = Math.max(1, rows - MISSION_ROSTER_DIALOG_CHROME_ROWS);
  const wrap = (text: string) => wrapMissionRosterDialogText(text, width);
  const cut = (text: string, count: number) => {
    const shown = wrap(text);
    return shown.length <= count
      ? shown
      : [
          ...shown.slice(0, count - 1),
          truncateEndByDisplayWidth(shown.slice(count - 1).join(' '), columns),
        ];
  };
  const whole = wrap(message);
  if (whole.length <= textRows) return whole.join('\n');
  if (
    dialog.kind !== MissionRosterDialogKind.Archive ||
    dialog.computer.effect !== ArchiveComputerEffect.DeletesComputer
  ) {
    return cut(message, textRows).join('\n');
  }
  const warning =
    fitArchiveWarning(dialog.computer.name, textRows, wrap) ??
    cut(getI18n().t('common:droidsView.archiveDeletesComputerShort'), textRows);
  const kept = textRows - warning.length;
  return [...(kept > 0 ? cut(dialog.question, kept) : []), ...warning].join(
    '\n'
  );
}

/** An open dialog's keys, in place of the hints. */
export function getMissionRosterDialogHint(
  dialog: MissionRosterDialog
): string {
  const t = getI18n().t;
  switch (dialog.kind) {
    case MissionRosterDialogKind.Stop:
      return t('common:droidsView.stopHint');
    case MissionRosterDialogKind.Rename:
      return t('common:droidsView.renameHint');
    case MissionRosterDialogKind.Archive:
      return t('common:droidsView.archiveHint');
    default:
      return assertNever(dialog);
  }
}

/**
 * An open dialog's keys, which it takes before anything else: Esc closes
 * it, and Enter confirms a stop or an archive, which take every other key
 * too. The rename editor on the Input layer takes the rest, Enter included.
 * A saving rename takes every key. True when the dialog took the key.
 */
export function handleMissionRosterDialogKey(
  event: KeyEvent,
  dialog: MissionRosterDialog,
  roster: Pick<
    MissionRosterController,
    'saving' | 'setDialog' | 'stop' | 'archive'
  >
): boolean {
  if (roster.saving) return true;
  if (matchKeyboardChord(event, 'escape')) {
    roster.setDialog(undefined);
    return true;
  }
  switch (dialog.kind) {
    case MissionRosterDialogKind.Stop:
      if (isKey(event, NamedKey.Return)) void roster.stop(dialog);
      return true;
    case MissionRosterDialogKind.Archive:
      if (isKey(event, NamedKey.Return)) void roster.archive(dialog);
      return true;
    case MissionRosterDialogKind.Rename:
      return false;
    default:
      return assertNever(dialog);
  }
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

/** The chat input's navigation keys, each running its action's handler. */
export function getChatInputNavigation(
  navigation: ComposerNavigation,
  handlers: Pick<ComposerNavigationHandlers, DroidsViewNavigationAction>,
  openHelp: (() => void) | undefined
): ChatInputNavigation {
  return {
    openHelp,
    emptyLeft: handlers[navigation.emptyLeft],
    droidsViewShortcut: handlers[navigation.droidsViewShortcut],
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
 * Placement as the orchestrator's daemon reports it: a local shared folder
 * keeps every agent on the orchestrator's machine. Only the daemon of an
 * orchestrator on another machine knows its folder and its organization's
 * settings, so there nothing else decides. Here, this machine's folders,
 * attachments and policy settle it until the daemon names one.
 */
function runsEveryAgentOnOrchestrator(
  orchestratorSessionId: string,
  tags: readonly SessionTag[] | undefined
): boolean {
  const session = getTuiDaemonAdapter()
    .getSessionStateManager()
    .getSessionManager(orchestratorSessionId);
  if (session?.getStore().getSharedFolderPath()) return true;
  if (session && session.getMachineId() !== LOCAL_MACHINE_ID) return false;
  return getSpaceSyncService().isOneMachineOrchestrator(
    orchestratorSessionId,
    tags
  );
}

/**
 * The machines an orchestrator's tag saved for its agents, or none for any
 * other session and for a workstream that runs every agent on the
 * orchestrator's machine, whatever its tag saved.
 */
export function getMissionAgentMachines(
  tags: readonly SessionTag[] | undefined
): MissionMachineSnapshot {
  const identity = getMissionV2SessionTagMetadata(tags);
  if (
    identity?.kind !== MissionV2SessionKind.Orchestrator ||
    runsEveryAgentOnOrchestrator(identity.missionId, tags)
  ) {
    return EMPTY_MISSION_MACHINE_SNAPSHOT;
  }
  return {
    machines: identity.machines ?? [],
    defaultMachineLabel: identity.defaultMachineLabel,
  };
}

/**
 * {@link getMissionAgentMachines} for a component, drawn again when the
 * orchestrator's daemon reports the shared folder that settles it.
 */
export function useMissionAgentMachines(
  tags: readonly SessionTag[] | undefined
): MissionMachineSnapshot {
  const identity = getMissionV2SessionTagMetadata(tags);
  useSessionSharedFolderPath(
    getTuiDaemonAdapter().getSessionStateManager(),
    identity?.kind === MissionV2SessionKind.Orchestrator
      ? identity.missionId
      : null
  );
  return getMissionAgentMachines(tags);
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

/** A model's short name, as `getSessionModelReasoning` resolves it. */
export function getMissionModelName(
  modelId: string,
  sessionModels: readonly AvailableModelConfig[] | undefined
): string {
  return (
    sessionModels?.find((model) => model.id === modelId)?.shortDisplayName ??
    getTuiModelDisplayInfo(modelId).displayName
  );
}

/**
 * A model's reasoning levels without the organization's disabled ones: a
 * carried level is saved, and the rules apply only where it is shown or sent.
 */
function getSavableModelReasoning(
  modelId: string,
  source: SessionModelSource
): Pick<
  AvailableModelConfig,
  'supportedReasoningEfforts' | 'defaultReasoningEffort'
> {
  const { supportedReasoningEfforts, defaultReasoningEffort } =
    source.machine === 'local'
      ? getTuiModelCapabilityConfig(modelId)
      : getSessionModelReasoning(modelId, source);
  return { supportedReasoningEfforts, defaultReasoningEffort };
}

/** An orchestrator's model switch carries its effort along, as the model allows. */
export function nextOrchestratorModelSettings({
  modelId,
  currentEffort,
  modelSource,
}: {
  modelId: string;
  currentEffort: ReasoningEffort | undefined;
  modelSource: SessionModelSource;
}): { modelId: string; reasoningEffort: ReasoningEffort } {
  const reasoning = getSavableModelReasoning(modelId, modelSource);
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
  modelSource,
}: {
  current: MissionV2AgentModelSettings;
  modelId: string;
  modelSource: SessionModelSource;
}): MissionV2AgentModelSettings {
  const { agentReasoningEffort } = current;
  return {
    agentModel: modelId,
    // An inherited effort stays unset; the agent's daemon fits the
    // orchestrator's effort to the model at spawn.
    agentReasoningEffort:
      agentReasoningEffort &&
      clampReasoningEffortForConfig(
        getSavableModelReasoning(modelId, modelSource),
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
