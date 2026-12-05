import { type Dispatch, type SetStateAction, useRef } from 'react';

import type {
  MouseFrame,
  MouseHoverCell,
  MouseHoverControls,
  MouseHoverSpan,
  MouseHoverTarget,
  MouseSelectionAreas,
  MouseSelectionControls,
  MouseWheel,
} from '@/components/mouse/types';
import { useMouseClick } from '@/components/mouse/useMouseClick';
import { useMouseHover } from '@/components/mouse/useMouseHover';
import {
  copyMouseSelection,
  useMouseCopyNotice,
  useMouseSelection,
} from '@/components/mouse/useMouseSelection';
import {
  createMouseHover,
  getFrameLinkAt,
  getFramePullRequestReferenceAt,
  getWheelRows,
} from '@/components/mouse/utils';
import type { FooterNotice } from '@/components/types';
import { KeypressLayer } from '@/contexts/enums';
import {
  useKeypressHandler,
  useMouseHandler,
} from '@/hooks/useKeypressHandler';
import { useMountEffect } from '@/hooks/useMountEffect';
import { MouseAction, MouseButton, NamedKey } from '@/keyboard/enums';
import { isKey } from '@/keyboard/keyEventMatcher';
import type { MouseEvent } from '@/keyboard/types';
import { TuiCopySurface } from '@/telemetry/enums';
import { PointerShape } from '@/utils/enums';
import { holdMouseReporting } from '@/utils/interactiveTerminalState';
import { openBrowser } from '@/utils/openBrowser';

import type { CellPainter } from 'ink';

interface UseFullscreenMouseOptions {
  /** Where a drag selects text, as the latest render lays it out. */
  areas: MouseSelectionAreas;
  /** Scrolls `rows` back (negative: forward). */
  onWheel: (rows: number) => void;
  /**
   * Acts on a left click, given its press; false when it hit nothing, and
   * a link drawn there opens instead. Without it, a click opens links only.
   */
  onPress?: (event: MouseEvent) => boolean;
  /** Whether a link drawn at a cell opens before `onPress` acts there. */
  linksWinAt?: (column: number, row: number) => boolean;
  /**
   * The cells `onPress` acts on for a click at a cell, which a hovering
   * pointer tints: none where it acts but tints nothing, undefined where it
   * acts on nothing, so the link drawn there tints instead.
   */
  getPressHover?: (
    column: number,
    row: number
  ) => readonly MouseHoverSpan[] | undefined;
  /**
   * What `onPress` acts on at a cell, compared by identity: a click whose
   * release finds another one there does nothing, as when an answered
   * prompt gives way to the next one while the button is held.
   */
  getPressTarget?: (column: number, row: number) => unknown;
  /**
   * Hears each cell a hovering pointer moves to, with no button held. True
   * when that moved what a key acts on, so the next key waits for its commit.
   */
  onPointerMove?: (cell: MouseHoverCell) => boolean;
  /** The pull requests the screen knows, of which a `#N` reference opens one. */
  getKnownPullRequestUrls?: () => Iterable<string>;
  /** Shows a short notice in the footer, such as where a copy went, or hides it. */
  setNotice: Dispatch<SetStateAction<FooterNotice | undefined>>;
}

interface FullscreenMouse {
  selection: MouseSelectionControls;
  hover: MouseHoverControls;
  /** The surface's `paintCells`, which keeps the frame and draws the hover tint and the selection. */
  paint: CellPainter;
}

/**
 * The mouse on a fullscreen surface, which runs only where the terminal can
 * report it: it reports while the surface is mounted, the wheel scrolls, a
 * press released where it landed acts as a click, else opens the link it
 * landed on, and a drag selects text and copies it, also from a row a click
 * acts on. A press that only focused the terminal does none of these. A
 * hovering pointer tints what a click acts on, and turns into a hand over it
 * where the terminal can show one.
 */
