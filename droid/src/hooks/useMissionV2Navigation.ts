import { useCallback, useMemo, useRef, useState } from 'react';

import { JsonRpcRequestError } from '@factory/daemon-sdk';

import {
  createDroidsListState,
  errorMessage,
  getDroidTitle,
} from '@/components/droids-view/utils';
import type { MissionSettingsRow } from '@/components/mission-roster/enums';
import type {
  MissionLeadSettings,
  MissionSettingsView,
  MissionRosterDialog,
  MissionRosterListState,
  MissionRosterRenameDialog,
  MissionRosterStopDialog,
} from '@/components/mission-roster/types';
import { getMissionRosterLeadItem } from '@/components/mission-roster/utils';
import type { MissionRosterModel } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { applySettingsSnapshotToStore } from '@/services/daemon/session-settings/store';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { DROIDS_VIEW_LOADING_SESSION_DELAY_MS } from '@/services/droids-view/constants';
import { renameDroid, stopDroid } from '@/services/droids-view/droidActions';
import { getRemoteDaemonMachineId } from '@/services/droids-view/droidState';
import { DroidGroup, DroidOpenPhase } from '@/services/droids-view/enums';
import type {
  DroidActionTarget,
  DroidNode,
  DroidOpening,
  DroidSwitchPreparation,
} from '@/services/droids-view/types';
import type { MachineEntry } from '@/services/machines/types';

/**
 * A session's finished subagents start folded under the active ones; they
 * are done unless the session resumes them.
 */
function createMissionRosterListState(
  leadId: string | null,
  isSession: boolean
): MissionRosterListState {
  return {
    ...createDroidsListState(),
    collapsedGroups: new Set(isSession ? [DroidGroup.Ready] : []),
    leadId,
    query: '',
  };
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
  /** A later pick's switch hasn't settled, so it closes the roster instead. */
  isNewestPickPending: () => boolean;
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
  /**
   * Closes the roster once the chosen session is on screen; `switched` when
   * that took another session's place, whose transcript the chat then
   * replaces.
   */
  onOpened: (switched: boolean) => void;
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
  /** A rename is saving, so the dialog takes no keys. */
  const [saving, setSaving] = useState(false);
  /** The rename dialog whose save is under way, which only it finishes. */
  const savingRef = useRef<MissionRosterRenameDialog | undefined>(undefined);
  /** Participants whose stop is under way, which another stop leaves be. */
  const stoppingRef = useRef(new Set<string>());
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
   * Clears the filter and selects the lead, or the first agent when the lead
   * has no row, and reloads the roster and the template names over its
   * machines; runs each time the roster opens, but not when the pane hands
   * over to the full screen.
   */
  const prepare = useCallback(() => {
    const { model: shown, currentSessionId: onScreen } = paramsRef.current;
    if (!shown) return;
    setFeedback(undefined);
    setDialog(undefined);
    setSettings(undefined);
    updateList((previous) => ({
      ...previous,
      query: '',
      selectedId:
        getMissionRosterLeadItem(shown, onScreen)?.id ??
        shown.roster.sections[0]?.nodes[0]?.droid.sessionId,
    }));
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
      paramsRef.current.onOpened(false);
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
      if (opened && !paramsRef.current.isNewestPickPending()) {
        paramsRef.current.onOpened(true);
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
   * their machines may still connect.
   */
  const dropPicks = useCallback(() => {
    openGenerationRef.current += 1;
    pickScreensRef.current = new Set();
    openingPickRef.current = null;
    setOpening(undefined);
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
   * Shows a stop or rename dialog, which wins over an open still switching,
   * so the roster doesn't close under it.
   */
  const openDialog = useCallback(
    (next: MissionRosterDialog) => {
      dropPicks();
      setDialog(next);
    },
    [dropPicks]
  );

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

  /** Stops the participant the stop dialog asked about, and says how it went. */
  const stop = useCallback(
    async ({ target, title }: MissionRosterStopDialog) => {
      const t = getI18n().t;
      setDialog(undefined);
      const stopping = stoppingRef.current;
      if (stopping.has(target.sessionId)) return;
      stopping.add(target.sessionId);
      try {
        if (!(await connectTarget(target))) return;
        await stopDroid(target);
        setFeedback(t('common:missionRoster.stopped', { title }));
      } catch (error) {
        setFeedback(
          t('common:droidsView.stopFailed', {
            title,
            error: errorMessage(error),
          })
        );
      } finally {
        stopping.delete(target.sessionId);
      }
      paramsRef.current.model?.refresh();
    },
    [connectTarget]
  );

  /**
   * Saves the rename dialog's title; an empty or unchanged one closes it
   * without saving, as does a machine that can't be reached, which says why.
   * The dialog stays open with the reason when the rename itself fails.
   * Every participant is a mission session, renamed on the backend too.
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
   */
  const saveSettings = useCallback(
    async (change: MissionLeadSettings) => {
      const lead = paramsRef.current.model?.roster.lead.droid;
      if (!lead || settingsSavingRef.current) return;
      settingsSavingRef.current = true;
      setSettingsSaving(true);
      setFeedback(undefined);
      try {
        const { sessionId, machineId } = lead;
        if (!(await connectTarget({ sessionId, machineId }))) return;
        const adapter = getTuiDaemonAdapter();
        await adapter.updateSessionSettings({ sessionId, ...change });
        // The daemon doesn't echo the change back to this client.
        const store = adapter
          .getSessionStateManager()
          .getSessionManager(sessionId)
          ?.getStore();
        if (store) {
          const { modelId, reasoningEffort, tags } = change;
          applySettingsSnapshotToStore(store, { modelId, reasoningEffort });
          if (tags) store.setTags(tags);
        }
      } catch (error) {
        // A daemon rejection says why, such as the organization's model policy.
        const reason =
          error instanceof JsonRpcRequestError
            ? error.error.message.trim()
            : '';
        setFeedback(reason || getI18n().t('common:missionSettings.saveFailed'));
      } finally {
        settingsSavingRef.current = false;
        setSettingsSaving(false);
      }
    },
    [connectTarget]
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
      openDialog,
      saving,
      stop,
      rename,
      settings,
      openSettings,
      closeSettings,
      openSettingsPicker,
      closeSettingsPicker,
      settingsSaving,
      saveSettings,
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
      openDialog,
      saving,
      stop,
      rename,
      settings,
      openSettings,
      closeSettings,
      openSettingsPicker,
      closeSettingsPicker,
      settingsSaving,
      saveSettings,
    ]
  );
}
