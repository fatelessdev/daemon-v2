import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';

import { TuiDisplay } from '@factory/common/cli';

import { ChatDisplayState, MissionControlSurface } from '@/hooks/enums';
import type { CliScreenState } from '@/hooks/types';
import {
  getClearTerminalSequence,
  getExplicitClearTerminalSequence,
  getTerminalRows,
} from '@/utils/clearTerminal';
import {
  takeAlternateScreenExit,
  takeScreenModeChange,
  takeScreenResume,
  takeScreenSuspend,
} from '@/utils/interactiveTerminalState';
import {
  enterMissionControlInkIsolation,
  preloadMissionControlInkIsolation,
} from '@/utils/missionControlInkIsolation';
import type { ScreenModes } from '@/utils/types';

const CHAT_SCREEN_MODES: ScreenModes = {
  alternateScreen: true,
  keyboard: true,
  alternateScrollOff: true,
};

// Workstream Control gets the chat's Kitty keyboard flags; Mission Control
// keeps legacy encoding. Both keep the terminal's own wheel handling.
function getSurfaceScreenModes(surface: MissionControlSurface): ScreenModes {
  return {
    alternateScreen: true,
    keyboard: surface === MissionControlSurface.WorkstreamControl,
    alternateScrollOff: false,
  };
}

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
  /** The session's display at launch; `setDisplay` changes it. */
  initialDisplay: TuiDisplay;
  /**
   * False while the startup shell still decides what reaches the terminal:
   * it keeps only Ink's latest frame, so an earlier alternate-screen entry
   * would be dropped. A fullscreen launch enters once this turns true.
   */
  ownsTerminal: boolean;
}

interface UseCliScreenControllerResult {
  currentScreen: CliScreenState['name'];
  isChatScreen: boolean;
  isTranscriptScreen: boolean;
  isApprovalDetailsScreen: boolean;
  isPlanDetailsScreen: boolean;
  isMissionControlScreen: boolean;
  /** Workstream Control draws on the Mission Control screen. */
  isWorkstreamControlScreen: boolean;
  isDroidsViewScreen: boolean;
  isListScreen: boolean;
  approvalDetailsRequestKey: string | null;
  missionControlScreenRef: MutableRefObject<boolean>;
  pendingMissionControlExit: boolean;
  /** The chat draws on the alternate screen. */
  isFullscreen: boolean;
  /** The transient commit that leaves fullscreen; render no transcript. */
  pendingFullscreenExit: boolean;
  /**
   * A fullscreen launch still on the main screen, waiting for the terminal;
   * render no transcript, or its full-height frame stays there.
   */
  pendingLaunchEntry: boolean;
  /** False while Mission Control owns the screen; nothing changes then. */
  setDisplay: (display: TuiDisplay) => boolean;
  /**
   * Erases everything the chat drew: scrollback too on the main screen, only
   * the viewport on the alternate screen, which has none and where ESC[3J
   * would purge the host terminal's.
   */
  getFullClearSequence: () => string;
  openTranscript: () => void;
  closeTranscript: () => void;
  toggleTranscript: () => void;
  openApprovalDetails: (requestKey: string) => void;
  closeApprovalDetails: () => void;
  openPlanDetails: () => void;
  closePlanDetails: () => void;
  openMissionControl: (surface?: MissionControlSurface) => void;
  /** `onExited` runs once the chat has the terminal back. */
  closeMissionControl: (onExited?: () => void) => void;
  /** Re-enters the alternate screen after a suspend, if a surface held it. */
  restoreAlternateScreen: () => void;
  /**
   * Marks the alternate screen left and returns what leaves it, for a
   * program about to take the terminal, whichever surface holds it; empty on
   * the main screen. {@link restoreAlternateScreen} re-enters it.
   */
  takeScreenExit: () => string;
  /** Opens a list screen from the chat; false when another screen is up. */
  openListScreen: (name: ListScreenName) => boolean;
  closeListScreen: (name: ListScreenName) => void;
}