export function useFullscreenMouse({
  areas,
  onWheel,
  onPress,
  linksWinAt,
  getPressHover,
  getPressTarget,
  onPointerMove,
  getKnownPullRequestUrls,
  setNotice,
}: UseFullscreenMouseOptions): FullscreenMouse {
  useMountEffect(() => holdMouseReporting());

  const frameRef = useRef<MouseFrame>(undefined);
  const showNotice = useMouseCopyNotice(setNotice, ({ text, tone }) => ({
    text,
    tone,
  }));
  const selection = useMouseSelection({
    frameRef,
    areas,
    active: true,
    onCopy: (text, gesture) => {
      copyMouseSelection(text, gesture, TuiCopySurface.Fullscreen, showNotice);
    },
  });

  // The link the last frame draws at a cell, else the known pull request a
  // `#N` reference there names.
  const getLinkAt = (
    column: number,
    row: number
  ): { url: string; spans: MouseHoverSpan[]; text?: string } | undefined => {
    const frame = frameRef.current;
    if (!frame) return undefined;
    const kind = areas.at(column, row);
    const area = kind === undefined ? undefined : areas.get(kind);
    const link = area && getFrameLinkAt(frame, area, column, row);
    if (link || !getKnownPullRequestUrls) return link;
    const reference = getFramePullRequestReferenceAt(
      frame,
      column,
      row,
      getKnownPullRequestUrls
    );
    return (
      reference && {
        url: reference.url,
        spans: [{ row, start: reference.start, end: reference.end }],
        text: reference.text,
      }
    );
  };

  // The terminal sends the click here, not to its own link handling, so
  // the link opens from here.
  const openLinkAt = (event: MouseEvent): boolean => {
    const url = getLinkAt(event.column, event.row)?.url;
    if (url === undefined) return false;
    void openBrowser(url, { sensitive: true });
    return true;
  };

  // What a click on a cell would do, by the same tests a click runs.
  const resolveHover = (
    { column, row }: MouseHoverCell,
    tint: boolean
  ): MouseHoverTarget => {
    const linkFirst = linksWinAt?.(column, row) && getLinkAt(column, row);
    const pressed = linkFirst ? undefined : getPressHover?.(column, row);
    const link = pressed ? undefined : linkFirst || getLinkAt(column, row);
    const spans = pressed ?? link?.spans;
    return {
      shape: spans?.length ? PointerShape.Pointer : PointerShape.Default,
      hover:
        tint && spans
          ? createMouseHover(spans, { text: link?.text })
          : undefined,
    };
  };
  const hover = useMouseHover({
    mouseOn: true,
    shown: true,
    frameRef,
    resolve: resolveHover,
  });

  const click = useMouseClick({
    selection,
    onClick: (press) =>
      (linksWinAt?.(press.column, press.row) && openLinkAt(press)) ||
      onPress?.(press) ||
      openLinkAt(press),
    // Whichever of a link and a target takes the click, by the same order,
    // so a link drawn under a held press on a target leaves it the same.
    getTarget: (column, row) => {
      const url = getLinkAt(column, row)?.url;
      if (url !== undefined && linksWinAt?.(column, row)) return url;
      return getPressTarget?.(column, row) ?? url;
    },
    showNotice,
  });
  const wheelRef = useRef<MouseWheel>(undefined);
  useMouseHandler(
    (event) => {
      if (event.action === MouseAction.Move) {
        // No button is held, so a drag whose release went missing is over.
        selection.cancel();
        click.cancel();
        const cell = { column: event.column, row: event.row };
        hover.move(cell);
        return onPointerMove?.(cell) ? 'commit' : true;
      }
      // A drag leaves the cell it was pressed in, but every other report
      // comes from the cell the pointer rests in.
      if (event.action === MouseAction.Drag) hover.forget();
      else hover.point({ column: event.column, row: event.row });
      if (event.action === MouseAction.Press) setNotice(undefined);
      const followed = click.follow(event);
      if (followed) return followed;
      if (selection.follow(event)) return true;
      const direction =
        event.action === MouseAction.WheelUp
          ? 1
          : event.action === MouseAction.WheelDown
            ? -1
            : 0;
      if (direction !== 0) {
        const next = getWheelRows(wheelRef.current, performance.now());
        wheelRef.current = next.wheel;
        // What the pointer rests on scrolls away under it.
        hover.hideTint();
        onWheel(direction * next.rows);
        return true;
      }
      if (
        event.action === MouseAction.Press &&
        event.button === MouseButton.Left
      ) {
        selection.press(event);
        click.press(event);
        return true;
      }
      return false;
    },
    {
      layer: KeypressLayer.Navigation,
      // Its actions queue on the view, so a trackpad's burst renders once.
      renderBetweenEvents: false,
    }
  );

  // Ahead of whatever takes the key: a key ends a drag whose release went
  // missing and hides the notice, and Esc drops a selection before it does
  // anything else.
  useKeypressHandler(
    (event) => {
      selection.cancel();
      click.cancel();
      hover.hideTint();
      setNotice(undefined);
      return isKey(event, NamedKey.Escape) && selection.clear();
    },
    { layer: KeypressLayer.System }
  );

  return {
    selection,
    hover,
    paint: (cells, box) => {
      hover.paintCells?.(cells, box);
      selection.paint(cells, box, areas);
    },
  };
}
