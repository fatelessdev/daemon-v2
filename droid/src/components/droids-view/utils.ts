import path from 'path';

import {
  MissionAgentArchive,
  MissionV2SessionKind,
} from '@factory/common/session';
import { DaemonClient } from '@factory/daemon-sdk';
import { taskOutputCliTool } from '@factory/droid-core/tools/definitions';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import {
  DroidIdleActivity,
  WorktreeLifecycle,
} from '@factory/droid-sdk-core/protocol/droid';
import { isMissionV2Lead } from '@factory/droid-sdk-core/protocol/session';
import {
  AutonomyLevel,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { TOOL_LLM_ID_TASK } from '@factory/droid-sdk-core/protocol/tools';
import { findGitRoot } from '@factory/runtime/shell';
import { getAskUserContextLead } from '@factory/utils/askUser';
import { getComputerTemplateId } from '@factory/utils/computers';
import { assertNever } from '@factory/utils/errors';
import { isRouterModel } from '@factory/utils/llm';
import { formatSubagentTypeForTitle } from '@factory/utils/session';

import { REMOTE_DROID_HIDDEN_COMMANDS } from '@/commands/constants';
import { getCustomCommandDescription } from '@/commands/custom/CustomCommandsLoader';
import { SlashCommandMenuGroup, SlashCommandSource } from '@/commands/enums';
import {
  commandRegistry,
  resolveSlashCommandSourceLayers,
} from '@/commands/registry';
import { getSkillSlashCommandMenuGroup } from '@/commands/slashCommandMenuGroups';
import type { SlashCommandPresentation } from '@/commands/types';
import {
  DROIDS_FOOTER_BRANCH_MAX_WIDTH,
  DROIDS_HEADER_TABS_GAP,
  DROIDS_LIST_AGE_WIDTH,
  DROIDS_LIST_BRANCH_MAX_WIDTH,
  DROIDS_LIST_FOLDER_MIN_TERMINAL_WIDTH,
  DROIDS_LIST_FOLDER_SHARE,
  DROIDS_LIST_GLYPH_WIDTH,
  DROIDS_LIST_GUTTER_WIDTH,
  DROIDS_LIST_KIND_MAX_WIDTH,
  DROIDS_LIST_MACHINE_WIDTH,
  DROIDS_LIST_MIN_TITLE_WIDTH,
  DROIDS_LIST_SUBAGENT_INDENT,
  DROIDS_LIST_SUMMARY_GAP,
  DROIDS_LIST_SUMMARY_SEPARATOR,
  DROIDS_LIST_TABLE_CREDITS_WIDTH,
  DROIDS_LIST_TABLE_GAP,
  DROIDS_LIST_TABLE_MACHINE_WIDTH,
  DROIDS_LIST_TABLE_MIN_TITLE_WIDTH,
  DROIDS_LIST_TABLE_PULL_REQUEST_MIN_TITLE_WIDTH,
  DROIDS_LIST_TABLE_PULL_REQUEST_WIDTH,
  DROIDS_LIST_TEMPLATE_GROUP_PREFIX,
  DROIDS_MACHINE_GLYPH_SLOT,
  DROIDS_VIEW_BRANCH_PREFIX,
  DROIDS_VIEW_CREATE_ROWS,
  DROIDS_VIEW_HIDDEN_COMMANDS,
  DROIDS_VIEW_NERD_FONT_BRANCH_PREFIX,
  DROIDS_VIEW_PICKER_MIN_ROWS,
  DROIDS_VIEW_PICKER_ROWS,
  DROIDS_VIEW_REMOTE_TARGET_KEPT_COMMANDS,
  NO_UNSEEN_DROIDS,
} from '@/components/droids-view/constants';
import {
  ArchiveComputerEffect,
  DroidsListGrouping,
  DroidsListItemKind,
  DroidsListKeyActionKind,
  DroidsListLineKind,
  FolderPickerItemKind,
  MachineHeadingAction,
  MachinePickerCreateKind,
  MachinePickerRowKind,
  FolderPickerStatus,
  DroidsSearchStatus,
  DroidsWorktreeSupport,
} from '@/components/droids-view/enums';
import type {
  ArchiveDialogComputer,
  DroidsFooterHint,
  DroidsListActionHandlers,
  DroidsListColumnsShown,
  DroidsListColumnsWidest,
  DroidsListItem,
  DroidsListByMachineOptions,
  DroidsListItemOf,
  DroidsListSharedLocation,
  DroidsListTableColumns,
  DroidsListTablePullRequestHit,
  DroidsListKeyAction,
  DroidsListLine,
  DroidsListPaging,
  DroidsListState,
  DroidsSearch,
  DroidSubagentSummaryPart,
  DroidTarget,
  FilteredDroidSections,
  FolderPickerDialog,
  FolderPickerItem,
  MachinePickerEntry,
  NewDroidContext,
  NewDroidWorktree,
  PickerWindow,
  PickerWindowOptions,
  RemoteDroidLocation,
  ResolvedFolder,
  TargetSlashCommands,
} from '@/components/droids-view/types';
import { getEnv } from '@/environment';
import { getI18n } from '@/i18n';
import { KeyEventKind, NamedKey } from '@/keyboard/enums';
import { getKeyboardChords } from '@/keyboard/keyboardChords';
import { isChar, isKey, plainChar } from '@/keyboard/keyEventMatcher';
import type { KeyEvent } from '@/keyboard/types';
import {
  getReasoningEffortDisplayName,
  getTuiModelDisplayInfo,
} from '@/models/config';
import type { SessionSettingsStoreSnapshot } from '@/services/daemon/types';
import {
  DROIDS_VIEW_IDLE_DISPLAY_LIMIT,
  DROIDS_VIEW_SHOW_MORE_STEP,
} from '@/services/droids-view/constants';
import {
  buildDroidTree,
  compareDroidsByGroup,
  compareNewestDroids,
  countDroidGroups,
  getPausedMachines,
  getTemplateLaunchTemplateId,
  getUnreachableMachines,
  isActiveDroidGroup,
  isDroidBusy,
  isDroidInTurn,
  isTemplateLaunchMachineId,
} from '@/services/droids-view/droidState';
import {
  ArchivedComputerOutcome,
  DroidGroup,
  DroidOpenPhase,
  DroidPromptKind,
  DroidSource,
  DroidStartFailureKind,
  PreInitStatus,
} from '@/services/droids-view/enums';
import { isPreInitFor } from '@/services/droids-view/PreInitSession';
import type {
  ArchivedComputer,
  CatalogOlderState,
  Droid,
  DroidComparator,
  DroidGroupSection,
  DroidRank,
  DroidNode,
  DroidOpening,
  DroidPreview,
  DroidsExitImpact,
  PreInitState,
  PreInitTarget,
} from '@/services/droids-view/types';
import {
  MachineFolderKind,
  MachineKind,
  MachineState,
} from '@/services/machines/enums';
import type {
  MachineEntry,
  MachineModelDefaults,
} from '@/services/machines/types';
import {
  isByomDialPending,
  isMachineFailed,
  isTaskTemplateMachine,
} from '@/services/machines/utils';
import { getSettingsService } from '@/services/SettingsService';
import type { StatusLineRemoteSession } from '@/services/types';
import { displayWidth } from '@/utils/displayWidth';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import { renderTerminalLine, textSegment } from '@/utils/terminalSegments';
import { TerminalTruncationPosition } from '@/utils/terminalSegments/enums';

import type { DaemonSessionController } from '@factory/daemon-sdk';
import type {
  CustomCommandInfo,
  SkillInfo,
} from '@factory/droid-sdk-core/protocol/droid';
import type { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

export function safeDroidText(value: string): string {
  return sanitizeTerminalDisplayText(value, { stripSgr: true })
    .replace(/\s+/g, ' ')
    .trim();
}

/** A caught error's message, safe to show on one terminal line. */
export function safeErrorText(error: unknown): string {
  return safeDroidText(error instanceof Error ? error.message : String(error));
}

export function getDroidTitle(
  droid: Pick<Droid, 'title' | 'firstMessage'>
): string {
  return (
    safeDroidText(droid.title) ||
    safeDroidText(droid.firstMessage) ||
    getI18n().t('common:droidsView.untitled')
  );
}

/**
 * The folder a droid works in; for a worktree, its repository, since a
 * managed worktree's own folder name is an opaque id.
 */
export function getDroidFolder(droid: Pick<Droid, 'cwd' | 'worktree'>): string {
  const folder = droid.worktree
    ? (droid.worktree.repoRoot ?? droid.worktree.path)
    : droid.cwd;
  return safeDroidText(path.basename(folder) || folder);
}

/** The branch of a droid's worktree; undefined outside a worktree. */
export function getDroidBranch(
  droid: Pick<Droid, 'worktree'>
): string | undefined {
  if (!droid.worktree) return undefined;
  return safeDroidText(
    droid.worktree.branch ?? getI18n().t('common:droidsView.detachedHead')
  );
}

/** The worktree the next droid starts in, named as on Desktop. */
export function getNewDroidWorktreeLabel(
  worktree: NewDroidWorktree | undefined
): string {
  const t = getI18n().t;
  if (!worktree) return t('common:droidsView.worktreeChipOff');
  const label = t('common:droidsView.worktreeChipNew');
  return worktree.lifecycle === WorktreeLifecycle.Persistent
    ? t('common:droidsView.worktreeChipPersistent', { label })
    : label;
}

/** Why droids can't start in a new worktree of `folder` on `machine`. */
export function getWorktreeUnavailableMessage(
  support: DroidsWorktreeSupport.NotGit | DroidsWorktreeSupport.Unsupported,
  { machine, folder }: { machine: string; folder: string }
): string {
  const t = getI18n().t;
  return support === DroidsWorktreeSupport.NotGit
    ? t('common:droidsView.worktreeNotGit', { folder })
    : t('common:droidsView.worktreeUnsupported', { machine });
}

/**
 * Asks another machine whether droids can start in a new worktree of
 * `cwd` there, the way Desktop decides whether to offer one.
 */
export async function checkRemoteWorktree(
  controller: DaemonSessionController,
  cwd: string
): Promise<DroidsWorktreeSupport> {
  try {
    const { repoRoot } = await controller.listWorktreeSetupProfiles({ cwd });
    return repoRoot
      ? DroidsWorktreeSupport.Available
      : DroidsWorktreeSupport.NotGit;
  } catch (error) {
    if (DaemonClient.isUnsupportedMethodFailure(error)) {
      return DroidsWorktreeSupport.Unsupported;
    }
    throw error;
  }
}

/** Whether droids can start in a new worktree of `cwd` on this machine. */
export function getLocalWorktreeSupport(cwd: string): DroidsWorktreeSupport {
  return findGitRoot(cwd) === null
    ? DroidsWorktreeSupport.NotGit
    : DroidsWorktreeSupport.Available;
}

/** Whether `support` rules out starting droids in a new worktree. */
export function isWorktreeUnavailable(
  support: DroidsWorktreeSupport | undefined
): support is DroidsWorktreeSupport.NotGit | DroidsWorktreeSupport.Unsupported {
  return (
    support === DroidsWorktreeSupport.NotGit ||
    support === DroidsWorktreeSupport.Unsupported
  );
}

/**
 * A folder typed for another machine, taken from `cwd` when relative. That
 * machine may run a different OS than this one, so POSIX and Windows
 * absolute paths are both kept as typed.
 */
export function joinRemoteFolder(cwd: string, rawPath: string): string {
  if (
    rawPath.startsWith('~') ||
    path.posix.isAbsolute(rawPath) ||
    path.win32.isAbsolute(rawPath)
  ) {
    return rawPath;
  }
  return path.win32.isAbsolute(cwd) && !path.posix.isAbsolute(cwd)
    ? path.win32.join(cwd, rawPath)
    : path.posix.join(cwd, rawPath);
}

/**
 * The template a droid's machine was made from: a hidden computer created for
 * one template launch, or the launch still creating it. Undefined for listed
 * computers, even ones made from a template, since they have their own name,
 * and for a template computer this TUI runs on, which is this machine.
 */
export function getMachineTemplateId(
  machineId: string,
  machine: MachineEntry | undefined
): string | undefined {
  if (!machine) return getTemplateLaunchTemplateId(machineId);
  return machine.kind !== MachineKind.ThisMachine &&
    machine.computer?.isListed === false
    ? getComputerTemplateId(machine.computer)
    : undefined;
}

/**
 * The machine heading a droid on `machineId` is listed under: its machine,
 * or its template's for a template computer.
 */
function getMachineGroupId(
  machineId: string,
  machine: MachineEntry | undefined
): string {
  const templateId = getMachineTemplateId(machineId, machine);
  return templateId === undefined
    ? machineId
    : `${DROIDS_LIST_TEMPLATE_GROUP_PREFIX}${templateId}`;
}

function getTemplateName(
  templateId: string | undefined,
  templateNames: ReadonlyMap<string, string> | undefined
): string | undefined {
  const name =
    templateId === undefined ? undefined : templateNames?.get(templateId);
  return (name && safeDroidText(name)) || undefined;
}

/**
 * The name of the template a droid's machine was made from, once
 * `templateNames` has it. Undefined for a machine that is not a template
 * computer.
 */
export function getDroidTemplateName(
  machineId: string,
  machine: MachineEntry | undefined,
  templateNames: ReadonlyMap<string, string> | undefined
): string | undefined {
  return getTemplateName(
    getMachineTemplateId(machineId, machine),
    templateNames
  );
}

/**
 * A machine as the user knows it. A template computer goes by its template,
 * looked up in `templateNames` by id, because its own name is generated.
 */
export function getDroidMachineName(
  machineId: string,
  machine: MachineEntry | undefined,
  templateNames?: ReadonlyMap<string, string>
): string {
  const templateName = getDroidTemplateName(machineId, machine, templateNames);
  if (templateName) return templateName;
  if (!machine && isTemplateLaunchMachineId(machineId))
    return getI18n().t('common:droidsView.templateStarting');
  return safeDroidText(machine?.name ?? machineId);
}

/**
 * The muted note naming the daemon version a remote machine reported, shown
 * after its name. Undefined when no version is known, so the name stands alone.
 */
export function getMachineDaemonVersionLabel(
  daemonVersion: string | undefined
): string | undefined {
  const version = safeDroidText(daemonVersion ?? '')
    .trim()
    .replace(/^v/i, '')
    .trim();
  return version
    ? getI18n().t('common:droidsView.machineDaemonVersion', { version })
    : undefined;
}

/**
 * The width of a machine picker's version column, its leading space
 * included. The versions give way first: none while the column would leave
 * less than `trailingWidth` of the `room` the name column leaves.
 */
export function getPickerVersionColumnWidth({
  versionLabels,
  room,
  trailingWidth,
}: {
  versionLabels: readonly (string | undefined)[];
  room: number;
  /** The widest column after the version. */
  trailingWidth: number;
}): number {
  const versionWidth = Math.max(
    0,
    ...versionLabels.map((label) => displayWidth(label ?? ''))
  );
  return versionWidth > 0 && room - (1 + versionWidth) >= trailingWidth
    ? 1 + versionWidth
    : 0;
}

/** The question asked before stopping a droid or, `isSubagent`, one of its subagents. */
export function getStopConfirmMessage(
  title: string,
  isSubagent: boolean,
  machineName?: string
): string {
  const key = isSubagent ? 'stopSubagentConfirm' : 'stopConfirm';
  return machineName
    ? getI18n().t(`common:droidsView.${key}On`, { title, machine: machineName })
    : getI18n().t(`common:droidsView.${key}`, { title });
}

/** What archiving a droid on `machine` does to that computer. */
export function getArchiveComputerEffect(
  machine: MachineEntry | undefined
): ArchiveDialogComputer {
  if (machine?.state === MachineState.Deleted) {
    return { effect: ArchiveComputerEffect.ComputerDeleted };
  }
  if (isTaskTemplateMachine(machine)) {
    return {
      effect: ArchiveComputerEffect.DeletesComputer,
      name: safeDroidText(machine.name),
    };
  }
  return { effect: ArchiveComputerEffect.None };
}

/** An archive question `confirm`, naming what it does to the droid's computer. */
export function withArchiveComputerEffect(
  confirm: string,
  title: string,
  computer: ArchiveDialogComputer
): string {
  const t = getI18n().t;
  switch (computer.effect) {
    case ArchiveComputerEffect.None:
      return confirm;
    case ArchiveComputerEffect.ComputerDeleted:
      return t('common:droidsView.archiveDeletedComputerConfirm', { title });
    case ArchiveComputerEffect.DeletesComputer:
      return t('common:droidsView.archiveDeletesComputer', {
        confirm,
        computer: computer.name,
      });
    default:
      return assertNever(computer);
  }
}

/**
 * {@link getDroidMachineName} for a list cell, which holds "…" instead of a
 * template computer's generated name while its template's name may still load.
 */
export function getDroidMachineCellName(
  machineId: string,
  machine: MachineEntry | undefined,
  templateNames: ReadonlyMap<string, string> | undefined,
  templateNamesPending: boolean
): string {
  const templateId = getMachineTemplateId(machineId, machine);
  return templateNamesPending &&
    templateId !== undefined &&
    getTemplateName(templateId, templateNames) === undefined
    ? '…'
    : getDroidMachineName(machineId, machine, templateNames);
}

/**
 * A machine's own name, else {@link getDroidMachineName}. For copy about one
 * machine (force reboot, remote `/settings`): a template computer's
 * generated name tells it apart from the other computers of its template.
 */
export function getDroidComputerName(
  machineId: string,
  machine: MachineEntry | undefined,
  templateNames: ReadonlyMap<string, string> | undefined
): string {
  return machine?.name
    ? safeDroidText(machine.name)
    : getDroidMachineName(machineId, machine, templateNames);
}

/** Where an open droid on another machine works: its machine and its folder. */
export function getRemoteDroidLocation({
  machine,
  cwd,
  daemonVersion,
}: {
  machine: string;
  cwd: string | undefined;
  daemonVersion?: string;
}): RemoteDroidLocation {
  return {
    machine,
    ...(daemonVersion && { daemonVersion }),
    ...(cwd && { folder: getDroidFolder({ cwd, worktree: null }) }),
  };
}

/**
 * What the status line command is told of an open droid on another machine:
 * the main model, as a local session's stdin reports, with the routed pick's
 * effort while the footer shows a pick.
 */
export function getRemoteDroidStatusLine({
  sessionId,
  machine,
  cwd,
  model,
  reasoningEffort,
  routedReasoningEffort,
}: {
  sessionId: string;
  machine: MachineEntry | undefined;
  cwd: string | undefined;
  model: string;
  reasoningEffort: string | null;
  routedReasoningEffort: string | null;
}): Omit<StatusLineRemoteSession, 'tokenLimit'> {
  const computer = machine?.computer;
  return {
    sessionId,
    cwd: cwd ?? '',
    model: {
      id: model,
      display_name: getTuiModelDisplayInfo(model).displayName,
      reasoning_effort:
        (isRouterModel(model) ? routedReasoningEffort : null) ??
        reasoningEffort ??
        '',
    },
    ...(computer && { computer: { id: computer.id, name: computer.name } }),
  };
}

/**
 * A remote droid's location in `width` columns: the daemon version gives
 * way first, then the folder, then the machine name is cut. Empty when no
 * column is left.
 */
export function fitRemoteDroidLocation(
  { machine, folder, daemonVersion }: RemoteDroidLocation,
  width: number
): string {
  if (width < 1) return '';
  const version = getMachineDaemonVersionLabel(daemonVersion);
  const withFolder = (name: string) =>
    folder === undefined
      ? name
      : getI18n().t('common:droidsView.remoteLocation', {
          machine: name,
          folder,
        });
  for (const candidate of [
    ...(version ? [withFolder(`${machine} ${version}`)] : []),
    withFolder(machine),
    machine,
  ]) {
    if (displayWidth(candidate) <= width) return candidate;
  }
  return renderTerminalLine([textSegment(machine)], width);
}

/** The branch a remote droid works on (`null` for a detached HEAD). */
export function getRemoteDroidBranchLabel(branch: string | null): string {
  return branch === null
    ? getI18n().t('common:droidsView.detachedHead')
    : renderTerminalLine(
        [textSegment(safeDroidText(branch))],
        DROIDS_FOOTER_BRANCH_MAX_WIDTH
      );
}

/**
 * Whether `name` is a command of this TUI other than a skill, which a remote
 * droid's skill of the same name gives way to.
 */
export function isLocalNonSkillCommand(name: string): boolean {
  const command = commandRegistry.getCommand(name);
  return command !== undefined && command.source !== SlashCommandSource.Skill;
}

/**
 * Slash-menu entries for the skills a remote droid's machine can run. A skill
 * named like a local command is left out: commands win over skills.
 */
export function getRemoteSkillCommands(
  skills: readonly SkillInfo[],
  isLocalCommand: (name: string) => boolean
): SlashCommandPresentation[] {
  return skills
    .filter(
      (skill) =>
        skill.enabled !== false &&
        skill.userInvocable !== false &&
        !isLocalCommand(skill.name)
    )
    .map((skill) => ({
      name: skill.name,
      description: skill.description ?? '',
      menuGroup: getSkillSlashCommandMenuGroup(skill),
    }));
}

/**
 * Slash-menu entries for the custom commands of another machine, leaving out
 * those whose name a built-in command already takes.
 */
function getRemoteCustomCommands(
  commands: readonly CustomCommandInfo[],
  isBuiltinCommand: (name: string) => boolean
): SlashCommandPresentation[] {
  return commands
    .filter((command) => !isBuiltinCommand(command.name))
    .map((command) => ({
      name: command.name,
      description: getCustomCommandDescription(command),
      menuGroup: SlashCommandMenuGroup.CustomCommands,
    }));
}

const REMOTE_TARGET_HIDDEN_COMMANDS: readonly string[] = [
  ...DROIDS_VIEW_HIDDEN_COMMANDS,
  ...REMOTE_DROID_HIDDEN_COMMANDS.filter(
    (name) =>
      !DROIDS_VIEW_HIDDEN_COMMANDS.includes(name) &&
      !DROIDS_VIEW_REMOTE_TARGET_KEPT_COMMANDS.includes(name)
  ),
];

/** What the composer neither suggests nor runs for a new droid on its target. */
export function getNewDroidHiddenCommands(
  context: Pick<NewDroidContext, 'machineId' | 'template'>
): readonly string[] {
  return !context.template && context.machineId === LOCAL_MACHINE_ID
    ? DROIDS_VIEW_HIDDEN_COMMANDS
    : REMOTE_TARGET_HIDDEN_COMMANDS;
}

/**
 * The machine and folder whose session the composer reads skills, commands
 * and files through. Undefined on this machine, whose own catalog applies,
 * and for a template computer, which has no folder until it starts. A
 * worktree target still gets one, for the menu, though its droid starts in
 * a session of its own.
 */
export function getPreInitTarget(
  context: Pick<NewDroidContext, 'machineId' | 'cwd' | 'template'> | undefined
): PreInitTarget | undefined {
  if (!context || context.template) return undefined;
  if (context.machineId === LOCAL_MACHINE_ID) return undefined;
  return { machineId: context.machineId, cwd: context.cwd };
}

/**
 * The skills and custom commands the composer suggests for a new droid on
 * another machine, read through the session started there for it. This
 * machine's don't apply there, so none show until that machine lists its
 * own, and a template computer lists them only once it starts. Undefined
 * for this machine, whose own catalog applies.
 */
export function getTargetSlashCommands(
  context: Pick<NewDroidContext, 'machineId' | 'cwd' | 'template'>,
  state: PreInitState,
  machineName: string,
  isBuiltinCommand: (name: string) => boolean
): TargetSlashCommands | undefined {
  const t = getI18n().t;
  if (context.template) {
    return {
      skills: [],
      customCommands: [],
      notice: t('common:droidsView.templateCommandsLater'),
    };
  }
  const preInitTarget = getPreInitTarget(context);
  if (!preInitTarget) return undefined;
  const forTarget = isPreInitFor(state, preInitTarget);
  if (forTarget && state.status === PreInitStatus.Ready) {
    const resolved = resolveSlashCommandSourceLayers(
      [
        {
          source: SlashCommandSource.Custom,
          commands: getRemoteCustomCommands(state.commands, isBuiltinCommand),
        },
        {
          source: SlashCommandSource.Skill,
          commands: getRemoteSkillCommands(state.skills, isBuiltinCommand),
        },
      ],
      (command) => command.name
    );
    const fromSource = (source: SlashCommandSource) =>
      resolved
        .filter((registration) => registration.source === source)
        .map(({ command }) => command);
    return {
      skills: fromSource(SlashCommandSource.Skill),
      customCommands: fromSource(SlashCommandSource.Custom),
    };
  }
  const machine = safeDroidText(machineName);
  return {
    skills: [],
    customCommands: [],
    notice:
      forTarget && state.status === PreInitStatus.Failed
        ? t('common:droidsView.targetCommandsFailed', { machine })
        : t('common:droidsView.targetCommandsLoading', { machine }),
  };
}

function getDroidsGroupHeadingId(group: DroidGroup): string {
  return `group:${group}`;
}

export function getDroidsGroupLabel(group: DroidGroup): string {
  const t = getI18n().t;
  switch (group) {
    case DroidGroup.NeedsAttention:
      return t('common:droidsView.groupNeedsAttention');
    case DroidGroup.Working:
      return t('common:droidsView.groupWorking');
    case DroidGroup.Ready:
      return t('common:droidsView.groupReady');
    case DroidGroup.Unavailable:
      return t('common:droidsView.groupUnavailable');
    case DroidGroup.Archived:
      return t('common:droidsView.groupArchived');
    default:
      return assertNever(group);
  }
}

/** A Missions 2.0 mission's lead, or a top-level session leading agents. */
export function isMissionLeadNode(node: DroidNode): boolean {
  return isMissionV2Lead(node.droid.mission);
}

/**
 * A droid with subagents, or a mission's lead, whose agents list under it
 * once expanding it holds the mission.
 */
function isExpandable(node: DroidNode): boolean {
  return node.children.length > 0 || isMissionLeadNode(node);
}

/**
 * A subagent's type beside its title, named as the chat's Task badge names
 * it, or a mission lead's or agent's role.
 */
export function getDroidKind(
  droid: Pick<Droid, 'subagentType' | 'mission'>
): string {
  if (droid.subagentType) {
    return safeDroidText(formatSubagentTypeForTitle(droid.subagentType));
  }
  switch (droid.mission?.kind) {
    case MissionV2SessionKind.Orchestrator:
      return getI18n().t('common:droidsView.missionLeadKind');
    case MissionV2SessionKind.Agent:
      return getI18n().t('common:droidsView.missionAgentKind');
    default:
      return '';
  }
}

/**
 * Whether the machine, folder or branch a droid's row shows contains the
 * lowercased `needle`, or its session id starts with it.
 */
function matchesDroidPlace(
  { droid }: DroidNode,
  needle: string,
  machines: ReadonlyMap<string, MachineEntry>,
  templateNames?: ReadonlyMap<string, string>
): boolean {
  return (
    droid.sessionId.startsWith(needle) ||
    [
      getDroidMachineName(
        droid.machineId,
        machines.get(droid.machineId),
        templateNames
      ),
      getDroidFolder(droid),
      getDroidBranch(droid) ?? '',
    ].some((text) => text.toLowerCase().includes(needle))
  );
}

/**
 * The top-level droids that match the query, or have a subagent below them
 * that does: their title, latest message, prompt, machine, folder or branch
 * contains it, ignoring case, or their session id starts with it. Groups
 * left without droids go. `expanded` holds every droid with a match below
 * it, so expanding them shows each match, and `matched` every droid that
 * matches itself.
 */
export function filterDroidSections(
  sections: readonly DroidGroupSection[],
  query: string,
  machines: ReadonlyMap<string, MachineEntry>,
  templateNames?: ReadonlyMap<string, string>
): FilteredDroidSections {
  const needle = query.trim().toLowerCase();
  const expanded = new Set<string>();
  const matched = new Set<string>();
  if (!needle) return { sections: [...sections], expanded, matched };
  // A prompt raised below a droid is the subagent's own match, not its.
  const matches = (node: DroidNode) =>
    [
      getDroidTitle(node.droid),
      node.droid.preview.text,
      node.promptFrom === null ? (node.prompt?.text ?? '') : '',
    ].some((text) => text.toLowerCase().includes(needle)) ||
    matchesDroidPlace(node, needle, machines, templateNames);
  const keeps = (node: DroidNode): boolean => {
    // Every child is visited, so each droid with a match below it expands.
    const below = node.children.filter(keeps).length > 0;
    if (below) expanded.add(node.droid.sessionId);
    const itself = matches(node);
    if (itself) matched.add(node.droid.sessionId);
    return below || itself;
  };
  return {
    sections: sections
      .map((section) => ({ ...section, nodes: section.nodes.filter(keeps) }))
      .filter((section) => section.nodes.length > 0),
    expanded,
    matched,
  };
}

const SEARCH_OLDER_ITEM_ID = 'search-older';

/**
 * The rows a filter's search of older droids adds under the list: the
 * matches not in `hiddenIds`, such as those the list holds, newest first,
 * with the latest messages read in `previews`, then a row while it
 * searches, after it failed, or while more matches remain.
 */
export function buildDroidsSearchItems(
  search: DroidsSearch,
  hiddenIds: ReadonlySet<string>,
  machines: readonly MachineEntry[],
  previews: ReadonlyMap<string, DroidPreview>
): DroidsListItem[] {
  const { status } = search;
  if (status === DroidsSearchStatus.Idle) return [];
  const nodes = buildDroidTree(
    search.droids.flatMap((droid) => {
      if (hiddenIds.has(droid.sessionId)) return [];
      const preview = previews.get(droid.sessionId);
      return [preview ? { ...droid, preview } : droid];
    }),
    getUnreachableMachines(machines),
    getPausedMachines(machines)
  ).sort(compareNewestDroids);
  const items: DroidsListItem[] = nodes.map((node) => ({
    kind: DroidsListItemKind.Droid,
    id: node.droid.sessionId,
    node,
    depth: 0,
    parent: null,
    kindWidth: 0,
    expanded: false,
    olderMatch: true,
  }));
  if (status !== DroidsSearchStatus.Done || search.cursors) {
    items.push({
      kind: DroidsListItemKind.SearchOlder,
      id: SEARCH_OLDER_ITEM_ID,
      status,
    });
  }
  return items;
}

/** Appends `node`'s row, then its subagents' rows while it is expanded. */
export function pushDroidItems(
  items: DroidsListItem[],
  node: DroidNode,
  depth: number,
  parent: Droid | null,
  kindWidth: number,
  expandedDroids: ReadonlySet<string>
): void {
  const expanded =
    isExpandable(node) && expandedDroids.has(node.droid.sessionId);
  items.push({
    kind: DroidsListItemKind.Droid,
    id: node.droid.sessionId,
    node,
    depth,
    parent,
    kindWidth,
    expanded,
  });
  if (!expanded) return;
  // Sized per parent: another tree's types never pad these subagents.
  const childKindWidth = Math.min(
    node.children.reduce(
      (widest, child) =>
        Math.max(widest, displayWidth(getDroidKind(child.droid))),
      0
    ),
    DROIDS_LIST_KIND_MAX_WIDTH
  );
  for (const child of node.children) {
    pushDroidItems(
      items,
      child,
      depth + 1,
      node.droid,
      childKindWidth,
      expandedDroids
    );
  }
}

function getMachineHeadingId(machineId: string): string {
  return `machine:${machineId}`;
}

const LOAD_OLDER_ITEM_ID = 'load-older';

/** Idle droids a group or machine lists, its heading id being `scope`. */
function getIdleDisplayLimit(paging: DroidsListPaging, scope: string): number {
  if (paging.filtered) return Number.POSITIVE_INFINITY;
  return DROIDS_VIEW_IDLE_DISPLAY_LIMIT + (paging.revealed.get(scope) ?? 0);
}

/** A group's or machine's top-level droids, ranked. */
interface RankedNodes {
  /**
   * Droids that wait on the user, then those that work, then new idle ones,
   * then the other idle ones, each in the order given.
   */
  nodes: readonly DroidNode[];
  /** How many droids work, wait or are new; the idle limit never hides them. */
  kept: number;
}

function rankNodes(
  nodes: readonly DroidNode[],
  unseen: ReadonlySet<string>
): RankedNodes {
  const waiting: DroidNode[] = [];
  const working: DroidNode[] = [];
  const fresh: DroidNode[] = [];
  const rest: DroidNode[] = [];
  for (const node of nodes) {
    if (node.group === DroidGroup.NeedsAttention) waiting.push(node);
    else if (node.group === DroidGroup.Working) working.push(node);
    else if (unseen.has(node.droid.sessionId)) fresh.push(node);
    else rest.push(node);
  }
  return {
    nodes: [...waiting, ...working, ...fresh, ...rest],
    kept: waiting.length + working.length + fresh.length,
  };
}

/** How many of `nodes` are active since they were last on screen. */
function countUnseen(
  nodes: readonly DroidNode[],
  unseen: ReadonlySet<string>
): number {
  return nodes.filter((node) => unseen.has(node.droid.sessionId)).length;
}

/** How many droids are listed with up to `idleLimit` idle ones that aren't new. */
function getCappedCount(
  { nodes, kept }: RankedNodes,
  idleLimit: number
): number {
  return kept + Math.min(nodes.length - kept, idleLimit);
}

interface CappedNodesOptions {
  /** The heading id of the group or machine. */
  scope: string;
  shown: number;
  pinned?: DroidNode;
  expandedDroids: ReadonlySet<string>;
}

/**
 * Lists the first `shown` of `nodes`, plus `pinned`. The rest go behind a
 * "Show more" row for `scope`.
 * Returns whether any were held back.
 */
function pushCappedNodes(
  items: DroidsListItem[],
  { nodes }: RankedNodes,
  { scope, shown, pinned, expandedDroids }: CappedNodesOptions
): boolean {
  const hidden: DroidNode[] = [];
  nodes.forEach((node, rank) => {
    if (rank < shown || node === pinned) {
      pushDroidItems(items, node, 0, null, 0, expandedDroids);
    } else {
      hidden.push(node);
    }
  });
  const first = hidden[0];
  if (!first) return false;
  const step = Math.min(hidden.length, DROIDS_VIEW_SHOW_MORE_STEP);
  const pinnedRank = pinned ? nodes.indexOf(pinned) : -1;
  // Revealing raises `shown`, so it also steps over a pinned droid among the
  // next ones.
  const stepsOverPinned = pinnedRank >= shown && pinnedRank < shown + step;
  items.push({
    kind: DroidsListItemKind.ShowMore,
    id: `more:${scope}`,
    scope,
    hidden: hidden.length,
    count: step + (stepsOverPinned ? 1 : 0),
    firstHiddenId: first.droid.sessionId,
  });
  return true;
}

/** The last error under a failed or unavailable machine's heading. */
export function getMachineHeadingError(
  machine: MachineEntry | undefined
): string | undefined {
  if (!machine?.error) return undefined;
  if (!isMachineFailed(machine) && machine.state !== MachineState.Unavailable) {
    return undefined;
  }
  return safeDroidText(machine.error.message) || undefined;
}

/**
 * One entry per terminal row. A top-level droid has a preview line; a
 * subagent has one only while it is focused or waits on the user. A blank
 * line separates headings and top-level droids, so each droid's subagents
 * stay with it. Never right under a heading or the error line a machine
 * heading carries. `dense` keeps only the blank lines above headings.
 */
export function buildDroidsListLines(
  items: readonly DroidsListItem[],
  focusedIndex = -1,
  { dense = false }: { dense?: boolean } = {}
): DroidsListLine[] {
  const lines: DroidsListLine[] = [];
  let afterHeading = false;
  let inOlderMatches = false;
  items.forEach((item, itemIndex) => {
    if (item.kind === DroidsListItemKind.Droid && item.olderMatch) {
      if (!inOlderMatches) {
        if (lines.length > 0) {
          lines.push({ kind: DroidsListLineKind.Gap, key: `gap:${item.id}` });
        }
        lines.push({
          kind: DroidsListLineKind.MatchesHeading,
          key: `matches:${item.id}`,
          itemIndex,
        });
        inOlderMatches = true;
      } else {
        lines.push({ kind: DroidsListLineKind.Gap, key: `gap:${item.id}` });
      }
      lines.push({ kind: DroidsListLineKind.Droid, key: item.id, itemIndex });
      lines.push({
        kind: DroidsListLineKind.Preview,
        key: `preview:${item.id}`,
        itemIndex,
      });
      return;
    }
    if (
      item.kind === DroidsListItemKind.ShowMore ||
      item.kind === DroidsListItemKind.LoadOlder ||
      item.kind === DroidsListItemKind.SearchOlder
    ) {
      // A heading listing no droids keeps its "Show more" row under it.
      const underHeading =
        afterHeading && item.kind === DroidsListItemKind.ShowMore;
      if (lines.length > 0 && !underHeading) {
        lines.push({ kind: DroidsListLineKind.Gap, key: `gap:${item.id}` });
      }
      lines.push({ kind: DroidsListLineKind.More, key: item.id, itemIndex });
      afterHeading = false;
      return;
    }
    if (item.kind !== DroidsListItemKind.Droid) {
      if (lines.length > 0) {
        lines.push({ kind: DroidsListLineKind.Gap, key: `gap:${item.id}` });
      }
      lines.push({ kind: DroidsListLineKind.Heading, key: item.id, itemIndex });
      if (
        item.kind === DroidsListItemKind.MachineHeading &&
        getMachineHeadingError(item.machine)
      ) {
        lines.push({
          kind: DroidsListLineKind.Preview,
          key: `preview:${item.id}`,
          itemIndex,
        });
      }
      afterHeading = true;
      return;
    }
    if (item.depth === 0 && lines.length > 0 && !afterHeading) {
      lines.push({ kind: DroidsListLineKind.Gap, key: `gap:${item.id}` });
    }
    afterHeading = false;
    lines.push({ kind: DroidsListLineKind.Droid, key: item.id, itemIndex });
    if (
      item.depth === 0 ||
      itemIndex === focusedIndex ||
      item.node.group === DroidGroup.NeedsAttention
    ) {
      lines.push({
        kind: DroidsListLineKind.Preview,
        key: `preview:${item.id}`,
        itemIndex,
      });
    }
  });
  return dense
    ? lines.filter(
        (line, index) =>
          line.kind !== DroidsListLineKind.Gap ||
          lines[index + 1]?.kind === DroidsListLineKind.Heading
      )
    : lines;
}

type MachineHeadingItem = DroidsListItemOf<DroidsListItemKind.MachineHeading>;

interface MachineSection {
  heading: MachineHeadingItem;
  droids: RankedNodes;
  /** Droids listed with nothing revealed, whatever the rows. */
  full: number;
  /** The selected droid's top-level droid, listed even when held back. */
  pinned: DroidNode | undefined;
}

/**
 * Pushes a machine's heading and, unless it is folded, its first `shown`
 * droids as {@link pushCappedNodes} does. Its pinned droid is listed only
 * while the machine holds droids back to fit.
 */
function pushMachineSection(
  items: DroidsListItem[],
  { heading, droids, full, pinned }: MachineSection,
  {
    shown,
    fitted,
    expandedDroids,
  }: { shown: number; fitted: number; expandedDroids: ReadonlySet<string> }
): boolean {
  items.push(heading);
  if (heading.collapsed) return false;
  return pushCappedNodes(items, droids, {
    scope: heading.id,
    shown,
    pinned: fitted < full ? pinned : undefined,
    expandedDroids,
  });
}

/**
 * How many droids each machine lists for its heading and every heading
 * below it to fit in `rows`, as {@link buildDroidsListLines} lays them out.
 * Droids are held back one at a time from the machine listing the most idle
 * droids, and once none are left, the most droids, so droids that work or
 * wait go last. A machine may list none.
 */
function fitMachineSections(
  sections: readonly MachineSection[],
  rows: number,
  expandedDroids: ReadonlySet<string>
): number[] {
  const measure = (section: MachineSection, shown: number): number => {
    const items: DroidsListItem[] = [];
    pushMachineSection(items, section, {
      shown,
      fitted: shown,
      expandedDroids,
    });
    return buildDroidsListLines(items).length;
  };
  const fits = sections.map((section) => ({
    section,
    shown: section.full,
    rows: measure(section, section.full),
  }));
  // A blank line separates each heading from the machine above it.
  let total = fits.reduce((sum, fit) => sum + fit.rows, fits.length - 1);
  for (const keepActive of [true, false]) {
    while (total > rows) {
      let pick: (typeof fits)[number] | undefined;
      let pickSpare = 0;
      for (const fit of fits) {
        const spare = fit.shown - (keepActive ? fit.section.droids.kept : 0);
        // Ties hold back from the lower machine, keeping the top of the list.
        if (spare > 0 && spare >= pickSpare) {
          pick = fit;
          pickSpare = spare;
        }
      }
      if (!pick) break;
      pick.shown -= 1;
      const next = measure(pick.section, pick.shown);
      total += next - pick.rows;
      pick.rows = next;
    }
  }
  return fits.map((fit) => fit.shown);
}

function pushLoadOlder(
  items: DroidsListItem[],
  older: CatalogOlderState
): void {
  items.push({
    kind: DroidsListItemKind.LoadOlder,
    id: LOAD_OLDER_ITEM_ID,
    older,
  });
}

const NO_PAGING: DroidsListPaging = { revealed: new Map(), older: undefined };

function findPath(
  nodes: readonly DroidNode[],
  sessionId: string,
  ancestors: string[]
): string[] | undefined {
  for (const node of nodes) {
    if (node.droid.sessionId === sessionId) return ancestors;
    const found = findPath(node.children, sessionId, [
      ...ancestors,
      node.droid.sessionId,
    ]);
    if (found) return found;
  }
  return undefined;
}

/** The top-level droid among `nodes` that is `sessionId` or runs it. */
function findRootNode(
  nodes: readonly DroidNode[],
  sessionId: string | undefined
): DroidNode | undefined {
  if (sessionId === undefined) return undefined;
  return nodes.find((node) => findPath([node], sessionId, []) !== undefined);
}

/** The top-level droid listed in `sections` that is `sessionId` or runs it. */
export function findListedRoot(
  sections: readonly DroidGroupSection[],
  sessionId: string
): DroidNode | undefined {
  for (const section of sections) {
    const root = findRootNode(section.nodes, sessionId);
    if (root) return root;
  }
  return undefined;
}

/**
 * Whether the Droids view opens with Idle folded: it lists no unseen droid
 * (every one in `unseenIds` is idle), nor the droid the user came from.
 */
export function foldsIdleGroup(
  sections: readonly DroidGroupSection[],
  unseenIds: ReadonlySet<string>,
  fromSessionId: string | null
): boolean {
  return (
    unseenIds.size === 0 &&
    (fromSessionId === null ||
      findListedRoot(sections, fromSessionId)?.group !== DroidGroup.Ready)
  );
}

/**
 * How many idle droids each grouping must reveal for `sessionId`'s
 * top-level droid to be listed, by group or machine heading id. Droids of
 * one template share their template's heading. `compare` orders a
 * machine's idle droids as its heading lists them.
 */
export function getRevealedForDroid(
  sections: readonly DroidGroupSection[],
  machinesById: ReadonlyMap<string, MachineEntry>,
  sessionId: string,
  compare: DroidComparator = compareNewestDroids
): Map<string, number> {
  const groupOf = (machineId: string) =>
    getMachineGroupId(machineId, machinesById.get(machineId));
  const revealed = new Map<string, number>();
  for (const section of sections) {
    const ancestors = findPath(section.nodes, sessionId, []);
    if (!ancestors) continue;
    const rootId = ancestors[0] ?? sessionId;
    const index = section.nodes.findIndex(
      (node) => node.droid.sessionId === rootId
    );
    const root = section.nodes[index];
    if (!root || isActiveDroidGroup(section.group)) return revealed;
    const statusExtra = index + 1 - DROIDS_VIEW_IDLE_DISPLAY_LIMIT;
    if (statusExtra > 0) {
      revealed.set(getDroidsGroupHeadingId(section.group), statusExtra);
    }
    const machineGroup = groupOf(root.droid.machineId);
    const idleOnMachine = sections
      .filter((candidate) => !isActiveDroidGroup(candidate.group))
      .flatMap((candidate) => candidate.nodes)
      .filter((node) => groupOf(node.droid.machineId) === machineGroup)
      .sort(compare);
    const machineExtra =
      idleOnMachine.indexOf(root) + 1 - DROIDS_VIEW_IDLE_DISPLAY_LIMIT;
    if (machineExtra > 0) {
      revealed.set(getMachineHeadingId(machineGroup), machineExtra);
    }
    return revealed;
  }
  return revealed;
}

export function createDroidsListState(): DroidsListState {
  return {
    selectedId: undefined,
    grouping: DroidsListGrouping.Status,
    collapsedGroups: new Set(),
    collapsedMachines: new Set(),
    expandedDroids: new Set(),
    revealed: new Map(),
  };
}

/** `set` with `key` in or out of it; `set` itself when nothing changes. */
function withSetMember<T>(
  set: ReadonlySet<T>,
  key: T,
  present: boolean
): ReadonlySet<T> {
  if (set.has(key) === present) return set;
  const next = new Set(set);
  if (present) next.add(key);
  else next.delete(key);
  return next;
}

export function withGroupCollapsed<S extends DroidsListState>(
  state: S,
  group: DroidGroup,
  collapsed: boolean
): S {
  const collapsedGroups = withSetMember(
    state.collapsedGroups,
    group,
    collapsed
  );
  return collapsedGroups === state.collapsedGroups
    ? state
    : { ...state, collapsedGroups };
}

function withMachineCollapsed<S extends DroidsListState>(
  state: S,
  machineId: string,
  collapsed: boolean
): S {
  const collapsedMachines = withSetMember(
    state.collapsedMachines,
    machineId,
    collapsed
  );
  return collapsedMachines === state.collapsedMachines
    ? state
    : { ...state, collapsedMachines };
}

export function withDroidExpanded<S extends DroidsListState>(
  state: S,
  sessionId: string,
  expanded: boolean
): S {
  const expandedDroids = withSetMember(
    state.expandedDroids,
    sessionId,
    expanded
  );
  return expandedDroids === state.expandedDroids
    ? state
    : { ...state, expandedDroids };
}

/** Reveals enough idle droids in the other grouping to keep the selection listed. */
export function withGroupingToggled<S extends DroidsListState>(
  state: S,
  sections: readonly DroidGroupSection[],
  machinesById: ReadonlyMap<string, MachineEntry>,
  compare: DroidComparator = compareNewestDroids
): S {
  const revealed = new Map(state.revealed);
  const needed = state.selectedId
    ? getRevealedForDroid(sections, machinesById, state.selectedId, compare)
    : new Map<string, number>();
  for (const [scope, count] of needed) {
    revealed.set(scope, Math.max(revealed.get(scope) ?? 0, count));
  }
  return {
    ...state,
    grouping:
      state.grouping === DroidsListGrouping.Machine
        ? DroidsListGrouping.Status
        : DroidsListGrouping.Machine,
    revealed,
  };
}

/**
 * Clearing a filter keeps a droid picked under it only while the compact
 * list shows it in both groupings. Any other pick, such as a droid held back
 * behind Show more, an older session or a search row, goes back to the
 * selection from before the filter, so the list doesn't open up to keep it.
 */
export function withFilterCleared<S extends DroidsListState>(
  state: S,
  preFilterSelectedId: string | undefined,
  sections: readonly DroidGroupSection[],
  machinesById: ReadonlyMap<string, MachineEntry>,
  compare: DroidComparator = compareNewestDroids
): S {
  const { selectedId } = state;
  if (selectedId === undefined || selectedId === preFilterSelectedId) {
    return state;
  }
  const heldBack =
    findListedRoot(sections, selectedId) === undefined ||
    [...getRevealedForDroid(sections, machinesById, selectedId, compare)].some(
      ([scope, count]) => count > (state.revealed.get(scope) ?? 0)
    );
  return heldBack ? { ...state, selectedId: preFilterSelectedId } : state;
}

/** Lists `count` more idle droids of a group or machine and selects the first. */
function withMoreRevealed<S extends DroidsListState>(
  state: S,
  scope: string,
  count: number,
  firstHiddenId: string
): S {
  return {
    ...state,
    selectedId: firstHiddenId,
    revealed: new Map(state.revealed).set(
      scope,
      (state.revealed.get(scope) ?? 0) + count
    ),
  };
}

/**
 * Machines new droids can be pointed at. Unlisted computers, such as template
 * computers, are left out unless this TUI runs on one, and deleted computers
 * always are.
 */
export function isTargetMachine(machine: MachineEntry): boolean {
  return (
    machine.kind === MachineKind.ThisMachine ||
    (machine.computer?.isListed !== false &&
      machine.state !== MachineState.Deleted)
  );
}

/**
 * Machines new droids can be pointed at on another computer. `isTargetMachine`
 * deliberately includes this machine, so the two call sites that offer only
 * remote targets share this sibling instead of restating the exclusion.
 */
export function isOtherTargetMachine(machine: MachineEntry): boolean {
  return machine.kind !== MachineKind.ThisMachine && isTargetMachine(machine);
}

/**
 * Whether the view shows a machine: a target, or an unlisted computer while
 * droids run on it.
 */
export function isShownMachine(
  machine: MachineEntry,
  droidMachineIds: Pick<ReadonlySet<string>, 'has'>
): boolean {
  return isTargetMachine(machine) || droidMachineIds.has(machine.id);
}

/** Whether a machine shows as up: this one, connected, or reported running. */
export function isMachineLive(machine: MachineEntry): boolean {
  return (
    machine.kind === MachineKind.ThisMachine ||
    machine.state === MachineState.Connected ||
    machine.state === MachineState.Running
  );
}

/** Machines a new droid can be started on; the others show why they can't. */
export function isMachineStartable(machine: MachineEntry): boolean {
  switch (machine.state) {
    case MachineState.Checking:
    case MachineState.Connecting:
    case MachineState.Reconnecting:
    case MachineState.Waking:
    case MachineState.Connected:
    case MachineState.Running:
    case MachineState.Paused:
      return true;
    case MachineState.Offline:
    case MachineState.Provisioning:
    case MachineState.Unavailable:
    case MachineState.Deleted:
      return false;
    default:
      return assertNever(machine.state);
  }
}

interface MachineHeadingEntry {
  machineId: string;
  machine: MachineEntry | undefined;
  templateId: string | undefined;
}

/**
 * This machine first, then machines with droids, most recently active
 * first, then the rest, those that can start droids first. Headings in
 * `headingOrder` keep that order whatever their droids or state; new
 * headings with droids follow the last of them with droids, and new idle
 * ones go last.
 */
function orderMachineHeadings(
  headings: readonly MachineHeadingEntry[],
  nodesByMachine: ReadonlyMap<string, readonly DroidNode[]>,
  headingOrder: readonly string[]
): { headings: MachineHeadingEntry[]; headingOrder: string[] } {
  const byId = new Map(headings.map((heading) => [heading.machineId, heading]));
  const local = byId.get(LOCAL_MACHINE_ID);
  const kept = headingOrder.flatMap((machineId) => {
    const heading = byId.get(machineId);
    return heading && machineId !== LOCAL_MACHINE_ID ? [heading] : [];
  });
  const keptIds = new Set(kept.map((heading) => heading.machineId));
  const rest = headings.filter(
    (heading) =>
      heading.machineId !== LOCAL_MACHINE_ID && !keptIds.has(heading.machineId)
  );
  const cannotStart = (heading: MachineHeadingEntry): number =>
    heading.machine && !isMachineStartable(heading.machine) ? 1 : 0;
  const newest = (heading: MachineHeadingEntry): number =>
    Math.max(
      ...(nodesByMachine.get(heading.machineId) ?? []).map(
        (node) => node.droid.lastActivityAt
      )
    );
  // Both sorts are stable, so ties keep the inventory's alphabetical order.
  const gained = rest
    .filter((heading) => nodesByMachine.has(heading.machineId))
    .sort((left, right) => newest(right) - newest(left));
  const idle = rest
    .filter((heading) => !nodesByMachine.has(heading.machineId))
    .sort((left, right) => cannotStart(left) - cannotStart(right));
  const split =
    kept.findLastIndex((heading) => nodesByMachine.has(heading.machineId)) + 1;
  const order = [
    ...kept.slice(0, split),
    ...gained,
    ...kept.slice(split),
    ...idle,
  ];
  return {
    headings: [...(local ? [local] : []), ...order],
    headingOrder: order.map((heading) => heading.machineId),
  };
}

/**
 * The lines ↑ and ↓ stop on when grouped by machine: this machine's
 * heading, then machines with droids, most recently active first, then the
 * rest, those that can start droids first. Passing back the `headingOrder`
 * it returned keeps every heading where it was, so headings don't move
 * under the cursor; new headings join around them.
 * Each heading lists, unless folded, the droids that wait on the user, then
 * those that work, then new idle ones, then its newest
 * {@link DROIDS_VIEW_IDLE_DISPLAY_LIMIT} other idle droids plus those
 * revealed, each in `compare` order, newest first by default, then a
 * "Show more" row for the rest. Once no machine holds
 * droids back, a "Load older droids" row ends the list while older droids
 * remain. An unlisted machine gets a heading only while it has droids.
 * Template computers each run one droid, so their droids share one heading
 * per template instead, as the desktop sidebar groups them.
 * Given the `rows` the list has, every heading keeps a row when the droids
 * don't all fit: each machine holds back the droids that don't, idle ones
 * first, behind its "Show more" row, and lists those revealed on top. The
 * `selectedId` droid stays listed.
 */
export function buildDroidsListItemsByMachine(
  sections: readonly DroidGroupSection[],
  machines: readonly MachineEntry[],
  collapsedMachines: ReadonlySet<string>,
  expandedDroids: ReadonlySet<string>,
  {
    paging = NO_PAGING,
    headingOrder = [],
    compare = compareNewestDroids,
    rows,
    selectedId,
  }: DroidsListByMachineOptions = {}
): { items: DroidsListItem[]; headingOrder: string[] } {
  const machinesById = new Map(
    machines.map((machine) => [machine.id, machine])
  );
  const templateByGroup = new Map<string, string>();
  const getGroupId = (machineId: string): string => {
    const machine = machinesById.get(machineId);
    const groupId = getMachineGroupId(machineId, machine);
    const templateId = getMachineTemplateId(machineId, machine);
    if (templateId !== undefined) templateByGroup.set(groupId, templateId);
    return groupId;
  };
  const nodesByMachine = new Map<string, DroidNode[]>();
  for (const section of sections) {
    for (const node of section.nodes) {
      const groupId = getGroupId(node.droid.machineId);
      const nodes = nodesByMachine.get(groupId);
      if (nodes) nodes.push(node);
      else nodesByMachine.set(groupId, [node]);
    }
  }
  const listed = new Set(machines.map((machine) => machine.id));
  const ordered = orderMachineHeadings(
    [
      ...machines
        .filter(
          (machine) =>
            getMachineTemplateId(machine.id, machine) === undefined &&
            (paging.filtered
              ? nodesByMachine.has(machine.id)
              : isShownMachine(machine, nodesByMachine))
        )
        .map((machine) => ({
          machineId: machine.id,
          machine,
          templateId: undefined,
        })),
      ...[...nodesByMachine.keys()]
        .filter((machineId) => !listed.has(machineId))
        .map((machineId) => ({
          machineId,
          machine: undefined,
          templateId: templateByGroup.get(machineId),
        })),
    ],
    nodesByMachine,
    headingOrder
  );
  const unseen = paging.unseen ?? NO_UNSEEN_DROIDS;
  const machineSections = ordered.headings.map(
    ({ machineId, machine, templateId }): MachineSection => {
      const nodes = (nodesByMachine.get(machineId) ?? []).sort(compare);
      const collapsed = !paging.filtered && collapsedMachines.has(machineId);
      const droids = rankNodes(nodes, unseen);
      return {
        heading: {
          kind: DroidsListItemKind.MachineHeading,
          id: getMachineHeadingId(machineId),
          machineId,
          machine,
          templateId,
          nodes: droids.nodes,
          unseen: countUnseen(nodes, unseen),
          collapsed,
        },
        droids,
        full: collapsed
          ? 0
          : getCappedCount(droids, DROIDS_VIEW_IDLE_DISPLAY_LIMIT),
        pinned: findRootNode(nodes, selectedId),
      };
    }
  );
  const fitted =
    rows === undefined
      ? undefined
      : fitMachineSections(machineSections, rows, expandedDroids);
  const items: DroidsListItem[] = [];
  let holdsBack = false;
  machineSections.forEach((section, index) => {
    const { heading, droids, full } = section;
    const fit = fitted?.[index] ?? full;
    const shown = paging.filtered
      ? droids.nodes.length
      : Math.min(
          fit + (paging.revealed.get(heading.id) ?? 0),
          getCappedCount(droids, getIdleDisplayLimit(paging, heading.id))
        );
    holdsBack =
      pushMachineSection(items, section, {
        shown,
        fitted: fit,
        expandedDroids,
      }) || holdsBack;
  });
  if (paging.older && !holdsBack) pushLoadOlder(items, paging.older);
  return { items, headingOrder: ordered.headingOrder };
}

/**
 * The lines ↑ and ↓ stop on, in screen order: each status group's heading,
 * with its droids unless folded, and the subagents of expanded droids under
 * them. A mission lead is listed in the group its agents put it in. Each
 * heading lists the droids that work or wait, then new idle ones, then its
 * newest
 * {@link DROIDS_VIEW_IDLE_DISPLAY_LIMIT} other idle droids plus those
 * revealed, then a "Show more" row for the rest; headings count every droid.
 * Once no heading holds droids back, a "Load older" row ends the list while
 * older droids remain.
 */
export function buildDroidsListItems(
  sections: readonly DroidGroupSection[],
  {
    collapsedGroups,
    expandedDroids,
  }: Pick<DroidsListState, 'collapsedGroups' | 'expandedDroids'>,
  paging: DroidsListPaging = NO_PAGING
): DroidsListItem[] {
  const items: DroidsListItem[] = [];
  const unseen = paging.unseen ?? NO_UNSEEN_DROIDS;
  let holdsBack = false;
  for (const section of sections) {
    const id = getDroidsGroupHeadingId(section.group);
    const collapsed = !paging.filtered && collapsedGroups.has(section.group);
    items.push({
      kind: DroidsListItemKind.Heading,
      id,
      group: section.group,
      nodes: section.nodes,
      unseen: countUnseen(section.nodes, unseen),
      collapsed,
    });
    if (collapsed) continue;
    const droids = rankNodes(section.nodes, unseen);
    holdsBack =
      pushCappedNodes(items, droids, {
        scope: id,
        shown: getCappedCount(droids, getIdleDisplayLimit(paging, id)),
        expandedDroids,
      }) || holdsBack;
  }
  if (paging.older && !holdsBack) pushLoadOlder(items, paging.older);
  return items;
}

/**
 * The item to highlight for `selectedId`. A droid hidden by folding selects
 * its group's or machine's heading, or the collapsed droid above it; a droid
 * that left the list keeps the selection at the same position.
 */
export function resolveDroidsListSelection(
  items: readonly DroidsListItem[],
  sections: readonly DroidGroupSection[],
  selectedId: string | undefined,
  fallbackIndex: number
): number {
  if (items.length === 0) return -1;
  const direct = items.findIndex((item) => item.id === selectedId);
  if (direct >= 0) return direct;
  if (selectedId) {
    for (const section of sections) {
      const ancestors = findPath(section.nodes, selectedId, []);
      if (!ancestors) continue;
      const rootId = ancestors[0] ?? selectedId;
      const heading = items.findIndex(
        (item) =>
          (item.kind === DroidsListItemKind.Heading &&
            item.group === section.group) ||
          (item.kind === DroidsListItemKind.MachineHeading &&
            item.nodes.some((node) => node.droid.sessionId === rootId))
      );
      const headingItem = items[heading];
      if (headingItem && 'collapsed' in headingItem && headingItem.collapsed) {
        return heading;
      }
      for (const ancestorId of [...ancestors].reverse()) {
        const index = items.findIndex((item) => item.id === ancestorId);
        if (index >= 0) return index;
      }
    }
  }
  return Math.min(Math.max(fallbackIndex, 0), items.length - 1);
}

/**
 * What Enter does on an item of a droid list: reveal or load more droids,
 * fold a heading (or connect its machine), or open a droid that started.
 * An archived session's daemon refuses it, so Enter leaves it unopened.
 */
export function getDroidsListEnterAction(
  item: DroidsListItem
): DroidsListKeyAction {
  switch (item.kind) {
    case DroidsListItemKind.ShowMore:
      return { kind: DroidsListKeyActionKind.RevealMore, item };
    case DroidsListItemKind.LoadOlder:
      return { kind: DroidsListKeyActionKind.LoadOlder, item };
    case DroidsListItemKind.SearchOlder:
      return { kind: DroidsListKeyActionKind.SearchOlder };
    case DroidsListItemKind.Heading:
    case DroidsListItemKind.MachineHeading:
      return { kind: DroidsListKeyActionKind.Activate, item };
    case DroidsListItemKind.Droid:
      return item.node.droid.startFailure || item.node.droid.archived
        ? { kind: DroidsListKeyActionKind.Unhandled }
        : { kind: DroidsListKeyActionKind.Open, item };
    default:
      return assertNever(item);
  }
}

/**
 * What a navigation key does on the selected item of a droid list. Escape,
 * actions on droids and typing are left to the list's owner, and so is a
 * droid that didn't start.
 */
export function resolveDroidsListKey(
  event: KeyEvent,
  items: readonly DroidsListItem[],
  selectedIndex: number,
  showMachines: boolean
): DroidsListKeyAction {
  const item = items[selectedIndex];
  if (!item) return { kind: DroidsListKeyActionKind.Unhandled };
  if (isKey(event, NamedKey.UpArrow)) {
    return selectedIndex === 0
      ? { kind: DroidsListKeyActionKind.PastStart }
      : { kind: DroidsListKeyActionKind.Select, index: selectedIndex - 1 };
  }
  if (isKey(event, NamedKey.DownArrow)) {
    return selectedIndex >= items.length - 1
      ? { kind: DroidsListKeyActionKind.PastEnd }
      : { kind: DroidsListKeyActionKind.Select, index: selectedIndex + 1 };
  }
  if (isKey(event, NamedKey.Tab)) {
    return {
      kind: showMachines
        ? DroidsListKeyActionKind.ToggleGrouping
        : DroidsListKeyActionKind.Ignored,
    };
  }
  if (isKey(event, NamedKey.Return)) return getDroidsListEnterAction(item);
  switch (item.kind) {
    case DroidsListItemKind.ShowMore:
    case DroidsListItemKind.LoadOlder:
    case DroidsListItemKind.SearchOlder:
      return { kind: DroidsListKeyActionKind.Unhandled };
    case DroidsListItemKind.Heading:
    case DroidsListItemKind.MachineHeading:
      if (isKey(event, NamedKey.RightArrow))
        return { kind: DroidsListKeyActionKind.Expand, item };
      if (isKey(event, NamedKey.LeftArrow))
        return { kind: DroidsListKeyActionKind.Collapse, item };
      return { kind: DroidsListKeyActionKind.Unhandled };
    case DroidsListItemKind.Droid: {
      if (item.node.droid.startFailure) {
        return { kind: DroidsListKeyActionKind.Unhandled };
      }
      if (
        item.olderMatch &&
        (isKey(event, NamedKey.LeftArrow) || isKey(event, NamedKey.RightArrow))
      ) {
        return { kind: DroidsListKeyActionKind.Ignored };
      }
      if (isKey(event, NamedKey.RightArrow)) {
        return isExpandable(item.node)
          ? { kind: DroidsListKeyActionKind.Expand, item }
          : { kind: DroidsListKeyActionKind.Ignored };
      }
      if (!isKey(event, NamedKey.LeftArrow))
        return { kind: DroidsListKeyActionKind.Unhandled };
      if (item.expanded)
        return { kind: DroidsListKeyActionKind.Collapse, item };
      const { parentSessionId } = item.node.droid;
      const parentIndex = items.findIndex(
        (candidate) =>
          candidate.kind === DroidsListItemKind.Droid &&
          candidate.id === parentSessionId
      );
      return parentIndex >= 0
        ? { kind: DroidsListKeyActionKind.Select, index: parentIndex }
        : { kind: DroidsListKeyActionKind.Ignored };
    }
    default:
      return assertNever(item);
  }
}

/** The first droid that needs attention. */
export function getFirstDroidNeedingAttention(
  sections: readonly DroidGroupSection[]
): string | undefined {
  return sections.find((section) => section.group === DroidGroup.NeedsAttention)
    ?.nodes[0]?.droid.sessionId;
}

/**
 * The rows that fit, scrolled as little as possible from `previousOffset`
 * so the selected item and its preview line stay visible.
 */
export function windowDroidsListLines(
  lines: readonly DroidsListLine[],
  selectedIndex: number,
  rows: number,
  previousOffset: number
): { offset: number; lines: DroidsListLine[] } {
  if (rows <= 0) return { offset: 0, lines: [] };
  if (lines.length <= rows) return { offset: 0, lines: [...lines] };
  let offset = Math.min(Math.max(previousOffset, 0), lines.length - rows);
  const isSelected = (line: DroidsListLine) =>
    line.kind !== DroidsListLineKind.Gap && line.itemIndex === selectedIndex;
  // An older match's heading, row and preview all carry its index, but the
  // heading shows only when it fits beside the row.
  let first = lines.findIndex(
    (line) =>
      isSelected(line) && line.kind !== DroidsListLineKind.MatchesHeading
  );
  if (first >= 0) {
    let last = first;
    while (last + 1 < lines.length && isSelected(lines[last + 1])) last++;
    const heading = lines[first - 1];
    if (
      heading?.kind === DroidsListLineKind.MatchesHeading &&
      isSelected(heading) &&
      last - first + 2 <= rows
    ) {
      first--;
    }
    if (last >= offset + rows) offset = last - rows + 1;
    if (first < offset) offset = first;
  }
  return { offset, lines: lines.slice(offset, offset + rows) };
}

/**
 * Rows a picker lists in `maxHeight` lines when `chromeRows` of them frame
 * it: all of them if they fit, else as many as fit beside the line that
 * counts the hidden ones.
 */
export function getPickerVisibleRows(
  rowCount: number,
  maxHeight: number,
  chromeRows: number
): number {
  const clamp = (rows: number) =>
    Math.min(
      DROIDS_VIEW_PICKER_ROWS,
      Math.max(DROIDS_VIEW_PICKER_MIN_ROWS, rows)
    );
  const fit = maxHeight - chromeRows;
  return rowCount <= clamp(fit) ? rowCount : clamp(fit - 1);
}

/** Rows kept between a picker's selected row and the edge it moves toward. */
const PICKER_SCROLL_MARGIN = 2;

/** Fewer visible rows leave the selected row no room below a heading. */
const PICKER_MIN_ROWS_FOR_HEADING = 3;

/**
 * The `visibleCount` rows of a picker to draw, scrolled as little as possible
 * from `previousStart` so the selected row stays clear of the edges.
 * Headings are rows too, so the window's height never changes as they
 * scroll by, and a window that starts inside a section shows that section's
 * heading on its top row. The hidden counts leave headings out. With at
 * least {@link PICKER_MIN_ROWS_FOR_HEADING} rows visible, the selected row
 * keeps a row above it, so a heading never covers it; with fewer, no heading
 * takes the top row.
 */
export function windowPickerRows<T>(
  rows: readonly T[],
  {
    selectedRow,
    visibleCount,
    previousStart,
    isHeading = () => false,
  }: PickerWindowOptions<T>
): PickerWindow<T> {
  if (rows.length <= visibleCount) {
    return {
      start: 0,
      rows: [...rows],
      scrolled: false,
      hiddenAbove: 0,
      hiddenBelow: 0,
    };
  }
  const maxStart = rows.length - visibleCount;
  const margin = Math.min(
    PICKER_SCROLL_MARGIN,
    Math.floor((visibleCount - 1) / 2)
  );
  let start = Math.min(Math.max(previousStart, 0), maxStart);
  if (selectedRow >= 0) {
    start = Math.max(start, selectedRow + margin - visibleCount + 1);
    start = Math.min(start, selectedRow - margin);
    start = Math.min(Math.max(start, 0), maxStart);
  }
  const shown = rows.slice(start, start + visibleCount);
  const countItems = (slice: readonly T[]) =>
    slice.filter((row) => !isHeading(row)).length;
  let hiddenAbove = countItems(rows.slice(0, start));
  const heading = rows.slice(0, start).findLast(isHeading);
  const [first, second] = shown;
  // A heading right above the next section's would head nothing.
  if (
    visibleCount >= PICKER_MIN_ROWS_FOR_HEADING &&
    heading !== undefined &&
    first !== undefined &&
    !isHeading(first) &&
    !(second !== undefined && isHeading(second))
  ) {
    shown[0] = heading;
    hiddenAbove += 1;
  }
  return {
    start,
    rows: shown,
    scrolled: true,
    hiddenAbove,
    hiddenBelow: countItems(rows.slice(start + visibleCount)),
  };
}

const ELAPSED_KEYS = {
  minutes: 'common:droidsView.ageMinutes',
  hours: 'common:droidsView.ageHours',
  days: 'common:droidsView.ageDays',
} as const;

const ELAPSED_AGO_KEYS = {
  minutes: 'common:time.minutesAgo',
  hours: 'common:time.hoursAgo',
  days: 'common:time.daysAgo',
} as const;

/**
 * Compact time since `since`: `now`, `2m`, `1h`, `3d`, or with `ago`
 * `2m ago` and so on, for a cell that has no heading to say what it counts.
 */
export function formatElapsed(
  since: number,
  now: number,
  { ago = false }: { ago?: boolean } = {}
): string {
  const t = getI18n().t;
  const keys = ago ? ELAPSED_AGO_KEYS : ELAPSED_KEYS;
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  if (seconds < 60) return t('common:droidsView.ageNow');
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t(keys.minutes, { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t(keys.hours, { count: hours });
  return t(keys.days, { count: Math.floor(hours / 24) });
}

/**
 * Compact time since a droid's last activity: `now`, `2m ago`, `1h ago`,
 * `3d ago`, or without `ago` `2m` and so on. A running droid is always `now`.
 */
export function formatDroidAge(
  droid: Droid,
  now: number,
  { ago = true }: { ago?: boolean } = {}
): string {
  if (isDroidBusy(droid)) return getI18n().t('common:droidsView.ageNow');
  // A mission lead this TUI hasn't loaded has no known activity time.
  if (droid.lastActivityAt <= 0) return '';
  return formatElapsed(droid.lastActivityAt, now, { ago });
}

/** Why an archived mission agent is Unavailable, as the web app labels it. */
function getArchivedAgentText(archived: MissionAgentArchive): string {
  const t = getI18n().t;
  switch (archived) {
    case MissionAgentArchive.ComputerDeleted:
      return t('common:missionRoster.agentArchived.computerDeleted');
    case MissionAgentArchive.ComputerKept:
      return t('common:missionRoster.agentArchived.computerKept');
    default:
      return assertNever(archived);
  }
}

/** Why a droid on an unreachable machine is Unavailable. */
function getUnreachableMachineText(
  machineId: string,
  machine: MachineEntry | undefined,
  templateNames: ReadonlyMap<string, string> | undefined
): string {
  const t = getI18n().t;
  if (machine?.state === MachineState.Deleted) {
    return t('common:droidsView.previewComputerDeleted');
  }
  const name = getDroidMachineName(machineId, machine, templateNames);
  // Only a lasting failure, such as a compute limit, says something the user
  // can act on; a retryable one, such as an unreachable daemon, doesn't.
  if (machine?.error && !machine.error.retryable) {
    return safeDroidText(machine.error.message);
  }
  if (machine?.state === MachineState.Offline) {
    return t('common:droidsView.previewMachineOffline', { machine: name });
  }
  return t('common:droidsView.previewUnreachable', { machine: name });
}

/** What a row says while its machine wakes or connects, else `fallback`. */
function getMachineConnectText(
  machine: MachineEntry | undefined,
  templateNames: ReadonlyMap<string, string> | undefined,
  fallback: string
): string {
  const t = getI18n().t;
  switch (machine?.state) {
    case MachineState.Waking:
      return t('common:droidsView.previewWaking', {
        machine: getDroidMachineName(machine.id, machine, templateNames),
      });
    case MachineState.Checking:
    case MachineState.Connecting:
    case MachineState.Reconnecting:
      return t('common:droidsView.previewConnecting');
    default:
      return fallback;
  }
}

/** What a starting droid's row says while its machine connects. */
function getStartingText(
  machine: MachineEntry | undefined,
  templateNames: ReadonlyMap<string, string> | undefined
): string {
  return getMachineConnectText(
    machine,
    templateNames,
    getI18n().t('common:droidsView.previewStarting')
  );
}

/**
 * What a droid's row says while it opens: its machine waking or connecting,
 * then its session loading, or that it is still trying once that took long.
 */
export function getDroidOpeningText(
  { phase, stillTrying }: Pick<DroidOpening, 'phase' | 'stillTrying'>,
  machine: MachineEntry | undefined,
  templateNames: ReadonlyMap<string, string>
): string {
  const t = getI18n().t;
  if (stillTrying) {
    return machine?.state === MachineState.Waking
      ? t('common:droidsView.openingStillWaking', {
          machine: getDroidMachineName(machine.id, machine, templateNames),
        })
      : t('common:droidsView.openingStillTrying');
  }
  switch (phase) {
    case DroidOpenPhase.Connecting:
      return getMachineConnectText(
        machine,
        templateNames,
        t('common:droidsView.previewConnecting')
      );
    case DroidOpenPhase.Loading:
      return t('common:droidsView.previewLoadingSession');
    default:
      return assertNever(phase);
  }
}

/**
 * The prompt of a droid another client started whose text isn't known: its
 * lists name the kind of prompt, and only a question's text is read before
 * the droid is opened.
 */
function getElsewherePromptText(kind: DroidPromptKind): string {
  const t = getI18n().t;
  switch (kind) {
    case DroidPromptKind.Permission:
      return t('common:droidsView.previewElsewhereApprove');
    case DroidPromptKind.AskUser:
      return t('common:droidsView.previewElsewhereAsks');
    case DroidPromptKind.Waiting:
      return t('common:droidsView.previewElsewhereWaiting');
    default:
      return assertNever(kind);
  }
}

/** For a caller that hasn't listed the templates: a template computer goes by its own name. */
export const NO_TEMPLATE_NAMES: ReadonlyMap<string, string> = new Map();

/**
 * Whether a droid's machine heading names its machine and why it can't be
 * reached. A template heading names no machine.
 */
export function isMachineOnHeading(
  machineId: string,
  machine: MachineEntry | undefined,
  byMachine: boolean
): boolean {
  return byMachine && getMachineTemplateId(machineId, machine) === undefined;
}

function isElsewhereMachineStarting(
  droid: Droid,
  machine: MachineEntry | undefined
): boolean {
  return (
    droid.source === DroidSource.Elsewhere &&
    (machine?.state === MachineState.Waking ||
      machine?.state === MachineState.Connecting ||
      isByomDialPending(machine))
  );
}

/**
 * Whether {@link getDroidPreviewText} can show the droid's latest message or
 * the question it waits on, so its preview is worth reading. The other rows
 * say why the droid can't be reached or that its machine is starting.
 */
export function showsDroidLatestMessage(
  node: DroidNode,
  machine: MachineEntry | undefined,
  machineOnHeading: boolean
): boolean {
  const { droid } = node;
  if (droid.startFailure || droid.archived) return false;
  if (node.group === DroidGroup.Unavailable) return machineOnHeading;
  return node.prompt !== null || !isElsewhereMachineStarting(droid, machine);
}

/**
 * "Waiting for N subagents" when the droid's latest step is a Task call, or a
 * TaskOutput call waiting on one, and some of its subagents still run, which
 * means it is blocked on them.
 */
function getWaitingSubagentsText(
  node: Readonly<DroidNode>
): string | undefined {
  const { toolName } = node.droid.preview;
  if (toolName !== TOOL_LLM_ID_TASK && toolName !== taskOutputCliTool.llmId) {
    return undefined;
  }
  const running = node.children.filter((child) =>
    isActiveDroidGroup(child.group)
  ).length;
  return running > 0
    ? getI18n().t('common:droidsView.previewWaitingSubagents', {
        count: running,
      })
    : undefined;
}

/**
 * The text after `↳`: why the droid is unavailable, the prompt that blocks
 * it, else that its machine is starting or its latest output. An expanded
 * parent leaves a subagent's prompt to the subagent's row. `machine` is the
 * droid's machine, when known; with `machineOnHeading`, its heading says why
 * it can't be reached, so the row keeps its latest output. Waiting on
 * background work replaces a tool preview and prefixes the latest reply.
 */
export function getDroidPreviewText(
  node: DroidNode,
  expanded?: boolean,
  machine?: MachineEntry,
  now = Date.now(),
  machineOnHeading = false,
  templateNames = NO_TEMPLATE_NAMES
): string {
  const t = getI18n().t;
  const { prompt, droid } = node;
  if (droid.archived) return getArchivedAgentText(droid.archived);
  if (droid.startFailure) {
    return t('common:droidsView.previewStartFailed', {
      reason:
        droid.startFailure.kind === DroidStartFailureKind.Error
          ? safeDroidText(droid.startFailure.message)
          : t('common:droidsView.previewUnreachable', {
              machine: getDroidMachineName(
                droid.machineId,
                machine,
                templateNames
              ),
            }),
    });
  }
  if (node.group === DroidGroup.Unavailable) {
    if (!machineOnHeading) {
      return getUnreachableMachineText(droid.machineId, machine, templateNames);
    }
    // The backend may have no assistant message for the droid yet.
    return (
      safeDroidText(droid.preview.text) ||
      t('common:droidsView.previewUnreachableNoText')
    );
  }
  if (prompt && !(expanded && node.promptFrom !== null)) {
    // A question's Markdown reads as plain text on one line, as the form
    // reads the lead of a context.
    const text = safeDroidText(
      prompt.kind === DroidPromptKind.AskUser
        ? getAskUserContextLead(prompt.text)
        : prompt.text
    );
    const body = !text
      ? getElsewherePromptText(prompt.kind)
      : prompt.kind === DroidPromptKind.Permission
        ? t('common:droidsView.previewApprove', { text })
        : t('common:droidsView.previewAsks', { text });
    return node.promptFrom === null
      ? body
      : t('common:droidsView.previewFrom', {
          name: getDroidTitle({ title: node.promptFrom, firstMessage: '' }),
          text: body,
        });
  }
  if (isElsewhereMachineStarting(droid, machine)) {
    return getStartingText(machine, templateNames);
  }
  const text = safeDroidText(droid.preview.text);
  const toolName = droid.preview.toolName
    ? safeDroidText(droid.preview.toolName)
    : '';
  const waitingSubagents = getWaitingSubagentsText(node);
  if (droid.workingState === DroidIdleActivity.AwaitingBackgroundWork) {
    const waiting = t('common:droidsView.previewWaitingBackgroundWork');
    return (
      waitingSubagents ??
      (text ? `${waiting}${DROIDS_LIST_SUMMARY_SEPARATOR}${text}` : waiting)
    );
  }
  if (droid.starting && !text) return getStartingText(machine, templateNames);
  if (droid.preview.awaitingFirstStep && isDroidBusy(droid)) {
    return t('common:status.thinking');
  }
  if (
    droid.source === DroidSource.Elsewhere &&
    !text &&
    !toolName &&
    isDroidBusy(droid)
  ) {
    return t('common:droidsView.previewElsewhereWorking', {
      age: formatElapsed(droid.lastActivityAt, now),
    });
  }
  if (toolName && isDroidBusy(droid)) {
    return (
      waitingSubagents ??
      (text
        ? t('common:droidsView.previewTool', { tool: toolName, text })
        : toolName)
    );
  }
  if (text) return text;
  const lastDone = node.children.reduce<DroidNode | undefined>(
    (latest, child) =>
      child.group === DroidGroup.Ready &&
      (!latest || child.droid.lastActivityAt > latest.droid.lastActivityAt)
        ? child
        : latest,
    undefined
  );
  return lastDone
    ? t('common:droidsView.previewLastSubagent', {
        name: getDroidTitle(lastDone.droid),
      })
    : t('common:droidsView.previewEmpty');
}

/** How many need the user and how many run, leaving out a count of 0. */
function getBusyCountParts(
  counts: Record<DroidGroup, number>
): DroidSubagentSummaryPart[] {
  const t = getI18n().t;
  const parts: DroidSubagentSummaryPart[] = [];
  const needYou = counts[DroidGroup.NeedsAttention];
  if (needYou > 0) {
    parts.push({
      text: t('common:droidsView.subagentsNeedYou', { count: needYou }),
      attention: true,
    });
  }
  const running = counts[DroidGroup.Working];
  if (running > 0) {
    parts.push({
      text: t('common:droidsView.subagentsRunning', { count: running }),
      attention: false,
    });
  }
  return parts;
}

/**
 * What a parent row says about its subagents, fullest first: the fold arrow
 * and the count, then how many wait on the user and how many run, else that
 * all are done. A mission's lead without listed agents shows the arrow
 * alone; other droids without subagents show nothing.
 */
export function getDroidSubagentSummaries(
  node: DroidNode,
  expanded: boolean
): DroidSubagentSummaryPart[][] {
  const t = getI18n().t;
  const count = node.children.length;
  const arrow = expanded ? '▾' : '▸';
  if (count === 0) {
    return isMissionLeadNode(node) ? [[{ text: arrow, attention: false }]] : [];
  }
  const counts = countDroidGroups(node.children);
  const states = getBusyCountParts(counts);
  if (counts[DroidGroup.Ready] + counts[DroidGroup.Archived] === count) {
    states.push({
      text: t('common:droidsView.subagentsDone'),
      attention: false,
    });
  }
  const short = { text: `${arrow} ${count}`, attention: false };
  return [
    [
      {
        text: `${arrow} ${t('common:droidsView.subagentCount', { count })}`,
        attention: false,
      },
      ...states,
    ],
    [short, ...states],
    [short],
  ];
}

export function getDroidSubagentSummaryWidth(
  parts: readonly DroidSubagentSummaryPart[]
): number {
  return displayWidth(
    parts.map((part) => part.text).join(DROIDS_LIST_SUMMARY_SEPARATOR)
  );
}

/**
 * The fullest summary that leaves the title its own width, up to
 * {@link DROIDS_LIST_MIN_TITLE_WIDTH}, and two columns before the summary.
 * The shortest one shows whenever a column of title fits beside it.
 */
export function fitDroidSubagentSummary(
  summaries: readonly DroidSubagentSummaryPart[][],
  titleColumnWidth: number,
  titleWidth: number
): DroidSubagentSummaryPart[] | undefined {
  const keep = Math.min(titleWidth, DROIDS_LIST_MIN_TITLE_WIDTH);
  const fits = (parts: readonly DroidSubagentSummaryPart[], room: number) =>
    getDroidSubagentSummaryWidth(parts) + DROIDS_LIST_SUMMARY_GAP + room <=
    titleColumnWidth;
  const shortest = summaries.at(-1);
  return (
    summaries.find((parts) => fits(parts, keep)) ??
    (shortest && fits(shortest, 1) ? shortest : undefined)
  );
}

/**
 * Column widths for droid rows; titles line up across subagent depths.
 * Without location columns the title runs up to the age. With a machine
 * column, the folder and machine columns get
 * {@link DROIDS_LIST_MACHINE_WIDTH} each, the machine's widened by its state
 * glyph, and the title the rest up to its cap, which goes to the folder. Below
 * {@link DROIDS_LIST_FOLDER_MIN_TERMINAL_WIDTH} the folder and branch hide
 * beside a machine column. With both a folder and a branch column, the
 * folder's room splits at a fixed point. The branch column also holds pull
 * requests, which show from {@link DROIDS_LIST_FOLDER_MIN_TERMINAL_WIDTH}
 * up, and is at most {@link DROIDS_LIST_BRANCH_MAX_WIDTH} wide. While pull
 * requests show, it fits only the branches of droids without one. A folder or
 * branch column wider than its `widest` cell gives the excess to the other,
 * then to the title. Hidden columns are 0 wide.
 */
export function getDroidsListColumns(
  width: number,
  shown: DroidsListColumnsShown,
  widest?: DroidsListColumnsWidest
): {
  title: number;
  folder: number;
  machine: number;
  /** The machines' daemon versions after the machine column, 0 when hidden. */
  machineVersion: number;
  branch: number;
  /** Whether rows show their pull request in the branch column. */
  pullRequests: boolean;
  age: number;
} {
  const pr =
    widest && width >= DROIDS_LIST_FOLDER_MIN_TERMINAL_WIDTH ? widest.pr : 0;
  const branchShown = shown.branch || pr > 0;
  const fixed = DROIDS_LIST_GUTTER_WIDTH + DROIDS_LIST_AGE_WIDTH;
  const machine = shown.machine
    ? DROIDS_LIST_MACHINE_WIDTH + DROIDS_LIST_GLYPH_WIDTH
    : 0;
  const machineRoom = machine > 0 ? machine + 2 : 0;
  // The versions give way first: they take only room the title and the
  // location columns would not miss.
  const versionWidth = machine > 0 ? (widest?.machineVersion ?? 0) : 0;
  const versionRoom = versionWidth > 0 ? versionWidth + 2 : 0;
  const locationShown =
    (shown.folder || branchShown) &&
    (machine === 0 || width >= DROIDS_LIST_FOLDER_MIN_TERMINAL_WIDTH);
  if (!locationShown) {
    const title = Math.max(12, width - fixed - machineRoom);
    // 44 is the most the title gets beside location columns.
    const versionShown = versionRoom > 0 && title - versionRoom >= 44;
    return {
      title: versionShown ? title - versionRoom : title,
      folder: 0,
      branch: 0,
      machine,
      machineVersion: versionShown ? versionWidth : 0,
      pullRequests: false,
      age: DROIDS_LIST_AGE_WIDTH,
    };
  }
  let title: number;
  let room: number;
  if (machine > 0) {
    const rest = Math.max(
      12,
      width - fixed - machineRoom - (DROIDS_LIST_MACHINE_WIDTH + 2)
    );
    title = Math.min(44, rest);
    room = DROIDS_LIST_MACHINE_WIDTH + (rest - title);
  } else {
    title = Math.max(12, Math.min(44, Math.floor(width * 0.36)));
    room = Math.max(0, width - fixed - title - 2);
  }
  let folder: number;
  let branch: number;
  if (shown.folder && branchShown) {
    folder = Math.max(0, Math.floor((room - 2) * DROIDS_LIST_FOLDER_SHARE));
    branch = Math.max(0, room - folder - 2);
  } else {
    folder = shown.folder ? room : 0;
    branch = shown.folder ? 0 : room;
  }
  const folderNeed = shown.folder ? (widest?.folder ?? Infinity) : 0;
  const widestBranch =
    !widest || !shown.branch
      ? 0
      : pr > 0
        ? widest.branchWithoutPr
        : widest.branch;
  const branchNeed = branchShown
    ? Math.min(
        DROIDS_LIST_BRANCH_MAX_WIDTH,
        widest ? Math.max(widestBranch, pr) : Infinity
      )
    : 0;
  const fittedFolder = Math.min(
    folder + Math.max(0, branch - branchNeed),
    folderNeed
  );
  const fittedBranch = Math.min(
    branch + Math.max(0, folder - folderNeed),
    branchNeed
  );
  const spare = folder + branch - fittedFolder - fittedBranch;
  const versionShown = versionRoom > 0 && spare >= versionRoom;
  title += versionShown ? spare - versionRoom : spare;
  return {
    title,
    folder: fittedFolder,
    branch: fittedBranch,
    machine,
    machineVersion: versionShown ? versionWidth : 0,
    pullRequests: pr > 0 && fittedBranch > 0,
    age: DROIDS_LIST_AGE_WIDTH,
  };
}

/**
 * A droid table's columns in `width`: the machine, credits and age columns
 * at fixed widths, the pull request column as wide as the widest label it
 * shows, the machines' daemon versions as wide as the widest, and the title
 * the rest. While the title would get fewer than
 * {@link DROIDS_LIST_TABLE_MIN_TITLE_WIDTH} columns after its glyph, the
 * versions hide, then the credits column, then the machine column; under
 * {@link DROIDS_LIST_TABLE_PULL_REQUEST_MIN_TITLE_WIDTH}, the pull request
 * column too. The age column always shows.
 */
export function getDroidsListTableColumns(
  width: number,
  shown: { machine: boolean; credits: boolean },
  widestPullRequest: number,
  widestMachineVersion = 0
): DroidsListTableColumns {
  const t = getI18n().t;
  // Sized for the language in use: some put a space and a two-character unit
  // after the count, as in `5 分钟`.
  const age = Math.max(
    ...[
      t('common:droidsView.ageNow'),
      t(ELAPSED_KEYS.minutes, { count: 59 }),
      t(ELAPSED_KEYS.hours, { count: 23 }),
      t(ELAPSED_KEYS.days, { count: 999 }),
    ].map(displayWidth)
  );
  let machine = shown.machine ? DROIDS_LIST_TABLE_MACHINE_WIDTH : 0;
  let machineVersion = shown.machine ? widestMachineVersion : 0;
  let pullRequest = Math.max(
    DROIDS_LIST_TABLE_PULL_REQUEST_WIDTH,
    widestPullRequest
  );
  let credits = shown.credits ? DROIDS_LIST_TABLE_CREDITS_WIDTH : 0;
  const titleText = () =>
    width -
    DROIDS_LIST_GUTTER_WIDTH -
    DROIDS_LIST_GLYPH_WIDTH -
    [machine, machineVersion, pullRequest, credits, age]
      .filter((column) => column > 0)
      .reduce((sum, column) => sum + DROIDS_LIST_TABLE_GAP + column, 0);
  if (titleText() < DROIDS_LIST_TABLE_MIN_TITLE_WIDTH) machineVersion = 0;
  if (titleText() < DROIDS_LIST_TABLE_MIN_TITLE_WIDTH) credits = 0;
  if (titleText() < DROIDS_LIST_TABLE_MIN_TITLE_WIDTH) machine = 0;
  if (titleText() < DROIDS_LIST_TABLE_PULL_REQUEST_MIN_TITLE_WIDTH) {
    pullRequest = 0;
  }
  return {
    title: DROIDS_LIST_GLYPH_WIDTH + Math.max(1, titleText()),
    machine,
    machineVersion,
    pullRequest,
    credits,
    age,
  };
}

/**
 * The pull request whose label a droid table's row shows at `column`,
 * counted from the row's first column, and the label's columns. Only a
 * top-level droid's row shows one, after its title, machine and version.
 */
export function getDroidsListTablePullRequestAt(
  item: DroidsListItem | undefined,
  columns: DroidsListTableColumns,
  column: number
): DroidsListTablePullRequestHit | null {
  if (item?.kind !== DroidsListItemKind.Droid || item.depth > 0) return null;
  const { pullRequest } = item.node.droid;
  if (!pullRequest) return null;
  const start =
    DROIDS_LIST_GUTTER_WIDTH +
    columns.title +
    (columns.machine > 0 ? DROIDS_LIST_TABLE_GAP + columns.machine : 0) +
    (columns.machineVersion > 0
      ? DROIDS_LIST_TABLE_GAP + columns.machineVersion
      : 0) +
    DROIDS_LIST_TABLE_GAP;
  const end =
    start + Math.min(displayWidth(pullRequest.label), columns.pullRequest);
  return column >= start && column < end
    ? { pullRequest, columns: { start, end: end - 1 } }
    : null;
}

/** Prefix for the title row's shared branch, per the Nerd Font setting. */
export function getDroidsBranchPrefix(): string {
  return getSettingsService().getNerdFont()
    ? DROIDS_VIEW_NERD_FONT_BRANCH_PREFIX
    : DROIDS_VIEW_BRANCH_PREFIX;
}

/** Every listed droid node, subagents included, folded or not. */
export function getListedDroidNodes(
  sections: readonly DroidGroupSection[]
): DroidNode[] {
  const nodes: DroidNode[] = [];
  const visit = (node: DroidNode) => {
    nodes.push(node);
    node.children.forEach(visit);
  };
  for (const section of sections) section.nodes.forEach(visit);
  return nodes;
}

/** Every listed droid, subagents included, folded or not. */
export function getListedDroids(
  sections: readonly DroidGroupSection[]
): Droid[] {
  return getListedDroidNodes(sections).map((node) => node.droid);
}

/**
 * The activity time each listed droid ranks by: the one `previous` holds
 * for it while it stays in the same group, else its own. Passing back the
 * ranks it returned keeps rows where they were while droids work; droids
 * listed since, or that changed groups, rank by their activity.
 */
export function getDroidsListRanks(
  sections: readonly DroidGroupSection[],
  previous: ReadonlyMap<string, DroidRank>
): Map<string, DroidRank> {
  return new Map(
    getListedDroidNodes(sections).map(({ droid, group }) => {
      const kept = previous.get(droid.sessionId);
      return [
        droid.sessionId,
        kept?.group === group
          ? kept
          : { group, lastActivityAt: droid.lastActivityAt },
      ];
    })
  );
}

/**
 * `sections` with each group's droids in `compare` order, and every
 * droid's subagents in group order, then `compare` order.
 */
export function sortDroidsListSections(
  sections: readonly DroidGroupSection[],
  compare: DroidComparator
): DroidGroupSection[] {
  const byGroup = compareDroidsByGroup(compare);
  const sortChildren = (node: DroidNode): DroidNode =>
    node.children.length === 0
      ? node
      : { ...node, children: node.children.map(sortChildren).sort(byGroup) };
  return sections.map((section) => ({
    ...section,
    nodes: section.nodes.map(sortChildren).sort(compare),
  }));
}

/** A subagent runs on a different machine than the droid that started it. */
export function hasCrossMachineSubagent(droids: readonly Droid[]): boolean {
  const machineIds = new Map(
    droids.map((droid) => [droid.sessionId, droid.machineId])
  );
  return droids.some(
    (droid) =>
      droid.parentSessionId !== null &&
      machineIds.has(droid.parentSessionId) &&
      machineIds.get(droid.parentSessionId) !== droid.machineId
  );
}

function getSharedValue(values: readonly string[]): string | undefined {
  const [first] = values;
  return first !== undefined && values.every((value) => value === first)
    ? first
    : undefined;
}

/**
 * The folder, branch and machine every listed droid shares, which the title
 * row shows once instead of each row, the columns left to show, and their
 * widest cells, pull requests included. Reading every listed droid, folded
 * ones too, keeps all of it steady while scrolling or folding. Branches show
 * once any droid works in a worktree; pull requests share their column.
 */
export function getDroidsListLocation(
  droids: readonly Droid[],
  machines: ReadonlyMap<string, MachineEntry>,
  showMachine: boolean,
  templateNames?: ReadonlyMap<string, string>,
  templateNamesPending = false
): {
  shown: DroidsListColumnsShown;
  shared: DroidsListSharedLocation;
  widest: DroidsListColumnsWidest;
} {
  const folders = droids.map(getDroidFolder);
  // A droid whose folder isn't read yet, as a mission agent before its
  // session is, doesn't stop the others sharing theirs.
  const knownFolders = folders.filter(Boolean);
  const folder = getSharedValue(
    knownFolders.length > 0 ? knownFolders : folders
  );
  const branches = droids.map((droid) => getDroidBranch(droid) ?? '');
  const branch = droids.every((droid) => droid.worktree)
    ? getSharedValue(branches)
    : undefined;
  const machineId = showMachine
    ? getSharedValue(droids.map((droid) => droid.machineId))
    : undefined;
  const machine = machineId === undefined ? undefined : machines.get(machineId);
  const machineShown = showMachine && machineId === undefined;
  const widestBranch = (listed: readonly Droid[]) =>
    listed.reduce((widest, droid) => {
      const name = getDroidBranch(droid);
      return name ? Math.max(widest, displayWidth(name)) : widest;
    }, 0);
  return {
    shown: {
      folder: folder === undefined,
      branch:
        branch === undefined && droids.some((droid) => droid.worktree !== null),
      machine: machineShown,
    },
    shared: {
      folder,
      branch,
      machine:
        machineId === undefined
          ? undefined
          : {
              id: machineId,
              name: getDroidMachineCellName(
                machineId,
                machine,
                templateNames,
                templateNamesPending
              ),
              entry: machine,
              startFailed: droids.some((droid) => droid.startFailure !== null),
            },
    },
    widest: {
      folder: folders.reduce(
        (widest, name) => Math.max(widest, displayWidth(name)),
        0
      ),
      branch: widestBranch(droids),
      branchWithoutPr: widestBranch(
        droids.filter((droid) => !droid.pullRequest)
      ),
      pr: droids.reduce(
        (widest, droid) =>
          Math.max(widest, displayWidth(droid.pullRequest?.label ?? '')),
        0
      ),
      machineVersion: machineShown
        ? droids.reduce(
            (widest, droid) =>
              Math.max(
                widest,
                displayWidth(
                  getMachineDaemonVersionLabel(
                    machines.get(droid.machineId)?.daemonVersion
                  ) ?? ''
                )
              ),
            0
          )
        : 0,
    },
  };
}

function truncateDroidTextStart(text: string, width: number): string {
  if (width <= 0) return '';
  return renderTerminalLine(
    [textSegment(text)],
    width,
    TerminalTruncationPosition.Start
  );
}

/**
 * Fits the title row: the title, its tabs or description, and on the right
 * the location every droid shares, its machine last, then the grouping
 * switch. The description goes first when the row is short; the location
 * then loses its start. The tabs and the switch always show. The machine is
 * measured behind a blank slot for its state glyph, and split off the
 * location only while its name shows whole. Its daemon version goes before
 * anything else, so it shows only while the whole row fits.
 */
export function layoutDroidsHeader({
  title,
  description,
  tabs = '',
  location,
  machine = '',
  machineVersion,
  grouping = '',
  width,
}: {
  title: string;
  description: string;
  /** The tabs as plain text, or empty without them. */
  tabs?: string;
  /** The shared folder and branch. */
  location: string;
  /** The shared machine's name, or empty when droids don't share one. */
  machine?: string;
  /** The shared machine's daemon version label, shown a column after it. */
  machineVersion?: string;
  /** The grouping switch as plain text, or empty without one. */
  grouping?: string;
  width: number;
}): {
  description: string | undefined;
  /**
   * With the machine split off, what is left of the folder and branch, ending
   * in the separator before the machine.
   */
  location: string;
  machineShown: boolean;
  /** The machine's daemon version label, while it fits. */
  version?: string;
} {
  const machineSlot = machine ? `${DROIDS_MACHINE_GLYPH_SLOT}${machine}` : '';
  const measured = [location, machineSlot]
    .filter(Boolean)
    .join(DROIDS_LIST_SUMMARY_SEPARATOR);
  const splitOffMachine = (fitted: {
    description: string | undefined;
    location: string;
  }) => {
    if (!machineSlot || !fitted.location.endsWith(machineSlot)) {
      return { ...fitted, machineShown: false };
    }
    const rest = fitted.location.slice(0, -machineSlot.length);
    // A lone ellipsis would touch the glyph; the folder and branch go whole.
    return {
      ...fitted,
      location: rest.endsWith(DROIDS_LIST_SUMMARY_SEPARATOR) ? rest : '',
      machineShown: true,
    };
  };
  const right = [measured, grouping].filter(Boolean).join('  ');
  if (!right) return { description, location: measured, machineShown: false };
  // Two columns between the parts and a spare last column.
  const room =
    width -
    displayWidth(title) -
    3 -
    (tabs ? DROIDS_HEADER_TABS_GAP.length + displayWidth(tabs) : 0);
  const descriptionWidth = description ? displayWidth(description) + 2 : 0;
  if (descriptionWidth + displayWidth(right) <= room) {
    const fitted = splitOffMachine({ description, location: measured });
    return machineSlot &&
      machineVersion &&
      descriptionWidth +
        displayWidth(right) +
        1 +
        displayWidth(machineVersion) <=
        room
      ? { ...fitted, version: machineVersion }
      : fitted;
  }
  const locationRoom = grouping ? room - displayWidth(grouping) - 2 : room;
  return splitOffMachine({
    description: undefined,
    location: truncateDroidTextStart(measured, Math.max(0, locationRoom)),
  });
}

export function getDroidTargetKey(target: DroidTarget): string {
  return target.kind === 'template'
    ? `template:${target.template.id}`
    : `machine:${target.machineId}`;
}

export function getMachinePickerEntryKey(entry: MachinePickerEntry): string {
  return entry.kind === MachinePickerRowKind.Target
    ? getDroidTargetKey(entry.target)
    : `create:${entry.create}`;
}

/**
 * The machine picker's entries: favorites first, then machines and templates
 * in catalog order, each followed by its row in `creates`.
 */
export function getMachinePickerEntries(
  targets: readonly DroidTarget[],
  favoriteKeys: ReadonlySet<string>,
  creates: readonly MachinePickerCreateKind[]
): MachinePickerEntry[] {
  const isFavorite = (target: DroidTarget) =>
    favoriteKeys.has(getDroidTargetKey(target));
  const toEntry = (target: DroidTarget): MachinePickerEntry => ({
    kind: MachinePickerRowKind.Target,
    target,
  });
  const section = (kind: DroidTarget['kind']): MachinePickerEntry[] => [
    ...targets
      .filter((target) => target.kind === kind && !isFavorite(target))
      .map(toEntry),
    ...creates
      .filter((create) => DROIDS_VIEW_CREATE_ROWS[create].section === kind)
      .map((create): MachinePickerEntry => ({
        kind: MachinePickerRowKind.Create,
        create,
      })),
  ];
  return [
    ...targets.filter(isFavorite).map(toEntry),
    ...section('machine'),
    ...section('template'),
  ];
}

/** The web app page a machine picker create row opens. */
export function getMachinePickerCreateUrl(
  create: MachinePickerCreateKind
): string {
  return `${getEnv().appBaseUrl}${DROIDS_VIEW_CREATE_ROWS[create].path}`;
}

/**
 * The web app's host, which create rows name. A base URL overridden without a
 * scheme does not parse, so it is shown as given.
 */
export function getMachinePickerCreateHost(): string {
  const { appBaseUrl } = getEnv();
  return URL.canParse(appBaseUrl) ? new URL(appBaseUrl).host : appBaseUrl;
}

export function getMachinePickerCreateLabel(
  create: MachinePickerCreateKind
): string {
  const t = getI18n().t;
  switch (create) {
    case MachinePickerCreateKind.Computer:
      return t('common:droidsView.createComputer');
    case MachinePickerCreateKind.Environment:
      return t('common:droidsView.createEnvironment');
    default:
      return assertNever(create);
  }
}

export function getMachineKindLabel(machine: MachineEntry): string {
  const t = getI18n().t;
  switch (machine.kind) {
    case MachineKind.ThisMachine:
      return t('common:droidsView.machineKindThis');
    case MachineKind.Byom:
      return t('common:droidsView.machineKindByom');
    case MachineKind.DroidComputer:
      return t('common:droidsView.machineKindComputer');
    default:
      return assertNever(machine.kind);
  }
}

export function getMachineStateLabel(machine: MachineEntry): string {
  const t = getI18n().t;
  if (machine.kind === MachineKind.ThisMachine) {
    return t('common:droidsView.machineStateThisTui');
  }
  switch (machine.state) {
    case MachineState.Checking:
      return t('common:droidsView.machineStateChecking');
    case MachineState.Connecting:
      return t('common:droidsView.machineStateConnecting');
    case MachineState.Reconnecting:
      return t('common:droidsView.machineStateReconnecting');
    case MachineState.Waking:
      return t('common:droidsView.machineStateWaking');
    case MachineState.Connected:
      return t('common:droidsView.machineStateConnected');
    case MachineState.Running:
      return t('common:droidsView.machineStateRunning');
    case MachineState.Paused:
      return t('common:droidsView.machineStatePaused');
    case MachineState.Offline:
      return t('common:droidsView.machineStateOffline');
    case MachineState.Provisioning:
      return t('common:droidsView.machineStateProvisioning');
    case MachineState.Unavailable:
      return machine.error
        ? t('common:droidsView.machineStateUnavailableReason', {
            reason: safeDroidText(machine.error.message),
          })
        : t('common:droidsView.machineStateUnavailable');
    case MachineState.Deleted:
      return t('common:droidsView.machineStateDeleted');
    default:
      return assertNever(machine.state);
  }
}

/** A remote machine's state on its heading, in a word or two. */
function getMachineShortStateLabel(machine: MachineEntry): string {
  const t = getI18n().t;
  switch (machine.state) {
    case MachineState.Paused:
      return t('common:droidsView.machineStatePausedShort');
    case MachineState.Offline:
      return t('common:droidsView.machineStateOfflineShort');
    case MachineState.Provisioning:
      return t('common:droidsView.machineStateProvisioningShort');
    case MachineState.Unavailable:
      return t('common:droidsView.machineStateUnavailableShort');
    case MachineState.Deleted:
      return t('common:droidsView.machineStateDeletedShort');
    default:
      return getMachineStateLabel(machine);
  }
}

/** A machine heading's counts of its busy and ready droids. */
function getActiveCountParts(
  counts: Record<DroidGroup, number>
): DroidSubagentSummaryPart[] {
  const parts = getBusyCountParts(counts);
  const ready = counts[DroidGroup.Ready];
  if (ready > 0) {
    parts.push({
      text: getI18n().t('common:droidsView.machineReady', { count: ready }),
      attention: false,
    });
  }
  return parts;
}

/**
 * What a machine heading says after the name: its kind (left out when
 * `compact`), its state, then its top-level droids. A machine that can run
 * them counts those that need the user, run and are ready, in the words of a
 * parent row's subagent summary; any other machine only counts its droids.
 */
export function getMachineHeadingSummary(
  machine: MachineEntry | undefined,
  nodes: readonly DroidNode[],
  compact: boolean
): DroidSubagentSummaryPart[] {
  const t = getI18n().t;
  const parts: DroidSubagentSummaryPart[] = [];
  if (machine && !compact) {
    parts.push({ text: getMachineKindLabel(machine), attention: false });
  }
  if (machine && machine.kind !== MachineKind.ThisMachine) {
    parts.push(
      isMachineFailed(machine)
        ? {
            text: t('common:droidsView.machineStateCouldNotConnect'),
            attention: true,
          }
        : { text: getMachineShortStateLabel(machine), attention: false }
    );
  }
  const counts = countDroidGroups(nodes);
  if (
    (!machine ||
      machine.state === MachineState.Connected ||
      machine.state === MachineState.Running) &&
    nodes.length > 0 &&
    counts[DroidGroup.Unavailable] === 0
  ) {
    parts.push(...getActiveCountParts(counts));
  } else {
    parts.push({
      text:
        nodes.length === 0
          ? t('common:droidsView.machineNoDroids')
          : t('common:droidsView.droidCount', { count: nodes.length }),
      attention: false,
    });
  }
  return parts;
}

/**
 * How many of `nodes` need the user, run, are ready and can't be reached,
 * for a heading whose droids are in every state.
 */
function getDroidCountParts(
  nodes: readonly DroidNode[]
): DroidSubagentSummaryPart[] {
  const counts = countDroidGroups(nodes);
  const parts = getActiveCountParts(counts);
  const unavailable = counts[DroidGroup.Unavailable];
  if (unavailable > 0) {
    parts.push({
      text: getI18n().t('common:droidsView.machineUnavailable', {
        count: unavailable,
      }),
      attention: false,
    });
  }
  return parts;
}

/**
 * The heading over the droids launched from one template: its name, then
 * that it is a template (left out when `compact`, or when the name is unknown
 * and the heading already says so) and its droids. Each template computer's
 * state shows on its droid's row instead, so unreachable droids count too.
 */
export function getTemplateHeading(
  templateId: string,
  templateNames: ReadonlyMap<string, string>,
  nodes: readonly DroidNode[],
  compact: boolean
): { name: string; parts: DroidSubagentSummaryPart[] } {
  const t = getI18n().t;
  const kind = t('common:droidsView.machineKindTemplate');
  const name = getTemplateName(templateId, templateNames);
  const parts: DroidSubagentSummaryPart[] =
    compact || name === undefined ? [] : [{ text: kind, attention: false }];
  parts.push(...getDroidCountParts(nodes));
  return { name: name ?? kind, parts };
}

/**
 * What Enter does on a machine heading: wake a paused computer, dial an
 * offline or failed machine again, otherwise fold.
 */
export function getMachineHeadingAction(
  machine: MachineEntry | undefined
): MachineHeadingAction {
  if (!machine || machine.kind === MachineKind.ThisMachine) {
    return MachineHeadingAction.Fold;
  }
  if (isMachineFailed(machine) || machine.state === MachineState.Offline) {
    return MachineHeadingAction.Retry;
  }
  return machine.state === MachineState.Paused
    ? MachineHeadingAction.Wake
    : MachineHeadingAction.Fold;
}

/**
 * Carries out a navigation key's action through the list owner's handlers.
 * False when the key is left to the owner.
 */
export function applyDroidsListAction<S extends DroidsListState>(
  action: DroidsListKeyAction,
  handlers: DroidsListActionHandlers<S>
): boolean {
  const { update } = handlers;
  switch (action.kind) {
    case DroidsListKeyActionKind.Select:
      handlers.select(action.index);
      return true;
    case DroidsListKeyActionKind.PastStart:
      if (handlers.pastStart) handlers.pastStart();
      else handlers.select(0);
      return true;
    case DroidsListKeyActionKind.PastEnd:
      handlers.pastEnd();
      return true;
    case DroidsListKeyActionKind.ToggleGrouping:
      handlers.toggleGrouping();
      return true;
    case DroidsListKeyActionKind.Ignored:
      return true;
    case DroidsListKeyActionKind.RevealMore: {
      const { scope, count, firstHiddenId } = action.item;
      update((previous) =>
        withMoreRevealed(previous, scope, count, firstHiddenId)
      );
      return true;
    }
    case DroidsListKeyActionKind.LoadOlder:
      handlers.loadOlder?.(action.item);
      return true;
    case DroidsListKeyActionKind.SearchOlder:
      handlers.searchOlder?.();
      return true;
    case DroidsListKeyActionKind.Activate: {
      const heading = action.item;
      if (heading.kind === DroidsListItemKind.Heading) {
        update((previous) =>
          withGroupCollapsed(previous, heading.group, !heading.collapsed)
        );
      } else if (
        getMachineHeadingAction(heading.machine) === MachineHeadingAction.Fold
      ) {
        update((previous) =>
          withMachineCollapsed(previous, heading.machineId, !heading.collapsed)
        );
      } else {
        handlers.connectMachine(heading);
      }
      return true;
    }
    case DroidsListKeyActionKind.Expand:
    case DroidsListKeyActionKind.Collapse: {
      const collapsed = action.kind === DroidsListKeyActionKind.Collapse;
      const target = action.item;
      if (target.kind === DroidsListItemKind.Heading) {
        update((previous) =>
          withGroupCollapsed(previous, target.group, collapsed)
        );
      } else if (target.kind === DroidsListItemKind.MachineHeading) {
        update((previous) =>
          withMachineCollapsed(previous, target.machineId, collapsed)
        );
      } else {
        update((previous) =>
          withDroidExpanded(previous, target.id, !collapsed)
        );
      }
      return true;
    }
    case DroidsListKeyActionKind.Open:
      handlers.open(action.item);
      return true;
    case DroidsListKeyActionKind.Unhandled:
      return false;
    default:
      return assertNever(action);
  }
}

/**
 * A filter lists its matches with every heading open, so a fold would only
 * show once the filter clears; it is ignored instead. Waking or retrying a
 * machine still works.
 */
export function withoutFolding(
  action: DroidsListKeyAction
): DroidsListKeyAction {
  switch (action.kind) {
    case DroidsListKeyActionKind.Activate:
      return action.item.kind === DroidsListItemKind.Heading ||
        getMachineHeadingAction(action.item.machine) ===
          MachineHeadingAction.Fold
        ? { kind: DroidsListKeyActionKind.Ignored }
        : action;
    case DroidsListKeyActionKind.Expand:
    case DroidsListKeyActionKind.Collapse:
      return action.item.kind === DroidsListItemKind.Heading ||
        action.item.kind === DroidsListItemKind.MachineHeading
        ? { kind: DroidsListKeyActionKind.Ignored }
        : action;
    default:
      return action;
  }
}

/** The group whose heading `action` folds or unfolds, if any. */
export function getFoldedGroup(
  action: DroidsListKeyAction
): DroidGroup | undefined {
  switch (action.kind) {
    case DroidsListKeyActionKind.Activate:
    case DroidsListKeyActionKind.Expand:
    case DroidsListKeyActionKind.Collapse:
      return action.item.kind === DroidsListItemKind.Heading
        ? action.item.group
        : undefined;
    default:
      return undefined;
  }
}

/**
 * Whether the droid has a turn to stop: it runs one or waits on the user, or
 * a subagent listed as working or waiting on the user does. One that only
 * waits on background work is listed under Working, yet runs no turn, and
 * the last report of an archived or unreachable subagent is no turn a stop
 * reaches.
 */
export function isDroidRunning(node: DroidNode): boolean {
  return (
    isDroidInTurn(node.droid) ||
    node.group === DroidGroup.NeedsAttention ||
    (node.group === DroidGroup.Working &&
      node.children.some(
        (child) => isActiveDroidGroup(child.group) && isDroidRunning(child)
      ))
  );
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The feedback once a droid is archived, with what became of its computer. */
export function getArchivedFeedback(
  title: string,
  computer: ArchivedComputer
): string {
  const t = getI18n().t;
  if (computer.outcome === ArchivedComputerOutcome.None) {
    return t('common:droidsView.archived', { title });
  }
  const on = { title, computer: safeDroidText(computer.computerName) };
  switch (computer.outcome) {
    case ArchivedComputerOutcome.Deleted:
      return t('common:droidsView.archivedComputerDeleted', on);
    case ArchivedComputerOutcome.Kept:
      return t('common:droidsView.archivedComputerKept', on);
    case ArchivedComputerOutcome.Unsynced:
      return t('common:droidsView.archivedComputerUnsynced', on);
    case ArchivedComputerOutcome.Running:
      return t('common:droidsView.archivedComputerRunning', on);
    case ArchivedComputerOutcome.DeleteFailed:
      return t('common:droidsView.archivedComputerDeleteFailed', {
        ...on,
        error: errorMessage(computer.error),
      });
    default:
      return assertNever(computer);
  }
}

/**
 * A droid row's key hints. Expanding, marking read and stopping show only
 * when they act on the droid: it has subagents or a mission's agents, it is
 * new, or it has a turn to stop.
 */
export function getDroidHints(node: DroidNode, unseen: boolean): string {
  const t = getI18n().t;
  return [
    t('common:droidsView.hintOpen'),
    ...(isExpandable(node) ? [t('common:droidsView.hintExpand')] : []),
    ...(unseen ? [t('common:droidsView.hintMarkRead')] : []),
    t('common:droidsView.hintRename'),
    t('common:droidsView.hintArchive'),
    ...(isDroidRunning(node) ? [t('common:droidsView.hintStop')] : []),
    t('common:droidsView.hintBack'),
  ].join(DROIDS_LIST_SUMMARY_SEPARATOR);
}

/** Adds key hints before the last one, which is always Esc. */
export function insertDroidsHints(
  hints: string,
  extras: readonly string[]
): string {
  if (extras.length === 0) return hints;
  const parts = hints.split(DROIDS_LIST_SUMMARY_SEPARATOR);
  const last = parts.pop();
  return [...parts, ...extras, ...(last === undefined ? [] : [last])].join(
    DROIDS_LIST_SUMMARY_SEPARATOR
  );
}

/**
 * Swaps the last hint, which is always Esc's, for the one that clears a
 * filter.
 */
export function withDroidsEscHint(hints: string): string {
  const parts = hints ? hints.split(DROIDS_LIST_SUMMARY_SEPARATOR) : [];
  return [
    ...parts.slice(0, -1),
    getI18n().t('common:droidsView.hintClearFilter'),
  ].join(DROIDS_LIST_SUMMARY_SEPARATOR);
}

/** Checks that a folder exists on another machine and resolves its path there. */
export async function checkRemoteFolder(
  controller: DaemonSessionController,
  folder: string,
  machineName: string
): Promise<ResolvedFolder> {
  const check = await controller.validateWorkingDirectory(folder);
  if (!check.isValid) {
    return {
      ok: false,
      error: getI18n().t('common:droidsView.folderMissing', {
        folder: safeDroidText(folder),
        machine: safeDroidText(machineName),
      }),
    };
  }
  return { ok: true, cwd: check.resolvedPath ?? folder };
}

export function getMachineFolderKindLabel(kind: MachineFolderKind): string {
  const t = getI18n().t;
  switch (kind) {
    case MachineFolderKind.Default:
      return t('common:droidsView.folderKindDefault');
    case MachineFolderKind.Recent:
      return t('common:droidsView.folderKindRecent');
    case MachineFolderKind.Worktree:
      return t('common:droidsView.folderKindWorktree');
    case MachineFolderKind.ClonedRepo:
      return t('common:droidsView.folderKindClonedRepo');
    default:
      return assertNever(kind);
  }
}

/** Columns a row spends before its title, or a subagent's type: the subagent indent, then the glyph. */
export function getDroidRowTitleOffset(
  item: Extract<DroidsListItem, { kind: DroidsListItemKind.Droid }>
): number {
  return item.depth * DROIDS_LIST_SUBAGENT_INDENT + DROIDS_LIST_GLYPH_WIDTH;
}

/** The model and reasoning level the next droid runs with in its mode. */
export function getNewDroidModel(context: SessionSettingsStoreSnapshot): {
  model: string;
  reasoning: ReasoningEffort | undefined;
  specMode: boolean;
} {
  const specMode = context.interactionMode === DroidInteractionMode.Spec;
  return specMode
    ? {
        model: context.specModeModelId ?? context.modelId ?? '',
        reasoning: context.specModeReasoningEffort ?? context.reasoningEffort,
        specMode,
      }
    : {
        model: context.modelId ?? '',
        reasoning: context.reasoningEffort,
        specMode,
      };
}

/**
 * The model settings a new droid on another machine starts with. A model
 * the machine doesn't offer, typically a custom or BYOK model from this
 * machine's settings, falls back to the machine's default. `fallback` names
 * both models for the notice when the model shown in the status row changed.
 * Nothing changes while the machine's models are unknown.
 */
export function resolveNewDroidModelOnMachine(
  context: NewDroidContext,
  defaults: MachineModelDefaults | undefined
): {
  settings: Partial<NewDroidContext>;
  fallback?: { from: string; to: string };
} {
  if (!defaults || defaults.models.size === 0) return { settings: {} };
  const offered = (modelId: string | null | undefined) =>
    !modelId || defaults.models.has(modelId);
  const defaultModelId =
    defaults.modelId && defaults.models.has(defaults.modelId)
      ? defaults.modelId
      : [...defaults.models.keys()][0];
  const settings: Partial<NewDroidContext> = {};
  if (!offered(context.modelId)) {
    settings.modelId = defaultModelId;
    settings.reasoningEffort = defaults.reasoningEffort;
  }
  if (!offered(context.specModeModelId)) {
    // Spec mode then uses the main model.
    settings.specModeModelId = null;
    settings.specModeReasoningEffort = undefined;
  }
  const before = getNewDroidModel(context).model;
  const after = getNewDroidModel({ ...context, ...settings }).model;
  if (before === after || !after) return { settings };
  return {
    settings,
    fallback: {
      from: getTuiModelDisplayInfo(before).displayName,
      to:
        defaults.models.get(after) ?? getTuiModelDisplayInfo(after).displayName,
    },
  };
}

/**
 * Points a model or reasoning change at the slot the next droid runs with:
 * in Spec mode with its own model, that is the spec slot.
 */
export function toNewDroidModelSettings(
  context: NewDroidContext,
  settings: Partial<NewDroidContext>
): Partial<NewDroidContext> {
  if (
    context.interactionMode !== DroidInteractionMode.Spec ||
    context.specModeModelId == null
  ) {
    return settings;
  }
  const { modelId, reasoningEffort, ...rest } = settings;
  return {
    ...rest,
    ...('modelId' in settings && { specModeModelId: modelId }),
    ...('reasoningEffort' in settings && {
      specModeReasoningEffort: reasoningEffort,
    }),
  };
}

/**
 * An autonomy label's level and the description after its ` · ` or ` - `,
 * which narrow rows drop first.
 */
export function splitAutonomyLabel(text: string): {
  label: string;
  description: string | undefined;
} {
  const [label = text, description] = text.split(/\s[·-]\s/, 2);
  return { label, description };
}

/** The status row above the composer: autonomy on the left, model on the right. */
export function getNewDroidStatusLabels(
  context: SessionSettingsStoreSnapshot
): {
  autonomy: string;
  model: string;
} {
  const t = getI18n().t;
  const autonomy =
    context.autonomyLevel === AutonomyLevel.High
      ? t('common:statusBar.autonomyHigh')
      : context.autonomyLevel === AutonomyLevel.Medium
        ? t('common:statusBar.autonomyMedium')
        : context.autonomyLevel === AutonomyLevel.Low
          ? t('common:statusBar.autonomyLow')
          : `${t('common:statusBar.autonomyOffLabel')}${t('common:statusBar.autonomyOffDescription')}`;
  const { model, reasoning } = getNewDroidModel(context);
  if (!model) return { autonomy, model: '' };
  const { config, displayName } = getTuiModelDisplayInfo(model);
  const reasoningName =
    reasoning && config.supportedReasoningEfforts?.includes(reasoning)
      ? getReasoningEffortDisplayName(reasoning)
      : '';
  const showReasoning =
    reasoningName !== '' &&
    reasoningName !== 'Reasoning disabled' &&
    reasoningName !== 'Dynamic';
  return {
    autonomy,
    model: showReasoning ? `${displayName} (${reasoningName})` : displayName,
  };
}

/**
 * Keys that move focus from the list to the composer: printable input, a raw
 * line feed, pastes and the paste chords. The composer then receives the same
 * event.
 */
export function entersDroidsComposer(event: KeyEvent): boolean {
  return (
    event.kind === KeyEventKind.Paste ||
    plainChar(event) !== undefined ||
    isChar(event, 'v', { fold: true }) ||
    isKey(event, NamedKey.LineFeed, { altFamily: false })
  );
}

/** The folder step's rows: folders, then typing a path, then waking a paused computer. */
export function getFolderPickerItems(
  dialog: FolderPickerDialog,
  machine: MachineEntry | undefined
): FolderPickerItem[] {
  if (dialog.status !== FolderPickerStatus.Ready) return [];
  return [
    ...dialog.folders.map((folder): FolderPickerItem => ({
      kind: FolderPickerItemKind.Folder,
      folder,
    })),
    { kind: FolderPickerItemKind.TypePath },
    ...(!dialog.complete && machine?.state === MachineState.Paused
      ? [{ kind: FolderPickerItemKind.Wake } as const]
      : []),
  ];
}

/**
 * Up to `maxNames` droid titles joined to fit `width` columns, ending with
 * `+N more` for the ones left out. The first title always shows, cut by the
 * caller's row.
 */
export function formatDroidNames(
  droids: readonly Pick<Droid, 'title' | 'firstMessage'>[],
  {
    width = Number.POSITIVE_INFINITY,
    maxNames = Number.POSITIVE_INFINITY,
  }: { width?: number; maxNames?: number }
): string {
  const t = getI18n().t;
  const titles = droids.map(getDroidTitle);
  for (let shown = Math.min(titles.length, maxNames); shown >= 1; shown -= 1) {
    const hidden = titles.length - shown;
    const text = [
      ...titles.slice(0, shown),
      ...(hidden > 0
        ? [t('common:droidsView.moreCount', { count: hidden })]
        : []),
    ].join(', ');
    if (shown === 1 || displayWidth(text) <= width) return text;
  }
  return '';
}

/** The remote droids an exit leaves running, and their machines' names. */
export function summarizeRemoteDroids(remote: DroidsExitImpact['remote']): {
  droids: readonly Droid[];
  machines: string;
} {
  return {
    droids: remote.flatMap(({ droids }) => droids),
    machines: remote
      .map(({ machineName }) => safeDroidText(machineName))
      .join(', '),
  };
}

/** The line printed after exit naming the remote droids that keep running. */
export function formatDroidsExitNotice(
  impact: DroidsExitImpact | null
): string | undefined {
  if (!impact || impact.remote.length === 0) return undefined;
  const { droids, machines } = summarizeRemoteDroids(impact.remote);
  return getI18n().t('common:droidsView.exitNotice', {
    count: droids.length,
    machines,
  });
}

/**
 * The footer's pointer to the Droids view: none while a Missions 1.0 mission
 * on this machine holds the screen. `canOpenDroidsView` says whether the key
 * the footer names opens the view now; without it, the footer still warns
 * about droids waiting on the user.
 */
export function getDroidsFooterHint({
  droidsViewEnabled,
  missionHoldsScreen,
  canOpenDroidsView,
  attentionCount,
  unseenCount,
}: {
  droidsViewEnabled: boolean;
  missionHoldsScreen: boolean;
  canOpenDroidsView: boolean;
  attentionCount: number;
  unseenCount: number;
}): DroidsFooterHint | undefined {
  if (!droidsViewEnabled || missionHoldsScreen) return undefined;
  return { canOpen: canOpenDroidsView, attentionCount, unseenCount };
}

/**
 * The key a footer names for the Droids view: ← opens it only from an
 * untouched draft, while Alt/Option+S also does with text.
 */
export function getDroidsViewHintKey(
  draftUntouched: boolean,
  formatChordLabel: (label: string) => string
): string {
  return draftUntouched
    ? '←'
    : formatChordLabel(getKeyboardChords().droidsViewToggle.label);
}
