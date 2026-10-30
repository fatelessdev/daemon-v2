import { DEFAULT_USER_MISSION_DEFAULT_SETTINGS } from '@factory/common/api/user';
import { SandboxEnvironmentStatus } from '@factory/common/api/v0/environments/enums';
import {
  MissionMachineTargetKind,
  MissionV2SessionKind,
  SessionPrivacyLevel,
} from '@factory/common/session';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import {
  DroidInteractionMode,
  type AutonomyLevel,
} from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  getComputerStartFolder,
  getDefaultComputerWorkingDirectory,
} from '@factory/utils/computers';
import { assertNever } from '@factory/utils/errors';
import { buildWorktreePromptSlug } from '@factory/utils/git';
import {
  buildMissionMachineSnapshot,
  EMPTY_MISSION_MACHINE_SNAPSHOT,
  MissionAgentMachinesKind,
  missionMachineTargetKey,
  summarizeMissionAgentMachines,
} from '@factory/utils/mission';
import { upsertMissionV2SessionTag } from '@factory/utils/session';

import { getCwdErrorMessage } from '@/commands/cwd';
import { DroidsWorktreeSupport } from '@/components/droids-view/enums';
import {
  checkRemoteFolder,
  checkRemoteWorktree,
  getLocalWorktreeSupport,
  getMachineStateLabel,
  isMachineStartable,
  isOtherTargetMachine,
} from '@/components/droids-view/utils';
import { areMissionsHidden } from '@/feature-flags/service';
import { getI18n } from '@/i18n';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { ComputerConnectIntent } from '@/services/daemon/enums';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { MACHINE_HOME_FOLDER } from '@/services/machines/constants';
import { MachineFolderKind, MachineKind } from '@/services/machines/enums';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import { TemplateComputerLaunch } from '@/services/machines/TemplateComputerLaunch';
import type { MachineEntry, MachineFolder } from '@/services/machines/types';
import { MISSIONS_HIDDEN_ENTRY_ERROR } from '@/services/mission/constants';
import { assertMissionV2Access } from '@/services/mission/missionV2Access';
import { canListMissionSessionsElsewhere } from '@/services/mission-v2/mode';
import type {
  MissionLeadChoice,
  MissionLeadEnvironment,
  MissionLeadFolderCheck,
  StartMissionLeadSessionParams,
} from '@/services/mission-v2/types';
import { resolveWorkingDirectoryPath } from '@/utils/sessionCwd';
import { generateUUID } from '@/utils/uuid';

import type { UserMissionDefaultSettings } from '@factory/common/api/user';
import type { MissionMachineTarget } from '@factory/common/session';
import type {
  MissionMachineOption,
  MissionMachineSnapshot,
} from '@factory/utils/mission';

const LOCAL_CHOICE: MissionLeadChoice = {
  kind: MissionMachineTargetKind.Local,
};

/**
 * Where a mission lead can run: this machine, then remote machines, then
 * templates. Without Cloud Sync or Prem, `/missions` lists only this
 * machine's daemon, so a lead started elsewhere could not be found again.
 */
export function getMissionLeadChoices({
  machines,
  templates,
}: {
  machines: readonly MachineEntry[];
  templates: readonly MissionLeadEnvironment[];
}): MissionLeadChoice[] {
  if (!canListMissionSessionsElsewhere()) return [LOCAL_CHOICE];
  return [
    LOCAL_CHOICE,
    ...machines
      .filter((machine) => isOtherTargetMachine(machine))
      .map((machine): MissionLeadChoice => ({
        kind: MissionMachineTargetKind.Computer,
        machine,
      })),
    ...templates.map((template): MissionLeadChoice => ({
      kind: MissionMachineTargetKind.Template,
      template,
    })),
  ];
}

export function isMissionLeadChoiceStartable(
  choice: MissionLeadChoice
): boolean {
  switch (choice.kind) {
    case MissionMachineTargetKind.Local:
      return true;
    case MissionMachineTargetKind.Computer:
      return isMachineStartable(choice.machine);
    case MissionMachineTargetKind.Template:
      return choice.template.status === SandboxEnvironmentStatus.Ready;
    default:
      return assertNever(choice);
  }
}

