import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
} from 'react';

import type {
  MouseTarget,
  MouseTargetHoverTracker,
  MouseTargetPress,
} from '@/components/common/types';
import type { MouseHoverCell, MouseHoverSpan } from '@/components/mouse/types';
import { KeypressContext } from '@/contexts/KeypressProvider';
import { getTerminalFocusState } from '@/contexts/terminalFocusState';
import type { KeyArrival } from '@/contexts/types';

import type { DOMElement } from 'ink';

/**
 * The boxes a press acts on, joined while they are drawn. Only a surface that
 * takes the mouse provides it, so elsewhere a target is inert.
 */
export const MouseTargetsContext = createContext<Set<MouseTarget> | null>(null);

interface ScreenBox {
  /** Its first cell, drawn or not, which a press's place in it counts from. */
  left: number;
  top: number;
  /**
   * The cells of it drawn, inside every box above it that hides overflow;
   * exclusive on the right and bottom.
   */
  shown: { left: number; top: number; right: number; bottom: number };
}

/** A box's cells on screen, from its Yoga layout, or undefined once it is gone. */
function getScreenBox(node: DOMElement): ScreenBox | undefined {
  const own = node.yogaNode;
  if (!own) return undefined;
  const ancestors: Array<{
    yoga: NonNullable<DOMElement['yogaNode']>;
    style: DOMElement['style'];
  }> = [];
  for (let current = node.parentNode; current; current = current.parentNode) {
    if (!current.yogaNode) return undefined;
    ancestors.push({ yoga: current.yogaNode, style: current.style });
  }
  let left = 0;
  let top = 0;
  // Exclusive on the right and bottom.
  const shown = {
    left: -Infinity,
    top: -Infinity,
    right: Infinity,
    bottom: Infinity,
  };
  // As Ink draws, from the root down: a box that hides overflow clips what
  // it holds to inside its border.
  for (const { yoga, style } of ancestors.reverse()) {
    left += yoga.getComputedLeft();
    top += yoga.getComputedTop();
    const border = (side: boolean | undefined) =>
      style.borderStyle && side !== false ? 1 : 0;
    if ((style.overflowX ?? style.overflow) === 'hidden') {
      shown.left = Math.max(shown.left, left + border(style.borderLeft));
      shown.right = Math.min(
        shown.right,
        left + yoga.getComputedWidth() - border(style.borderRight)
      );
    }
    if ((style.overflowY ?? style.overflow) === 'hidden') {
      shown.top = Math.max(shown.top, top + border(style.borderTop));
      shown.bottom = Math.min(
        shown.bottom,
        top + yoga.getComputedHeight() - border(style.borderBottom)
      );
    }
  }
  const ownLeft = left + own.getComputedLeft();
  const ownTop = top + own.getComputedTop();
  return {
    left: ownLeft,
    top: ownTop,
    shown: {
      left: Math.max(ownLeft, shown.left),
      top: Math.max(ownTop, shown.top),
      right: Math.min(ownLeft + own.getComputedWidth(), shown.right),
      bottom: Math.min(ownTop + own.getComputedHeight(), shown.bottom),
    },
  };
}

function boxHolds(box: ScreenBox | undefined, { column, row }: MouseHoverCell) {
  return (
    box !== undefined &&
    column >= box.shown.left &&
    column < box.shown.right &&
    row >= box.shown.top &&
    row < box.shown.bottom
  );
}

/** The target drawn at a cell, and its box. */
function findMouseTarget(
  targets: ReadonlySet<MouseTarget>,
  cell: MouseHoverCell
) {
  for (const target of targets) {
    const box = getScreenBox(target.node);
    if (box && boxHolds(box, cell)) return { target, box };
  }
  return undefined;
}

/** Every drawn row of a box, across its drawn cells. */
function getBoxSpans({ shown }: ScreenBox) {
  return Array.from(
    { length: Math.max(0, shown.bottom - shown.top) },
    (_, line) => ({
      row: shown.top + line,
      start: shown.left,
      end: shown.right - 1,
    })
  );
}

/**
 * The target a press at a cell acts on, if any; null where the one drawn
 * there takes no press yet, which an empty cell is not.
 */
export function getMouseTargetAt(
  targets: ReadonlySet<MouseTarget>,
  column: number,
  row: number
): MouseTarget | null | undefined {
  const target = findMouseTarget(targets, { column, row })?.target;
  return target && (target.fresh() ? target : null);
}

/**
 * Hands a press to the target under it, with where it landed in the target's
 * box; returns whether there was one, also when it takes no press yet.
 */
