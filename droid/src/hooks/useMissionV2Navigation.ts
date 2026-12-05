import { useCallback, useMemo, useRef, useState } from 'react';

import { JsonRpcRequestError } from '@factory/daemon-sdk';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import { getNextAutonomyLevelInCycle } from '@factory/utils/autonomy';
import { isByomProvider } from '@factory/utils/computers';

import { ArchiveComputerEffect } from '@/components/droids-view/enums';
import {
  createDroidsListState,
  errorMessage,
  getArchiveComputerEffect,
  getArchivedFeedback,
  getDroidMachineName,
  getDroidTitle,
  getListedDroidNodes,
  getListedDroids,
  getStopConfirmMessage,
  isDroidRunning,
  withDroidExpanded,
} from '@/components/droids-view/utils';
import {
  MissionRosterDialogKind,
  type MissionSettingsRow,
} from '@/components/mission-roster/enums';
import type {
  MissionLeadSettings,
  MissionSettingsView,
  MissionRosterArchiveDialog,
  MissionRosterDialog,
  MissionRosterListState,
  MissionRosterRenameDialog,
  MissionRosterStopDialog,
} from '@/components/mission-roster/types';
import { getMissionRosterLeadItems } from '@/components/mission-roster/utils';
import type { MissionRosterModel } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { DelegationCore } from '@/services/delegation/DelegationCore';
import { DROIDS_VIEW_LOADING_SESSION_DELAY_MS } from '@/services/droids-view/constants';
import {
  archiveDroid,
  archiveDroidOnDeletedComputer,
  recordMissionAgentRename,
  renameDroid,
  stopDroid,
} from '@/services/droids-view/droidActions';
import type { DroidScreenSwitches } from '@/services/droids-view/DroidScreenSwitches';
import { getRemoteDaemonMachineId } from '@/services/droids-view/droidState';
import {
  ArchivedComputerOutcome,
  DroidGroup,
  DroidOpenPhase,
} from '@/services/droids-view/enums';
import type {
  DroidActionTarget,
  DroidNode,
  DroidOpening,
  DroidSwitchPreparation,
} from '@/services/droids-view/types';
import type { MachineEntry } from '@/services/machines/types';
import {
  getBusyReason,
  isMachineOffline,
  resolveAgentMachine,
  syncMissionAgentArchive,
} from '@/services/mission-v2/archive';
import { MissionAgentMachineReach } from '@/services/mission-v2/enums';
import type { MissionAgentRosterEntry } from '@/services/mission-v2/types';
import { getSettingsService } from '@/services/SettingsService';

import type { AutonomyLevel } from '@factory/droid-sdk-core/protocol/shared';

/**
 * Archived agents start folded under the rest, as do a session's finished
 * subagents: they are done unless the session resumes them.
 */
function createMissionRosterListState(
  leadId: string | null,
  isSession: boolean
): MissionRosterListState {
  return {
    ...createDroidsListState(),
    collapsedGroups: new Set(
      isSession
        ? [DroidGroup.Ready, DroidGroup.Archived]
        : [DroidGroup.Archived]
    ),
    leadId,
    query: '',
  };
}

/**
 * Whether ArchiveAgent would archive `agent` on the server alone, leaving
 * its machine be: its computer is gone, or stopped as a dial that doesn't
 * wake it confirms, or it is a BYOM machine whose daemon isn't connected to
 * the relay. `checksLastReport` when that machine may still hold the
 * agent's work, so its last report stands in for its live state.
 */
async function resolveServerOnlyArchive(
  agent: MissionAgentRosterEntry
): Promise<{ checksLastReport: boolean } | undefined> {
  const machine = await resolveAgentMachine(agent.computerId);
  if (machine.reach === MissionAgentMachineReach.Gone) {
    return { checksLastReport: false };
  }
  if (machine.reach === MissionAgentMachineReach.Stopped) {
    return { checksLastReport: true };
  }
  const { computer } = machine;
  if (!computer || !isByomProvider(computer.providerType)) return undefined;
  try {
    await new DelegationCore(computer).connect();
    return undefined;
  } catch (error) {
    if (isMachineOffline(error)) return { checksLastReport: true };
    throw error;
  }
}

