import { useEffect, useRef } from 'react';

import {
  SCREEN_RESIZE_REPAINT_DEBOUNCE_MS,
  SCREEN_RESIZE_REPAINT_POLICY,
} from '@/hooks/constants';
import { ScreenResizeRepaintAction } from '@/hooks/enums';
import type { CliScreenName } from '@/hooks/types';
import { subscribeToTerminalDimensions } from '@/hooks/useTerminalDimensions';

type TerminalSizeStream = Parameters<typeof subscribeToTerminalDimensions>[0];

interface ScreenResizeRepaintOptions {
  stdout: TerminalSizeStream;
  getScreenName: () => CliScreenName;
  /** Clear that also drops Ink's accumulated Static bookkeeping. */
  clearForSurfaceHandoff: () => void;
  bumpTranscriptStaticKey: () => void;
  bumpDetailsRepaintKey: () => void;
  /** Explicit scrollback reset followed by one full transcript replay. */
  rebuildChatSession: () => void;
  bumpSurfaceRepaintTick: () => void;
  debounceMs?: number;
}

/**
 * Resize-repaint coordinator: the one owner of "terminal resized, repaint
 * the current screen" (CLI-1253).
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
      const current = latestRef.current;
      const widthChanged = widthChangedInBurst;
      widthChangedInBurst = false;
      // Screen is read at settle time, not event time, so a screen switch
      // mid-burst repaints the surface actually on screen.
      const action = SCREEN_RESIZE_REPAINT_POLICY[current.getScreenName()];
      switch (action) {
        case ScreenResizeRepaintAction.RepaintTranscript:
          current.clearForSurfaceHandoff();
          current.bumpTranscriptStaticKey();
          break;
        case ScreenResizeRepaintAction.RepaintDetails:
          current.clearForSurfaceHandoff();
          current.bumpDetailsRepaintKey();
          break;
        case ScreenResizeRepaintAction.RebuildChatOnWidthChange:
          if (widthChanged) {
            current.rebuildChatSession();
          }
          break;
        case ScreenResizeRepaintAction.RepaintSurface:
          current.clearForSurfaceHandoff();
          current.bumpSurfaceRepaintTick();
          break;
        case ScreenResizeRepaintAction.None:
        default:
          break;
      }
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
}