export function useCliScreenController({
  stdout,
  writeToStdout,
  initialDisplay,
  ownsTerminal,
}: UseCliScreenControllerParams): UseCliScreenControllerResult {
  const [screenState, setScreenState] = useState<CliScreenState>({
    name: 'chat',
  });
  const missionControlScreenRef = useRef(false);
  const [display, setDisplayState] = useState(() =>
    initialDisplay === TuiDisplay.Fullscreen
      ? ChatDisplayState.Fullscreen
      : ChatDisplayState.Scrollback
  );
  // Set with every state change, for callbacks that run before the re-render.
  const displayRef = useRef(display);
  // Whether this process printed the transcript on the main screen, so the
  // replay after leaving fullscreen must clear that copy first. A session
  // that launched fullscreen keeps the shell's history there instead.
  const mainScreenHasTranscriptRef = useRef(
    display === ChatDisplayState.Scrollback
  );
  const [pendingLaunchEntry, setPendingLaunchEntry] = useState(
    display === ChatDisplayState.Fullscreen
  );
  const launchEntryPendingRef = useRef(pendingLaunchEntry);
  const explicitClearTerminalSeq = useMemo(
    () => getExplicitClearTerminalSequence(),
    []
  );
  const currentScreen = screenState.name;
  const screenRef = useRef(screenState);
  screenRef.current = screenState;
  // Derived, not separate state: the transient exit frame IS the pending
  // exit, so the flag and the screen variant can never diverge.
  const pendingMissionControlExit = currentScreen === 'missionControlExit';

  useEffect(() => {
    preloadMissionControlInkIsolation(stdout);
  }, [stdout]);

  // Redraws inside the alternate screen take the viewport clear, never the
  // explicit one: its ESC[3J would purge the host terminal's scrollback even
  // from there.
  const getViewportClear = useCallback(
    () => getClearTerminalSequence(getTerminalRows(stdout)),
    [stdout]
  );

  const chatOwnsAlternateScreen = useCallback(
    () =>
      displayRef.current === ChatDisplayState.Fullscreen &&
      !launchEntryPendingRef.current,
    []
  );

  const getFullClearSequence = useCallback(
    () =>
      chatOwnsAlternateScreen() ? getViewportClear() : explicitClearTerminalSeq,
    [chatOwnsAlternateScreen, explicitClearTerminalSeq, getViewportClear]
  );

  const enterFullscreen = useCallback(() => {
    void enterMissionControlInkIsolation(stdout);
    writeToStdout(takeScreenModeChange(CHAT_SCREEN_MODES, getViewportClear()));
  }, [getViewportClear, stdout, writeToStdout]);

  // A layout effect, so the frame that follows already draws on the
  // alternate screen. Later changes go through setDisplay.
  useLayoutEffect(() => {
    if (!ownsTerminal || !launchEntryPendingRef.current) return;
    launchEntryPendingRef.current = false;
    enterFullscreen();
    setPendingLaunchEntry(false);
  }, [enterFullscreen, ownsTerminal]);

  const setDisplay = useCallback(
    (next: TuiDisplay): boolean => {
      if (isMissionControlOwnedScreen(screenRef.current.name)) return false;
      const current = displayRef.current;
      if (next === TuiDisplay.Fullscreen) {
        if (current === ChatDisplayState.Scrollback) {
          enterFullscreen();
          displayRef.current = ChatDisplayState.Fullscreen;
          setDisplayState(ChatDisplayState.Fullscreen);
        }
        return true;
      }
      if (launchEntryPendingRef.current) {
        // Nothing has left the main screen yet.
        launchEntryPendingRef.current = false;
        setPendingLaunchEntry(false);
        displayRef.current = ChatDisplayState.Scrollback;
        setDisplayState(ChatDisplayState.Scrollback);
      } else if (current === ChatDisplayState.Fullscreen) {
        displayRef.current = ChatDisplayState.FullscreenExit;
        setDisplayState(ChatDisplayState.FullscreenExit);
      }
      return true;
    },
    [enterFullscreen]
  );

  useEffect(() => {
    if (display !== ChatDisplayState.FullscreenExit) return;
    writeToStdout(
      takeAlternateScreenExit() +
        (mainScreenHasTranscriptRef.current ? explicitClearTerminalSeq : '')
    );
    mainScreenHasTranscriptRef.current = true;
    displayRef.current = ChatDisplayState.Scrollback;
    setDisplayState(ChatDisplayState.Scrollback);
  }, [display, explicitClearTerminalSeq, writeToStdout]);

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

  const openMissionControl = useCallback(
    (surface = MissionControlSurface.MissionControl) => {
      void enterMissionControlInkIsolation(stdout);
      missionControlScreenRef.current = true;
      setScreenState({ name: 'missionControl', surface });
      // Over the fullscreen chat the alternate screen is already up, so only
      // the viewport clears.
      writeToStdout(
        takeScreenModeChange(
          getSurfaceScreenModes(surface),
          getFullClearSequence()
        )
      );
    },
    [getFullClearSequence, stdout, writeToStdout]
  );

  const onMissionControlExitedRef = useRef<(() => void) | null>(null);
  const closeMissionControl = useCallback((onExited?: () => void) => {
    onMissionControlExitedRef.current = onExited ?? null;
    setScreenState((screen) =>
      screen.name === 'missionControl' ? { name: 'missionControlExit' } : screen
    );
  }, []);

  // Resume-after-suspend (SIGCONT) while Mission Control or the fullscreen
  // chat owns the screen: re-enter the alternate buffer and blank it. Unlike
  // openMissionControl this is a redraw, not a user-initiated clear, so the
  // redraw-safe sequence is used — the explicit sequence's ESC[3J and
  // multiplexer passthrough would purge the HOST terminal's scrollback even
  // from inside the alternate screen. The owner remembers which modes the
  // suspend took down.
  const restoreAlternateScreen = useCallback(() => {
    const resume = takeScreenResume(getViewportClear());
    if (!resume) return;
    void enterMissionControlInkIsolation(stdout);
    writeToStdout(resume);
  }, [getViewportClear, stdout, writeToStdout]);

  const openListScreen = useCallback((name: ListScreenName): boolean => {
    if (screenRef.current.name !== 'chat') {
      return false;
    }
    screenRef.current = { name };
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

    if (chatOwnsAlternateScreen()) {
      // Back to the fullscreen chat, which never left the alternate screen.
      writeToStdout(
        takeScreenModeChange(CHAT_SCREEN_MODES, getViewportClear())
      );
    } else {
      // Leaving the alternate screen restores the main buffer with the
      // pre-Mission-Control transcript still in it (viewport and
      // scrollback). Landing on 'chat' remounts the chat Static tree, which
      // re-emits the full transcript and rebuilds Ink's Static cache
      // (emptied when Mission Control entered isolation), so the restored
      // copy must be removed first with the explicit clear; a viewport-only
      // clear would leave it stacked above the replay in scrollback.
      writeToStdout(takeAlternateScreenExit() + explicitClearTerminalSeq);
    }
    missionControlScreenRef.current = false;
    // Ahead of the render, so a list screen the callback opens finds the chat.
    screenRef.current = { name: 'chat' };
    setScreenState((screen) =>
      screen.name === 'missionControlExit' ? { name: 'chat' } : screen
    );
    const onExited = onMissionControlExitedRef.current;
    onMissionControlExitedRef.current = null;
    onExited?.();
  }, [
    chatOwnsAlternateScreen,
    explicitClearTerminalSeq,
    getViewportClear,
    screenState.name,
    writeToStdout,
  ]);

  return {
    currentScreen,
    isChatScreen: screenState.name === 'chat',
    isTranscriptScreen: screenState.name === 'transcript',
    isApprovalDetailsScreen: screenState.name === 'approvalDetails',
    isPlanDetailsScreen: screenState.name === 'planDetails',
    isMissionControlScreen: screenState.name === 'missionControl',
    isWorkstreamControlScreen:
      screenState.name === 'missionControl' &&
      screenState.surface === MissionControlSurface.WorkstreamControl,
    isDroidsViewScreen: screenState.name === 'droidsView',
    isListScreen: isListScreen(screenState.name),
    approvalDetailsRequestKey:
      screenState.name === 'approvalDetails' ? screenState.requestKey : null,
    missionControlScreenRef,
    pendingMissionControlExit,
    isFullscreen: display === ChatDisplayState.Fullscreen,
    pendingFullscreenExit: display === ChatDisplayState.FullscreenExit,
    pendingLaunchEntry,
    setDisplay,
    getFullClearSequence,
    openTranscript,
    closeTranscript,
    toggleTranscript,
    openApprovalDetails,
    closeApprovalDetails,
    openPlanDetails,
    closePlanDetails,
    openMissionControl,
    closeMissionControl,
    restoreAlternateScreen,
    takeScreenExit: () => takeScreenSuspend(true),
    openListScreen,
    closeListScreen,
  };
}