/** A change the composer's chords make to an orchestrator's settings. */
type LeadChordSettings = Pick<
  MissionLeadSettings,
  'modelId' | 'reasoningEffort' | 'autonomyLevel'
>;

/** A chord's change to an orchestrator's settings, and the orchestrator it is for. */
interface QueuedLeadSettings {
  sessionId: string;
  change: LeadChordSettings;
  /** Resolve the promises of the changes merged into this one. */
  settle: ((saved: boolean) => void)[];
}

function settleQueued(entry: QueuedLeadSettings | undefined, saved: boolean) {
  for (const resolve of entry?.settle ?? []) resolve(saved);
}

interface UseMissionV2NavigationParams {
  model: MissionRosterModel | null;
  currentSessionId: string | null;
  /**
   * Puts a session on screen as the Droids view's picks do, the newest pick
   * winning, after `prepare`; resolves false when it didn't open, or when
   * `stillWanted` returns false before it takes the screen.
   */
  switchToSession: (
    sessionId: string,
    onFailed: (error: unknown) => void,
    prepare: DroidSwitchPreparation,
    stillWanted: () => boolean
  ) => Promise<boolean>;
  /** Owns the screen: ranks the roster's opens among its picks. */
  screenSwitches: DroidScreenSwitches;
  /**
   * Routes a participant's calls to the machine that runs it, and keeps it
   * running while another participant is on screen.
   */
  registerSession: (sessionId: string, machineId: string) => void;
  /** Resolves to why a remote machine can't be reached, or undefined. */
  connectMachine: (
    machineId: string,
    machine: MachineEntry | undefined
  ) => Promise<string | undefined>;
  /** Template names by id, which the agents' template computers go by. */
  templateNames: ReadonlyMap<string, string>;
  /** Loads the templates behind `templateNames`, unless they are fresh. */
  loadTemplates: () => Promise<void>;
  /** Closes the roster once the chosen session is on screen. */
  onOpened: () => void;
}

/** A participant's machine, as the roster's rows name it. */
function getParticipantMachineName(
  {
    model,
    templateNames,
  }: Pick<UseMissionV2NavigationParams, 'model' | 'templateNames'>,
  machineId: string
): string {
  return getDroidMachineName(
    machineId,
    model?.machinesById.get(machineId),
    templateNames
  );
}

/**
 * Moves between the participants of the roster on screen. Holds the
 * roster's list state, so the pane and the full screen share selection,
 * folds and the filter, and starts over under another lead. What it returns
 * changes only with what the roster shows, so callers can memoize on it.
 */
