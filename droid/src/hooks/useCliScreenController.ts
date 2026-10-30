import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';

import { ANSI } from '@/components/chat/constants';
import type { CliScreenState } from '@/hooks/types';
import {
  getClearTerminalSequence,
  getExplicitClearTerminalSequence,
  getTerminalRows,
} from '@/utils/clearTerminal';
import {
  enterMissionControlInkIsolation,
  preloadMissionControlInkIsolation,
} from '@/utils/missionControlInkIsolation';

function isMissionControlOwnedScreen(name: CliScreenState['name']): boolean {
  return name === 'missionControl' || name === 'missionControlExit';
}

/** The full-screen lists that open from the chat and hand it back on close. */
type ListScreenName = Extract<CliScreenState['name'], 'droidsView'>;

function isListScreen(name: CliScreenState['name']): name is ListScreenName {
  return name === 'droidsView';
}

function isScreenLockedForNavigation(name: CliScreenState['name']): boolean {
  return (
    isMissionControlOwnedScreen(name) ||
    isListScreen(name) ||
    name === 'approvalDetails' ||
    name === 'planDetails'
  );
}

interface UseCliScreenControllerParams {
  stdout: NodeJS.WritableStream;
  writeToStdout: (data: string) => void;
}

interface UseCliScreenControllerResult {
  currentScreen: CliScreenState['name'];
  isChatScreen: boolean;
  isTranscriptScreen: boolean;
  isApprovalDetailsScreen: boolean;
  isPlanDetailsScreen: boolean;
  isMissionControlScreen: boolean;
  isDroidsViewScreen: boolean;
  isListScreen: boolean;
  approvalDetailsRequestKey: string | null;
  missionControlScreenRef: MutableRefObject<boolean>;
  pendingMissionControlExit: boolean;
  openTranscript: () => void;
  closeTranscript: () => void;
  toggleTranscript: () => void;
  openApprovalDetails: (requestKey: string) => void;
  closeApprovalDetails: () => void;
  openPlanDetails: () => void;
  closePlanDetails: () => void;
  openMissionControl: () => void;
  closeMissionControl: () => void;
  restoreMissionControlScreen: () => void;
  /** Opens a list screen from the chat; false when another screen is up. */
  openListScreen: (name: ListScreenName) => boolean;
  closeListScreen: (name: ListScreenName) => void;
}