export function pressMouseTarget(
  targets: ReadonlySet<MouseTarget>,
  column: number,
  row: number
): boolean {
  const found = findMouseTarget(targets, { column, row });
  if (!found) return false;
  if (found.target.fresh()) {
    found.target.onPress({
      column: column - found.box.left,
      row: row - found.box.top,
    });
  }
  return true;
}

/**
 * Tells each target a hovering pointer moves onto, once per visit: moves
 * within the target say nothing more, so a key that moves a selection away
 * from it keeps the selection there. A target drawn after the pointer's
 * report was read hears the next move instead. `getArrival` says what the
 * move being delivered found as it arrived.
 */
export function createMouseTargetHoverTracker(
  targets: ReadonlySet<MouseTarget>,
  getArrival?: () => KeyArrival
): MouseTargetHoverTracker {
  let hovered: MouseTarget | undefined;
  return {
    move: (cell) => {
      // Terminals report a pointer over an unfocused window too, which no
      // one is aiming at the prompt; coming back is a new visit. A move
      // queued then is delivered after the focus-in that followed it.
      if (!getTerminalFocusState() || getArrival?.().unfocused) {
        hovered = undefined;
        return false;
      }
      // Most moves stay on one option, so its own box is checked first.
      if (
        hovered &&
        targets.has(hovered) &&
        boxHolds(getScreenBox(hovered.node), cell)
      ) {
        return false;
      }
      const target = findMouseTarget(targets, cell)?.target;
      hovered = target?.fresh() ? target : undefined;
      return hovered?.onHover() ?? false;
    },
    leave: () => {
      hovered = undefined;
    },
  };
}

/**
 * The target a press at a cell would act on now, with the cells a hovering
 * pointer tints over it: all of a clickable one's, none (an empty list) of
 * another's. Undefined both where no target is drawn and where the one
 * drawn takes no press yet, which `getMouseTargetAt` tells apart; unlike
 * `getMouseTargetHover`, which tints a target before it takes presses.
 */
export function getPressableMouseTargetHit(
  targets: ReadonlySet<MouseTarget>,
  cell: MouseHoverCell
): { target: MouseTarget; spans: readonly MouseHoverSpan[] } | undefined {
  const found = findMouseTarget(targets, cell);
  if (!found?.target.fresh()) return undefined;
  return {
    target: found.target,
    spans: found.target.clickable ? getBoxSpans(found.box) : [],
  };
}

/**
 * The cells a hovering pointer tints over the target under it: all of a
 * clickable one's, none of another's, undefined where there is no target.
 */
export function getMouseTargetHover(
  targets: ReadonlySet<MouseTarget>,
  column: number,
  row: number
): MouseHoverSpan[] | undefined {
  const found = findMouseTarget(targets, { column, row });
  if (!found) return undefined;
  return found.target.clickable ? getBoxSpans(found.box) : [];
}

/**
 * A ref that makes its box a mouse target acting through `onPress`. Without
 * `onPress`, or outside a surface that takes the mouse, it does nothing.
 * The box stays registered across renders and presses reach the latest
 * `onPress`, so a streaming re-render does not churn the shared set.
 * A `clickable` box acts as a whole, so a hovering pointer tints it.
 * `onHover` runs as a hovering pointer moves onto it, only while `onPress`
 * is set, so a prompt gates both by gating `onPress`.
 * Under `InputAfterDraw`, the box takes no press read before it was drawn.
 */
export function useMouseTarget(
  onPress: MouseTargetPress | undefined,
  {
    clickable = false,
    onHover,
  }: { clickable?: boolean; onHover?: () => void } = {}
) {
  const targets = useContext(MouseTargetsContext);
  const fresh = useContext(KeypressContext)?.fresh;
  const onPressRef = useRef(onPress);
  const onHoverRef = useRef(onHover);
  const freshRef = useRef(fresh);
  useLayoutEffect(() => {
    onPressRef.current = onPress;
    onHoverRef.current = onHover;
    freshRef.current = fresh;
  });
  const takesPresses = onPress !== undefined;
  return useCallback(
    (node: DOMElement | null) => {
      if (!node || !targets || !takesPresses) return undefined;
      const target: MouseTarget = {
        node,
        onPress: (at) => onPressRef.current?.(at),
        clickable,
        onHover: () => {
          const hover = onHoverRef.current;
          if (!hover) return false;
          hover();
          return true;
        },
        fresh: () => freshRef.current?.() !== false,
      };
      targets.add(target);
      return () => {
        targets.delete(target);
      };
    },
    [targets, takesPresses, clickable]
  );
}
