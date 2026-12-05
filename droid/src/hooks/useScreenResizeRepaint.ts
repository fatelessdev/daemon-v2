import { useEffect, useRef } from 'react';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { getFlag } from '@factory/runtime/feature-flags';

import {
  SCREEN_RESIZE_REPAINT_DEBOUNCE_MS,
  SCREEN_RESIZE_REPAINT_POLICY,
} from '@/hooks/constants';
import { ScreenResizeRepaintAction } from '@/hooks/enums';
import type { CliScreenName } from '@/hooks/types';
import { subscribeToTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { bindAgentRuntimeScope } from '@/runtime/agent/AgentRuntimeScope';
import {
  getSettingsService,
  subscribeToSettingsAndFlags,
} from '@/services/SettingsService';
import { getThemeEngine } from '@/theme/ThemeEngine';

import type { ToolOutputDisplay } from '@factory/common/cli';

type TerminalSizeStream = Parameters<typeof subscribeToTerminalDimensions>[0];

interface ScreenRepaintCallbacks {
  getScreenName: () => CliScreenName;
  /** Clear that also drops Ink's accumulated Static bookkeeping. */
  clearForSurfaceHandoff: () => void;
  bumpTranscriptStaticKey: () => void;
  bumpDetailsRepaintKey: () => void;
  /** Explicit scrollback reset followed by one full transcript replay. */
  rebuildChatSession: () => void;
  bumpSurfaceRepaintTick: () => void;
}

interface ScreenResizeRepaintOptions extends ScreenRepaintCallbacks {
  stdout: TerminalSizeStream;
  debounceMs?: number;
}

function currentScreenAction(
  callbacks: ScreenRepaintCallbacks
): ScreenResizeRepaintAction {
  return SCREEN_RESIZE_REPAINT_POLICY[callbacks.getScreenName()];
}

function repaintScreen(
  callbacks: ScreenRepaintCallbacks,
  action: ScreenResizeRepaintAction,
  rebuildChat: boolean
): void {
  switch (action) {
    case ScreenResizeRepaintAction.RepaintTranscript:
      callbacks.clearForSurfaceHandoff();
      callbacks.bumpTranscriptStaticKey();
      break;
    case ScreenResizeRepaintAction.RepaintDetails:
      callbacks.clearForSurfaceHandoff();
      callbacks.bumpDetailsRepaintKey();
      break;
    case ScreenResizeRepaintAction.RebuildChatOnWidthChange:
      if (rebuildChat) {
        callbacks.rebuildChatSession();
      }
      break;
    case ScreenResizeRepaintAction.RepaintSurface:
      callbacks.clearForSurfaceHandoff();
      callbacks.bumpSurfaceRepaintTick();
      break;
    case ScreenResizeRepaintAction.None:
    default:
      break;
  }
}

/**
 * Repaints only the screens that show transcript rows. The others return to
 * a chat or transcript screen that remounts or replays with current settings.
 */
function repaintTranscriptScreen(callbacks: ScreenRepaintCallbacks): void {
  const action = currentScreenAction(callbacks);
  if (
    action === ScreenResizeRepaintAction.RepaintTranscript ||
    action === ScreenResizeRepaintAction.RebuildChatOnWidthChange
  ) {
    repaintScreen(callbacks, action, true);
  }
}

interface TranscriptRowVisibility {
  readonly showHookOutput: boolean;
  readonly showThinkingInMainView: boolean;
  readonly inlineImages: boolean;
  readonly conciseToolOutput: boolean;
  readonly toolOutputDisplay: ToolOutputDisplay;
}

function readTranscriptRowVisibility(): TranscriptRowVisibility {
  const settings = getSettingsService();
  return {
    showHookOutput: settings.getShowHookOutput(),
    showThinkingInMainView: settings.getShowThinkingInMainView(),
    inlineImages: settings.getInlineImages(),
    conciseToolOutput: getFlag(FactoryFeatureFlags.TuiConciseToolOutput),
    toolOutputDisplay: settings.getToolOutputDisplay(),
  };
}

function hasSameTranscriptRows(
  a: TranscriptRowVisibility,
  b: TranscriptRowVisibility
): boolean {
  return (
    a.showHookOutput === b.showHookOutput &&
    a.showThinkingInMainView === b.showThinkingInMainView &&
    a.inlineImages === b.inlineImages &&
    // Rows render the same at either gate state for the same resolved mode,
    // so a gate flip replays only when it changes the mode.
    ((!a.conciseToolOutput && !b.conciseToolOutput) ||
      a.toolOutputDisplay === b.toolOutputDisplay)
  );
}

/**
 * Calls `onChange` when hook output, thinking, inline images, or the tool
 * output mode take a new effective value, whatever changed it: a setter, the
 * hooks manager, a watched file edit, or an org reload. A settings revision
 * that leaves all of them unchanged is silent.
 *
 * These add or drop committed rows, so only a replay applies them. With the
 * concise tool output gate on, every tool output mode change replays so
 * scrollback never mixes modes. With it off, and for diff mode, committed
 * rows keep the mode they were printed in, and live rows pick up a change
 * through the subscriptions in `MessageList` and `DiffRenderer`.
 */
function subscribeToTranscriptRowVisibility(onChange: () => void): () => void {
  let observed = readTranscriptRowVisibility();
  return subscribeToSettingsAndFlags(
    bindAgentRuntimeScope(() => {
      const next = readTranscriptRowVisibility();
      const unchanged = hasSameTranscriptRows(next, observed);
      // Track the gate even when rows stay the same, or a later legacy mode
      // change would compare against a gate state that no longer applies.
      observed = next;
      if (!unchanged) {
        onChange();
      }
    })
  );
}

/**
 * Current-screen repaint coordinator: the one owner of "terminal resized,
 * repaint the current screen". A live Auto theme switch, and a change to
 * which transcript rows render (hook output, thinking, inline images) from
 * any source, repaint through the same per-screen policy.
 *
 * Subscribes to the terminal dimensions store and, after a short trailing
 * debounce (resize events arrive in bursts during drags; Ink's own throttled
 * render keeps the live region painted mid-drag), dispatches the policy
 * action for the screen that is mounted when the burst settles. Screens that
 * cannot reflow in place pair their clear with a state bump so a fresh commit
 * always follows the clear. Chat stays on Ink's live incremental diff path.
 *
 * Cost boundary for chat:
 * - during the burst: patched Ink performs O(viewport) paints;
 * - after a burst that delivered any width change (including one that ends
 *   at its starting width): this coordinator triggers exactly one
 *   O(history) terminal reset and full transcript replay.
 * Height-only bursts never cross into the O(history) path.
 */
export function useScreenResizeRepaint({
  stdout,
  getScreenName,
  clearForSurfaceHandoff,
  bumpTranscriptStaticKey,
  bumpDetailsRepaintKey,
  rebuildChatSession,
  bumpSurfaceRepaintTick,
  debounceMs = SCREEN_RESIZE_REPAINT_DEBOUNCE_MS,
}: ScreenResizeRepaintOptions): void {
  const latestRef = useRef({
    getScreenName,
    clearForSurfaceHandoff,
    bumpTranscriptStaticKey,
    bumpDetailsRepaintKey,
    rebuildChatSession,
    bumpSurfaceRepaintTick,
  });
  useEffect(() => {
    latestRef.current = {
      getScreenName,
      clearForSurfaceHandoff,
      bumpTranscriptStaticKey,
      bumpDetailsRepaintKey,
      rebuildChatSession,
      bumpSurfaceRepaintTick,
    };
  });

  useEffect(() => {
    let debounceTimer: NodeJS.Timeout | null = null;
    // Width as of the last delivered resize event. Any delivered width change
    // marks the burst: Ink has already repainted committed rows at the
    // intermediate width, so the burst needs the chat rebuild even when it
    // settles back at the width it started from. A height-only burst never
    // sets the mark.
    let lastDeliveredWidth = stdout.columns;
    let widthChangedInBurst = false;

    const repaintCurrentScreen = () => {
      debounceTimer = null;
      const widthChanged = widthChangedInBurst;
      widthChangedInBurst = false;
      // Screen is read at settle time, not event time, so a screen switch
      // mid-burst repaints the surface actually on screen.
      repaintScreen(
        latestRef.current,
        currentScreenAction(latestRef.current),
        widthChanged
      );
    };

    const onDimensionsChanged = () => {
      if (stdout.columns !== lastDeliveredWidth) {
        lastDeliveredWidth = stdout.columns;
        widthChangedInBurst = true;
      }
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
      }
      debounceTimer = setTimeout(repaintCurrentScreen, debounceMs);
    };

    const unsubscribe = subscribeToTerminalDimensions(
      stdout,
      onDimensionsChanged
    );

    return () => {
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
      }
      unsubscribe();
    };
  }, [stdout, debounceMs]);

  // An Auto theme switch restyles every committed row, so chat rebuilds
  // regardless of width. A row visibility change adds or drops committed
  // rows, which only a replay can do.
  useEffect(() => {
    const unsubscribeTheme = getThemeEngine().onAutoThemeChange(() =>
      repaintScreen(
        latestRef.current,
        currentScreenAction(latestRef.current),
        true
      )
    );
    const unsubscribeSettings = subscribeToTranscriptRowVisibility(() =>
      repaintTranscriptScreen(latestRef.current)
    );
    return () => {
      unsubscribeTheme();
      unsubscribeSettings();
    };
  }, []);
}