export function useMissionV2Navigation(params: UseMissionV2NavigationParams) {
  const { model, currentSessionId, templateNames } = params;
  // The callbacks read the latest params, so callers may pass new ones on
  // every render.
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const leadId = model?.roster.lead.droid.sessionId ?? null;
  const isSession = model !== null && model.identity === null;
  const [storedList, setStoredList] = useState(() =>
    createMissionRosterListState(leadId, isSession)
  );
  const [feedback, setFeedback] = useState<string>();
  const [dialog, setDialog] = useState<MissionRosterDialog>();
  /**
   * A mission's settings, while they take the roster's place, and the setting
   * whose picker takes theirs.
   */
  const [settings, setSettings] = useState<MissionSettingsView>();
  /**
   * A settings change is saving, so the settings take no changes. It outlives
   * the roster closing, as the change still lands, and a second one built on
   * the tags from before it would undo it.
   */
  const [settingsSaving, setSettingsSaving] = useState(false);
  const settingsSavingRef = useRef(false);
  /** An orchestrator settings change saving or waiting to, and the orchestrator it is for. */
  const savingChangeRef = useRef<QueuedLeadSettings>(undefined);
  const queuedChangeRef = useRef<QueuedLeadSettings>(undefined);
  /** A rename is saving, so the dialog takes no keys. */
  const [saving, setSaving] = useState(false);
  /** The rename dialog whose save is under way, which only it finishes. */
  const savingRef = useRef<MissionRosterRenameDialog | undefined>(undefined);
  /** Participants whose stop is under way, which another stop leaves be. */
  const stoppingRef = useRef(new Set<string>());
  /** Agents whose archive is under way, which another archive leaves be. */
  const archivingRef = useRef(new Set<string>());
  const [opening, setOpening] = useState<DroidOpening & { title: string }>();
  /** The pick that showed the opening row, which only it changes. */
  const openingPickRef = useRef<object | null>(null);
  const leadIdRef = useRef(leadId);
  leadIdRef.current = leadId;
  const isSessionRef = useRef(isSession);
  isSessionRef.current = isSession;
  // Bumped each time the roster closes, so no pick switches after it.
  const openGenerationRef = useRef(0);
  // The session on screen when the roster's first pick started, and the
  // picks since, which may take the screen in turn. Another session on
  // screen means the user moved elsewhere, and no pick switches after that.
  const pickScreensRef = useRef(new Set<string>());
  const list = useMemo(
    () =>
      storedList.leadId === leadId
        ? storedList
        : createMissionRosterListState(leadId, isSession),
    [storedList, leadId, isSession]
  );

  const updateList = useCallback(
    (update: (previous: MissionRosterListState) => MissionRosterListState) => {
      setStoredList((previous) =>
        update(
          previous.leadId === leadIdRef.current
            ? previous
            : createMissionRosterListState(
                leadIdRef.current,
                isSessionRef.current
              )
        )
      );
    },
    []
  );

  /**
   * Clears the filter, expands the session on screen so its Task subagents
   * list under it, as the Droids view opens, and selects the lead, or the
   * first agent when the lead has no row; then reloads the roster and the
   * template names over its machines. Runs each time the roster opens, but
   * not when the pane hands over to the full screen.
   */
  const prepare = useCallback(() => {
    const { model: shown, currentSessionId: onScreen } = paramsRef.current;
    if (!shown) return;
    setFeedback(undefined);
    setDialog(undefined);
    setSettings(undefined);
    updateList((previous) => {
      const opened = {
        ...previous,
        query: '',
        selectedId:
          getMissionRosterLeadItems(
            shown,
            shown.roster.lead,
            previous,
            onScreen,
            paramsRef.current.templateNames
          )[0]?.id ?? shown.roster.sections[0]?.nodes[0]?.droid.sessionId,
      };
      return onScreen ? withDroidExpanded(opened, onScreen, true) : opened;
    });
    shown.refresh();
    void paramsRef.current.loadTemplates();
  }, [updateList]);

  /**
   * Opens a participant as the Droids view opens a droid: the switch ranks
   * it among picks, so a later pick wins, and first connects to its machine.
   * Once that takes a moment, its row says whether it waits on its machine
   * or its session. The roster closes once it is on screen, unless a later
   * pick is still switching; it stays open with the reason when it can't.
   */
  const open = useCallback(async (node: DroidNode): Promise<void> => {
    const { droid } = node;
    const { sessionId } = droid;
    const {
      model: shown,
      currentSessionId: openedFrom,
      switchToSession,
      registerSession,
      connectMachine,
    } = paramsRef.current;
    if (sessionId === openedFrom) {
      paramsRef.current.onOpened();
      return;
    }
    const generation = openGenerationRef.current;
    const screens = pickScreensRef.current;
    if (screens.size === 0 && openedFrom) screens.add(openedFrom);
    screens.add(sessionId);
    const stillWanted = () => {
      const onScreen = paramsRef.current.currentSessionId;
      return (
        generation === openGenerationRef.current &&
        onScreen !== null &&
        pickScreensRef.current.has(onScreen)
      );
    };
    const t = getI18n().t;
    const pick = {};
    const title = getDroidTitle(droid);
    const remoteMachineId = getRemoteDaemonMachineId(droid.machineId);
    let phase = remoteMachineId
      ? DroidOpenPhase.Connecting
      : DroidOpenPhase.Loading;
    let showOpening: ReturnType<typeof setTimeout> | undefined;
    const prepareSwitch: DroidSwitchPreparation = async (isNewest) => {
      // A later pick owns the opening row.
      showOpening = setTimeout(() => {
        if (!isNewest()) return;
        openingPickRef.current = pick;
        setOpening({ sessionId, title, phase });
      }, DROIDS_VIEW_LOADING_SESSION_DELAY_MS);
      if (remoteMachineId) {
        const unreachable = await connectMachine(
          remoteMachineId,
          shown?.machinesById.get(remoteMachineId)
        );
        // A participant picked while this machine connected wins the screen.
        if (!isNewest() || !stillWanted()) return false;
        if (unreachable) {
          setFeedback(unreachable);
          return false;
        }
        phase = DroidOpenPhase.Loading;
        if (openingPickRef.current === pick) {
          setOpening({ sessionId, title, phase });
        }
      }
      // The roster may have forgotten it since listing it, and an unrouted
      // session opens on this machine's daemon.
      registerSession(sessionId, droid.machineId);
      // A Task parent left for its subagent would otherwise close mid-turn.
      const lead = shown?.roster.lead.droid;
      if (lead?.sessionId === openedFrom) {
        registerSession(lead.sessionId, lead.machineId);
      }
      return true;
    };
    setFeedback(undefined);
    try {
      const opened = await switchToSession(
        sessionId,
        (error) => {
          setFeedback(
            t('common:missionRoster.openFailed', {
              error: errorMessage(error),
            })
          );
        },
        prepareSwitch,
        stillWanted
      );
      // A later pick closes the roster once that pick is on screen.
      if (opened && !paramsRef.current.screenSwitches.isNewestPickPending()) {
        paramsRef.current.onOpened();
      }
    } finally {
      clearTimeout(showOpening);
      if (openingPickRef.current === pick) {
        openingPickRef.current = null;
        setOpening(undefined);
      }
    }
  }, []);

  /**
   * Drops the opens in progress: they no longer switch the screen, though
   * their machines may still connect, and nothing waits on them any more.
   */
  const dropPicks = useCallback(() => {
    openGenerationRef.current += 1;
    pickScreensRef.current = new Set();
    openingPickRef.current = null;
    setOpening(undefined);
    paramsRef.current.screenSwitches.notePicksChanged();
  }, []);

  /**
   * Drops the opens in progress, any dialog, the rename saving in it, and the
   * mission's settings as the roster closes.
   */
  const cancel = useCallback(() => {
    dropPicks();
    savingRef.current = undefined;
    setSaving(false);
    setDialog(undefined);
    setSettings(undefined);
  }, [dropPicks]);

  /**
   * Shows a dialog, which wins over an open still switching, so the roster
   * doesn't close under it.
   */
  const openDialog = useCallback(
    (next: MissionRosterDialog) => {
      dropPicks();
      setDialog(next);
    },
    [dropPicks]
  );

  /**
   * Ctrl+K asks before stopping a participant, or says why it can't. Every
   * participant reads as started elsewhere, so the Droids view's warning
   * that the stop affects everyone would only add noise here.
   */
  const openStop = useCallback(
    (node: DroidNode) => {
      const t = getI18n().t;
      const { droid } = node;
      if (archivingRef.current.has(droid.sessionId)) return;
      if (stoppingRef.current.has(droid.sessionId)) return;
      const title = getDroidTitle(droid);
      const machine = getParticipantMachineName(
        paramsRef.current,
        droid.machineId
      );
      // Its machine has to connect first, which only Enter does. An archived
      // agent runs nothing, so it reads as not running below.
      if (node.group === DroidGroup.Unavailable) {
        setFeedback(t('common:droidsView.stopUnreachable', { title, machine }));
        return;
      }
      if (!isDroidRunning(node)) {
        setFeedback(t('common:droidsView.notRunning', { title }));
        return;
      }
      openDialog({
        kind: MissionRosterDialogKind.Stop,
        target: { sessionId: droid.sessionId, machineId: droid.machineId },
        title,
        // A local row has a machine name too, which the question leaves out.
        message:
          droid.sessionId === leadIdRef.current
            ? t('common:missionRoster.stopLeadConfirm')
            : getStopConfirmMessage(
                title,
                isSessionRef.current,
                droid.machineId === LOCAL_MACHINE_ID ? undefined : machine
              ),
      });
    },
    [openDialog]
  );

  /** Ctrl+R: the mission's title from the lead's row, else the agent's. */
  const openRename = useCallback(
    ({ droid }: DroidNode) => {
      const missionTitle =
        droid.sessionId === leadIdRef.current
          ? paramsRef.current.model?.missionTitle
          : undefined;
      const initial = missionTitle ?? droid.title;
      openDialog({
        kind: MissionRosterDialogKind.Rename,
        target: { sessionId: droid.sessionId, machineId: droid.machineId },
        title: missionTitle ?? getDroidTitle(droid),
        initial,
        value: initial,
      });
    },
    [openDialog]
  );

  /**
   * Ctrl+X asks before archiving an agent, or says why it can't: a subagent
   * goes with its parent, and an archived agent stays listed, last among
   * the rest. So, unlike the Droids view's, the question doesn't say the
   * agent leaves the list.
   */
  const openArchive = useCallback(
    (node: DroidNode) => {
      const t = getI18n().t;
      const { droid } = node;
      if (archivingRef.current.has(droid.sessionId)) return;
      const title = getDroidTitle(droid);
      if (droid.parentSessionId !== null) {
        setFeedback(t('common:droidsView.archiveSubagent', { title }));
        return;
      }
      if (droid.archived) {
        setFeedback(
          t('common:workstreamControlAgents.alreadyArchived', { title })
        );
        return;
      }
      const running = isDroidRunning(node);
      const on = {
        title,
        machine: getParticipantMachineName(paramsRef.current, droid.machineId),
      };
      // Archiving the orchestrator archives the workstream, as the
      // Workstreams list does.
      const isLead =
        paramsRef.current.model?.roster.lead.droid.sessionId ===
        droid.sessionId;
      const confirm = isLead
        ? t(
            running
              ? 'common:missions.archiveStopConfirmPrompt'
              : 'common:missions.archiveConfirmPrompt',
            { title }
          )
        : droid.machineId === LOCAL_MACHINE_ID
          ? running
            ? t('common:droidsView.archiveRunningConfirm', { title })
            : t('common:workstreamControlAgents.archiveConfirm', { title })
          : running
            ? t('common:droidsView.archiveRunningConfirmOn', on)
            : t('common:workstreamControlAgents.archiveConfirmOn', on);
      openDialog({
        kind: MissionRosterDialogKind.Archive,
        target: { sessionId: droid.sessionId, machineId: droid.machineId },
        title,
        question: confirm,
        computer: getArchiveComputerEffect(
          paramsRef.current.model?.machinesById.get(droid.machineId)
        ),
      });
    },
    [openDialog]
  );

  /** The rename dialog's edited title. */
  const setRenameValue = useCallback((value: string) => {
    setDialog((previous) =>
      previous?.kind === MissionRosterDialogKind.Rename
        ? { ...previous, value }
        : previous
    );
  }, []);

  /** Shows the mission's settings, which win over an open still switching. */
  const openSettings = useCallback(() => {
    dropPicks();
    setDialog(undefined);
    setFeedback(undefined);
    setSettings({});
  }, [dropPicks]);

  const closeSettings = useCallback(() => {
    setFeedback(undefined);
    setSettings(undefined);
  }, []);

  const openSettingsPicker = useCallback((picker: MissionSettingsRow) => {
    setFeedback(undefined);
    setSettings({ picker });
  }, []);

  const closeSettingsPicker = useCallback(() => setSettings({}), []);

  const connectMachine = useCallback(
    (machineId: string, machine: MachineEntry | undefined) =>
      paramsRef.current.connectMachine(machineId, machine),
    []
  );

  /**
   * Connects to a participant's machine before acting on it; resolves false,
   * with the reason as feedback, when it can't be reached.
   */
  const connectTarget = useCallback(
    async (target: DroidActionTarget): Promise<boolean> => {
      const remoteMachineId = getRemoteDaemonMachineId(target.machineId);
      if (!remoteMachineId) return true;
      const unreachable = await paramsRef.current.connectMachine(
        remoteMachineId,
        paramsRef.current.model?.machinesById.get(remoteMachineId)
      );
      if (unreachable) setFeedback(unreachable);
      return unreachable === undefined;
    },
    []
  );

  /**
   * Puts a participant on screen for a stop that closes the one there, as
   * `open` does but leaving the roster open on the stop's outcome.
   */
  const showSession = useCallback(async (sessionId: string) => {
    const { switchToSession, registerSession } = paramsRef.current;
    const opened = await switchToSession(
      sessionId,
      () => {},
      async () => {
        // The roster may have forgotten it since listing it, and an unrouted
        // session opens on this machine's daemon.
        const roster = paramsRef.current.model?.roster;
        const listed =
          roster &&
          [roster.lead.droid, ...getListedDroids(roster.sections)].find(
            (droid) => droid.sessionId === sessionId
          );
        registerSession(sessionId, listed?.machineId ?? LOCAL_MACHINE_ID);
        return true;
      },
      () => true
    );
    return opened;
  }, []);

  /**
   * Stops the participant the stop dialog asked about, and says how it went.
   * Resolves true once it stopped.
   */
  const stop = useCallback(
    async ({ target, title }: MissionRosterStopDialog): Promise<boolean> => {
      const t = getI18n().t;
      setDialog(undefined);
      const stopping = stoppingRef.current;
      if (stopping.has(target.sessionId)) return false;
      stopping.add(target.sessionId);
      try {
        if (!(await connectTarget(target))) return false;
        await stopDroid(target, { showSession });
        setFeedback(t('common:missionRoster.stopped', { title }));
        return true;
      } catch (error) {
        setFeedback(
          t('common:droidsView.stopFailed', {
            title,
            error: errorMessage(error),
          })
        );
        return false;
      } finally {
        stopping.delete(target.sessionId);
        paramsRef.current.model?.refresh();
      }
    },
    [connectTarget, showSession]
  );

  /**
   * Archives the agent the archive dialog asked about as the Droids view
   * does, stopping it first while it runs, then writes the archive to the
   * server the mission's roster is listed from, and says how it went.
   * Resolves true once the agent is archived.
   */
  const archive = useCallback(
    async ({
      target,
      title,
      computer,
    }: MissionRosterArchiveDialog): Promise<boolean> => {
      const t = getI18n().t;
      setDialog(undefined);
      // The roster on screen may be another session's by the time the
      // archive lands, which still goes to this mission's server.
      const identity = paramsRef.current.model?.identity;
      const archiving = archivingRef.current;
      if (archiving.has(target.sessionId)) return false;
      archiving.add(target.sessionId);
      try {
        // A deleted computer's agent is archived on the server alone.
        if (computer.effect === ArchiveComputerEffect.ComputerDeleted) {
          const archived = await archiveDroidOnDeletedComputer(target);
          setFeedback(getArchivedFeedback(title, archived));
          return true;
        }
        // As ArchiveAgent does, an agent its machine can't be asked about
        // without a wake is archived on the server alone, refused while it
        // last reported work or a question. A computer the archive deletes
        // is woken instead, as in the Droids view: deleting it first checks
        // what else runs there.
        const listedAgent =
          identity &&
          target.machineId !== LOCAL_MACHINE_ID &&
          computer.effect !== ArchiveComputerEffect.DeletesComputer
            ? paramsRef.current.model?.listedAgents.get(target.sessionId)
            : undefined;
        const serverOnly =
          listedAgent && (await resolveServerOnlyArchive(listedAgent));
        if (identity && listedAgent && serverOnly) {
          if (serverOnly.checksLastReport && getBusyReason(listedAgent)) {
            setFeedback(
              t('common:workstreamControlAgents.archiveMachineDownBusy', {
                title,
              })
            );
            return false;
          }
          const sync = await syncMissionAgentArchive(
            identity,
            target.sessionId,
            { archived: true }
          );
          setFeedback(
            sync.synced
              ? getArchivedFeedback(title, {
                  outcome: ArchivedComputerOutcome.None,
                })
              : t('common:droidsView.archiveFailed', {
                  title,
                  error: sync.reason,
                })
          );
          return sync.synced;
        }
        if (!(await connectTarget(target))) return false;
        // Checked again on confirm, after waking its machine: the agent may
        // have started or stopped working while the dialog was open. A list
        // that lags still only fails the archive, as the daemon refuses an
        // unforced one mid-turn.
        const listed = paramsRef.current.model;
        const isLead = listed?.roster.lead.droid.sessionId === target.sessionId;
        const node = isLead
          ? listed.roster.lead
          : listed
            ? getListedDroidNodes(listed.roster.sections).find(
                ({ droid }) => droid.sessionId === target.sessionId
              )
            : undefined;
        const archived = await archiveDroid(target, {
          running: node !== undefined && isDroidRunning(node),
          showSession,
        });
        const archivedFeedback = getArchivedFeedback(title, archived);
        // The orchestrator isn't among the agents the mission records.
        const sync =
          identity && !isLead
            ? await syncMissionAgentArchive(identity, target.sessionId, {
                archived: true,
              })
            : undefined;
        setFeedback(
          sync?.synced === false
            ? t('common:workstreamControlAgents.archiveNotSynced', {
                archived: archivedFeedback,
                reason: sync.reason,
              })
            : archivedFeedback
        );
        return true;
      } catch (error) {
        setFeedback(
          t('common:droidsView.archiveFailed', {
            title,
            error: errorMessage(error),
          })
        );
        return false;
      } finally {
        archiving.delete(target.sessionId);
        paramsRef.current.model?.refresh();
      }
    },
    [connectTarget, showSession]
  );

  /**
   * Saves the rename dialog's title; an empty or unchanged one closes it
   * without saving, as does a machine that can't be reached, which says why.
   * The dialog stays open with the reason when the rename itself fails.
   * Every participant is a mission session, renamed on the backend too, and
   * an agent's new title is also recorded with the orchestrator.
   */
  const rename = useCallback(
    async (renaming: MissionRosterRenameDialog) => {
      const { target, title, initial, value } = renaming;
      const newTitle = value.trim();
      // The lead's prefill may be the "Orchestrator" placeholder, which
      // must not become the mission's name.
      if (!newTitle || newTitle === initial.trim()) {
        setDialog(undefined);
        return;
      }
      // A roster closed meanwhile may show a later dialog, which this save
      // leaves alone.
      const isCurrent = () => savingRef.current === renaming;
      savingRef.current = renaming;
      setSaving(true);
      try {
        if (await connectTarget(target)) {
          await renameDroid(target, newTitle, { missionSession: true });
          const lead = paramsRef.current.model?.roster.lead.droid;
          if (lead && lead.sessionId !== target.sessionId) {
            void recordMissionAgentRename({
              orchestrator: lead,
              agentSessionId: target.sessionId,
              title: newTitle,
            });
          }
          paramsRef.current.model?.refresh();
        }
        if (isCurrent()) setDialog(undefined);
      } catch (error) {
        if (!isCurrent()) return;
        setFeedback(
          getI18n().t('common:droidsView.renameFailed', {
            title,
            error: errorMessage(error),
          })
        );
      } finally {
        if (isCurrent()) {
          savingRef.current = undefined;
          setSaving(false);
        }
      }
    },
    [connectTarget]
  );

  /**
   * Changes the orchestrator's settings on its machine, connecting to it
   * first, and in this client's copy of it; feedback says why when it fails.
   * Resolves whether the machine took the change: a change made while
   * another saves is dropped.
   */
  const saveSettings = useCallback(
    async (change: MissionLeadSettings): Promise<boolean> => {
      const lead = paramsRef.current.model?.roster.lead.droid;
      if (!lead || settingsSavingRef.current) return false;
      settingsSavingRef.current = true;
      setSettingsSaving(true);
      setFeedback(undefined);
      try {
        const { sessionId, machineId } = lead;
        if (!(await connectTarget({ sessionId, machineId }))) return false;
        await getTuiDaemonAdapter().updateSessionSettings({
          sessionId,
          ...change,
        });
        return true;
      } catch (error) {
        // A daemon rejection says why, such as the organization's model policy.
        const reason =
          error instanceof JsonRpcRequestError
            ? error.error.message.trim()
            : '';
        setFeedback(reason || getI18n().t('common:missionSettings.saveFailed'));
        return false;
      } finally {
        settingsSavingRef.current = false;
        setSettingsSaving(false);
      }
    },
    [connectTarget]
  );

  /**
   * Queues a change to the orchestrator's settings, `next` building it from
   * the one saving or waiting to. Changes made while one saves add up to one
   * saved once it lands, as the orchestrator drops a change made while
   * another saves. A change belongs to the orchestrator it was made on, and
   * is dropped once another one shows or its machine refuses the one before.
   * Resolves whether the change was saved.
   */
  const queueChange = useCallback(
    (
      next: (pending: LeadChordSettings) => LeadChordSettings
    ): Promise<boolean> => {
      const shownLeadId = () =>
        paramsRef.current.model?.roster.lead.droid.sessionId;
      const sessionId = shownLeadId();
      if (!sessionId) return Promise.resolve(false);
      const { promise, resolve } = Promise.withResolvers<boolean>();
      const forShown = (entry: QueuedLeadSettings | undefined) =>
        entry?.sessionId === sessionId ? entry : undefined;
      const queued = forShown(queuedChangeRef.current);
      if (!queued) settleQueued(queuedChangeRef.current, false);
      queuedChangeRef.current = {
        sessionId,
        change: {
          ...queued?.change,
          ...next({
            ...forShown(savingChangeRef.current)?.change,
            ...queued?.change,
          }),
        },
        settle: [...(queued?.settle ?? []), resolve],
      };
      if (savingChangeRef.current) return promise;
      void (async () => {
        try {
          // saveSettings writes to the orchestrator showing when it starts.
          for (
            let target = queuedChangeRef.current;
            target && target.sessionId === shownLeadId();
            target = queuedChangeRef.current
          ) {
            queuedChangeRef.current = undefined;
            savingChangeRef.current = target;
            const saved = await saveSettings(target.change);
            settleQueued(target, saved);
            if (!saved) break;
          }
        } finally {
          settleQueued(savingChangeRef.current, false);
          settleQueued(queuedChangeRef.current, false);
          queuedChangeRef.current = undefined;
          savingChangeRef.current = undefined;
        }
      })();
      return promise;
    },
    [saveSettings]
  );
  /**
   * Changes the orchestrator's settings once any change saving lands;
   * resolves whether it was saved.
   */
  const changeSettings = useCallback(
    (change: LeadChordSettings) => queueChange(() => change),
    [queueChange]
  );

  /** Steps the orchestrator's autonomy past `shown`, or past the step saving or waiting to. */
  const cycleAutonomy = useCallback(
    (shown: AutonomyLevel) =>
      queueChange((pending) => ({
        autonomyLevel: getNextAutonomyLevelInCycle(
          pending.autonomyLevel ?? shown,
          getSettingsService().getMaxAutonomyLevel()
        ),
      })),
    [queueChange]
  );

  return useMemo(
    () => ({
      model,
      currentSessionId,
      templateNames,
      list,
      updateList,
      feedback,
      setFeedback,
      opening,
      // The line says the session loads, not that its machine connects.
      loadingTitle:
        opening?.phase === DroidOpenPhase.Loading ? opening.title : undefined,
      prepare,
      open,
      cancel,
      connectMachine,
      dialog,
      setDialog,
      openStop,
      openRename,
      openArchive,
      saving,
      stop,
      showSession,
      rename,
      setRenameValue,
      archive,
      settings,
      openSettings,
      closeSettings,
      openSettingsPicker,
      closeSettingsPicker,
      settingsSaving,
      saveSettings,
      changeSettings,
      cycleAutonomy,
    }),
    [
      model,
      currentSessionId,
      templateNames,
      list,
      updateList,
      feedback,
      opening,
      prepare,
      open,
      cancel,
      connectMachine,
      dialog,
      openStop,
      openRename,
      openArchive,
      saving,
      stop,
      showSession,
      rename,
      setRenameValue,
      archive,
      settings,
      openSettings,
      closeSettings,
      openSettingsPicker,
      closeSettingsPicker,
      settingsSaving,
      saveSettings,
      changeSettings,
      cycleAutonomy,
    ]
  );
}