export function useCliScreenController({
  stdout,
  writeToStdout,
}: UseCliScreenControllerParams): UseCliScreenControllerResult {
  const [screenState, setScreenState] = useState<CliScreenState>({
    name: 'chat',
  });
  const missionControlScreenRef = useRef(false);
  const explicitClearTerminalSeq = useMemo(
    () => getExplicitClearTerminalSequence(),
    []
  );
  const currentScreen = screenState.name;
  // Derived, not separate state: the transient exit frame IS the pending
  // exit, so the flag and the screen variant can never diverge.
  const pendingMissionControlExit = currentScreen === 'missionControlExit';

  useEffect(() => {
    preloadMissionControlInkIsolation(stdout);
  }, [stdout]);

  const openTranscript = useCallback(() => {
    setScreenState((screen) =>
      isScreenLockedForNavigation(screen.name) ? screen : { name: 'transcript' }
    );
  }, []);

  const closeTranscript = useCallback(() => {
    setScreenState((screen) =>
      screen.name === 'transcript' ? { name: 'chat' } : screen
    );
  }, []);

  const toggleTranscript = useCallback(() => {
    setScreenState((screen) => {
      if (isScreenLockedForNavigation(screen.name)) {
        return screen;
      }
      return screen.name === 'transcript'
        ? { name: 'chat' }
        : { name: 'transcript' };
    });
  }, []);

  const openApprovalDetails = useCallback((requestKey: string) => {
    setScreenState((screen) => {
      if (
        isMissionControlOwnedScreen(screen.name) ||
        isListScreen(screen.name)
      ) {
        return screen;
      }
      // Pending approvals take priority over the plan screen; preserve where
      // the user originally came from.
      if (screen.name === 'planDetails') {
        return {
          name: 'approvalDetails',
          requestKey,
          returnTo: screen.returnTo,
        };
      }
      return {
        name: 'approvalDetails',
        requestKey,
        returnTo: screen.name === 'transcript' ? 'transcript' : 'chat',
      };
    });
  }, []);

  const closeApprovalDetails = useCallback(() => {
    setScreenState((screen) => {
      if (screen.name !== 'approvalDetails') {
        return screen;
      }
      return { name: screen.returnTo };
    });
  }, []);

  const openPlanDetails = useCallback(() => {
    setScreenState((screen) => {
      if (isScreenLockedForNavigation(screen.name)) {
        return screen;
      }
      return {
        name: 'planDetails',
        returnTo: screen.name === 'transcript' ? 'transcript' : 'chat',
      };
    });
  }, []);

  const closePlanDetails = useCallback(() => {
    setScreenState((screen) => {
      if (screen.name !== 'planDetails') {
        return screen;
      }
      return { name: screen.returnTo };
    });
  }, []);

  const openMissionControl = useCallback(() => {
    void enterMissionControlInkIsolation(stdout);
    missionControlScreenRef.current = true;
    setScreenState({ name: 'missionControl' });
    writeToStdout(ANSI.ENTER_ALTERNATE_SCREEN + explicitClearTerminalSeq);
  }, [explicitClearTerminalSeq, stdout, writeToStdout]);

  const closeMissionControl = useCallback(() => {
    setScreenState((screen) =>
      screen.name === 'missionControl' ? { name: 'missionControlExit' } : screen
    );
  }, []);

  // Resume-after-suspend (SIGCONT) while Mission Control owns the screen:
  // re-enter the alternate buffer and blank it. Unlike openMissionControl
  // this is a redraw, not a user-initiated clear, so the redraw-safe
  // sequence is used — the explicit sequence's ESC[3J and multiplexer
  // passthrough would purge the HOST terminal's scrollback even from
  // inside the alternate screen. Emission-only: the screen state already
  // says Mission Control is open.
  const restoreMissionControlScreen = useCallback(() => {
    void enterMissionControlInkIsolation(stdout);
    writeToStdout(
      ANSI.ENTER_ALTERNATE_SCREEN +
        getClearTerminalSequence(getTerminalRows(stdout))
    );
  }, [stdout, writeToStdout]);

  const screenNameRef = useRef(currentScreen);
  screenNameRef.current = currentScreen;

  const openListScreen = useCallback((name: ListScreenName): boolean => {
    if (screenNameRef.current !== 'chat') {
      return false;
    }
    screenNameRef.current = name;
    setScreenState({ name });
    return true;
  }, []);

  const closeListScreen = useCallback((name: ListScreenName) => {
    setScreenState((screen) =>
      screen.name === name ? { name: 'chat' } : screen
    );
  }, []);

  useEffect(() => {
    if (screenState.name !== 'missionControlExit') {
      return;
    }

    // Leaving the alternate screen restores the main buffer with the
    // pre-Mission-Control transcript still in it (viewport and scrollback).
    // Landing on 'chat' remounts the chat Static tree, which re-emits the
    // full transcript and rebuilds Ink's Static cache (emptied when Mission
    // Control entered isolation), so the restored copy must be removed
    // first with the explicit clear; a viewport-only clear would leave it
    // stacked above the replay in scrollback.
    writeToStdout(ANSI.EXIT_ALTERNATE_SCREEN + explicitClearTerminalSeq);
    missionControlScreenRef.current = false;
    setScreenState((screen) =>
      screen.name === 'missionControlExit' ? { name: 'chat' } : screen
    );
  }, [explicitClearTerminalSeq, screenState.name, writeToStdout]);

  return {
    currentScreen,
    isChatScreen: screenState.name === 'chat',
    isTranscriptScreen: screenState.name === 'transcript',
    isApprovalDetailsScreen: screenState.name === 'approvalDetails',
    isPlanDetailsScreen: screenState.name === 'planDetails',
    isMissionControlScreen: screenState.name === 'missionControl',
    isDroidsViewScreen: screenState.name === 'droidsView',
    isListScreen: isListScreen(screenState.name),
    approvalDetailsRequestKey:
      screenState.name === 'approvalDetails' ? screenState.requestKey : null,
    missionControlScreenRef,
    pendingMissionControlExit,
    openTranscript,
    closeTranscript,
    toggleTranscript,
    openApprovalDetails,
    closeApprovalDetails,
    openPlanDetails,
    closePlanDetails,
    openMissionControl,
    closeMissionControl,
    restoreMissionControlScreen,
    openListScreen,
    closeListScreen,
  };
}