function missionLeadTarget(choice: MissionLeadChoice): MissionMachineTarget {
  switch (choice.kind) {
    case MissionMachineTargetKind.Local:
      return { kind: MissionMachineTargetKind.Local };
    case MissionMachineTargetKind.Computer:
      return {
        kind: MissionMachineTargetKind.Computer,
        computerId: choice.machine.id,
      };
    case MissionMachineTargetKind.Template:
      return {
        kind: MissionMachineTargetKind.Template,
        templateId: choice.template.id,
      };
    default:
      return assertNever(choice);
  }
}

/**
 * The choice the picker starts on: the user's default template from Mission
 * Defaults when it is ready, otherwise this machine.
 */
export function getDefaultMissionLeadChoiceIndex(
  choices: readonly MissionLeadChoice[],
  userDefaults: UserMissionDefaultSettings | null | undefined
): number {
  const templateId = userDefaults?.defaultTemplate?.templateId;
  const index = choices.findIndex(
    (choice) =>
      choice.kind === MissionMachineTargetKind.Template &&
      choice.template.id === templateId &&
      isMissionLeadChoiceStartable(choice)
  );
  return Math.max(index, 0);
}

/** The machines Mission Defaults may name, as this TUI can reach them. */
export function getMissionMachineOptions(
  machines: readonly MachineEntry[],
  templates: readonly MissionLeadEnvironment[]
): MissionMachineOption[] {
  const t = getI18n().t;
  return [
    ...machines.flatMap((machine): MissionMachineOption[] =>
      machine.computer
        ? [
            {
              name: machine.name,
              target: {
                kind: MissionMachineTargetKind.Computer,
                computerId: machine.computer.id,
              },
              ...(!isMachineStartable(machine) && {
                unavailableReason: getMachineStateLabel(machine),
              }),
            },
          ]
        : []
    ),
    ...templates.map((template): MissionMachineOption => ({
      name: template.name,
      target: {
        kind: MissionMachineTargetKind.Template,
        templateId: template.id,
      },
      ...(template.status !== SandboxEnvironmentStatus.Ready && {
        unavailableReason:
          template.status === SandboxEnvironmentStatus.Failed
            ? t('common:missionDefaults.templateBuildFailed')
            : t('common:missionDefaults.templateBuilding'),
      }),
    })),
  ];
}

/**
 * The machines a new mission's agents may use besides the lead's own. A lead
 * on this machine gets none: it runs inside this TUI, while agents on other
 * machines report to this machine's relay daemon, which does not hold the
 * session. Without Cloud Sync the lead could not list agents on other
 * machines, so the desktop offers none there either.
 */
export function getMissionLeadSnapshot({
  choice,
  machines,
  templates,
  userDefaults,
}: {
  choice: MissionLeadChoice;
  machines: readonly MachineEntry[];
  templates: readonly MissionLeadEnvironment[];
  /** Null for a user who never saved any; undefined until read. */
  userDefaults: UserMissionDefaultSettings | null | undefined;
}): MissionMachineSnapshot {
  if (
    choice.kind === MissionMachineTargetKind.Local ||
    !canListMissionSessionsElsewhere()
  ) {
    return EMPTY_MISSION_MACHINE_SNAPSHOT;
  }
  return buildMissionMachineSnapshot({
    orchestratorTarget: missionLeadTarget(choice),
    localComputerId: undefined,
    userDefaults:
      userDefaults === null
        ? DEFAULT_USER_MISSION_DEFAULT_SETTINGS
        : userDefaults,
    options: getMissionMachineOptions(machines, templates),
  });
}

/** One line saying where the mission's agents can run. */
export function getMissionAgentMachinesSummary(
  choice: MissionLeadChoice,
  snapshot: MissionMachineSnapshot
): string {
  const t = getI18n().t;
  if (choice.kind === MissionMachineTargetKind.Local) {
    // Leads on other machines can only use other machines for agents when
    // sessions can be listed across machines.
    return canListMissionSessionsElsewhere()
      ? t('common:newMission.agentsLocal')
      : t('common:newMission.agentsLeadOnly');
  }
  const agentMachines = summarizeMissionAgentMachines(snapshot);
  let summary: string;
  switch (agentMachines?.kind) {
    case MissionAgentMachinesKind.DefaultAndYours:
      summary = t('common:newMission.agentsDefaultAndYours', {
        count: agentMachines.count,
        defaultMachine: agentMachines.defaultMachine,
      });
      break;
    case MissionAgentMachinesKind.DefaultOnly:
      summary = t('common:newMission.agentsDefaultOnly', {
        defaultMachine: agentMachines.defaultMachine,
      });
      break;
    case MissionAgentMachinesKind.YoursOnly:
      summary = t('common:newMission.agentsYoursOnly', {
        count: agentMachines.count,
      });
      break;
    case undefined:
      summary = t('common:newMission.agentsLeadOnly');
      break;
    default:
      return assertNever(agentMachines);
  }
  return `${summary} ${t('common:newMission.changeInDefaults')}`;
}

/** The tags that make a new session the lead of its own Missions 2.0 mission. */
function getMissionLeadTags(
  sessionId: string,
  { machines, defaultMachineLabel }: MissionMachineSnapshot
) {
  return upsertMissionV2SessionTag(undefined, {
    metadata: {
      kind: MissionV2SessionKind.Orchestrator,
      missionId: sessionId,
      ...(machines.length > 0 && { machines }),
      ...(defaultMachineLabel !== undefined && { defaultMachineLabel }),
    },
  });
}

/** Stable identity of a choice, for list keys. */
export function missionLeadChoiceKey(choice: MissionLeadChoice): string {
  return missionMachineTargetKey(missionLeadTarget(choice));
}

/**
 * Connects a lead's machine as the inventory lists it now, not as the form
 * listed it, so a machine that dropped meanwhile is dialed again.
 */
async function connectMissionLeadMachine(
  machine: MachineEntry,
  connectMachine: StartMissionLeadSessionParams['connectMachine']
): Promise<void> {
  const current =
    getMachineInventory()
      .getState()
      .machines.find(({ id }) => id === machine.id) ?? machine;
  const unreachable = await connectMachine(machine.id, current);
  if (unreachable) {
    throw new MetaError(unreachable, {
      reason: 'mission_lead_machine_unreachable',
    });
  }
}

async function cleanupTemplateLaunch(
  launch: TemplateComputerLaunch,
  sessionId: string
): Promise<void> {
  await launch.cleanup().catch((cause: unknown) => {
    logWarn('[Missions] Could not delete the mission lead computer', {
      sessionId,
      cause,
    });
  });
}

/**
 * The folders a mission lead can start in. On this machine that is this
 * TUI's folder first, then its recent folders and worktrees. A computer is
 * woken first, as the start would, so its recent folders and worktrees are
 * listed too.
 */
export async function listMissionLeadFolders(
  machine: MachineEntry,
  connectMachine: StartMissionLeadSessionParams['connectMachine']
): Promise<MachineFolder[]> {
  if (machine.kind === MachineKind.ThisMachine) {
    const cwd = getAgentWorkingDirectory();
    // This TUI's folder is always known, so the default start stays offered
    // when the recent folders can't be read.
    const recent = await getMachineInventory()
      .listFolders(machine.id)
      .then(
        ({ folders }) => folders,
        (cause: unknown) => {
          logWarn('[Missions] Could not list folders on this machine', {
            cause,
          });
          return [];
        }
      );
    return [
      { path: cwd, kind: MachineFolderKind.Default },
      ...recent.filter(({ path }) => path !== cwd),
    ];
  }
  await connectMissionLeadMachine(machine, connectMachine);
  const { folders, homedir } = await getMachineInventory().listFolders(
    machine.id
  );
  if (!machine.computer) return folders;
  // A connected machine lists only recent and cloned folders; the folder a
  // lead starts in by default always comes first. A BYOM machine's default
  // is `~`, which its recent folders name by the home its daemon reported.
  const home = getDefaultComputerWorkingDirectory(machine.computer);
  const homePaths = new Set([home, MACHINE_HOME_FOLDER]);
  // Recent folders are resolved paths, but $HOME can end in a slash.
  if (home === MACHINE_HOME_FOLDER && homedir) {
    homePaths.add(homedir.replace(/(.)[\\/]+$/, '$1'));
  }
  return [
    { path: home, kind: MachineFolderKind.Default },
    ...folders.filter(({ path }) => !homePaths.has(path)),
  ];
}

/**
 * Checks a folder for the mission lead on its machine, resolving its path
 * there, and whether the lead can start in a new worktree of it. The
 * machine's default folder is where leads always start, so only its worktree
 * support is checked; a failed worktree check offers none.
 */
export async function checkMissionLeadFolder(
  machine: MachineEntry,
  folder: string,
  { isDefault }: { isDefault: boolean }
): Promise<MissionLeadFolderCheck> {
  if (machine.kind === MachineKind.ThisMachine) {
    let cwd = folder;
    if (!isDefault) {
      try {
        cwd = resolveWorkingDirectoryPath(folder);
      } catch (error) {
        return { ok: false, error: getCwdErrorMessage(error) };
      }
    }
    return { ok: true, cwd, support: getLocalWorktreeSupport(cwd) };
  }
  const controller = getMachineInventory().getController(machine.id);
  let cwd = folder;
  if (!isDefault) {
    const resolved = await checkRemoteFolder(
      await controller,
      folder,
      machine.name
    );
    if (!resolved.ok) return resolved;
    cwd = resolved.cwd;
  }
  const support = await controller
    .then((connected) =>
      // The daemon's git lookup doesn't expand `~`. Its home folder row is
      // hidden only when the home is known, so check that same path here.
      checkRemoteWorktree(
        connected,
        cwd === MACHINE_HOME_FOLDER
          ? (connected.getMachineInfo()?.homedir ?? cwd)
          : cwd
      )
    )
    .catch((cause: unknown) => {
      logWarn('[Missions] Could not check worktrees for a lead folder', {
        machineId: machine.id,
        cause,
      });
      return DroidsWorktreeSupport.NotGit;
    });
  return { ok: true, cwd, support };
}
/**
 * The autonomy a new session in `cwd` on the machine starts at: the user's
 * defaults there, which its daemon clamps to the organization's maximum.
 */
async function readMissionLeadAutonomy(
  machineId: string,
  cwd: string
): Promise<AutonomyLevel | undefined> {
  const controller = await getMachineInventory().getController(machineId);
  return (await controller.getDefaultSettings({ cwd })).autonomyLevel;
}

/**
 * Readies the chosen machine and its folder: wakes a computer, or creates a
 * fresh one from a template. A template computer that never got its session
 * is deleted again.
 */
async function prepareMissionLeadMachine({
  sessionId,
  choice,
  cwd,
  connectMachine,
  onProgress,
}: Pick<
  StartMissionLeadSessionParams,
  'sessionId' | 'choice' | 'cwd' | 'connectMachine' | 'onProgress'
>): Promise<{
  machineId: string;
  cwd: string;
  autonomyLevel: AutonomyLevel | undefined;
}> {
  const t = getI18n().t;
  if (choice.kind === MissionMachineTargetKind.Local) {
    const leadCwd = cwd ?? getAgentWorkingDirectory();
    return {
      machineId: LOCAL_MACHINE_ID,
      cwd: leadCwd,
      autonomyLevel: await readMissionLeadAutonomy(LOCAL_MACHINE_ID, leadCwd),
    };
  }
  if (choice.kind === MissionMachineTargetKind.Computer) {
    const { machine } = choice;
    if (!machine.computer) {
      throw new MetaError(t('common:droidsView.machineMissing'));
    }
    onProgress(
      t('common:newMission.progressConnecting', { machine: machine.name })
    );
    await connectMissionLeadMachine(machine, connectMachine);
    const leadCwd = cwd ?? getDefaultComputerWorkingDirectory(machine.computer);
    return {
      machineId: machine.id,
      cwd: leadCwd,
      autonomyLevel: await readMissionLeadAutonomy(machine.id, leadCwd),
    };
  }
  // Unlisted, as the desktop creates it, but kept when idle: this computer
  // holds the mission's working state, so a dormant mission stays resumable.
  const launch = new TemplateComputerLaunch({
    templateId: choice.template.id,
    name: `mission-${sessionId}`,
    keepWhenIdle: true,
  });
  try {
    onProgress(
      t('common:newMission.progressSettingUp', {
        environment: choice.template.name,
      })
    );
    const computer = await launch.prepare();
    onProgress(
      t('common:newMission.progressConnecting', { machine: computer.name })
    );
    await getMachineInventory().connect(
      computer.id,
      ComputerConnectIntent.Wake
    );
    const leadCwd = getComputerStartFolder(computer);
    return {
      machineId: computer.id,
      cwd: leadCwd,
      autonomyLevel: await readMissionLeadAutonomy(computer.id, leadCwd),
    };
  } catch (error) {
    await cleanupTemplateLaunch(launch, sessionId);
    throw error;
  }
}

/**
 * A new lead is a mission entry, so `hide_missions` blocks it even when New
 * Mission opened before the gate turned on. Turns of a running mission check
 * only {@link assertMissionV2Access}, so the gate never interrupts them.
 */
function assertMissionLeadEntryAllowed(): void {
  if (areMissionsHidden()) {
    throw new MetaError(MISSIONS_HIDDEN_ENTRY_ERROR);
  }
  assertMissionV2Access({ tuiEntry: true });
}

/**
 * Checks Missions 2.0 access and returns the create parameters for a lead on
 * this machine that replaces the session on screen. The session must be a
 * private mission lead from its first write: Cloud Sync decides then whether
 * to create its backend row, so a lead tagged only afterwards has none when
 * Cloud Sync is off and Prem stores missions. The parameters carry their own
 * session id because the tag names it as the mission, and the session is
 * created private only when it is created with a given id.
 */
export async function prepareLocalMissionLeadSession() {
  assertMissionLeadEntryAllowed();
  const sessionId = generateUUID();
  return {
    sessionId,
    tags: getMissionLeadTags(sessionId, EMPTY_MISSION_MACHINE_SNAPSHOT),
    privacyLevel: SessionPrivacyLevel.Private,
    initialSettings: { interactionMode: DroidInteractionMode.Mission },
  };
}

/**
 * Starts a mission lead as a session of its own on its machine's daemon,
 * which then owns it; this TUI attaches to it like to any droid. Another
 * machine's daemon also owns the relay its agents report through. A lead on
 * this machine starts this way only in a new worktree, which the daemon
 * creates as the session starts. As on the desktop, only the autonomy is set
 * from the user's defaults on that machine; its daemon picks the lead's model
 * and reasoning.
 */
export async function startMissionLeadSession({
  sessionId,
  title,
  choice,
  snapshot,
  cwd: chosenCwd,
  worktree,
  connectMachine,
  onProgress,
}: StartMissionLeadSessionParams): Promise<void> {
  const t = getI18n().t;
  assertMissionLeadEntryAllowed();
  const { machineId, cwd, autonomyLevel } = await prepareMissionLeadMachine({
    sessionId,
    choice,
    cwd: chosenCwd,
    connectMachine,
    onProgress,
  });
  onProgress(t('common:newMission.progressStarting'));
  const adapter = getTuiDaemonAdapter();
  // A failed start may still have reached the daemon, so a template computer
  // is kept from here on rather than deleted under a session that started.
  try {
    await adapter.initializeTuiSession({
      sessionId,
      machineId,
      cwd,
      // Agents inherit the lead's autonomy, so without it every agent asks.
      autonomyLevel,
      interactionMode: DroidInteractionMode.Mission,
      title,
      // Missions are always private, as on the desktop. The daemon stamps
      // its transcript private from the tag alone, but Cloud Sync only gets
      // an explicit level.
      privacyLevel: SessionPrivacyLevel.Private,
      tags: getMissionLeadTags(sessionId, snapshot),
      ...(worktree && {
        worktree: {
          ...worktree,
          promptSlug: buildWorktreePromptSlug(title),
        },
      }),
    });
  } catch (error) {
    if (choice.kind === MissionMachineTargetKind.Template) {
      logWarn(
        '[Missions] Kept the mission lead computer after a failed start',
        {
          sessionId,
          computerId: machineId,
        }
      );
    }
    throw error;
  }
  adapter.registerMissionSession(sessionId, machineId);
}
